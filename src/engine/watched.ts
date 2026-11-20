/**
 * The watched files of a ticket's worktrees, for the diff check (stage-diff.ts): every file the
 * never-auto list keeps from being written (secrets, agent and config files, the files read at a
 * commit), every file in a folder `core.hooksPath` names, and every `.git` entry (a repository inside
 * the worktree), each with a fingerprint of what it holds. Git ignores many of them, so they are
 * found by walking the folders, not by asking git. Left out, as from every snapshot: a regular file or a
 * folder at `.claude/.cc-writes` (git.ts `CC_WRITES`), whose folder is not entered.
 *
 * The walk is the diff check's own, not the hook judge's (daemon/secrets.ts, which has 300 ms and
 * backs off): it runs to its end within its job's time, on the daemon's thread in slices of at most
 * about SLICE_MS, between which the thread is given back. It does not enter the dependency and build
 * folders of `SKIPPED`, nor any `.git`. Caps: MAX_ENTRIES files and folders walked, MAX_WATCHED
 * watched files, MAX_WATCHED_BYTES read for fingerprints; over one, the files are not known and the
 * sentence says the count and the cap.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants, type Dir, type Dirent, fstatSync, lstatSync, opendirSync, openSync, readdirSync, readlinkSync, readSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { SKIPPED } from '../daemon/secrets';
import { lookups, real } from '../policy/actions';
import { watches } from '../policy/diff';
import type { RunPolicy } from '../policy/evaluate';
import type { NeverContext } from '../policy/never';
import { CC_WRITES } from './git';

export const MAX_ENTRIES = 200_000;
export const MAX_WATCHED = 5000;
export const MAX_WATCHED_BYTES = 64 * 1024 * 1024;
const MAX_HASHED = 1024 * 1024;
const MAX_COUNTED = 2_000_000; // past the cap the walk only counts, up to here, so the sentence can say how many there are
export const SLICE_MS = 40;
const BATCH = 256; // names judged in one go, with the policy's folders resolved once for all of them

/**
 * Per worktree path, its watched files (paths from its top) with their fingerprints, and the folders
 * in it that could not be read (`blocked`, paths from its top: no permission, mostly); or why the
 * files are not known at all.
 */
export type Watched = { files: Record<string, Record<string, string>>; blocked: Record<string, string[]> } | { unseen: string };
export interface Limits { until?: number; signal?: AbortSignal; entries?: number }

export const neverCtx = (p: RunPolicy): NeverContext => ({ cwd: p.cwd, worktrees: p.worktrees.map(w => w.path), runDir: p.runDir, projectRoot: p.projectRoot, extra: [] });
export const isGitEntry = (rel: string): boolean => rel === '.git' || rel.endsWith('/.git');

/** The first `max` bytes of a regular file (a link is not followed, a FIFO not waited on); null when it is none or cannot be read. */
function bytes(file: string, max: number): Buffer | null {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return null;
      const buf = Buffer.alloc(Math.min(max, Math.max(fstatSync(fd).size, 1)));
      return buf.subarray(0, readSync(fd, buf, 0, buf.length, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

const hash = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
const said = (file: string, max: number): string | null => bytes(file, max)?.toString('utf8').trim() ?? null;

/**
 * What a repository holds that decides what git would do in it: the commit it has checked out (a
 * branch's commit is read from its own file or from `packed-refs`), its `config`, and the names and
 * contents of its `hooks` (the first 64, 256 KiB each). Read from the files alone: git is never run
 * on a repository found inside a worktree.
 */
function repository(dir: string): string {
  const shared = said(join(dir, 'commondir'), 4096);
  const common = shared === null ? dir : resolve(dir, shared);
  let head = said(join(dir, 'HEAD'), 4096) ?? 'none';
  const ref = /^ref: (refs\/[^\0\n]+)$/.exec(head);
  if (ref && !ref[1]!.split('/').includes('..')) {
    const packed = (): string | undefined => bytes(join(common, 'packed-refs'), MAX_HASHED)?.toString('utf8').split('\n').find(l => l.endsWith(` ${ref[1]}`))?.split(' ')[0];
    head += `=${said(join(common, ref[1]!), 256) ?? packed() ?? 'unborn'}`;
  }
  let hooks: string[] = [];
  try {
    hooks = readdirSync(join(common, 'hooks')).sort().slice(0, 64).map(name => `${name}:${hash(bytes(join(common, 'hooks', name), 256 * 1024) ?? '')}`);
  } catch { /* none */ }
  return hash(JSON.stringify([head, hash(bytes(join(common, 'config'), MAX_HASHED) ?? ''), hooks]));
}

/**
 * What a `.git` entry is: nothing, a link, a file (with what it says) or a folder, and, unless it is
 * the worktree's own (`own`: its head moves with every commit, and its repository is the main one's,
 * which no agent can write), what its repository holds (`repository`).
 */
export function gitEntry(path: string, own = false): string {
  try {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) return 'none';
    if (st.isSymbolicLink()) return `link:${hash(readlinkSync(path))}`;
    if (st.isDirectory()) return `dir:${repository(path)}`;
    const text = said(path, 4096) ?? '';
    const to = /^gitdir: (.+)$/m.exec(text);
    return `file:${hash(text)}:${own || !to ? '' : repository(resolve(dirname(path), to[1]!.trim()))}`;
  } catch {
    return 'unreadable';
  }
}

/** What a watched file holds, so that a change shows: its target for a link, a hash of at most 1 MiB, else its size and times. `read` is told the bytes read. */
function fingerprint(file: string, read: (bytes: number) => void): string {
  try {
    if (basename(file) === '.git') return gitEntry(file);
    const st = lstatSync(file);
    if (st.isSymbolicLink()) return `link:${hash(readlinkSync(file))}`;
    if (!st.isFile() || st.size > MAX_HASHED) return `stat:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    const data = bytes(file, MAX_HASHED);
    read(data?.length ?? 0);
    return data ? hash(data) : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

/** The work ran out of its time or was ended. */
class Stopped extends Error {}

/** See the head of this file. `hookDirs`: the folders `core.hooksPath` names, as real paths. */
export async function watchedFiles(policy: RunPolicy, hookDirs: string[], limits: Limits = {}): Promise<Watched> {
  const cap = limits.entries ?? MAX_ENTRIES;
  const ctx = neverCtx(policy);
  const vouched = [...ctx.worktrees, ctx.runDir, ctx.projectRoot];
  let since = Date.now();
  const breathe = async (): Promise<void> => {
    if (Date.now() - since < SLICE_MS) return;
    await Bun.sleep(0);
    since = Date.now();
    if (limits.signal?.aborted || (limits.until !== undefined && since > limits.until)) throw new Stopped();
  };
  let entries = 0;
  const found: { root: string; real: string; files: string[] }[] = [];
  const blocked: Record<string, string[]> = {};
  try {
    for (const w of policy.worktrees) {
      const top = real(w.path);
      const ccWrites = join(top, CC_WRITES);
      const files: string[] = [];
      let batch: string[] = [];
      // The policy's folders are resolved once for a batch of names, not once per name.
      const judge = (): void => {
        if (batch.length) files.push(...lookups(vouched, () => batch.filter(path => watches(ctx, hookDirs, path))));
        batch = [];
      };
      for (const todo = [top]; todo.length;) {
        const dir = todo.pop()!;
        // A folder that cannot be opened or read (mode 000, say) is written down and the walk goes on: what is in it is not known.
        // Only an error from the folder itself says so: one from judging a name is drover's own and is not taken for it.
        const shut = (e: unknown): void => {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') (blocked[w.path] ??= []).push(dir.slice(top.length + 1) || '.');
        };
        let open: Dir;
        try {
          open = opendirSync(dir);
        } catch (e) {
          shut(e);
          continue;
        }
        try {
          for (;;) {
            let e: Dirent | null;
            try {
              e = open.readSync();
            } catch (err) {
              shut(err);
              break;
            }
            if (!e) break;
            if (++entries > MAX_COUNTED) throw new Stopped();
            const path = join(dir, e.name);
            if (entries > cap) { /* only counted */ } else if (e.name === '.git') files.push(path); // a repository: recorded, never entered
            else if (path === ccWrites && (e.isFile() || e.isDirectory())) continue; // left out, as from every snapshot (git.ts `CC_WRITES`), and not entered
            else if (!e.isDirectory()) batch.push(path);
            if (e.isDirectory() && !SKIPPED.includes(e.name)) todo.push(path);
            if (batch.length >= BATCH) judge();
            if (entries % 64 === 0) await breathe();
          }
        } finally {
          open.closeSync();
        }
      }
      judge();
      found.push({ root: w.path, real: top, files });
    }
  } catch (e) {
    if (!(e instanceof Stopped)) throw e;
    return { unseen: entries > cap ? `more than ${entries} files and folders outside dependency and build folders, and at most ${cap} are looked through` : `the look through ${entries} files and folders did not finish in its time` };
  }
  if (entries > cap) return { unseen: `${entries} files and folders outside dependency and build folders, and at most ${cap} are looked through` };
  const count = found.reduce((n, g) => n + g.files.length, 0);
  if (count > MAX_WATCHED) return { unseen: `${count} secret, agent and hook files, and at most ${MAX_WATCHED} are compared` };
  const files: Record<string, Record<string, string>> = {};
  let total = 0;
  try {
    for (const g of found) {
      const prints: Record<string, string> = files[g.root] = {};
      for (const f of g.files) {
        prints[f.slice(g.real.length + 1)] = fingerprint(f, n => (total += n));
        if (total > MAX_WATCHED_BYTES) return { unseen: `more than ${MAX_WATCHED_BYTES / 1024 / 1024} MiB of secret, agent and hook files to compare` };
        await breathe();
      }
    }
  } catch (e) {
    if (!(e instanceof Stopped)) throw e;
    return { unseen: 'comparing the secret, agent and hook files did not finish in its time' };
  }
  return { files, blocked };
}
