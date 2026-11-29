import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { vaultPathProblem, vaultTempProblem } from '../config/vault';
import { seatCtl, stateDir } from '../paths';
import { inside, real } from '../policy/actions';
import { neverAuto } from '../policy/never';
import type { ProjectConfig } from '../types';
import { ownDir, readKept, validKey } from './folder';
import type { Change, Checkout, GitReader, IgnoredFile } from './git';
import { unsafeConfig } from './repo-config';

/*
 * The vault as a repository. Its notes, its index and whatever is uncommitted in it are its owner's; a Keeper seat writes note files
 * there and nothing else (the vault's `.git` is denied to it), and the daemon commits what that seat changed: exactly those paths,
 * around the owner's own uncommitted work, with no hook, no filter and no signing (git.ts). That one commit is then checked, and
 * undone by a commit of the same paths when it holds what a vault must not. Nothing here pushes, fetches or names a remote.
 */

export const MAX_VAULT_FILES = 200;
export const MAX_VAULT_BYTES = 2 * 1024 * 1024;
export const MAX_HITS_SHOWN = 50;
export const MAX_DIRTY = 500;

/** The subject of the vault's commit: the ticket's key, validated here, a trigger of the daemon's own, and nothing an agent wrote. */
export function vaultSubject(key: string, trigger: string): string {
  if (!validKey(key)) throw new Error('a vault commit is named after a valid ticket key');
  return `drover: ${key} notes (${trigger})`;
}

const MAX_SOURCES = 20;

/**
 * The whole message of the vault's commit: the subject, one `drover-source:` line per source (a repo of the ticket by its config name,
 * and the head drover last committed or judged there; at most `MAX_SOURCES`, then how many more), and last a line that names the ticket and the run with a nonce made here. By that line and drover's identity the daemon
 * knows its own commit again (git.ts `droverCommit`): a commit its owner, or an app, makes in the same moment is never taken for it.
 * It stays the last line: the commit is looked for by it, and a revert carries it alone.
 */
export function vaultMessage(key: string, trigger: string, run: number, sources: { repo: string; sha: string }[] = []): string {
  if (!Number.isSafeInteger(run) || run < 0) throw new Error('a vault commit names its run by a number');
  if (!sources.every(s => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(s.repo) && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s.sha))) throw new Error('a vault commit names a source by a repo name and a commit id');
  const lines = sources.slice(0, MAX_SOURCES).map(s => `drover-source: ${s.repo} ${s.sha}\n`).join('');
  const more = sources.length > MAX_SOURCES ? `drover-source: and ${sources.length - MAX_SOURCES} more\n` : '';
  return `${vaultSubject(key, trigger)}\n\n${lines}${more}drover-run: ${key} ${run} ${randomBytes(16).toString('hex')}`;
}

/*
 * A tripwire, not a guarantee: a fixed list of the commonest shapes a secret is written in. It does not find what is encoded, split
 * over lines or by invisible characters, or shaped otherwise, and it does not look for personal data. Each pattern takes time linear
 * in a line's length but two (`jwt`, `url with a password`), which `pieces` bounds.
 */
export const SECRET_PATTERNS: { name: string; re: RegExp }[] = [
  { name: 'private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/ },
  { name: 'aws access key', re: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'github token', re: /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/ },
  { name: 'slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'api key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  // a name that ends a longer one (`DB_PASSWORD`, `client_secret`) or goes on by one of five endings (`secret_access_key`, `api_key_secret`), bare or between quotes;
  // and not a value that plainly points elsewhere: a variable, an environment read, a path, a URL (one with a password is its own pattern), a call
  { name: 'assigned secret', re: /(?<![A-Za-z0-9])(password|passwd|secret|token|api[_-]?key|private[_-]?key)(?:[_-](?:access[_-]key|key|token|secret|password))?["']?\s*[:=]\s*["']?(?!\$|process\.env\b|os\.environ\b|~\/|\.{0,2}\/|[a-z][a-z0-9+.-]{0,30}:\/\/|[A-Za-z_][A-Za-z0-9_.]{0,80}\()[^\s"']{12,}/i },
  { name: 'url with a password', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:\/@]+:[^\s:\/@]{6,}@/i },
  { name: 'stripe key', re: /\b[sr]k_live_[A-Za-z0-9]{16,}/ },
  { name: 'google api key', re: /\bAIza[A-Za-z0-9_-]{35}/ },
  { name: 'gitlab token', re: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { name: 'npm token', re: /\bnpm_[A-Za-z0-9]{36}/ },
  { name: 'authorization header', re: /\bAuthorization["']?\s*[:=]\s*["']?(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/i },
];

/** `what`: a pattern's name or one of the fixed reasons of this file; never a text from a file. `line`: in the file as the commit left it. */
export interface Hit { path: string; line: number | null; what: string }

export const SKIP = {
  gone: 'the vault folder is not there', notRepo: 'the vault is not the top of a git repository', unread: 'git could not read the vault',
  empty: 'the vault has no commit yet', detached: 'the vault is on no branch', midway: 'the vault is in the middle of a merge, a rebase, a cherry-pick, a revert, a bisect or an am',
  unsafe: 'the vault\'s git config names a program drover does not know as safe', tooDirty: 'the vault has more than 500 uncommitted paths',
  sparse: 'the vault is a sparse checkout with more than 500 paths left out or uncommitted',
  included: 'the vault\'s git config includes a file inside the vault', named: 'the vault\'s git config names an attributes or excludes file inside the vault',
} as const;

/**
 * Whether a Keeper seat may start on the project's vault now, and what its owner has uncommitted there (`dirty`: no reason to skip;
 * those paths are the owner's for the run). Else why not, a fixed text. The path is judged as a string first (`vaultPathProblem`: under
 * test the real vault is refused there, before any file or git call); then the folder, its `.git` (a directory of its own: the git
 * directory is named, never found through a pointer), a branch with a commit, nothing half done, a git config held to the allow-list
 * with the vault itself as a tree an agent writes, no config, attributes or excludes file of it inside the vault's own tree, and the bound on
 * the dirty set.
 */
export async function vaultReady(deps: { git: GitReader }, config: ProjectConfig): Promise<{ co: Checkout; branch: string; head: string; dirty: string[] } | { skip: string }> {
  const path = config.vault?.path;
  if (path === undefined) return { skip: SKIP.gone };
  const problem = vaultTempProblem(path) ?? vaultPathProblem(path, { root: config.root, repos: Object.values(config.repos), state: stateDir() });
  if (problem !== null) return { skip: problem };
  if (!ownDir(path)) return { skip: SKIP.gone };
  if (!lstatSync(join(path, '.git'), { throwIfNoEntry: false })?.isDirectory()) return { skip: SKIP.notRepo };
  const co: Checkout = { path, gitDir: join(path, '.git') };
  const facts = await deps.git.facts(co);
  if (!facts || (facts.head === null && facts.branch === null)) return { skip: SKIP.unread };
  if (facts.head === null) return { skip: SKIP.empty };
  if (facts.branch === null || facts.branch.startsWith('refs/')) return { skip: SKIP.detached }; // a head that names something outside `refs/heads/` is on no branch
  if (deps.git.midway(co)) return { skip: SKIP.midway };
  if (await unsafeConfig(deps.git, 'vault', co, { trusted: config.trustedGitPrograms ?? [], trees: [path] }) !== null) return { skip: SKIP.unsafe };
  // A config file inside the vault's tree is one Keeper could write, and the owner's own git reads it there with no safe setting.
  const sources = await deps.git.configSources(co);
  if (!sources) return { skip: SKIP.unread };
  const [top, gitDir] = [real(path), real(co.gitDir)];
  const within = (file: string): boolean => inside(top, real(file)) && !inside(gitDir, real(file));
  if (sources.files.some(within)) return { skip: SKIP.included };
  // So is the file `core.attributesFile` names (it decides which filters apply to a note, which the commit asks git about) and the one
  // `core.excludesFile` names (it decides what git ignores, as a `.gitignore` does).
  if (sources.named.some(within)) return { skip: SKIP.named };
  const listed = await deps.git.dirty(co);
  const unlisted = await deps.git.unlisted(co);
  if (!listed || !unlisted) return { skip: SKIP.unread };
  const dirty = [...new Set([...listed, ...unlisted])].sort();
  // In a sparse checkout every path left out is marked skip-worktree, and so is on the list: said as what it is.
  if (dirty.length > MAX_DIRTY) return { skip: lstatSync(join(co.gitDir, 'info', 'sparse-checkout'), { throwIfNoEntry: false }) ? SKIP.sparse : SKIP.tooDirty };
  return { co, branch: facts.branch, head: facts.head, dirty };
}

/**
 * The vault's checkout as far as its history may be read, ready or not (in the middle of a merge, on no branch, too dirty for a
 * Keeper): the folder its own, its `.git` a directory of its own, and its git config held to the allow-list, as `vaultReady` asks
 * first. `gone`: no repository is there to read (no folder, or no `.git` folder of its own), with the reason. Null when drover may
 * not read it: its path or its git config is refused.
 */
export async function vaultHistory(deps: { git: GitReader }, config: ProjectConfig): Promise<Checkout | { gone: string } | null> {
  const path = config.vault?.path;
  if (path === undefined) return { gone: SKIP.gone };
  if ((vaultTempProblem(path) ?? vaultPathProblem(path, { root: config.root, repos: Object.values(config.repos), state: stateDir() })) !== null) return null;
  if (!ownDir(path)) return { gone: SKIP.gone };
  if (!lstatSync(join(path, '.git'), { throwIfNoEntry: false })?.isDirectory()) return { gone: SKIP.notRepo };
  const co: Checkout = { path, gitDir: join(path, '.git') };
  return await unsafeConfig(deps.git, 'vault', co, { trusted: config.trustedGitPrograms ?? [], trees: [path] }) === null ? co : null;
}

/**
 * What the daemon keeps of the vault when a Keeper seat is about to start, in the seat's control directory, which no agent reaches
 * (remember.ts `beforeKeeper`): the checkout it was found ready at, what its owner had uncommitted there (`dirty`, as `vaultReady`
 * gives it), its ignored files (null: not compared), the trees of the ticket's worktrees (null: not taken), and the whole message
 * of the commit to come, by which the daemon knows that commit again.
 */
export interface VaultAt { path: string; branch: string; head: string; dirty: string[]; ignored: IgnoredFile[] | null; trees: string | null; message: string }
export const vaultAtFile = (seatId: number): string => join(seatCtl(seatId), 'vault.json');
/** `VaultAt` of the seat; undefined for a seat whose agent was never started. */
export function vaultAt(seatId: number): VaultAt | undefined {
  const kept = readKept(vaultAtFile(seatId));
  return kept === undefined ? undefined : JSON.parse(kept) as VaultAt;
}

/** The paths of `now` that are not in `before`: what a seat changed, given the dirty set at its start and the one after it. */
export function keeperPaths(before: string[], now: string[]): string[] {
  const had = new Set(before);
  return now.filter(path => !had.has(path));
}

const NESTED = 'a repository appeared inside the vault';
const holdsGit = (dir: string): boolean => {
  try {
    return lstatSync(join(dir, '.git'), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false; // a file: nothing lies in it
  }
};

/**
 * Commits what the seat that started at `at` changed: the paths dirty now that were not dirty then, and no other. `'none'` when there
 * are none. A path among them that ends in `/` (git lists a repository inside so) or is a folder holding a `.git`: `failed`, before
 * anything is staged. Once such a folder is in the index, git run on the vault starts that repository's own filters and hooks, which
 * the safe settings never read.
 */
export async function commitKeeper(
  deps: { git: GitReader }, at: { co: Checkout; branch: string; dirty: string[] }, message: string,
): Promise<{ sha: string; parent: string; paths: string[] } | 'none' | { failed: string }> {
  const now = await deps.git.dirty(at.co);
  if (!now) return { failed: SKIP.unread };
  const paths = keeperPaths(at.dirty, now);
  if (!paths.length) return 'none';
  if (paths.some(path => path.endsWith('/') || holdsGit(join(at.co.path, path)))) return { failed: NESTED };
  const made = await deps.git.commitPaths(at.co, paths, message, at.branch, at.dirty);
  return made.ok ? { sha: made.sha, parent: made.parent, paths } : { failed: made.output };
}

/** The paths of `now` that are not in `before`, or are there with another size or time: what was written where git does not look. */
export function ignoredChanges(before: IgnoredFile[], now: IgnoredFile[]): string[] {
  const had = new Map(before.map(f => [f.path, f]));
  return now.filter(f => had.get(f.path)?.size !== f.size || had.get(f.path)?.mtimeMs !== f.mtimeMs).map(f => f.path);
}

/**
 * Two of the patterns take time that grows with the square of a line's length on text made for it, so a line longer than this is
 * searched in pieces of this length, each starting half a piece after the last: whatever is shorter than half a piece is whole in one.
 */
const PIECE = 2048;
function pieces(line: string): string[] {
  if (line.length <= PIECE) return [line];
  const parts: string[] = [];
  for (let from = 0; from < line.length; from += PIECE / 2) parts.push(line.slice(from, from + PIECE));
  return parts;
}

/**
 * `scanDiff`, and how many file sections the diff has. The lines of a hunk are counted off by its header, so a note's own text is never
 * taken for a header; a file's name is never read from the diff (git quotes and escapes it there): the n-th section is `names[n]`.
 */
function scan(diff: string, names: string[]): { hits: Hit[]; files: number } {
  const hits: Hit[] = [];
  let files = 0;
  let line = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const text of diff.split('\n')) {
    if (oldLeft <= 0 && newLeft <= 0) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
      if (hunk) [oldLeft, line, newLeft] = [Number(hunk[1] ?? 1), Number(hunk[2]), Number(hunk[3] ?? 1)];
      else if (text.startsWith('diff --git ')) files++;
    } else if (text.startsWith('-')) oldLeft--;
    else if (text.startsWith('+')) {
      const parts = pieces(text.slice(1));
      for (const p of SECRET_PATTERNS) if (parts.some(part => p.re.test(part))) hits.push({ path: names[files - 1] ?? '.', line, what: p.name });
      newLeft--;
      line++;
    } else if (!text.startsWith('\\')) { // context; `\ No newline at end of file` is no line
      oldLeft--;
      newLeft--;
      line++;
    }
  }
  return { hits, files };
}

/**
 * For each added line of a unified diff, one hit per secret pattern it matches, with the line's number in the new file. `names`: the
 * paths of the diff's file sections in its own order, as `changes` gives them (a removed file has a section too); a section past the
 * list is reported at `.`. `diffTrees` runs `git diff --text`, so every file is scanned as text.
 */
export const scanDiff = (diff: string, names: string[]): Hit[] => scan(diff, names).hits;

/** A `.gitignore` an agent wrote changes what git lists, and so what this check and the look at ignored paths see. */
const IGNORE_FILE = 'a .gitignore: what the vault ignores is its owner\'s to say';
/** git takes a folder that holds a file of this name (with `objects/` and `refs/`) for a repository, and reads its `config`: no note is called that. */
const HEAD_FILE = 'a file named HEAD: a git directory may be forming';

/** A dot folder is where an editor, a host or a tool of the vault's owner keeps what it runs (`.obsidian`, `.github`, `.vscode`). */
const DOT_PATH = 'a dot path: Keeper writes notes only';

/**
 * The hits of a commit's paths, each with no line: a link, a submodule, a path inside a `.git` folder, whatever `never` names, a path
 * with a part that starts with a dot (said once, when none of the others names it), and each secret pattern the path itself matches.
 */
export function pathHits(changes: Change[], never: (rel: string) => string | null): Hit[] {
  return changes.flatMap(c => {
    const named = [
      c.link !== undefined ? 'a link' : null, c.gitlink ? 'a submodule' : null, /(^|\/)\.git(\/|$)/i.test(c.path) ? 'inside a .git folder' : null,
      /(^|\/)HEAD$/i.test(c.path) ? HEAD_FILE : null, /(^|\/)\.gitignore$/i.test(c.path) ? IGNORE_FILE : null, never(c.path),
    ].filter((what): what is string => what !== null);
    const dot = !named.length && c.path.split('/').some(part => part.startsWith('.')) ? [DOT_PATH] : [];
    const secrets = SECRET_PATTERNS.filter(p => pieces(c.path).some(part => p.re.test(part))).map(p => `${p.name} in the file's name`);
    return [...named, ...dot, ...secrets].map(what => ({ path: c.path, line: null, what }));
  });
}

/**
 * What the one commit `c` changed, and nothing else, judged: its paths (`pathHits`, with the never-auto list over the vault as the only
 * tree: secrets, agent and config files, the files read at a commit), then the added lines of its diff (`scanDiff`). More than the
 * bounds, or a commit that cannot be read, is one hit at `.`; so is a diff whose sections are not one per change (the owner's own diff
 * settings can lay it out another way), since a hit could then be told at the wrong file.
 */
export async function checkCommit(deps: { git: GitReader }, co: Checkout, c: { sha: string; parent: string }): Promise<Hit[]> {
  const one = (what: string): Hit[] => [{ path: '.', line: null, what }];
  const made = await deps.git.droverCommit(co, c.sha);
  if (!made) return one('not a commit drover made'); // its owner's, or an app's: not looked into, and never undone (`revertPaths` asks the same)
  if (made.parent !== c.parent) return one('the commit could not be read');
  const changes = await deps.git.changes(co, c.parent, c.sha);
  if (!changes) return one('the commit could not be read');
  if (changes.length > MAX_VAULT_FILES) return one(`more than ${MAX_VAULT_FILES} files`);
  const top = real(co.path);
  // Nothing of a project lies in a vault: its config folders (`prompts/`, `scripts/`) are ordinary names here, so the project root is a place no commit reaches.
  const ctx = { cwd: top, worktrees: [top], runDir: join(top, '.git'), projectRoot: join(top, '.git'), extra: [] };
  const hits = pathHits(changes, rel => neverAuto({ kind: 'write', path: join(top, rel) }, ctx));
  if (changes.some(ch => ch.gitlink)) return hits; // its diff is not asked for: git may step into the repository inside to print it
  const diff = await deps.git.diffTrees(co, c.parent, c.sha, MAX_VAULT_BYTES, true);
  if (!diff) return one('the commit could not be read');
  if (diff.cut) return one('more than 2 MiB of text');
  const found = scan(diff.text, changes.map(ch => ch.path));
  return found.files === changes.length ? [...hits, ...found.hits] : one('the commit could not be read');
}
