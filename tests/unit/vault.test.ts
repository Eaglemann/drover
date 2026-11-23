import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { realVault, TEST_VAULT } from '../../src/config/vault';
import { type Change, type Checkout, type GitReader, realGit } from '../../src/engine/git';
import {
  checkCommit, commitKeeper, type Hit, ignoredChanges, keeperPaths, MAX_DIRTY, MAX_HITS_SHOWN, MAX_VAULT_BYTES, MAX_VAULT_FILES, pathHits, scanDiff, SECRET_PATTERNS, SKIP,
  vaultReady, vaultSubject,
} from '../../src/engine/vault';
import { openDb } from '../../src/store/db';
import { Repo } from '../../src/store/repo';
import type { ProjectConfig } from '../../src/types';
import { fakeGit } from './helpers';
import { isolate, ran, restore, sh, tmp, trap, write } from './helpers-git';
import { TEST_AGENTS, tempVault } from './helpers-vault';

/*
 * The vault as a repository, on real git. Every vault here is a temp one (`tempVault`); the owner's real vault is only ever a string.
 * `sh` is git as a person runs it (hooks on): what the owner did before a seat, and how a result is looked at afterwards.
 */

let project = '';
beforeAll(() => {
  isolate();
  project = tmp('drover-vault-project-');
});
afterAll(restore);
const undo: (() => void)[] = [];
afterEach(() => {
  for (const u of undo.splice(0)) u();
});

const GIT = { git: realGit };
const config = (vault: string): ProjectConfig => ({ name: 'shop', root: project, repos: {}, vault: { path: vault } }) as unknown as ProjectConfig;
const at = (v: string): Checkout => ({ path: v, gitDir: join(v, '.git') });
type Ready = { co: Checkout; branch: string; head: string; dirty: string[] };
async function ready(v: string): Promise<Ready> {
  const r = await vaultReady(GIT, config(v));
  if ('skip' in r) throw new Error(`the vault was skipped: ${r.skip}`);
  return r;
}
/** Everything git says about what is uncommitted, byte for byte: the status with each entry's modes and ids, and what is staged. */
const state = (v: string): string => `${sh(v, 'status', '--porcelain=v2', '-z', '--untracked-files=all')}\n--\n${sh(v, 'diff', '--cached')}`;
const staged = (v: string): string => sh(v, 'diff', '--cached', '--name-only');
const read = (v: string, rel: string): string => readFileSync(join(v, rel), 'utf8');
const SHA = /^[0-9a-f]{40}$/;

const BASE = { 'staged.md': 's0', 'modified.md': 'm0', 'del.md': 'd0', 'old.md': 'o0', 'gone.md': 'g0' };
/** What an owner leaves uncommitted, of every kind: a staged change, a staged new file, a change, a deletion, an intent to add, an untracked file. */
function ownersWork(v: string): void {
  write(v, { 'staged.md': 's1', 'newstaged.md': 'n1' });
  sh(v, 'add', 'staged.md', 'newstaged.md');
  write(v, { 'modified.md': 'm1', 'ita.md': 'i1', 'mine.md': 'x' });
  rmSync(join(v, 'del.md'));
  sh(v, 'add', '-N', 'ita.md');
}
const OWNERS = ['del.md', 'ita.md', 'mine.md', 'modified.md', 'newstaged.md', 'staged.md'];
function ownersBytes(v: string): void {
  expect(['staged.md', 'newstaged.md', 'modified.md', 'ita.md', 'mine.md'].map(f => read(v, f))).toEqual(['s1', 'n1', 'm1', 'i1', 'x']);
  expect(existsSync(join(v, 'del.md'))).toBe(false);
  expect(['staged.md', 'modified.md', 'del.md'].map(f => sh(v, 'show', `HEAD:${f}`))).toEqual(['s0', 'm0', 'd0']); // none of it was committed
  expect(sh(v, 'ls-tree', '-r', '--name-only', 'HEAD')).not.toMatch(/newstaged|ita|mine/);
  expect(staged(v)).toBe('newstaged.md\nstaged.md\n');
}
const keeperWrites = (v: string): void => {
  write(v, { 'notes/new.md': 'new', 'old.md': 'o1' });
  rmSync(join(v, 'gone.md'));
};
/** A vault its owner left work in, then one Keeper seat's writes, committed. */
async function seat(keeper: (v: string) => void = keeperWrites, files: Record<string, string> = BASE, owner: (v: string) => void = ownersWork) {
  const v = tempVault(files);
  owner(v);
  const before = state(v);
  const start = await ready(v);
  keeper(v);
  const r = await commitKeeper(GIT, start, vaultSubject('S-1', 'after pr'));
  if (r === 'none' || 'failed' in r) throw new Error(`nothing was committed: ${JSON.stringify(r)}`);
  return { v, start, before, r };
}

test('a vault on a branch is ready, and what its owner has uncommitted is listed, not a reason to skip', async () => {
  const v = tempVault({ 'a.md': 'a', 'b.md': 'b' });
  write(v, { 'a.md': 'a1', 'b.md': 'b1', 'mine.md': 'x' });
  sh(v, 'add', 'a.md');
  expect(await vaultReady(GIT, config(v))).toEqual({ co: at(v), branch: 'main', head: sh(v, 'rev-parse', 'HEAD').trim(), dirty: ['a.md', 'b.md', 'mine.md'] });
  expect(read(v, 'AGENTS.md')).toBe(TEST_AGENTS);
});

test('every kind of uncommitted work is in the dirty set, both names of a staged rename too, and what git ignores is not', async () => {
  const v = tempVault({ ...BASE, 'was.md': 'a long enough text to be found again under its new name\n', '.gitignore': 'cache/\n' });
  ownersWork(v);
  sh(v, 'mv', 'was.md', 'now.md');
  write(v, { 'cache/x': 'x', 'deep/er/n.md': 'n' });
  expect(await realGit.dirty(at(v))).toEqual([...OWNERS, 'deep/er/n.md', 'now.md', 'was.md'].sort());
});

test.each<[string, (v: string) => unknown, string]>([
  ['gone', v => rmSync(v, { recursive: true }), SKIP.gone],
  ['a link in its place', v => { const to = `${v}-real`; fs.renameSync(v, to); symlinkSync(to, v); undo.push(() => rmSync(to, { recursive: true, force: true }), () => rmSync(v, { force: true })); }, SKIP.gone],
  ['no repository', v => rmSync(join(v, '.git'), { recursive: true }), SKIP.notRepo],
  ['a .git that is a file', v => { rmSync(join(v, '.git'), { recursive: true }); writeFileSync(join(v, '.git'), 'gitdir: /nowhere\n'); }, SKIP.notRepo],
  ['a .git that is no repository', v => { rmSync(join(v, '.git'), { recursive: true }); mkdirSync(join(v, '.git')); }, SKIP.unread],
  ['no commit yet', v => { rmSync(join(v, '.git'), { recursive: true }); sh(v, 'init', '-q', '-b', 'main'); }, SKIP.empty],
  ['a detached head', v => sh(v, 'checkout', '-q', '--detach'), SKIP.detached],
  ['a merge under way', v => writeFileSync(join(v, '.git/MERGE_HEAD'), 'x'), SKIP.midway],
  ['a rebase under way', v => mkdirSync(join(v, '.git/rebase-merge')), SKIP.midway],
  ['a rebase by patches under way', v => mkdirSync(join(v, '.git/rebase-apply')), SKIP.midway],
  ['a cherry-pick under way', v => writeFileSync(join(v, '.git/CHERRY_PICK_HEAD'), 'x'), SKIP.midway],
  ['a revert under way', v => writeFileSync(join(v, '.git/REVERT_HEAD'), 'x'), SKIP.midway],
  ['a bisect under way', v => writeFileSync(join(v, '.git/BISECT_LOG'), 'x'), SKIP.midway],
  ['a relative hooks path', v => sh(v, 'config', 'core.hooksPath', '.githooks'), SKIP.unsafe],
  ['a hooks path inside the vault, absolute', v => sh(v, 'config', 'core.hooksPath', join(v, 'hooks')), SKIP.unsafe],
  ['a filter program', v => sh(v, 'config', 'filter.x.clean', 'sh tools/clean'), SKIP.unsafe],
  ['501 untracked notes', v => { for (let i = 0; i < MAX_DIRTY + 1; i++) writeFileSync(join(v, `n${i}.md`), 'x'); }, SKIP.tooDirty],
])('a vault with %s is skipped', async (_n, spoil, skip) => {
  const v = tempVault();
  spoil(v);
  expect(await vaultReady(GIT, config(v))).toEqual({ skip });
});

test('500 uncommitted paths are not too many, and a project with no vault has none to look at', async () => {
  const v = tempVault();
  for (let i = 0; i < MAX_DIRTY; i++) writeFileSync(join(v, `n${i}.md`), 'x');
  expect((await ready(v)).dirty).toHaveLength(500);
  expect(await vaultReady(GIT, { ...config(v), vault: undefined })).toEqual({ skip: SKIP.gone });
  expect(SKIP).toEqual({
    gone: 'the vault folder is not there', notRepo: 'the vault is not the top of a git repository', unread: 'git could not read the vault', empty: 'the vault has no commit yet',
    detached: 'the vault is on no branch', midway: 'the vault is in the middle of a merge, a rebase or a cherry-pick',
    unsafe: 'the vault\'s git config names a program drover does not know as safe', tooDirty: 'the vault has more than 500 uncommitted paths',
  });
  expect([MAX_VAULT_FILES, MAX_VAULT_BYTES, MAX_HITS_SHOWN, MAX_DIRTY]).toEqual([200, 2 * 1024 * 1024, 50, 500]);
});

test('the real vault is refused before git or the disk is asked anything', async () => {
  const calls: string[] = [];
  const recording = new Proxy({}, { get: (_t, name) => (..._a: unknown[]) => (calls.push(String(name)), null) }) as GitReader;
  const names = ['lstatSync', 'statSync', 'realpathSync', 'readdirSync', 'openSync', 'existsSync', 'readlinkSync', 'readFileSync', 'accessSync'] as const;
  const spies = names.map(name => spyOn(fs, name));
  undo.push(() => spies.forEach(s => s.mockRestore()));
  const touched = (under: string): string[] => spies.flatMap(s => s.mock.calls.map(call => String(call[0]))).filter(path => path.toLowerCase().startsWith(under.toLowerCase()));
  const real = realVault(); // a string: compared, never touched
  for (const path of [real, join(real, 'notes'), real.toUpperCase(), dirname(real)]) expect(await vaultReady({ git: recording }, config(path))).toEqual({ skip: TEST_VAULT });
  expect(calls).toEqual([]);
  expect(touched(real)).toEqual([]);
  // the same stand-in and the same spies do see a vault that may be looked at
  const v = tempVault();
  expect(await vaultReady({ git: recording }, config(v))).toEqual({ skip: SKIP.unread });
  expect(calls).not.toEqual([]);
  expect(touched(v)).not.toEqual([]);
});

test('commitKeeper commits only what changed since the seat started; the owner\'s staged, modified, deleted, intended and untracked files are untouched and uncommitted', async () => {
  const { v, start, before, r } = await seat();
  expect(start.dirty).toEqual(OWNERS);
  expect(r).toEqual({ sha: sh(v, 'rev-parse', 'HEAD').trim(), parent: start.head, paths: ['gone.md', 'notes/new.md', 'old.md'] });
  expect(sh(v, 'show', '--name-status', '--format=%an <%ae> %cn <%ce> %s', 'HEAD')).toBe('drover <drover@localhost> drover <drover@localhost> drover: S-1 notes (after pr)\n\nD\tgone.md\nA\tnotes/new.md\nM\told.md\n');
  expect(sh(v, 'rev-parse', 'HEAD^').trim()).toBe(start.head);
  expect(state(v)).toBe(before); // exactly as before the seat: nothing of the owner's was staged, unstaged, committed or rewritten
  ownersBytes(v);
  expect(sh(v, 'symbolic-ref', '--short', 'HEAD')).toBe('main\n');
  expect(await commitKeeper(GIT, start, 'x')).toBe('none');
  expect(sh(v, 'rev-parse', 'HEAD').trim()).toBe(r.sha);
});

test('the vault\'s commit is not signed, and is made in a vault with no git user', async () => {
  const v = tempVault();
  sh(v, 'config', '--unset', 'user.name');
  sh(v, 'config', '--unset', 'user.email');
  sh(v, 'config', 'commit.gpgSign', 'true');
  sh(v, 'config', 'gpg.program', '/usr/bin/false');
  write(v, { 'notes/n.md': 'n' });
  expect(await realGit.commitPaths(at(v), ['notes/n.md'], 'm', 'main')).toMatchObject({ ok: true });
  expect(sh(v, 'log', '-1', '--format=%an %G?')).toBe('drover N\n');
});

test('nothing is pushed, fetched or changed about a remote', async () => {
  const origin = tmp('vault-origin-');
  sh(origin, 'init', '-q', '--bare', '-b', 'main');
  const { v, r } = await seat(keeperWrites, BASE, v => {
    sh(v, 'remote', 'add', 'origin', origin);
    sh(v, 'push', '-q', '-u', 'origin', 'main'); // the owner's own push, before the seat
    sh(v, 'config', 'push.default', 'current');
    sh(v, 'config', 'remote.pushDefault', 'origin');
  });
  const was = sh(origin, 'rev-parse', 'main');
  const gitConfig = read(v, '.git/config');
  expect(await realGit.revertPaths(at(v), r.sha, 'main')).toMatch(SHA);
  expect(sh(origin, 'rev-parse', 'main')).toBe(was);
  expect(sh(origin, 'for-each-ref')).toBe(`${was.trim()} commit\trefs/heads/main\n`);
  expect(sh(v, 'rev-parse', 'origin/main')).toBe(was); // the remote-tracking ref did not move either
  expect(read(v, '.git/config')).toBe(gitConfig);
  expect(existsSync(join(v, '.git/FETCH_HEAD'))).toBe(false);
  expect(sh(v, 'rev-list', '--count', 'origin/main..main')).toBe('2\n'); // both commits are local only
});

test('no hook, no config hook, no monitor and no filter runs at the vault\'s commit, its revert, a refused commit or a look', async () => {
  const v = tempVault({ 'a.md': 'a', '.gitattributes': '* filter=y\n' });
  const co = at(v);
  const marker = join(tmp('vault-mark-'), 'ran');
  const program = trap(join(tmp('vault-prog-'), 'program'), marker, 'cat');
  // Set after `vaultReady` would have refused it: the git layer is called directly. None of these is skipped by `--no-verify`.
  for (const [key, value] of [['hook.x.command', program], ['hook.x.event', 'post-commit'], ['core.fsmonitor', program], ['filter.y.clean', program], ['filter.y.required', 'true']]) sh(v, 'config', key!, value!);
  sh(v, 'config', '--add', 'hook.x.event', 'reference-transaction');
  for (const hook of ['post-commit', 'prepare-commit-msg', 'reference-transaction', 'post-index-change', 'pre-commit', 'commit-msg']) trap(join(v, '.git/hooks', hook), marker);
  write(v, { 'a.md': 'a1', 'notes/n.md': 'n' });
  expect(ran(marker)).toBe(false);
  expect(await realGit.dirty(co)).toEqual(['a.md', 'notes/n.md']);
  expect(await realGit.ignoredFiles(co)).toEqual([]);
  const made = await realGit.commitPaths(co, ['a.md', 'notes/n.md'], 'm', 'main');
  if (!made.ok) throw new Error(made.output);
  expect(await realGit.revertPaths(co, made.sha, 'main')).toMatch(SHA);
  write(v, { 'notes/again.md': 'n' });
  writeFileSync(join(v, '.git/refs/heads/main.lock'), '');
  expect(await realGit.commitPaths(co, ['notes/again.md'], 'm', 'main')).toEqual({ ok: false, output: 'git refused the commit' }); // the path reset ran too
  rmSync(join(v, '.git/refs/heads/main.lock'));
  expect(await checkCommit(GIT, co, made)).toEqual([]); // the commit is read back too, and no program is started for that
  expect(ran(marker)).toBe(false);
  expect((await realGit.commitInfo(co, made.sha))!.subject).toBe('m'); // and the commit was made
  sh(v, 'commit', '-q', '--allow-empty', '-m', 'by hand'); // a person's own git does run them: the test would see one that fired
  expect(ran(marker)).toBe(true);
});

test('a commit that git refuses leaves nothing staged and no file changed', async () => {
  const v = tempVault(BASE);
  ownersWork(v);
  const start = await ready(v);
  keeperWrites(v);
  const afterKeeperWrote = state(v);
  writeFileSync(join(v, '.git/refs/heads/main.lock'), ''); // the add succeeds, the commit cannot move the branch
  expect(await realGit.commitPaths(start.co, ['gone.md', 'notes/new.md', 'old.md'], 'm', 'main')).toEqual({ ok: false, output: 'git refused the commit' });
  expect(await commitKeeper(GIT, start, 'm')).toEqual({ failed: 'git refused the commit' });
  rmSync(join(v, '.git/refs/heads/main.lock'));
  expect(staged(v)).toBe('newstaged.md\nstaged.md\n');
  expect(state(v)).toBe(afterKeeperWrote);
  expect([read(v, 'notes/new.md'), read(v, 'old.md'), existsSync(join(v, 'gone.md'))]).toEqual(['new', 'o1', false]);
  expect(sh(v, 'rev-parse', 'HEAD').trim()).toBe(start.head);
  ownersBytes(v);
});

test('a revert that git refuses leaves the commit, its files and the owner\'s work as they were', async () => {
  const { v, start, r } = await seat();
  const before = state(v);
  writeFileSync(join(v, '.git/refs/heads/main.lock'), ''); // the paths are taken back, the commit cannot move the branch
  expect(await realGit.revertPaths(start.co, r.sha, 'main')).toBeNull();
  rmSync(join(v, '.git/refs/heads/main.lock'));
  expect(state(v)).toBe(before);
  expect(sh(v, 'rev-parse', 'HEAD').trim()).toBe(r.sha);
  expect([read(v, 'notes/new.md'), read(v, 'old.md'), existsSync(join(v, 'gone.md'))]).toEqual(['new', 'o1', false]);
  ownersBytes(v);
  expect(await realGit.revertPaths(start.co, r.sha, 'main')).toMatch(SHA); // and it can be undone once git lets it
});

test('a path that cannot be staged is refused the same way', async () => {
  const v = tempVault(BASE);
  ownersWork(v);
  const before = state(v);
  expect(await realGit.commitPaths(at(v), ['old.md', 'never-there.md'], 'm', 'main')).toEqual({ ok: false, output: 'the paths could not be staged' });
  expect(state(v)).toBe(before);
});

test.each<[string, string[]]>([
  ['a path with ..', ['../x.md']], ['a path with .. inside', ['notes/../../x.md']], ['an absolute path', ['/etc/hosts']], ['no path', []], ['the top itself', ['.']],
  ['a path through .', ['./old.md']], ['a path that ends in /', ['notes/']], ['an empty path', ['old.md', '']], ['a folder', ['notes']], ['a doubled /', ['notes//a.md']],
  ['more than 5000 paths', Array.from({ length: 5001 }, (_, i) => `n${i}.md`)],
])('commitPaths refuses %s and starts no git at all', async (_n, paths) => {
  const v = tempVault(BASE);
  ownersWork(v);
  write(v, { 'old.md': 'o1', 'notes/a.md': 'a' });
  const before = state(v);
  const bin = tmp('vault-bin-');
  const marker = join(bin, 'ran');
  trap(join(bin, 'git'), marker, 'exit 1'); // whatever is started as `git` is this
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    expect(await realGit.commitPaths(at(v), paths, 'm', 'main')).toEqual({ ok: false, output: 'these are not paths drover commits' });
    expect(ran(marker)).toBe(false);
    expect(await realGit.dirty(at(v))).toBeNull(); // any git call would have been the stand-in
    expect(ran(marker)).toBe(true);
  } finally {
    process.env.PATH = path;
  }
  expect(state(v)).toBe(before);
});

test('commitPaths refuses a branch that is not checked out, a detached head, a vault with no commit and one in the middle of something, and stages nothing', async () => {
  const v = tempVault(BASE);
  ownersWork(v);
  write(v, { 'old.md': 'o1' });
  const before = state(v);
  const refused = { ok: false as const, output: 'the repository is not on its branch, has no commit yet or is in the middle of something' };
  expect(await realGit.commitPaths(at(v), ['old.md'], 'm', 'other')).toEqual(refused);
  expect(await realGit.commitPaths(at(v), ['old.md'], 'm', '')).toEqual(refused);
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG']) {
    writeFileSync(join(v, '.git', name), 'x');
    expect(realGit.midway(at(v))).toBe(true);
    expect(await realGit.commitPaths(at(v), ['old.md'], 'm', 'main')).toEqual(refused);
    rmSync(join(v, '.git', name));
  }
  expect(realGit.midway(at(v))).toBe(false);
  expect(state(v)).toBe(before);
  const head = sh(v, 'rev-parse', 'HEAD').trim();
  sh(v, 'update-ref', '--no-deref', 'HEAD', head); // detached, the index and the files as they are
  expect(await realGit.commitPaths(at(v), ['old.md'], 'm', 'main')).toEqual(refused);
  expect(sh(v, 'rev-parse', 'HEAD').trim()).toBe(head);
  const fresh = tmp('vault-');
  sh(fresh, 'init', '-q', '-b', 'main');
  write(fresh, { 'a.md': 'a' });
  expect(await realGit.commitPaths(at(fresh), ['a.md'], 'm', 'main')).toEqual(refused);
  expect(sh(fresh, 'status', '--porcelain')).toBe('?? a.md\n');
});

test('revertPaths undoes that one commit in a new commit and leaves the owner\'s changes alone', async () => {
  const { v, start, before, r } = await seat();
  const back = await realGit.revertPaths(start.co, r.sha, 'main');
  expect(back).toMatch(SHA);
  expect(back).toBe(sh(v, 'rev-parse', 'HEAD').trim());
  expect(sh(v, 'rev-parse', 'HEAD^').trim()).toBe(r.sha);
  expect([existsSync(join(v, 'notes/new.md')), existsSync(join(v, 'notes')), read(v, 'old.md'), read(v, 'gone.md')]).toEqual([false, false, 'o0', 'g0']);
  expect(state(v)).toBe(before);
  ownersBytes(v);
  expect(sh(v, 'show', '--name-status', '--format=%an <%ae> %s', 'HEAD')).toBe('drover <drover@localhost> Revert "drover: S-1 notes (after pr)"\n\nA\tgone.md\nD\tnotes/new.md\nM\told.md\n');
  expect(sh(v, 'rev-parse', 'HEAD^{tree}')).toBe(sh(v, 'rev-parse', `${start.head}^{tree}`));
  expect(sh(v, 'symbolic-ref', '--short', 'HEAD')).toBe('main\n');
  // The owner commits a note of their own; reverting the revert (what an approve does) still brings the three paths back.
  sh(v, 'commit', '-q', '-m', 'mine', '--only', 'staged.md');
  const again = await realGit.revertPaths(start.co, back!, 'main');
  expect(again).toMatch(SHA);
  expect([read(v, 'notes/new.md'), read(v, 'old.md'), existsSync(join(v, 'gone.md'))]).toEqual(['new', 'o1', false]);
  expect(sh(v, 'log', '-1', '--format=%s')).toBe('Revert "Revert "drover: S-1 notes (after pr)""\n');
  expect(sh(v, 'status', '--porcelain', '--untracked-files=all')).toBe(' D del.md\n A ita.md\n M modified.md\nA  newstaged.md\n?? mine.md\n');
  expect([read(v, 'staged.md'), read(v, 'modified.md'), read(v, 'mine.md')]).toEqual(['s1', 'm1', 'x']);
});

test('reverting a commit that only added files leaves the branch checked out, and so does one that only changed files', async () => {
  const added = await seat(v => write(v, { 'notes/a.md': 'a', 'notes/b.md': 'b' }));
  expect(sh(added.v, 'show', '--name-status', '--format=', 'HEAD')).toBe('A\tnotes/a.md\nA\tnotes/b.md\n');
  expect(await realGit.revertPaths(added.start.co, added.r.sha, 'main')).toMatch(SHA);
  expect(sh(added.v, 'symbolic-ref', '--short', 'HEAD')).toBe('main\n');
  expect(existsSync(join(added.v, 'notes'))).toBe(false);
  expect(state(added.v)).toBe(added.before);
  const changed = await seat(v => write(v, { 'old.md': 'o1', 'gone.md': 'g1' }));
  expect(await realGit.revertPaths(changed.start.co, changed.r.sha, 'main')).toMatch(SHA);
  expect(sh(changed.v, 'symbolic-ref', '--short', 'HEAD')).toBe('main\n');
  expect([read(changed.v, 'old.md'), read(changed.v, 'gone.md')]).toEqual(['o0', 'g0']);
  expect(state(changed.v)).toBe(changed.before);
  const removed = await seat(v => rmSync(join(v, 'gone.md')));
  expect(await realGit.revertPaths(removed.start.co, removed.r.sha, 'main')).toMatch(SHA);
  expect([sh(removed.v, 'symbolic-ref', '--short', 'HEAD'), read(removed.v, 'gone.md')]).toEqual(['main\n', 'g0']);
  expect(state(removed.v)).toBe(removed.before);
});

test.each<[string, (v: string) => unknown]>([
  ['was edited', v => write(v, { 'notes/new.md': 'edited by its owner' })],
  ['was edited and staged', v => { write(v, { 'old.md': 'edited' }); sh(v, 'add', 'old.md'); }],
  ['was edited and committed', v => { write(v, { 'old.md': 'edited' }); sh(v, 'commit', '-q', '-m', 'mine', '--only', 'old.md'); }],
  ['was removed', v => rmSync(join(v, 'notes/new.md'))],
  ['came back', v => write(v, { 'gone.md': 'again' })],
])('revertPaths refuses when one of the commit\'s notes %s since, and touches nothing', async (_n, change) => {
  const { v, start, r } = await seat();
  change(v);
  const before = state(v);
  const head = sh(v, 'rev-parse', 'HEAD');
  expect(await realGit.revertPaths(start.co, r.sha, 'main')).toBeNull();
  expect(sh(v, 'rev-parse', 'HEAD')).toBe(head);
  expect(state(v)).toBe(before);
});

test('revertPaths refuses another branch, a vault in the middle of something, a commit with no parent, a merge and what is no commit id', async () => {
  const { v, start, r } = await seat();
  const before = state(v);
  const root = sh(v, 'rev-list', '--max-parents=0', 'HEAD').trim();
  expect(await realGit.revertPaths(start.co, r.sha, 'other')).toBeNull();
  expect(await realGit.revertPaths(start.co, root, 'main')).toBeNull();
  for (const id of ['HEAD', 'main', '--all', `${r.sha}^`, '', 'f'.repeat(40)]) expect(await realGit.revertPaths(start.co, id, 'main')).toBeNull();
  writeFileSync(join(v, '.git/MERGE_HEAD'), 'x');
  expect(await realGit.revertPaths(start.co, r.sha, 'main')).toBeNull();
  rmSync(join(v, '.git/MERGE_HEAD'));
  expect(state(v)).toBe(before);
  expect(sh(v, 'rev-parse', 'HEAD').trim()).toBe(r.sha);
  const merge = sh(v, 'commit-tree', '-p', r.sha, '-p', root, '-m', 'merge', `${r.sha}^{tree}`).trim();
  expect(await realGit.revertPaths(start.co, merge, 'main')).toBeNull();
  expect(await realGit.revertPaths(start.co, r.sha, 'main')).toMatch(SHA); // and the commit itself can still be undone
});

test('a repository that appeared inside the vault is never staged', async () => {
  const v = tempVault(BASE);
  ownersWork(v);
  const start = await ready(v);
  const marker = join(tmp('vault-mark-'), 'ran');
  const program = trap(join(tmp('vault-prog-'), 'program'), marker, 'cat');
  // During the seat: a folder with a repository of its own, whose config names a filter and hooks.
  const sub = join(v, 'sub');
  mkdirSync(sub);
  const quiet = ['-c', 'core.hooksPath=/dev/null', '-c', 'hook.n.enabled=false', '-c', 'filter.z.clean=', '-c', 'user.name=x', '-c', 'user.email=x@x'];
  sh(sub, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['filter.z.clean', program], ['hook.n.command', program], ['hook.n.event', 'post-index-change']]) sh(sub, 'config', key!, value!);
  sh(sub, 'config', '--add', 'hook.n.event', 'reference-transaction');
  write(sub, { '.gitattributes': '* filter=z\n', 'x.md': 'x' });
  sh(sub, ...quiet, 'add', '-A');
  sh(sub, ...quiet, 'commit', '-q', '-m', 'x');
  write(sub, { 'x.md': 'x2' });
  write(v, { 'notes/ok.md': 'a note beside it' });
  const stagedBefore = staged(v);
  expect(ran(marker)).toBe(false);
  expect(await commitKeeper(GIT, start, 'x')).toEqual({ failed: 'a repository appeared inside the vault' });
  expect(await realGit.commitPaths(start.co, ['sub'], 'x', 'main')).toEqual({ ok: false, output: 'these are not paths drover commits' });
  expect(await realGit.commitPaths(start.co, ['notes/ok.md', 'sub/'], 'x', 'main')).toEqual({ ok: false, output: 'these are not paths drover commits' });
  expect(staged(v)).toBe(stagedBefore);
  expect(sh(v, 'ls-files', '-s', 'sub', 'notes')).toBe('');
  expect(sh(v, 'rev-parse', 'HEAD').trim()).toBe(start.head);
  expect(ran(marker)).toBe(false);
  expect(await realGit.dirty(start.co)).toContain('sub/'); // nor does a later look at the vault start them
  expect(await realGit.ignoredFiles(start.co)).toEqual([]);
  expect(ran(marker)).toBe(false);
  // Had its owner put such a folder in the vault's index themselves, a look at the vault still does not step into it.
  sh(v, ...quiet, 'add', 'sub');
  expect(sh(v, 'ls-files', '-s', 'sub')).toStartWith('160000 ');
  write(sub, { 'x.md': 'x3', 'y.md': 'y' });
  expect(ran(marker)).toBe(false);
  expect(await realGit.dirty(start.co)).toEqual([...OWNERS, 'notes/ok.md'].sort()); // a submodule entry is not asked about at all, staged or changed
  expect(ran(marker)).toBe(false);
  sh(sub, 'add', '-A'); // a person's own git in that folder does start them: the test would see one that fired
  expect(ran(marker)).toBe(true);
});

test('a repository inside the vault refuses the commit before any git is asked to stage: one path that is a folder holding .git is enough', async () => {
  const v = tempVault();
  const calls: string[] = [];
  const git = { dirty: async () => ['notes/a.md', 'sub'], commitPaths: async () => (calls.push('commitPaths'), { ok: true, sha: 's', parent: 'p' }) } as unknown as GitReader;
  write(v, { 'sub/.git/HEAD': 'x', 'notes/a.md': 'a' });
  expect(await commitKeeper({ git }, { co: at(v), branch: 'main', dirty: [] }, 'x')).toEqual({ failed: 'a repository appeared inside the vault' });
  expect(await commitKeeper({ git: { ...git, dirty: async () => ['notes/a.md', 'other/'] } }, { co: at(v), branch: 'main', dirty: [] }, 'x')).toEqual({ failed: 'a repository appeared inside the vault' });
  expect(calls).toEqual([]);
  expect(await commitKeeper({ git: { ...git, dirty: async () => null } }, { co: at(v), branch: 'main', dirty: [] }, 'x')).toEqual({ failed: SKIP.unread });
  expect(await commitKeeper({ git: { ...git, dirty: async () => ['notes/a.md'] } }, { co: at(v), branch: 'main', dirty: [] }, 'x')).toEqual({ sha: 's', parent: 'p', paths: ['notes/a.md'] });
});

test('names git would read as more than a name are committed as names', async () => {
  const names = ['a b.md', '-x.md', '*.md', '[ab].md', ':(top)x.md', ':!a.md', 'new\nline.md', '--all', 'caf\u00e9 "q".md'];
  const v = tempVault({ 'a.md': 'a', 'b.md': 'b' });
  write(v, { 'a.md': 'a1', 'mine.md': 'x' });
  const before = state(v);
  const start = await ready(v);
  for (const name of names) writeFileSync(join(v, name), 'k');
  const r = await commitKeeper(GIT, start, vaultSubject('S-1', 'review'));
  expect((r as { paths: string[] }).paths).toEqual([...names].sort());
  expect(sh(v, 'show', '--name-only', '--format=', '-z', 'HEAD').split('\0').filter(Boolean).sort()).toEqual([...names].sort());
  expect(state(v)).toBe(before); // `*.md` and `[ab].md` did not take a.md, b.md or mine.md with them
  expect([sh(v, 'show', 'HEAD:a.md'), read(v, 'a.md'), read(v, 'mine.md')]).toEqual(['a', 'a1', 'x']);
  expect(await realGit.revertPaths(start.co, (r as { sha: string }).sha, 'main')).toMatch(SHA);
  expect(names.filter(name => existsSync(join(v, name)))).toEqual([]);
  expect(state(v)).toBe(before);
});

test('what git ignores is listed one by one and is never part of the dirty set or the commit', async () => {
  const v = tempVault({ '.gitignore': 'cache/\n' });
  const co = at(v);
  write(v, { 'cache/a': 'a', 'cache/b': 'bb' });
  const found = (await realGit.ignoredFiles(co))!;
  expect(found.map(i => [i.path, i.size])).toEqual([['cache/a', 1], ['cache/b', 2]]);
  expect(found[0]!.mtimeMs).toBe(fs.lstatSync(join(v, 'cache/a')).mtimeMs);
  expect(await realGit.dirty(co)).toEqual([]);
  expect(await commitKeeper(GIT, { co, branch: 'main', dirty: [] }, 'x')).toBe('none');
  expect(ignoredChanges([{ path: 'cache/a', size: 1, mtimeMs: 5 }], [{ path: 'cache/a', size: 2, mtimeMs: 6 }, { path: 'cache/b', size: 1, mtimeMs: 6 }])).toEqual(['cache/a', 'cache/b']);
  expect(ignoredChanges(found, found)).toEqual([]);
  expect(ignoredChanges(found, [{ ...found[0]!, mtimeMs: found[0]!.mtimeMs + 1 }])).toEqual(['cache/a']);
  expect(ignoredChanges(found, [])).toEqual([]); // one that is gone is no write
  expect(keeperPaths(['a', 'b'], ['a', 'c', 'd'])).toEqual(['c', 'd']);
});

test('more than 5000 ignored files are not compared: the listing answers null', async () => {
  const v = tempVault({ '.gitignore': 'cache/\n' });
  mkdirSync(join(v, 'cache'));
  for (let i = 0; i < 5000; i++) writeFileSync(join(v, 'cache', `f${i}`), '');
  expect(await realGit.ignoredFiles(at(v))).toHaveLength(5000);
  writeFileSync(join(v, 'cache/one-more'), '');
  expect(await realGit.ignoredFiles(at(v))).toBeNull();
  expect(await realGit.ignoredFiles(at(tmp('vault-none-')))).toBeNull(); // no repository
});

test('a path that is not UTF-8 makes the dirty set unknown', async () => {
  const v = tempVault();
  const blob = sh(v, 'hash-object', '-w', 'AGENTS.md').trim();
  // Put in the index as bytes: no file system is asked to hold such a name.
  const r = Bun.spawnSync(['git', 'update-index', '-z', '--index-info'], { cwd: v, stdin: Buffer.concat([Buffer.from(`100644 ${blob} 0\tbad`), Buffer.from([0xff]), Buffer.from('.md\0')]) });
  expect(r.exitCode).toBe(0);
  expect(await realGit.dirty(at(v))).toBeNull();
  expect(await vaultReady(GIT, config(v))).toEqual({ skip: SKIP.unread });
});

test('vaultSubject holds the validated key and the trigger, and refuses anything else as a key', () => {
  expect(vaultSubject('S-1', 'outcome')).toBe('drover: S-1 notes (outcome)');
  for (const key of ['S-1\nx', '', '../x', 'a b', '-x', 'S-1"', 'x'.repeat(65)]) expect(() => vaultSubject(key, 'outcome')).toThrow();
});

/** A seat that adds notes/a.md holding `text` after a first line. */
const noted = (text: string) => seat(v => write(v, { 'notes/a.md': `first line\n${text}\n` }));

test.each([
  ['a private key header', '-----BEGIN OPENSSH PRIVATE KEY-----', 'private key'],
  ['a token in a code block', `\`\`\`\nexport GH=ghp_${'a'.repeat(36)}\n\`\`\``, 'github token'],
  ['an assigned password', 'db password: correct-horse-battery', 'assigned secret'],
  ['a database url', 'postgres://app:hunter2hunter2@db/prod', 'url with a password'],
])('checkCommit finds %s in the commit\'s diff and reports only where and what', async (_n, text, what) => {
  const { start, r } = await noted(text);
  const hits = await checkCommit(GIT, start.co, r);
  expect(hits).toHaveLength(1);
  expect(hits[0]).toEqual({ path: 'notes/a.md', line: text.startsWith('```') ? 3 : 2, what });
  expect(JSON.stringify(hits)).not.toMatch(/hunter2|correct-horse|ghp_|OPENSSH/);
});

test('the scan reads the commit\'s diff and nothing else', async () => {
  const key = '-----BEGIN RSA PRIVATE KEY-----';
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const { start, r } = await seat(
    v => write(v, { 'old.md': [...lines.slice(0, 28), key, 'line 30 changed'].join('\n') }),
    { 'old.md': [...lines.slice(0, 28), key, 'line 30'].join('\n'), 'untouched.md': key },
    v => write(v, { 'mine.md': key }), // the owner's own uncommitted text is theirs
  );
  expect(r.paths).toEqual(['old.md']);
  expect(await checkCommit(GIT, start.co, r)).toEqual([]);
});

test('a hit is reported at its own file and line, in a commit that also removes, renames and changes files', async () => {
  const body = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const moved = Array.from({ length: 12 }, (_, i) => `a line of a note that moves, number ${i + 1}`);
  const { start, r } = await seat(v => {
    rmSync(join(v, 'a-gone.md'));
    write(v, { 'mid.md': body.map((l, i) => (i === 2 ? 'line three, changed' : i === 19 ? 'token = abcdefghijklmnop' : l)).join('\n') });
    rmSync(join(v, 'r-old.md'));
    write(v, { 'r-new.md': [...moved, `AKIA${'A'.repeat(16)}`].join('\n'), 'z.md': 'one\ntwo\nxoxb-1234567890-abc\n' });
  }, { 'a-gone.md': 'x\n-----BEGIN PRIVATE KEY-----\n', 'mid.md': body.join('\n'), 'r-old.md': moved.join('\n') }, () => {});
  expect(await checkCommit(GIT, start.co, r)).toEqual([
    { path: 'mid.md', line: 20, what: 'assigned secret' }, { path: 'r-new.md', line: 13, what: 'aws access key' }, { path: 'z.md', line: 3, what: 'slack token' },
  ]); // nothing for the removed file: its lines went away
});

test('a diff git lays out in another way than the list of changes is not guessed at: the commit could not be read', async () => {
  const moved = Array.from({ length: 12 }, (_, i) => `a line of a note that moves, number ${i + 1}`);
  const { v, start, r } = await seat(v => {
    rmSync(join(v, 'r-old.md'));
    write(v, { 'r-new.md': moved.join('\n') });
  }, { 'r-old.md': moved.join('\n') }, () => {});
  expect(await checkCommit(GIT, start.co, r)).toEqual([]);
  sh(v, 'config', 'diff.renames', 'false'); // the owner's own setting: two sections for what the list calls one rename
  expect(await checkCommit(GIT, start.co, r)).toEqual([{ path: '.', line: null, what: 'the commit could not be read' }]);
  expect(await checkCommit(GIT, start.co, { sha: 'f'.repeat(40), parent: r.parent })).toEqual([{ path: '.', line: null, what: 'the commit could not be read' }]);
});

test('a note whose name is not plain ASCII is reported under its name as changes gives it', async () => {
  const name = 'notes/caf\u00e9 "x".md';
  const { start, r } = await seat(v => write(v, { [name]: 'x\n-----BEGIN PRIVATE KEY-----\n' }));
  expect(await checkCommit(GIT, start.co, r)).toEqual([{ path: name, line: 2, what: 'private key' }]);
});

/** The diff git prints for a new file `name` holding `text`. */
const diffOf = (name: string, text: string): string => {
  const lines = text.replace(/\n$/, '').split('\n');
  return [`diff --git a/${name} b/${name}`, 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', `+++ b/${name}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map(l => `+${l}`), ''].join('\n');
};

test('ordinary notes hit nothing', () => {
  expect(scanDiff(diffOf('a.md', 'We chose tokens over sessions. The secret is to keep the key path short.\npassword: see 1Password\n'), ['a.md'])).toEqual([]);
  expect(scanDiff('', [])).toEqual([]);
});

test('the secret patterns are the fixed list, and each finds its kind and nothing of an ordinary sentence', () => {
  expect(SECRET_PATTERNS.map(p => [p.name, String(p.re)])).toEqual([
    ['private key', '/-----BEGIN [A-Z ]*PRIVATE KEY-----/'],
    ['aws access key', '/\\b(AKIA|ASIA)[0-9A-Z]{16}\\b/'],
    ['github token', '/\\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\\b/'],
    ['slack token', '/\\bxox[abprs]-[A-Za-z0-9-]{10,}\\b/'],
    ['api key', '/\\bsk-[A-Za-z0-9_-]{20,}\\b/'],
    ['jwt', '/\\beyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b/'],
    ['assigned secret', '/\\b(password|passwd|secret|token|api[_-]?key|private[_-]?key)\\b\\s*[:=]\\s*["\']?[^\\s"\']{12,}/i'],
    ['url with a password', '/\\b[a-z][a-z0-9+.-]*:\\/\\/[^\\s:\\/@]+:[^\\s:\\/@]{6,}@/i'],
  ]);
  const samples = [
    '-----BEGIN EC PRIVATE KEY-----', `key ASIA${'B2'.repeat(8)} here`, `github_pat_${'a_1'.repeat(20)}`, 'xoxp-123456789012', `sk-${'a1_b'.repeat(5)}`,
    `eyJ${'a'.repeat(10)}.eyJ${'b'.repeat(10)}.${'c'.repeat(10)}`, 'API_KEY="abcdefghijkl"', 'https://user:secret1@host/x',
  ];
  const hits = scanDiff(diffOf('n.md', samples.join('\n')), ['n.md']);
  expect(hits.map(h => [h.line, h.what])).toEqual(SECRET_PATTERNS.map((p, i) => [i + 1, p.name]));
  expect(JSON.stringify(hits)).not.toMatch(/ASIA|github_pat|xoxp|sk-|eyJ|abcdefghijkl|secret1/);
  // one line, two kinds: one hit each
  expect(scanDiff(diffOf('n.md', `token: ghp_${'a'.repeat(36)}`), ['n.md']).map(h => h.what)).toEqual(['github token', 'assigned secret']);
});

test('the scan counts lines by the hunk headers, and reads no name and no file boundary out of a note\'s own text', () => {
  const key = '-----BEGIN PRIVATE KEY-----';
  const diff = [
    'diff --git "a/caf\\303\\251.md" "b/caf\\303\\251.md"', 'index 1111111..2222222 100644', '--- "a/caf\\303\\251.md"', '+++ "b/caf\\303\\251.md"',
    '@@ -3,4 +3,5 @@ a heading', ' context', `-${key}`, '+diff --git a/x.md b/x.md', `+${key}`, ' context', '',
    '@@ -40 +41,2 @@', '-one', '+++ b/y.md', `+@@ -1 +1 @@ ${key}`, '\\ No newline at end of file',
    'diff --git a/second.md b/second.md', 'deleted file mode 100644', 'index 1111111..0000000', '--- a/second.md', '+++ /dev/null', '@@ -1,2 +0,0 @@', `-${key}`, '-x',
    'diff --git a/third.md b/third.md', 'similarity index 100%', 'rename from third-old.md', 'rename to third.md',
    'diff --git a/z.md b/z.md', 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', '+++ b/z.md', '@@ -0,0 +1 @@', `+${key}`, '',
  ].join('\n');
  expect(scanDiff(diff, ['caf\u00e9.md', 'second.md', 'third.md', 'z.md'])).toEqual([
    { path: 'caf\u00e9.md', line: 5, what: 'private key' }, { path: 'caf\u00e9.md', line: 42, what: 'private key' }, { path: 'z.md', line: 1, what: 'private key' },
  ]);
  expect(scanDiff(diff, ['only-one.md']).map(h => h.path)).toEqual(['only-one.md', 'only-one.md', '.']); // a section with no name is not given another's
});

test('a very long line is searched in bounded time and a secret anywhere in it is found', () => {
  const secret = 'postgres://app:hunter2hunter2@db/prod';
  const long = 'a.'.repeat(128 * 1024); // a word boundary at every other character
  expect(scanDiff(diffOf('a.md', `${long}\n${'eyJ-'.repeat(64 * 1024)}`), ['a.md'])).toEqual([]);
  for (const line of [`${long} ${secret}`, `${secret} ${long}`, `${long.slice(0, 3000)} ${secret} ${long}`, `${long.slice(0, 2030)} ${secret}`, `${long.slice(0, 1010)}  ${secret}`]) {
    expect(scanDiff(diffOf('a.md', `x\n${line}`), ['a.md'])).toEqual([{ path: 'a.md', line: 2, what: 'url with a password' }]);
  }
});

test.each([['a file named .env', 'notes/.env', 'secrets'], ['the vault\'s own AGENTS.md', 'AGENTS.md', 'config'], ['a file under .claude', '.claude/settings.json', 'config'],
  ['a key file', 'keys/id_rsa', 'secrets'], ['git attributes', 'notes/.gitattributes', 'config']])('a commit that holds %s is a hit by its path', async (_n, path, what) => {
  const { start, r } = await seat(v => write(v, { [path]: 'ordinary text\n', 'prompts/note.md': 'a folder name the project config has is no config here\n' }));
  expect(await checkCommit(GIT, start.co, r)).toEqual([{ path, line: null, what }]);
});

test('a link, a submodule and a nested .git are hits', async () => {
  const changes: Change[] = [{ path: 'n.md', status: 'A', link: '/etc/hosts' }, { path: 'sub', status: 'A', gitlink: true }, { path: 'x/.git/config', status: 'A' }, { path: 'ok.md', status: 'M' }];
  expect(pathHits(changes, () => null)).toEqual([{ path: 'n.md', line: null, what: 'a link' }, { path: 'sub', line: null, what: 'a submodule' }, { path: 'x/.git/config', line: null, what: 'inside a .git folder' }]);
  expect(pathHits([{ path: 'a/.GIT', status: 'A' }, { path: 'a.git', status: 'A' }, { path: '.gitignore', status: 'A' }], rel => (rel === 'a.git' ? 'secrets' : null)).map(h => `${h.path}: ${h.what}`))
    .toEqual(['a/.GIT: inside a .git folder', 'a.git: secrets']);
  // a real link, committed: found in that commit
  const { start, r } = await seat(v => symlinkSync('/etc/hosts', join(v, 'notes-link.md')));
  expect(await checkCommit(GIT, start.co, r)).toEqual([{ path: 'notes-link.md', line: null, what: 'a link' }]);
});

test('more than the bounds is one hit', async () => {
  const many = (n: number) => seat(v => { for (let i = 0; i < n; i++) write(v, { [`notes/n${i}.md`]: i === 0 ? '-----BEGIN PRIVATE KEY-----\n' : 'x\n' }); }, {}, () => {});
  const over = await many(MAX_VAULT_FILES + 1);
  expect(await checkCommit(GIT, over.start.co, over.r)).toEqual([{ path: '.', line: null, what: 'more than 200 files' }]);
  const within = await many(MAX_VAULT_FILES);
  expect(await checkCommit(GIT, within.start.co, within.r)).toEqual([{ path: 'notes/n0.md', line: 1, what: 'private key' }]);
  const big = await seat(v => write(v, { 'notes/big.md': `${'word '.repeat(100)}\n`.repeat(3 * 1024 * 1024 / 501) }), {}, () => {});
  expect(await checkCommit(GIT, big.start.co, big.r)).toEqual([{ path: '.', line: null, what: 'more than 2 MiB of text' }]);
});

test('tempVault never hands out the real vault, and refuses a folder that is, lies in or holds the one tests stay out of', () => {
  const v = tempVault({ 'notes/a.md': 'a' });
  const real = realVault(); // strings only
  expect(v.toLowerCase().startsWith(real.toLowerCase())).toBe(false);
  expect(real.toLowerCase().startsWith(v.toLowerCase())).toBe(false);
  expect(v.startsWith(fs.realpathSync(tmpdir()))).toBe(true);
  expect([read(v, 'AGENTS.md'), read(v, 'notes/a.md')]).toEqual([TEST_AGENTS, 'a']);
  expect(sh(v, 'status', '--porcelain')).toBe('');
  expect(sh(v, 'log', '--format=%an <%ae> %s')).toBe('Vault Owner <owner@example.com> init\n');
  // against a stand-in for the guarded folder: the temp directory itself, a folder that holds it, a folder in it
  const made = (): number => readdirSync(fs.realpathSync(tmpdir())).filter(name => name.startsWith('vault-')).length;
  const before = made();
  for (const guarded of [tmpdir(), fs.realpathSync(tmpdir()), dirname(tmpdir()), join(tmpdir(), 'held', 'deeper')]) expect(() => tempVault({}, guarded)).toThrow(TEST_VAULT);
  expect(made()).toBe(before); // refused before a folder was made
});

test('fakeGit answers the vault calls from what a test sets and records each', async () => {
  const git = fakeGit(new Repo(openDb(':memory:')));
  const co = at('/nowhere/vault');
  expect([await git.dirty(co), await git.ignoredFiles(co), git.midway(co)]).toEqual([[], [], false]);
  git.dirtyNow = ['mine.md', 'notes/a.md'];
  git.ignoredNow = [{ path: 'cache/a', size: 1, mtimeMs: 2 }];
  expect(await git.ignoredFiles(co)).toEqual([{ path: 'cache/a', size: 1, mtimeMs: 2 }]);
  const r = await commitKeeper({ git }, { co, branch: 'main', dirty: ['mine.md'] }, 'drover: S-1 notes (outcome)');
  expect(r).toEqual({ sha: expect.any(String), parent: 'h0', paths: ['notes/a.md'] });
  const { sha } = r as { sha: string };
  expect(await git.commitInfo(co, sha)).toMatchObject({ parents: ['h0'], subject: 'drover: S-1 notes (outcome)' });
  const back = await git.revertPaths(co, sha, 'main');
  expect(back).not.toBe(sha);
  expect(await git.commitInfo(co, back!)).toMatchObject({ parents: [sha], subject: 'Revert "drover: S-1 notes (outcome)"' });
  expect(git.calls).toEqual([
    'dirty /nowhere/vault', 'ignoredFiles /nowhere/vault', 'midway /nowhere/vault', 'ignoredFiles /nowhere/vault', 'dirty /nowhere/vault',
    'commitPaths /nowhere/vault main drover: S-1 notes (outcome) notes/a.md', `revertPaths /nowhere/vault main ${sha}`,
  ]);
  const hits: Hit[] = await checkCommit({ git }, co, { sha, parent: 'h0' });
  expect(hits).toEqual([]);
});
