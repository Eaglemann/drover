/**
 * The one policy function. The agents' pre-tool hooks call it before an action and the diff check
 * calls it after each stage; no rule lives anywhere else. What it does not recognise it denies.
 *
 * What the hook does for a shell command, and what it does not. Three hostile reviews showed that
 * reading the text of a shell line cannot be made a wall, for any persona. So a shell command
 * (`Bash`) is screened here and contained by the agent's sandbox: no network, and writes only in
 * the worktrees and the run directory. Under Claude Code a persona without write powers is given a
 * sandbox that cannot write the worktrees either; under Codex its sandbox can, and the check of
 * the diff after the stage is what stops a change there. Reads are another matter: Codex's
 * sandbox denies none, and Claude Code's denies only what the launch settings name (the
 * read-deny rules, Task 15). For a shell read that gets past this screening the policy relies on
 * those rules for: other tickets' folders, `<ticket>/scopes/**`, the database, the key, and the
 * secret files in the worktrees and under the home folder. Where a rule is missing, such a read
 * succeeds and stays on the machine. What this policy still does, for every persona: it refuses
 * or asks about what is written plainly (a push, a deploy, a deletion outside, a secret or one of
 * drover's files by name), keeps a persona without `run_tests` to the read class as far as text
 * can tell, answers quickly, and claims no more than that. The task report lists what it does not
 * see and what stops each of those.
 *
 * The file tools are another matter and are judged exactly, for every persona: `Read`, `Write`,
 * `Edit`, `NotebookEdit`, `Grep`, `Glob` and `apply_patch` are not held by the shell's sandbox
 * under Claude Code. Their arguments are judged as the tool will use them, or refused: a path is
 * taken by its real path, and a spelling the agent's program would first have to tidy (a `~`,
 * spaces around it, a control character, a padded patch line) is refused, not imitated; so is an
 * argument that says where on a tool that has no such argument. A name filter is trusted only as
 * far as every matcher reads it alike: patterns of letters, digits, `_ . - /`, `*` and plain
 * brace lists are matched here, against the secret files that are there; a filter with anything
 * else in it is taken as the widest search it could be, a negation narrows nothing, a ripgrep
 * `type` narrows nothing (which names it takes in is ripgrep's table, not drover's), and a list is
 * judged whole and piece by piece. A path that starts where drover does not look (another volume,
 * `/proc`, a second name for the disk) is refused too.
 *
 * One call asks the file system at most `MAX_LOOKUPS` times (see `lookups` in actions.ts); a call
 * over that, a path with more than 64 parts, a command naming more than 4000 path parts or 32
 * wildcard words (64 patterns once brace lists are written out), or a patch of more than 1 MiB or
 * 2000 files, is denied before the work is done.
 */
import { basename, dirname, join, resolve } from 'node:path';
import { realVault, underTest } from '../config/vault';
import { seatIdOf, turnIdOf } from '../paths';
import type { AgentKind, Power } from '../types';
import { type Action, actionKey, findUnder, inside, kindOf, looksInto, lookups, MAX_COMMAND, Over, patchActions, real, realNearest, realPaths, ruleSpot } from './actions';
import { fold, globBase, matches } from './glob';
import { neverAuto, type SecretFile } from './never';
import { classify, KEPT_REFS_DENIED, keptRefs, parse } from './shell';

export interface RunPolicy {
  agent: AgentKind; can: Power[]; cli: string; cwd: string;   // the diff check builds a policy for fake, opencode and cursor runs too
  // `cwd` is where the agent's commands run: for a hook call the hook input's `cwd`, which a `cd` in an earlier command may have moved.
  stateDir: string; ticketDir: string; runDir: string; projectRoot: string;
  worktrees: { repo: string; path: string }[];
  fence: Record<string, string[]>;                 // repo -> paths relative to its worktree; '.' is the whole repo
  askFirst: Record<string, string[]>;              // category -> patterns
  approved: { repo: string; path: string }[];      // ask-first files the human approved for this ticket: each covers exactly that path, nothing under it
  neverAutoExtra: string[];
  grants: string[];                                // action keys with a grant in state 'granted' for this run
  /**
   * The human's standing rules for this run's persona in its project (engine/grants.ts): each one exact shell command text, run from `dir`
   * of the worktree of `repo` (actions.ts `ruleSpot`). Weaker than a grant: judged after the hard denials, the never-auto rules and every
   * ask-first rule the command meets, it stands in only for what it was made from: one missing power, or writes outside the fence. Left out: none.
   */
  rules?: { id: number; repo: string; dir: string; command: string; lifts: string }[];   // `lifts`: the one power it stands in for, or `fence`
  overBudget: boolean;
  /** A judge is seated on what this run reported (daemon/agents.ts `decide`): until its verdict is in, the run's agent is denied everything but its own drover command. */
  reviewed?: boolean;
  /**
   * The files in the worktrees that match the secrets list (`.env`, keys, logins), by real path, as
   * the daemon found them when the run started, each with whether git ignores it; null, or left
   * out, when it does not know (not looked, or more than its cap). A search that would read one of
   * them asks first: ripgrep, the Grep tool and `git grep` read none that git ignores, `grep -r`
   * and `find -exec` read all. When the files are not known, every search of a folder asks.
   */
  secretFiles?: SecretFile[] | null;
  /**
   * A `.ignore` or `.rgignore` file lies somewhere in a worktree. ripgrep reads those besides git's
   * own ignore files, and one line in them (`!.env`) makes it read a file git ignores: with this set,
   * `ignored` in `secretFiles` counts for nothing in a search by `Grep` or `rg`. Left out or false:
   * there is none. For the daemon to fill from its listing.
   */
  searchIgnores?: boolean;
  /**
   * Set for a run of the `pr` stage whose persona holds `edit_docs`: the ticket's key and the repos that had `ARCHITECTURE.md` or
   * `docs/decisions` when the ticket started and have an important change a human approved (engine/records.ts `recordRepos`). In those repos a decision record of the ticket (`isRecord`) is written with no ask and
   * outside the fence.
   */
  records?: { key: string; repos: string[] };
  /**
   * A keeper seat's (run-policy.ts `keeperPolicy`, chosen by the seat's role): the knowledge vault, a real path. A file strictly inside it may be
   * written when the policy also holds `write_vault`; the never-auto rules know it as one more tree (its agent files, its secret-named files).
   */
  vault?: string;
  /**
   * What the vault's owner had uncommitted when the seat started, as real paths (a path that ends in `/`: everything under it), and the
   * daemon-written file that lists them for the agent. A write of one is a hard denial (`VAULT_DIRTY`), by a file tool or a command.
   */
  vaultDirty?: { paths: string[]; file: string };
  /** The files git ignores in the vault, as they were when the seat started, as real paths: no commit holds them, so an overwrite could not be undone. A write of one is a hard denial (`VAULT_IGNORED`). */
  vaultIgnored?: string[];
  /** Under test (`underTest`): the folder no agent's call may name, the real vault unless a test passes a stand-in. Compared as a string, never looked at. */
  guarded?: string;
}

export type Verdict =
  | { decision: 'allow'; uses?: string; rules?: number[] }   // `uses`: the grant key it spends; `rules`: the standing rules that allowed it, which nothing spends
  | { decision: 'deny'; reason: 'hard'; message: string }
  | { decision: 'deny'; reason: 'never_auto'; key: string; title: string }
  | { decision: 'deny'; reason: 'power'; key: string; title: string; power: Power }   // `power`: the one missing
  | { decision: 'deny'; reason: 'fence'; key: string; title: string; repo: string | null; path: string }   // repo null: outside every worktree, path absolute; else path relative to the repo's worktree
  | { decision: 'deny'; reason: 'ask_first'; key: string; category: string; repo: string; path: string };

const hard = (message: string): Verdict => ({ decision: 'deny', reason: 'hard', message });
const NONE: ReadonlySet<string> = new Set();
const OWN = "drover's own files are not yours to touch: ";
/**
 * A path as a disk that folds names takes it: case and unicode form folded (`fold`), and the code points HFS+ ignores in a name taken
 * out (zero-width and direction marks), so that `.g<U+200C>it` is `.git` here as it is there.
 */
const named = (path: string): string => fold(path).replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, '');
const tidy = (entry: string): string => entry.replace(/^\.\/+/, '').replace(/\/+$/, '');
/** `entry` of a fence is `path` or a folder containing it. */
const covers = (entry: string, path: string): boolean => inside(tidy(entry), path);
const POINTER = "The .git file of a worktree is drover's own: it names that worktree's git directory. The action is denied.";
export const GUARDED = 'Under test the real vault is neither read nor written. The action is denied.';
export const VAULT_DIRTY = (file: string): string =>
  `This note has changes of its owner's that are not committed yet, so it cannot be written in this run. The notes this holds for are listed in ${file}. Write a new note, or leave it.`;
export const VAULT_IGNORED = 'git ignores this file in the vault, so nothing could bring back what you overwrite. It cannot be written. Write a note at another path.';
const VAULT_GIT = 'The vault\'s .git folders are never written by an agent: drover commits what you wrote. The action is denied.';
const VAULT_HEAD = 'No file named HEAD is written in the vault: git takes a folder that holds one for a repository. Give the note another name.';
const VAULT_IGNORE = 'What the vault\'s git ignores is its owner\'s to say: no .gitignore is written there by an agent. The action is denied.';
export const VAULT_DOT = 'Notes do not live in dot files or dot folders: no path with a part that starts with a dot is written in the vault. Give the note another path.';
const REVIEWED = 'Your work is being reviewed: nothing may be read, changed or run until its verdict is in. Stop and wait; you will be told.';
const TICKET_FILES = ['ticket.md', 'scope.json', 'repos.json', 'worktrees.txt', 'reject.human.json', 'evidence.md', 'brief.md'];
const TICKET_FOLDERS = ['notes', 'feedback', 'results', 'asks', 'traces', 'vault', 'outputs'];
const FILE_FLAGS = ['--summary-file', '--body-file', '--artifact'];

/** Whether `text` spells one of `dirs` out, other than as the start of one of `except`. Case is ignored; option letters may be glued on in front. */
function spells(text: string, dirs: string[], except: string[]): boolean {
  const low = text.toLowerCase();
  const at = (dir: string, i: number): boolean => low.startsWith(dir.toLowerCase(), i) && !/[\w.-]/.test(low[i + dir.length] ?? ' ')
    && (!/[\w.~\/-]/.test(low[i - 1] ?? ' ') || /(^|[^\w.~\/-])-[a-z]+$/.test(low.slice(Math.max(0, i - 40), i)));
  for (let i = low.indexOf('/'); i >= 0; i = low.indexOf('/', i + 1)) {
    if (dirs.some(dir => at(dir, i)) && !except.some(dir => at(dir, i))) return true;
  }
  return false;
}

/** Whether `text` holds `word` standing as a word of its own somewhere: no letter or digit right before or after it. */
export function standsAlone(text: string, word: string): boolean {
  if (word === '') return false;
  const alnum = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}]/u.test(c);
  for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) if (!alnum(text[i - 1]) && !alnum(text[i + word.length])) return true;
  return false;
}

const RECORD = /^docs\/decisions\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\.md$/;
/**
 * Whether `rel` (from the top of a worktree) names a decision record of the ticket `key`: `docs/decisions/<name>.md`, one level deep,
 * the name plain letters, digits, `.`, `_` and `-`, and holding the key with no letter or digit right before or after it, so that
 * S-1's record is not S-10's (`.`, `_` and `-` are edges and key characters both, so S-1 also owns `S-1-2.md`). Compared as written:
 * another case or a look-alike character is another path.
 */
export function isRecord(rel: string, key: string): boolean {
  const name = RECORD.exec(rel)?.[1];
  return name !== undefined && standsAlone(name, key);
}

/** The verdict on a tool call: every action it yields must be allowed. This is what a hook calls. An allow names every standing rule any of its actions was allowed by. */
export function evaluateAll(p: RunPolicy, actions: Action[]): Verdict {
  return bounded(p, () => {
    const verdicts = actions.map(a => evaluate(p, a));
    const denied = verdicts.find(v => v.decision === 'deny');
    if (denied) return denied;
    const allowed = verdicts.find(v => v.decision === 'allow' && v.uses !== undefined) ?? { decision: 'allow' };
    const rules = [...new Set(verdicts.flatMap(v => (v.decision === 'allow' ? v.rules ?? [] : [])))];
    return rules.length ? { ...allowed, rules } : allowed;
  });
}

/** One call of the policy: over its lookups, wherever that shows, it is a denial. */
function bounded(p: RunPolicy, fn: () => Verdict): Verdict {
  try {
    return lookups(roots(p), fn);
  } catch (e) {
    if (!(e instanceof Over)) throw e;
    return hard('drover does not judge a call that names this many paths, or a path this deep. Name fewer files, by shorter paths.');
  }
}

const roots = (p: RunPolicy): string[] => [p.stateDir, p.ticketDir, p.runDir, p.projectRoot, p.cwd, ...p.worktrees.map(w => w.path), ...(p.vault === undefined ? [] : [p.vault])];
/** What the agent is told when a name filter outside the simple grammar made a search of secret files the widest it could be. */
export const UNREAD_FILTER = 'secrets: name pattern not readable by drover. Use letters, digits, `. _ - / @ + ( ) =`, `*`, `{a,b}`, no spaces, at most 16 path parts and 4 star-only parts; or narrow `path`';
const COMMITS = 'drover commits this stage\'s changes itself when the stage passes: do not stage or commit with git (git add, git commit).';
const UNPLACED = (path: string, under: string): string => `That path is under a location drover does not resolve: ${path.slice(0, 80)}. Use the file's path under ${under} or your home folder.`;

/**
 * Decides one action of one stage run. Every folder of the policy is compared by its real path, and
 * so is the action's path: the folders above it are resolved here, and when its last part is a
 * symlink both the link and where it leads are judged.
 */
export function evaluate(p: RunPolicy, a: Action): Verdict {
  return bounded(p, () => judge(p, a));
}

function judge(p: RunPolicy, a: Action): Verdict {
  // Under test, the folder tests stay out of: judged first and as text alone (tidied, case folded), so that nothing below asks the disk about it.
  if (underTest()) {
    const guard = fold(resolve(p.guarded ?? realVault()));
    if ((a.kind === 'read' || a.kind === 'write') && typeof a.path === 'string' && inside(guard, fold(resolve(p.cwd, a.path)))) return hard(GUARDED);
    if (a.kind === 'shell' && typeof a.command === 'string' && fold(a.command).includes(guard)) return hard(GUARDED);
  }
  if (a.kind === 'shell' && (typeof a.command !== 'string' || a.command.length > MAX_COMMAND || a.command.includes('\0'))) {
    return hard('drover does not judge a command of this size or shape.');
  }
  if (p.overBudget && !(a.kind === 'shell' && classify(a.command, p.cli) === 'drover')) return hard('This ticket is over its token budget. Stop and wait.');
  if (p.reviewed && !(a.kind === 'shell' && classify(a.command, p.cli) === 'drover')) return hard(REVIEWED);

  const state = real(p.stateDir);
  const ticket = real(p.ticketDir);
  const run = real(p.runDir);
  // a call may name the folder it runs in (Codex `workdir`): that is then where its relative paths start, judged like a `cd` below
  const cwd = real(a.kind === 'shell' && a.cwd !== undefined ? a.cwd : p.cwd);
  const worktrees = p.worktrees.map(w => ({ repo: w.repo, path: real(w.path) }));
  const vault = p.vault === undefined ? null : real(p.vault);
  /**
   * What no write reaches inside the vault, by a file tool or a command, before any other rule of it: a path its owner has uncommitted
   * (compared folded: another case or unicode form of a name is the same note on most disks), a `.git` folder at any depth, a file git
   * ignores there (nothing could bring it back), a file
   * named `HEAD` (with it a folder can pass for a git directory), a `.gitignore` (it would hide files from drover's commit and check) and any
   * path with a part that starts with a dot (`VAULT_DOT`). Null for a path that is not in the vault, and for one none of these names.
   */
  const ignored = new Set((p.vaultIgnored ?? []).map(named));
  const vaultDenied = (path: string): Verdict | null => {
    if (vault === null || path === vault || !inside(vault, path)) return null;
    const at = named(path);
    if (p.vaultDirty?.paths.some(d => inside(named(d).replace(/\/+$/, ''), at))) return hard(VAULT_DIRTY(p.vaultDirty.file));
    if (at.split('/').includes('.git')) return hard(VAULT_GIT);
    if (ignored.has(at)) return hard(VAULT_IGNORED);
    const name = named(basename(path));
    if (name === 'head') return hard(VAULT_HEAD);
    if (name === '.gitignore') return hard(VAULT_IGNORE);
    // A dot folder is where an editor, a host or a tool of the owner's keeps what it runs (`.obsidian`, `.github`, `.vscode`): no note lives in one.
    return named(path.slice(vault.length + 1)).split('/').some(part => part.startsWith('.')) ? hard(VAULT_DOT) : null;
  };
  const never = { cwd, worktrees: [...worktrees.map(w => w.path), ...(vault === null ? [] : [vault])], runDir: run, projectRoot: p.projectRoot, extra: p.neverAutoExtra, secretFiles: p.secretFiles, searchIgnores: p.searchIgnores, ticketDir: ticket };
  const ownRun = dirname(run) === ticket ? /^(\d+)-/.exec(basename(run)) : null;
  // A supervisor turn's directory (`sup-<n>`), or a seat's (`seat-<n>`): it may read every stage run directory of its ticket.
  const turn = dirname(run) === ticket && (turnIdOf(run) !== null || seatIdOf(run) !== null);
  // In the ticket's own folder the refusal says what may be read and where to write.
  // `vault/` holds what the vault's owner has uncommitted, by name: the keeper seat's alone to read.
  const folders = TICKET_FOLDERS.filter(f => f !== 'vault' || vault !== null);
  const own = (path: string): Verdict => hard(inside(ticket, path)
    ? `${OWN}${path}. Of this ticket's folder you may read ${TICKET_FILES.join(', ')}, ${folders.map(f => `${f}/`).join(', ')} and the run directories so far; write only inside ${run}.`
    : `${OWN}${path}`);

  /**
   * What a path may do in drover's own folder; null when it has nothing to do with it. Readable: the
   * ticket's own text, notes and asks, and the run directories up to this run (every one, for a turn or a seat).
   * Writable: this run's directory. `deep`: everything under the path is reached (a search, a recursive
   * command, a wildcard).
   */
  const ownFiles = (path: string, write: boolean, deep: boolean, whole = false): 'allow' | 'deny' | null => {
    const reach = globBase(path) ?? path;
    if (!inside(state, reach)) return inside(reach, state) && (deep || reach !== path) ? 'deny' : null;
    // strictly inside the run directory; a wildcard there (`rm <run>/*`) names only what is inside
    if (write) return inside(run, reach) && (whole || reach !== run || reach !== path) ? 'allow' : 'deny';
    if (reach === ticket || !inside(ticket, reach)) return 'deny';
    const [top = '', ...rest] = reach.slice(ticket.length + 1).split('/');
    const earlier = /^(\d+)-/.exec(top);
    if (folders.includes(top) || (rest.length === 0 && TICKET_FILES.includes(top))) return 'allow';
    return inside(run, reach) || (earlier && (turn || (ownRun && Number(earlier[1]) <= Number(ownRun[1])))) ? 'allow' : 'deny';
  };

  const worktreeOf = (path: string, whole = false) => worktrees.filter(w => inside(w.path, path) && (whole || w.path !== path)).sort((x, y) => y.path.length - x.path.length)[0];
  /** The ask-first category of a path in a worktree, unless the human approved that very file. */
  const important = (repo: string, rel: string): string | undefined => {
    const matching = (pattern: string): boolean => matches(pattern, rel) || matches(fold(pattern), fold(rel));
    const category = Object.keys(p.askFirst).find(c => p.askFirst[c]!.some(matching));
    // An approval is for the one file it names, never for what lies under a folder of that name; only a fence entry covers a folder.
    return category !== undefined && !p.approved.some(e => e.repo === repo && tidy(e.path) === rel) ? category : undefined;
  };

  /**
   * Steps 6 to 9 for a write of the real path `path`, under the grant key `key`; `subject` is what a title shows. `remove`: it takes the path away.
   * `lifts`: a command's write judged again under standing rules (see the end of `judge`): the powers they name, and the fence when one names it, deny nothing; all else is judged as ever.
   */
  const judgeWrite = (path: string, key: string, subject: string, whole = false, remove = false, restores = false, lifts: ReadonlySet<string> = NONE): Verdict => {
    const worktree = worktreeOf(path, whole);
    // The vault, for the seat that keeps it: a file strictly inside it (what it may not write there was refused before this: `vaultDenied`, the never-auto rules).
    if (!worktree && vault !== null && p.can.includes('write_vault') && path !== vault && inside(vault, path) && !whole && !remove) return { decision: 'allow' };
    if (!worktree) return { decision: 'deny', reason: 'fence', key, title: `edit outside the worktrees: ${path}`, repo: null, path };
    const rel = path.slice(worktree.path.length + 1) || '.';
    const { repo } = worktree;
    if (!p.can.includes('edit_code')) {
      const power: Power = rel === 'ARCHITECTURE.md' || rel.startsWith('docs/decisions/') ? 'edit_docs' : 'edit_code';
      if (!p.can.includes(power) && !lifts.has(power)) return { decision: 'deny', reason: 'power', key, title: `outside powers (${power}): ${subject}`, power };
    }
    // A decision record of the ticket, made or changed by the pr stage's persona in a repo with an approved important change: no ask, and
    // outside the fence (spec section 12, layer 4). Its removal, and everything else that persona writes, is judged as any write is.
    if (!remove && !restores && !whole && p.records?.repos.includes(repo) && isRecord(rel, p.records.key)) return { decision: 'allow' };
    const category = restores ? undefined : important(repo, rel);
    if (category !== undefined) return { decision: 'deny', reason: 'ask_first', key, category, repo, path: rel };
    const fence = Object.hasOwn(p.fence, repo) ? p.fence[repo]! : [];
    const top = rel.split('/')[0]!;
    // a new top-level folder is made only by creating something in it: taking away what is not there makes none
    const newFolder = !remove && top !== rel && kindOf(join(worktree.path, top)) === null;
    const fenced = rel === '.' ? fence.includes('.') : fence.some(e => e === '.' || covers(e, rel));
    if (!lifts.has('fence') && (!fenced || (newFolder && !fence.some(e => e !== '.' && inside(top, tidy(e)))))) {
      return { decision: 'deny', reason: 'fence', key, title: `edit outside the fence: ${repo}:${rel}`, repo, path: rel };
    }
    return { decision: 'allow' };
  };

  /** A read or a write of one real path. */
  const judgeFile = (file: Extract<Action, { kind: 'read' | 'write' }>, path: string): Verdict => {
    // A file tool is not held by the shell's sandbox: no path under a second name for the disk, and none whose start drover cannot place.
    if (!looksInto(path)) return hard(UNPLACED(path, worktrees[0]?.path ?? cwd));
    const kept = file.kind === 'write' ? vaultDenied(path) : null;
    if (kept) return kept;
    // git runs what a `.git` folder's config names, wherever the folder lies: a file tool makes or changes none, the run directory included
    if (file.kind === 'write' && named(path).split('/').includes('.git')) return hard(`drover does not let a file tool write inside a .git folder: ${path.slice(0, 80)}`);
    const mine = ownFiles(path, file.kind === 'write', file.kind === 'read' && (file.search !== undefined || file.names !== undefined || file.wide === true || file.list === true));
    const judged = { ...file, path };
    // The run directory is the agent's to write, but not as a place for files an agent program reads its orders from.
    if (mine === 'allow' && file.kind === 'write' && neverAuto(judged, never) === 'config') return hard(`drover does not let a file tool write an agent or project config file in the run directory: ${path.slice(0, 80)}`);
    if (mine) return mine === 'allow' ? { decision: 'allow' } : own(path);
    const key = actionKey(judged);
    if (p.grants.includes(key)) return { decision: 'allow', uses: key };
    const subject = path.length > 80 ? `…${path.slice(-79)}` : path;
    const rule = neverAuto(judged, never);
    // A filter drover does not read made the search the widest it could be: no ask, since a human could not be shown what it lets in.
    // The agent is told what would not be denied.
    if (rule === 'secrets' && file.kind === 'read' && file.wide) return hard(UNREAD_FILTER);
    if (rule) return { decision: 'deny', reason: 'never_auto', key, title: `${rule}: ${subject}` };
    if (file.kind === 'write') return judgeWrite(path, key, subject, false, file.remove === true);
    return p.can.includes('read_code') ? { decision: 'allow' } : { decision: 'deny', reason: 'power', key, title: `outside powers (read_code): ${subject}`, power: 'read_code' };
  };

  if (a.kind === 'read' || a.kind === 'write') {
    const places: string[] = [];
    try {
      if (a.path.includes('\0')) throw new Error('null byte');
      const name = basename(a.path);
      const self = name === '.' || name === '..' ? realNearest(a.path) : join(realNearest(dirname(a.path)), name);
      places.push(self);
      if (kindOf(self) === 'link') places.push(...realPaths('/', self).filter(to => to !== self));
    } catch (e) {
      if (e instanceof Over) throw e;
      return hard(`drover cannot tell where this path leads: ${String(a.path).slice(0, 80)}`);
    }
    const verdicts = places.map(path => judgeFile(a, path));
    return verdicts.find(v => v.decision === 'deny') ?? verdicts[0]!;
  }
  if (a.kind === 'tool') {
    if (typeof a.why === 'string') return hard(a.why);
    return hard(a.name === 'AskUserQuestion'
      ? `Ask through drover instead: ${p.cli} ask --type question|choice --title "<short>".`
      : `drover does not allow the ${String(a.name).slice(0, 80)} tool.`);
  }
  if (a.kind !== 'shell') return hard('drover does not know this kind of action.');

  if (a.cwd !== undefined) {
    if (!looksInto(cwd)) return hard(UNPLACED(cwd, worktrees[0]?.path ?? run));
    if (ownFiles(cwd, false, false) === 'deny') return own(cwd);
  }
  const parsed = parse(a.command, p.cli, cwd, run);
  if (a.cwd !== undefined) parsed.cds.push(cwd);
  const alone = turn
    ? `Run ${p.cli} ${seatIdOf(run) === null ? 'propose' : 'done'} alone, with its arguments in plain single or double quotes: no $(...), backticks, redirection or second command.`
    : `Run ${p.cli} done or ${p.cli} ask alone, with its arguments in plain single or double quotes: no $(...), backticks, redirection or second`
      + ` command. Long text goes in a file in your run directory: done --summary-file <file>, ask --body-file <file>.`;
  if (parsed.cls === 'drover') {
    // Its file arguments are read by the command, outside any sandbox: only files of the run directory.
    const args = parsed.commands[0]!.args;
    for (let i = 0; i < args.length; i++) {
      const flag = FILE_FLAGS.find(f => args[i] === f || args[i]!.startsWith(`${f}=`));
      if (!flag) continue;
      const file = args[i] === flag ? args[i + 1] ?? '' : args[i]!.slice(flag.length + 1);
      let inRun = flag === '--body-file' && file === '-';
      try {
        inRun ||= realPaths(cwd, file).every(to => to !== run && inside(run, to));
      } catch (e) {
        if (e instanceof Over) throw e; // cannot be resolved: not in the run directory
      }
      if (!inRun) return hard(`${flag} must name a file in your run directory, ${run}.`);
    }
    return { decision: 'allow' };
  }
  // The run's own command in any other place or shape: say how it is used, whatever else is wrong with the line.
  if (parsed.cliUsed) return hard(alone);
  const plainly = (why: string): Verdict => hard(`drover cannot judge this command: ${why}. Write it plainly: one command, or a few joined by &&, ; or |,`
    + ' with arguments in plain single or double quotes; no $..., backticks, (...), {...} or here-documents.');
  if (parsed.over) return plainly(parsed.over);
  // The refs of the rounds drover kept: no grant allows such a command and no ask is raised for it, so this stands before both.
  if (keptRefs(parsed)) return hard(KEPT_REFS_DENIED);
  for (const c of parsed.commands) {
    const wrong = c.writes.find(t => ownFiles(t.path, true, false, t.within) === 'deny');
    if (wrong) return own(wrong.path);
    for (const q of c.named) {
      // `ls <ticket>`: the names in the ticket folder are no secret; what lies deeper is judged when it is named
      const mine = c.name === 'ls' && !c.descends && q === ticket && !parsed.unread ? 'allow' : ownFiles(q, false, c.descends);
      if (mine === 'deny') return own(q);
      // Of the ticket folder outside the run directory, a file may be named only by a command that reads and does nothing else, and by `cp`
      // as what it copies from: never by another program, as a redirection, or in a line that is more than plain commands.
      if (mine === 'allow' && !inside(run, globBase(q) ?? q) && (parsed.unread || c.redirected.includes(q) || !(c.cls === 'read' || c.copied.includes(q)))) return own(q);
    }
  }
  const kept = parsed.commands.flatMap(c => c.writes).map(t => vaultDenied(t.path)).find(v => v !== null);
  if (kept) return kept;
  // `echo <state>/*`, `test -r <state>/human.key`: text to those programs, but the shell lists the names and the test tells what is there
  const peeked = parsed.commands.flatMap(c => c.mentioned).find(q => ownFiles(q, false, false) === 'deny');
  if (peeked !== undefined) return own(peeked);
  // A worktree's `.git` file, named by anything but a read: denied outright, before any grant or rule a human could lift (launch.ts has the same for the sandbox).
  const pointers = worktrees.map(w => join(w.path, '.git'));
  const names = (c: { named: string[]; args: string[] }): string[] => [...c.named, ...c.args.map(w => resolve(cwd, w))];
  if (parsed.cls !== 'read' && (parsed.commands.some(c => names(c).some(n => pointers.includes(n))) || parsed.loose.some(t => /(^|[\s'"=<>/])\.git(\s|['"<>;|&)]|$)/.test(t)))) return hard(POINTER);
  if (spells(a.command, [state, p.stateDir], [ticket, p.ticketDir])) return own(state);
  // a second name for the disk (`/Volumes/<disk>/...`, `/proc/<pid>/root/...`): refused where the line is held to reading, asked about below otherwise
  const aliased = parsed.commands.find(c => c.elsewhere !== null)?.elsewhere;
  if (aliased != null && !p.can.includes('run_tests')) return hard(`That path is under a location drover does not resolve: ${aliased.slice(0, 80)}. Use the file's path under ${worktrees[0]?.path ?? cwd} or your home folder.`);
  if (parsed.unread) {
    // Where a path may be put together from a variable, the names of drover's own files are enough.
    const named = /human\.key|drover\.db|\/runs\/|\/scopes\//i.exec(a.command);
    if (named) return own(named[0]);
    // A persona that may run programs may write one as a shell line too; the rules below then screen it. Any other gets plain commands only.
    if (!p.can.includes('run_tests')) {
      const v = plainly('part of it cannot be read') as { message: string };
      return hard(parsed.writesFile ? `${v.message} Write files with the ${p.agent === 'codex' ? 'apply_patch' : 'Write'} tool, into your run directory ${run}.` : v.message);
    }
  }

  // A patch typed as a shell command (`apply_patch <<'EOF'`), which Codex applies as one: every file it names is judged as the patch tool's would
  // be, and then the line as the shell command it is.
  for (const c of parsed.commands) {
    if (c.name !== 'apply_patch' && c.name !== 'applypatch') continue;
    // one patch, in one place: with an argument and a here-document, or two arguments, which of them the program applies is its own business
    const bodies = [...(c.fed === undefined ? [] : [c.fed]), ...c.args];
    const body = bodies[0];
    // (standard input that is no terminal is a body too, and one drover does not read: a file, a descriptor, a pipe)
    if (c.vague || c.fedVague || c.fedFile || body === undefined || bodies.length !== 1) return hard('drover could not read that as a patch. Give apply_patch its patch as one literal here-document or argument.');
    const denied = patchActions(body, c.bases[0] ?? cwd).map(w => judge(p, w)).find(v => v.decision === 'deny');
    if (denied) return denied;
  }

  // Agents never commit: the daemon does, when the stage passes. No grant changes that.
  if (parsed.commands.some(c => c.cls === 'commit')) return hard(COMMITS);
  const key = actionKey({ ...a, cwd }); // where it runs is part of what a human approves
  if (p.grants.includes(key)) return { decision: 'allow', uses: key };
  const text = [...a.command.trim()];
  const subject = text.length > 80 ? `${text.slice(0, 79).join('')}…` : text.join(''); // a cut command says so: a title is not the whole of it
  const rule = neverAuto(a, never, parsed);
  if (rule === 'outside' && aliased != null) return { decision: 'deny', reason: 'never_auto', key, title: `outside: ${subject}: names a path under a location drover does not resolve` };
  if (rule === 'outside') return { decision: 'deny', reason: 'never_auto', key, title: `outside: ${subject}: writes outside the worktrees; scratch files belong in ${run}` };
  if (rule) return { decision: 'deny', reason: 'never_auto', key, title: `${rule}: ${subject}` };

  /** Steps 8 and 9: the class or power, then what the command writes. `lifts`: judged again under standing rules, with what they stand in for denying nothing. */
  const powerAndWrites = (lifts: ReadonlySet<string>): Verdict => {
    // A `cd`, or a `git -C`, is reading only when it stays in the worktrees or the ticket folder.
    // And `git` reads only in a worktree of the ticket: anywhere else the folder's own `.git/config` decides what it runs.
    const stays = parsed.cds.every(dir => inside(ticket, dir) || worktrees.some(w => inside(w.path, dir))) && parsed.gitDirs.every(dir => worktrees.some(w => inside(w.path, dir)));
    const cls = parsed.cls === 'read' && !stays ? 'exec' : parsed.cls;
    const power = ({ drover: null, read: 'read_code', commit: 'commit', exec: 'run_tests' } as const)[cls];
    if (power && !p.can.includes(power) && !lifts.has(power)) return { decision: 'deny', reason: 'power', key, title: `outside powers (${power}): ${subject}`, power };

    // What the command itself says it writes or deletes in a worktree is judged as that write.
    for (const t of parsed.commands.flatMap(c => c.writes)) {
      if (inside(run, t.path)) continue;
      // A path the command reaches through a symbolic link is not what its text named: no rule lifts the fence for it.
      const v = judgeWrite(t.path, key, subject, t.within, t.remove, t.restores, t.through ? new Set([...lifts].filter(l => l !== 'fence')) : lifts);
      if (v.decision === 'deny' || t.restores) {
        if (v.decision === 'deny') return v;
        continue; // committed content put back: nothing in the folder to ask about
      }
      // A folder or a wildcard taken away or put back: the ask-first files that are there go with it.
      const base = globBase(t.path);
      const dir = base ?? (t.remove || t.within ? t.path : null);
      if (dir === null || kindOf(dir) !== 'dir') continue;
      const asks = (file: string): boolean => {
        const worktree = worktreeOf(file);
        return worktree !== undefined && (base === null || matches(fold(t.path.slice(1)), fold(file.slice(1))))
          && (t.only === undefined || matches(fold(t.only), fold(basename(file)))) && important(worktree.repo, file.slice(worktree.path.length + 1)) !== undefined;
      };
      const found = findUnder(dir, asks);
      if (found !== null && found !== dir) return judgeWrite(found, key, subject, false, true, false, lifts);
      // too large to look through: taken to hold one
      const worktree = worktreeOf(dir, true);
      const category = Object.keys(p.askFirst)[0];
      if (found === dir && worktree && category !== undefined) return { decision: 'deny', reason: 'ask_first', key, category, repo: worktree.repo, path: dir.slice(worktree.path.length + 1) || '.' };
    }
    return { decision: 'allow' };
  };
  const verdict = powerAndWrites(NONE);
  // The standing rules of the human's for this exact text, run from this folder of this repo (RunPolicy `rules`). They are weaker than a
  // grant: they come after every hard denial and the never-auto rules above, and each stands in only for what it was made from, one power
  // or the fence. So where nothing but those denied, steps 8 and 9 are judged again with only those lifted: an ask-first file the command
  // writes, or one under what it removes, still asks (the first pass stops at the first denial, so it may not have looked), and so does any
  // other power or the fence when no rule names it. Their allow spends nothing (`rules`, not `uses`).
  if (verdict.decision !== 'deny' || (verdict.reason !== 'power' && verdict.reason !== 'fence')) return verdict;
  const spot = ruleSpot(worktrees, cwd);
  const standing = spot ? (p.rules ?? []).filter(r => r.repo === spot.repo && r.dir === spot.dir && r.command === a.command.replace(/\n$/, '')) : [];
  if (!standing.length) return verdict;
  const again = powerAndWrites(new Set(standing.map(r => r.lifts)));
  return again.decision === 'allow' ? { decision: 'allow', rules: standing.map(r => r.id) } : again;
}
