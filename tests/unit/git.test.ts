import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { realGit } from '../../src/engine/git';
import { checkout, isolate, ran, repository, restore, sh, tmp, trap, worktree, write } from './helpers-git';

let home = '';
beforeAll(() => {
  home = isolate();
});
afterAll(restore);

const index = (): string => join(tmp('drover-git-idx-'), 'index');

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
  expect(await realGit.changes(co, t0.tree, t1.tree)).toEqual([{ path: 'a.txt', status: 'M' }, { path: 'b.txt', status: 'D' }, { path: 'c.txt', status: 'A' }]);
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
  expect(await realGit.changes(co, t0.tree, t1.tree)).toEqual([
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
  const r = await realGit.commit(co, 'S-1: build', tree, index());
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
  expect(await realGit.commit(co, 'S-1: build', tree, index())).toEqual({ ok: true, sha: null, tree });
});

test('a rejecting pre-commit hook fails the commit and loses nothing', async () => {
  const { main, wt, co, tree, head } = await edited();
  writeFileSync(join(main, '.git/hooks/pre-commit'), '#!/bin/sh\necho NOPE\nexit 1\n');
  chmodSync(join(main, '.git/hooks/pre-commit'), 0o755);
  const r = await realGit.commit(co, 'S-1: build', tree, index());
  expect(r).toMatchObject({ ok: false, changed: false });
  expect((r as { output: string }).output).toContain('NOPE');
  expect(sh(wt, 'rev-parse', 'HEAD').trim()).toBe(head);
  expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('edited\n');
  expect(existsSync(join(wt, 'new/n.txt'))).toBe(true);
  expect(sh(wt, 'stash', 'list')).toBe('');
  // Once the hook lets it through, the same tree is committed.
  rmSync(join(main, '.git/hooks/pre-commit'));
  expect(await realGit.commit(co, 'S-1: build', tree, index())).toMatchObject({ ok: true, tree });
  expect(sh(wt, 'status', '--porcelain')).toBe('');
});

test('a tree that no longer matches is not committed', async () => {
  const { wt, co, tree, head } = await edited();
  write(wt, { 'a.txt': 'edited again\n' });
  expect(await realGit.commit(co, 'S-1: build', tree, index())).toEqual({ ok: false, changed: true, output: '' });
  expect(sh(wt, 'rev-parse', 'HEAD').trim()).toBe(head);
  expect(sh(wt, 'status', '--porcelain')).toBe(' M a.txt\n?? new/\n'); // nothing was staged
});

test('nothing changed gives sha null and no commit', async () => {
  const main = repository();
  const wt = worktree(main);
  const co = await checkout(main, wt);
  const tree = (await realGit.snapshot(co, index()))!.tree;
  expect(await realGit.commit(co, 'S-1: build', tree, index())).toEqual({ ok: true, sha: null, tree });
  expect(sh(wt, 'log', '--format=%s')).toBe('init\n');
});

test('no configured git user is a failure with git\'s message', async () => {
  const { main, wt, co, tree, head } = await edited();
  sh(main, 'config', '--unset', 'user.name');
  sh(main, 'config', '--unset', 'user.email');
  sh(main, 'config', 'user.useConfigOnly', 'true');
  const r = await realGit.commit(co, 'S-1: build', tree, index());
  expect(r).toMatchObject({ ok: false, changed: false });
  expect((r as { output: string }).output).toMatch(/tell me who you are|no (name|email) was given/i);
  expect(sh(wt, 'rev-parse', 'HEAD').trim()).toBe(head);
  expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('edited\n');
});

test('a locked index refuses the commit and changes nothing', async () => {
  const { wt, co, tree, head } = await edited();
  writeFileSync(join(co.gitDir, 'index.lock'), '');
  const r = await realGit.commit(co, 'S-1: build', tree, index());
  expect(r).toMatchObject({ ok: false, changed: false, output: expect.stringContaining('index is locked') });
  expect(sh(wt, 'rev-parse', 'HEAD').trim()).toBe(head);
  rmSync(join(co.gitDir, 'index.lock'));
  expect(await realGit.commit(co, 'S-1: build', tree, index())).toMatchObject({ ok: true });
});

test('a commit hook past the time limit is killed with what it started, and is a failure', async () => {
  const { main, wt, co, tree, head } = await edited();
  writeFileSync(join(main, '.git/hooks/pre-commit'), '#!/bin/sh\necho waiting\nsleep 30\n');
  chmodSync(join(main, '.git/hooks/pre-commit'), 0o755);
  const started = Date.now();
  const r = await realGit.commit({ ...co, until: Date.now() + 1500 }, 'S-1: build', tree, index());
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
  const r = await realGit.commit(co, 'S-1: build', tree, index());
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
  expect(await realGit.commit(co, 'S-1: build', tree, index())).toMatchObject({ ok: true });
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
    expect(await realGit.changes(co, base, shot.tree)).toEqual([{ path: 'a.txt', status: 'M' }]);
    const r = await realGit.commit(co, 'S-1: build', shot.tree, index());
    expect(r).toMatchObject({ ok: true });
    expect(sh(main, 'cat-file', 'blob', 'HEAD:a.txt')).toBe('two\n');
    // And after the commit: rewritten again, at once, at the same size.
    writeFileSync(join(main, 'a.txt'), 'six\n');
    await Bun.sleep(1100);
    const next = (await realGit.snapshot(co, index()))!;
    expect(await realGit.changes(co, shot.tree, next.tree)).toEqual([{ path: 'a.txt', status: 'M' }]);
    return;
  }
});
