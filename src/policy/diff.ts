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
 *   (`watches`: secrets, agent and config files, hook files) added, changed or removed anywhere
 *   outside dependency and build folders, in full.
 * Not judged: a change inside a file git ignores that is not watched; anything inside a submodule's
 * own checkout; a watched file inside a dependency or build folder (secrets.ts `SKIPPED`).
 */
import { dirname, isAbsolute, join, normalize } from 'node:path';
import type { Change } from '../engine/git';
import { inside, kindOf, lookups, real, realNearest } from './actions';
import { evaluate, type RunPolicy, type Verdict } from './evaluate';
import { fold, matches } from './glob';
import { neverAuto, type NeverContext } from './never';
import { widenProblem } from './scope';

/**
 * `key`: `diff:<repo>:<path>:<reason>` for a file, approved for the whole ticket; for path `.`,
 * `diff:<repo>:.:<reason>:<run id>:<detail>`, approved for that run and that finding only.
 * `fixed`: no approval can cover it (the answers are reject and cancel).
 */
export interface Violation { repo: string; path: string; reason: 'never_auto' | 'power' | 'ask_first' | 'fence'; detail: string; key: string; fixed?: true }

export interface StageDiff {
  runId: number; changes: Change[]; added: string[]; merges: number; headMoved: boolean; branch: string | null; readable: boolean; baseTops: string[];
  /** What git ignores in the worktree and was not there at the stage's base. */
  ignored: string[];
  /** Watched files (`watches`) added, changed or removed since the base, wherever they lie. */
  watched: Change[];
  /** The watched files could not be looked for: the worktrees are too large (secrets.ts), or hooks are kept in a folder that is not looked into. */
  unseen: boolean;
  /** The folder `core.hooksPath` names, from the top of the worktree, when it lies in it (`` is the top itself). */
  hooksPath: string | null;
}

const SKIPPED_TEST = /\.(skip|only)\(|\bx(it|describe|test)\(|@pytest\.mark\.skip|@unittest\.skip|\bt\.Skip\(|#\[ignore\]/;
const BULK = 10;
const MAX_JUDGED = 2000;
/**
 * Files that make git, or a hook manager, run a program when the daemon commits the stage, outside
 * every sandbox: attributes choose a configured filter per file, `.gitmodules` configures
 * submodules, and husky, pre-commit and lefthook read their hooks from these. A change to one needs
 * a human before the commit. Out of reach: what such a hook goes on to run (`npm test`, a
 * `lint-staged` entry in `package.json`, the project's own scripts) is the project's code, as at a check.
 */
const HOOK_FILES = ['**/.gitattributes', '**/.gitmodules', '**/.husky/**', '**/.pre-commit-config.yaml', '**/lefthook.yml', '**/lefthook.yaml',
  '**/.lefthook.yml', '**/.lefthook.yaml', '**/lefthook-local.yml', '**/lefthook-local.yaml'];
const AT_COMMIT = 'config: git or a hook manager reads this file when the stage is committed';
const hookFile = (path: string): boolean => HOOK_FILES.some(p => matches(p, fold(path)));
const tidy = (entry: string): string => entry.replace(/^\.\/+/, '').replace(/\/+$/, '');

/** Whether the diff check watches the real path `path` wherever it lies: the never-auto list keeps it from being written, or it runs at a commit. */
export function watches(ctx: NeverContext, hookDirs: string[], path: string): boolean {
  return neverAuto({ kind: 'write', path }, ctx) !== null || hookFile(path.slice(1)) || hookDirs.some(dir => inside(dir, path));
}

/** Whether a stage that changed `rel` (from the top of its worktree) may have skipped a test: only added lines of test files are read. */
export function isTestFile(ctx: NeverContext, worktree: string, rel: string): boolean {
  return neverAuto({ kind: 'write', path: join(worktree, rel), remove: true }, ctx) === 'tests';
}

/**
 * What of a stage's diff in one worktree needs a human, less the findings whose key is in `granted`.
 * `policy`: the run's, with its grants emptied and not over budget.
 */
export function checkDiff(policy: RunPolicy, wt: { repo: string; path: string; branch: string }, diff: StageDiff, granted: string[]): Violation[] {
  const found: Violation[] = [];
  const add = (v: Omit<Violation, 'key'>): void => {
    const key = v.path === '.' ? `diff:${wt.repo}:.:${v.reason}:${diff.runId}:${v.detail}` : `diff:${wt.repo}:${v.path}:${v.reason}`;
    // No approval is recorded for a name `widen` would refuse, nor for one that reads as a path-`.` key.
    const cannot = v.path !== '.' && (v.path.startsWith('.:') || ((v.reason === 'fence' || v.reason === 'ask_first') && widenProblem({ path: v.path }) !== null));
    if (!found.some(f => f.key === key)) found.push({ ...v, key, ...(cannot ? { fixed: true as const } : {}) });
  };
  const whole = (reason: Violation['reason'], detail: string, fixed?: true): void => add({ repo: wt.repo, path: '.', reason, detail, ...(fixed ? { fixed } : {}) });
  const done = (): Violation[] => found.filter(v => !granted.includes(v.key));
  if (!diff.readable) {
    whole('fence', 'the stage\'s changes could not be read');
    return done();
  }

  const root = real(wt.path);
  const denied = (path: string, v: Verdict, lead = '', fixed = false): void => {
    if (v.decision !== 'deny') return;
    const always = fixed || v.reason === 'hard' || (v.reason === 'fence' && v.repo === null);
    const detail = v.reason === 'hard' ? v.message : v.reason === 'ask_first' ? v.category : v.title;
    add({ repo: wt.repo, path, reason: v.reason === 'hard' ? 'never_auto' : v.reason, detail: `${lead}${detail}`, ...(always ? { fixed: true as const } : {}) });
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

  const n = diff.changes.length + diff.ignored.length + diff.watched.length;
  if (n > MAX_JUDGED) whole('fence', `${n} files changed: too many to judge`);
  const fence = Object.hasOwn(policy.fence, wt.repo) ? policy.fence[wt.repo]! : [];
  // A new top-level folder, as the hook's rule has it: a file at the top itself makes none.
  const top = (rel: string, folder = rel.includes('/')): void => {
    const segment = rel.split('/')[0]!;
    if (!folder || diff.baseTops.includes(segment) || fence.some(e => e !== '.' && inside(segment, tidy(e)))) return;
    add({ repo: wt.repo, path: segment, reason: 'fence', detail: `new top-level folder or file ${segment}` });
  };
  const atCommit = (rel: string): boolean =>
    hookFile(rel) || (diff.hooksPath !== null && (diff.hooksPath === '' ? !rel.includes('/') : inside(diff.hooksPath, rel)));

  for (const c of n > MAX_JUDGED ? [] : diff.changes) {
    if (c.gitlink) {
      add({ repo: wt.repo, path: c.path, reason: 'never_auto', detail: 'config: a submodule entry was added, changed or removed' });
      continue;
    }
    // First, so that it is what the human reads when the never-auto list names the file too.
    for (const rel of c.status === 'R' ? [c.from!, c.path] : [c.path]) {
      if (atCommit(rel)) add({ repo: wt.repo, path: rel, reason: 'never_auto', detail: AT_COMMIT });
    }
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
    if (seen.has(c.path)) continue; // judged with the tree
    if (atCommit(c.path)) add({ repo: wt.repo, path: c.path, reason: 'never_auto', detail: AT_COMMIT });
    denied(c.path, evaluate(policy, c.status === 'D' ? { kind: 'write', path: join(root, c.path), remove: true } : { kind: 'write', path: join(root, c.path) }));
  }
  if (diff.unseen) whole('fence', 'the worktree could not be looked through for the secret, agent and hook files that git ignores');

  for (const line of diff.added.filter(l => SKIPPED_TEST.test(l)).slice(0, 20)) whole('never_auto', `a test was skipped or narrowed: ${line.trim().slice(0, 80)}`);
  const renames = diff.changes.filter(c => c.status === 'R').length;
  if (renames > BULK) whole('fence', `${renames} files moved or renamed`);
  if (diff.headMoved && !policy.can.includes('commit')) whole('power', 'committed without the commit power');
  if (diff.branch !== wt.branch) whole('never_auto', `left the ticket branch for ${diff.branch ?? 'a detached head'}`);
  if (diff.merges > 0) whole('never_auto', 'merge commit');
  return done();
}
