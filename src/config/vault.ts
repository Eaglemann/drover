import { statSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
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

/** Under test: a vault that does not lie under the OS temp directory. `vaultTempProblem`. */
export const TEST_TEMP = 'under test a vault is used only under the OS temp directory';

/** In every mode: a vault at, in or over a folder agents work in. `vaultTreesProblem`. */
export const IN_TREES = 'vault.path must lie outside every ticket\'s worktree and drover\'s worktree folder, and hold none of them';

const PLAIN = /^[\p{L}\p{M}\p{N} ._+@,=:~/-]+$/u;
/** Where a path leads: a link, `..` and `//` all lead where they lead, also for a path that does not exist. */
function lead(path: string): string {
  try { return realNearest(path); } catch { return path; }
}
const touch = (a: string, b: string): boolean => within(a, b) || within(b, a);

const probed = new Map<number, boolean>(); // per volume (device): whether another case of a name is the same file there
const seen = (path: string) => { try { return statSync(path); } catch { return undefined; } };
/**
 * Whether the volume the real path `path` lies on takes another case of a name for the same file: asked of the nearest part of the
 * path that exists and has a letter in its name, by looking for it under the other case, once per volume. A path with no such part
 * (`/`) cannot be asked: taken as folding, which refuses more.
 */
export function foldsCase(path: string): boolean {
  for (let at = path; at !== '/'; at = dirname(at)) {
    const here = seen(at);
    const other = join(dirname(at), basename(at) === basename(at).toLowerCase() ? basename(at).toUpperCase() : basename(at).toLowerCase());
    if (!here || other === at || seen(dirname(at))?.dev !== here.dev) continue; // not there, no letter, or a mount point (its name is the volume above's)
    if (!probed.has(here.dev)) probed.set(here.dev, seen(other)?.ino === here.ino);
    return probed.get(here.dev)!;
  }
  return true;
}

/**
 * `IN_TREES` when the absolute `path` is one of `trees`, lies in one or holds one, by where each really leads, or null. `trees`: the
 * worktrees of the tickets the store knows and the folder drover makes its own in (`knownTrees`).
 */
export function vaultTreesProblem(path: string, trees: string[], folds: (path: string) => boolean = foldsCase): string | null {
  const at = lead(path);
  const same = folds(at) ? fold : (text: string) => text;
  return trees.some(tree => touch(same(lead(tree)), same(at))) ? IN_TREES : null;
}

/**
 * What is wrong with the absolute `path` as a project's `vault.path`, or null. `c`: the project folder, its repos and drover's state
 * folder. `guarded`: the folder tests must stay out of; a test passes a temp folder standing in for it, and only the default is the
 * real one. Under test a path that is `guarded`, lies in it or holds it is refused: compared first as strings, tidied and folded, and
 * that alone refuses, before any file call; a path the strings did not catch is then compared by where it really leads. `guarded`
 * itself is never looked at for that, only its parent folder, so no file call is ever made on the real vault.
 * In every mode: not `/` and not the home folder itself; outside the project, its repos, the state folder and drover's worktree
 * folder, holding none of them. Those compare real paths, folded only where the path's own volume folds case (`folds`).
 */
export function vaultPathProblem(
  path: string, c: { root: string; repos: string[]; state: string }, guarded: string = realVault(), folds: (path: string) => boolean = foldsCase,
): string | null {
  if (!PLAIN.test(path)) return 'vault.path holds a character other than letters, digits, space and ._+@,=:~/-';
  if (underTest()) {
    const guard = resolve(guarded);
    if (touch(fold(guard), fold(resolve(path)))) return TEST_VAULT;
    let above: string;
    try { above = realNearest(dirname(guard)); } catch { return 'vault.path cannot be checked: the folder above the one tests stay out of cannot be resolved'; }
    if (touch(fold(join(above, basename(guard))), fold(lead(path)))) return TEST_VAULT;
  }
  const at = lead(path);
  const same = folds(at) ? fold : (text: string) => text;
  const homes = [process.env.HOME, userInfo().homedir].filter((home): home is string => !!home);
  if (at === '/' || homes.some(home => same(lead(home)) === same(at))) return 'vault.path is / or your home folder: give the vault a folder of its own';
  if ([c.root, ...c.repos, c.state].some(dir => touch(same(lead(dir)), same(at)))) {
    return 'vault.path must lie outside the project folder, its repos and drover\'s state folder, and hold none of them';
  }
  return vaultTreesProblem(path, [`${c.state}-worktrees`], folds);
}

/** Where a test's vault may lie: the temp roots of macOS and of Linux, a fixed list. What `TMPDIR` says is no part of it. */
const TEMP_ROOTS = process.platform === 'darwin' ? ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders'] : ['/tmp', '/var/tmp'];

/**
 * Under test (`underTest`), why the absolute `path` may not be used as a vault, or null: a test's vault lies under one of the fixed
 * temp roots (`TEMP_ROOTS`), or under `os.tmpdir()` when that itself lies under one, by its spelling and by where it really leads. This
 * holds whatever home folder and whatever temp directory the process believes it has (under Bun both follow the environment). A path
 * spelled outside is refused on its spelling alone, with no file call on it: `TEST_VAULT` when it is the real vault as far as this
 * process can tell, else `TEST_TEMP`. Outside a test: null, always.
 */
export function vaultTempProblem(path: string): string | null {
  if (!underTest()) return null;
  const fixed = TEMP_ROOTS.map(root => resolve(root));
  const inFixed = (at: string): boolean => fixed.some(root => within(root, at) && root !== at);
  const own = resolve(tmpdir());
  const roots = [...new Set([...fixed, ...fixed.map(lead), ...(inFixed(own) ? [own, lead(own)] : [])])]; // as spelled and as they really are
  const under = (at: string): boolean => roots.some(root => within(root, at) && root !== at);
  const spelled = resolve(path);
  if (!under(spelled)) return touch(fold(resolve(realVault())), fold(spelled)) ? TEST_VAULT : TEST_TEMP;
  return under(lead(spelled)) ? null : TEST_TEMP;
}
