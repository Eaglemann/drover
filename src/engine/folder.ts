import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ticketDir } from '../paths';
import type { Proof } from '../types';

export function validKey(key: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(key) && !key.includes('..');
}

export function createTicketFolder(key: string, title: string, body: string): string {
  if (!validKey(key)) throw new Error(`invalid ticket key: ${key}`);
  const dir = ticketDir(key);
  if (existsSync(dir)) throw new Error(`ticket folder already exists: ${dir}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ticket.md'), `# ${title}\n\n${body}\n`);
  return dir;
}

/** The directory of run `n`, created if needed; it is always directly inside the ticket folder. */
export function runDir(key: string, n: number, stageId: string): string {
  const root = resolve(ticketDir(key));
  const dir = resolve(root, `${String(n).padStart(2, '0')}-${stageId}`);
  if (!validKey(key) || dirname(dir) !== root) throw new Error(`run directory for stage ${stageId} would be outside the ticket folder of ${key}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Writes `file` in a run directory, which its agent can write too: into a new file under a name
 * nobody can guess, then renamed over `file`. A link planted at `file` is replaced, never written through.
 */
export function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text, { flag: 'wx' });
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

export function writeResult(
  dir: string, result: { status: 'pass' | 'reject'; summary: string; proof: Proof | null; rounds: number; artifact?: string },
): void {
  writeAtomic(join(dir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
}

export function readRepos(dir: string): string[] | null {
  const file = join(dir, 'repos.json');
  if (!existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  if (!Array.isArray(parsed) || !parsed.every(r => typeof r === 'string')) {
    throw new Error(`${file} must be a JSON array of strings`);
  }
  return parsed;
}

export function branchName(template: string, key: string, title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  const out = template.replace('{key}', () => key).replace('{slug}', () => slug);
  return slug === '' ? out.replace(/-+$/, '') : out;
}
