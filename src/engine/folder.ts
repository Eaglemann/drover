import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ticketDir } from '../paths';
import { EngineError } from './errors';
import type { Ask, Proof } from '../types';

export function validKey(key: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(key) && !key.includes('..');
}

export function createTicketFolder(key: string, title: string, body: string): string {
  if (!validKey(key)) throw new Error(`invalid ticket key: ${key}`);
  const dir = ticketDir(key);
  if (existsSync(dir)) throw new Error(`ticket folder already exists: ${dir}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(ticketDir(key), 'ticket.md'), `# ${title}\n\n${body}\n`); // by its name in the ticket folder: the scan of the Edit deny list's test reads it here
  return dir;
}

/**
 * The path of run `n`'s directory, always directly inside the ticket folder. Nothing is created: once
 * its agent may exist the directory is the agent's, and the daemon only reads there.
 */
export function runPath(key: string, n: number, stageId: string): string {
  const root = resolve(ticketDir(key));
  const dir = resolve(root, `${String(n).padStart(2, '0')}-${stageId}`);
  if (!validKey(key) || dirname(dir) !== root) throw new Error(`run directory for stage ${stageId} would be outside the ticket folder of ${key}`);
  return dir;
}

/** `runPath`, created: only before the run's agent exists (`startStage`). */
export function runDir(key: string, n: number, stageId: string): string {
  const dir = runPath(key, n, stageId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/*
 * What the daemon writes about a run is kept in the ticket folder under the run directory's name,
 * never in the run directory, which its agent can change (a link put in its place, say).
 */
export const resultFile = (key: string, n: number, stageId: string): string =>
  join(ticketDir(key), 'results', `${basename(runPath(key, n, stageId))}.json`);
export const feedbackFile = (key: string, n: number, stageId: string): string =>
  join(ticketDir(key), 'feedback', `${basename(runPath(key, n, stageId))}.md`);

/** Where the daemon writes an ask for its supervisor turn to read (`writeAskFile`); nothing is written. */
export const askFile = (key: string, askId: number): string => join(ticketDir(key), 'asks', `${askId}.md`);

/** Writes the ask, as its supervisor turn reads it, to its `askFile` in the daemon's part of the ticket folder; returns the path. */
export function writeAskFile(key: string, ask: Ask): string {
  const file = askFile(key, ask.id);
  const options = ask.type === 'choice' ? ['Options:', ...ask.options] : [];
  keepFile(file, [`Ask ${ask.id} (${ask.type}, ${ask.kind})`, `Title: ${ask.title}`, ...options, 'Body:', ask.body].join('\n') + '\n');
  return file;
}

/** One of the daemon's files in the ticket folder (`keepFile`), or undefined when there is none. */
export function readKept(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/** Writes one of the daemon's files in the ticket folder (`resultFile`, `feedbackFile`), its directory created. */
export function keepFile(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeAtomic(file, text);
}

/** Whether `dir` is a directory itself, not a link to one, lying in its parent folder under its own name by real paths. */
export function ownDir(dir: string): boolean {
  try {
    return lstatSync(dir).isDirectory() && realpathSync(dir) === join(realpathSync(dirname(dir)), basename(dir));
  } catch {
    return false;
  }
}

/**
 * Writes `file` whole: into a new file under a name nobody can guess, then renamed over `file`. A
 * link at `file` is replaced, never written through, and nothing is written when the directory itself
 * is a link to another (`ownDir`). The daemon writes only in the ticket folder outside the run
 * directories (`resultFile`, `feedbackFile`, the repo and worktree lists) and in its agents' homes
 * (launch.ts). `mode`: the new file's, 0666 less the umask when not given.
 */
export function writeAtomic(file: string, text: string, mode?: number): void {
  if (!ownDir(dirname(file))) throw new Error(`${dirname(file)} is not a directory of its own`);
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * The text of `file` when it is a regular file of at most `max` bytes, else null. What an agent can
 * write is only ever read this way: a link is not followed, a FIFO is not waited for, and no more
 * than the size first seen is read.
 */
export function readRegular(file: string, max: number): string | null {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    const { size } = st;
    const buf = Buffer.alloc(size);
    let n = 0;
    for (let got = -1; n < size && got !== 0; n += got) got = readSync(fd, buf, n, size - n, n);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

export const MAX_LINED = 8 * 1024 * 1024;
export const MAX_LINED_TOTAL = 32 * 1024 * 1024;

/**
 * A line counter for one check of what an agent cited (a reviewer's findings, a judge's evidence, a self-audit's trace): the lines of
 * the regular file at `path`, a real path, read bounded (`readRegular`) and once, however often the check asks for it; 0 for what is
 * no regular file of at most `MAX_LINED` bytes. A check reads at most `MAX_LINED_TOTAL` bytes in all: a file that would take it over
 * is not read and gives null. The files are read inside the engine's queue, so what one agent's file can make the daemon read is bounded.
 */
export function lineCounter(): (path: string) => number | null {
  const seen = new Map<string, number | null>();
  let total = 0;
  const lined = (path: string): number | null => {
    let size: number;
    try {
      const st = lstatSync(path);
      if (!st.isFile() || st.size > MAX_LINED) return 0;
      size = st.size;
    } catch {
      return 0;
    }
    if (total + size > MAX_LINED_TOTAL) return null;
    const text = readRegular(path, MAX_LINED);
    if (text === null || text === '') return 0;
    total += size;
    let n = text.endsWith('\n') ? 0 : 1; // a last line without a line feed is a line
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++;
    return n;
  };
  return path => {
    if (!seen.has(path)) seen.set(path, lined(path));
    return seen.get(path)!;
  };
}

const real = (p: string): string | null => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

/** The real path of `path` (relative: from `from`) when it exists strictly inside one of `roots`, by real paths; else null. */
export function realInside(path: string, from: string, roots: string[]): string | null {
  const target = real(resolve(from, path));
  const inside = (root: string | null): boolean => {
    const rel = root === null ? '' : relative(root, target!);
    return rel !== '' && rel.split(sep)[0] !== '..' && !isAbsolute(rel);
  };
  return target !== null && roots.some(r => inside(real(r))) ? target : null;
}

/** Writes a run's result to its `resultFile`. */
export function writeResult(
  file: string, result: { status: 'pass' | 'reject'; summary: string; proof: Proof | null; rounds: number; artifact?: string },
): void {
  keepFile(file, `${JSON.stringify(result, null, 2)}\n`);
}

const REPOS_LIMIT = 64 * 1024;

/** The JSON array of strings in `text`, else null. */
function parseRepos(text: string | null): string[] | null {
  try {
    const v: unknown = text === null ? null : JSON.parse(text);
    return Array.isArray(v) && v.every(r => typeof r === 'string') ? v : null;
  } catch {
    return null;
  }
}

/**
 * The repo list intake wrote in its run directory, null when there is none. The agent wrote it, so it
 * is read only as a regular file (not through a link, never waiting on a FIFO) of at most 64 KiB, and
 * anything else is refused (`bad_repos_file`) with a fixed text: the refusal goes back to the agent,
 * and must not carry what the file holds or points at. A run directory that is not one of its own
 * any more (replaced by a file or a link, made unsearchable) holds no list: what an agent did to its
 * directory never fails a pass or a human's answer.
 */
export function readRepos(dir: string): string[] | null {
  const file = join(dir, 'repos.json');
  if (!ownDir(dir)) return null;
  let there: unknown;
  try {
    there = lstatSync(file, { throwIfNoEntry: false });
  } catch {
    return null; // the directory cannot be searched
  }
  if (!there) return null;
  const repos = parseRepos(readRegular(file, REPOS_LIMIT));
  if (!repos) throw new EngineError('bad_repos_file', `${file} must be a regular file of at most 64 KiB holding a JSON array of strings`);
  return repos;
}

/** Keeps the repos an intake pass kept in the ticket folder, where no agent can write (`readTicketRepos`). */
export function writeRepos(key: string, repos: string[]): void {
  writeAtomic(join(ticketDir(key), 'repos.json'), `${JSON.stringify(repos)}\n`);
}

/** The repos `writeRepos` kept for the ticket, or null when there are none. */
export function readTicketRepos(key: string): string[] | null {
  return parseRepos(readRegular(join(ticketDir(key), 'repos.json'), REPOS_LIMIT));
}

/**
 * Writes `text` for an agent to read, as `<ticket>/notes/<run n>-<nn>-<name>.txt` (`nn` numbers the
 * run's notes from 01: one more than the highest there), and returns its path. The ticket folder outside the run directories is the
 * daemon's to write, so no agent can redirect a note through a planted link.
 */
export function note(key: string, n: number, name: string, text: string): string {
  if (!/^[a-z-]+$/.test(name)) throw new Error(`invalid note name: ${name}`);
  const dir = join(ticketDir(key), 'notes');
  mkdirSync(dir, { recursive: true });
  const prefix = `${String(n).padStart(2, '0')}-`;
  const nn = Math.max(0, ...readdirSync(dir).filter(f => f.startsWith(prefix)).map(f => Number(f.slice(prefix.length).split('-')[0]) || 0)) + 1;
  const file = join(dir, `${prefix}${String(nn).padStart(2, '0')}-${name}.txt`);
  writeFileSync(file, text, { flag: 'wx' });
  return file;
}

export function branchName(template: string, key: string, title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  const out = template.replace('{key}', () => key).replace('{slug}', () => slug);
  return slug === '' ? out.replace(/-+$/, '') : out;
}
