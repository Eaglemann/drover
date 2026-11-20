/**
 * What a tool call would do, as the policy judges it: reads, writes, shell commands, or a tool the
 * policy does not know (which is denied). Every path is a real path: symlinks followed, `..` taken
 * both ways a program may take it, the case and Unicode form the file system keeps.
 */
import { type Dirent, lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { braces, fold } from './glob';

/**
 * `search` on a read: the content of every file under `path` that the filter (a glob; `**` is all)
 * lets through is read, as the Grep tool reads it: files git ignores are skipped unless the filter
 * names them. `list` on a read: names are listed, no content is read.
 */
export type Action =
  | { kind: 'read'; path: string; search?: string; list?: true }
  | { kind: 'write'; path: string; remove?: boolean }
  | { kind: 'shell'; command: string }
  | { kind: 'tool'; name: string };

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
interface Session { used: number; kinds: Map<string, Kind>; reals: Map<string, string>; lists: Map<string, Dirent[]>; tops: Set<string> }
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
  session ??= { used: 0, kinds: new Map(), reals: new Map(), lists: new Map(), tops: new Set() };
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
const MAX_ENTRIES = 5000;

/**
 * The first file under `dir` that `hit` accepts, `node_modules` and `.git` aside; null when there is
 * none. A folder too large to look through (300 folders, 5000 entries) is taken to hold one: `dir` itself.
 */
export function findUnder(dir: string, hit: (path: string) => boolean): string | null {
  if (!session) return lookups([dir], () => findUnder(dir, hit));
  const todo = [dir];
  for (let folders = 0, seen = 0; todo.length;) {
    const at = todo.pop()!;
    if (++folders > MAX_FOLDERS) return dir;
    for (const e of entries(at)) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      if (++seen > MAX_ENTRIES) return dir;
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

// They act on the agent's own session only: its lists, its background commands, its plan.
const CLAUDE_NONE = ['TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskStop', 'ToolSearch', 'TaskOutput', 'BashOutput', 'KillShell', 'ExitPlanMode'];
/**
 * The files a ripgrep type takes in, as a glob; `**` where the type is no narrowing drover can rely
 * on (`sh` takes in `.env`, `tf` the Terraform login file).
 */
export const typeGlob = (type: string): string => (!/^[a-z0-9]+$/.test(type) || ['all', 'sh', 'tf'].includes(type) ? '**'
  : type === 'yaml' ? '*.{yaml,yml}' : type === 'config' ? '*.{cfg,conf,config,ini}' : `*.${type}`);
const PATCH_FILE = /^\*\*\* (Add File|Update File|Move to|Delete File): (.+)$/;
const PATCH_FRAME = /^\*\*\* (Begin Patch|End Patch|End of File)$/;

/** The actions of one tool call, or null when the tool or the shape of its input is not known. */
function known(agent: string, tool: string, toolInput: unknown, cwd: string): Action[] | null {
  if (typeof toolInput !== 'object' || toolInput === null || Array.isArray(toolInput) || !text(cwd) || !isAbsolute(cwd)) return null;
  const input = toolInput as Record<string, unknown>;
  const field = (name: string): unknown => (Object.hasOwn(input, name) ? input[name] : undefined);
  const reads = (p: string, from = cwd): Action[] => realPaths(from, p).map(path => ({ kind: 'read', path }));
  const writes = (p: unknown, remove = false): Action[] | null =>
    (text(p) ? realPaths(cwd, p).map(path => (remove ? { kind: 'write', path, remove } : { kind: 'write', path })) : null);
  const shell = (): Action[] | null => {
    const command = field('command');
    return text(command) && command.length <= MAX_COMMAND ? [{ kind: 'shell', command }] : null;
  };

  if (agent === 'claude') {
    if (CLAUDE_NONE.includes(tool)) return [];
    if (tool === 'Bash' || tool === 'Monitor') return shell();
    if (tool === 'Edit' || tool === 'Write') return writes(field('file_path'));
    if (tool === 'NotebookEdit') return writes(field('notebook_path'));
    if (tool === 'Read') {
      const file = field('file_path');
      return text(file) ? reads(file) : null;
    }
    if (tool === 'Glob' || tool === 'Grep' || tool === 'LSP') {
      const dir = field('path') ?? cwd;
      // `pattern` is the glob of Glob and the search text of Grep, whose file filter is `glob`; LSP names its file `filePath`.
      const pattern = field('pattern');
      const within = field(tool === 'Glob' ? 'pattern' : tool === 'Grep' ? 'glob' : 'filePath');
      const type = tool === 'Grep' ? field('type') : undefined;
      if (!text(dir) || (tool !== 'LSP' && !text(pattern)) || (within !== undefined && !text(within)) || (type !== undefined && !text(type))) return null;
      const from = isAbsolute(dir) ? dir : `${cwd}/${dir}`;
      // A brace list is several patterns, each judged: `{src,../state}/**` is not one folder named `{src,..`.
      const each = within === undefined || tool === 'LSP' ? [] : braces(within);
      if (!each) return null;
      const inner = (tool === 'LSP' && within !== undefined ? [within] : each).flatMap(w => reads(w, from));
      if (tool === 'Glob') return [...reads(dir), ...inner].map(a => ({ ...a, list: true as const }));
      return [...reads(dir).map(a => (tool === 'Grep' ? { ...a, search: within ?? (type === undefined ? '**' : typeGlob(type)) } : a)), ...inner];
    }
    return null;
  }
  if (agent === 'codex') {
    if (tool === 'update_plan') return [];
    if (tool === 'Bash') return shell();
    if (tool === 'apply_patch') {
      const patch = field('command');
      if (!text(patch)) return null;
      const out: Action[] = [];
      let moved: Action[] = [];
      for (const raw of patch.split('\n')) {
        // Codex reads these lines with the padding around them ignored.
        const file = PATCH_FILE.exec(raw.trim());
        if (file) {
          const made = writes(file[2]!.trim(), file[1] === 'Delete File');
          if (!made) return null;
          // A move takes the file away from where the `Update File` line before it named it.
          if (file[1] === 'Move to') for (const a of moved) if (a.kind === 'write') a.remove = true;
          moved = file[1] === 'Update File' ? made : [];
          out.push(...made);
        } else if (raw.startsWith('***') && !PATCH_FRAME.test(raw.trim())) {
          return null; // a kind of line this parser does not know: not judged, so denied
        }
      }
      return out.length ? out : null;
    }
  }
  return null;
}

/** What a tool call would do. Anything not understood is one `tool` action, which the policy denies. */
export function actionsOf(agent: 'claude' | 'codex', toolName: string, toolInput: unknown, cwd: string): Action[] {
  const name = typeof toolName === 'string' ? toolName : '';
  try {
    return lookups([cwd], () => known(agent, name, toolInput, cwd)) ?? [{ kind: 'tool', name }];
  } catch {
    return [{ kind: 'tool', name }]; // a path that cannot be resolved
  }
}

/**
 * The name a grant is stored under. For a shell command it is the exact text, white space and
 * all, less one new line at its end: a tab against a space can change what a command does (with
 * `<<-` a tab-indented delimiter ends a here-document, a space-indented one does not), so what a
 * human approved serves that text only. Deleting a file has its own name: leave to write is not
 * leave to delete.
 */
export function actionKey(a: Action): string {
  if (a.kind === 'shell') return `shell:${a.command.replace(/\n$/, '')}`;
  if (a.kind === 'tool') return `tool:${a.name}`;
  return `${a.kind === 'write' && a.remove ? 'delete' : a.kind}:${a.path}`;
}
