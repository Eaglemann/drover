import { afterEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { loadProject } from '../../src/config/project';
import { realVault, TEST_VAULT, underTest, vaultPathProblem } from '../../src/config/vault';
import { removeTempProjects, writeTempProject } from './helpers-config';

/*
 * The hard rule: no test reads, lists, stats or writes the owner's real vault. The guard takes the folder it guards as a parameter;
 * every case that needs a file call is tried against a temp folder standing in for it, and the real one is only ever compared as a string.
 */

const dirs: string[] = [];
const savedHome = process.env.HOME;
const restore: (() => void)[] = [];
afterEach(() => {
  process.env.HOME = savedHome;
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
    for (const path of ['/p', '/p/in', '/']) expect(vaultPathProblem(path, c, stand)).toBe(outside);
  }
  expect(vaultPathProblem('/p/in', { root: '/q', repos: ['/p/api'], state: '/s' }, stand)).toBeNull(); // beside a repo, not in it
  expect(vaultPathProblem('/P/in', NOWHERE, stand)).toBe(outside); // case-folded, as the guard is
  expect(vaultPathProblem('/p2', NOWHERE, stand)).toBeNull();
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
