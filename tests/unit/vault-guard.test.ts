import { afterEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { loadProject } from '../../src/config/project';
import { foldsCase, IN_TREES, realVault, TEST_VAULT, underTest, vaultPathProblem, vaultTreesProblem } from '../../src/config/vault';
import { removeTempProjects, writeTempProject } from './helpers-config';

/*
 * The hard rule: no test reads, lists, stats or writes the owner's real vault. The guard takes the folder it guards as a parameter;
 * every case that needs a file call is tried against a temp folder standing in for it, and the real one is only ever compared as a string.
 */

const dirs: string[] = [];
const savedHome = process.env.HOME;
const restore: (() => void)[] = [];
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  for (const undo of restore.splice(0)) undo();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  removeTempProjects();
});
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'drover-guard-'));
  dirs.push(dir);
  return dir;
};
const NOWHERE = { root: '/p', repos: [], state: '/s' };

/** Spies on every file call that takes a path, for the length of the test; gives the paths asked about that start with `under`. */
function watchFs(): (under: string) => string[] {
  const names = ['lstatSync', 'statSync', 'realpathSync', 'readdirSync', 'openSync', 'existsSync', 'readlinkSync', 'readFileSync', 'accessSync'] as const;
  const spies = names.map(name => spyOn(fs, name));
  restore.push(() => spies.forEach(s => s.mockRestore()));
  return under => spies.flatMap(s => s.mock.calls.map(call => String(call[0]))).filter(path => path.toLowerCase().startsWith(under.toLowerCase()));
}

test('under bun test the guard is on', () => expect(underTest()).toBe(true));

test('the default guarded folder is the documented path, as a string', () => {
  expect(realVault()).toBe(join(userInfo().homedir, 'Documents', 'vault')); // compared, never touched
});

test('the real vault is refused on its string alone', () => {
  const touched = watchFs();
  const real = realVault();
  for (const path of [real, join(real, 'projects'), `${real}/`]) expect(vaultPathProblem(path, NOWHERE)).toBe(TEST_VAULT);
  expect(vaultPathProblem(real.toUpperCase(), NOWHERE)).toBe(TEST_VAULT);
  expect(vaultPathProblem(`${real}/../${basename(real)}/x`, NOWHERE)).toBe(TEST_VAULT);
  const root = writeTempProject({ vault: { path: real } });
  expect(() => loadProject(root)).toThrow(TEST_VAULT);
  expect(touched(real)).toEqual([]);
  expect(touched(root)).not.toEqual([]); // the spies do see what loadProject reads
});

test('a path that is not the real vault is judged without a file call on the real vault', () => {
  const dir = realpathSync(temp());
  const touched = watchFs();
  const other = join(dir, 'notes');
  expect(vaultPathProblem(other, NOWHERE)).toBeNull();
  expect(loadProject(writeTempProject({ vault: { path: other } })).vault).toEqual({ path: other });
  expect(touched(realVault())).toEqual([]);
  expect(touched(dir)).not.toEqual([]); // the real-path comparison was reached
});

test('every other spelling is refused against a stand-in for the guarded folder', () => {
  const tmp = temp();
  const stand = join(tmp, 'stand');
  const inner = join(stand, 'projects');
  const link = join(tmp, 'link');
  mkdirSync(inner, { recursive: true });
  symlinkSync(stand, link);
  const at = (path: string) => vaultPathProblem(path, NOWHERE, stand);
  for (const path of [stand, inner, join(stand, 'not', 'there'), link, join(link, 'x'), stand.toUpperCase(), `${stand}/../${basename(stand)}`]) expect(at(path)).toBe(TEST_VAULT);
  expect(at(join(dirname(stand), 'elsewhere'))).toBeNull();
  expect(at(`${stand}-2`)).toBeNull(); // a sibling whose name only starts the same
});

test('a stand-in reached through a linked parent folder is refused', () => {
  const tmp = temp();
  const stand = join(tmp, 'home', 'stand');
  mkdirSync(stand, { recursive: true });
  symlinkSync(join(tmp, 'home'), join(tmp, 'house'));
  expect(vaultPathProblem(join(tmp, 'house', 'stand', 'x'), NOWHERE, stand)).toBe(TEST_VAULT);
  expect(vaultPathProblem(join(tmp, 'house', 'other'), NOWHERE, stand)).toBeNull();
});

test('the path\'s characters are judged before anything else, and its place after the guard', () => {
  const stand = temp();
  expect(vaultPathProblem(join(stand, 'my$vault'), NOWHERE, stand)).toBe('vault.path holds a character other than letters, digits, space and ._+@,=:~/-');
  expect(vaultPathProblem('/v/a b._+@,=:~-c', NOWHERE, stand)).toBeNull();
  expect(vaultPathProblem(stand, { root: stand, repos: [], state: '/s' }, stand)).toBe(TEST_VAULT);
  const outside = 'vault.path must lie outside the project folder, its repos and drover\'s state folder, and hold none of them';
  for (const c of [{ root: '/p', repos: [], state: '/s' }, { root: '/q', repos: ['/p'], state: '/s' }, { root: '/q', repos: [], state: '/p' }]) {
    for (const path of ['/p', '/p/in']) expect(vaultPathProblem(path, c, stand)).toBe(outside);
  }
  expect(vaultPathProblem('/', NOWHERE, stand)).toBe(TEST_VAULT); // it holds the guarded folder
  expect(vaultPathProblem('/p/in', { root: '/q', repos: ['/p/api'], state: '/s' }, stand)).toBeNull(); // beside a repo, not in it
  expect(vaultPathProblem('/P/in', NOWHERE, stand, () => true)).toBe(outside); // a volume that takes another case for the same folder
  expect(vaultPathProblem('/P/in', NOWHERE, stand, () => false)).toBeNull(); // one that does not: another folder
  expect(vaultPathProblem('/s-worktrees/S-1/api', NOWHERE, stand)).toBe(IN_TREES);
  expect(vaultPathProblem('/p2', NOWHERE, stand)).toBeNull();
});

test('a folder that holds the guarded one is refused: its parent, its grandparent, a link to its parent', () => {
  const tmp = temp();
  const stand = join(tmp, 'home', 'docs', 'stand');
  mkdirSync(stand, { recursive: true });
  symlinkSync(join(tmp, 'home', 'docs'), join(tmp, 'link'));
  const at = (path: string) => vaultPathProblem(path, NOWHERE, stand);
  for (const path of [dirname(stand), dirname(dirname(stand)), join(tmp, 'link'), dirname(stand).toUpperCase(), `${stand}/..`]) expect(at(path)).toBe(TEST_VAULT);
  expect(at(join(tmp, 'home', 'other'))).toBeNull();
  expect(at(join(tmp, 'home', 'doc'))).toBeNull(); // a name that only starts the parent's
});

test('a guarded folder whose parent cannot be resolved is a problem with a fixed text, not a throw', () => {
  const tmp = temp();
  symlinkSync(join(tmp, 'loop'), join(tmp, 'loop'));
  expect(vaultPathProblem(join(tmp, 'x'), NOWHERE, join(tmp, 'loop', 'stand'))).toBe('vault.path cannot be checked: the folder above the one tests stay out of cannot be resolved');
});

test('composed and decomposed letters are both letters', () => {
  const stand = temp();
  for (const name of ['caf\u00e9', 'cafe\u0301']) expect(vaultPathProblem(`/v/${name}`, NOWHERE, stand)).toBeNull();
});

/** Runs `fn` as a process that is no test's: the guard is off. Only ever given stand-in and made-up paths. */
function asProduction<T>(fn: () => T): T {
  const saved = { NODE_ENV: process.env.NODE_ENV, DROVER_TEST: process.env.DROVER_TEST };
  process.env.NODE_ENV = 'production'; delete process.env.DROVER_TEST;
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}
const OWN = 'vault.path is / or your home folder: give the vault a folder of its own';

test('in every mode / and the home folder itself are refused', () => {
  const stand = temp();
  const home = temp();
  process.env.HOME = home;
  expect(vaultPathProblem(home, NOWHERE, stand)).toBe(OWN);
  expect(vaultPathProblem(`${home}/`, NOWHERE, stand)).toBe(OWN);
  expect(vaultPathProblem(join(home, 'vault'), NOWHERE, stand)).toBeNull();
  expect(vaultPathProblem(userInfo().homedir, NOWHERE, stand)).toBe(OWN); // the account's home too, wherever HOME points
  expect(asProduction(() => [underTest(), vaultPathProblem('/', NOWHERE, stand), vaultPathProblem(home, NOWHERE, stand), vaultPathProblem(stand, NOWHERE, stand)]))
    .toEqual([false, OWN, OWN, null]);
  expect(() => loadProject(writeTempProject({ vault: { path: '~' } }))).toThrow(OWN);
});

test('in every mode a vault in, over or at a worktree folder is refused', () => {
  const tmp = temp();
  const stand = join(tmp, 'stand');
  const c = { root: join(tmp, 'p'), repos: [], state: join(tmp, 'state') };
  for (const path of [join(tmp, 'state-worktrees'), join(tmp, 'state-worktrees', 'S-1', 'api')]) {
    expect(vaultPathProblem(path, c, stand)).toBe(IN_TREES);
    expect(asProduction(() => vaultPathProblem(path, c, stand))).toBe(IN_TREES);
  }
  expect(vaultPathProblem(join(tmp, 'state-worktrees-2'), c, stand)).toBeNull();
  const trees = [join(tmp, 'wt', 'S-1', 'api'), join(tmp, 'wt', 'S-2', 'web')];
  for (const path of [trees[0]!, join(trees[1]!, 'notes'), join(tmp, 'wt'), join(tmp, 'wt', 'S-1')]) expect(vaultTreesProblem(path, trees)).toBe(IN_TREES);
  expect(vaultTreesProblem(join(tmp, 'wt', 'S-3'), trees)).toBeNull();
  mkdirSync(trees[0]!, { recursive: true });
  symlinkSync(trees[0]!, join(tmp, 'link'));
  expect(vaultTreesProblem(join(tmp, 'link', 'notes'), trees)).toBe(IN_TREES);
  expect(vaultTreesProblem('/WT/s-1', ['/wt/S-1/api'], () => true)).toBe(IN_TREES);
  expect(vaultTreesProblem('/WT/s-1', ['/wt/S-1/api'], () => false)).toBeNull();
});

test('whether a volume folds case is found by a look at it', () => {
  const dir = realpathSync(temp());
  mkdirSync(join(dir, 'Case'));
  const folds = existsSync(join(dir, 'case'));
  expect(foldsCase(join(dir, 'Case'))).toBe(folds);
  expect(foldsCase(join(dir, 'Case', 'not', 'there'))).toBe(folds); // asked of the nearest folder that exists
  expect(foldsCase(join(dir, 'Case'))).toBe(folds);
});

test('HOME pointing elsewhere does not move the real vault', () => {
  const before = realVault();
  const tmp = temp();
  process.env.HOME = tmp;
  expect(realVault()).toBe(before);
  const c = loadProject(writeTempProject({ vault: { path: ['~', 'Documents', 'vault'].join('/') } }));
  expect(c.vault).toEqual({ path: join(tmp, 'Documents', 'vault') });
});

test('no test, fixture or smoke file spells the real vault', () => {
  // The needle is built from parts, so this file does not hold it either.
  const needle = ['Documents', 'vault'].join('/');
  const tests = join(import.meta.dir, '..');
  const filesContaining = (text: string): string[] => (readdirSync(tests, { recursive: true, withFileTypes: true }))
    .filter(e => e.isFile())
    .map(e => join(e.parentPath, e.name))
    .filter(path => readFileSync(path, 'utf8').includes(text));
  expect(filesContaining(needle)).toEqual([]);
  expect(filesContaining('no test, fixture or smoke file spells')).toEqual([join(tests, 'unit', 'vault-guard.test.ts')]); // the search does find text
});
