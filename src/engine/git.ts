import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { KEEP_ENV, runGroup } from './check';
import { ownDir } from './folder';
import { unsafeTyped } from './repo-config';

/**
 * A ticket's worktree as the daemon runs git on it after an agent may have edited it. `gitDir` is the
 * worktree's own git directory, found from the main repository (`gitDir` below), never through the
 * worktree's `.git`: an agent could put a repository of its own there, with its own config. `signal`
 * kills the command that is running; `until` is when the whole piece of work must be over.
 */
export interface Checkout { path: string; gitDir: string; signal?: AbortSignal; until?: number }
/** One path that differs between two trees. `link`: it is a symlink now, to this target as the tree holds it. `gitlink`: a submodule entry. `sha`: what it holds now (none when deleted). */
export interface Change { path: string; status: 'A' | 'M' | 'D' | 'R'; from?: string; link?: string; gitlink?: true; sha?: string }
/** `hooksPath`: `core.hooksPath` as configured, null when it is not set. */
export interface Facts { head: string | null; branch: string | null; hooksPath: string | null }
/** `ignored`: what git ignores in the worktree, a wholly ignored folder as one entry ending in `/`. `submodules`: the paths the index holds as submodule entries. */
export interface Snapshot { tree: string; ignored: string[]; submodules: string[] }
/**
 * `presentSkipAtBase`: the `presentSkip` list of the snapshot taken at the stage's base. In a sparse checkout a skip-worktree entry with
 * nothing on disk keeps its mark (outside the cone, no deletion) unless that list holds it: it was on disk then, and was removed since.
 */
/** `keepLock`: a stale `index.lock` of drover's is left (`stage`): for a look from outside the run's own jobs, which may meet a commit's live lock. */
export interface SnapOpts { presentSkipAtBase?: string[]; keepLock?: boolean }
/** `tree`: what was handed to `git commit`. `committed`: the commit's tree, when a hook made it another. */
export type Committed = { ok: true; sha: string | null; tree: string; committed?: string } | { ok: false; changed: boolean; output: string };
/** `commitPaths`. `output`: a fixed text that says which step refused, never what git printed. */
export type PathsCommitted = { ok: true; sha: string; parent: string } | { ok: false; output: string };
/** `revertPaths`. `output`: a fixed text. */
export type Reverted = { ok: true; sha: string } | { ok: false; output: string };
/** A file git ignores, as `lstat` finds it. */
export interface IgnoredFile { path: string; size: number; mtimeMs: number }

/**
 * What the engine reads from git, and the one thing it writes: the stage's commit. Every method
 * answers null when git fails, takes too long or prints more than the caller can hold. No git
 * process is started anywhere else in the daemon, and none finds its repository through a worktree's
 * `.git` (see `run`).
 */
export interface Ahead { commits: number; files: number; added: number; deleted: number }

/** `hooksPath`: `core.hooksPath` (`~` expanded). `fsmonitor`: `core.fsmonitor` when it is no boolean. `filters`: every filter driver command that is not empty, by its key. */
/**
 * `others`: the other commands git starts when a person asks it to, by their key (lower case, as git lists it), each not empty: diff
 * and merge drivers (`diff.*.textconv|command`, `diff.external`, `merge.*.driver`), `core.pager` and `pager.*`, `core.editor`, `sequence.editor`,
 * `core.sshcommand`, credential helpers and gpg programs (the general key and each per-URL or per-format one), and every alias that is
 * a shell line (`!...`, kept with its `!`).
 */
export interface Programs {
  hooksPath: string | null; fsmonitor: string | null; filters: { key: string; command: string }[]; others: { key: string; command: string }[];
  /** `hooks`: the hooks git reads from its config, not from a hooks folder (`hook.<name>.command`), each not empty. `signs`: `commit.gpgsign` is on. */
  hooks: { key: string; command: string }[]; signs: boolean;
}

export interface GitReader {
  /** The branch checked out at `path`, a worktree of the repository whose main checkout is `main`; null when it is none, its HEAD is detached, or git fails. */
  branch(path: string, main: string): Promise<string | null>;
  /** Which of `files` (paths relative to the checkout at `path`, of `main`) git ignores there; null when git fails or takes too long. One call for all of them. */
  ignored(path: string, files: string[], main: string): Promise<string[] | null>;
  /** The git directory of the worktree at `path` of the repository whose main checkout is `main`. */
  gitDir(main: string, path: string): Promise<string | null>;
  facts(co: Checkout): Promise<Facts | null>;
  /**
   * The working tree as it is, as a tree: tracked and untracked files, `.gitignore` respected. Built in
   * the private index `indexFile` (a copy of the checkout's own, which is not touched); the only trace
   * in the repository is unreferenced objects. `presentSkip`: in a sparse checkout, the skip-worktree entries taken as files, their mark
   * cleared: those on disk now, and those `opts.presentSkipAtBase` holds (always empty outside a sparse checkout).
   */
  snapshot(co: Checkout, indexFile: string, opts?: SnapOpts): Promise<(Snapshot & { presentSkip: string[] }) | null>;
  /** What differs from tree `from` to tree `to`, renames found. */
  changes(co: Checkout, from: string, to: string): Promise<Change[] | null>;
  /** The lines added to `files` from tree `from` to tree `to`, without their `+`. */
  addedLines(co: Checkout, from: string, to: string, files: string[]): Promise<string[] | null>;
  /**
   * The diff from tree `from` to tree `to` as text, its first `max` bytes (`cut` when there was more); null when git fails or takes too long.
   * `steady`: laid out as `changes` lists it whatever the repository's owner set for their own `git diff` (order file, renames, prefixes,
   * context): one section per change, in the same order, a rename as one.
   */
  diffTrees(co: Checkout, from: string, to: string, max: number, steady?: boolean): Promise<{ text: string; cut: boolean } | null>;
  /** How many merge commits `toHead` has that `fromHead` has not. */
  merges(co: Checkout, fromHead: string, toHead: string): Promise<number | null>;
  /** The commits `head` has that `base` has not, and what they change from where the two parted: files, lines added, lines deleted. Null when git fails. */
  ahead(co: Checkout, base: string, head: string): Promise<Ahead | null>;
  /** The top-level entries of a tree. */
  tops(co: Checkout, tree: string): Promise<string[] | null>;
  /** Which of `paths` (from the top, no trailing slash) a tree holds, as a file or as a folder with something in it. */
  holds(co: Checkout, tree: string, paths: string[]): Promise<string[] | null>;
  /**
   * What lies directly in the folder `dir` (from the top, no trailing slash) of a tree, by name: for a regular file its blob and its size in
   * bytes, `blob` null for anything else (a link, a folder, a submodule). Empty when the tree has no such folder, or `dir` is a file or a
   * link there. Null when git fails or lists more than its output limit.
   */
  entries(co: Checkout, tree: string, dir: string): Promise<{ name: string; blob: string | null; size: number }[] | null>;
  /** What a blob holds, as text; null when that is more than `max` bytes or git fails. */
  blob(co: Checkout, sha: string, max: number): Promise<string | null>;
  /**
   * Commits `tree`, which must be what `snapshot` gives now (else `changed`, nothing committed), on
   * `branch`, which must be what is checked out (else a refusal), as the repository's configured user,
   * its hooks running. Nothing to commit is
   * `sha: null`. A refusal (a hook, no git user, signing, the time limit) is `ok: false` with what git
   * printed; nothing is reset, stashed, cleaned or checked out. `pgidFile`: as for a check (check.ts).
   * `before`: asked right before git commits; a sentence refuses the commit as `changed`. `opts`: as for the `snapshot` it re-takes.
   */
  commit(co: Checkout, message: string, tree: string, branch: string, indexFile: string, pgidFile?: string, before?: () => Promise<string | null>, opts?: SnapOpts): Promise<Committed>;
  /**
   * What creating a worktree of the repository whose main checkout is `main` would run on the files it checks out, as a plain `git worktree
   * add` there reads its config (none of the safe settings): whether there is a `post-checkout` hook someone may execute, where
   * `core.hooksPath` points or else in its own hooks folder, and the filter drivers that have a `smudge` or a `process` command. Null when git cannot say.
   * `hooksPath`: `core.hooksPath` as git reads it (`~` expanded), null when it is not set. One that is not absolute is read from the folder
   * a hook runs in: in a new worktree, from the files checked out there.
   */
  /** `clean`: the filter drivers that have a `clean` command and are not among `filters` (any `git status` in the worktree runs one). `fsmonitor`: `core.fsmonitor` when it names a program. */
  checkoutRuns(main: string): Promise<{ hook: boolean; filters: string[]; clean: string[]; fsmonitor: string | null; hooksPath: string | null; others: Programs['others']; hooks: Programs['hooks'] } | null>;
  /**
   * Whether the `.git` of the worktree at `path` of `main` is what git made it: a regular file (no link) that holds `gitdir: ` and the
   * git directory the main repository has for that worktree, and nothing else. An agent that rewrote it would lead every plain git
   * run there (herdr's, a person's) to a git directory, a config and its programs, of its own. drover's own git never reads it.
   */
  pointerIntact(main: string, path: string): Promise<boolean>;
  /** What the git config names, as git reads it at `co` (conditional includes as they hold there), that git itself starts; read only, nothing is run. Null when git cannot say. */
  programs(co: Checkout): Promise<Programs | null>;
  /**
   * Removes the worktree at `path` of `main`, one drover made itself (`addWorktree`), with every hook off, no file-system monitor and
   * every filter driver emptied, as its add: `dirty` when it holds a change or an untracked file (nothing is removed), `removed` also
   * when its folder was gone already (its registration is pruned), `failed` when git fails.
   */
  removeWorktree(main: string, path: string): Promise<'removed' | 'dirty' | 'failed'>;
  /**
   * Makes a worktree of the repository whose main checkout is `main` at `path`, which must not exist, on `branch`, which must: for files
   * that are a stranger's (a review's, prreview.ts). Every hook is off and every filter driver emptied, for git and for each git it starts,
   * so nothing of the files checked out and nothing of a hooks folder is run, whatever `core.hooksPath` is. It is registered with nothing
   * checked out first, and the config is read as that worktree sees it (`programs`): a relative `core.hooksPath`, a `core.fsmonitor`
   * program or any filter command there (git that herdr or a person runs in it later would start it on the stranger's files) takes the
   * worktree away again, and so does any other command of the config that could start a file of the worktree (`unsafeTyped`, repo-config.ts).
   * Null when it is made; else why not, a fixed text that names the config key when one refused it. The registration of this same path
   * whose folder is gone is removed first (no other registration is touched), so a lost one is made again.
   */
  addWorktree(main: string, path: string, branch: string): Promise<string | null>;
  /** A commit's parents, subject and tree; null when git fails. */
  commitInfo(co: Checkout, sha: string): Promise<{ parents: string[]; subject: string; tree: string } | null>;
  /**
   * Makes `ref`, which must be a well-formed name under `refs/drover/` (else null, and nothing runs), name a commit: the one given, or one
   * made here of `tree` with `parent`, on no branch, by `commit-tree` (no hook, no signing, drover's own fixed identity: a repository with
   * no git user, or with signing on, keeps rounds all the same). Run in the main checkout. The commit the ref names now; null when git failed.
   */
  keepRef(co: Checkout, ref: string, at: { commit: string } | { tree: string; parent: string | null }): Promise<string | null>;
  /** Deletes every ref under `prefix`, which must start with `refs/drover/` and end with `/` (else null, and nothing runs); how many, null when git failed. */
  dropRefs(co: Checkout, prefix: string): Promise<number | null>;
  /*
   * The five below are for a repository an agent writes in and whose index and uncommitted files are its owner's: the vault (vault.ts).
   * `co.gitDir` is the repository's own git directory, named by the caller. Every command of theirs runs with the safe settings, every
   * filter driver of the config emptied, no step into a submodule or a repository inside (`inVault`), and paths taken as names only.
   */
  /**
   * Every path `git status` names as uncommitted: staged, changed, deleted and untracked files one by one, both names of a rename; not
   * what git ignores. A repository inside is one entry that ends in `/`. Paths only, sorted. Null when git fails or a path is not UTF-8.
   */
  dirty(co: Checkout): Promise<string[] | null>;
  /** Every file git ignores in the working tree, one by one; null when git fails, a path is not UTF-8 or there are more than 5000. */
  ignoredFiles(co: Checkout): Promise<IgnoredFile[] | null>;
  /**
   * The index entries `git status` does not speak for, so `dirty` never lists them: a submodule entry (as `<path>/`: everything under
   * it) and every entry marked skip-worktree or assume-unchanged. Sorted. Null when git fails or a path is not UTF-8.
   */
  unlisted(co: Checkout): Promise<string[] | null>;
  /** Whether a merge, a cherry-pick, a revert, a bisect, an am or a rebase is under way there, by what its git directory holds; no git is run. */
  midway(co: Checkout): boolean;
  /**
   * Commits exactly `paths` (1 to 5000, each a name from the top: relative, no `.` or `..` part, not a folder) and nothing else, as
   * drover's own fixed identity, with no hook and no signing, under `message`, which must be a drover message (`DROVER_MESSAGE`: a
   * subject and the line that names the run, with its nonce). What else is staged stays staged and is not in the commit; no other file
   * is touched. Refused with nothing changed unless the paths and the message are such, `branch` is checked out with a commit, `midway`
   * is false, and none of the paths is its owner's: one with anything staged (an agent cannot stage), or one in `owners` (the dirty set
   * from before the agent wrote; an entry ending in `/` covers what lies under it), none is a `.gitattributes`, and git says of every
   * one that no `filter` attribute applies to it (`check-attr`; these commands run no filter). A commit git refuses leaves the paths unstaged
   * again. The commit answered is the one found among the commits new since the head by drover's identity and this exact message,
   * never "the head": none found is a refusal, with the commit made.
   */
  commitPaths(co: Checkout, paths: string[], message: string, branch: string, owners?: string[]): Promise<PathsCommitted>;
  /**
   * A new commit that undoes exactly the commit `sha`, limited to that commit's paths. Only while `sha` is a commit drover made
   * (`droverCommit`), `branch` is checked out, `midway` is false and none of its paths differs from `sha` in the index, the working
   * tree or the head: else a refusal, and nothing is changed. It removes from the working tree only files `sha` added (their folders
   * stay), and the branch stays checked out. Its message is `Revert "<subject>"` and the run line of `sha`, so it is drover's too.
   */
  revertPaths(co: Checkout, sha: string, branch: string): Promise<Reverted>;
  /**
   * The parent and the message of `sha` when it is a commit drover made in a repository like the vault: one parent, author and
   * committer drover's fixed identity, and a message of drover's own form (`DROVER_MESSAGE`). Null for any other commit, and when git fails.
   */
  droverCommit(co: Checkout, sha: string): Promise<{ parent: string; message: string } | null>;
  /**
   * Whether the object `sha` is in the repository at all: false when git says it is not there (a history rewritten, its commits
   * pruned), null when git could not tell (it failed, or `sha` is no object id). What `droverCommit`'s null cannot say.
   */
  hasCommit(co: Checkout, sha: string): Promise<boolean | null>;
  /**
   * The commits that are in the head's history and not in `from`'s, newest first, at most 1000: each with whether it is one drover made
   * (as `droverCommit` judges), its first parent and its whole message. Null when git fails or `from` is no commit id.
   */
  /**
   * Where git reads the config from at `co`, as absolute paths: every file an entry comes from, and every file an `include.path` or
   * `includeIf.<condition>.path` entry names, taken or not (`files`). And the files `core.attributesFile` and `core.excludesFile`
   * name (`named`; a relative one from the checkout's top). A plain read.
   */
  configSources(co: Checkout): Promise<{ files: string[]; named: string[] } | null>;
  commitsSince(co: Checkout, from: string): Promise<{ sha: string; parent: string; drover: boolean; message: string }[] | null>;
}

const TIMEOUT_MS = 30_000;
const IGNORED_TIMEOUT_MS = 5000; // a hook decision may wait for it
const COMMIT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT = 32 * 1024 * 1024;
const MAX_LINKS = 200;
const MAX_FILES = 200; // paths per `addedLines` call
const MAX_PATHS = 5000; // of one `commitPaths`
const MAX_IGNORED = 5000;
const MIDWAY = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply', 'sequencer'];
/** A command's paths come NUL-separated on its input, never as arguments: none is an option, and none is too long a list. */
const FROM_STDIN = ['--pathspec-from-file=-', '--pathspec-file-nul'];
const NOT_PATHS = 'these are not paths drover commits';
const NOT_READY = 'the repository is not on its branch, has no commit yet or is in the middle of something';
const NOT_MESSAGE = 'this is not a message drover commits with';
const OWNERS = 'one of the paths is its owner\'s: staged, or uncommitted before the seat';
/** `commitPaths`: git made the commit and drover could not find it again. It is in the repository, and nobody checked it. */
export const UNREAD_BACK = 'the commit was made, but could not be read back';
/** What `revertPaths` says when the revert was made and its commit could not be read back: the vault is left as the revert made it. */
export const REVERT_UNREAD = 'the revert was made, but its commit could not be read back';
/** `commitPaths`: a `filter` attribute applies to one of the paths. Nothing was staged. */
export const FILTER_APPLIES = 'a git filter applies to these paths, and drover does not run filters';
const FILTER_UNREAD = 'git could not say whether a filter applies to these paths';
const ATTRIBUTES_FILE = 'a .gitattributes is among these paths: it decides which filters apply to the others';
const NOT_REVERTED = 'nothing was reverted: the commit is not one drover made here, or its paths changed since';
/**
 * The whole message of a commit drover makes in a repository like the vault: a subject, an empty line, up to 20 lines that name a
 * source repo and its head (then one with how many more; a message an older daemon made has none, and a revert's has none), and last the line that names the
 * ticket and the run with a nonce the daemon made. It is how drover knows its own commit again among an owner's.
 */
export const DROVER_MESSAGE = /^[^\n\r]+\n\n(?:drover-source: [A-Za-z0-9][A-Za-z0-9_-]{0,63} (?:[0-9a-f]{40}|[0-9a-f]{64})\n){0,20}(?:drover-source: and \d{1,15} more\n)?drover-run: [A-Za-z0-9][A-Za-z0-9._-]{0,63} \d{1,15} [0-9a-f]{32}$/;
/** In a worktree's git directory: the tree drover last put in its index, and the mark of an `index.lock` that is drover's own. */
const OURS = 'drover-staged';
const LOCK_MARK = 'drover-index-lock';
const lockId = (st: { ino: number; size: number; mtimeMs: number }): string => `${st.ino}:${st.size}:${st.mtimeMs}`;
/**
 * What `git commit`, and every git a commit hook starts (it inherits this), is told on top of the
 * human's config: no file-system monitor, no automatic maintenance, and no step into a submodule or
 * another repository inside the worktree (`git status` in a hook would run `git status` in each
 * submodule folder, under that folder's own config).
 */
const AT_COMMIT: [string, string][] = [
  ['core.fsmonitor', 'false'], ['gc.auto', '0'], ['maintenance.auto', 'false'], ['submodule.recurse', 'false'], ['diff.ignoreSubmodules', 'all'],
  ['status.submoduleSummary', 'false'], ['fetch.recurseSubmodules', 'false'],
];
const readText = (file: string): string | null => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/**
 * The stripped environment of a check (check.ts), with no prompts and no optional locks. Where the
 * daemon was told which global config git reads (`GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`: places,
 * not credentials), its git is told the same.
 */
function gitEnv(): Record<string, string> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  for (const k of [...KEEP_ENV, 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

/*
 * Git on a worktree an agent has edited. The worktree's files are the agent's, `.gitattributes` and
 * nested repositories included; the repository's config is the human's, and may name programs
 * (a filter, `core.fsmonitor`, `core.hooksPath`, an external diff, a pager) that git would run, some
 * of them chosen per file by `.gitattributes`. So every command the diff check runs:
 *
 * - names the git directory and the work tree itself (`--git-dir`, `--work-tree`): the worktree's
 *   `.git` is never read;
 * - carries the settings below as command-level config (`GIT_CONFIG_COUNT`), which no config file
 *   overrides: no file-system monitor, no hooks (`post-index-change` runs when an index is written; the hooks of the config itself
 *   are switched off one by one, `configHooks`),
 *   no pager or editor, no external diff, no transport (a partial clone would fetch a missing object
 *   through ssh or a credential helper), no automatic maintenance;
 * - when it reads the working tree (`snapshot`), also empties every filter driver the config defines
 *   (`filterNames`), so no `filter=` attribute can start one, and hides submodule entries from the
 *   comparison (`--skip-worktree` in the private index): `git add` would otherwise run `git status`
 *   inside each submodule, under that folder's own config.
 *
 * Config is read with these settings off (`plain`): reading config runs nothing. The commit is
 * different by design, see `commit`.
 */
const SAFE: [string, string][] = [
  ['core.fsmonitor', 'false'], ['core.hooksPath', '/dev/null'], ['core.pager', 'cat'], ['core.editor', 'false'], ['diff.external', ''],
  ['protocol.allow', 'never'], ['core.sshCommand', 'false'], ['credential.helper', ''], ['core.askPass', ''], ['gc.auto', '0'], ['maintenance.auto', 'false'],
];
const OFF = ['clean', 'smudge', 'process'];

function withConfig(env: Record<string, string>, pairs: [string, string][]): Record<string, string> {
  env.GIT_CONFIG_COUNT = String(pairs.length);
  pairs.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/**
 * The hooks git reads from its config at `co` (`hook.<name>.command`: git 2.5x on), by name. They live in no hooks folder, so
 * `core.hooksPath` does not switch them off: each wrapped command passes `hook.<name>.enabled=false` for every one. Read as git reads
 * the config there (a conditional include holds per checkout), and again once `HOOKS_FOR_MS` has passed: a config the human changes
 * is seen by the daemon's next operation. Null when the read fails, runs out of time or ends with any code but 0 and 1 (none): the
 * wrapped command is then not run at all (`run`), and its caller has a failed git, as for any other.
 */
const HOOKS_FOR_MS = 1000;
const hooksAt = new Map<string, { at: number; names: Promise<string[] | null> }>();
function configHooks(co: Checkout): Promise<string[] | null> {
  const key = `${co.gitDir}\0${co.path}`;
  const kept = hooksAt.get(key);
  if (kept && Date.now() - kept.at < HOOKS_FOR_MS) return kept.names;
  const names = run(co, ['config', '-z', '--name-only', '--get-regexp', '^hook\\..*\\.(command|event)$'], { plain: true })
    .then(r => (r.code === 0 ? [...new Set(list(r.out.toString('utf8')).map(k => k.slice('hook.'.length, k.lastIndexOf('.'))))] : r.code === 1 ? [] : null)); // 1: none
  if (hooksAt.size > 500) hooksAt.clear();
  hooksAt.set(key, { at: Date.now(), names });
  void names.then(read => { if (read === null && hooksAt.get(key)?.names === names) hooksAt.delete(key); }); // a failed read is not kept
  return names;
}

/** `magic`: the command does not take `--literal-pathspecs` (`check-ignore`); a name it reads as pathspec magic makes it fail. */
/** `cut`: with `max`, more output than that is no failure: its first `max` bytes are returned, marked `cut`. */
/** `env`: variables added to the stripped environment. */
interface Opts { index?: string; filters?: string[]; stdin?: string | Buffer; plain?: boolean; max?: number; magic?: boolean; cut?: boolean; env?: Record<string, string> }

const base = (co: Checkout, magic = false): string[] => ['git', '--no-pager', ...(magic ? [] : ['--literal-pathspecs']), ...(co.gitDir ? [`--git-dir=${co.gitDir}`, `--work-tree=${co.path}`] : [])];

/** One git command on the checkout; `code` is -1 when it could not run, was killed, ran out of time or printed more than `max` (with `cut`, that is no failure: its first `max` bytes are returned, marked `cut`). */
async function run(co: Checkout, args: string[], o: Opts = {}): Promise<{ code: number; out: Buffer; cut?: boolean }> {
  const failed = { code: -1, out: Buffer.alloc(0) };
  if (o.cut && o.max === undefined) throw new Error('git output can only be cut at a limit: `cut` needs `max`');
  const timeout = co.until === undefined ? TIMEOUT_MS : co.until - Date.now();
  if (timeout <= 0 || co.signal?.aborted) return failed;
  if (co.gitDir && !ownDir(co.path)) return failed; // a worktree that became a link, a file or nothing: git is not run there
  const env = gitEnv();
  Object.assign(env, o.env);
  env.GIT_NO_LAZY_FETCH = '1';
  if (o.index) env.GIT_INDEX_FILE = o.index;
  if (!o.plain) {
    const off = (o.filters ?? []).flatMap(name => [...OFF.map((v): [string, string] => [`filter.${name}.${v}`, '']), [`filter.${name}.required`, 'false'] as [string, string]]);
    const hooks = await configHooks(co);
    if (hooks === null) return failed; // which hooks the config has could not be read: nothing is run with them on
    withConfig(env, [...SAFE, ...off, ...hooks.map((name): [string, string] => [`hook.${name}.enabled`, 'false'])]);
  }
  try {
    const stdin = o.stdin === undefined ? 'ignore' : Buffer.from(o.stdin);
    const proc = Bun.spawn([...base(co, o.magic), ...args], { cwd: co.path, env, stdin, stdout: 'pipe', stderr: 'ignore', timeout, signal: co.signal });
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of proc.stdout) {
      size += chunk.length;
      if (size > (o.max ?? MAX_OUTPUT)) {
        proc.kill();
        if (!o.cut || o.max === undefined) return failed;
        return { code: 0, out: Buffer.concat([...chunks, chunk.subarray(0, chunk.length - (size - o.max))]), cut: true };
      }
      chunks.push(chunk);
    }
    const code = await proc.exited;
    return proc.signalCode ? failed : { code, out: Buffer.concat(chunks) };
  } catch {
    return failed; // git cannot be run, or the folder is gone
  }
}

/**
 * Around the tree and commit ids a command is given: `--end-of-options` before them (nothing after it is an option) and `--` after them
 * (nothing before it is a path). Without the `--`, git refuses an id that is also the name of a file in the worktree as ambiguous, and
 * an agent can make such a file inside its fence; every call that names a revision goes through here, but `ls-tree`: its first argument
 * is always the tree and the rest are paths (after `--end-of-options` it would list a `--` as one), so it takes `--end-of-options` alone.
 */
const revs = (...ids: string[]): string[] => ['--end-of-options', ...ids, '--'];

const text = async (co: Checkout, args: string[], o?: Opts): Promise<string | null> => {
  const r = await run(co, args, o);
  return r.code === 0 ? r.out.toString('utf8') : null;
};
const list = (out: string): string[] => out.split('\0').filter(Boolean);
const nul = (items: string[]): string => items.map(i => `${i}\0`).join('');
/** The path of an `ls-files -s` line. */
const pathOf = (entry: string): string => entry.slice(entry.indexOf('\t') + 1);

/** The config keys that name a program git runs for a file: filters, and diff and merge drivers. Null when the config cannot be read. */
async function driverKeys(co: Checkout): Promise<string[] | null> {
  const r = await run(co, ['config', '-z', '--name-only', '--get-regexp', '^(filter|diff|merge)\\..*\\.(clean|smudge|process|textconv|command|driver)$'], { plain: true });
  return r.code === 0 ? list(r.out.toString('utf8')) : r.code === 1 ? [] : null; // 1: none
}

const BOOLEAN = /^(true|false|yes|no|on|off|1|0|)$/i;
/** The config keys whose value is a command git starts (`Programs`), as a pattern for `git config --get-regexp` (names are matched in lower case). */
const PROGRAM_KEYS = '^(filter\\..*\\.(clean|smudge|process)|diff\\..*\\.(textconv|command)|diff\\.external|merge\\..*\\.driver|core\\.(pager|editor|sshcommand)|pager\\..*|sequence\\.editor|credential\\.(.*\\.)?helper|gpg\\.(.*\\.)?program|alias\\..*|hook\\..*\\.command|gpg\\.ssh\\.defaultkeycommand|core\\.(askpass|gitproxy|alternaterefscommand)|trailer\\..*\\.(command|cmd)|interactive\\.difffilter|(difftool|mergetool)\\..*\\.cmd|sendemail\\.sendmailcmd|uploadpack\\.packobjectshook)$';

/** `GitReader.programs`. */
async function programsAt(co: Checkout): Promise<Programs | null> {
  if ((await run(co, ['rev-parse', '--git-dir'], { plain: true })).code !== 0) return null; // no repository: `git config` would answer from the user's own config alone
  const hooks = await run(co, ['config', '--type=path', '--get', 'core.hooksPath'], { plain: true });
  const monitor = await run(co, ['config', '--get', 'core.fsmonitor'], { plain: true });
  const drivers = await run(co, ['config', '-z', '--get-regexp', PROGRAM_KEYS], { plain: true });
  if ([hooks, monitor, drivers].some(r => r.code !== 0 && r.code !== 1)) return null; // 1: none
  const value = (r: { code: number; out: Buffer }): string | null => (r.code === 0 ? r.out.toString('utf8').replace(/\n$/, '') : null);
  // Each entry is `<key>\n<value>`; a driver whose command is empty is switched off.
  const all = list(drivers.out.toString('utf8')).filter(e => e.includes('\n') && !e.endsWith('\n')).map(e => ({ key: e.slice(0, e.indexOf('\n')), command: e.slice(e.indexOf('\n') + 1) }));
  const fsmonitor = value(monitor);
  const filter = (f: { key: string }): boolean => f.key.startsWith('filter.');
  const hook = (f: { key: string }): boolean => f.key.startsWith('hook.');
  const signs = await run(co, ['config', '--type=bool', '--get', 'commit.gpgsign'], { plain: true });
  return {
    hooksPath: value(hooks), fsmonitor: fsmonitor !== null && !BOOLEAN.test(fsmonitor) ? fsmonitor : null, filters: all.filter(filter), hooks: all.filter(hook),
    others: all.filter(f => !filter(f) && !hook(f) && (!f.key.startsWith('alias.') || f.command.startsWith('!'))), // an alias that is no shell line is git's own command
    signs: signs.code !== 1 && value(signs) !== 'false', // unreadable counts as on
  };
}

/** The filter drivers among `keys` that have one of `vars`, by name. */
const filterNames = (keys: string[], vars = OFF): string[] =>
  [...new Set(keys.filter(k => k.startsWith('filter.') && vars.includes(k.slice(k.lastIndexOf('.') + 1))).map(k => k.slice('filter.'.length, k.lastIndexOf('.'))))];

/** Where drover keeps the rounds that did not hold (kept.ts): written by `keepRef` and `dropRefs` alone, never pushed. */
export const KEPT_REFS = 'refs/drover/';
/** Who made a kept round's commit: drover, whatever git user the repository has or lacks. */
const KEEPER = { GIT_AUTHOR_NAME: 'drover', GIT_AUTHOR_EMAIL: 'drover@localhost', GIT_COMMITTER_NAME: 'drover', GIT_COMMITTER_EMAIL: 'drover@localhost' };
const OBJECT_ID = /^[0-9a-f]{40,64}$/;

/**
 * Removes a ref named exactly `refs/drover`, should one exist: while it does, git can make no ref under it, and no round could be kept.
 * drover makes none; `--no-deref`: a symbolic ref of that name is removed itself, never what it points at. Nothing to remove is no failure.
 */
const freeKeptRefs = (co: Checkout): Promise<unknown> => run(co, ['update-ref', '--no-deref', '-d', KEPT_REFS.slice(0, -1)]);

/** Where the pull request driver fetches into (src/pr/real.ts): one ref per fetch, removed once read. Not under `refs/drover/`. */
export const FETCH_REFS = 'refs/drover-fetch/';

/**
 * Removes every ref under `FETCH_REFS` of the repository whose main checkout is `main`: what a daemon
 * killed during a fetch left. Run with the safe settings, so no hook; false when git failed.
 */
export async function dropFetchRefs(main: string): Promise<boolean> {
  const co = { path: main, gitDir: '' };
  await freeKeptRefs(co); // at a daemon's start too: nothing of the fetch refs, but the same look at the repository's refs
  const refs = (await text(co, ['for-each-ref', '--format=%(refname)', FETCH_REFS]))?.split('\n').filter(r => r.startsWith(FETCH_REFS));
  if (!refs) return false;
  return !refs.length || (await run(co, ['update-ref', '--stdin'], { stdin: refs.map(r => `delete ${r}\n`).join('') })).code === 0;
}

/**
 * Whether this git runs a hook of its config (`hook.<name>.command`) inside drover's own wrapped commands: tried for real in a
 * repository of its own under the temp directory, with such a hook on `post-index-change` and `reference-transaction`, a wrapped
 * `status` and `update-ref`. A git that knows no such hooks runs none.
 */
export async function hooksStayOn(): Promise<boolean> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'drover-git-selftest-')));
  try {
    const co = { path: join(dir, 'r'), gitDir: '' };
    const mark = join(dir, 'ran');
    writeFileSync(join(dir, 'hook'), `#!/bin/sh\necho ran >> '${mark}'\n`, { mode: 0o755 });
    const plain = (...args: string[]): Promise<{ code: number; out: Buffer }> => run({ path: dir, gitDir: '' }, args, { plain: true });
    await plain('init', '-q', co.path);
    for (const args of [['hook.t.command', join(dir, 'hook')], ['--add', 'hook.t.event', 'post-index-change'], ['--add', 'hook.t.event', 'reference-transaction']]) await run(co, ['config', ...args], { plain: true });
    writeFileSync(join(co.path, 'a.txt'), 'a\n');
    const tree = (await text(co, ['mktree'], { stdin: '' }))?.trim() ?? '';
    const commit = (await text(co, ['commit-tree', '--no-gpg-sign', '-m', 'x', tree], { env: KEEPER }))?.trim() ?? '';
    await run(co, ['status', '--porcelain']);
    await run(co, ['update-ref', 'refs/drover-selftest/x', commit]);
    return existsSync(mark);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Why the daemon cannot run with the git it starts, in one sentence, when `hooksStayOn`; else null. */
export async function gitHooksProblem(stayOn: () => Promise<boolean> = hooksStayOn): Promise<string | null> {
  return await stayOn() ? 'drover cannot switch off the hooks this git reads from its config (hook.<name>.command): its own git commands would run them. Use another git version.' : null;
}

/** The oldest git drover runs with: `add --sparse` (`stage`) came in 2.34.0, and older git refuses the option, so every snapshot would fail. */
const GIT_FLOOR = [2, 34] as const;

/**
 * Why the daemon cannot run with the git it starts, in one sentence; null when that git is new enough.
 * `version`: what `git --version` prints (`git version 2.39.5 (Apple Git-154)`, `git version 2.45.1.windows.1`), null when git cannot be run.
 */
export async function gitTooOld(version = (): Promise<string | null> => text({ path: process.cwd(), gitDir: '' }, ['--version'], { plain: true })): Promise<string | null> {
  const need = `git ${GIT_FLOOR.join('.')} or later`;
  const printed = await version();
  const m = /^git version ((\d+)\.(\d+)\S*)/.exec(printed?.trim() ?? '');
  if (!m) return `drover needs ${need}, and the version of git could not be read (git --version)`;
  const [major, minor] = [Number(m[2]), Number(m[3])];
  return major > GIT_FLOOR[0] || (major === GIT_FLOOR[0] && minor >= GIT_FLOOR[1]) ? null : `drover needs ${need} and found git ${m[1]}`;
}

type Ran = Promise<{ code: number; out: Buffer }>;
/**
 * `run` for a repository an agent writes in and whose index is its owner's (the vault): every filter driver of its config emptied
 * (`run` empties only those it is given) and no step into a submodule or a repository inside it, whose own config the safe settings
 * never read. Never `plain`, never `magic`. Null when the config cannot be read: nothing is run then.
 */
async function inVault(co: Checkout): Promise<((args: string[], o?: Pick<Opts, 'stdin' | 'env'>) => Ran) | null> {
  const keys = co.gitDir ? await driverKeys(co) : null; // the git directory is named, never found through a `.git` in the tree
  if (!keys) return null;
  const filters = filterNames(keys);
  return (args, o = {}) => run(co, ['-c', 'submodule.recurse=false', '-c', 'diff.ignoreSubmodules=all', ...args], { ...o, filters });
}
const printed = async (r: Ran): Promise<string | null> => {
  const { code, out } = await r;
  return code === 0 ? out.toString('utf8') : null;
};

/** Whether each of `paths` names one thing from the top of `co` and nothing more: `.` would be everything, a folder everything in it. */
function namesOnly(co: Checkout, paths: string[]): boolean {
  const folder = (rel: string): boolean => {
    try {
      return lstatSync(join(co.path, rel)).isDirectory();
    } catch {
      return false; // not there: a removal
    }
  };
  return paths.length >= 1 && paths.length <= MAX_PATHS
    && paths.every(p => !p.includes('\0') && p.split('/').every(part => part !== '' && part !== '.' && part !== '..') && !folder(p));
}

type InVault = NonNullable<Awaited<ReturnType<typeof inVault>>>;

/**
 * The commits `range` names, newest first, each with what tells a commit of drover's from any other: its parents, who made it, its whole
 * message. Read as UTF-8 whatever the owner's log encoding is, every field ended by a NUL, which no name and no message can hold: a
 * message cannot pass for a record.
 */
async function commitsIn(git: InVault, range: string[]): Promise<{ sha: string; parents: string[]; drover: boolean; message: string }[] | null> {
  const out = await printed(git(['log', '--no-show-signature', '--encoding=UTF-8', '-z', '--format=%H%x00%P%x00%an%x00%ae%x00%cn%x00%ce%x00%B', ...range]));
  if (out === null) return null;
  const fields = out.split('\0');
  const commits: { sha: string; parents: string[]; drover: boolean; message: string }[] = [];
  for (let i = 0; i + 7 <= fields.length; i += 7) {
    const [sha, parents, an, ae, cn, ce, body] = fields.slice(i, i + 7) as [string, string, string, string, string, string, string];
    commits.push({
      sha, parents: parents.split(' ').filter(Boolean), message: body.replace(/\n+$/, ''),
      drover: an === KEEPER.GIT_AUTHOR_NAME && ae === KEEPER.GIT_AUTHOR_EMAIL && cn === KEEPER.GIT_COMMITTER_NAME && ce === KEEPER.GIT_COMMITTER_EMAIL,
    });
  }
  return commits;
}

/** `GitReader.droverCommit`. The record read must be the one asked for. */
async function droverCommit(git: InVault, sha: string): Promise<{ parent: string; message: string } | null> {
  const [c] = OBJECT_ID.test(sha) ? await commitsIn(git, ['-1', ...revs(sha)]) ?? [] : [];
  return c && c.sha === sha && c.drover && c.parents.length === 1 && DROVER_MESSAGE.test(c.message) ? { parent: c.parents[0]!, message: c.message } : null;
}

/**
 * `git commit --only` of `paths`: git builds the commit from the head and those paths alone, so whatever else is staged stays staged
 * and is not in it. As drover (`KEEPER`), unsigned, the message kept byte for byte; `--no-verify` and the safe settings between them
 * leave no hook. `refused` when git refused. The commit made is then looked for among the commits new since `before` (the head as it
 * was): drover's identity and exactly this message, the oldest such. The head itself is never taken for it: its owner, or an app, may have committed
 * in between. `unread` when it is not found.
 */
async function commitOnly(git: InVault, before: string, paths: string[], message: string): Promise<{ sha: string; parent: string } | 'refused' | 'unread'> {
  const made = await git(['commit', '-q', '--only', '--no-verify', '--no-gpg-sign', '--cleanup=verbatim', '-m', message, ...FROM_STDIN], { stdin: nul(paths), env: KEEPER });
  if (made.code !== 0) return 'refused';
  // Every commit since `before` that holds the message's run line, however many its owner made meanwhile; of those that are drover's
  // with exactly this message, the oldest: the line's nonce was made just before the commit, so a copy of it can only come after.
  const line = message.slice(message.lastIndexOf('\n') + 1);
  const ours = (await commitsIn(git, ['--fixed-strings', `--grep=${line}`, ...revs(`${before}..HEAD`)]))?.findLast(c => c.drover && c.message === message && c.parents.length === 1);
  return ours ? { sha: ours.sha, parent: ours.parents[0]! } : 'unread';
}

/** The head, when `branch` is what is checked out and has a commit; else null. */
async function onBranch(git: InVault, branch: string): Promise<string | null> {
  if ((await printed(git(['symbolic-ref', '-q', 'HEAD'])))?.trim() !== `refs/heads/${branch}`) return null;
  const head = (await printed(git(['rev-parse', '-q', '--verify', 'HEAD^{commit}'])))?.trim();
  return head && OBJECT_ID.test(head) ? head : null;
}

/** `was`: the tree of the checkout's index as it was copied (null: it cannot be a tree), `stamp` what that index file held. */
interface Staged extends Snapshot { presentSkip: string[]; keys: string[]; was: string | null; stamp: string }

/** `snapshot`, with what `commit` goes on from: the config's driver keys, and the checkout's index as it was. */
async function stage(co: Checkout, index: string, presentSkipAtBase?: string[], keepLock = false): Promise<Staged | null> {
  // An `index.lock` a killed daemon left behind is drover's own when its mark names it: removed, at the first look after. Any other
  // lock is someone's git at work, or theirs to remove: it is left, and a commit that meets it is refused. With `keepLock` nothing is
  // removed: a commit of the run may hold such a lock right now (between its copy of the index and its rename).
  if (!keepLock) {
    const lock = join(co.gitDir, 'index.lock');
    const mark = join(co.gitDir, LOCK_MARK);
    const stale = lstatSync(lock, { throwIfNoEntry: false });
    if (stale && readText(mark) === lockId(stale)) rmSync(lock, { force: true });
    rmSync(mark, { force: true }); // with its lock, or without one: a mark never outlives the lock it names
  }
  const keys = await driverKeys(co);
  if (!keys) return null;
  try {
    copyIndex(join(co.gitDir, 'index'), index);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    rmSync(index, { force: true }); // nothing was ever staged there
  }
  const o: Opts = { index, filters: filterNames(keys) };
  const stamp = indexStamp(index);
  const was = (await text(co, ['write-tree'], o))?.trim() ?? null;
  // `-v`: the tag is lower case for an entry marked assume-unchanged; `S` (or `s`) is skip-worktree. `expectFilesOutsideOfPatterns`: a
  // skip-worktree entry on disk is listed with its mark, which git (2.37 on) otherwise drops in memory.
  const entries = await text(co, ['-c', 'sparse.expectFilesOutsideOfPatterns=true', 'ls-files', '-z', '-s', '-v'], o);
  if (entries === null) return null;
  const gitlink = (e: string): boolean => /^\S 160000 /.test(e);
  const submodules = list(entries).filter(gitlink).map(pathOf);
  const hidden = list(entries).filter(e => /^[Hh] 160000 /.test(e)).map(pathOf);
  const held = list(entries).some(e => pathOf(e) === CC_WRITES || pathOf(e).startsWith(`${CC_WRITES}/`));
  // An entry the checkout's index marks as not to be looked at is looked at: the tree is what is on disk, as a check sees it, outside a
  // sparse checkout's cone too (`add --sparse`). Submodule entries stay hidden, and in a sparse checkout a skip-worktree entry with nothing
  // on disk keeps its mark: a file outside its cone, not a deletion; unless it was a skip-worktree entry on disk at the stage's base
  // (`presentSkipAtBase` holds it), when it was removed since. An entry marked since the base (the human narrowed the cone or made the
  // checkout sparse; no agent can write the git directory) keeps its mark. Where the checkout is not sparse, such an entry is a deletion.
  const sparse = await run(co, ['config', '--type=bool', '--get', 'core.sparseCheckout'], { plain: true });
  if (sparse.code !== 0 && sparse.code !== 1) return null; // 1: not set
  const isSparse = sparse.out.toString('utf8').trim() === 'true';
  const atBase = new Set(presentSkipAtBase ?? []);
  const outOfCone = (p: string): boolean => isSparse && !atBase.has(p) && lstatSync(join(co.path, p), { throwIfNoEntry: false }) === undefined;
  const assumed = list(entries).filter(e => !gitlink(e) && /^[a-z] /.test(e)).map(pathOf);
  const skipped = list(entries).filter(e => !gitlink(e) && /^[Ss] /.test(e)).map(pathOf).filter(p => !outOfCone(p));
  if (assumed.length && await text(co, ['update-index', '-z', '--no-assume-unchanged', '--stdin'], { ...o, stdin: nul(assumed) }) === null) return null;
  if (skipped.length && await text(co, ['update-index', '-z', '--no-skip-worktree', '--stdin'], { ...o, stdin: nul(skipped) }) === null) return null;
  if (hidden.length && await text(co, ['update-index', '-z', '--skip-worktree', '--stdin'], { ...o, stdin: nul(hidden) }) === null) return null;
  if (await text(co, ['add', '-A', '--sparse'], o) === null) return null;
  if (!held && ccWritesHere(co.path) && !await dropFromIndex(co, o)) return null;
  const tree = await text(co, ['write-tree'], o);
  const listed = await text(co, ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory'], o);
  const ignored = listed === null ? null : held ? list(listed) : notIgnored(co.path, list(listed));
  if (hidden.length && await text(co, ['update-index', '-z', '--no-skip-worktree', '--stdin'], { ...o, stdin: nul(hidden) }) === null) return null;
  if (tree === null || ignored === null || listed!.includes('\uFFFD')) return null;
  return { tree: tree.trim(), ignored, submodules, presentSkip: isSparse ? skipped : [], keys, was, stamp };
}

/**
 * Claude Code's own record of what it wrote, which its process (not sandboxed) may write again at any
 * moment while its pane is open, also after its agent reported its pass: a regular file, or a folder
 * (Claude Code 2.1.329 makes one). Unless the checkout's index held anything at or under that path, a
 * regular file or a folder of its own at exactly that path is left out of every snapshot, with all the
 * folder holds: out of the tree, and out of what git ignores. So it is never judged, never committed,
 * and never makes a tree differ from the one a check ran on. A link or anything else at that name stays
 * in and is judged like any other file under `.claude`; so does what the index held (a human committed
 * or staged it).
 */
export const CC_WRITES = '.claude/.cc-writes';

/** Whether `CC_WRITES` in the worktree at `path` is, by that exact name, a regular file or a folder of its own, in a `.claude` folder of the worktree's own. */
export function ccWritesHere(path: string): boolean {
  const dir = join(path, '.claude');
  const at = join(path, CC_WRITES);
  try {
    return ownDir(dir) && readdirSync(dir).includes('.cc-writes') && (lstatSync(at).isFile() || ownDir(at));
  } catch {
    return false;
  }
}

/**
 * Takes `CC_WRITES` out of the private index when `add` put a regular file there, or anything under it
 * (git enters only a real folder, never a link); false when git fails. The entries decide: they are
 * what the tree is written from.
 */
async function dropFromIndex(co: Checkout, o: Opts): Promise<boolean> {
  const at = await text(co, ['ls-files', '-z', '-s', '--', CC_WRITES], o);
  if (at === null) return false;
  const ours = list(at).filter(e => (/^100\d{3} /.test(e) && pathOf(e) === CC_WRITES) || pathOf(e).startsWith(`${CC_WRITES}/`)).map(pathOf);
  if (!ours.length) return true;
  return await text(co, ['update-index', '-z', '--force-remove', '--stdin'], { ...o, stdin: nul(ours) }) !== null;
}

/** What git ignores, less `CC_WRITES` and what is under it when `ccWritesHere`, and less the `.claude/` folder when it holds nothing else. */
function notIgnored(path: string, ignored: string[]): string[] {
  if (!ccWritesHere(path)) return ignored;
  const alone = (): boolean => {
    try {
      return readdirSync(join(path, '.claude')).join('\0') === '.cc-writes';
    } catch {
      return false;
    }
  };
  return ignored.filter(e => e !== CC_WRITES && !e.startsWith(`${CC_WRITES}/`) && !(e === '.claude/' && alone()));
}

/**
 * Copies an index with its time. Git trusts a file's size and times only when they are older than
 * the index that recorded them, and compares content otherwise; a copy stamped now would make every
 * entry look safely old, and a file rewritten at the same size in the second it was recorded would
 * be taken as unchanged. (The time is kept to the millisecond, rounded down: git then compares more, not less.)
 */
function copyIndex(from: string, to: string, mode?: number): void {
  const { atime, mtime } = statSync(from);
  copyFileSync(from, to, mode);
  utimesSync(to, atime, mtime);
}

const indexStamp = (file: string): string => {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch {
    return 'none';
  }
};

const real = (p: string): string | null => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

/** The worktree at `path` of `main`, to be done with in `ms`; null when the main repository knows no such worktree. */
async function at(main: string, path: string, ms: number): Promise<Checkout | null> {
  const until = Date.now() + ms;
  const gitDir = await realGit.gitDir(main, path);
  return gitDir === null ? null : { path, gitDir, until };
}

/** The git CLI, with the stripped environment of a check (check.ts) and no prompts or optional locks. */
export const realGit: GitReader = {
  async branch(path, main) {
    const co = await at(main, path, TIMEOUT_MS);
    return (co && (await realGit.facts(co))?.branch) ?? null;
  },
  async ignored(path, files, main) {
    if (!files.length) return [];
    const co = await at(main, path, IGNORED_TIMEOUT_MS);
    if (!co) return null;
    const r = await run(co, ['check-ignore', '-z', '--stdin'], { stdin: nul(files), magic: true });
    return r.code === 0 || r.code === 1 ? list(r.out.toString('utf8')) : null; // 1: none is ignored
  },

  // Asked in the main checkout, which no agent can write: there the repository is found the usual way.
  async gitDir(main, path) {
    const at = { path: main, gitDir: '' };
    const common = (await text(at, ['rev-parse', '--path-format=absolute', '--git-common-dir']))?.trim();
    const wanted = real(path);
    if (!common || wanted === null) return null;
    if (real(main) === wanted) return (await text(at, ['rev-parse', '--absolute-git-dir']))?.trim() ?? null;
    try {
      // Each worktree's directory there names, in `gitdir`, the `.git` file of its working tree.
      for (const name of readdirSync(join(common, 'worktrees'))) {
        const dir = join(common, 'worktrees', name);
        if (real(dirname(readFileSync(join(dir, 'gitdir'), 'utf8').trim())) !== wanted) continue;
        // Under Claude Code a sandboxed command can write here: a `commondir` that leads elsewhere would hand git another config and other hooks.
        const plain = ['gitdir', 'HEAD', 'commondir'].every(f => lstatSync(join(dir, f), { throwIfNoEntry: false })?.isFile() === true);
        return plain && real(resolve(dir, readFileSync(join(dir, 'commondir'), 'utf8').trim())) === real(common) ? dir : null;
      }
    } catch { /* no worktrees */ }
    return null;
  },

  async facts(co) {
    const head = await run(co, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
    // The full name: `--short` would spell `heads/x` for a branch `x` beside a tag `x`, which nobody left.
    const ref = await run(co, ['symbolic-ref', '-q', 'HEAD']);
    const hooks = await run(co, ['config', '--get', 'core.hooksPath'], { plain: true });
    if (head.code === -1 || ref.code === -1 || hooks.code === -1) return null;
    const value = (r: { code: number; out: Buffer }): string | null => (r.code === 0 ? r.out.toString('utf8').trim() : null);
    const full = value(ref);
    return { head: value(head), branch: full?.startsWith('refs/heads/') ? full.slice('refs/heads/'.length) : full, hooksPath: value(hooks) };
  },

  async snapshot(co, indexFile, opts) {
    const staged = await stage(co, indexFile, opts?.presentSkipAtBase, opts?.keepLock);
    return staged && { tree: staged.tree, ignored: staged.ignored, submodules: staged.submodules, presentSkip: staged.presentSkip };
  },

  // Read only: `plain`, since the question is what git would do there without drover's settings. Nothing is run.
  async checkoutRuns(main) {
    const co = { path: main, gitDir: '' };
    const hook = (await text(co, ['rev-parse', '--git-path', 'hooks/post-checkout'], { plain: true }))?.replace(/\n$/, '');
    const found = await programsAt(co);
    if (!hook || !found) return null;
    let mode = 0;
    try {
      const st = statSync(resolve(main, hook));
      mode = st.isFile() ? st.mode : 0;
    } catch { /* no such hook */ }
    const names = (...vars: string[]): string[] => [...new Set(found.filters.filter(f => vars.some(v => f.key.endsWith(`.${v}`))).map(f => f.key.slice('filter.'.length, f.key.lastIndexOf('.'))))].sort();
    const filters = names('smudge', 'process');
    return { hook: (mode & 0o111) !== 0, filters, clean: names('clean').filter(n => !filters.includes(n)), fsmonitor: found.fsmonitor, hooksPath: found.hooksPath, others: found.others, hooks: found.hooks };
  },

  programs: programsAt,

  async pointerIntact(main, path) {
    const gitDir = await realGit.gitDir(main, path);
    const file = join(path, '.git');
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (gitDir === null || !st?.isFile() || st.size > 8192) return false;
    const named = /^gitdir: ([^\n]+)\n?$/.exec(readText(file) ?? '')?.[1];
    return named !== undefined && isAbsolute(named) && real(named) === real(gitDir);
  },

  // The safe settings travel in the environment (`run`), so the checkout git starts for the new worktree has them too. No submodule is entered.
  async addWorktree(main, path, branch) {
    const co = { path: main, gitDir: '' };
    const failed = 'git could not make it';
    if (!branch || branch.startsWith('-')) return failed;
    // A registration of this very path whose folder is gone would refuse the branch. Not `worktree prune`: that drops every such
    // registration, a person's own on a disk that is not mounted among them.
    if (!existsSync(path)) await run(co, ['worktree', 'remove', '--force', '--end-of-options', path]);
    if ((await run(co, ['worktree', 'add', '--no-checkout', '--end-of-options', path, branch])).code !== 0) return failed;
    const gitDir = await realGit.gitDir(main, path);
    const at = gitDir === null ? null : { path, gitDir };
    const found = at && await programsAt(at);
    const keys = at && await driverKeys(at);
    const key = !found || !keys ? null
      : found.hooksPath !== null && !isAbsolute(found.hooksPath) ? 'core.hooksPath' : found.fsmonitor !== null ? 'core.fsmonitor'
      : (found.filters[0] ?? found.hooks[0] ?? found.others.find(f => unsafeTyped(f.command) !== null))?.key;
    if (found && keys && key === undefined && (await run(at!, ['-c', 'submodule.recurse=false', 'reset', '--hard'], { filters: filterNames(keys) })).code === 0) return null;
    await run(co, ['worktree', 'remove', '--force', '--end-of-options', path], { filters: keys ? filterNames(keys) : [] });
    return key ? `its git config, as the new worktree reads it, sets ${key.replace(/[^\w.:/-]/g, '?').slice(0, 100)} to a program that git run there would start among the pull request's files` : failed;
  },

  async removeWorktree(main, path) {
    const co = { path: main, gitDir: '' };
    if (!ownDir(path)) return existsSync(path) ? 'failed' : (await run(co, ['worktree', 'remove', '--force', '--end-of-options', path]), 'removed'); // gone already: its registration, and no other, goes
    const gitDir = await realGit.gitDir(main, path);
    const keys = gitDir === null ? null : await driverKeys({ path, gitDir });
    if (gitDir === null || !keys) return 'failed';
    const o: Opts = { filters: filterNames(keys) };
    const changed = await text({ path, gitDir }, ['status', '--porcelain', '--ignore-submodules=all'], o);
    if (changed === null) return 'failed';
    if (changed !== '') return 'dirty';
    return (await run(co, ['worktree', 'remove', '--end-of-options', path], o)).code === 0 ? 'removed' : 'failed';
  },

  // Tree against tree: the working tree and the index are not read, and nothing is converted.
  async changes(co, from, to) {
    const out = await text(co, ['diff-tree', '-r', '-z', '-M', '--raw', '--no-abbrev', '--no-ext-diff', '--no-textconv', ...revs(from, to)]);
    if (out === null || out.includes('�')) return null; // a name that is not UTF-8 cannot be judged by its name
    const parts = out.split('\0');
    const changes: Change[] = [];
    let links = 0;
    for (let i = 0; i + 1 < parts.length;) {
      const [oldMode, mode, , sha, status] = parts[i++]!.slice(1).split(' ') as [string, string, string, string, string];
      const first = parts[i++]!;
      const c: Change = status.startsWith('R') ? { path: parts[i++]!, status: 'R', from: first }
        : { path: first, status: status === 'A' || status === 'D' ? status : 'M' };
      if (oldMode === '160000' || mode === '160000') c.gitlink = true;
      if (status !== 'D') c.sha = sha;
      if (mode === '120000') {
        const target = ++links > MAX_LINKS ? null : await text(co, ['cat-file', 'blob', sha], { max: 8192 });
        if (target === null) return null;
        c.link = target;
      }
      changes.push(c);
    }
    return changes;
  },

  // Tree against tree, as text for an agent to read: no external diff program, no conversion, no colour. `--text`: as for `addedLines` below.
  // `steady`: `diff-tree` reads none of the settings a person gives their own `git diff`; `-M` as `changes` runs it, `-O/dev/null` for no order file.
  async diffTrees(co, from, to, max, steady = false) {
    const r = await run(co, [...(steady ? ['diff-tree', '-r', '-p', '-M', '-O/dev/null'] : ['diff']), '--text', '--no-color', '--no-ext-diff', '--no-textconv', ...revs(from, to)], { max, cut: true });
    return r.code === 0 ? { text: r.out.toString('utf8'), cut: r.cut === true } : null;
  },

  // `--text`: a NUL byte or a `-diff` attribute in the worktree does not turn a file into "binary files differ".
  async addedLines(co, from, to, files) {
    const added: string[] = [];
    for (let at = 0; at < files.length; at += MAX_FILES) {
      const out = await text(co, ['diff-tree', '-r', '-p', '-U0', '-M', '--text', '--no-ext-diff', '--no-textconv', '--no-color', ...revs(from, to), ...files.slice(at, at + MAX_FILES)],
        { max: 8 * 1024 * 1024 });
      if (out === null) return null;
      let hunk = false; // the lines before a file's first `@@` are its headers, `+++ b/...` among them
      for (const line of out.split('\n')) {
        if (line.startsWith('diff --git ')) hunk = false;
        else if (line.startsWith('@@')) hunk = true;
        else if (hunk && line.startsWith('+')) added.push(line.slice(1));
      }
    }
    return added;
  },

  async merges(co, fromHead, toHead) {
    const out = await text(co, ['rev-list', '--count', '--merges', ...revs(`${fromHead}..${toHead}`)]);
    return out === null ? null : Number(out.trim());
  },

  async ahead(co, base, head) {
    const count = await text(co, ['rev-list', '--count', ...revs(`${base}..${head}`)]);
    const stat = await text(co, ['diff', '--shortstat', '--no-ext-diff', '--no-textconv', ...revs(`${base}...${head}`)]);
    if (count === null || stat === null) return null;
    const n = (what: RegExp): number => Number(what.exec(stat)?.[1] ?? 0); // git leaves out what is zero
    return { commits: Number(count.trim()), files: n(/(\d+) files? changed/), added: n(/(\d+) insertions?\(\+\)/), deleted: n(/(\d+) deletions?\(-\)/) };
  },

  async tops(co, tree) {
    const out = await text(co, ['ls-tree', '-z', '--name-only', '--end-of-options', tree]);
    return out === null ? null : list(out);
  },

  async holds(co, tree, paths) {
    if (!paths.length) return [];
    const out = await text(co, ['ls-tree', '-z', '--name-only', '--end-of-options', tree, ...paths]);
    if (out === null) return null;
    const entries = list(out); // a path itself, or, when another of the paths lies inside it, what it holds
    return paths.filter(p => entries.some(e => e === p || e.startsWith(`${p}/`)));
  },

  async entries(co, tree, dir) {
    const out = await text(co, ['ls-tree', '-z', '-l', '--end-of-options', tree, `${dir}/`]);
    if (out === null) return null;
    return list(out).map(line => {
      const [mode, , sha, size] = line.slice(0, line.indexOf('\t')).split(/ +/);
      const regular = mode === '100644' || mode === '100755';
      return { name: line.slice(line.indexOf('\t') + 1 + dir.length + 1), blob: regular ? sha! : null, size: regular ? Number(size) : 0 };
    });
  },

  blob: (co, sha, max) => text(co, ['cat-file', 'blob', sha], { max }),

  /**
   * The tree is staged without reading the working tree a second time: the private index that `stage`
   * just built, and found equal to the judged tree, becomes the checkout's own, the way git replaces
   * an index (written as `index.lock`, then renamed). So what is committed is exactly what was judged,
   * whatever the worktree does meanwhile. Where the config defines a clean filter, each changed file
   * an attribute gives one to is first put through it, from the judged content (`hash-object --path`):
   * that is the one place a configured filter runs, as it would at any commit.
   *
   * `git commit` itself runs with the human's config as it is, but for the file-system monitor and
   * automatic maintenance: its hooks run (outside every sandbox, on code an agent edited: the same
   * exposure as a check), and so does a signing program when one is configured.
   */
  async commit(co, message, tree, branch, indexFile, pgidFile, before, opts) {
    const refused = (output: string, changed = false): Committed => ({ ok: false, changed, output });
    const staged = await stage(co, indexFile, opts?.presentSkipAtBase);
    try {
      if (!staged) return refused('the worktree could not be read');
      if (staged.tree !== tree) return refused('', true);
      const on = await run(co, ['symbolic-ref', '-q', 'HEAD']);
      if (on.code !== 0 || on.out.toString('utf8').trim() !== `refs/heads/${branch}`) {
        const where = on.code === 0 ? on.out.toString('utf8').trim().replace(/^refs\/heads\//, '') : 'a detached head';
        return refused(`the worktree is not on the ticket's branch ${branch} (it is on ${where}): nothing was committed. Switch back to ${branch}.`);
      }
      // A merge, cherry-pick, revert or rebase somebody left half done would be finished by this commit, under the stage's name.
      const midway = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'].find(name => existsSync(join(co.gitDir, name)));
      if (midway) return refused(`a merge, cherry-pick, revert or rebase is in progress in this worktree (${midway}); nothing was committed. Finish or abort it by hand.`);
      const o: Opts = { index: indexFile, filters: filterNames(staged.keys) };
      const head = (await text(co, ['rev-parse', '-q', '--verify', 'HEAD^{tree}']))?.trim();
      if (!head) return refused('the checkout has no commit to build on');
      let commits = tree;
      const cleaners = filterNames(staged.keys, ['clean', 'process']);
      if (cleaners.length) {
        const raw = await text(co, ['diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', ...revs(head, tree)]);
        if (raw === null) return refused('the changes could not be read');
        const parts = raw.split('\0');
        const files: { path: string; mode: string; sha: string }[] = [];
        for (let i = 0; i + 1 < parts.length; i += 2) {
          const [, mode, , sha] = parts[i]!.slice(1).split(' ') as [string, string, string, string];
          if (mode.startsWith('100')) files.push({ path: parts[i + 1]!, mode, sha });
        }
        const attrs = files.length ? await text(co, ['check-attr', '-z', '--stdin', 'filter'], { stdin: nul(files.map(f => f.path)) }) : '';
        if (attrs === null) return refused('the attributes of the changed files could not be read');
        const values = attrs.split('\0'); // path, attribute, value, over and over
        let info = '';
        for (const [k, f] of files.entries()) {
          if (!cleaners.includes(values[3 * k + 2] ?? '')) continue;
          const content = await run(co, ['cat-file', 'blob', f.sha]);
          const cleaned = content.code === 0 ? await text(co, ['hash-object', '-w', '--stdin', `--path=${f.path}`], { plain: true, stdin: content.out }) : null;
          if (cleaned === null) return refused(`the filter for ${f.path} failed`);
          info += `${f.mode} ${cleaned.trim()}\t${f.path}\0`;
        }
        if (info && await text(co, ['update-index', '-z', '--index-info'], { ...o, stdin: info }) === null) return refused('the filtered files could not be staged');
        commits = (await text(co, ['write-tree'], o))?.trim() ?? '';
        if (!commits) return refused('the filtered files could not be staged');
      }
      if (commits === head) return { ok: true, sha: null, tree: commits };
      // What a person staged here is not dropped: the index must be as HEAD has it, as drover last left it, or already what is committed now.
      const ours = readText(join(co.gitDir, OURS));
      if (staged.was === null) return refused('the worktree\'s index holds entries that are not merged; nothing was committed');
      if (![head, ours, commits].includes(staged.was)) {
        const differs = async (from: string, to: string) => list(await text(co, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', ...revs(from, to)]) ?? '\0?');
        const mine = new Set(await differs(staged.was, head));
        const lost = (await differs(staged.was, commits)).find(path => mine.has(path));
        if (lost !== undefined) return refused(`something is staged in this worktree that drover did not stage (${lost.slice(0, 200)}); committing would drop it, so nothing was committed. Commit or unstage it by hand.`);
      }
      const lock = join(co.gitDir, 'index.lock');
      const mark = join(co.gitDir, LOCK_MARK);
      try {
        copyIndex(indexFile, lock, constants.COPYFILE_EXCL); // refused while another git holds the index
        writeFileSync(mark, lockId(lstatSync(lock)));
      } catch (e) {
        return refused(`the worktree's index is locked or cannot be written (${join(co.gitDir, 'index.lock')}): ${e instanceof Error ? e.message : String(e)}`);
      }
      try {
        if (indexStamp(join(co.gitDir, 'index')) !== staged.stamp) throw new Error('it changed while the commit was being prepared');
        rmSync(mark, { force: true }); // before the lock becomes the index: a mark never names the index itself
        renameSync(lock, join(co.gitDir, 'index'));
        writeFileSync(join(co.gitDir, OURS), commits);
      } catch (e) {
        rmSync(lock, { force: true });
        rmSync(mark, { force: true });
        return refused(`the worktree's index cannot be written: ${e instanceof Error ? e.message : String(e)}`);
      }
      // The last look before git runs: what the tree does not hold (repositories inside the worktree, watched files git ignores) is as it was judged.
      const moved = await before?.();
      if (moved) return refused(moved, true);
      const left = co.until === undefined ? COMMIT_TIMEOUT_MS : Math.min(COMMIT_TIMEOUT_MS, co.until - Date.now());
      if (left <= 0 || co.signal?.aborted) return refused('there was no time left to commit');
      // `XDG_CONFIG_HOME`: where git looks for the committer's own config when there is no `~/.gitconfig`; given to the commit alone.
      const xdg: Record<string, string> = process.env.XDG_CONFIG_HOME === undefined ? {} : { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
      const env = withConfig({ ...gitEnv(), ...xdg, GIT_EDITOR: ':' }, AT_COMMIT);
      if (!ownDir(co.path)) return refused('the worktree is no longer a folder of its own');
      const running = runGroup([...base(co), 'commit', '-q', '-m', message], co.path, env, left, pgidFile);
      co.signal?.addEventListener('abort', running.kill, { once: true });
      const r = await running.result;
      if (r.code !== 0 || r.timedOut) {
        // What a hook left staged before it refused (a formatter's `git add`) is drover's own doing, not something staged by hand.
        const left = (await text(co, ['write-tree']))?.trim();
        if (left) writeFileSync(join(co.gitDir, OURS), left);
        return refused(r.output);
      }
      const sha = (await text(co, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']))?.trim();
      const made = (await text(co, ['rev-parse', '-q', '--verify', 'HEAD^{tree}']))?.trim();
      if (!sha || !made) return refused(UNREAD_BACK);
      return made === commits ? { ok: true, sha, tree: commits } : { ok: true, sha, tree: commits, committed: made }; // a hook changed what was committed
    } finally {
      rmSync(indexFile, { force: true });
    }
  },

  // `--no-show-signature`: a configured `log.showSignature` would run the signing program.
  async commitInfo(co, sha) {
    const out = await text(co, ['log', '-1', '--no-show-signature', '--format=%P%x00%s%x00%T', ...revs(sha)]);
    const [parents, subject, tree] = out?.replace(/\n$/, '').split('\0') ?? [];
    return tree ? { parents: parents!.split(' ').filter(Boolean), subject: subject!, tree } : null;
  },

  // The ids are object ids and nothing else, so none is read as an option; the safe settings switch every hook off (`reference-transaction` too).
  async keepRef(co, ref, at) {
    if (!ref.startsWith(KEPT_REFS) || (await run(co, ['check-ref-format', ref])).code !== 0) return null;
    const ids = 'commit' in at ? [at.commit] : [at.tree, ...(at.parent === null ? [] : [at.parent])];
    if (!ids.every(id => OBJECT_ID.test(id))) return null;
    await freeKeptRefs(co);
    const sha = 'commit' in at ? at.commit
      : (await text(co, ['commit-tree', '--no-gpg-sign', ...(at.parent === null ? [] : ['-p', at.parent]), '-m', 'drover: kept round', at.tree], { env: KEEPER }))?.trim();
    return sha && OBJECT_ID.test(sha) && (await run(co, ['update-ref', ref, sha])).code === 0 ? sha : null;
  },

  async dropRefs(co, prefix) {
    if (!prefix.startsWith(KEPT_REFS) || !prefix.endsWith('/')) return null;
    const refs = (await text(co, ['for-each-ref', '--format=%(refname)', prefix]))?.split('\n').filter(r => r.startsWith(prefix));
    if (!refs) return null;
    return !refs.length || (await run(co, ['update-ref', '--stdin'], { stdin: refs.map(r => `delete ${r}\n`).join('') })).code === 0 ? refs.length : null;
  },

  // `--ignore-submodules=all`: a repository inside that is in the index is not entered (its own config would decide what runs there).
  async dirty(co) {
    const git = await inVault(co);
    const out = git && await printed(git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all']));
    if (out === null || out.includes('\uFFFD')) return null; // a name that is not UTF-8 is no name to hand on
    const parts = out.split('\0');
    const paths = new Set<string>();
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i]!;
      if (entry.length < 4) continue;
      paths.add(entry.slice(3));
      if (/[RC]/.test(entry.slice(0, 2))) paths.add(parts[++i]!); // a rename or a copy: the name it had follows
    }
    return [...paths].sort();
  },

  async ignoredFiles(co) {
    const git = await inVault(co);
    const out = git && await printed(git(['ls-files', '--others', '--ignored', '--exclude-standard', '-z']));
    if (out === null || out.includes('\uFFFD') || list(out).length > MAX_IGNORED) return null;
    return list(out).flatMap(path => {
      try {
        const st = lstatSync(join(co.path, path));
        return [{ path, size: st.size, mtimeMs: st.mtimeMs }];
      } catch {
        return []; // gone since it was listed
      }
    });
  },

  // `-v`: the tag is lower case for an entry marked assume-unchanged, `S` (or `s`) for skip-worktree.
  async unlisted(co) {
    const git = await inVault(co);
    const out = git && await printed(git(['ls-files', '-s', '-v', '-z']));
    if (out === null || out.includes('\uFFFD')) return null;
    return [...new Set(list(out).flatMap(entry => (/^\S 160000 /.test(entry) ? [`${pathOf(entry)}/`] : /^[Sa-z] /.test(entry) ? [pathOf(entry)] : [])))].sort();
  },

  midway: co => !co.gitDir || MIDWAY.some(name => lstatSync(join(co.gitDir, name), { throwIfNoEntry: false }) !== undefined),

  async droverCommit(co, sha) {
    const git = await inVault(co);
    return git && droverCommit(git, sha);
  },

  // `cat-file -e`: 0 there, 1 not there, anything else git failing.
  async hasCommit(co, sha) {
    const git = OBJECT_ID.test(sha) ? await inVault(co) : null;
    const { code } = git ? await git(['cat-file', '-e', sha]) : { code: -1 };
    return code === 0 ? true : code === 1 ? false : null;
  },

  // Each entry is `<origin>\0<key>\n<value>\0`; an origin that is no file (the command line, a blob) names no path.
  async configSources(co) {
    const r = await run(co, ['config', '--list', '--show-origin', '-z'], { plain: true });
    if (r.code !== 0) return null;
    const parts = r.out.toString('utf8').split('\0');
    const files = new Set<string>();
    const named = new Map<string, string>(); // the last value of a key is the one git uses
    const placed = (value: string, from: string): string => (value.startsWith('~/') ? join(homedir(), value.slice(2)) : resolve(from, value));
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [origin, entry] = [parts[i]!, parts[i + 1]!];
      const [key, value] = entry.includes('\n') ? [entry.slice(0, entry.indexOf('\n')), entry.slice(entry.indexOf('\n') + 1)] : [entry, ''];
      const from = origin.startsWith('file:') ? resolve(co.path, origin.slice('file:'.length)) : null;
      if (from !== null) files.add(from);
      if (/^include(if\..*)?\.path$/i.test(key) && value !== '') files.add(placed(value, from === null ? co.path : dirname(from)));
      if (/^core\.(attributesfile|excludesfile)$/i.test(key)) named.set(key.toLowerCase(), value);
    }
    return { files: [...files], named: [...named.values()].filter(value => value !== '').map(value => placed(value, co.path)) };
  },

  async commitsSince(co, from) {
    const git = OBJECT_ID.test(from) ? await inVault(co) : null;
    const all = git && await commitsIn(git, ['-n', '1000', ...revs(`${from}..HEAD`)]);
    return all ? all.map(c => ({ sha: c.sha, parent: c.parents[0] ?? '', message: c.message, drover: c.drover && c.parents.length === 1 && DROVER_MESSAGE.test(c.message) })) : null;
  },

  /*
   * An empty list is refused first of all: `git add -A` with no path stages everything, and `git reset` with none unstages the owner's
   * whole index. `git add -A` of the paths makes a new file known to git and stages a removed one as removed; then `commitOnly`.
   */
  async commitPaths(co, paths, message, branch, owners = []) {
    const refused = (output: string): PathsCommitted => ({ ok: false, output });
    if (!namesOnly(co, paths)) return refused(NOT_PATHS);
    if (!DROVER_MESSAGE.test(message)) return refused(NOT_MESSAGE);
    const git = await inVault(co);
    const before = git && !realGit.midway(co) ? await onBranch(git, branch) : null;
    if (!git || !before) return refused(NOT_READY);
    // The list is not trusted: what has anything staged is its owner's (an agent cannot stage), and so is what `owners` names.
    const staged = await printed(git(['diff-index', '--cached', '--name-only', '-z', '--no-renames', '--ignore-submodules=all', ...revs('HEAD')]));
    if (staged === null) return refused(NOT_READY);
    const theirs = new Set([...list(staged), ...owners]);
    const under = owners.filter(o => o.endsWith('/'));
    if (paths.some(p => theirs.has(p) || under.some(o => p.startsWith(o)))) return refused(OWNERS);
    const stdin = nul(paths);
    // drover's git runs no filter, so a path a filter applies to would be stored as written (plain text in an encrypted repository):
    // the whole commit is refused, by what git itself says of these very paths, and also when git cannot say. Which driver that is, and
    // whether the config defines it, is not looked up. A `.gitattributes` among the paths could switch a filter off for the others.
    if (paths.some(p => p.split('/').at(-1)!.toLowerCase() === '.gitattributes')) return refused(ATTRIBUTES_FILE);
    const attrs = await printed(git(['check-attr', '-z', '--stdin', 'filter'], { stdin }));
    const values = attrs === null ? null : list(attrs).filter((_field, i) => i % 3 === 2);
    if (values === null || values.length !== paths.length) return refused(FILTER_UNREAD);
    if (values.some(value => value !== 'unspecified' && value !== 'unset')) return refused(FILTER_APPLIES);
    // `check-attr` prints the same two words for a driver literally named so: with such a driver in the config, git's answer cannot be told apart.
    const named = (await git(['config', '--get-regexp', '^filter\\.(unset|unspecified)\\.'])).code;
    if (named !== 1) return refused(named === 0 ? FILTER_APPLIES : FILTER_UNREAD);
    const unstage = (): Ran => git(['reset', '-q', ...FROM_STDIN], { stdin }); // a path reset: it unstages them and touches no file
    if ((await git(['add', '-A', ...FROM_STDIN], { stdin })).code !== 0) return (await unstage(), refused('the paths could not be staged'));
    const made = await commitOnly(git, before, paths, message);
    if (made === 'unread') return refused(UNREAD_BACK);
    return made === 'refused' ? (await unstage(), refused('git refused the commit')) : { ok: true, ...made };
  },

  /*
   * `git rm` of the paths the commit added, `git restore` from its parent of the others (never `git checkout <parent>`: with no path
   * that moves the head off the branch, where `git restore` refuses), each only with a path; then `commitOnly` of all of them. A step
   * that fails before the commit puts the paths back as `sha` has them, which is how they were found. `git rm` takes a folder it
   * emptied with it: the folders the added paths lay in are made again, so only files go.
   */
  async revertPaths(co, sha, branch) {
    const refused: Reverted = { ok: false, output: NOT_REVERTED };
    const git = await inVault(co);
    const before = git && !realGit.midway(co) ? await onBranch(git, branch) : null;
    const made = git && before ? await droverCommit(git, sha) : null;
    if (!git || !before || !made) return refused;
    const raw = await printed(git(['diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', ...revs(made.parent, sha)]));
    if (raw === null || raw.includes('\uFFFD')) return refused;
    const parts = raw.split('\0');
    const added: string[] = [];
    const others: string[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [oldMode, mode, , , status] = parts[i]!.slice(1).split(' ');
      if (oldMode === '160000' || mode === '160000') return refused; // a repository inside: never entered, never removed
      (status === 'A' ? added : others).push(parts[i + 1]!);
    }
    const all = [...added, ...others];
    if (!namesOnly(co, all)) return refused;
    // None of them may have changed since: not in a later commit, not in the index, not on disk (a repository that appeared over one too).
    const since = await printed(git(['diff-tree', '-r', '-z', '--name-only', '--no-renames', ...revs(sha, 'HEAD')]));
    const dirty = await realGit.dirty(co);
    if (since === null || !dirty) return refused;
    const moved = new Set([...list(since), ...dirty]);
    const inside = dirty.filter(d => d.endsWith('/'));
    if (all.some(p => moved.has(p) || inside.some(d => p.startsWith(d)))) return refused;
    const back = async (): Promise<Reverted> => (await git(['restore', `--source=${sha}`, '--staged', '--worktree', ...FROM_STDIN], { stdin: nul(all) }), refused);
    const folders = [...new Set(added.map(p => dirname(join(co.path, p))))];
    if (added.length && (await git(['rm', '-q', ...FROM_STDIN], { stdin: nul(added) })).code !== 0) return back();
    for (const dir of folders) mkdirSync(dir, { recursive: true });
    if (others.length && (await git(['restore', `--source=${made.parent}`, '--staged', '--worktree', ...FROM_STDIN], { stdin: nul(others) })).code !== 0) return back();
    const subject = made.message.slice(0, made.message.indexOf('\n'));
    const undone = await commitOnly(git, before, all, `Revert "${subject}"\n\n${made.message.slice(made.message.lastIndexOf('\n') + 1)}`);
    if (undone === 'unread') return { ok: false, output: REVERT_UNREAD }; // left as the revert made it
    return undone === 'refused' ? back() : { ok: true, sha: undone.sha };
  },
};

/** The tree `commit` last handed to `git commit` in the worktree whose git directory is `gitDir` (its filters run); null when none is kept. */
export function stagedTree(gitDir: string): string | null {
  const tree = readText(join(gitDir, OURS))?.trim() ?? '';
  return /^[0-9a-f]{40,64}$/.test(tree) ? tree : null;
}
