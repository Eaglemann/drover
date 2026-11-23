import { userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { inside as within, realNearest } from '../policy/actions';
import { fold } from '../policy/glob';

/**
 * The owner's own vault: the one place its path is spelled, from parts, and from the account's home, never from `$HOME`. A string:
 * nothing calls `lstat`, `stat`, `realpath`, `readdir` or `open` on it or on anything in it.
 */
export const realVault = (): string => join(userInfo().homedir, 'Documents', 'vault');

/** Whether this process is a test's: `DROVER_TEST=1`, or `bun test` (which sets `NODE_ENV`). */
export const underTest = (): boolean => process.env.DROVER_TEST === '1' || process.env.NODE_ENV === 'test';

export const TEST_VAULT = 'vault.path is the real vault: a test gives its project a temp vault';

const PLAIN = /^[\p{L}\p{N} ._+@,=:~/-]+$/u;
/** Where a path leads, folded: a link, `..`, `//` and another case all lead where they lead, also for a path that does not exist. */
function where(path: string): string {
  try { return fold(realNearest(path)); } catch { return fold(path); }
}

/**
 * What is wrong with the absolute `path` as a project's `vault.path`, or null. `c`: the project folder, its repos and drover's state
 * folder. `guarded`: the folder tests must stay out of; a test passes a temp folder standing in for it, and only the default is the
 * real one. Under test the path is first compared with `guarded` as a string, tidied and folded, and that alone refuses, before any
 * file call. A path the strings did not catch is then compared by where it really leads; `guarded` itself is never looked at for
 * that, only its parent folder, so no file call is ever made on the real vault.
 */
export function vaultPathProblem(path: string, c: { root: string; repos: string[]; state: string }, guarded: string = realVault()): string | null {
  if (!PLAIN.test(path)) return 'vault.path holds a character other than letters, digits, space and ._+@,=:~/-';
  if (underTest()) {
    const guard = resolve(guarded);
    if (within(fold(guard), fold(resolve(path)))) return TEST_VAULT;
    if (within(fold(join(realNearest(dirname(guard)), basename(guard))), where(path))) return TEST_VAULT;
  }
  const at = where(path);
  if ([c.root, ...c.repos, c.state].map(where).some(dir => within(dir, at) || within(at, dir))) {
    return 'vault.path must lie outside the project folder, its repos and drover\'s state folder, and hold none of them';
  }
  return null;
}
