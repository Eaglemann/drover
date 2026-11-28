import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadProject } from '../../src/config/project';
import { realVault, TEST_TEMP, TEST_VAULT, vaultTempProblem } from '../../src/config/vault';
import { type Change, type Checkout, type GitReader, realGit } from '../../src/engine/git';
import {
  checkCommit, commitKeeper, type Hit, ignoredChanges, keeperPaths, MAX_DIRTY, MAX_HITS_SHOWN, MAX_VAULT_BYTES, MAX_VAULT_FILES, pathHits, scanDiff, SECRET_PATTERNS, SKIP,
  vaultMessage, vaultReady, vaultSubject,
} from '../../src/engine/vault';
import { neverAuto } from '../../src/policy/never';
import { openDb } from '../../src/store/db';
import { Repo } from '../../src/store/repo';
import type { ProjectConfig } from '../../src/types';
import { fakeGit } from './helpers';
import { isolate, ran, restore, sh, tmp, trap, write } from './helpers-git';
import { removeTempProjects, writeTempProject } from './helpers-config';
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
/** What the daemon writes as a vault commit's message: the fixed subject, and the line that names the run and holds a nonce. */
const MSG = vaultMessage('S-1', 'after pr', 7);
const NOT_REVERTED = 'nothing was reverted: the commit is not one drover made here, or its paths changed since';
/** The revert's commit, or null when nothing was reverted (with the one fixed text for that). */
async function revert(co: Checkout, sha: string, branch: string): Promise<string | null> {
  const r = await realGit.revertPaths(co, sha, branch);
  if (!r.ok) expect(r.output).toBe(NOT_REVERTED);
  return r.ok ? r.sha : null;
}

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
  const r = await commitKeeper(GIT, start, MSG);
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
  ['a cherry-pick of several commits between two of them', v => mkdirSync(join(v, '.git/sequencer')), SKIP.midway],
  ['a head that names something that is no branch', v => { sh(v, 'update-ref', 'refs/remotes/origin/main', 'HEAD'); sh(v, 'symbolic-ref', 'HEAD', 'refs/remotes/origin/main'); }, SKIP.detached],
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
    detached: 'the vault is on no branch', midway: 'the vault is in the middle of a merge, a rebase, a cherry-pick, a revert, a bisect or an am',
    unsafe: 'the vault\'s git config names a program drover does not know as safe', tooDirty: 'the vault has more than 500 uncommitted paths',
    sparse: 'the vault is a sparse checkout with more than 500 paths left out or uncommitted',
    included: 'the vault\'s git config includes a file inside the vault', named: 'the vault\'s git config names an attributes or excludes file inside the vault',
  }); // (last touch: `filtered` is gone, a filter is asked about per path at the commit)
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
  expect(await commitKeeper(GIT, start, MSG)).toBe('none');
  expect(sh(v, 'rev-parse', 'HEAD').trim()).toBe(r.sha);
});

test('the vault\'s commit is not signed, and is made in a vault with no git user', async () => {
  const v = tempVault();
  sh(v, 'config', '--unset', 'user.name');
  sh(v, 'config', '--unset', 'user.email');
  sh(v, 'config', 'commit.gpgSign', 'true');
  sh(v, 'config', 'gpg.program', '/usr/bin/false');
  write(v, { 'notes/n.md': 'n' });
  expect(await realGit.commitPaths(at(v), ['notes/n.md'], MSG, 'main')).toMatchObject({ ok: true });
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
  expect(await revert(at(v), r.sha, 'main')).toMatch(SHA);
  expect(sh(origin, 'rev-parse', 'main')).toBe(was);
  expect(sh(origin, 'for-each-ref')).toBe(`${was.trim()} commit\trefs/heads/main\n`);
  expect(sh(v, 'rev-parse', 'origin/main')).toBe(was); // the remote-tracking ref did not move either
  expect(read(v, '.git/config')).toBe(gitConfig);
  expect(existsSync(join(v, '.git/FETCH_HEAD'))).toBe(false);
  expect(sh(v, 'rev-list', '--count', 'origin/main..main')).toBe('2\n'); // both commits are local only
});

test('no hook, no config hook, no monitor and no filter runs at the vault\'s commit, its revert, a refused commit or a look', async () => {
  // (last touch: a path a filter applies to is no longer committed at all, so the filter is on a file of the owner's that every look must read: `f/x.md`)
  const v = tempVault({ 'a.md': 'a', 'f/x.md': 'x', '.gitattributes': 'f/* filter=y\n' });
  const co = at(v);
  const marker = join(tmp('vault-mark-'), 'ran');
  const program = trap(join(tmp('vault-prog-'), 'program'), marker, 'cat');
  // Set after `vaultReady` would have refused it: the git layer is called directly. None of these is skipped by `--no-verify`.
  for (const [key, value] of [['hook.x.command', program], ['hook.x.event', 'post-commit'], ['core.fsmonitor', program], ['filter.y.clean', program], ['filter.y.required', 'true']]) sh(v, 'config', key!, value!);
  sh(v, 'config', '--add', 'hook.x.event', 'reference-transaction');
  for (const hook of ['post-commit', 'prepare-commit-msg', 'reference-transaction', 'post-index-change', 'pre-commit', 'commit-msg']) trap(join(v, '.git/hooks', hook), marker);
  write(v, { 'a.md': 'a1', 'notes/n.md': 'n', 'f/x.md': 'x1' });
  expect(ran(marker)).toBe(false);
  expect(await realGit.dirty(co)).toEqual(['a.md', 'f/x.md', 'notes/n.md']);
  expect(await realGit.commitPaths(co, ['a.md', 'f/x.md'], MSG, 'main')).toEqual({ ok: false, output: 'a git filter applies to these paths, and drover does not run filters' }); // asked of git, with no program started
  expect(await realGit.ignoredFiles(co)).toEqual([]);
  const made = await realGit.commitPaths(co, ['a.md', 'notes/n.md'], MSG, 'main');
  if (!made.ok) throw new Error(made.output);
  expect(await revert(co, made.sha, 'main')).toMatch(SHA);
  write(v, { 'notes/again.md': 'n' });
  writeFileSync(join(v, '.git/refs/heads/main.lock'), '');
  expect(await realGit.commitPaths(co, ['notes/again.md'], MSG, 'main')).toEqual({ ok: false, output: 'git refused the commit' }); // the path reset ran too
  rmSync(join(v, '.git/refs/heads/main.lock'));
  expect(await checkCommit(GIT, co, made)).toEqual([]); // the commit is read back too, and no program is started for that
  expect(ran(marker)).toBe(false);
  expect((await realGit.commitInfo(co, made.sha))!.subject).toBe('drover: S-1 notes (after pr)'); // and the commit was made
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
  expect(await realGit.commitPaths(start.co, ['gone.md', 'notes/new.md', 'old.md'], MSG, 'main')).toEqual({ ok: false, output: 'git refused the commit' });
  expect(await commitKeeper(GIT, start, MSG)).toEqual({ failed: 'git refused the commit' });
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
  expect(await revert(start.co, r.sha, 'main')).toBeNull();
  rmSync(join(v, '.git/refs/heads/main.lock'));
  expect(state(v)).toBe(before);
  expect(sh(v, 'rev-parse', 'HEAD').trim()).toBe(r.sha);
  expect([read(v, 'notes/new.md'), read(v, 'old.md'), existsSync(join(v, 'gone.md'))]).toEqual(['new', 'o1', false]);
  ownersBytes(v);
  expect(await revert(start.co, r.sha, 'main')).toMatch(SHA); // and it can be undone once git lets it
});

test('a path that cannot be staged is refused the same way', async () => {
  const v = tempVault(BASE);
  ownersWork(v);
  const before = state(v);
  expect(await realGit.commitPaths(at(v), ['old.md', 'never-there.md'], MSG, 'main')).toEqual({ ok: false, output: 'the paths could not be staged' });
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
    expect(await realGit.commitPaths(at(v), paths, MSG, 'main')).toEqual({ ok: false, output: 'these are not paths drover commits' });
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
  expect(await realGit.commitPaths(at(v), ['old.md'], MSG, 'other')).toEqual(refused);
  expect(await realGit.commitPaths(at(v), ['old.md'], MSG, '')).toEqual(refused);
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG']) {
    writeFileSync(join(v, '.git', name), 'x');
    expect(realGit.midway(at(v))).toBe(true);
    expect(await realGit.commitPaths(at(v), ['old.md'], MSG, 'main')).toEqual(refused);
    rmSync(join(v, '.git', name));
  }
  expect(realGit.midway(at(v))).toBe(false);
  expect(state(v)).toBe(before);
  const head = sh(v, 'rev-parse', 'HEAD').trim();
  sh(v, 'update-ref', '--no-deref', 'HEAD', head); // detached, the index and the files as they are
  expect(await realGit.commitPaths(at(v), ['old.md'], MSG, 'main')).toEqual(refused);
  expect(sh(v, 'rev-parse', 'HEAD').trim()).toBe(head);
  const fresh = tmp('vault-');
  sh(fresh, 'init', '-q', '-b', 'main');
  write(fresh, { 'a.md': 'a' });
  expect(await realGit.commitPaths(at(fresh), ['a.md'], MSG, 'main')).toEqual(refused);
  expect(sh(fresh, 'status', '--porcelain')).toBe('?? a.md\n');
});

test('revertPaths undoes that one commit in a new commit and leaves the owner\'s changes alone', async () => {
  const { v, start, before, r } = await seat();
  const back = await revert(start.co, r.sha, 'main');
  expect(back).toMatch(SHA);
  expect(back).toBe(sh(v, 'rev-parse', 'HEAD').trim());
  expect(sh(v, 'rev-parse', 'HEAD^').trim()).toBe(r.sha);
  expect([existsSync(join(v, 'notes/new.md')), existsSync(join(v, 'notes')), read(v, 'old.md'), read(v, 'gone.md')]).toEqual([false, true, 'o0', 'g0']); // the note is gone, its folder is left
  expect(state(v)).toBe(before);
  ownersBytes(v);
  expect(sh(v, 'show', '--name-status', '--format=%an <%ae> %s', 'HEAD')).toBe('drover <drover@localhost> Revert "drover: S-1 notes (after pr)"\n\nA\tgone.md\nD\tnotes/new.md\nM\told.md\n');
  expect(sh(v, 'rev-parse', 'HEAD^{tree}')).toBe(sh(v, 'rev-parse', `${start.head}^{tree}`));
  expect(sh(v, 'symbolic-ref', '--short', 'HEAD')).toBe('main\n');
  // The owner commits a note of their own; reverting the revert (what an approve does) still brings the three paths back.
  sh(v, 'commit', '-q', '-m', 'mine', '--only', 'staged.md');
  const again = await revert(start.co, back!, 'main');
  expect(again).toMatch(SHA);
  expect([read(v, 'notes/new.md'), read(v, 'old.md'), existsSync(join(v, 'gone.md'))]).toEqual(['new', 'o1', false]);
  expect(sh(v, 'log', '-1', '--format=%s')).toBe('Revert "Revert "drover: S-1 notes (after pr)""\n');
  expect(sh(v, 'status', '--porcelain', '--untracked-files=all')).toBe(' D del.md\n A ita.md\n M modified.md\nA  newstaged.md\n?? mine.md\n');
  expect([read(v, 'staged.md'), read(v, 'modified.md'), read(v, 'mine.md')]).toEqual(['s1', 'm1', 'x']);
});

test('reverting a commit that only added files leaves the branch checked out, and so does one that only changed files', async () => {
  const added = await seat(v => write(v, { 'notes/a.md': 'a', 'notes/b.md': 'b' }));
  expect(sh(added.v, 'show', '--name-status', '--format=', 'HEAD')).toBe('A\tnotes/a.md\nA\tnotes/b.md\n');
  expect(await revert(added.start.co, added.r.sha, 'main')).toMatch(SHA);
  expect(sh(added.v, 'symbolic-ref', '--short', 'HEAD')).toBe('main\n');
  expect(readdirSync(join(added.v, 'notes'))).toEqual([]);
  expect(state(added.v)).toBe(added.before);
  const changed = await seat(v => write(v, { 'old.md': 'o1', 'gone.md': 'g1' }));
  expect(await revert(changed.start.co, changed.r.sha, 'main')).toMatch(SHA);
  expect(sh(changed.v, 'symbolic-ref', '--short', 'HEAD')).toBe('main\n');
  expect([read(changed.v, 'old.md'), read(changed.v, 'gone.md')]).toEqual(['o0', 'g0']);
  expect(state(changed.v)).toBe(changed.before);
  const removed = await seat(v => rmSync(join(v, 'gone.md')));
  expect(await revert(removed.start.co, removed.r.sha, 'main')).toMatch(SHA);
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
  expect(await revert(start.co, r.sha, 'main')).toBeNull();
  expect(sh(v, 'rev-parse', 'HEAD')).toBe(head);
  expect(state(v)).toBe(before);
});

test('revertPaths refuses another branch, a vault in the middle of something, a commit with no parent, a merge and what is no commit id', async () => {
  const { v, start, r } = await seat();
  const before = state(v);
  const root = sh(v, 'rev-list', '--max-parents=0', 'HEAD').trim();
  expect(await revert(start.co, r.sha, 'other')).toBeNull();
  expect(await revert(start.co, root, 'main')).toBeNull();
  for (const id of ['HEAD', 'main', '--all', `${r.sha}^`, '', 'f'.repeat(40)]) expect(await revert(start.co, id, 'main')).toBeNull();
  writeFileSync(join(v, '.git/MERGE_HEAD'), 'x');
  expect(await revert(start.co, r.sha, 'main')).toBeNull();
  rmSync(join(v, '.git/MERGE_HEAD'));
  expect(state(v)).toBe(before);
  expect(sh(v, 'rev-parse', 'HEAD').trim()).toBe(r.sha);
  const merge = sh(v, 'commit-tree', '-p', r.sha, '-p', root, '-m', 'merge', `${r.sha}^{tree}`).trim();
  expect(await revert(start.co, merge, 'main')).toBeNull();
  expect(await revert(start.co, r.sha, 'main')).toMatch(SHA); // and the commit itself can still be undone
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
  expect(await commitKeeper(GIT, start, MSG)).toEqual({ failed: 'a repository appeared inside the vault' });
  expect(await realGit.commitPaths(start.co, ['sub'], MSG, 'main')).toEqual({ ok: false, output: 'these are not paths drover commits' });
  expect(await realGit.commitPaths(start.co, ['notes/ok.md', 'sub/'], MSG, 'main')).toEqual({ ok: false, output: 'these are not paths drover commits' });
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
  expect(await commitKeeper({ git }, { co: at(v), branch: 'main', dirty: [] }, MSG)).toEqual({ failed: 'a repository appeared inside the vault' });
  expect(await commitKeeper({ git: { ...git, dirty: async () => ['notes/a.md', 'other/'] } }, { co: at(v), branch: 'main', dirty: [] }, MSG)).toEqual({ failed: 'a repository appeared inside the vault' });
  expect(calls).toEqual([]);
  expect(await commitKeeper({ git: { ...git, dirty: async () => null } }, { co: at(v), branch: 'main', dirty: [] }, MSG)).toEqual({ failed: SKIP.unread });
  expect(await commitKeeper({ git: { ...git, dirty: async () => ['notes/a.md'] } }, { co: at(v), branch: 'main', dirty: [] }, MSG)).toEqual({ sha: 's', parent: 'p', paths: ['notes/a.md'] });
});

test('names git would read as more than a name are committed as names', async () => {
  const names = ['a b.md', '-x.md', '*.md', '[ab].md', ':(top)x.md', ':!a.md', 'new\nline.md', '--all', 'caf\u00e9 "q".md'];
  const v = tempVault({ 'a.md': 'a', 'b.md': 'b' });
  write(v, { 'a.md': 'a1', 'mine.md': 'x' });
  const before = state(v);
  const start = await ready(v);
  for (const name of names) writeFileSync(join(v, name), 'k');
  const r = await commitKeeper(GIT, start, vaultMessage('S-1', 'review', 8));
  expect((r as { paths: string[] }).paths).toEqual([...names].sort());
  expect(sh(v, 'show', '--name-only', '--format=', '-z', 'HEAD').split('\0').filter(Boolean).sort()).toEqual([...names].sort());
  expect(state(v)).toBe(before); // `*.md` and `[ab].md` did not take a.md, b.md or mine.md with them
  expect([sh(v, 'show', 'HEAD:a.md'), read(v, 'a.md'), read(v, 'mine.md')]).toEqual(['a', 'a1', 'x']);
  expect(await revert(start.co, (r as { sha: string }).sha, 'main')).toMatch(SHA);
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
  expect(await commitKeeper(GIT, { co, branch: 'main', dirty: [] }, MSG)).toBe('none');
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

test('the owner\'s own diff settings do not move a hit to another file or make a rename unreadable', async () => {
  const order = join(tmp('vault-order-'), 'order');
  writeFileSync(order, 'm-secret.md\nz-last.md\n');
  const { start, r } = await seat(v => {
    write(v, { 'a-first.md': `${'x\n'.repeat(30)}an innocent edit\n`, 'm-secret.md': 'line1\n-----BEGIN RSA PRIVATE KEY-----\n', 'z-last.md': 'clean\n' });
    fs.renameSync(join(v, 'ren.md'), join(v, 'ren2.md'));
  }, { 'a-first.md': 'x\n'.repeat(30), 'ren.md': 'same content long enough to be a rename\n'.repeat(5) }, v => {
    for (const [key, value] of [['diff.orderFile', order], ['diff.renames', 'false'], ['diff.noprefix', 'true'], ['diff.relative', 'true'], ['diff.context', '0'], ['diff.mnemonicPrefix', 'true']]) sh(v, 'config', key!, value!);
  });
  expect(r.paths).toEqual(['a-first.md', 'm-secret.md', 'ren.md', 'ren2.md', 'z-last.md']);
  expect(await checkCommit(GIT, start.co, r)).toEqual([{ path: 'm-secret.md', line: 2, what: 'private key' }]);
});

test('a diff that has not one section for each change is not guessed at: the commit could not be read', async () => {
  const co = at('/nowhere/vault');
  const section = (name: string): string => diffOf(name, '-----BEGIN PRIVATE KEY-----');
  const git = (diff: string | null, changes: Change[] | null = [{ path: 'a.md', status: 'A' }]) => ({
    droverCommit: async () => ({ parent: 'p', message: MSG }), changes: async () => changes, diffTrees: async () => (diff === null ? null : { text: diff, cut: false }),
  }) as unknown as GitReader;
  const unread = [{ path: '.', line: null, what: 'the commit could not be read' }];
  expect(await checkCommit({ git: git(section('a.md')) }, co, { sha: 's', parent: 'p' })).toEqual([{ path: 'a.md', line: 1, what: 'private key' }]);
  expect(await checkCommit({ git: git(section('a.md') + section('b.md')) }, co, { sha: 's', parent: 'p' })).toEqual(unread);
  expect(await checkCommit({ git: git('') }, co, { sha: 's', parent: 'p' })).toEqual(unread);
  expect(await checkCommit({ git: git(null) }, co, { sha: 's', parent: 'p' })).toEqual(unread);
  expect(await checkCommit({ git: git('', null) }, co, { sha: 's', parent: 'p' })).toEqual(unread);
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
    ['private key', '/-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/'],
    ['aws access key', '/\\b(AKIA|ASIA)[0-9A-Z]{16}\\b/'],
    ['github token', '/\\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\\b/'],
    ['slack token', '/\\bxox[abprs]-[A-Za-z0-9-]{10,}\\b/'],
    ['api key', '/\\bsk-[A-Za-z0-9_-]{20,}\\b/'],
    ['jwt', '/\\beyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b/'],
    ['assigned secret', '/(?<![A-Za-z0-9])(password|passwd|secret|token|api[_-]?key|private[_-]?key)(?:[_-](?:access[_-]key|key|token|secret|password))?["\']?\\s*[:=]\\s*["\']?(?!\\$|process\\.env\\b|os\\.environ\\b|~\\/|\\.{0,2}\\/|[a-z][a-z0-9+.-]{0,30}:\\/\\/|[A-Za-z_][A-Za-z0-9_.]{0,80}\\()[^\\s"\']{12,}/i'],
    ['url with a password', '/\\b[a-z][a-z0-9+.-]*:\\/\\/[^\\s:\\/@]+:[^\\s:\\/@]{6,}@/i'],
    ['stripe key', '/\\b[sr]k_live_[A-Za-z0-9]{16,}/'],
    ['google api key', '/\\bAIza[A-Za-z0-9_-]{35}/'],
    ['gitlab token', '/\\bglpat-[A-Za-z0-9_-]{20,}/'],
    ['npm token', '/\\bnpm_[A-Za-z0-9]{36}/'],
    ['authorization header', '/\\bAuthorization["\']?\\s*[:=]\\s*["\']?(Bearer|Basic)\\s+[A-Za-z0-9._~+\\/=-]{8,}/i'],
  ]);
  const samples = [
    '-----BEGIN EC PRIVATE KEY-----', `key ASIA${'B2'.repeat(8)} here`, `github_pat_${'a_1'.repeat(20)}`, 'xoxp-123456789012', `sk-${'a1_b'.repeat(5)}`,
    `eyJ${'a'.repeat(10)}.eyJ${'b'.repeat(10)}.${'c'.repeat(10)}`, 'API_KEY="abcdefghijkl"', 'https://user:secret1@host/x',
    `rk_live_${'a1B2'.repeat(6)}`, `AIza${'a1B2_'.repeat(7)}`, `glpat-${'a1B2-'.repeat(4)}`, `npm_${'a1B2'.repeat(9)}`, `Authorization: Bearer ${'a1B2'.repeat(10)}`,
  ];
  const hits = scanDiff(diffOf('n.md', samples.join('\n')), ['n.md']);
  expect(hits.map(h => [h.line, h.what])).toEqual(SECRET_PATTERNS.map((p, i) => [i + 1, p.name]));
  expect(JSON.stringify(hits)).not.toMatch(/ASIA|github_pat|xoxp|sk-|eyJ|abcdefghijkl|secret1|a1B2/);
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
  ['a key file', 'keys/id_rsa', 'secrets']])('a commit that holds %s is a hit by its path', async (_n, path, what) => {
  const { start, r } = await seat(v => write(v, { [path]: 'ordinary text\n', 'prompts/note.md': 'a folder name the project config has is no config here\n' }));
  expect(await checkCommit(GIT, start.co, r)).toEqual([{ path, line: null, what }]);
});

// (last touch) A `.gitattributes` no longer reaches a commit of drover's (`commitPaths` refuses it); the check would still name it.
test('git attributes are a hit by their path, were one ever in a commit', () => {
  const top = '/v';
  const ctx = { cwd: top, worktrees: [top], runDir: join(top, '.git'), projectRoot: join(top, '.git'), extra: [] };
  expect(pathHits([{ path: 'notes/.gitattributes', status: 'A' }], rel => neverAuto({ kind: 'write', path: join(top, rel) }, ctx))).toEqual([{ path: 'notes/.gitattributes', line: null, what: 'config' }]);
});

test('a link, a submodule and a nested .git are hits', async () => {
  const changes: Change[] = [{ path: 'n.md', status: 'A', link: '/etc/hosts' }, { path: 'sub', status: 'A', gitlink: true }, { path: 'x/.git/config', status: 'A' }, { path: 'ok.md', status: 'M' }];
  expect(pathHits(changes, () => null)).toEqual([{ path: 'n.md', line: null, what: 'a link' }, { path: 'sub', line: null, what: 'a submodule' }, { path: 'x/.git/config', line: null, what: 'inside a .git folder' }]);
  expect(pathHits([{ path: 'a/.GIT', status: 'A' }, { path: 'a.git', status: 'A' }, { path: 'x.gitignore', status: 'A' }], rel => (rel === 'a.git' ? 'secrets' : null)).map(h => `${h.path}: ${h.what}`))
    .toEqual(['a/.GIT: inside a .git folder', 'a.git: secrets']); // (a `.gitignore` itself is a hit of its own since the re-review's N4)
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
  const r = await commitKeeper({ git }, { co, branch: 'main', dirty: ['mine.md'] }, MSG);
  expect(r).toEqual({ sha: expect.any(String), parent: 'h0', paths: ['notes/a.md'] });
  const { sha } = r as { sha: string };
  expect(await git.commitInfo(co, sha)).toMatchObject({ parents: ['h0'], subject: 'drover: S-1 notes (after pr)' });
  expect(await git.droverCommit(co, sha)).toEqual({ parent: 'h0', message: MSG });
  expect(await git.droverCommit(co, 'h0')).toBeNull();
  const back = await git.revertPaths(co, sha, 'main') as { ok: true; sha: string };
  expect(back).toEqual({ ok: true, sha: expect.any(String) });
  expect(back.sha).not.toBe(sha);
  expect(await git.commitInfo(co, back.sha)).toMatchObject({ parents: [sha], subject: 'Revert "drover: S-1 notes (after pr)"' });
  expect(await git.unlisted(co)).toEqual([]);
  git.unlistedNow = ['sub/'];
  expect(await git.unlisted(co)).toEqual(['sub/']);
  expect(git.calls).toEqual([
    'dirty /nowhere/vault', 'ignoredFiles /nowhere/vault', 'midway /nowhere/vault', 'ignoredFiles /nowhere/vault', 'dirty /nowhere/vault',
    'commitPaths /nowhere/vault main drover: S-1 notes (after pr) notes/a.md', `revertPaths /nowhere/vault main ${sha}`, 'unlisted /nowhere/vault', 'unlisted /nowhere/vault',
  ]);
  const hits: Hit[] = await checkCommit({ git }, co, { sha, parent: 'h0' });
  expect(hits).toEqual([]);
});

// ---- Fix round 1 (the review of cb4feb9)

/** `git` first on PATH for the length of `during`: a script that hands every call to the real git and then does `after` (sh; `$real` is git, `$code` its exit code). */
async function withGit<T>(after: string, during: () => Promise<T>): Promise<T> {
  const bin = tmp('vault-bin-');
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nreal='${Bun.which('git')}'\n"$real" "$@"\ncode=$?\n${after}\nexit $code\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    return await during();
  } finally {
    process.env.PATH = path;
  }
}
/** As the owner would: none of drover's settings or identity, in the vault. */
const asOwner = (v: string): string => `env -u GIT_CONFIG_COUNT -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL "$real" -C '${v}'`;
const NOT_DROVERS = [{ path: '.', line: null, what: 'not a commit drover made' }];

test('a commit by the owner that lands right after drover\'s is never taken for drover\'s: it is not scanned, not reverted, and its file stays', async () => {
  const v = tempVault({ 'old.md': 'o0' });
  const start = await ready(v);
  write(v, { 'notes/new.md': 'keeper note\npassword: correct-horse-battery\n', 'owner-race.md': 'the owner\'s work\n' });
  const mark = join(tmp('vault-mark-'), 'done');
  // Right after drover's `commit --only`, before drover can look at what it made, the owner (an app) commits a file of their own.
  const gap = `case " $* " in *" --only "*) [ -e '${mark}' ] || { : > '${mark}'; ${asOwner(v)} add owner-race.md && ${asOwner(v)} commit -q -m 'owner: my own work' --only owner-race.md; };; esac`;
  const r = await withGit(gap, () => commitKeeper(GIT, { ...start, dirty: [...start.dirty, 'owner-race.md'] }, MSG));
  expect(sh(v, 'log', '-2', '--format=%an: %s')).toBe('Vault Owner: owner: my own work\ndrover: drover: S-1 notes (after pr)\n'); // the owner's is the head
  const owners = sh(v, 'rev-parse', 'HEAD').trim();
  expect(r).toEqual({ sha: sh(v, 'rev-parse', 'HEAD^').trim(), parent: start.head, paths: ['notes/new.md'] });
  const mine = r as { sha: string; parent: string };
  expect(await checkCommit(GIT, start.co, mine)).toEqual([{ path: 'notes/new.md', line: 2, what: 'assigned secret' }]);
  // Handed the owner's commit all the same (as the read-back from the head once did), nothing looks into it and nothing undoes it.
  const before = state(v);
  expect(await checkCommit(GIT, start.co, { sha: owners, parent: mine.sha })).toEqual(NOT_DROVERS);
  expect(await realGit.revertPaths(start.co, owners, 'main')).toEqual({ ok: false, output: NOT_REVERTED });
  expect([read(v, 'owner-race.md'), sh(v, 'rev-parse', 'HEAD').trim(), state(v)]).toEqual(['the owner\'s work\n', owners, before]);
  expect(await checkCommit(GIT, start.co, { sha: mine.sha, parent: owners })).toEqual([{ path: '.', line: null, what: 'the commit could not be read' }]); // its parent is another
  // drover's own commit is undone around it
  const back = await revert(start.co, mine.sha, 'main');
  expect(back).toMatch(SHA);
  expect([read(v, 'owner-race.md'), existsSync(join(v, 'notes/new.md')), sh(v, 'rev-parse', 'HEAD^').trim()]).toEqual(['the owner\'s work\n', false, owners]);
  expect(sh(v, 'show', '--name-status', '--format=%an %s', 'HEAD')).toBe('drover Revert "drover: S-1 notes (after pr)"\n\nD\tnotes/new.md\n');
});

test('only a commit with drover\'s identity and drover\'s own message is drover\'s', async () => {
  const { v, start, r } = await seat();
  expect(await realGit.droverCommit(start.co, r.sha)).toEqual({ parent: start.head, message: MSG });
  expect(sh(v, 'log', '-1', '--format=%B', r.sha)).toBe(`${MSG}\n\n`);
  const drover = ['-c', 'user.name=drover', '-c', 'user.email=drover@localhost'];
  const forged: string[] = [];
  for (const [who, message] of [[drover, 'drover: S-1 notes (after pr)'], [[], MSG], [drover, `${MSG}\nand more`], [drover, MSG.replace(/[0-9a-f]{32}$/, 'not-a-nonce')]] as [string[], string][]) {
    write(v, { 'mine.md': `x ${forged.length}` });
    sh(v, 'add', 'mine.md');
    sh(v, ...who, 'commit', '-q', '--cleanup=verbatim', '-m', message, '--only', 'mine.md');
    forged.push(sh(v, 'rev-parse', 'HEAD').trim());
  }
  for (const sha of forged) {
    expect(await realGit.droverCommit(start.co, sha)).toBeNull();
    expect(await checkCommit(GIT, start.co, { sha, parent: sh(v, 'rev-parse', `${sha}^`).trim() })).toEqual(NOT_DROVERS);
    expect(await realGit.revertPaths(start.co, sha, 'main')).toEqual({ ok: false, output: NOT_REVERTED });
  }
  for (const sha of ['HEAD', '--all', '', 'f'.repeat(40)]) expect(await realGit.droverCommit(start.co, sha)).toBeNull();
  expect(sh(v, 'rev-parse', 'HEAD').trim()).toBe(forged.at(-1)!);
  // the revert's commit is drover's too, with the same line, so it can be undone in turn
  const back = (await revert(start.co, r.sha, 'main'))!;
  expect(await realGit.droverCommit(start.co, back)).toEqual({ parent: forged.at(-1)!, message: `Revert "drover: S-1 notes (after pr)"\n\n${MSG.split('\n')[2]}` });
});

test('vaultMessage is the fixed subject and a line naming the run with a nonce of the daemon\'s; commitPaths takes no other message and starts no git for one', async () => {
  expect(MSG).toMatch(/^drover: S-1 notes \(after pr\)\n\ndrover-run: S-1 7 [0-9a-f]{32}$/);
  expect(vaultMessage('S-1', 'after pr', 7)).not.toBe(MSG);
  for (const key of ['S-1\nx', '', '../x', 'a b']) expect(() => vaultMessage(key, 'outcome', 1)).toThrow();
  for (const run of [-1, 1.5, Number.NaN, 2 ** 60]) expect(() => vaultMessage('S-1', 'outcome', run)).toThrow();
  const v = tempVault();
  write(v, { 'n.md': 'n' });
  const ranGit = join(tmp('vault-mark-'), 'ran');
  await withGit(`echo ran >> '${ranGit}'`, async () => {
    for (const message of ['m', 'drover: S-1 notes (after pr)', '', `${MSG}\n`, `x\n${MSG}`, MSG.replace('drover-run', 'drover-ran'), `${MSG.slice(0, -1)}G`]) {
      expect(await realGit.commitPaths(at(v), ['n.md'], message, 'main')).toEqual({ ok: false, output: 'this is not a message drover commits with' });
    }
    expect(ran(ranGit)).toBe(false);
  });
  expect(sh(v, 'status', '--porcelain')).toBe('?? n.md\n');
});

// Plan 6 Task 3: where the notes came from, in the message itself (Q7): one line per repo of the ticket with the head drover last
// committed or judged there, between the subject and the run line, which stays the last line.
test('vaultMessage names each source repo\'s head before its run line, at most 20, and commitPaths, droverCommit and a revert take that message', async () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(64);
  const msg = vaultMessage('S-1', 'after pr', 7, [{ repo: 'api', sha: A }, { repo: 'web_2', sha: B }]);
  expect(msg).toMatch(new RegExp(`^drover: S-1 notes \\(after pr\\)\\n\\ndrover-source: api ${A}\\ndrover-source: web_2 ${B}\\ndrover-run: S-1 7 [0-9a-f]{32}$`));
  const many = vaultMessage('S-1', 'outcome', 7, Array.from({ length: 25 }, (_, i) => ({ repo: `r${i}`, sha: A })));
  expect(many.split('\n').slice(2, -1)).toEqual([...Array.from({ length: 20 }, (_, i) => `drover-source: r${i} ${A}`), 'drover-source: and 5 more']);
  expect(many.split('\n').at(-1)).toMatch(/^drover-run: S-1 7 [0-9a-f]{32}$/);
  for (const source of [{ repo: 'a b', sha: A }, { repo: 'api\nx', sha: A }, { repo: '', sha: A }, { repo: 'api', sha: 'a'.repeat(39) }, { repo: 'api', sha: 'A'.repeat(40) }, { repo: 'api', sha: `${A}\n` }]) {
    expect(() => vaultMessage('S-1', 'outcome', 7, [source])).toThrow();
  }
  const v = tempVault();
  for (const [i, message] of [msg, many, MSG].entries()) { // and one an older daemon kept: no source line
    write(v, { [`n${i}.md`]: 'n' });
    const made = await realGit.commitPaths(at(v), [`n${i}.md`], message, 'main');
    if (!made.ok) throw new Error(made.output);
    expect(sh(v, 'log', '-1', '--format=%B')).toBe(`${message}\n\n`);
    expect(await realGit.droverCommit(at(v), made.sha)).toEqual({ parent: made.parent, message });
    expect((await realGit.commitsSince(at(v), made.parent))!.map(c => [c.message, c.drover])).toEqual([[message, true]]);
    const back = (await revert(at(v), made.sha, 'main'))!;
    expect(await realGit.droverCommit(at(v), back)).toEqual({ parent: made.sha, message: `Revert "${message.split('\n')[0]}"\n\n${message.split('\n').at(-1)}` });
  }
  write(v, { 'n.md': 'n' });
  const run = msg.split('\n').at(-1)!;
  const source = `drover-source: api ${A}`;
  for (const message of [`drover: S-1 notes (after pr)\n\n${run}\n${source}`, `drover: S-1 notes (after pr)\n\n${source}\n\n${run}`, `drover: S-1 notes (after pr)\n\n${source.slice(0, -1)}\n${run}`, `drover: S-1 notes (after pr)\n\n${source} x\n${run}`,
    `drover: S-1 notes (after pr)\n\n${`${source}\n`.repeat(21)}${run}`]) {
    expect(await realGit.commitPaths(at(v), ['n.md'], message, 'main')).toEqual({ ok: false, output: 'this is not a message drover commits with' });
  }
});

test('a commit or a revert that was made and cannot be read back says so, and nothing is put over it', async () => {
  const v = tempVault({ 'old.md': 'o0' });
  write(v, { 'old.md': 'o1', 'notes/new.md': 'n' });
  const noRange = 'case " $* " in *"..HEAD"*) exit 1;; esac'; // the look at what is new since the head fails
  expect(await withGit(noRange, () => realGit.commitPaths(at(v), ['notes/new.md', 'old.md'], MSG, 'main'))).toEqual({ ok: false, output: 'the commit was made, but could not be read back' });
  expect(sh(v, 'log', '-1', '--format=%an %s')).toBe('drover drover: S-1 notes (after pr)\n');
  expect(sh(v, 'status', '--porcelain')).toBe('');
  expect(await withGit(noRange, () => commitKeeper(GIT, { co: at(v), branch: 'main', dirty: [] }, MSG))).toBe('none');
  const made = sh(v, 'rev-parse', 'HEAD').trim();
  expect(await withGit(noRange, () => realGit.revertPaths(at(v), made, 'main'))).toEqual({ ok: false, output: 'the revert was made, but its commit could not be read back' });
  expect(sh(v, 'log', '-1', '--format=%an %s')).toBe('drover Revert "drover: S-1 notes (after pr)"\n');
  expect(sh(v, 'status', '--porcelain')).toBe(''); // as the revert left it: Keeper's text is not put back over it
  expect([read(v, 'old.md'), existsSync(join(v, 'notes/new.md'))]).toEqual(['o0', false]);
});

test('a file named HEAD is a hit: a git directory written as ordinary files is undone', async () => {
  const { v, start, r } = await seat(v => {
    write(v, { 'notes/project-x/HEAD': 'ref: refs/heads/main\n', 'notes/project-x/config': `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ${v}\n\tfsmonitor = /nowhere/program\n`, 'notes/project-x/readme.md': 'a note\n' });
    mkdirSync(join(v, 'notes/project-x/objects'));
    mkdirSync(join(v, 'notes/project-x/refs'));
  });
  expect(r.paths).toEqual(['notes/project-x/HEAD', 'notes/project-x/config', 'notes/project-x/readme.md']); // no `.git` anywhere: nothing refused it
  const what = 'a file named HEAD: a git directory may be forming';
  expect(await checkCommit(GIT, start.co, r)).toEqual([{ path: 'notes/project-x/HEAD', line: null, what }]);
  expect(await revert(start.co, r.sha, 'main')).toMatch(SHA);
  expect(['HEAD', 'config', 'readme.md'].map(f => existsSync(join(v, 'notes/project-x', f)))).toEqual([false, false, false]);
  expect(pathHits([{ path: 'HEAD', status: 'A' }, { path: 'a/b/head', status: 'M' }, { path: 'x/Head', status: 'A' }, { path: 'x/HEAD.md', status: 'A' }, { path: 'HEADS', status: 'A' }, { path: 'HEAD/x.md', status: 'A' }, { path: 'aHEAD', status: 'A' }], () => null))
    .toEqual(['HEAD', 'a/b/head', 'x/Head'].map(path => ({ path, line: null, what })));
});

test('what git status does not speak for joins the dirty set: a submodule with all in it, and files marked skip-worktree or assume-unchanged', async () => {
  const v = tempVault({ 'a.md': 'a0', 'b.md': 'b0', 'c.md': 'c0' });
  const quiet = ['-c', 'user.name=x', '-c', 'user.email=x@x'];
  mkdirSync(join(v, 'sub'));
  sh(join(v, 'sub'), 'init', '-q', '-b', 'main');
  write(v, { 'sub/x.md': 'x' });
  sh(join(v, 'sub'), 'add', '-A');
  sh(join(v, 'sub'), ...quiet, 'commit', '-q', '-m', 'x');
  sh(v, 'add', 'sub');
  sh(v, 'commit', '-q', '-m', 'the owner\'s own submodule');
  sh(v, 'update-index', '--skip-worktree', 'a.md');
  sh(v, 'update-index', '--assume-unchanged', 'b.md');
  write(v, { 'mine.md': 'x' });
  expect(await realGit.dirty(at(v))).toEqual(['mine.md']);
  expect(await realGit.unlisted(at(v))).toEqual(['a.md', 'b.md', 'sub/']);
  const start = await ready(v);
  expect(start.dirty).toEqual(['a.md', 'b.md', 'mine.md', 'sub/']);
  // Keeper writes all three kinds, and a note
  write(v, { 'a.md': 'a1', 'b.md': 'b1', 'sub/keeper.md': 'k', 'notes/new.md': 'n' });
  const entries = (): string[] => sh(v, 'ls-files', '-s', '-v').split('\n').filter(line => line !== '' && !line.endsWith('\tnotes/new.md'));
  const before = entries();
  expect(await commitKeeper(GIT, start, MSG)).toMatchObject({ paths: ['notes/new.md'] });
  expect(entries()).toEqual(before); // their entries and their marks are as they were
  expect([read(v, 'a.md'), read(v, 'b.md'), read(v, 'sub/keeper.md'), sh(v, 'show', 'HEAD:a.md'), sh(v, 'show', 'HEAD:b.md')]).toEqual(['a1', 'b1', 'k', 'a0', 'b0']);
  // and handed one of them all the same, the commit refuses it
  write(v, { 'notes/more.md': 'm' });
  const owners = { ok: false as const, output: 'one of the paths is its owner\'s: staged, or uncommitted before the seat' };
  for (const paths of [['notes/more.md', 'a.md'], ['sub/keeper.md'], ['mine.md']]) expect(await realGit.commitPaths(start.co, paths, MSG, 'main', start.dirty)).toEqual(owners);
  expect(sh(v, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=all')).toBe('?? mine.md\n?? notes/more.md\n');
  expect(await realGit.unlisted(at(tmp('vault-none-')))).toBeNull();
});

test('the marked entries count toward the bound on the dirty set', async () => {
  const v = tempVault(Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`t${i}.md`, 'x'])));
  sh(v, 'update-index', '--skip-worktree', ...Array.from({ length: 300 }, (_, i) => `t${i}.md`));
  for (let i = 0; i < 200; i++) writeFileSync(join(v, `n${i}.md`), 'x');
  expect((await ready(v)).dirty).toHaveLength(500);
  writeFileSync(join(v, 'one-more.md'), 'x');
  expect(await vaultReady(GIT, config(v))).toEqual({ skip: SKIP.tooDirty });
});

test('commitPaths never trusts its list: a path with something staged is the owner\'s, and so is one that was uncommitted before the seat', async () => {
  const v = tempVault(BASE);
  ownersWork(v);
  write(v, { 'staged.md': 's2 on disk', 'old.md': 'o1' });
  const before = state(v);
  const owners = { ok: false as const, output: 'one of the paths is its owner\'s: staged, or uncommitted before the seat' };
  expect(await realGit.commitPaths(at(v), ['old.md', 'staged.md'], MSG, 'main')).toEqual(owners);
  expect(await realGit.commitPaths(at(v), ['newstaged.md'], MSG, 'main')).toEqual(owners);
  expect(await realGit.commitPaths(at(v), ['old.md', 'modified.md'], MSG, 'main', OWNERS)).toEqual(owners);
  expect(state(v)).toBe(before);
  expect(sh(v, 'show', ':staged.md')).toBe('s1'); // what the owner staged is still what is staged
  expect(await realGit.commitPaths(at(v), ['old.md'], MSG, 'main', OWNERS)).toMatchObject({ ok: true });
});

test('the revert leaves the folders its notes lay in, the owner\'s empty ones among them', async () => {
  const { v, start, r } = await seat(v => write(v, { 'inbox/n.md': 'n\n', 'projects/x/deep/n.md': 'n\n' }), BASE, v => {
    mkdirSync(join(v, 'inbox'));
    mkdirSync(join(v, 'projects/x'), { recursive: true }); // the owner's own empty folders: a note app shows them
  });
  expect(await revert(start.co, r.sha, 'main')).toMatch(SHA);
  expect(['inbox', 'projects/x', 'projects/x/deep'].map(d => readdirSync(join(v, d)))).toEqual([[], ['deep'], []]);
});

test('under test a vault is used only under the fixed temp roots, whatever home and whatever temp directory the process believes it has', async () => {
  const base = tmp('vault-elsewhere-');
  const inTemp = join(base, 'home/papers/notes'); // under the machine's temp directory
  mkdirSync(inTemp, { recursive: true });
  sh(inTemp, 'init', '-q', '-b', 'main');
  write(inTemp, { 'AGENTS.md': TEST_AGENTS });
  sh(inTemp, 'add', '-A');
  sh(inTemp, '-c', 'user.name=o', '-c', 'user.email=o@x', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'commit', '-q', '-m', 'init');
  expect(await vaultReady(GIT, config(inTemp))).toMatchObject({ branch: 'main' });
  expect(vaultTempProblem(inTemp)).toBeNull();
  const saved = { TMPDIR: process.env.TMPDIR, NODE_ENV: process.env.NODE_ENV, DROVER_TEST: process.env.DROVER_TEST };
  undo.push(() => { for (const [k, val] of Object.entries(saved)) { if (val === undefined) delete process.env[k]; else process.env[k] = val; } });
  // A folder that stands for a vault outside every temp root; it does not exist and is only ever a string. `TMPDIR` is pointed right at
  // its parent: what the environment calls the temp directory counts for nothing unless it lies under one of the fixed roots.
  const stand = '/nonexistent-home/papers/notes';
  const root = writeTempProject({ vault: { path: stand } });
  undo.push(removeTempProjects);
  process.env.TMPDIR = '/nonexistent-home/papers';
  expect(tmpdir()).toBe('/nonexistent-home/papers');
  expect(vaultTempProblem(stand)).toBe(TEST_TEMP);
  expect(await vaultReady(GIT, config(stand))).toEqual({ skip: TEST_TEMP });
  process.env.TMPDIR = saved.TMPDIR; // (put back for the look at the file calls: the policy's own lookups walk the temp directory)
  if (saved.TMPDIR === undefined) delete process.env.TMPDIR;
  const names = ['lstatSync', 'statSync', 'realpathSync', 'readdirSync', 'openSync', 'existsSync', 'readlinkSync', 'readFileSync', 'accessSync'] as const;
  const spies = names.map(name => spyOn(fs, name));
  undo.push(() => spies.forEach(s => s.mockRestore()));
  expect(vaultTempProblem(stand)).toBe(TEST_TEMP);
  expect(await vaultReady(GIT, config(stand))).toEqual({ skip: TEST_TEMP });
  expect(() => loadProject(root)).toThrow(TEST_TEMP); // at load too, before anything asks where the path really leads
  expect(spies.flatMap(s => s.mock.calls.map(call => String(call[0]))).filter(path => path.startsWith('/nonexistent-home'))).toEqual([]); // refused on its spelling: no file call on it
  spies.forEach(s => s.mockRestore());
  expect(vaultTempProblem(inTemp)).toBeNull(); // the fixed roots hold whatever TMPDIR says
  expect(await vaultReady(GIT, config(inTemp))).toMatchObject({ branch: 'main' });
  process.env.TMPDIR = join(base, 'ostmp'); // a temp directory under a fixed root counts, as before
  expect(vaultTempProblem(join(base, 'ostmp', 'v'))).toBeNull();
  for (const path of ['/tmp/v', '/private/tmp/v', '/var/folders/zz/v', '/private/var/folders/zz/v']) expect([path, vaultTempProblem(path)]).toEqual([path, null]);
  for (const path of ['/tmp', '/var/folders', '/var/tmpx/v', '/tmp/../nonexistent-home/v', '/opt/v', '/var/v']) expect([path, vaultTempProblem(path)]).toEqual([path, TEST_TEMP]);
  symlinkSync(stand, join(base, 'link')); // spelled under a temp root, leading out of them
  expect(vaultTempProblem(join(base, 'link'))).toBe(TEST_TEMP);
  expect(await vaultReady(GIT, config(join(base, 'link')))).toEqual({ skip: TEST_TEMP });
  expect(vaultTempProblem(realVault())).toBe(TEST_VAULT); // the real one keeps its own text; a string, as ever
  mkdirSync(join(base, 'ostmp'));
  expect(() => tempVault({}, join(base, 'nothing-here'))).not.toThrow(); // a test vault is made under the temp directory, wherever under the fixed roots that is
  // with test mode off the rule is not there
  delete process.env.DROVER_TEST;
  process.env.NODE_ENV = 'production';
  expect(vaultTempProblem(stand)).toBeNull();
  expect(vaultTempProblem('/opt/v')).toBeNull();
});

test('the widened patterns find a prefixed or quoted key name and the common token prefixes, and still nothing in ordinary notes', () => {
  const A = (n: number): string => 'aB3xK9mQ2pL7vT5wZ8cD1fG4hJ6nR0sY'.repeat(4).slice(0, n);
  const found = (line: string): string[] => scanDiff(diffOf('n.md', line), ['n.md']).map(h => h.what);
  for (const line of [
    'DB_PASSWORD=correct-horse-battery', 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    `export OPENAI_API_KEY=${A(30)}`, `client_secret: ${A(30)}`, `access_token=${A(30)}`, `GITHUB_TOKEN=${A(30)}`, '"password": "correct-horse-battery"', `"apiKey": "${A(30)}"`, `'secret': '${A(30)}'`,
    'password: correct-horse-battery', `token: ${A(20)}`, `secret=${A(20)}`,
  ]) expect([line, found(line)]).toEqual([line, ['assigned secret']]);
  for (const [line, what] of [
    ['-----BEGIN PGP PRIVATE KEY BLOCK-----', 'private key'], [`sk_live_${A(24)}`, 'stripe key'], [`rk_live_${A(24)}`, 'stripe key'], [`AIza${A(35)}`, 'google api key'], [`glpat-${A(20)}`, 'gitlab token'],
    [`npm_${A(36)}`, 'npm token'], [`Authorization: Bearer ${A(40)}`, 'authorization header'], ['Authorization: Basic dXNlcjpodW50ZXIyaHVudGVyMg==', 'authorization header'], [`"authorization": "bearer ${A(40)}"`, 'authorization header'],
  ]) expect([line, found(line!)]).toEqual([line, [what]]);
  for (const line of [
    'We chose tokens over sessions. The secret is to keep the key path short.', 'password: see 1Password', 'The token_bucket: a rate limiter we wrote', 'Bearer tokens are sent in the Authorization header: see RFC 6750',
    'Basic troubleshooting and internationalization', 'secret-santa list: Anna, Ben', 'api keys: rotate them quarterly', 'the password policy = twelve characters or more', 'npm_config_cache and glpat are prefixes', 'A sk_live key is a Stripe key',
  ]) expect([line, found(line)]).toEqual([line, []]);
  // the new ones stay quick on text made against them
  const hostile = ['token_a'.repeat(40000), `password${'_a'.repeat(100000)}`, `Authorization:${' '.repeat(200000)}`, `"password"${' '.repeat(200000)}`, 'glpat-'.repeat(40000) + '!', 'npm_'.repeat(60000), 'sk_live_'.repeat(30000), 'AIza'.repeat(60000)];
  const started = performance.now();
  scanDiff(diffOf('n.md', hostile.join('\n')), ['n.md']);
  expect(performance.now() - started).toBeLessThan(10_000); // a generous bound: quadratic time on these lines would take minutes
});

// ---- Follow-ups of the re-review of fix round 1 (N1 to N9)

/** In the stand-in git: drover's settings and identity taken off, then `who` put on, in the vault. */
const asWho = (v: string, who: string): string => `env -u GIT_CONFIG_COUNT -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL ${who} "$real" -C '${v}'`;
/** Runs `then` once, right after drover's `commit --only` and before drover can look at what it made. */
const inGap = (then: string): string => {
  const mark = join(tmp('vault-mark-'), 'done');
  return `case " $* " in *" --only "*) [ -e '${mark}' ] || { : > '${mark}'; ${then}; };; esac`;
};

test('drover finds its own commit behind 25 commits of the owner\'s that landed in the same moment', async () => { // N1
  const v = tempVault({ 'old.md': 'o0' });
  const start = await ready(v);
  write(v, { 'notes/new.md': 'keeper note\n', 'owner-race.md': 'x\n' });
  const many = `i=0; while [ $i -lt 25 ]; do i=$((i+1)); echo $i > '${v}/owner-race.md'; ${asOwner(v)} add owner-race.md; ${asOwner(v)} commit -q -m "owner $i" --only owner-race.md; done`;
  const r = await withGit(inGap(many), () => commitKeeper(GIT, { ...start, dirty: [...start.dirty, 'owner-race.md'] }, MSG));
  expect(sh(v, 'rev-list', '--count', `${start.head}..HEAD`).trim()).toBe('26');
  expect(r).toEqual({ sha: sh(v, 'rev-parse', 'HEAD~25').trim(), parent: start.head, paths: ['notes/new.md'] });
});

test('a copy of drover\'s commit, with its author, committer and whole message, is not taken for the original', async () => { // N2
  const v = tempVault({ 'old.md': 'o0' });
  const start = await ready(v);
  write(v, { 'notes/new.md': 'keeper note\npassword: correct-horse-battery\n', 'owner-race.md': 'the owner\'s work\n' });
  const drover = 'GIT_AUTHOR_NAME=drover GIT_AUTHOR_EMAIL=drover@localhost GIT_COMMITTER_NAME=drover GIT_COMMITTER_EMAIL=drover@localhost';
  const copy = `msg=$("$real" -C '${v}' log -1 --format=%B); ${asOwner(v)} add owner-race.md; ${asWho(v, drover)} commit -q --cleanup=verbatim -m "$msg" --only owner-race.md`;
  const r = await withGit(inGap(copy), () => commitKeeper(GIT, { ...start, dirty: [...start.dirty, 'owner-race.md'] }, MSG));
  expect(sh(v, 'log', '-2', '--format=%an %cn %B')).toBe(`drover drover ${MSG}\n\ndrover drover ${MSG}\n\n`); // two that look alike
  expect(r).toEqual({ sha: sh(v, 'rev-parse', 'HEAD^').trim(), parent: start.head, paths: ['notes/new.md'] }); // the older one: a copy can only come after
  expect(await checkCommit(GIT, start.co, r as { sha: string; parent: string })).toEqual([{ path: 'notes/new.md', line: 2, what: 'assigned secret' }]);
});

test('the owner\'s log encoding does not keep drover from reading its commit back', async () => { // N3
  const v = tempVault({ 'old.md': 'o0' });
  sh(v, 'config', 'i18n.logOutputEncoding', 'UTF-16');
  const start = await ready(v);
  write(v, { 'notes/new.md': 'n\n' });
  const r = await commitKeeper(GIT, start, MSG);
  expect(r).toEqual({ sha: sh(v, 'rev-parse', 'HEAD').trim(), parent: start.head, paths: ['notes/new.md'] });
  expect(await realGit.droverCommit(start.co, (r as { sha: string }).sha)).toEqual({ parent: start.head, message: MSG });
});

test('a commit message that holds a record made to look like drover\'s does not make its commit drover\'s', async () => { // N3b
  const { v, start, r } = await seat();
  const forged = `a\x1fb\x1e${'1'.repeat(40)}\x1f${r.sha}\x1fdrover\x1fdrover@localhost\x1fdrover\x1fdrover@localhost\x1f${MSG}\x1e`;
  const file = join(tmp('vault-msg-'), 'm');
  writeFileSync(file, forged);
  write(v, { 'mine.md': 'forged' });
  sh(v, 'add', 'mine.md');
  sh(v, 'commit', '-q', '--cleanup=verbatim', '-F', file, '--only', 'mine.md');
  const sha = sh(v, 'rev-parse', 'HEAD').trim();
  expect(await realGit.droverCommit(start.co, sha)).toBeNull();
  expect(await realGit.revertPaths(start.co, sha, 'main')).toEqual({ ok: false, output: NOT_REVERTED });
  expect(await realGit.droverCommit(start.co, r.sha)).toEqual({ parent: start.head, message: MSG }); // the real one is still known
});

test('a .gitignore in the commit is a hit: what the vault ignores decides what the check sees', async () => { // N4
  const what = 'a .gitignore: what the vault ignores is its owner\'s to say';
  expect(pathHits([{ path: '.gitignore', status: 'M' }, { path: 'notes/q/.gitignore', status: 'A' }, { path: 'x/.GitIgnore', status: 'A' }, { path: 'x/.gitignore.md', status: 'A' }, { path: '.gitignore/x.md', status: 'A' }, { path: 'a.gitignore', status: 'A' }], () => null))
    .toEqual([...['.gitignore', 'notes/q/.gitignore', 'x/.GitIgnore'].map(path => ({ path, line: null, what })),
      ...['x/.gitignore.md', '.gitignore/x.md'].map(path => ({ path, line: null, what: 'a dot path: Keeper writes notes only' }))]); // (final fix wave, V-I3: any dot path is a hit; a name that only ends in `.gitignore` is none)
  const { start, r } = await seat(v => write(v, { 'notes/q/.gitignore': 'HEAD\nconfig\n', 'notes/q/HEAD': 'ref: refs/heads/main\n', 'notes/q/readme.md': 'a note\n' }));
  expect(r.paths).toEqual(['notes/q/.gitignore', 'notes/q/readme.md']); // the HEAD file is hidden from the commit
  expect(await checkCommit(GIT, start.co, r)).toEqual([{ path: 'notes/q/.gitignore', line: null, what }]);
});

test('a prefixed name hits only with an ending a secret\'s name has, and never when its value plainly points elsewhere', () => { // N6
  const found = (line: string): string[] => scanDiff(diffOf('n.md', line), ['n.md']).map(h => h.what);
  for (const line of [
    'api_key: process.env.OPENAI_API_KEY', 'token=${GITHUB_TOKEN}', 'token_count = estimateTokens(prompt)', 'password_hash: bcrypt(password, 12)', 'secret_name: prod/db/credentials',
    'private_key_path = ~/.ssh/id_ed25519', 'token_endpoint: https://auth.example.com/oauth/token', 'api-key-rotation: every-90-days-by-ops',
    'password: $DB_PASSWORD_FROM_ENV', 'secret = os.environ["APP_SECRET_NAME"]', 'private_key: /etc/ssl/private/server.pem', 'token: ./secrets/token-file.txt', 'api_key = ../shared/keys/api.txt',
    'password: hashPassword(input)', 'token: https://example.com/token/endpoint', 'DB_PASSWORD=${DB_PASSWORD_VALUE}', 'client_secret: config.get("client_secret")',
  ]) expect([line, found(line)]).toEqual([line, []]);
  for (const line of [
    'DB_PASSWORD=hunter2hunter2', 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'client_secret: aB3xK9mQ2pL7vT5wZ8cD', 'secret_key = aB3xK9mQ2pL7vT5wZ8cD', 'api_token: aB3xK9mQ2pL7vT5wZ8cD',
    'token_secret=aB3xK9mQ2pL7vT5wZ8cD', 'private-key-password: aB3xK9mQ2pL7vT5wZ8cD', 'password: <ask-the-owner>',
  ]) expect([line, found(line)]).toEqual([line, ['assigned secret']]);
  expect(found('db: postgres://app:hunter2hunter2@db.internal/shop')).toEqual(['url with a password']); // a URL with a password is still its own hit
  const hostile = [`password${'_key'.repeat(100000)}`, `token: ${'a('.repeat(100000)}`, `secret=${'a.'.repeat(100000)}(`, `"api_key"${' '.repeat(200000)}`];
  const started = performance.now();
  scanDiff(diffOf('n.md', hostile.join('\n')), ['n.md']);
  expect(performance.now() - started).toBeLessThan(10_000);
});

test('a sparse checkout with more than 500 paths left out has its own skip text', async () => { // N9
  const v = tempVault(Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`big/t${i}.md`, 'x'])));
  sh(v, 'sparse-checkout', 'set', 'notes');
  expect(existsSync(join(v, 'big'))).toBe(false);
  expect(SKIP.sparse).toBe('the vault is a sparse checkout with more than 500 paths left out or uncommitted');
  expect(await vaultReady(GIT, config(v))).toEqual({ skip: SKIP.sparse });
});

test('droverCommit answers only for the commit it was asked about: a record of another commit, were git to print one, is not taken', async () => { // fix round 1, M6 (N3b's second half)
  const { v, start, r } = await seat();
  write(v, { 'mine.md': 'the owner\'s own commit\n' });
  sh(v, 'add', 'mine.md');
  sh(v, 'commit', '-q', '-m', 'owner', '--only', 'mine.md');
  const owners = sh(v, 'rev-parse', 'HEAD').trim();
  expect(await realGit.droverCommit(start.co, owners)).toBeNull();
  // A stand-in git that answers a question about the owner's commit with the record of drover's.
  const bin = tmp('vault-bin-');
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nfor a in "$@"; do [ "$a" = '${owners}' ] && a='${r.sha}'; set -- "$@" "$a"; shift; done\nexec '${Bun.which('git')}' "$@"\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    expect(await realGit.droverCommit(start.co, owners)).toBeNull();
    expect(await realGit.droverCommit(start.co, r.sha)).toEqual({ parent: start.head, message: MSG });
  } finally {
    process.env.PATH = path;
  }
});

// ---- The final fix wave of plan 5

test('a path with a dot-prefixed part is a hit wherever it lies: notes do not live there', async () => { // V-I3
  const what = 'a dot path: Keeper writes notes only';
  const dots = ['.github/workflows/leak.yml', '.obsidian/plugins/x/main.js', '.vscode/tasks.json', 'notes/.hidden.md', 'a/.b/c.md', '.husky/pre-commit'];
  expect(pathHits([...dots, 'notes/a.b.md', 'notes/v1..2.md'].map(path => ({ path, status: 'A' as const })), () => null)).toEqual(dots.map(path => ({ path, line: null, what })));
  const { start, r } = await seat(v => write(v, { '.github/workflows/leak.yml': 'on: push\n', 'notes/a.md': 'a note\n' }));
  expect(await checkCommit(GIT, start.co, r)).toEqual([{ path: '.github/workflows/leak.yml', line: null, what }]);
});

test('a secret pattern in a file\'s name is a hit, as one in its text is', async () => { // V-M9
  const path = 'notes/ghp_abcdefghijklmnopqrstuvwxyz0123456789.md';
  expect(pathHits([{ path, status: 'A' }, { path: 'notes/ok.md', status: 'A' }], () => null)).toEqual([{ path, line: null, what: 'github token in the file\'s name' }]);
  const { start, r } = await seat(v => write(v, { [path]: 'a note\n' }));
  expect(await checkCommit(GIT, start.co, r)).toEqual([{ path, line: null, what: 'github token in the file\'s name' }]);
});

test.each<[string, (v: string) => unknown]>([
  ['an include of a file in the vault', v => { write(v, { 'shared.gitconfig': '[core]\n\tabbrev = 12\n' }); sh(v, 'config', 'include.path', '../shared.gitconfig'); }],
  ['an include of a file in the vault that is not there yet', v => sh(v, 'config', 'include.path', join(v, 'later.gitconfig'))],
  ['a conditional include of a file in the vault', v => sh(v, 'config', 'includeIf.gitdir:/nowhere/.path', join(v, 'tools/x.gitconfig'))],
])('a vault whose git config has %s is skipped: Keeper could write what your own git then reads', async (_n, spoil) => { // V-I3
  const v = tempVault();
  spoil(v);
  expect(SKIP.included).toBe('the vault\'s git config includes a file inside the vault');
  expect(await vaultReady(GIT, config(v))).toEqual({ skip: SKIP.included });
});

test('an include of a file outside the vault, or inside its .git, is no reason to skip', async () => { // V-I3
  const v = tempVault();
  const out = join(tmp('inc-'), 'x.gitconfig');
  writeFileSync(out, '[core]\n\tabbrev = 12\n');
  sh(v, 'config', 'include.path', out);
  sh(v, 'config', '--add', 'include.path', 'extra.config'); // beside .git/config
  expect(await vaultReady(GIT, config(v))).toMatchObject({ branch: 'main' });
});

// ---- The last touch of plan 5: V-I4 narrowed. A filter is asked about per path, right before the commit, with `git check-attr`.

const ROT = '/usr/bin/tr a-z n-za-m';
const FILTERED = 'a git filter applies to these paths, and drover does not run filters';
/** A ready vault (`files` committed by its owner, then `setUp`), Keeper's note written, and what `commitKeeper` answers. */
async function filteredSeat(files: Record<string, string>, setUp: (v: string) => void, note = 'notes/a.md') {
  const v = tempVault(files);
  setUp(v);
  const start = await vaultReady(GIT, { ...config(v), trustedGitPrograms: [ROT, '/usr/bin/true'] } as ProjectConfig);
  if ('skip' in start) throw new Error(`the vault was skipped: ${start.skip}`);
  write(v, { [note]: 'keeper text\n' });
  return { v, r: await commitKeeper(GIT, start, MSG) };
}
const crypt = (v: string): void => void (sh(v, 'config', 'filter.crypt.clean', ROT), sh(v, 'config', 'filter.crypt.smudge', ROT));

test('a filter driver in the config that no attribute gives to the notes is no reason to skip, and Keeper\'s note is committed as written', async () => { // a global `git lfs install`
  const { v, r } = await filteredSeat({}, v => {
    for (const [k, value] of [['clean', 'git-lfs clean -- %f'], ['smudge', 'git-lfs smudge -- %f'], ['process', 'git-lfs filter-process'], ['required', 'true']]) sh(v, 'config', `filter.lfs.${k}`, value!);
  });
  expect(r).toMatchObject({ paths: ['notes/a.md'] });
  expect(sh(v, 'show', 'HEAD:notes/a.md')).toBe('keeper text\n');
  expect(sh(v, 'status', '--porcelain')).toBe('');
});

test.each<[string, Record<string, string>, (v: string) => void]>([
  ['a .gitattributes of the vault', { '.gitattributes': 'notes/*.md filter=crypt\n' }, crypt],
  ['the repository\'s info/attributes', {}, v => { crypt(v); mkdirSync(join(v, '.git/info'), { recursive: true }); writeFileSync(join(v, '.git/info/attributes'), 'notes/*.md filter=crypt\n'); }],
  ['a core.attributesFile outside the vault', {}, v => { crypt(v); const f = join(tmp('attrs-'), 'attributes'); writeFileSync(f, 'notes/*.md filter=crypt\n'); sh(v, 'config', 'core.attributesFile', f); }],
  ['a driver that has a process and no clean', { '.gitattributes': 'notes/*.md filter=p\n' }, v => sh(v, 'config', 'filter.p.process', '/usr/bin/true')],
  ['a driver the config does not even define', { '.gitattributes': 'notes/*.md filter=nowhere\n' }, () => {}],
  ['a driver named unset, which check-attr prints like no filter,', { '.gitattributes': 'notes/*.md filter=unset\n' }, v => sh(v, 'config', 'filter.unset.clean', ROT)],
  ['a driver named unspecified', { '.gitattributes': 'notes/*.md filter=unspecified\n' }, v => sh(v, 'config', 'filter.unspecified.process', '/usr/bin/true')],
])('a note that %s gives a filter is not committed: the whole commit is refused, with nothing staged', async (_n, files, setUp) => {
  const { v, r } = await filteredSeat(files, setUp);
  write(v, { 'plain.txt': 'beside it, with no filter\n' }); // refused whole, never partly
  const again = await commitKeeper(GIT, { co: at(v), branch: 'main', dirty: [] }, MSG);
  expect(r).toEqual({ failed: FILTERED });
  expect(again).toEqual({ failed: FILTERED });
  expect(sh(v, 'rev-list', '--count', 'HEAD').trim()).toBe('1');
  expect(staged(v)).toBe('');
  expect(sh(v, 'status', '--porcelain')).toBe('?? notes/\n?? plain.txt\n');
});

test('a nested .gitattributes of the owner\'s that unsets the filter for notes/ lets the note be committed', async () => {
  const { v, r } = await filteredSeat({ '.gitattributes': '*.md filter=crypt\n', 'notes/.gitattributes': '*.md -filter\n' }, crypt);
  expect(r).toMatchObject({ paths: ['notes/a.md'] });
  expect(sh(v, 'show', 'HEAD:notes/a.md')).toBe('keeper text\n');
});

test('a commit whose paths hold a .gitattributes is refused whole: it could switch a filter off for the notes beside it', async () => { // the state built by hand: Keeper is denied the name in three layers
  const v = tempVault({ '.gitattributes': 'notes/*.md filter=crypt\n' });
  crypt(v);
  write(v, { 'notes/.gitattributes': '*.md -filter\n', 'notes/a.md': 'keeper text\n' });
  for (const paths of [['notes/.gitattributes', 'notes/a.md'], ['notes/a.md', 'notes/.gitattributes']]) {
    expect(await realGit.commitPaths(at(v), paths, MSG, 'main')).toEqual({ ok: false, output: 'a .gitattributes is among these paths: it decides which filters apply to the others' });
  }
  write(v, { 'x/.GitAttributes': 'x\n' });
  expect(await realGit.commitPaths(at(v), ['x/.GitAttributes'], MSG, 'main')).toMatchObject({ ok: false, output: expect.stringContaining('.gitattributes') });
  expect(sh(v, 'rev-list', '--count', 'HEAD').trim()).toBe('1');
  expect(staged(v)).toBe('');
});

test('when git cannot say which attributes apply, nothing is committed', async () => { // fail closed
  const v = tempVault();
  write(v, { 'notes/a.md': 'keeper text\n' });
  const failing = 'case " $* " in *" check-attr "*) code=1 ;; esac';
  expect(await withGit(failing, () => realGit.commitPaths(at(v), ['notes/a.md'], MSG, 'main'))).toEqual({ ok: false, output: 'git could not say whether a filter applies to these paths' });
  expect(sh(v, 'rev-list', '--count', 'HEAD').trim()).toBe('1');
  expect(staged(v)).toBe('');
});

test.each<[string, (v: string) => unknown]>([
  ['core.attributesFile', v => sh(v, 'config', 'core.attributesFile', join(v, 'my.attributes'))],
  ['core.attributesFile, relative', v => sh(v, 'config', 'core.attributesFile', 'shared/attributes')],
  ['core.excludesFile', v => { write(v, { 'my.ignore': 'x\n' }); sh(v, 'config', 'core.excludesFile', join(v, 'my.ignore')); }],
])('a vault whose git config names a %s inside the vault is skipped: Keeper could write it', async (_n, spoil) => { // V-N2, and condition 5
  const v = tempVault();
  spoil(v);
  expect(SKIP.named).toBe('the vault\'s git config names an attributes or excludes file inside the vault');
  expect(await vaultReady(GIT, config(v))).toEqual({ skip: SKIP.named });
});

test('an attributes or excludes file outside the vault, or inside its .git, is no reason to skip', async () => {
  const v = tempVault();
  sh(v, 'config', 'core.attributesFile', join(tmp('attrs-'), 'attributes'));
  sh(v, 'config', 'core.excludesFile', join(v, '.git/info/my-exclude'));
  expect(await vaultReady(GIT, config(v))).toMatchObject({ branch: 'main' });
});
