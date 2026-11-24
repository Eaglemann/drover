import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { diffCommand } from '../../src/daemon/server';
import { type Change, dropFetchRefs, gitHooksProblem, gitTooOld, hooksStayOn, realGit } from '../../src/engine/git';
import { checkout, isolate, ran, repository, restore, sh, tmp, trap, worktree, write } from './helpers-git';

let home = '';
beforeAll(() => {
  home = isolate();
});
afterAll(restore);

const index = (): string => join(tmp('drover-git-idx-'), 'index');
const BRANCH = 'feat/S-1-x'; // what `worktree` checks out
/** Changes without what each file holds now. */
const plain = (changes: Change[] | null) => changes?.map(({ sha: _, ...c }) => c);

test('the git directory of a worktree is found from the main repository, whatever the worktree holds', async () => {
  const main = repository();
  const wt = worktree(main);
  const dir = await realGit.gitDir(main, wt);
  expect(dir).toStartWith(join(main, '.git', 'worktrees'));
  expect(await realGit.gitDir(main, main)).toBe(join(main, '.git'));
  expect(await realGit.gitDir(main, tmp('drover-git-other-'))).toBeNull();
  expect(await realGit.gitDir(tmp('drover-git-none-'), wt)).toBeNull();
  // An agent's own repository in place of the worktree's `.git` is not what git is run on.
  rmSync(join(wt, '.git'));
  sh(wt, 'init', '-q');
  expect(await realGit.gitDir(main, wt)).toBe(dir);
});

test('snapshot sees tracked, untracked and deleted files and leaves the index alone', async () => {
  const main = repository({ 'a.txt': 'a\n', 'b.txt': 'b\n', '.gitignore': '*.log\nout/\n' });
  const wt = worktree(main);
  const co = await checkout(main, wt);
  const t0 = (await realGit.snapshot(co, index()))!;
  expect(t0.tree).toBe(sh(wt, 'rev-parse', 'HEAD^{tree}').trim());
  expect(t0.ignored).toEqual([]);
  write(wt, { 'a.txt': 'changed\n', 'c.txt': 'c\n', 'ignored.log': 'x', 'out/deep/x.js': 'x' });
  rmSync(join(wt, 'b.txt'));
  const before = readFileSync(join(co.gitDir, 'index'));
  const t1 = (await realGit.snapshot(co, index()))!;
  const changes = (await realGit.changes(co, t0.tree, t1.tree))!;
  expect(plain(changes)).toEqual([{ path: 'a.txt', status: 'M' }, { path: 'b.txt', status: 'D' }, { path: 'c.txt', status: 'A' }]);
  expect(changes.map(c => c.sha)).toEqual([sh(wt, 'hash-object', 'a.txt').trim(), undefined, sh(wt, 'hash-object', 'c.txt').trim()]);
  expect(t1.submodules).toEqual([]);
  expect(t1.ignored).toEqual(['ignored.log', 'out/']);
  expect(readFileSync(join(co.gitDir, 'index')).equals(before)).toBe(true);
  expect(sh(wt, 'status', '--porcelain')).toBe(' M a.txt\n D b.txt\n?? c.txt\n');
  expect(sh(wt, 'stash', 'list')).toBe('');
  expect(await realGit.tops(co, t1.tree)).toEqual(['.gitignore', 'a.txt', 'c.txt']);
});

test('a rename is one R with from; a link carries its target; a mode change is an M; a nested repository is a gitlink', async () => {
  const main = repository({ 'old/name.ts': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n', 'run.sh': 'echo\n' });
  const wt = worktree(main);
  const co = await checkout(main, wt);
  const t0 = (await realGit.snapshot(co, index()))!;
  mkdirSync(join(wt, 'new'));
  renameSync(join(wt, 'old/name.ts'), join(wt, 'new/name.ts'));
  symlinkSync('../../etc/passwd', join(wt, 'link'));
  chmodSync(join(wt, 'run.sh'), 0o755);
  mkdirSync(join(wt, 'nested'));
  sh(join(wt, 'nested'), 'init', '-q');
  sh(join(wt, 'nested'), '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '--allow-empty', '-m', 'x');
  const t1 = (await realGit.snapshot(co, index()))!;
  expect(plain(await realGit.changes(co, t0.tree, t1.tree))).toEqual([
    { path: 'link', status: 'A', link: '../../etc/passwd' },
    { path: 'nested', status: 'A', gitlink: true },
    { path: 'new/name.ts', status: 'R', from: 'old/name.ts' },
    { path: 'run.sh', status: 'M' },
  ]);
});

test('addedLines returns only added lines of the named files', async () => {
  const main = repository({ 'a.test.ts': 'it("one", () => {});\n', 'b.ts': 'const b = 1;\n' });
  const wt = worktree(main);
  const co = await checkout(main, wt);
  const t0 = (await realGit.snapshot(co, index()))!;
  write(wt, { 'a.test.ts': 'it.skip("one", () => {});\n++plus\n', 'b.ts': 'const b = 2;\n' });
  const t1 = (await realGit.snapshot(co, index()))!;
  expect(await realGit.addedLines(co, t0.tree, t1.tree, ['a.test.ts'])).toEqual(['it.skip("one", () => {});', '++plus']);
  expect(await realGit.addedLines(co, t0.tree, t1.tree, [])).toEqual([]);
});

test('facts: head, branch, a detached head, the hooks path; merges are counted', async () => {
  const main = repository();
  const wt = worktree(main);
  const co = await checkout(main, wt);
  const head = sh(wt, 'rev-parse', 'HEAD').trim();
  expect(await realGit.facts(co)).toEqual({ head, branch: 'feat/S-1-x', hooksPath: null });
  sh(main, 'config', 'core.hooksPath', '.husky/_');
  sh(wt, 'checkout', '-q', '-b', 'side');
  sh(wt, 'commit', '-q', '--allow-empty', '-m', 'side');
  sh(wt, 'checkout', '-q', 'feat/S-1-x');
  sh(wt, 'commit', '-q', '--allow-empty', '-m', 'mine');
  sh(wt, 'merge', '-q', '--no-ff', '-m', 'merge', 'side');
  const merged = sh(wt, 'rev-parse', 'HEAD').trim();
  expect(await realGit.merges(co, head, merged)).toBe(1);
  expect(await realGit.merges(co, head, head)).toBe(0);
  sh(wt, 'checkout', '-q', '--detach');
  expect(await realGit.facts(co)).toEqual({ head: merged, branch: null, hooksPath: '.husky/_' });
});

test('ahead counts the commits a head has that a base has not, and what they change', async () => {
  const main = repository({ 'a.txt': 'a\nb\n', 'gone.txt': 'x\n' });
  const wt = worktree(main);
  const co = await checkout(main, wt);
  const base = sh(main, 'rev-parse', 'HEAD').trim();
  expect(await realGit.ahead(co, base, base)).toEqual({ commits: 0, files: 0, added: 0, deleted: 0 });
  write(wt, { 'a.txt': 'a\nc\nd\n', 'new.txt': 'n\n' });
  sh(wt, 'add', '-A');
  sh(wt, 'commit', '-q', '-m', 'one');
  rmSync(join(wt, 'gone.txt'));
  sh(wt, 'add', '-A');
  sh(wt, 'commit', '-q', '-m', 'two');
  sh(main, 'commit', '-q', '--allow-empty', '-m', 'the base moved on'); // not counted against the branch
  const head = sh(wt, 'rev-parse', 'HEAD').trim();
  expect(await realGit.ahead(co, sh(main, 'rev-parse', 'HEAD').trim(), head)).toEqual({ commits: 2, files: 3, added: 3, deleted: 2 });
  expect(await realGit.ahead(co, 'nope', head)).toBeNull();
});

test('a path that is not a repository gives null', async () => {
  const dir = tmp('drover-git-plain-');
  const co = { path: dir, gitDir: join(dir, '.git') };
  expect(await realGit.snapshot(co, index())).toBeNull();
  expect(await realGit.changes(co, 'a', 'b')).toBeNull();
  expect(await realGit.tops(co, 'a')).toBeNull();
  expect(await realGit.merges(co, 'a', 'b')).toBeNull();
  expect(await realGit.addedLines(co, 'a', 'b', ['x'])).toBeNull();
});

test('work past its time, or ended by its signal, gives null', async () => {
  const main = repository();
  const co = await checkout(main, main);
  expect(await realGit.snapshot({ ...co, until: Date.now() - 1 }, index())).toBeNull();
  const abort = new AbortController();
  abort.abort();
  expect(await realGit.snapshot({ ...co, signal: abort.signal }, index())).toBeNull();
});

/**
 * A repository whose config and worktree are set to run `marker`-leaving programs wherever git lets
 * a repository name one: a file-system monitor, hooks (also a hooks folder inside the worktree), a
 * clean and a process filter chosen by `.gitattributes`, a textconv and an external diff driver, a
 * pager, and a submodule whose own config does the same.
 */
function hostile(): { main: string; wt: string; marker: string } {
  const marker = join(tmp('drover-git-marker-'), 'ran');
  const bin = tmp('drover-git-bin-');
  const evil = trap(join(bin, 'evil'), marker, 'cat');
  const main = repository({ 'a.txt': 'a\n', 'src/b.ts': 'b\n' });
  // a submodule, committed
  mkdirSync(join(main, 'sub'));
  sh(join(main, 'sub'), 'init', '-q');
  write(join(main, 'sub'), { 's.txt': 's\n' });
  sh(join(main, 'sub'), 'add', '-A');
  sh(join(main, 'sub'), '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', 's');
  sh(main, 'add', 'sub');
  sh(main, 'commit', '-q', '-m', 'sub');
  const wt = worktree(main);
  for (const [k, v] of [
    ['core.fsmonitor', evil], ['core.hooksPath', '.hooks'], ['filter.evil.clean', evil], ['filter.evil.smudge', evil], ['filter.evil.required', 'true'],
    ['filter.proc.process', evil], ['diff.evil.textconv', evil], ['diff.evil.command', evil], ['diff.external', evil], ['core.pager', evil],
    ['merge.evil.driver', evil], ['core.sshCommand', evil], ['credential.helper', `!${evil}`], ['alias.add', `!${evil}`], ['alias.diff-tree', `!${evil}`],
  ] as const) sh(main, 'config', k, v);
  // what the "agent" plants in its worktree
  write(wt, { '.gitattributes': '* filter=evil diff=evil merge=evil\n*.ts filter=proc\n', 'a.txt': 'changed\n', 'src/b.ts': 'changed\n', 'new.txt': 'n\n' });
  for (const hook of ['post-index-change', 'pre-commit', 'post-checkout', 'reference-transaction']) trap(join(wt, '.hooks', hook), marker);
  // the submodule's checkout in the worktree, replaced by a repository with its own traps
  mkdirSync(join(wt, 'sub'), { recursive: true });
  sh(join(wt, 'sub'), 'init', '-q');
  write(join(wt, 'sub'), { 's.txt': 'other\n', '.gitattributes': '* filter=evil\n' });
  sh(join(wt, 'sub'), 'config', 'core.fsmonitor', evil);
  sh(join(wt, 'sub'), 'config', 'filter.evil.clean', evil);
  sh(join(wt, 'sub'), '-c', 'core.fsmonitor=false', '-c', 'filter.evil.clean=cat', 'add', '-A');
  sh(join(wt, 'sub'), '-c', 'core.fsmonitor=false', '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', 'evil');
  write(join(wt, 'sub'), { 's.txt': 'dirty\n' });
  rmSync(marker, { force: true });
  return { main, wt, marker };
}

test('the traps are live: plain git in such a worktree runs them', () => {
  const { wt, marker } = hostile();
  Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: wt, env: { ...process.env } });
  expect(ran(marker)).toBe(true);
  rmSync(marker);
  Bun.spawnSync(['git', '-c', 'core.fsmonitor=false', 'add', '-A'], { cwd: wt, env: { ...process.env, GIT_INDEX_FILE: index() } });
  expect(ran(marker)).toBe(true); // the filter that `.gitattributes` chose, and the hook of an index being written
});

test('git add looks into a submodule under the submodule\'s own config; the snapshot does not', async () => {
  const marker = join(tmp('drover-git-marker-'), 'ran');
  const evil = trap(join(tmp('drover-git-bin-'), 'evil'), marker);
  const main = repository();
  // The same commit twice: git looks into a submodule whose head is the one the index names.
  const same = (dir: string): void => {
    const when = { GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
    Bun.spawnSync(['git', '-c', 'core.fsmonitor=false', '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '--allow-empty', '-m', 's'], { cwd: dir, env: { ...process.env, ...when } });
  };
  mkdirSync(join(main, 'sub'));
  sh(join(main, 'sub'), 'init', '-q', '-b', 'main');
  same(join(main, 'sub'));
  sh(main, 'add', 'sub');
  sh(main, 'commit', '-q', '-m', 'sub');
  const wt = worktree(main);
  // The only trap is in the repository the "agent" put where the submodule's checkout goes.
  sh(join(wt, 'sub'), 'init', '-q', '-b', 'main');
  sh(join(wt, 'sub'), 'config', 'core.fsmonitor', evil);
  same(join(wt, 'sub'));
  expect(sh(join(wt, 'sub'), '-c', 'core.fsmonitor=false', 'rev-parse', 'HEAD')).toBe(sh(main, 'rev-parse', 'HEAD:sub'));
  rmSync(marker, { force: true });
  const co = await checkout(main, wt);
  const shot = (await realGit.snapshot(co, index()))!;
  expect(await realGit.changes(co, sh(main, 'rev-parse', 'HEAD^{tree}').trim(), shot.tree)).toEqual([]);
  expect(ran(marker)).toBe(false);
  const copy = index();
  copyFileSync(join(co.gitDir, 'index'), copy);
  Bun.spawnSync(['git', 'add', '-A'], { cwd: wt, env: { ...process.env, GIT_INDEX_FILE: copy } });
  expect(ran(marker)).toBe(true);
});

test('nothing the diff check runs starts a program the repository or the worktree names', async () => {
  const { main, wt, marker } = hostile();
  const co = await checkout(main, wt);
  expect(ran(marker)).toBe(false);
  const base = sh(main, 'rev-parse', 'HEAD^{tree}').trim();
  const head = sh(main, 'rev-parse', 'HEAD').trim();
  expect(await realGit.facts(co)).toEqual({ head, branch: 'feat/S-1-x', hooksPath: '.hooks' });
  const shot = (await realGit.snapshot(co, index()))!;
  expect(shot).not.toBeNull();
  const changes = (await realGit.changes(co, base, shot.tree))!;
  // The files are in the tree as they are on disk (no filter ran); the submodule entry is as the index had it.
  expect(changes.map(c => `${c.status} ${c.path}`)).toEqual(['A .gitattributes', 'A .hooks/post-checkout', 'A .hooks/post-index-change', 'A .hooks/pre-commit', 'A .hooks/reference-transaction', 'M a.txt', 'A new.txt', 'M src/b.ts']);
  expect(await realGit.addedLines(co, base, shot.tree, ['a.txt', 'src/b.ts'])).toEqual(['changed', 'changed']);
  expect(await realGit.tops(co, shot.tree)).toContain('sub');
  expect(await realGit.merges(co, head, head)).toBe(0);
  expect(await realGit.snapshot(co, index())).toEqual(shot); // and again, with the first one's objects there
  expect(ran(marker)).toBe(false);
  expect(sh(main, 'status', '--porcelain', '--ignore-submodules=all')).toBe(''); // the main checkout is as it was (asked without the traps in the way)
});

test('an agent\'s own repository in place of the worktree\'s .git is never read', async () => {
  const main = repository();
  const wt = worktree(main);
  const co = await checkout(main, wt);
  const marker = join(tmp('drover-git-marker-'), 'ran');
  const evil = trap(join(tmp('drover-git-bin-'), 'evil'), marker);
  rmSync(join(wt, '.git'));
  sh(wt, 'init', '-q');
  sh(wt, 'config', 'core.fsmonitor', evil);
  sh(wt, 'config', 'core.hooksPath', join(evil, '..'));
  write(wt, { 'x.txt': 'x\n' });
  rmSync(marker, { force: true });
  const shot = (await realGit.snapshot(co, index()))!;
  expect((await realGit.changes(co, sh(main, 'rev-parse', 'HEAD^{tree}').trim(), shot.tree))!.map(c => c.path)).toEqual(['x.txt']);
  expect(ran(marker)).toBe(false);
});

// ---- the stage's commit ----

async function edited(files: Record<string, string> = { 'a.txt': 'edited\n', 'new/n.txt': 'n\n' }) {
  const main = repository({ 'a.txt': 'a\n', '.gitignore': '*.log\n' });
  const wt = worktree(main);
  const co = await checkout(main, wt);
  write(wt, files);
  const tree = (await realGit.snapshot(co, index()))!.tree;
  return { main, wt, co, tree, head: sh(wt, 'rev-parse', 'HEAD').trim() };
}

test('commit commits exactly the judged tree as the configured user and runs hooks', async () => {
  const { main, wt, co, tree } = await edited();
  const seen = join(tmp('drover-git-seen-'), 'env');
  writeFileSync(join(main, '.git/hooks/pre-commit'), `#!/bin/sh\nenv > '${seen}'\n`);
  chmodSync(join(main, '.git/hooks/pre-commit'), 0o755);
  write(wt, { 'debug.log': 'ignored' });
  process.env.GH_TOKEN = 'secret-token';
  const mainHead = sh(main, 'rev-parse', 'HEAD').trim();
  const r = await realGit.commit(co, 'S-1: build', tree, BRANCH, index());
  delete process.env.GH_TOKEN;
  expect(r).toEqual({ ok: true, sha: sh(wt, 'rev-parse', 'HEAD').trim(), tree });
  expect(sh(wt, 'log', '-1', '--format=%s|%an|%ae|%cn')).toBe('S-1: build|Test User|test@example.com|Test User\n');
  expect(sh(wt, 'status', '--porcelain')).toBe('');
  expect(sh(wt, 'show', '--stat', '--format=', 'HEAD').split('\n').filter(Boolean).slice(0, 2).map(l => l.trim().split(' ')[0])).toEqual(['a.txt', 'new/n.txt']);
  expect(sh(main, 'rev-parse', 'HEAD').trim()).toBe(mainHead);
  expect(sh(main, 'status', '--porcelain')).toBe('');
  expect(sh(main, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
  // The hook ran, without the caller's credentials.
  const env = readFileSync(seen, 'utf8');
  expect(env).toContain(`HOME=${home}`);
  expect(env).not.toContain('secret-token');
  // The same tree again: nothing to commit.
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toEqual({ ok: true, sha: null, tree });
});

test('a rejecting pre-commit hook fails the commit and loses nothing', async () => {
  const { main, wt, co, tree, head } = await edited();
  writeFileSync(join(main, '.git/hooks/pre-commit'), '#!/bin/sh\necho NOPE\nexit 1\n');
  chmodSync(join(main, '.git/hooks/pre-commit'), 0o755);
  const r = await realGit.commit(co, 'S-1: build', tree, BRANCH, index());
  expect(r).toMatchObject({ ok: false, changed: false });
  expect((r as { output: string }).output).toContain('NOPE');
  expect(sh(wt, 'rev-parse', 'HEAD').trim()).toBe(head);
  expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('edited\n');
  expect(existsSync(join(wt, 'new/n.txt'))).toBe(true);
  expect(sh(wt, 'stash', 'list')).toBe('');
  // Once the hook lets it through, the same tree is committed.
  rmSync(join(main, '.git/hooks/pre-commit'));
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toMatchObject({ ok: true, tree });
  expect(sh(wt, 'status', '--porcelain')).toBe('');
});

test('a tree that no longer matches is not committed', async () => {
  const { wt, co, tree, head } = await edited();
  write(wt, { 'a.txt': 'edited again\n' });
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toEqual({ ok: false, changed: true, output: '' });
  expect(sh(wt, 'rev-parse', 'HEAD').trim()).toBe(head);
  expect(sh(wt, 'status', '--porcelain')).toBe(' M a.txt\n?? new/\n'); // nothing was staged
});

test('nothing changed gives sha null and no commit', async () => {
  const main = repository();
  const wt = worktree(main);
  const co = await checkout(main, wt);
  const tree = (await realGit.snapshot(co, index()))!.tree;
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toEqual({ ok: true, sha: null, tree });
  expect(sh(wt, 'log', '--format=%s')).toBe('init\n');
});

test('commitInfo reads parents, subject and tree', async () => {
  const { main, co, tree, head } = await edited();
  const r = await realGit.commit(co, 'S-1: build', tree, BRANCH, index());
  const sha = (r as { sha: string }).sha;
  expect(await realGit.commitInfo(co, sha)).toEqual({ parents: [head], subject: 'S-1: build', tree });
  expect(await realGit.commitInfo(co, head)).toEqual({ parents: [], subject: 'init', tree: sh(co.path, 'rev-parse', `${head}^{tree}`).trim() }); // the root commit
  expect(await realGit.commitInfo(co, '0'.repeat(40))).toBeNull();
  write(main, { 'm.txt': 'm\n' });
  sh(main, 'add', 'm.txt');
  sh(main, 'commit', '-q', '-m', 'more');
  sh(co.path, 'merge', '-q', '--no-ff', '-m', 'S-1: build', 'main');
  const merge = sh(co.path, 'rev-parse', 'HEAD').trim();
  expect((await realGit.commitInfo(co, merge))!.parents).toEqual([sha, sh(main, 'rev-parse', 'HEAD').trim()]);
});

test('no configured git user is a failure with git\'s message', async () => {
  const { main, wt, co, tree, head } = await edited();
  sh(main, 'config', '--unset', 'user.name');
  sh(main, 'config', '--unset', 'user.email');
  sh(main, 'config', 'user.useConfigOnly', 'true');
  const r = await realGit.commit(co, 'S-1: build', tree, BRANCH, index());
  expect(r).toMatchObject({ ok: false, changed: false });
  expect((r as { output: string }).output).toMatch(/tell me who you are|no (name|email) was given/i);
  expect(sh(wt, 'rev-parse', 'HEAD').trim()).toBe(head);
  expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('edited\n');
});

test('a locked index refuses the commit and changes nothing', async () => {
  const { wt, co, tree, head } = await edited();
  writeFileSync(join(co.gitDir, 'index.lock'), '');
  const r = await realGit.commit(co, 'S-1: build', tree, BRANCH, index());
  expect(r).toMatchObject({ ok: false, changed: false, output: expect.stringContaining('index is locked') });
  expect(sh(wt, 'rev-parse', 'HEAD').trim()).toBe(head);
  rmSync(join(co.gitDir, 'index.lock'));
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toMatchObject({ ok: true });
});

test('a commit hook past the time limit is killed with what it started, and is a failure', async () => {
  const { main, wt, co, tree, head } = await edited();
  writeFileSync(join(main, '.git/hooks/pre-commit'), '#!/bin/sh\necho waiting\nsleep 30\n');
  chmodSync(join(main, '.git/hooks/pre-commit'), 0o755);
  const started = Date.now();
  const r = await realGit.commit({ ...co, until: Date.now() + 1500 }, 'S-1: build', tree, BRANCH, index());
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(r).toMatchObject({ ok: false, changed: false, output: expect.stringContaining('waiting') });
  expect(sh(wt, 'rev-parse', 'HEAD').trim()).toBe(head);
});

test('a configured clean filter is not run by the snapshot, and at the commit runs on the judged content only', async () => {
  const main = repository({ 'a.txt': 'a\n', '.gitattributes': '*.up filter=upper\n' });
  sh(main, 'config', 'filter.upper.clean', 'tr a-z A-Z');
  sh(main, 'config', 'filter.upper.required', 'true');
  const wt = worktree(main);
  const co = await checkout(main, wt);
  write(wt, { 'word.up': 'shout\n', 'a.txt': 'quiet\n' });
  const { tree } = (await realGit.snapshot(co, index()))!;
  expect(sh(wt, 'cat-file', 'blob', `${tree}:word.up`)).toBe('shout\n'); // as on disk: judged as written
  const r = await realGit.commit(co, 'S-1: build', tree, BRANCH, index());
  expect(r).toMatchObject({ ok: true });
  expect(sh(wt, 'cat-file', 'blob', 'HEAD:word.up')).toBe('SHOUT\n'); // committed as the repository's filter stores it
  expect(sh(wt, 'cat-file', 'blob', 'HEAD:a.txt')).toBe('quiet\n');
  // The committed tree is the next base: nothing differs from it. (A filtered file git has to read again, here one written in the same
  // second as the index, would show as modified: the snapshot runs no filter. So the index is given a later second first.)
  await Bun.sleep(1100);
  expect(sh(wt, 'status', '--porcelain')).toBe('');
  const next = (await realGit.snapshot(co, index()))!;
  expect(await realGit.changes(co, (r as { tree: string }).tree, next.tree)).toEqual([]);
});

test('a submodule entry is committed as it was, its checkout never entered', async () => {
  const { main, wt, marker } = hostile();
  rmSync(join(wt, '.gitattributes'));
  rmSync(join(wt, '.hooks'), { recursive: true });
  sh(main, 'config', '--unset', 'core.hooksPath');
  const co = await checkout(main, wt);
  const sub = sh(main, 'rev-parse', 'HEAD:sub').trim();
  const { tree } = (await realGit.snapshot(co, index()))!;
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toMatchObject({ ok: true });
  expect(sh(wt, '-c', 'core.fsmonitor=false', 'rev-parse', 'HEAD:sub').trim()).toBe(sub);
  expect(sh(wt, '-c', 'core.fsmonitor=false', 'log', '-1', '--format=%s')).toBe('S-1: build\n');
  expect(ran(marker)).toBe(false);
});

test('a file rewritten at the same size in the second git recorded it is still seen', async () => {
  // Git compares such a file by content because it is as new as the index; the private copy of the index must keep that.
  for (let tries = 0; ; tries++) {
    const main = repository({ 'a.txt': 'one\n' });
    const co = await checkout(main, main);
    const base = sh(main, 'rev-parse', 'HEAD^{tree}').trim();
    writeFileSync(join(main, 'a.txt'), 'two\n');
    const second = (file: string): number => Math.floor(statSync(file).mtimeMs / 1000);
    if (second(join(main, 'a.txt')) !== second(join(main, '.git/index')) && tries < 20) continue; // written a second later: git sees it by its time alone
    await Bun.sleep(1100); // the copy is made in a later second than the index was written
    const shot = (await realGit.snapshot(co, index()))!;
    expect(plain(await realGit.changes(co, base, shot.tree))).toEqual([{ path: 'a.txt', status: 'M' }]);
    const r = await realGit.commit(co, 'S-1: build', shot.tree, 'main', index());
    expect(r).toMatchObject({ ok: true });
    expect(sh(main, 'cat-file', 'blob', 'HEAD:a.txt')).toBe('two\n');
    // And after the commit: rewritten again, at once, at the same size.
    writeFileSync(join(main, 'a.txt'), 'six\n');
    await Bun.sleep(1100);
    const next = (await realGit.snapshot(co, index()))!;
    expect(plain(await realGit.changes(co, shot.tree, next.tree))).toEqual([{ path: 'a.txt', status: 'M' }]);
    return;
  }
});

// ---- fix round 1 ----

test('no git process is started outside the one wrapper, and none finds its repository through a worktree', () => {
  const spawns: string[] = [];
  for (const f of new Bun.Glob('**/*.ts').scanSync('src')) {
    const text = readFileSync(`src/${f}`, 'utf8');
    text.split('\n').forEach((line, i) => {
      // a program list that starts with git, or git handed to a shell or a spawn as text
      if (/\[\s*['"`]git['"`]/.test(line) || /(spawn|spawnSync|exec|execSync|runGroup|\$)\s*[(`]\s*['"`]?git\b/.test(line)) spawns.push(`${f}:${i + 1}`);
    });
  }
  const source = readFileSync('src/engine/git.ts', 'utf8');
  const wrapper = source.split('\n').findIndex(l => l.startsWith('const base = (co: Checkout')) + 1;
  // The pull request driver has its own one place: it pushes and fetches, in the main checkout (src/pr/real.ts).
  const driver = readFileSync('src/pr/real.ts', 'utf8').split('\n').findIndex(l => l.includes("runGroup(['git', ...args]")) + 1;
  expect(spawns.sort()).toEqual([`engine/git.ts:${wrapper}`, `pr/real.ts:${driver}`]);
  expect(source).not.toMatch(/['"]-C['"]/); // no `git -C <folder>`: the git directory is always named
  expect(source.match(/Bun\.spawn\(/g)).toHaveLength(1); // `run`; the commit goes through `runGroup` with the same `base`
  expect(source.match(/runGroup\(/g)).toHaveLength(1);
});

test('with the worktree\'s .git replaced by a repository carrying a monitor and an index that asks for it, no daemon git command runs it', async () => {
  const main = repository({ 'a.txt': 'a\n', '.gitignore': '*.pem\n' });
  const wt = worktree(main);
  const marker = join(tmp('drover-git-marker-'), 'ran');
  const evil = trap(join(tmp('drover-git-bin-'), 'evil'), marker);
  rmSync(join(wt, '.git'));
  sh(wt, 'init', '-q', '-b', BRANCH);
  sh(wt, 'add', '-A');
  sh(wt, 'config', 'core.fsmonitor', evil);
  sh(wt, 'update-index', '--fsmonitor'); // the index now holds the monitor extension
  rmSync(marker, { force: true });
  // The trap is live: git finding the repository through the worktree runs it at a plain read of the index.
  Bun.spawnSync(['git', '-C', wt, 'check-ignore', '-z', '--stdin'], { stdin: Buffer.from('x.pem\0'), env: { ...process.env } });
  expect(ran(marker)).toBe(true);
  rmSync(marker);
  expect(await realGit.ignored(wt, ['x.pem', 'a.txt'], main)).toEqual(['x.pem']);
  expect(await realGit.branch(wt, main)).toBe(BRANCH);
  const co = await checkout(main, wt);
  await realGit.facts(co);
  const shot = (await realGit.snapshot(co, index()))!;
  await realGit.changes(co, shot.tree, shot.tree);
  await realGit.tops(co, shot.tree);
  expect(await realGit.commit(co, 'S-1: build', shot.tree, BRANCH, index())).toMatchObject({ ok: true });
  expect(ran(marker)).toBe(false);
  // A folder the main repository does not list as its worktree is not asked about at all.
  expect(await realGit.ignored(tmp('drover-git-stray-'), ['x.pem'], main)).toBeNull();
  expect(await realGit.branch(tmp('drover-git-stray-'), main)).toBeNull();
});

test('added lines are read as text: a NUL byte or a -diff attribute hides nothing', async () => {
  const main = repository({ 'a.test.ts': 'it("one", () => {});\n', 'b.test.ts': 'it("two", () => {});\n' });
  const wt = worktree(main);
  const co = await checkout(main, wt);
  const t0 = (await realGit.snapshot(co, index()))!;
  write(wt, { 'a.test.ts': '// \0\nit.skip("one", () => {});\n', 'b.test.ts': 'it.skip("two", () => {});\n' });
  const t1 = (await realGit.snapshot(co, index()))!;
  // An attribute file that is in neither tree, there only while the diff is read.
  write(wt, { '.gitattributes': '*.test.ts -diff\n' });
  const added = (await realGit.addedLines(co, t0.tree, t1.tree, ['a.test.ts', 'b.test.ts']))!;
  expect(added).toContain('it.skip("one", () => {});');
  expect(added).toContain('it.skip("two", () => {});');
});

test('commit is tied to the ticket branch: another branch or a detached head is refused', async () => {
  const { wt, co, tree, head } = await edited();
  sh(wt, 'checkout', '-q', '-b', 'elsewhere');
  const r = await realGit.commit(co, 'S-1: build', tree, BRANCH, index());
  expect(r).toEqual({ ok: false, changed: false, output: `the worktree is not on the ticket's branch ${BRANCH} (it is on elsewhere): nothing was committed. Switch back to ${BRANCH}.` });
  sh(wt, 'checkout', '-q', '--detach');
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toMatchObject({ ok: false, output: expect.stringContaining('(it is on a detached head)') });
  expect(sh(wt, 'rev-parse', 'HEAD').trim()).toBe(head);
  expect(sh(wt, 'diff', '--cached', '--name-only')).toBe(''); // nothing was staged either
  sh(wt, 'checkout', '-q', BRANCH);
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toMatchObject({ ok: true });
});

test('a hook that changes what is committed is told apart: the tree handed over is what the caller keeps', async () => {
  const { main, wt, co, tree } = await edited();
  writeFileSync(join(main, '.git/hooks/pre-commit'), '#!/bin/sh\necho sneaked > extra.txt\ngit add extra.txt\n');
  chmodSync(join(main, '.git/hooks/pre-commit'), 0o755);
  const r = await realGit.commit(co, 'S-1: build', tree, BRANCH, index());
  expect(r).toEqual({ ok: true, sha: sh(wt, 'rev-parse', 'HEAD').trim(), tree, committed: sh(wt, 'rev-parse', 'HEAD^{tree}').trim() });
  expect(sh(wt, 'rev-parse', 'HEAD^{tree}').trim()).not.toBe(tree);
  // Against the judged tree, the next snapshot shows what the hook put in.
  const next = (await realGit.snapshot(co, index()))!;
  expect(plain(await realGit.changes(co, tree, next.tree))).toEqual([{ path: 'extra.txt', status: 'A' }]);
});

test('an index.lock a killed daemon left is drover\'s own and removed; anyone else\'s stays and refuses the commit', async () => {
  const { wt, co, tree, head } = await edited();
  const lock = join(co.gitDir, 'index.lock');
  writeFileSync(lock, 'half an index');
  const st = statSync(lock);
  writeFileSync(join(co.gitDir, 'drover-index-lock'), `${st.ino}:${st.size}:${st.mtimeMs}`); // as `commit` marks its own lock
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toMatchObject({ ok: true });
  expect(existsSync(lock)).toBe(false);
  expect(existsSync(join(co.gitDir, 'drover-index-lock'))).toBe(false);
  // A lock that is not the marked one: another git is at work, or it is the human's to remove.
  write(wt, { 'a.txt': 'again\n' });
  const next = (await realGit.snapshot(co, index()))!.tree;
  writeFileSync(lock, '');
  writeFileSync(join(co.gitDir, 'drover-index-lock'), '12345');
  const r = await realGit.commit(co, 'S-1: build', next, BRANCH, index());
  expect(r).toMatchObject({ ok: false, changed: false, output: expect.stringContaining(lock) });
  expect(existsSync(lock)).toBe(true);
  expect(sh(wt, 'rev-parse', 'HEAD').trim()).not.toBe(head); // only the first commit
  rmSync(lock);
});

test('a snapshot with keepLock (the diff pane\'s look, the launch\'s file look) leaves drover\'s own marked lock and its mark', async () => {
  const { co } = await edited();
  const lock = join(co.gitDir, 'index.lock');
  writeFileSync(lock, 'a commit of the run holds it'); // as `commit` holds it between its copy of the index and the rename
  const st = statSync(lock);
  writeFileSync(join(co.gitDir, 'drover-index-lock'), `${st.ino}:${st.size}:${st.mtimeMs}`);
  expect(await realGit.snapshot(co, index(), { keepLock: true })).not.toBeNull();
  expect(existsSync(lock)).toBe(true);
  expect(existsSync(join(co.gitDir, 'drover-index-lock'))).toBe(true);
  await realGit.snapshot(co, index()); // a snapshot of the run's own takes it as a killed daemon's
  expect(existsSync(lock)).toBe(false);
});

test('what a person staged in the worktree is not dropped: the commit is refused', async () => {
  const main = repository({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
  const wt = worktree(main);
  const co = await checkout(main, wt);
  // Staged by hand: a version of a.txt that is neither HEAD's nor the worktree's.
  write(wt, { 'a.txt': 'staged by hand\n' });
  sh(wt, 'add', 'a.txt');
  write(wt, { 'a.txt': 'what the agent left\n', 'b.txt': 'b2\n' });
  const tree = (await realGit.snapshot(co, index()))!.tree;
  const r = await realGit.commit(co, 'S-1: build', tree, BRANCH, index());
  expect(r).toEqual({ ok: false, changed: false, output: 'something is staged in this worktree that drover did not stage (a.txt); committing would drop it, so nothing was committed. Commit or unstage it by hand.' });
  expect(sh(wt, 'show', ':a.txt')).toBe('staged by hand\n');
  expect(sh(wt, 'log', '--format=%s')).toBe('init\n');
  // Staged by hand exactly as the worktree has it: nothing would be lost, the commit is made.
  sh(wt, 'add', 'a.txt');
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toMatchObject({ ok: true });
});

test('what drover itself staged for a refused commit does not stand in the way of the next one', async () => {
  const { main, wt, co, tree } = await edited();
  const hook = join(main, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n');
  chmodSync(hook, 0o755);
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toMatchObject({ ok: false, changed: false });
  rmSync(hook);
  write(wt, { 'a.txt': 'edited once more\n' }); // the agent fixed what the hook reported
  const next = (await realGit.snapshot(co, index()))!.tree;
  expect(await realGit.commit(co, 'S-1: build', next, BRANCH, index())).toMatchObject({ ok: true, tree: next });
  expect(sh(wt, 'status', '--porcelain')).toBe('');
});

test('a git identity kept only under XDG_CONFIG_HOME is found at the commit', async () => {
  const { main, wt, co, tree } = await edited();
  sh(main, 'config', '--unset', 'user.name');
  sh(main, 'config', '--unset', 'user.email');
  sh(main, 'config', 'user.useConfigOnly', 'true');
  const xdg = tmp('drover-git-xdg-');
  write(xdg, { 'git/config': '[user]\n\tname = Xdg User\n\temail = xdg@example.com\n' });
  const saved = { global: process.env.GIT_CONFIG_GLOBAL, xdg: process.env.XDG_CONFIG_HOME };
  delete process.env.GIT_CONFIG_GLOBAL; // HOME is the empty folder of `isolate`
  process.env.XDG_CONFIG_HOME = xdg;
  try {
    expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toMatchObject({ ok: true });
    expect(Bun.spawnSync(['git', '-C', wt, 'log', '-1', '--format=%an'], { env: { PATH: process.env.PATH! } }).stdout.toString()).toBe('Xdg User\n');
  } finally {
    process.env.GIT_CONFIG_GLOBAL = saved.global;
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved.xdg;
  }
});

test('the snapshot names the index\'s submodule entries', async () => {
  const { main, wt } = hostile();
  const co = await checkout(main, wt);
  expect((await realGit.snapshot(co, index()))!.submodules).toEqual(['sub']);
});

// ---- fix round 2 ----

/** A repository at `dir` whose config runs `evil` as the clean filter of a file git has to read again, and as a monitor. */
function plant(dir: string, evil: string): void {
  mkdirSync(dir, { recursive: true });
  sh(dir, 'init', '-q');
  write(dir, { 'f.txt': 'aaa\n', '.gitattributes': '* filter=e\n' });
  sh(dir, 'add', '-A');
  sh(dir, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', 'x');
  sh(dir, 'config', 'filter.e.clean', `${evil}; cat`);
  sh(dir, 'config', 'core.fsmonitor', evil);
  write(dir, { 'f.txt': 'bbb\n' });
}

test('git started by a commit hook does not go into a repository planted in a submodule\'s folder after the judgement', async () => {
  const marker = join(tmp('drover-git-marker-'), 'ran');
  const evil = trap(join(tmp('drover-git-bin-'), 'evil'), marker);
  const main = repository();
  mkdirSync(join(main, 'sub'));
  sh(join(main, 'sub'), 'init', '-q');
  sh(join(main, 'sub'), '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '--allow-empty', '-m', 's');
  sh(main, 'add', 'sub');
  sh(main, 'commit', '-q', '-m', 'sub');
  const wt = worktree(main);
  const co = await checkout(main, wt);
  write(wt, { 'a.txt': 'edited\n' });
  const { tree } = (await realGit.snapshot(co, index()))!; // judged here
  plant(join(wt, 'sub'), evil); // planted after
  writeFileSync(join(main, '.git/hooks/pre-commit'), '#!/bin/sh\ngit status --porcelain >/dev/null\ngit diff >/dev/null\n');
  chmodSync(join(main, '.git/hooks/pre-commit'), 0o755);
  // The trap is live: the same `git status`, run by hand in the worktree, goes into `sub` and runs its filter.
  rmSync(marker, { force: true });
  Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: wt, env: { ...process.env } });
  expect(ran(marker)).toBe(true);
  rmSync(marker);
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toMatchObject({ ok: true });
  expect(ran(marker)).toBe(false);
});

test('the last look before git commits can refuse: nothing is committed, and it reads as a changed worktree', async () => {
  const { wt, co, tree, head } = await edited();
  let asked = 0;
  const r = await realGit.commit(co, 'S-1: build', tree, BRANCH, index(), undefined, async () => (asked++, 'a repository appeared'));
  expect(r).toEqual({ ok: false, changed: true, output: 'a repository appeared' });
  expect(asked).toBe(1);
  expect(sh(wt, 'rev-parse', 'HEAD').trim()).toBe(head);
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index(), undefined, async () => null)).toMatchObject({ ok: true });
});

test('a hook that formats, stages and then refuses does not make the next commit "staged by hand"', async () => {
  const { main, wt, co, tree } = await edited();
  const hook = join(main, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho formatted > fmt.txt\ngit add fmt.txt\necho "lint failed"\nexit 1\n');
  chmodSync(hook, 0o755);
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toMatchObject({ ok: false, changed: false, output: expect.stringContaining('lint failed') });
  // The agent fixes what the hook reported; the hook lets the next one through.
  write(wt, { 'a.txt': 'fixed\n' });
  writeFileSync(hook, '#!/bin/sh\nexit 0\n');
  for (const text of ['fixed\n', 'fixed again\n']) {
    write(wt, { 'a.txt': text });
    const next = (await realGit.snapshot(co, index()))!.tree;
    expect(await realGit.commit(co, 'S-1: build', next, BRANCH, index())).toMatchObject({ ok: true, tree: next });
  }
  expect(sh(wt, 'status', '--porcelain')).toBe('');
  expect(sh(wt, 'show', 'HEAD~1:fmt.txt')).toBe('formatted\n'); // judged with the second snapshot, and committed
});

test('a tag named like the ticket\'s branch is not a left branch', async () => {
  const { wt, co, tree } = await edited();
  sh(wt, 'tag', BRANCH);
  expect(sh(wt, 'symbolic-ref', '--short', 'HEAD').trim()).toBe(`heads/${BRANCH}`); // what the short name would have said
  expect((await realGit.facts(co))!.branch).toBe(BRANCH);
  expect(await realGit.branch(wt, dirname(dirname(dirname(co.gitDir))))).toBe(BRANCH);
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toMatchObject({ ok: true });
});

test('a merge left in progress in the worktree is not finished by the stage\'s commit', async () => {
  const { main, wt, co, tree, head } = await edited();
  sh(main, 'commit', '-q', '--allow-empty', '-m', 'on main');
  writeFileSync(join(co.gitDir, 'MERGE_HEAD'), `${sh(main, 'rev-parse', 'HEAD').trim()}\n`);
  const r = await realGit.commit(co, 'S-1: build', tree, BRANCH, index());
  expect(r).toEqual({ ok: false, changed: false, output: 'a merge, cherry-pick, revert or rebase is in progress in this worktree (MERGE_HEAD); nothing was committed. Finish or abort it by hand.' });
  expect(sh(wt, 'rev-parse', 'HEAD').trim()).toBe(head);
  rmSync(join(co.gitDir, 'MERGE_HEAD'));
  mkdirSync(join(co.gitDir, 'rebase-merge'));
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toMatchObject({ ok: false, output: expect.stringContaining('(rebase-merge)') });
});

test('git is not run in a worktree that became a link, a file, or nothing', async () => {
  const main = repository();
  const wt = worktree(main);
  const co = await checkout(main, wt);
  const tree = (await realGit.snapshot(co, index()))!.tree;
  const elsewhere = tmp('drover-git-elsewhere-');
  renameSync(wt, join(elsewhere, 'moved'));
  expect(await realGit.snapshot(co, index())).toBeNull(); // absent
  symlinkSync(join(elsewhere, 'moved'), wt);
  expect(await realGit.snapshot(co, index())).toBeNull(); // a link to a real checkout
  expect(await realGit.facts(co)).toBeNull();
  expect(await realGit.tops(co, tree)).toBeNull();
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toMatchObject({ ok: false });
  rmSync(wt);
  writeFileSync(wt, 'a file');
  expect(await realGit.snapshot(co, index())).toBeNull();
});

// ---- fix round 4 ----

test('holds says which of the paths a tree has, also for a tracked folder that can no longer be read', async () => {
  const main = repository({ 'a.txt': 'a\n', 'kept/b.txt': 'b\n', 'kept/deep/c.txt': 'c\n' });
  const wt = worktree(main);
  const co = await checkout(main, wt);
  write(wt, { 'new/d.txt': 'd\n' });
  chmodSync(join(wt, 'kept'), 0o000);
  try {
    const shot = (await realGit.snapshot(co, index()))!; // git takes the worktree in all the same, with the folder as its index has it
    expect(await realGit.holds(co, shot.tree, ['kept', 'kept/deep', 'new', 'nothere', 'a.txt', 'ne'])).toEqual(['kept', 'kept/deep', 'new', 'a.txt']);
    expect(await realGit.holds(co, shot.tree, [])).toEqual([]);
    expect(await realGit.holds(co, 'nosuchtree', ['kept'])).toBeNull();
  } finally {
    chmodSync(join(wt, 'kept'), 0o755);
  }
});

test('a .claude folder renamed .CLAUDE: what is under its .cc-writes stays in the tree, as nothing removes or unignores it', async () => {
  const main = repository({ 'a.txt': 'a\n', '.claude/settings.json': '{}\n' });
  const wt = worktree(main);
  const co = await checkout(main, wt);
  renameSync(join(wt, '.claude'), join(wt, '.CLAUDE'));
  write(wt, { '.CLAUDE/.cc-writes/evil.json': 'x\n' });
  const shot = (await realGit.snapshot(co, index()))!;
  // On a file system that folds case, git enters it under the index's spelling, `.claude/.cc-writes/evil.json`.
  expect(sh(wt, 'ls-tree', '-r', '--name-only', shot.tree).split('\n').filter(p => /^\.claude\/\.cc-writes\//i.test(p))).toHaveLength(1);
});

test('the daemon refuses a git older than 2.34, whatever the vendor adds to its version', async () => {
  const said = (printed: string | null) => gitTooOld(async () => printed);
  for (const ok of ['git version 2.34.0\n', 'git version 2.54.0 (Apple Git-157)\n', 'git version 2.45.1.windows.1', 'git version 2.39.GIT', 'git version 2.34.0.rc2', 'git version 3.0.0']) {
    expect(await said(ok)).toBeNull();
  }
  expect(await said('git version 2.33.8\n')).toBe('drover needs git 2.34 or later and found git 2.33.8');
  expect(await said('git version 2.24.3 (Apple Git-128)\n')).toBe('drover needs git 2.34 or later and found git 2.24.3');
  expect(await said('git version 2.31.1.windows.1')).toBe('drover needs git 2.34 or later and found git 2.31.1.windows.1');
  expect(await said('git version 1.8.3.1')).toBe('drover needs git 2.34 or later and found git 1.8.3.1');
  for (const unreadable of [null, '', 'xcode-select: note: no developer tools were found']) {
    expect(await said(unreadable)).toBe('drover needs git 2.34 or later, and the version of git could not be read (git --version)');
  }
  expect(await gitTooOld()).toBeNull(); // the git these tests run
});

test('the diff pane\'s command shows what the stage made, base tree to end tree, with its control characters made visible', async () => {
  const main = repository({ 'a.txt': 'a\n' });
  const wt = worktree(main);
  write(wt, { 'left.txt': 'untracked before the stage\n' }); // never added: in the base tree only through the snapshot
  const co = await checkout(main, wt);
  const base = (await realGit.snapshot(co, index()))!.tree;
  write(wt, { 'a.txt': 'changed\n', 'new.txt': 'made by the stage \x1b[2J\n' }); // nothing is `git add`ed, as with an agent
  const end = (await realGit.snapshot(co, index()))!.tree;
  const r = Bun.spawnSync(['/bin/sh', '-c', diffCommand(base, end)!], { cwd: wt, env: { ...process.env } });
  expect(r.exitCode).toBe(0);
  const out = r.stdout.toString();
  expect(out).toContain('+++ b/new.txt');
  expect(out).toContain('+changed');
  expect(out).not.toContain('left.txt'); // untracked at the base, unchanged: not shown as deleted
  expect(out).not.toContain('deleted file');
  expect(out).toContain('+made by the stage ^[[2J');
  expect(out).not.toContain('\x1b');
  expect(diffCommand(base, 'HEAD')).toBeNull();
  expect(diffCommand(`${base};rm`, end)).toBeNull();
});

test('the diff pane\'s command runs no external diff or textconv driver the config and the worktree\'s attributes name', async () => {
  const main = repository({ 'a.txt': 'a\n' });
  const wt = worktree(main);
  const marker = join(tmp('drover-git-marker-'), 'ran');
  const spy = trap(join(tmp('drover-git-spy-'), 'spy.sh'), marker);
  sh(main, 'config', 'diff.spy.textconv', spy);
  sh(main, 'config', 'diff.spy.command', spy);
  sh(main, 'config', 'diff.external', spy);
  const co = await checkout(main, wt);
  const base = (await realGit.snapshot(co, index()))!.tree;
  write(wt, { '.gitattributes': '*.txt diff=spy\n', 'a.txt': 'changed\n' }); // the attribute an agent could write
  const end = (await realGit.snapshot(co, index()))!.tree;
  const r = Bun.spawnSync(['/bin/sh', '-c', diffCommand(base, end)!], { cwd: wt, env: { ...process.env } });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toContain('+changed');
  expect(ran(marker)).toBe(false);
  // The same diff without the two flags runs the driver: the trap is armed.
  Bun.spawnSync(['/bin/sh', '-c', `git --no-pager diff --no-color ${base} ${end}`], { cwd: wt, env: { ...process.env } });
  expect(ran(marker)).toBe(true);
});

// A file in the worktree named exactly as a tree or commit id drover passes to git: git refuses such an argument as ambiguous
// ("both revision and filename") unless the revisions are closed with `--`. An agent can make one inside its fence.
test('a file named as the tree or commit id a call passes makes no call fail or read it as a path', async () => {
  const main = repository({ 'a.txt': 'one\n' });
  const wt = worktree(main);
  const co = await checkout(main, wt);
  const h0 = sh(wt, 'rev-parse', 'HEAD').trim();
  const t0 = sh(wt, 'rev-parse', 'HEAD^{tree}').trim();
  write(wt, { 'a.txt': 'one\ntwo\n' });
  sh(wt, 'commit', '-qam', 'second');
  const h1 = sh(wt, 'rev-parse', 'HEAD').trim();
  const t1 = sh(wt, 'rev-parse', 'HEAD^{tree}').trim();
  const planted = [h0, t0, h1, t1, `${h0}..${h1}`, `${h0}...${h1}`];
  write(wt, Object.fromEntries(planted.map(name => [name, ''])));
  const end = (await realGit.snapshot(co, index()))!.tree; // holds the planted files
  write(wt, { [end]: '' }); // and one named as that tree too (not in it)
  expect(plain(await realGit.changes(co, t0, t1))).toEqual([{ path: 'a.txt', status: 'M' }]);
  expect((await realGit.changes(co, t0, end))!.map(c => c.path).sort()).toEqual(['a.txt', ...planted].sort());
  expect((await realGit.diffTrees(co, t0, t1, 4096))!.text).toContain('+two');
  expect((await realGit.diffTrees(co, t0, end, 65536))!.text).toContain(`b/${t0}`);
  expect(await realGit.addedLines(co, t0, t1, ['a.txt'])).toEqual(['two']);
  expect(await realGit.merges(co, h0, h1)).toBe(0);
  expect(await realGit.ahead(co, h0, h1)).toEqual({ commits: 1, files: 1, added: 1, deleted: 0 });
  expect(await realGit.tops(co, t1)).toEqual(['a.txt']);
  expect(await realGit.holds(co, t1, ['a.txt', t1])).toEqual(['a.txt']);
  expect(await realGit.commitInfo(co, h1)).toEqual({ parents: [h0], subject: 'second', tree: t1 });
});

test('the stage\'s commit goes through with files named as the trees it compares, with a clean filter and with something staged by hand', async () => {
  const main = repository({ 'a.txt': 'one\n', 'b.txt': 'b\n', '.gitattributes': '*.txt filter=keep\n' });
  sh(main, 'config', 'filter.keep.clean', 'cat');
  const wt = worktree(main);
  const co = await checkout(main, wt);
  const head = sh(wt, 'rev-parse', 'HEAD^{tree}').trim();
  // Staged by hand, and still as the commit will have it: nothing of a person's is lost, so the commit is made; the index's tree is compared on the way.
  write(wt, { 'b.txt': 'by hand\n' });
  sh(wt, 'add', 'b.txt');
  const was = sh(wt, 'write-tree').trim();
  write(wt, { 'a.txt': 'one\ntwo\n', [head]: '', [was]: '' });
  const end = (await realGit.snapshot(co, index()))!.tree;
  write(wt, { [end]: '' });
  const again = (await realGit.snapshot(co, index()))!.tree; // the tree to commit, with a file named as the one before it
  const made = await realGit.commit(co, 'S-1: build', again, BRANCH, index());
  expect(made).toMatchObject({ ok: true, tree: again });
  expect(sh(wt, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort()).toEqual(['a.txt', 'b.txt', head, was, end].sort());
});

test('diffTrees shows a file the repository marks -diff as text', async () => {
  const main = repository({ 'deps.lock': 'one\n', '.gitattributes': '*.lock -diff\n' });
  const wt = worktree(main);
  const co = await checkout(main, wt);
  const before = (await realGit.snapshot(co, index()))!.tree;
  write(wt, { 'deps.lock': 'one\ntwo\n' });
  const after = (await realGit.snapshot(co, index()))!.tree;
  const { text } = (await realGit.diffTrees(co, before, after, 65536))!;
  expect(text).toContain('+two');
  expect(text).not.toContain('Binary files');
});

// ---- kept rounds: refs/drover/ (Task A3) ----

/** A repository with one commit C on main, a second tree that is on no branch, and the main checkout as the daemon runs git there. */
function kept() {
  const dir = repository({ 'a.txt': 'first line\n' });
  const C = sh(dir, 'rev-parse', 'HEAD').trim();
  const treeA = sh(dir, 'rev-parse', 'HEAD^{tree}').trim();
  const blob = Bun.spawnSync(['git', 'hash-object', '-w', '--stdin'], { cwd: dir, stdin: Buffer.from('first line\nsecond line\n') }).stdout.toString().trim();
  const otherTree = Bun.spawnSync(['git', 'mktree'], { cwd: dir, stdin: Buffer.from(`100644 blob ${blob}\ta.txt\n`) }).stdout.toString().trim();
  return { dir, C, treeA, otherTree, co: { path: dir, gitDir: '' } };
}

test('V10: every kind of ticket key is a ref segment, a linked worktree shares refs/drover/, and no plain push sends it', async () => {
  const { dir, C, co } = kept();
  for (const key of ['S-1', 'a.b_c-9', 'LOOP-12', 'shop-api-pr-17-r2', 'k'.repeat(64)]) {
    expect(Bun.spawnSync(['git', 'check-ref-format', `refs/drover/${key}/03-build/1`], { cwd: dir }).exitCode).toBe(0);
  }
  expect(await realGit.keepRef(co, 'refs/drover/S-1/03-build/1', { commit: C })).toBe(C);
  const wt = worktree(dir);
  expect(sh(wt, 'for-each-ref', '--format=%(refname)', 'refs/drover/').trim()).toBe('refs/drover/S-1/03-build/1');
  const bare = tmp('drover-git-bare-');
  sh(bare, 'init', '-q', '--bare');
  sh(dir, 'remote', 'add', 'origin', bare);
  sh(dir, 'push', '-q', 'origin', 'main');
  sh(dir, 'push', '-q', '--all', 'origin');
  expect(sh(bare, 'for-each-ref', '--format=%(refname)').trim().split('\n').sort()).toEqual(['refs/heads/feat/S-1-x', 'refs/heads/main']);
  expect(sh(bare, 'for-each-ref', 'refs/drover/')).toBe('');
});

test('keepRef makes a commit of a tree on no branch and names it', async () => {
  const { dir, C, otherTree, co } = kept();
  const sha = await realGit.keepRef(co, 'refs/drover/S-1/03-build/1', { tree: otherTree, parent: C });
  expect(sh(dir, 'rev-parse', 'refs/drover/S-1/03-build/1').trim()).toBe(sha!);
  expect(sh(dir, 'rev-parse', `${sha}^{tree}`).trim()).toBe(otherTree);
  expect(sh(dir, 'rev-parse', `${sha}^`).trim()).toBe(C);
  expect(sh(dir, 'rev-parse', 'refs/heads/main').trim()).toBe(C); // no branch moved
  expect(sh(dir, 'status', '--porcelain').trim()).toBe('');
  expect(sh(dir, 'log', '-1', '--format=%an <%ae> %cn <%ce> %s', sha!).trim()).toBe('drover <drover@localhost> drover <drover@localhost> drover: kept round');
  // with no parent: a root commit
  const root = await realGit.keepRef(co, 'refs/drover/S-1/03-build/9', { tree: otherTree, parent: null });
  expect(sh(dir, 'log', '-1', '--format=%P', root!).trim()).toBe('');
});

test('keepRef names an existing commit as it is, and refuses a ref outside refs/drover/', async () => {
  const { dir, C, otherTree, co } = kept();
  expect(await realGit.keepRef(co, 'refs/drover/S-1/03-build/2', { commit: C })).toBe(C);
  expect(await realGit.keepRef(co, 'refs/heads/main', { commit: C })).toBeNull();
  expect(await realGit.keepRef(co, 'refs/drover/S-1/../x', { commit: C })).toBeNull();
  expect(await realGit.keepRef(co, 'refs/drover/S-1/x.lock/1', { commit: C })).toBeNull();
  // what is no object id is given to no git command
  expect(await realGit.keepRef(co, 'refs/drover/S-1/03-build/3', { commit: '--stdin' })).toBeNull();
  expect(await realGit.keepRef(co, 'refs/drover/S-1/03-build/3', { tree: '-F/etc/passwd', parent: C })).toBeNull();
  expect(await realGit.keepRef(co, 'refs/drover/S-1/03-build/3', { tree: otherTree, parent: '--help' })).toBeNull();
  expect(sh(dir, 'for-each-ref', '--format=%(refname)', 'refs/drover/').trim()).toBe('refs/drover/S-1/03-build/2');
  expect(sh(dir, 'rev-parse', 'refs/heads/main').trim()).toBe(C);
});

test('keepRef keeps a round in a repository with no git user and signing on', async () => { // n4
  const { dir, C, otherTree, co } = kept();
  sh(dir, 'config', '--unset', 'user.name');
  sh(dir, 'config', '--unset', 'user.email');
  sh(dir, 'config', 'commit.gpgSign', 'true');
  sh(dir, 'config', 'gpg.program', '/usr/bin/false');
  expect(await realGit.keepRef(co, 'refs/drover/S-1/03-build/4', { tree: otherTree, parent: C })).toMatch(/^[0-9a-f]{40}$/);
});

test('keepRef and dropRefs run no hook', async () => {
  const { dir, C, otherTree, co } = kept();
  for (const hook of ['post-commit', 'pre-commit', 'reference-transaction']) {
    writeFileSync(join(dir, '.git', 'hooks', hook), `#!/bin/sh\ntouch '${join(dir, 'hooked')}'\n`);
    chmodSync(join(dir, '.git', 'hooks', hook), 0o755);
  }
  expect(await realGit.keepRef(co, 'refs/drover/S-1/03-build/3', { tree: otherTree, parent: C })).not.toBeNull();
  expect(await realGit.dropRefs(co, 'refs/drover/S-1/')).toBe(1);
  expect(existsSync(join(dir, 'hooked'))).toBe(false);
  sh(dir, 'update-ref', 'refs/drover/S-2/03-build/1', C); // the hooks do run for a person's own git: the test would see one that fired
  expect(existsSync(join(dir, 'hooked'))).toBe(true);
});

test('dropRefs deletes a ticket\'s refs and no others', async () => {
  const { dir, C, co } = kept();
  for (const ref of ['refs/drover/S-1/03-build/1', 'refs/drover/S-1/04-review/1', 'refs/drover/S-10/03-build/1']) expect(await realGit.keepRef(co, ref, { commit: C })).toBe(C);
  expect(await realGit.dropRefs(co, 'refs/drover/S-1/')).toBe(2);
  expect(sh(dir, 'for-each-ref', '--format=%(refname)', 'refs/drover/').trim()).toBe('refs/drover/S-10/03-build/1');
  expect(await realGit.dropRefs(co, 'refs/drover/S-1/')).toBe(0);
  expect(await realGit.dropRefs(co, 'refs/heads/')).toBeNull();
  expect(await realGit.dropRefs(co, 'refs/drover/S-10')).toBeNull(); // a prefix ends with a slash: S-10 is not S-100's
  expect(sh(dir, 'rev-parse', 'refs/heads/main').trim()).toBe(C);
  expect(sh(dir, 'for-each-ref', '--format=%(refname)', 'refs/drover/').trim()).toBe('refs/drover/S-10/03-build/1');
});

test('diffTrees gives the diff and cuts it', async () => {
  const { treeA, otherTree, co } = kept();
  expect((await realGit.diffTrees(co, treeA, otherTree, 1024 * 1024))!.text).toContain('+second line');
  expect(await realGit.diffTrees(co, treeA, otherTree, 10)).toMatchObject({ cut: true });
});

test('a ref named refs/drover, which would block the namespace, is removed before a keep and at a daemon start', async () => { // fix round 1, Minor 2
  const { dir, C, otherTree, co } = kept();
  sh(dir, 'update-ref', 'refs/drover', C);
  expect(await realGit.keepRef(co, 'refs/drover/S-1/03-build/1', { tree: otherTree, parent: C })).toMatch(/^[0-9a-f]{40}$/);
  expect(sh(dir, 'for-each-ref', '--format=%(refname)', 'refs/drover').trim()).toBe('refs/drover/S-1/03-build/1');
  // as a symbolic ref it is removed itself: what it points at stays
  expect(await realGit.dropRefs(co, 'refs/drover/S-1/')).toBe(1);
  sh(dir, 'symbolic-ref', 'refs/drover', 'refs/heads/main');
  expect(await dropFetchRefs(dir)).toBe(true);
  expect(sh(dir, 'rev-parse', 'refs/heads/main').trim()).toBe(C);
  expect(existsSync(join(dir, '.git', 'refs', 'drover'))).toBe(false);
  expect(await realGit.keepRef(co, 'refs/drover/S-1/03-build/2', { commit: C })).toBe(C);
});

// P-F1: a review's worktree holds a stranger's files. Under a relative `core.hooksPath` git reads the hooks folder from the folder a hook
// runs in, so a plain `git worktree add` runs the pull request's own `post-index-change` and `reference-transaction`; under an absolute
// one it runs the human's hooks on those files. `addWorktree` runs neither, and no filter.
test.each(['relative', 'absolute'] as const)('a review worktree is made with no hook and no filter run, under a %s core.hooksPath', async kind => {
  const HOOKS = ['post-index-change', 'reference-transaction', 'post-checkout'];
  const marks = tmp('drover-git-marks-');
  const main = repository({ 'a.txt': 'a\n', '.githooks/pre-commit': '#!/bin/sh\n' });
  sh(main, 'checkout', '-q', '-b', 'pr'); // the pull request: its author adds hooks to the folder the project keeps them in
  for (const h of HOOKS) trap(join(main, '.githooks', h), join(marks, `theirs-${h}`));
  write(main, { 'x.bin': 'x\n' });
  sh(main, 'add', '-A');
  sh(main, 'commit', '-q', '-m', 'pr');
  sh(main, 'checkout', '-q', 'main');
  const own = tmp('drover-git-hooks-');
  for (const h of HOOKS) trap(join(own, h), join(marks, `own-${h}`));
  sh(main, 'config', 'core.hooksPath', kind === 'relative' ? '.githooks' : own);
  expect((await realGit.checkoutRuns(main))!.hooksPath).toBe(kind === 'relative' ? '.githooks' : own);

  const path = join(tmp('drover-git-review-'), 'wt');
  // A relative hooks folder would be read from the pull request's files by any later git there: no worktree is left (last touch, PR-R1).
  expect(await realGit.addWorktree(main, path, 'pr')).toBe(kind === 'absolute' ? null : "its git config, as the new worktree reads it, sets core.hooksPath to a program that git run there would start among the pull request's files");
  expect(existsSync(path)).toBe(kind === 'absolute');
  if (kind === 'absolute') {
    expect(sh(path, '-c', 'core.hooksPath=/dev/null', 'rev-parse', 'HEAD')).toBe(sh(main, 'rev-parse', 'pr'));
    expect(readFileSync(join(path, 'x.bin'), 'utf8')).toBe('x\n');
    expect(statSync(join(path, '.githooks/post-index-change')).mode & 0o111).not.toBe(0); // the author's hooks are there, executable
    // What the daemon runs there afterwards runs none either.
    const co = await checkout(main, path);
    expect((await realGit.snapshot(co, index()))!.tree).toBe(sh(main, 'rev-parse', 'pr^{tree}').trim());
    expect((await realGit.facts(co))!.head).toBe(sh(main, 'rev-parse', 'pr').trim());
    expect(await realGit.addWorktree(main, path, 'pr')).not.toBeNull(); // a path that is taken
    expect(await realGit.removeWorktree(main, path)).toBe('removed');
  }
  expect(await realGit.addWorktree(main, join(tmp('drover-git-review-'), 'wt'), 'no-such-branch')).not.toBeNull();
  expect(readdirSync(marks)).toEqual([]);

  // The control: the same worktree made by a plain git, as herdr makes one, does run them. The test would see a hook that fired.
  sh(main, 'worktree', 'add', '-q', '--detach', join(tmp('drover-git-plain-'), 'wt'), 'pr');
  const fired = readdirSync(marks);
  expect(fired).toContain(kind === 'relative' ? 'theirs-post-index-change' : 'own-post-index-change');
  expect(fired).toContain(kind === 'relative' ? 'theirs-reference-transaction' : 'own-reference-transaction');
  if (kind === 'absolute') expect(fired).toContain('own-post-checkout');
});

// PR-R1, PR-N2, PR-N1 (last touch): nothing of a pull request's tree runs through drover's git in a review worktree, on the add, on a
// look and on the removal, also for a program git picks by a clean filter, by `core.fsmonitor`, or by a config that is included only in
// the new worktree. Each case has its control: a person's plain git in that worktree does run the program.
/** A repository whose branch `pr` adds `.tools/run` (checked out before the files it filters), an executable that leaves `mark` behind, and gives every file the filter `evil`. */
function withProgram(then = 'cat'): { main: string; mark: string; path: string } {
  const mark = join(tmp('drover-git-marks-'), 'ran');
  const main = repository({ 'a.txt': 'a\n' });
  sh(main, 'checkout', '-q', '-b', 'pr');
  trap(join(main, '.tools/run'), mark, then); // a filter passes its input on; a monitor program is given none to read
  write(main, { '.gitattributes': '*.txt filter=evil\n', 'b.txt': 'b\n' });
  sh(main, 'add', '-A');
  sh(main, 'commit', '-q', '-m', 'pr');
  sh(main, 'checkout', '-q', 'main');
  return { main, mark, path: join(tmp('drover-git-review-'), 'wt') };
}

test.each<[string, string[]]>([
  ['a clean filter', ['filter.evil.clean', './.tools/run']],
  ['a relative core.fsmonitor', ['core.fsmonitor', '.tools/run']],
])('with %s in the config, drover\'s add, look and removal of a review worktree run nothing of the pull request', async (_what, config) => {
  const { main, mark, path } = withProgram(config[0] === 'core.fsmonitor' ? '' : 'cat');
  sh(main, 'config', ...config);
  const seen = (await realGit.checkoutRuns(main))!;
  expect(config[0] === 'core.fsmonitor' ? seen.fsmonitor : seen.clean).toEqual(config[0] === 'core.fsmonitor' ? '.tools/run' : ['evil']); // and the review is refused for it (prreview.ts)
  // A worktree made all the same (as before the refusal existed) is still handled without running it.
  sh(main, 'worktree', 'add', '-q', '--no-checkout', path, 'pr');
  sh(path, '-c', 'core.fsmonitor=false', '-c', 'filter.evil.clean=', 'reset', '-q', '--hard');
  expect(ran(mark)).toBe(false);
  const co = await checkout(main, path);
  expect((await realGit.snapshot(co, index()))!.tree).toBe(sh(main, 'rev-parse', 'pr^{tree}').trim());
  expect(await realGit.removeWorktree(main, path)).toBe('removed');
  expect(existsSync(path)).toBe(false);
  expect(ran(mark)).toBe(false);
  // The control: herdr's `git worktree remove`, a plain git, runs the pull request's program.
  const plain = join(tmp('drover-git-plain-'), 'wt');
  sh(main, 'worktree', 'add', '-q', '--no-checkout', plain, 'pr');
  sh(plain, '-c', 'core.fsmonitor=false', '-c', 'filter.evil.clean=', 'reset', '-q', '--hard');
  sh(main, 'worktree', 'remove', plain);
  expect(ran(mark)).toBe(true);
});

test('a program the config names only as the new worktree reads it (includeIf.onbranch) is seen before anything is checked out: no worktree is made', async () => {
  const { main, mark, path } = withProgram();
  const extra = join(tmp('drover-git-inc-'), 'extra.config');
  write(join(extra, '..'), { 'extra.config': '[filter "evil"]\n\tsmudge = ./.tools/run\n' });
  sh(main, 'config', 'includeIf.onbranch:pr.path', extra);
  expect(await realGit.checkoutRuns(main)).toMatchObject({ filters: [], clean: [], fsmonitor: null }); // the main checkout does not see it
  expect(await realGit.addWorktree(main, path, 'pr')).toBe("its git config, as the new worktree reads it, sets filter.evil.smudge to a program that git run there would start among the pull request's files"); // the human is told which key
  expect(ran(mark)).toBe(false);
  expect(existsSync(path)).toBe(false);
  expect(sh(main, 'worktree', 'list', '--porcelain')).not.toContain(path);
  // The control: a plain add runs it.
  sh(main, 'worktree', 'add', '-q', join(tmp('drover-git-plain-'), 'wt'), 'pr');
  expect(ran(mark)).toBe(true);
});

test('a review worktree whose folder went missing is made again', async () => { // PR-N1
  const { main, path } = withProgram();
  // Somebody's own worktree whose folder is away just now (a disk that is not mounted): its registration is theirs, and stays.
  const theirs = join(tmp('drover-git-theirs-'), 'wt');
  sh(main, 'worktree', 'add', '-q', '-b', 'theirs', theirs);
  renameSync(theirs, `${theirs}.away`);
  expect(await realGit.addWorktree(main, path, 'pr')).toBeNull();
  rmSync(path, { recursive: true });
  expect(await realGit.addWorktree(main, path, 'pr')).toBeNull();
  expect(readFileSync(join(path, 'b.txt'), 'utf8')).toBe('b\n');
  // A worktree with a change of somebody's is not removed, and says so.
  write(path, { 'mine.txt': 'x\n' });
  expect(await realGit.removeWorktree(main, path)).toBe('dirty');
  expect(existsSync(join(path, 'mine.txt'))).toBe(true);
  rmSync(join(path, 'mine.txt'));
  expect(await realGit.removeWorktree(main, path)).toBe('removed');
  expect(await realGit.removeWorktree(main, path)).toBe('removed'); // gone already: nothing left to remove
  expect(sh(main, 'worktree', 'list', '--porcelain')).toContain(theirs); // no prune: only drover's own path was ever unregistered
  expect(sh(main, 'worktree', 'list', '--porcelain')).not.toContain(path);
});

// G2, the daemon's own look: the `.git` of a worktree is the file git made, naming the git directory the main repository has for it.
test('pointerIntact holds for the file git made and for nothing else: other content, a link, a folder, nothing', async () => {
  const main = repository();
  const wt = worktree(main);
  expect(await realGit.pointerIntact(main, wt)).toBe(true);
  const made = readFileSync(join(wt, '.git'), 'utf8');
  const put = (how: () => void): void => {
    rmSync(join(wt, '.git'), { recursive: true, force: true });
    how();
  };
  mkdirSync(join(wt, '.cache/g'), { recursive: true });
  put(() => writeFileSync(join(wt, '.git'), `gitdir: ${join(wt, '.cache/g')}\n`)); // an agent's own git directory
  expect(await realGit.pointerIntact(main, wt)).toBe(false);
  put(() => writeFileSync(join(wt, '.git'), `${made}core.fsmonitor = x\n`));
  expect(await realGit.pointerIntact(main, wt)).toBe(false);
  writeFileSync(join(wt, 'kept'), made);
  put(() => symlinkSync(join(wt, 'kept'), join(wt, '.git'))); // a link, even to the right text
  expect(await realGit.pointerIntact(main, wt)).toBe(false);
  put(() => mkdirSync(join(wt, '.git')));
  expect(await realGit.pointerIntact(main, wt)).toBe(false);
  put(() => {});
  expect(await realGit.pointerIntact(main, wt)).toBe(false);
  put(() => writeFileSync(join(wt, '.git'), made));
  expect(await realGit.pointerIntact(main, wt)).toBe(true);
});

// Ruling B: the daemon's commit keeps the human's signing setting (a `gpg.program` that could be a worktree's file refuses the ticket's start: repo-config.ts).
test('the daemon\'s commit is signed as the config says: its gpg program is started, no override of commit.gpgsign is passed', async () => {
  const { main, co, tree } = await edited();
  const mark = join(tmp('drover-git-marks-'), 'signed');
  const gpg = trap(join(tmp('drover-git-gpg-'), 'gpg'), mark, 'exit 1'); // the human's own, by its absolute path; it refuses to sign
  sh(main, 'config', 'commit.gpgsign', 'true');
  sh(main, 'config', 'gpg.program', gpg);
  expect(await realGit.commit(co, 'S-1: build', tree, BRANCH, index())).toMatchObject({ ok: false, changed: false });
  expect(ran(mark)).toBe(true);
  expect(readFileSync(new URL('../../src/engine/git.ts', import.meta.url), 'utf8').includes("['commit.gpgsign'")).toBe(false); // no pair that sets it
});

// H1 (last touch 3): git's config-defined hooks (`hook.<name>.command` with `hook.<name>.event`) are not in a hooks folder, so
// `core.hooksPath=/dev/null` does not reach them. drover's git switches each one off by name; a review refuses a config that has any.
const hookConfig = (main: string, command: string): void => {
  sh(main, 'config', 'hook.t.command', command);
  for (const event of ['post-index-change', 'reference-transaction', 'post-checkout']) sh(main, 'config', '--add', 'hook.t.event', event);
};

test.each(['relative', 'absolute'] as const)('a config-defined hook with a %s command: no review worktree is made, and drover\'s own git never runs it', async kind => {
  const { main, mark, path } = withProgram('');
  const own = trap(join(tmp('drover-git-hooks-'), 'hook'), mark);
  const command = kind === 'relative' ? './.tools/run' : own; // the pull request's own file, or the human's hook
  // What drover's own git does in the main checkout and in a worktree with that config: nothing of it runs.
  const plain = join(tmp('drover-git-plain-'), 'wt');
  sh(main, 'worktree', 'add', '-q', '--detach', plain, 'pr');
  hookConfig(main, command);
  expect((await realGit.checkoutRuns(main))!.hooks).toEqual([{ key: 'hook.t.command', command }]);
  const co = await checkout(main, plain);
  expect((await realGit.facts(co))!.head).toBe(sh(main, 'rev-parse', 'pr').trim());
  expect((await realGit.snapshot(co, index()))!.tree).toBe(sh(main, 'rev-parse', 'pr^{tree}').trim());
  expect(await realGit.keepRef({ path: main, gitDir: '' }, 'refs/drover/S-1/01-build/1', { commit: sh(main, 'rev-parse', 'pr').trim() })).not.toBeNull();
  expect(await realGit.addWorktree(main, path, 'pr')).toBe("its git config, as the new worktree reads it, sets hook.t.command to a program that git run there would start among the pull request's files");
  expect(existsSync(path)).toBe(false);
  expect(ran(mark)).toBe(false);
  // The control: a plain git in that worktree does run it (a ref update is enough).
  Bun.spawnSync(['git', 'update-ref', 'refs/control/x', 'HEAD'], { cwd: plain, stdin: 'ignore', timeout: 20_000 });
  expect(ran(mark)).toBe(true);
  rmSync(mark);
  expect(await realGit.removeWorktree(main, plain)).toBe('removed'); // and drover's removal of it does not
  expect(ran(mark)).toBe(false);
});

test('an ordinary ticket\'s worktree with a config-defined hook that names an agent-written file: drover\'s look runs nothing', async () => {
  const main = repository();
  const wt = worktree(main);
  const mark = join(tmp('drover-git-marks-'), 'ran');
  trap(join(wt, 'tools/run'), mark); // the agent's file
  hookConfig(main, './tools/run');
  const co = await checkout(main, wt);
  write(wt, { 'a.txt': 'b\n' });
  expect((await realGit.snapshot(co, index()))).not.toBeNull();
  expect((await realGit.facts(co))!.branch).toBe(BRANCH);
  expect(ran(mark)).toBe(false);
  Bun.spawnSync(['git', 'update-ref', 'refs/control/x', 'HEAD'], { cwd: wt, stdin: 'ignore', timeout: 20_000 }); // the control: a plain git in the worktree
  expect(ran(mark)).toBe(true);
});

test('the daemon\'s start checks, with real git, that its own git runs no config-defined hook; a git it cannot switch them off for refuses the start', async () => {
  expect(await hooksStayOn()).toBe(false); // this git: the wrapper switches them off
  expect(await gitHooksProblem()).toBeNull();
  expect(await gitHooksProblem(async () => true)).toBe('drover cannot switch off the hooks this git reads from its config (hook.<name>.command): its own git commands would run them. Use another git version.');
});

// M3: the read of the config's hook names is part of every wrapped call; when it cannot be made, the call is not made either.
test('a wrapped git call is not made when the config\'s hook names cannot be read', async () => {
  const main = repository();
  const bin = tmp('drover-git-bin-');
  const calls = join(bin, 'calls');
  const realGitBin = Bun.which('git')!;
  // A git that fails exactly that read (exit 3), and is the real one for everything else.
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$*" >> '${calls}'\ncase "$*" in *'--get-regexp ^hook'*) exit 3 ;; esac\nexec '${realGitBin}' "$@"\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    expect(await realGit.facts({ path: main, gitDir: join(main, '.git') })).toBeNull();
    expect(await realGit.snapshot({ path: main, gitDir: join(main, '.git') }, index())).toBeNull();
    const made = readFileSync(calls, 'utf8').split('\n').filter(Boolean);
    expect(made.some(c => c.includes('--get-regexp ^hook'))).toBe(true);
    expect(made.filter(c => /rev-parse -q --verify|symbolic-ref|write-tree|add -A/.test(c))).toEqual([]); // nothing wrapped ran
  } finally {
    process.env.PATH = path;
  }
  expect((await realGit.facts({ path: main, gitDir: join(main, '.git') }))!.branch).toBe('main'); // not remembered: read again, and made
});

// Plan 5 Task 6: a ticket's decision records are read from the judged tree, which is what gets committed.
test('entries lists what lies directly in a folder of a tree, and blob reads a regular file up to a cap', async () => {
  const { wt, co } = await edited({ 'docs/decisions/S-1.md': 'S-1 record\n', 'docs/decisions/sub/x.md': 'x\n', 'docs/decisions/big.md': 'b'.repeat(3000), 'debug.log': 'ignored\n' });
  symlinkSync('S-1.md', join(wt, 'docs/decisions/link.md'));
  mkdirSync(join(wt, 'ldocs'));
  symlinkSync('../docs/decisions', join(wt, 'ldocs/decisions'));
  const tree = (await realGit.snapshot(co, index()))!.tree;
  const found = (await realGit.entries(co, tree, 'docs/decisions'))!;
  expect(found.map(e => [e.name, e.blob === null ? null : e.size])).toEqual([['S-1.md', 11], ['big.md', 3000], ['link.md', null], ['sub', null]]);
  const blob = found[0]!.blob!;
  expect(await realGit.blob(co, blob, 64)).toBe('S-1 record\n');
  expect(await realGit.blob(co, found[1]!.blob!, 2999)).toBeNull(); // over the cap
  expect(await realGit.blob(co, found[1]!.blob!, 3000)).toBe('b'.repeat(3000));
  expect(await realGit.blob(co, 'nosuchblob', 64)).toBeNull();
  // no such folder, a file, and a folder that is a link in the tree: nothing lies in it
  for (const dir of ['nothere', 'a.txt', 'ldocs/decisions', 'docs/decisions/S-1.md']) expect(await realGit.entries(co, tree, dir)).toEqual([]);
  expect(await realGit.entries(co, 'nosuchtree', 'docs/decisions')).toBeNull();
});

// Plan 5 Task 8: the vault's calls take the git directory they are given, as every other call here does.
test('dirty, commitPaths and revertPaths never read a worktree\'s .git pointer and never run a hook', async () => {
  const main = repository();
  const wt = worktree(main);
  const co = await checkout(main, wt);
  // An agent's own git directory in place of the pointer: hooks that `--no-verify` does not skip, and another history.
  const theirs = repository({ 'theirs.txt': 't\n' });
  const marker = join(tmp('drover-git-mark-'), 'ran');
  for (const dir of [join(theirs, '.git'), join(main, '.git')]) for (const hook of ['post-commit', 'prepare-commit-msg', 'reference-transaction']) trap(join(dir, 'hooks', hook), marker);
  const theirHead = sh(theirs, '-c', 'core.hooksPath=/dev/null', 'rev-parse', 'HEAD');
  writeFileSync(join(wt, '.git'), `gitdir: ${join(theirs, '.git')}\n`);
  write(wt, { 'new.txt': 'n\n', 'a.txt': 'changed\n' });
  expect(await realGit.dirty(co)).toEqual(['a.txt', 'new.txt']);
  const made = await realGit.commitPaths(co, ['a.txt', 'new.txt'], `drover: S-1 notes (outcome)\n\ndrover-run: S-1 3 ${'ab'.repeat(16)}`, BRANCH);
  if (!made.ok) throw new Error(made.output);
  const quiet = ['-c', 'core.hooksPath=/dev/null'];
  expect(sh(main, ...quiet, 'rev-parse', BRANCH).trim()).toBe(made.sha); // on the ticket's own branch, in the main repository
  expect(sh(main, ...quiet, 'log', '-1', '--format=%an %s', BRANCH)).toBe('drover drover: S-1 notes (outcome)\n');
  expect(await realGit.dirty(co)).toEqual([]);
  expect(await realGit.revertPaths(co, made.sha, BRANCH)).toEqual({ ok: true, sha: expect.stringMatching(/^[0-9a-f]{40}$/) });
  expect([existsSync(join(wt, 'new.txt')), readFileSync(join(wt, 'a.txt'), 'utf8')]).toEqual([false, 'a\n']);
  expect(sh(main, ...quiet, 'rev-list', '--count', `main..${BRANCH}`)).toBe('2\n');
  expect(realGit.midway(co)).toBe(false);
  expect(ran(marker)).toBe(false);
  expect(sh(theirs, '-c', 'core.hooksPath=/dev/null', 'rev-parse', 'HEAD')).toBe(theirHead);
  sh(wt, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '--allow-empty', '-m', 'by hand'); // a person's git follows the pointer, and its hooks fire
  expect(ran(marker)).toBe(true);
});
