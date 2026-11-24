/**
 * The secret files of a ticket's worktrees, for `RunPolicy.secretFiles`: found by a bounded walk and
 * kept per ticket, so a hook decision does not walk again. Which file is a secret is asked of the
 * policy itself (`neverAuto` on a read of it): the list of names lives there only.
 *
 * Kept fresh by folder change times: every call looks at each folder once (`lstat`) and reads again
 * only those whose `ctime` changed since they were read (the time of the last change to the folder,
 * which no program can set back, as it can `mtime`), so a `.env` an agent or one of its programs
 * creates mid-run is found by the next call. A tree of more than MAX_ENTRIES entries stays unknown
 * for as long as it is that large (looked at again once a minute): every recursive search in it asks.
 * A walk cut short by time keeps what it read, a folder it was in the middle of included (read on
 * from there), and the next walk waits SLOW_MS: a slow tree costs one call in a while, not every one.
 * Runs in the judge's worker thread (judge-worker.ts), never in the daemon's own: what it walks is
 * the agent's to shape.
 */
import { type Dir, lstatSync, opendirSync } from 'node:fs';
import { join } from 'node:path';
import { real } from '../policy/actions';
import { neverAuto } from '../policy/never';

/**
 * Folders not looked into: git's own, and dependency and build caches too large to walk on every
 * launch. A secret file inside one is not known to the search rules (reading it by name still asks).
 */
export const SKIPPED = ['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'target', '.next', '.turbo', '.cache', 'vendor', 'Pods', '.gradle'];
export const MAX_ENTRIES = 50_000;
const MAX_MS = 300;
/** A folder changed this recently is read again: a change in the same clock tick as the read would not show. */
const RACY_MS = 2000;
/** After a walk found more than MAX_ENTRIES, the ticket's files stay unknown this long without another walk. */
const TOO_LARGE_MS = 60_000;
/** After a walk ran out of time, the next one waits this long; meanwhile the ticket's files are not known. */
const SLOW_MS = 5000;

interface Folder { changed: number; at: number; entries: number; secrets: string[]; ignores: string[]; folders: string[]; search?: true }
/** `partial`: the folder a walk ran out of time in, as far as it was read, and its listing, still open, to read on from. */
interface Kept { folders: Map<string, Folder>; waitUntil: number; partial: { dir: string; f: Folder; open: Dir } | null }

const kept = new Map<string, Kept>();
/** Tickets remembered; the one asked about longest ago is forgotten first. */
const MAX_KEPT = 32;

/** `vault`: a keeper seat's knowledge vault (`RunPolicy.vault`), walked as one more tree: its secret-named files are not a search's to read either. */
export interface Roots { runDir: string; projectRoot: string; worktrees: { repo: string; path: string }[]; vault?: string }
/** `groups`: per worktree (its path as given, and real), the real paths of its secret files; null when not known. */
/** `searchIgnores`: a `.ignore` or `.rgignore` file lies somewhere in a worktree, so a search may read what git ignores (`RunPolicy.searchIgnores`). */
export interface Found { groups: { root: string; real: string; files: string[] }[] | null; version: string; searchIgnores?: boolean }

/**
 * The secret files in the worktrees of the ticket `owner` (any key that is the ticket's own), or
 * `groups: null` when they are not known: more than MAX_ENTRIES entries, or the walk took over
 * MAX_MS (what it read is kept, so a later call gets further). `version` changes whenever the list
 * does, or a `.gitignore` in the worktrees does: whoever keeps what git ignores asks git again then.
 */
export function secretsOf(
  owner: string, roots: Roots, now = Date.now, limits = { entries: MAX_ENTRIES, ms: MAX_MS },
): Found {
  const state: Kept = kept.get(owner) ?? { folders: new Map<string, Folder>(), waitUntil: 0, partial: null };
  kept.delete(owner);
  kept.set(owner, state); // the latest asked about is last
  if (kept.size > MAX_KEPT) {
    const first = kept.keys().next().value!;
    kept.get(first)!.partial?.open.closeSync();
    kept.delete(first);
  }
  const started = now();
  if (started < state.waitUntil) return { groups: null, version: '' };
  const worktrees = [...roots.worktrees.map(w => w.path), ...(roots.vault === undefined ? [] : [roots.vault])].map(path => ({ root: path, real: real(path) }));
  const ctx = { cwd: worktrees[0]?.real ?? '/', worktrees: worktrees.map(w => w.real), runDir: roots.runDir, projectRoot: roots.projectRoot, extra: [], secretFiles: null };
  const isSecret = (path: string): boolean => neverAuto({ kind: 'read', path }, ctx) === 'secrets';

  const next = new Map<string, Folder>();
  const groups: Found['groups'] = [];
  const stamps: string[] = [];
  let entries = 0;
  for (const w of worktrees) {
    const files: string[] = [];
    for (const todo = [w.real]; todo.length;) {
      const dir = todo.pop()!;
      let changed: number;
      try {
        const st = lstatSync(dir);
        if (!st.isDirectory()) continue;
        changed = st.ctimeMs;
      } catch {
        continue; // gone since its parent was read
      }
      let f = state.folders.get(dir);
      if (!f || f.changed !== changed || f.at - changed < RACY_MS) {
        // A folder an earlier walk ran out of time in is read on from where it stopped, unless it changed since.
        const partial = state.partial?.dir === dir ? state.partial : null;
        if (partial) state.partial = null;
        const resumed = partial?.f.changed === changed ? partial : null;
        if (partial && !resumed) partial.open.closeSync();
        f = resumed?.f ?? { changed, at: now(), entries: 0, secrets: [], ignores: [], folders: [] };
        let cut: 'entries' | 'time' | null = null;
        let open = resumed?.open;
        try {
          open ??= opendirSync(dir);
          // One flat folder may hold more than the limits allow: they are kept entry by entry.
          for (let e = open.readSync(); e; e = open.readSync()) {
            f.entries++;
            if (entries + f.entries > limits.entries) {
              cut = 'entries';
              break;
            }
            const path = join(dir, e.name);
            if (e.isDirectory()) {
              if (!SKIPPED.includes(e.name)) f.folders.push(path);
            } else {
              if (e.name === '.gitignore') f.ignores.push(path);
              if (e.name === '.ignore' || e.name === '.rgignore') f.search = true;
              if (isSecret(path)) f.secrets.push(path);
            }
            if (f.entries % 64 === 0 && now() - started > limits.ms) {
              cut = 'time';
              break;
            }
          }
        } catch { /* cannot be read: nothing in it is known, and a search cannot read it either */ }
        if (cut === 'time') {
          state.partial?.open.closeSync(); // one folder read on per ticket
          state.partial = { dir, f, open: open! };
        } else open?.closeSync();
        if (cut) {
          for (const [k, v] of next) state.folders.set(k, v); // what was read whole is kept
          state.waitUntil = now() + (cut === 'entries' ? TOO_LARGE_MS : SLOW_MS);
          return { groups: null, version: '' };
        }
      }
      next.set(dir, f);
      entries += f.entries + 1;
      files.push(...f.secrets);
      for (const file of f.ignores) {
        const st = lstatSync(file, { throwIfNoEntry: false });
        stamps.push(`${file}:${st?.ctimeMs}:${st?.size}`); // ctime: no program sets it back
      }
      todo.push(...f.folders);
      const tooLarge = entries > limits.entries;
      if (tooLarge || now() - started > limits.ms) {
        for (const [k, v] of next) state.folders.set(k, v); // what was read is kept
        state.waitUntil = now() + (tooLarge ? TOO_LARGE_MS : SLOW_MS);
        return { groups: null, version: '' };
      }
    }
    groups.push({ root: w.root, real: w.real, files: files.sort() });
  }
  state.folders = next;
  state.partial?.open.closeSync(); // a folder that is gone from the tree
  state.partial = null;
  return { groups, version: String(Bun.hash(JSON.stringify([groups, stamps.sort()]))), searchIgnores: [...next.values()].some(f => f.search) };
}
