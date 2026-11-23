/**
 * The check of a stage's diff (spec section 12, "After a stage"): the net under the hook. It sees
 * what an agent changed through shell commands, which the hook only screens, and what an agent
 * without a hook changed. Every path is judged by the one policy function, `evaluate`; what only a
 * diff can show is found here: a skipped test, files moved in bulk, a new top-level folder (the hook
 * sees one only while it does not exist yet: `mkdir` first gets past it), a commit
 * or a branch switch by the agent, a file that would run at the stage's commit.
 *
 * What is judged, per worktree:
 * - every file that differs between the stage's base tree and its end tree (tracked, and untracked
 *   unless git ignores it): added, modified (content or mode), deleted, renamed (both names). A
 *   symlink is judged by its own path and by where the tree says it leads; a submodule entry is
 *   always a violation.
 * - of what git ignores: every entry new since the base (a wholly ignored folder is one entry), by
 *   the never-auto list and the fence only, since it is never committed; and every watched file
 *   (`watches`: secrets, agent and config files, files read at a commit) added, changed or removed
 *   anywhere outside dependency and build folders, in full; and every `.git` entry below the top of
 *   the worktree (a repository inside it), which no approval covers.
 * Not judged: a change inside a file git ignores that is not watched; anything inside a submodule's
 * own checkout; a watched file inside a dependency or build folder (secrets.ts `SKIPPED`).
 */
import { dirname, isAbsolute, join, normalize } from 'node:path';
import type { Change } from '../engine/git';
import { inside, kindOf, lookups, real, realNearest } from './actions';
import { evaluate, isRecord, type RunPolicy, type Verdict } from './evaluate';
import { fold } from './glob';
import { neverAuto, type NeverContext, readAtCommit } from './never';
import { widenProblem } from './scope';

/**
 * `key`: `diff:<repo>:<path>:<reason>` for a file, approved for the whole ticket; for path `.`,
 * `diff:<repo>:.:<reason>:<run id>:<detail>`, approved for that run and that finding only; for a
 * file read when the stage is committed, `diff:<repo>:<path>:never_auto:<run id>:<what it holds>`,
 * approved for that run and that content only. Each part is escaped (`%` and `:`), and what a file
 * holds is a hash, so no file name, link target or line of text can make two findings share a key.
 * One finding per file and rule: when two things are wrong with a file under one rule, `detail`
 * says both.
 * `fixed`: no approval can cover it (the answers are look again, reject and cancel), and no grant removes it.
 */
export interface Violation { repo: string; path: string; reason: 'never_auto' | 'power' | 'ask_first' | 'fence'; detail: string; key: string; fixed?: true }

export interface StageDiff {
  runId: number; changes: Change[]; added: string[]; merges: number; headMoved: boolean; branch: string | null; baseTops: string[];
  /** False when any part of the diff could not be read; `unreadable` then says what is known of why. */
  readable: boolean; unreadable?: string;
  /** What git ignores in the worktree and was not there at the stage's base. */
  ignored: string[];
  /** Watched files (`watches`) and `.git` entries added, changed or removed since the base, wherever they lie; `sha` stands for what one holds now. */
  watched: Change[];
  /** Why the watched files could not be looked for (watched.ts: over a cap, out of time, hooks kept in a folder that is not looked into); null when they were. */
  unseen: string | null;
  /** Folders in the worktree that cannot be read (no permission), from its top: what is in them is not known. Not among them: one git ignores, and one that holds nothing tracked and could not be read when the stage started either (stage-diff.ts). */
  blocked: string[];
  /** The folder `core.hooksPath` names, from the top of the worktree, when it lies in it (`` is the top itself). */
  hooksPath: string | null;
}

const SKIPPED_TEST = /\.(skip|only)\(|\bx(it|describe|test)\(|@pytest\.mark\.skip|@unittest\.skip|\bt\.Skip\(|#\[ignore\]/;
const BULK = 10;
export const MAX_JUDGED = 2000;
/** How much of a path or a detail an ask shows; a finding whose path is longer cannot be approved, since the human would approve text they did not see. */
export const MAX_SHOWN = 300;
const REPOSITORY = 'config: a repository appeared or changed inside the worktree; git would run what its config names, so no approval covers it: remove it';
const tidy = (entry: string): string => entry.replace(/^\.\/+/, '').replace(/\/+$/, '');
const under = (dir: string, path: string): boolean => inside(fold(dir), fold(path)); // the volume may ignore case: both sides folded

/**
 * Whether the diff check watches the real path `path` wherever it lies: the never-auto list keeps it
 * from being written (secrets, agent and config files, the files read at a commit), or it lies in a
 * folder `core.hooksPath` names (`hookDirs`, real paths: a fact about one repository, not a rule).
 */
export function watches(ctx: NeverContext, hookDirs: string[], path: string): boolean {
  return neverAuto({ kind: 'write', path }, ctx) !== null || hookDirs.some(dir => under(dir, path));
}

/** Whether a stage that changed `rel` (from the top of its worktree) may have skipped a test: only added lines of test files are read. */
export function isTestFile(ctx: NeverContext, worktree: string, rel: string): boolean {
  return neverAuto({ kind: 'write', path: join(worktree, rel), remove: true }, ctx) === 'tests';
}

/**
 * What of a stage's diff in one worktree needs a human, less the approvable findings whose key is in
 * `granted`. `policy`: the run's, with its grants emptied and not over budget.
 */
export function checkDiff(policy: RunPolicy, wt: { repo: string; path: string; branch: string }, diff: StageDiff, granted: string[]): Violation[] {
  const found: Violation[] = [];
  /** `content`: the finding is about what the file holds now, and its approval is for that and this run. */
  const add = (v: Omit<Violation, 'key'>, content?: string): void => {
    const parts = v.path === '.' ? [wt.repo, '.', v.reason, String(diff.runId), v.detail]
      : [wt.repo, v.path, v.reason, ...(content === undefined ? [] : [String(diff.runId), content])];
    const key = `diff:${parts.map(part => part.replace(/[%:]/g, c => (c === '%' ? '%25' : '%3A'))).join(':')}`;
    // No approval is recorded for a name `widen` would refuse, for one that reads as a path-`.` key, or for one too long to show whole.
    const cannot = v.fixed || (v.path !== '.' && (v.path.startsWith('.:') || v.path.length > MAX_SHOWN
      || ((v.reason === 'fence' || v.reason === 'ask_first') && widenProblem({ path: v.path }) !== null)));
    const made: Violation = { repo: v.repo, path: v.path, reason: v.reason, detail: v.detail, key, ...(cannot ? { fixed: true as const } : {}) };
    const had = found.find(f => f.key === key);
    if (!had) return void found.push(made);
    // The same file under the same rule: one finding that says both, and cannot be approved when either cannot.
    if (!had.detail.split('; ').includes(made.detail)) had.detail = made.fixed && !had.fixed ? `${made.detail}; ${had.detail}` : `${had.detail}; ${made.detail}`;
    if (made.fixed) had.fixed = true;
  };
  const whole = (reason: Violation['reason'], detail: string, fixed?: true): void => add({ repo: wt.repo, path: '.', reason, detail, ...(fixed ? { fixed } : {}) });
  const done = (): Violation[] => found.filter(v => v.fixed || !granted.includes(v.key));
  // An unread diff is an unchecked one: it never passes on an approval (spec section 12).
  const repositories = (): void => {
    // Git runs what a repository's config names (a file-system monitor, a filter) whenever git is run in it, also by a commit hook or by hand.
    for (const c of diff.watched) if (c.path === '.git' || c.path.endsWith('/.git')) add({ repo: wt.repo, path: c.path, reason: 'never_auto', detail: REPOSITORY, fixed: true });
  };
  // A folder nobody can look into: said by name, whatever else is found, and never as the general "could not be read".
  // What to do about it comes before the names, so it is still there when a long list of them is cut where the ask shows it.
  const shut = diff.blocked.length > 0;
  if (shut) {
    const more = diff.blocked.length > 5 ? ` and ${diff.blocked.length - 5} more` : '';
    whole('fence', `a folder in the worktree cannot be read${diff.readable ? '' : ' (git could not take in the worktree with it there)'}; restore its permissions or remove it: ${diff.blocked.slice(0, 5).join(', ')}${more}`, true);
  }
  if (!diff.readable) {
    if (!shut) whole('fence', `the stage's changes could not be read${diff.unreadable ? `: ${diff.unreadable}` : ''}`, true);
    repositories();
    return done();
  }

  const root = real(wt.path);
  const atCommit = (rel: string): boolean =>
    readAtCommit(rel) || (diff.hooksPath !== null && (diff.hooksPath === '' ? !rel.includes('/') : under(diff.hooksPath, rel)));
  const holds = new Map<string, string>(); // per path, what it holds now
  for (const c of [...diff.watched, ...diff.changes]) {
    holds.set(c.path, c.sha ?? 'gone');
    if (c.from !== undefined) holds.set(c.from, 'gone');
  }
  const denied = (path: string, v: Verdict, lead = '', fixed = false): void => {
    if (v.decision !== 'deny') return;
    const always = fixed || v.reason === 'hard' || (v.reason === 'fence' && v.repo === null);
    const detail = v.reason === 'hard' ? v.message : v.reason === 'ask_first' ? v.category : v.title;
    const reason = v.reason === 'hard' ? 'never_auto' : v.reason;
    add({ repo: wt.repo, path, reason, detail: `${lead}${detail}`, ...(always ? { fixed: true as const } : {}) }, reason === 'never_auto' && !always && atCommit(path) ? holds.get(path) ?? 'gone' : undefined);
  };
  /**
   * A path of the end tree, judged as the tree spells it. A tree holds no folder that is a link, so
   * the worktree must show none on the way either; where it does, it changed since the snapshot and
   * the file is not judged by wherever it now leads (null). The policy's own look at the path is
   * answered from this one (one `lookups` call), so nothing can change between the two.
   */
  const inTree = (rel: string, remove: boolean, link = false): Verdict | null => lookups([root], () => {
    const path = join(root, rel);
    try {
      if (fold(realNearest(dirname(path))) !== fold(dirname(path)) || (!link && kindOf(path) === 'link')) return null;
    } catch {
      return null;
    }
    return evaluate(policy, remove ? { kind: 'write', path, remove } : { kind: 'write', path });
  });
  const moved = (rel: string): void => add({ repo: wt.repo, path: rel, reason: 'fence', detail: 'the worktree changed while it was being judged', fixed: true });
  const tree = (rel: string, remove: boolean, link = false): void => {
    const v = inTree(rel, remove, link);
    if (v === null) moved(rel);
    else denied(rel, v);
  };
  // A file in the folder `core.hooksPath` names: the policy's list does not know that folder, the repository's config does.
  const hook = (rel: string): void => {
    if (!readAtCommit(rel) && atCommit(rel)) add({ repo: wt.repo, path: rel, reason: 'never_auto', detail: 'config: git runs the hooks in this folder when the stage is committed' }, holds.get(rel) ?? 'gone');
  };

  repositories();
  const n = diff.changes.length + diff.ignored.length + diff.watched.length;
  if (n > MAX_JUDGED) whole('fence', `${n} files changed, more than the ${MAX_JUDGED} that are judged at once`, true);
  const fence = Object.hasOwn(policy.fence, wt.repo) ? policy.fence[wt.repo]! : [];
  // A new top-level folder, as the hook's rule has it: a file at the top itself makes none.
  // `docs`, when the stage wrote a decision record the policy lets it write with no ask: the folder was made for that record. Only the
  // record itself, and a path that has a finding of its own, pass for that: anything else in the new folder is still the new folder's finding.
  const recorded = policy.records?.repos.includes(wt.repo) === true && diff.changes.some(c => c.status !== 'D' && !c.gitlink && c.link === undefined && isRecord(c.path, policy.records!.key));
  const top = (rel: string, folder = rel.includes('/')): void => {
    const segment = rel.split('/')[0]!;
    if (recorded && segment === 'docs' && (isRecord(rel, policy.records!.key) || found.some(v => v.path === rel))) return;
    if (!folder || diff.baseTops.includes(segment) || fence.some(e => e !== '.' && inside(segment, tidy(e)))) return;
    add({ repo: wt.repo, path: segment, reason: 'fence', detail: `new top-level folder ${segment}` });
  };

  for (const c of n > MAX_JUDGED ? [] : diff.changes) {
    if (c.gitlink) {
      // Added or changed: a repository stands there now (also where the walk for `.git` entries does not go). Removed: only the entry went.
      add(c.status === 'D' ? { repo: wt.repo, path: c.path, reason: 'never_auto', detail: 'config: a submodule entry was removed' }
        : { repo: wt.repo, path: c.path, reason: 'never_auto', detail: REPOSITORY, fixed: true });
      continue;
    }
    for (const rel of c.status === 'R' ? [c.from!, c.path] : [c.path]) hook(rel);
    if (c.status === 'R') tree(c.from!, true);
    tree(c.path, c.status === 'D', c.link !== undefined);
    if (c.status === 'A' || c.status === 'R') top(c.path);
    if (c.link === undefined) continue;
    // Where the link leads, as the tree holds it: that is what is committed, whatever the worktree shows now.
    const to = isAbsolute(c.link) ? normalize(c.link) : join(dirname(join(root, c.path)), c.link);
    if (to === root || !inside(root, to) || c.link.includes('\0')) {
      add({ repo: wt.repo, path: c.path, reason: 'fence', detail: 'a link that leads outside the worktree', fixed: true });
      continue;
    }
    const v = inTree(to.slice(root.length + 1), false, true);
    if (v === null) add({ repo: wt.repo, path: c.path, reason: 'fence', detail: 'a link that leads through another link', fixed: true });
    else denied(c.path, v, 'a link to what may not be written: ', true);
  }

  // What git ignores is never committed: it is held to the never-auto list and the fence, not to powers or the ask-first list.
  const loose: RunPolicy = { ...policy, can: [...policy.can, 'edit_code'], askFirst: {} };
  for (const entry of n > MAX_JUDGED ? [] : diff.ignored) {
    const rel = tidy(entry);
    denied(rel, evaluate(loose, { kind: 'write', path: join(root, rel) }));
    top(rel, entry.includes('/'));
  }
  const seen = new Set(diff.changes.flatMap(c => [c.path, ...(c.from === undefined ? [] : [c.from])]));
  for (const c of n > MAX_JUDGED ? [] : diff.watched) {
    if (c.path === '.git' || c.path.endsWith('/.git') || seen.has(c.path)) continue; // a repository (above), or judged with the tree
    hook(c.path);
    denied(c.path, evaluate(policy, c.status === 'D' ? { kind: 'write', path: join(root, c.path), remove: true } : { kind: 'write', path: join(root, c.path) }));
  }
  if (diff.unseen !== null) whole('fence', `the worktree could not be looked through for the secret, agent and hook files that git ignores: ${diff.unseen}`, true);

  for (const line of diff.added.filter(l => SKIPPED_TEST.test(l)).slice(0, 20)) whole('never_auto', `a test was skipped or narrowed: ${line.trim().slice(0, 80)}`);
  const renames = diff.changes.filter(c => c.status === 'R').length;
  if (renames > BULK) whole('fence', `${renames} files moved or renamed`);
  if (diff.headMoved && !policy.can.includes('commit')) whole('power', 'committed without the commit power');
  // drover commits on the ticket branch only: no approval moves a stage's commit elsewhere.
  if (diff.branch !== wt.branch) whole('never_auto', `left the ticket branch for ${diff.branch ?? 'a detached head'}: switch back to ${wt.branch}`, true);
  if (diff.merges > 0) whole('never_auto', 'merge commit');
  return done();
}
