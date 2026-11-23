import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';
import { realGit } from '../../src/engine/git';
import { unsafeConfig } from '../../src/engine/repo-config';
import { createWorktrees } from '../../src/engine/worktrees';
import { setup, teardown } from './helpers';
import { isolate, ran, repository, restore, sh, tmp, trap, worktree, write } from './helpers-git';

// Last touch, item 2: an agent writes files in its ticket's worktree. Where the repository's git config names a program by a relative
// path, any git run in that worktree (herdr's, the human's, a prompt's) starts the agent's file outside every sandbox. Such a repo
// starts no ticket.

beforeAll(() => void isolate());
afterAll(restore);
afterEach(teardown);

const TEXT = (repo: string, key: string) => `${repo}: its git config sets ${key} to a relative path, so git run in a ticket's worktree would start a file an agent can write there, outside any sandbox. Make ${key} an absolute path or unset it.`;

test('the mechanism, with real git: a relative core.fsmonitor or clean filter runs a file the agent wrote in its worktree', () => {
  for (const config of [['core.fsmonitor', 'tools/run'], ['filter.x.clean', './tools/run']]) {
    const main = repository({ 'a.txt': 'a\n', '.gitattributes': '*.txt filter=x\n' });
    const wt = worktree(main);
    sh(main, 'config', ...config); // set once the worktree is there: herdr's own add would already look for the program
    const mark = join(tmp('drover-rc-marks-'), 'ran');
    trap(join(wt, 'tools/run'), mark, config[0] === 'core.fsmonitor' ? '' : 'cat'); // the agent's file
    write(wt, { 'a.txt': 'b\n' }); // the same size: git must read it, through the filter, to tell
    Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: wt, stdin: 'ignore', timeout: 20_000 });
    expect(ran(mark)).toBe(true);
  }
});

test.each<[string, string, string | null]>([
  ['core.hooksPath', '.githooks', 'core.hooksPath'],
  ['core.hooksPath', 'hooks', 'core.hooksPath'],
  ['core.hooksPath', '/opt/hooks', null],
  ['core.hooksPath', '~/hooks', null],
  ['core.fsmonitor', 'tools/watch', 'core.fsmonitor'],
  ['core.fsmonitor', './watch --all', 'core.fsmonitor'],
  ['core.fsmonitor', '/opt/watch', null],
  ['core.fsmonitor', 'true', null],
  ['core.fsmonitor', 'fsmonitor-watchman', null],
  ['filter.strip.clean', 'tools/strip %f', 'filter.strip.clean'],
  ['filter.strip.clean', '"./tools/strip" %f', 'filter.strip.clean'],
  ['filter.big.smudge', '../bin/big', 'filter.big.smudge'],
  ['filter.big.process', 'bin/big process', 'filter.big.process'],
  ['filter.lfs.clean', 'git-lfs clean -- %f', null],
  ['filter.lfs.process', '/usr/local/bin/git-lfs filter-process', null],
  ['filter.off.clean', '', null],
])('%s = %p: %p is refused', async (key, value, refused) => {
  const main = repository();
  sh(main, 'config', key, value);
  expect(await unsafeConfig(realGit, 'api', { path: main, gitDir: '' })).toBe(refused === null ? null : TEXT('api', refused));
});

test('a repository git cannot read is refused too', async () => {
  expect(await unsafeConfig(realGit, 'api', { path: tmp('drover-rc-none-'), gitDir: '' })).toBe('api: drover cannot read its git config (is it a git repository?), so it cannot tell whether git would start a file from a ticket\'s worktree.');
});

test('a ticket is not started on such a repo, and project add warns with the same text', async () => {
  const env = await setup();
  const bad = TEXT('web', 'core.fsmonitor');
  env.git.programs = async co => (co.path.endsWith('/web') ? { hooksPath: null, fsmonitor: 'tools/watch', filters: [] } : { hooksPath: null, fsmonitor: null, filters: [] });
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await expect(env.engine.startTicket('S-1')).rejects.toMatchObject({ code: 'unsafe_repo_config', message: bad });
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'new', config: null });
  expect(env.herdr.calls.filter(c => c.method === 'createWorktree')).toEqual([]);
  expect(await env.engine.repoWarnings(env.projectRoot)).toEqual([bad]);
  env.git.programs = async () => ({ hooksPath: '/opt/hooks', fsmonitor: null, filters: [] });
  expect(await env.engine.repoWarnings(env.projectRoot)).toEqual([]);
  await env.engine.startTicket('S-1');
  expect(env.repo.getTicket('S-1')!.state).not.toBe('new');
});

test('the config is read once more as each new worktree sees it: a relative path found only there fails the ticket before any agent starts', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  // As a conditional include does: nothing in the main checkout, a relative hooks folder in the worktree.
  env.git.programs = async co => ({ hooksPath: co.gitDir === '' ? null : '.githooks', fsmonitor: null, filters: [] });
  await env.engine.startTicket('S-1');
  await env.engine.idle();
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(env.repo.runsFor('S-1')).toEqual([]);
  expect(env.repo.openAsks().find(a => a.kind === 'failed')!.body).toBe(TEXT('api', 'core.hooksPath'));
  expect(env.herdr.calls.filter(c => c.method === 'startAgent' || c.method === 'runInPane')).toEqual([]);
  void createWorktrees;
});
