/**
 * What a tool call would do, as the policy judges it: reads, writes, shell commands, or a tool the
 * policy does not know (which is denied). Every path is a real path: symlinks followed, `..` taken
 * both ways a program may take it, the case and Unicode form the file system keeps.
 */
import { type Dirent, lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { braces, fold, simplePattern } from './glob';

/**
 * A read that is a search of everything under `path`, as the Grep tool makes it, carries one or more
 * of: `search`, a glob of drover's own (`**` is all) where files git ignores are skipped; `names`, patterns of the simple grammar (see `simplePattern`) that let a
 * file in whether git ignores it or not; `wide`, a pattern drover does not read, so any file may
 * be let in; `spaced`, a reading too long to write out in which a space or comma is part of a
 * name, so a file with one in its path may be let in. `list` on a read: names are listed, no content is read.
 */
export type Action =
  | { kind: 'read'; path: string; search?: string; names?: string[]; wide?: true; spaced?: true; list?: true }
  | { kind: 'write'; path: string; remove?: boolean }
  | { kind: 'shell'; command: string; cwd?: string }   // `cwd`: the folder the call itself names (Codex `workdir`), in place of the policy's
  | { kind: 'tool'; name: string; why?: string };      // `why`: what to tell the agent, when the tool is known and its input is refused

/** A shell command longer than this is not judged: it is denied. */
export const MAX_COMMAND = 65536;
/** Twice what any kernel takes as one path: a relative path of the full length, from a deep folder, still fits. */
const MAX_PATH = 8192;
const MAX_LINKS = 40;
/** A path with more parts than this is not looked up: it is denied. */
const MAX_PARTS = 64;
/** One call of the policy asks the file system at most this many times, all told. */
export const MAX_LOOKUPS = 2000;

/** The call has used up its lookups, or a path has too many parts: it is not judged. */
export class Over extends Error {}

type Kind = 'link' | 'dir' | 'file' | null;
interface Session { used: number; visits: number; kinds: Map<string, Kind>; reals: Map<string, string>; lists: Map<string, Dirent[]>; tops: Set<string> }
let session: Session | null = null;

const spend = (): void => {
  if (++session!.used > MAX_LOOKUPS) throw new Over('too many lookups');
};
// compared with case ignored: on macOS `/USERS` is `/Users`
const top = (path: string): string => fold(path.split('/').find(part => part !== '' && part !== '.') ?? '');

/**
 * Runs `fn` as one call of the policy: every question to the file system inside it goes through
 * the one counter, and an answer is asked for once. `roots` are the folders the caller vouches for
 * (the worktrees, drover's folders, the working directory); with the home folder, the temp
 * folders and the system's own folders (`/usr`, `/etc`, `/opt`, ...) they decide where paths are
 * looked up at all. Anywhere else (another volume, `/home` on
 * macOS, `/net`, `/proc`, `/dev`) a path is what it is spelled, and the file system is not asked: an
 * automounter there can take minutes to answer. A call inside a call shares its counter.
 */
export function lookups<T>(roots: string[], fn: () => T): T {
  const outer = session;
  session ??= { used: 0, visits: 0, kinds: new Map(), reals: new Map(), lists: new Map(), tops: new Set() };
  try {
    // where the system and its tools live: local, read-only to an agent, and what an agent may fairly read
    for (const name of SYSTEM) session.tops.add(name);
    for (const root of [...roots, homedir(), tmpdir(), '/tmp']) {
      if (typeof root !== 'string' || !isAbsolute(root) || session.reals.has(`!${root}`)) continue;
      session.tops.add(top(root));
      try {
        session.reals.set(`!${root}`, walk(root, true));
      } catch (e) {
        if (e instanceof Over) throw e;
      }
    }
    return fn();
  } finally {
    session = outer;
  }
}

/** Whether drover looks into the place `path` starts in: its first part is that of a folder the caller vouched for, the home folder or a temp folder. */
export const looksInto = (path: string): boolean => path === '/' || (session?.tops.has(top(path)) ?? false);
// Second names for the disk, for other disks and for other processes' files: `/Volumes/<boot volume>` is `/`, `/System/Volumes/Data/x` is `/x`,
// `/proc/<pid>/root` is `/`. Compared with case ignored, as the volume does.
const ALIASES = ['volumes', 'system', 'proc', 'dev', '.vol', 'net', 'home', 'mnt', 'media', 'cores'];
/** Whether `path` starts in such a place, and drover does not look into it. */
export const elsewhere = (path: string): boolean => ALIASES.includes(top(path)) && !looksInto(path);

const SYSTEM = ['usr', 'opt', 'bin', 'sbin', 'lib', 'lib64', 'etc', 'nix', 'library', 'applications', 'snap'];

/** How many times the running call has asked the file system. For tests. */
export const lookupsUsed = (): number => session?.used ?? 0;

// A name too long to exist does not exist: the walk goes on, so `./././...(2000 times)/../x` is still judged as `../x`.
const gone = (e: unknown): boolean => ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes((e as NodeJS.ErrnoException).code ?? '');

/** What lies at `path`, itself and not what a link there leads to; null when nothing does. Throws when it cannot be told. */
export function kindOf(path: string): Kind {
  if (!session) return lookups([path], () => kindOf(path));
  if (path === '/') return 'dir';
  let kind = session.kinds.get(path);
  if (kind !== undefined) return kind;
  if (!session.tops.has(top(path))) return null; // not a place drover looks into
  if (session.kinds.get(dirname(path)) === null) return null; // nothing lies in a folder that is not there
  spend();
  try {
    const stat = lstatSync(path);
    kind = stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : 'file';
  } catch (e) {
    if (!gone(e)) throw e;
    kind = null;
  }
  session.kinds.set(path, kind);
  return kind;
}

/** The entries of a folder; none when it cannot be listed. */
function entries(dir: string): Dirent[] {
  let list = session!.lists.get(dir);
  if (list) return list;
  if (!session!.tops.has(top(dir))) return [];
  spend();
  try {
    list = readdirSync(dir, { withFileTypes: true });
  } catch {
    list = [];
  }
  session!.lists.set(dir, list);
  return list;
}

const MAX_FOLDERS = 300;
const MAX_ENTRIES = 2000;
/** Entries looked at in one call, all walks together. */
const MAX_VISITS = 20000;

/**
 * The first file under `dir` that `hit` accepts, `node_modules` and `.git` aside; null when there is
 * none. A folder too large to look through (300 folders, 2000 entries, or 20000 entries over all the walks of one call) is taken to hold one: `dir` itself.
 * A folder is listed once per call however many times it is walked.
 */
export function findUnder(dir: string, hit: (path: string) => boolean): string | null {
  if (!session) return lookups([dir], () => findUnder(dir, hit));
  const todo = [dir];
  for (let folders = 0, seen = 0; todo.length;) {
    const at = todo.pop()!;
    if (++folders > MAX_FOLDERS) return dir;
    for (const e of entries(at)) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      if (++seen > MAX_ENTRIES || ++session!.visits > MAX_VISITS) return dir;
      const path = join(at, e.name);
      if (hit(path)) return path;
      if (e.isDirectory()) todo.push(path);
    }
  }
  return null;
}

/** The walk of `realNearest`. `trusted`: a folder the caller vouches for, looked up wherever it lies. */
function walk(p: string, trusted: boolean): string {
  const s = session!;
  const todo = p.split('/');
  if (todo.filter(part => part !== '' && part !== '.').length > MAX_PARTS) throw new Over('too many parts');
  let cur = '/';
  let links = 0;
  let missing = 0; // how many parts below the deepest folder that exists `cur` is
  while (todo.length) {
    const part = todo.shift()!;
    if (part === '' || part === '.') continue;
    if (part === '..') {
      cur = dirname(cur);
      missing = Math.max(0, missing - 1);
      continue;
    }
    if (cur === '/') {
      if (trusted) s.tops.add(fold(part));
      else if (!s.tops.has(fold(part))) {
        // Not a place drover looks into: the path is what it is spelled (the policy refuses it for a file tool, see `looksInto`), unless
        // the spelling itself hides where it leads.
        const rest = [part, ...todo].filter(x => x !== '' && x !== '.');
        if (rest.includes('..')) throw new Error(`cannot resolve ${p.slice(0, 80)}`);
        return `/${rest.join('/')}`;
      }
    }
    const next = join(cur, part);
    const kind = missing ? null : kindOf(next);
    if (kind !== 'link') {
      if (kind === null) missing++;
      cur = next;
      continue;
    }
    if (++links > MAX_LINKS) throw new Error(`too many symbolic links in ${p.slice(0, 80)}`);
    spend();
    const to = readlinkSync(next);
    if (isAbsolute(to)) cur = '/';
    todo.unshift(...to.split('/'));
  }
  // No link is left in `cur`; this gives the part that exists the spelling the file system keeps (case, Unicode form).
  const rest: string[] = [];
  let there = cur;
  for (; missing > 0; missing--, there = dirname(there)) rest.unshift(basename(there));
  let kept = s.reals.get(there);
  if (kept === undefined) {
    spend();
    s.reals.set(there, kept = realpathSync(there));
  }
  return join(kept, ...rest);
}

/**
 * The real path of the absolute path `p`, as the kernel would resolve it: each symlink on the way is
 * followed (`..` after a link leaves the link's target, not the folder the link is in), also a
 * dangling one, whose target a write would create. Parts that do not exist are kept as written.
 * Throws when it cannot be resolved (a loop of links, a null byte, no permission, too many parts).
 * Called on its own, the path is taken as vouched for; inside a call of the policy see `lookups`.
 */
export function realNearest(p: string): string {
  if (typeof p !== 'string' || !isAbsolute(p) || p.length > MAX_PATH || p.includes('\0')) throw new Error(`cannot resolve ${String(p).slice(0, 80)}`);
  if (!session) return lookups([p], () => realNearest(p));
  let found = session.reals.get(p);
  if (found === undefined) session.reals.set(p, found = walk(p, false));
  return found;
}

/** `realNearest`, or the path as given when it cannot be resolved. */
export function real(p: string): string {
  try {
    return realNearest(p);
  } catch (e) {
    if (e instanceof Over) throw e;
    return p;
  }
}

/** Whether `path` is `dir` or lies in it. Both real paths. */
export const inside = (dir: string, path: string): boolean => path === dir || path.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

/**
 * Where a shell command runs, as a standing rule names it (engine/grants.ts): the repo of the deepest worktree that holds `cwd`, and the
 * folder from that worktree's top (`.` at the top); null outside every worktree. All real paths.
 */
export function ruleSpot(worktrees: { repo: string; path: string }[], cwd: string): { repo: string; dir: string } | null {
  const w = worktrees.filter(w => inside(w.path, cwd)).sort((x, y) => y.path.length - x.path.length)[0];
  return w ? { repo: w.repo, dir: cwd.slice(w.path.length + 1) || '.' } : null;
}

/**
 * Every place `p` (relative: from `cwd`) may name. Usually one. Two when `..` follows a symlink: a
 * program that tidies the path first and the kernel then disagree, and both are judged. When the
 * last part is itself a symlink, the link under its own name is added to its target, so a link
 * called `.env` is still `.env`. Throws when a path cannot be resolved.
 */
export function realPaths(cwd: string, p: string): string[] {
  if (!session) return lookups([cwd], () => realPaths(cwd, p));
  const abs = isAbsolute(p) ? p : `${cwd}/${p}`;
  const tidy = normalize(abs).replace(/(?<=.)\/+$/, '');
  const out = new Set([realNearest(abs), realNearest(tidy)]);
  const own = join(realNearest(dirname(tidy)), basename(tidy));
  if (kindOf(own) === 'link') out.add(own);
  return [...out];
}

const text = (v: unknown): v is string => typeof v === 'string' && v !== '' && !v.includes('\0');

/** The tool call is refused, and this is what its caller is told. */
class Refused extends Error {}
const HOW = 'Give the path as an absolute path without `~`, quotes or surrounding spaces.';
const WHERE = 'Give the folder as a path without `~`, quotes or surrounding spaces.';
const ONE = 'Give name patterns that do not start with `/` or `~` and have no `..`: `path` names the folder.';
/**
 * A path argument of a file tool as the tool will use it. The agent's program may trim it, expand
 * `~`, or drop a control character before it opens the file; drover imitates none of that, it
 * refuses the spellings that need it.
 */
function plainPath(v: unknown, absolute: boolean, how = absolute ? HOW : WHERE): string {
  if (typeof v !== 'string' || v === '' || v !== v.trim() || v.startsWith('~') || /^['"]|['"]$/.test(v) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v) || (absolute && !isAbsolute(v))) throw new Refused(how);
  return v;
}

/** What the name filters of a call come to. */
interface Filters {
  /** Patterns from the small grammar that let names in, brace lists written out, in lower case. */
  names: string[];
  /** Every pattern that lets names in, as written, brace lists written out: each is also a path under the folder, judged as one. */
  paths: string[];
  /** Some pattern is outside the grammar: the search is taken as the widest it could be. */
  wide: boolean;
  /** Some reading of the value lets every name in: no pattern but negations, or the whole of it one negation. */
  open: boolean;
  /** A reading in which a space or a comma is part of a name was too long to write out: a file with one in its path may be let in. */
  spaced: boolean;
}
const balanced = (text: string): boolean => {
  let depth = 0;
  for (const c of text) if ((c === '{' && ++depth > 1) || (c === '}' && --depth < 0)) return false;
  return depth === 0;
};
/**
 * The name filters in `glob` of Grep or `pattern` of Glob. The tool may take the value as one
 * pattern, cut it at white space, or cut those pieces at commas outside braces, a filter each:
 * drover does not guess which, it judges every reading. It does not guess what a matcher makes of
 * a clever pattern either: only `simplePattern` text is matched; anything else (a `#`, a space
 * inside a brace list) makes the search the widest it could be. A negation (`!*.md`) narrows
 * nothing, and a reading that starts with `#` is no filter at all. Refused, each with its own
 * sentence: no pattern at all, a format character, an open brace, a piece that is a path of its
 * own (`/x`, `~/x`, `..`), more than 64 patterns once the brace lists of the pieces are written out.
 */
function filters(v: unknown): Filters {
  const EMPTY = 'Give a name pattern such as `*.ts`, or leave the filter out to search every file.';
  if (typeof v !== 'string' || v.trim() === '') throw new Refused(EMPTY);
  if (v.length > 4096) throw new Refused('Give a shorter name pattern: at most 4096 characters.');
  if (/[\p{Cf}\p{Zl}\p{Zp}]/u.test(v)) throw new Refused('Take the invisible characters out of the name pattern.');
  // The pieces: cut at white space anywhere, and at commas outside a brace list.
  const pieces: string[] = [];
  let depth = 0;
  let piece = '';
  for (const c of `${v},`) {
    if (c === '{') depth++;
    if (c === '}') depth--;
    if (depth < 0) break;
    if (/\s/u.test(c) || (c === ',' && depth === 0)) {
      if (piece !== '') pieces.push(piece);
      piece = '';
    } else {
      piece += c;
    }
  }
  if (depth !== 0) throw new Refused('Close every `{` in the name pattern, and open none that is not closed.');
  if (pieces.some(f => /^!*$/.test(f))) throw new Refused(EMPTY);
  if (pieces.some(f => /\p{Cc}/u.test(f))) throw new Refused('Take the invisible characters out of the name pattern.');
  if ([v, ...pieces].some(f => /^!*[~/]/.test(f) || f.replace(/^!+/, '').split(/[/{},]/).includes('..'))) throw new Refused(ONE);
  const positive = pieces.filter(f => !f.startsWith('!'));
  // ripgrep reads a filter that starts with `#` as a comment: no filter at all, whichever reading has it there
  const comment = [v.trimStart(), ...pieces, ...v.split(/\s+/u)].some(f => f.startsWith('#'));
  const out: Filters = { names: [], paths: [], wide: false, open: positive.length === 0 || v.trimStart().startsWith('!') || comment, spaced: false };
  for (const f of positive) {
    const simple = simplePattern(f);
    if (!simple) out.wide = true;
    else out.names.push(...simple);
    out.paths.push(...((balanced(f) ? braces(f) : null) ?? [f]));
  }
  if (positive.some(f => balanced(f) && !braces(f)) || out.names.length > 64 || out.paths.length > 64) throw new Refused('Give fewer name patterns: at most 64, counting each alternative of a brace list.');
  // The other readings: the whole value as one pattern, and each piece between white space as one (the tool keeps such a piece whole when
  // it has both braces). A space or a comma is then part of a name; written out when that is short, else kept as a fact about the search.
  if (!out.wide) {
    for (const joined of new Set([v, ...v.split(/\s+/u)])) {
      if (joined === '' || joined.startsWith('!') || pieces.includes(joined) || !balanced(joined)) continue;
      const each = braces(joined);
      if (each && out.names.length + each.length <= 128) out.names.push(...each.map(p => p.toLowerCase()));
      else out.spaced = true;
    }
  }
  return out;
}

// They act on the agent's own session only: its lists, its background commands, its plan.
const CLAUDE_NONE = ['TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskStop', 'ToolSearch', 'TaskOutput', 'BashOutput', 'KillShell', 'ExitPlanMode'];
const PATCH_FILE = /^\*\*\* (Add File|Update File|Move to|Delete File): (.+)$/;
/** The argument names that say where: on a tool that does not define one, drover does not guess what the tool makes of it. */
const PLACES = ['file_path', 'notebook_path', 'path', 'filePath', 'file', 'dir', 'directory', 'cwd', 'workdir', 'root', 'target'];
const OWN_PLACES: Record<string, string[]> = { Read: ['file_path'], Write: ['file_path'], Edit: ['file_path'], NotebookEdit: ['notebook_path'], Grep: ['path'], Glob: ['path'], LSP: ['path', 'filePath'] };
const PATCH_FRAME = /^\*\*\* (Begin Patch|End Patch|End of File)$/;
const PATCH_MARKERS = ['*** Begin Patch', '*** End Patch', '*** Add File: ', '*** Update File: ', '*** Delete File: ', '*** Move to: ', '*** End of File'];
const NO_PATCH = 'drover could not read that as a patch: a file line reads `*** Add File: <path>`, `*** Update File: <path>`, `*** Delete File: <path>` or `*** Move to: <path>`, from the first column.';
const MAX_PATCH = 1024 * 1024;
const MAX_PATCH_FILES = 2000;

/** The writes of a patch in Codex's format, paths taken from `cwd`. Refused when it is not one this reader knows. */
function patchWrites(patch: string, cwd: string): Action[] {
  const lines = patch.split('\n').map(raw => (raw.endsWith('\r') ? raw.slice(0, -1) : raw));
  if (patch.length > MAX_PATCH || lines.filter(line => line.startsWith('*** ') && PATCH_FILE.test(line)).length > MAX_PATCH_FILES) {
    throw new Refused('drover does not judge a patch of more than 1 MiB or 2000 files. Send it in parts.');
  }
  // Whether the patch program takes padding off a line before it reads it is not drover's to guess: a line that would then be one of the
  // patch's own lines is refused. Padding is anything Unicode calls white space (U+0085 too, which `trimStart` leaves).
  if (lines.some(line => !line.startsWith('***') && /^[\s\u0085]/.test(line) && PATCH_MARKERS.some(m => line.replace(/^[\s\u0085]+/, '').startsWith(m)))) {
    throw new Refused('Patch lines must start at the first column: `*** Add File: <path>` with nothing before the stars.');
  }
  const out: Action[] = [];
  let moved: Action[] = [];
  for (const raw of lines) {
    const file = raw.startsWith('*** ') ? PATCH_FILE.exec(raw) : null;
    if (file) {
      const remove = file[1] === 'Delete File';
      const made: Action[] = realPaths(cwd, plainPath(file[2]!, false, 'Give each path of the patch without `~`, quotes or spaces around it.')).map(path => (remove ? { kind: 'write', path, remove } : { kind: 'write', path }));
      // A move takes the file away from where the `Update File` line before it named it.
      if (file[1] === 'Move to') for (const a of moved) if (a.kind === 'write') a.remove = true;
      moved = file[1] === 'Update File' ? made : [];
      out.push(...made);
    } else if (raw.startsWith('***') && !PATCH_FRAME.test(raw)) {
      throw new Refused(NO_PATCH); // a kind of line this reader does not know: not judged, so denied
    }
  }
  if (!out.length) throw new Refused(NO_PATCH);
  return out;
}

/** The actions of one tool call, or null when the tool or the shape of its input is not known. */
function known(agent: string, tool: string, toolInput: unknown, hookCwd: string): Action[] | null {
  if (typeof toolInput !== 'object' || toolInput === null || Array.isArray(toolInput) || !text(hookCwd) || !isAbsolute(hookCwd)) return null;
  const input = toolInput as Record<string, unknown>;
  const field = (name: string): unknown => (Object.hasOwn(input, name) ? input[name] : undefined);
  // an argument that says where, on a tool that has no such argument: refused, whatever the tool would make of it
  const own = agent === 'codex' ? ['workdir'] : Object.hasOwn(OWN_PLACES, tool) ? OWN_PLACES[tool]! : [];
  const stray = Object.keys(input).find(key => PLACES.includes(key) && !own.includes(key));
  if (stray !== undefined && (agent === 'codex' ? ['Bash', 'apply_patch'] : [...Object.keys(OWN_PLACES), 'Bash', 'Monitor']).includes(tool)) {
    throw new Refused(`drover does not know the argument \`${stray}\` of ${tool}. Leave it out.`);
  }
  // A command asking to run outside the agent's sandbox: drover's settings forbid it, but settings managed above drover's may not.
  const other = (name: string, ...plain: unknown[]): boolean => ![undefined, ...plain].includes(field(name));
  const escapes = agent === 'claude' ? (tool === 'Bash' || tool === 'Monitor') && other('dangerouslyDisableSandbox', false)
    : tool === 'Bash' && (other('sandbox_permissions', null, 'use_default') || other('with_escalated_permissions', null, false));
  if (escapes) throw new Refused(`drover runs every command inside the sandbox: leave out ${agent === 'claude' ? '`dangerouslyDisableSandbox`' : '`sandbox_permissions` and `with_escalated_permissions`'}.`);
  // Codex may name the folder a call runs in: that, then, is where its relative paths start. `null` is no folder named.
  const named = agent === 'codex' ? field('workdir') ?? undefined : undefined;
  const workdir = named === undefined ? undefined : plainPath(named, true, 'Give `workdir` as an absolute path without `~`, quotes or surrounding spaces.');
  const cwd = workdir ?? hookCwd;
  const reads = (p: string, from = cwd): Action[] => realPaths(from, p).map(path => ({ kind: 'read', path }));
  const writes = (p: unknown): Action[] => realPaths(cwd, plainPath(p, true)).map(path => ({ kind: 'write', path }));
  const shell = (): Action[] | null => {
    const command = field('command');
    return text(command) && command.length <= MAX_COMMAND ? [workdir === undefined ? { kind: 'shell', command } : { kind: 'shell', command, cwd: workdir }] : null;
  };

  if (agent === 'claude') {
    if (CLAUDE_NONE.includes(tool)) return [];
    if (tool === 'Bash' || tool === 'Monitor') return shell();
    if (tool === 'Edit' || tool === 'Write') return writes(field('file_path'));
    if (tool === 'NotebookEdit') return writes(field('notebook_path'));
    if (tool === 'Read') return reads(plainPath(field('file_path'), true));
    if (tool === 'Glob' || tool === 'Grep' || tool === 'LSP') {
      // `pattern` is the glob of Glob and the search text of Grep, whose file filter is `glob`; LSP names its file `filePath`.
      const pattern = field('pattern');
      const type = tool === 'Grep' ? field('type') : undefined;
      if (tool !== 'LSP' && !text(pattern)) throw new Refused(tool === 'Grep' ? 'Give `pattern` the text to search for.' : 'Give `pattern` the names to list, such as `**/*.ts`.');
      if (type !== undefined && !text(type)) throw new Refused('Give `type` a file type such as `ts`, or leave it out.');
      // a relative folder starts at the hook's folder, as the tool takes it
      const given = field('path') === undefined ? cwd : plainPath(field('path'), false);
      const dir = isAbsolute(given) ? given : `${cwd}/${given}`;
      const within = field(tool === 'Glob' ? 'pattern' : tool === 'Grep' ? 'glob' : 'filePath');
      if (tool === 'LSP') return [...reads(dir), ...(within === undefined ? [] : reads(plainPath(within, false), dir))];
      const f = within === undefined ? null : filters(within);
      // each pattern is also a path under the folder: where it leads is judged (a link out of the worktree), and a plain name is that file
      const inner = (f?.paths ?? []).flatMap(w => reads(w, dir));
      if (tool === 'Glob') return [...reads(dir), ...inner].map(a => ({ ...a, list: true as const }));
      // (a pattern with a wildcard is judged for where it leads only: what it lets in is the search's to say, in one pass)
      const led = inner.map(a => (a.kind === 'read' && /[*?[{]/.test(a.path) ? { ...a, list: true as const } : a));
      // One search of the folder: unfiltered where some reading of the filter lets every name in, by the simple patterns that let names
      // in, and as the widest search where a pattern is one drover does not read. `type` never narrows it: which names a type takes in
      // is ripgrep's own table, and no type is safe by its name (`.env.ts` is a `ts` file).
      const search = { ...(!f || f.open ? { search: '**' } : {}), ...(f?.names.length ? { names: f.names } : {}), ...(f?.wide ? { wide: true as const } : {}), ...(f?.spaced ? { spaced: true as const } : {}) };
      return [...reads(dir).map(a => ({ ...a, ...search })), ...led];
    }
    return null;
  }
  if (agent === 'codex') {
    if (tool === 'update_plan') return [];
    if (tool === 'Bash') return shell();
    if (tool === 'apply_patch') return text(field('command')) ? patchWrites(field('command') as string, cwd) : null;
  }
  return null;
}

/** What a tool call would do. Anything not understood is one `tool` action, which the policy denies; `why` says so in words when there is more to say than "not this tool". */
export function actionsOf(agent: 'claude' | 'codex', toolName: string, toolInput: unknown, cwd: string): Action[] {
  const name = typeof toolName === 'string' ? toolName : '';
  try {
    return lookups([cwd], () => known(agent, name, toolInput, cwd)) ?? [{ kind: 'tool', name }];
  } catch (e) {
    return [{ kind: 'tool', name, why: e instanceof Refused ? e.message : 'drover could not judge this call: a path in it cannot be opened or followed.' }];
  }
}

/** The writes a patch typed as a shell command (`apply_patch <<'EOF'`) would make; a `tool` action when it cannot be read as one. */
export function patchActions(patch: string, cwd: string): Action[] {
  try {
    return lookups([cwd], () => patchWrites(patch, cwd));
  } catch (e) {
    return [{ kind: 'tool', name: 'apply_patch', why: e instanceof Refused ? e.message : NO_PATCH }];
  }
}

/**
 * The name a grant is stored under. For a shell command it is the exact text, white space and
 * all, less one new line at its end: a tab against a space can change what a command does (with
 * `<<-` a tab-indented delimiter ends a here-document, a space-indented one does not), so what a
 * human approved serves that text only. Deleting a file has its own name: leave to write is not
 * leave to delete. A command run in a folder (the policy gives the one it was judged in) names it, as a last line no command text can
 * end in: the same text elsewhere is another action. A read names its shape too (a search, its name filters, a listing): leave to
 * search a folder is not leave to search it with another filter, which may let in what git ignores.
 */
export function actionKey(a: Action): string {
  if (a.kind === 'shell') return `shell:${a.command.replace(/\n$/, '')}${a.cwd === undefined ? '' : `\nin ${JSON.stringify(a.cwd)}`}`;
  if (a.kind === 'tool') return `tool:${a.name}`;
  if (a.kind === 'write') return `${a.remove ? 'delete' : 'write'}:${a.path}`;
  return [`read:${a.path}`, ...(a.search === undefined ? [] : [`search=${a.search}`]), ...(a.names ? [`names=${[...new Set(a.names)].sort().join(',')}`] : []),
    ...(a.wide ? ['wide'] : []), ...(a.spaced ? ['spaced'] : []), ...(a.list ? ['list'] : [])].join('\n');
}
