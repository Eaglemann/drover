/**
 * What a tool call would do, as the policy judges it: reads, writes, shell commands, or a tool the
 * policy does not know (which is denied). Every path is a real path: symlinks followed, `..` taken
 * both ways a program may take it, the case and Unicode form the file system keeps.
 */
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { braces } from './glob';

/**
 * `search` on a read: the content of every file under `path` that the filter (a glob; `**` is all)
 * lets through is read, hidden files included. `list` on a read: names are listed, no content is read.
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

// A name too long to exist does not exist: the walk goes on, so `./././...(2000 times)/../x` is still judged as `../x`.
const gone = (e: unknown): boolean => ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes((e as NodeJS.ErrnoException).code ?? '');

/**
 * The real path of the absolute path `p`, as the kernel would resolve it: each symlink on the way is
 * followed (`..` after a link leaves the link's target, not the folder the link is in), also a
 * dangling one, whose target a write would create. Parts that do not exist are kept as written.
 * Throws when it cannot be resolved (a loop of links, a null byte, no permission).
 */
export function realNearest(p: string): string {
  if (!isAbsolute(p) || p.length > MAX_PATH) throw new Error(`cannot resolve ${p.slice(0, 80)}`);
  const todo = p.split('/');
  let cur = '/';
  let links = 0;
  while (todo.length) {
    const part = todo.shift()!;
    if (part === '' || part === '.') continue;
    if (part === '..') {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, part);
    let link = false;
    try {
      link = lstatSync(next).isSymbolicLink();
    } catch (e) {
      if (!gone(e)) throw e;
    }
    if (!link) {
      cur = next;
      continue;
    }
    if (++links > MAX_LINKS) throw new Error(`too many symbolic links in ${p.slice(0, 80)}`);
    const to = readlinkSync(next);
    if (isAbsolute(to)) cur = '/';
    todo.unshift(...to.split('/'));
  }
  // No link is left in `cur`; this gives the existing part the spelling the file system keeps (case, Unicode form).
  const rest: string[] = [];
  for (let at = cur; ; at = dirname(at)) {
    try {
      return join(realpathSync(at), ...rest);
    } catch (e) {
      if (!gone(e) || at === '/') throw e;
      rest.unshift(basename(at));
    }
  }
}

/** `realNearest`, or the path as given when it cannot be resolved. */
export function real(p: string): string {
  try {
    return realNearest(p);
  } catch {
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
  const abs = isAbsolute(p) ? p : `${cwd}/${p}`;
  const tidy = normalize(abs).replace(/(?<=.)\/+$/, '');
  const out = new Set([realNearest(abs), realNearest(tidy)]);
  const own = join(realNearest(dirname(tidy)), basename(tidy));
  let link = false;
  try {
    link = lstatSync(own).isSymbolicLink();
  } catch (e) {
    if (!gone(e)) throw e;
  }
  if (link) out.add(own);
  return [...out];
}

const text = (v: unknown): v is string => typeof v === 'string' && v !== '' && !v.includes('\0');

const CLAUDE_NONE = ['TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskStop', 'ToolSearch'];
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
      if (!text(dir) || (tool !== 'LSP' && !text(pattern)) || (within !== undefined && !text(within))) return null;
      const from = isAbsolute(dir) ? dir : `${cwd}/${dir}`;
      // A brace list is several patterns, each judged: `{src,../state}/**` is not one folder named `{src,..`.
      const each = within === undefined || tool === 'LSP' ? [] : braces(within);
      if (!each) return null;
      const inner = (tool === 'LSP' && within !== undefined ? [within] : each).flatMap(w => reads(w, from));
      if (tool === 'Glob') return [...reads(dir), ...inner].map(a => ({ ...a, list: true as const }));
      return [...reads(dir).map(a => (tool === 'Grep' ? { ...a, search: within ?? '**' } : a)), ...inner];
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
    return known(agent, name, toolInput, cwd) ?? [{ kind: 'tool', name }];
  } catch {
    return [{ kind: 'tool', name }]; // a path that cannot be resolved
  }
}

/**
 * The name a grant is stored under. Runs of spaces and tabs count as one; a new line stays a new
 * line: it starts another command. Deleting a file has its own name: leave to write is not leave to delete.
 */
export function actionKey(a: Action): string {
  if (a.kind === 'shell') return `shell:${a.command.replace(/[ \t]+/g, ' ').trim()}`;
  if (a.kind === 'tool') return `tool:${a.name}`;
  return `${a.kind === 'write' && a.remove ? 'delete' : a.kind}:${a.path}`;
}
