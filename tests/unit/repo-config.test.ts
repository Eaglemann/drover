import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';
import { realGit } from '../../src/engine/git';
import { unsafeConfig } from '../../src/engine/repo-config';
import { createWorktrees } from '../../src/engine/worktrees';
import { checks, setup, teardown } from './helpers';
import { isolate, ran, repository, restore, sh, tmp, trap, worktree, write } from './helpers-git';

// Last touch, item 2: an agent writes files in its ticket's worktree. Where the repository's git config names a program by a relative
// path, any git run in that worktree (herdr's, the human's, a prompt's) starts the agent's file outside every sandbox. Such a repo
// starts no ticket.

beforeAll(() => void isolate());
afterAll(restore);
afterEach(teardown);

const TEXT = (repo: string, key: string, why = 'a relative path') => `${repo}: its git config sets ${key} to ${why}, so git run in a ticket's worktree could start a file an agent can write there, outside any sandbox. Give ${key} one program by its name or its absolute path, with plain arguments, or unset it.`;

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

const SHELL = 'a command with a shell operator or expansion';
const WORD = 'a command that names a relative path';
const ASSIGN = 'a command that starts with a variable assignment';
const VIA = (name: string) => `a command run through ${name}, which can load a file from the folder it runs in`;
test.each<[string, string, string | null]>([
  ['core.hooksPath', '.githooks', 'a relative path'],
  ['core.hooksPath', 'hooks', 'a relative path'],
  ['core.hooksPath', '/opt/hooks', null],
  ['core.hooksPath', '~/hooks', null],
  ['core.fsmonitor', 'tools/watch', WORD],
  ['core.fsmonitor', './watch --all', WORD],
  ['core.fsmonitor', 'sh tools/run', VIA('sh')],
  ['core.fsmonitor', '/opt/watch', null],
  ['core.fsmonitor', 'true', null],
  ['core.fsmonitor', 'fsmonitor-watchman', null],
  ['filter.strip.clean', 'tools/strip %f', WORD],
  ['filter.strip.clean', '"./tools/strip" %f', WORD],
  ['filter.big.smudge', '../bin/big', WORD],
  ['filter.big.process', 'bin/big process', WORD],
  // G1: the whole command is judged, not its first word.
  ['filter.x.clean', 'sh tools/strip', VIA('sh')],
  ['filter.x.clean', 'FOO=1 ./tools/strip', ASSIGN],
  ['filter.x.clean', 'exec ./tools/strip', VIA('exec')],
  ['filter.x.clean', 'cd tools && ./strip', SHELL],
  ['filter.x.clean', 'python3 -m stripmod', VIA('python3')],
  ['filter.x.clean', '/usr/bin/python3 -m stripmod', VIA('python3')],
  ['filter.x.clean', '"/opt/py/bin/python3.12" -m nbstripout', VIA('python3.12')],
  ['filter.x.clean', '/usr/bin/env strip-it', VIA('env')],
  ['filter.x.clean', 'strip-it --config tools/strip.cfg', WORD],
  ['filter.x.clean', 'strip-it ..', WORD],
  ['filter.x.clean', 'strip-it $HOME/x', SHELL],
  ['filter.x.clean', 'strip-it `pwd`', SHELL],
  ['filter.x.clean', 'strip-it > out', SHELL],
  ['filter.x.clean', 'strip-it "unclosed', 'a command whose quotes do not close'],
  ['filter.lfs.clean', 'git-lfs clean -- %f', null],
  ['filter.lfs.process', '/usr/local/bin/git-lfs filter-process', null],
  ['filter.strip.clean', 'cat', null],
  ['filter.off.clean', '', null],
  // Ruling A, the second class: programs only a person's own git command starts (never herdr's status refresh). Refused only for what can
  // start a file of the worktree: a relative path anywhere in the line, and an interpreter or wrapper given no absolute file to run, or `-m`.
  ['diff.x.textconv', './tools/strip', WORD],
  ['diff.x.command', 'tools/run', WORD],
  ['diff.external', './tools/run', WORD],
  ['merge.x.driver', 'tools/merge %O %A %B', WORD],
  ['core.pager', './tools/run', WORD],
  ['core.pager', 'less -FRX', null],
  ['core.pager', 'delta | less', null],
  ['pager.diff', 'tools/pg', WORD],
  ['pager.branch', 'false', null],
  ['core.editor', 'sh -c tools/run', WORD],
  ['core.editor', 'vim', null],
  ['core.editor', 'code --wait', null],
  ['sequence.editor', 'tools/run', WORD],
  ['core.sshCommand', 'tools/ssh -i key', WORD],
  ['core.sshCommand', 'ssh -o BatchMode=yes', null],
  ['credential.helper', '!./tools/run', WORD],
  ['credential.helper', 'osxkeychain', null],
  ['credential.helper', '!/opt/homebrew/bin/gh auth git-credential', null],
  ['credential.helper', '!aws codecommit credential-helper $@', null],
  ['credential.https://example.com.helper', '!tools/run', WORD],
  ['gpg.program', 'tools/gpg', WORD],
  ['gpg.program', '/opt/homebrew/bin/gpg', null],
  ['gpg.ssh.program', './tools/sign', WORD],
  ['alias.st', '!./tools/run', WORD],
  ['alias.st', '!git status -sb', null],
  ['alias.co', 'checkout', null],
  ['alias.lg', '!git log | less', null],
  ['alias.f', '!f() { git log $1; }; f', null],
  ['alias.f', '!f() { ./tools/run "$@"; }; f', WORD],
  ['alias.e', '!FOO=1 git status', null],
  ['alias.x', '!sh tools/x', WORD],
  ['alias.x', '!cd tools && ./x', WORD],
  ['alias.x', '!git log; ../x', WORD],
  ['alias.x', '!python3 -m mod', VIA('python3')],
  ['alias.x', '!python script.py', VIA('python')],
  ['alias.x', '!git status && bash run.sh', VIA('bash')],
  ['alias.x', '!sh /opt/tools/x.sh', null],
  ['alias.x', '!/usr/bin/python3 /opt/tools/x.py --all', null],
  ['alias.x', '!/usr/bin/python3 /opt/tools/x.py -m mod', VIA('python3')],
  ['alias.x', '!env FOO=1 /opt/tools/x', null],
  ['alias.x', '!env node', VIA('env')],
  ['alias.x', '!$HOME/bin/x', null],
])('%s = %p: %p', async (key, value, why) => {
  const main = repository();
  sh(main, 'config', key, value);
  const shown = key.replace('core.hooksPath', 'core.hooksPath').replace('core.sshCommand', 'core.sshcommand').replace('core.fsmonitor', 'core.fsmonitor');
  expect(await unsafeConfig(realGit, 'api', { path: main, gitDir: '' })).toBe(why === null ? null : TEXT('api', shown, why));
});

test('a repository git cannot read is refused too', async () => {
  expect(await unsafeConfig(realGit, 'api', { path: tmp('drover-rc-none-'), gitDir: '' })).toBe('api: drover cannot read its git config (is it a git repository?), so it cannot tell whether git would start a file from a ticket\'s worktree.');
});

test('a ticket is not started on such a repo, and project add warns with the same text', async () => {
  const env = await setup();
  const bad = TEXT('web', 'core.fsmonitor', 'a command that names a relative path');
  env.git.programs = async co => (co.path.endsWith('/web') ? { hooksPath: null, fsmonitor: 'tools/watch', filters: [], others: [] } : { hooksPath: null, fsmonitor: null, filters: [], others: [] });
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await expect(env.engine.startTicket('S-1')).rejects.toMatchObject({ code: 'unsafe_repo_config', message: bad });
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'new', config: null });
  expect(env.herdr.calls.filter(c => c.method === 'createWorktree')).toEqual([]);
  expect(await env.engine.repoWarnings(env.projectRoot)).toEqual([bad]);
  env.git.programs = async () => ({ hooksPath: '/opt/hooks', fsmonitor: null, filters: [], others: [] });
  expect(await env.engine.repoWarnings(env.projectRoot)).toEqual([]);
  await env.engine.startTicket('S-1');
  expect(env.repo.getTicket('S-1')!.state).not.toBe('new');
});

test('the config is read once more as each new worktree sees it: a relative path found only there fails the ticket before any agent starts', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  // As a conditional include does: nothing in the main checkout, a relative hooks folder in the worktree.
  env.git.programs = async co => ({ hooksPath: co.gitDir === '' ? null : '.githooks', fsmonitor: null, filters: [], others: [] });
  await env.engine.startTicket('S-1');
  await env.engine.idle();
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(env.repo.runsFor('S-1')).toEqual([]);
  expect(env.repo.openAsks().find(a => a.kind === 'failed')!.body).toBe(TEXT('api', 'core.hooksPath'));
  expect(env.herdr.calls.filter(c => c.method === 'startAgent' || c.method === 'runInPane')).toEqual([]);
  void createWorktrees;
});

// G2, the tripwire: before a stage's check, and before herdr is asked to open a worktree, the daemon looks at each worktree's `.git`.
test('a worktree whose .git is not the file drover made it with fails the ticket before its check runs, with the reason', async () => {
  const ran = checks();
  const env = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', check: { api: 'true' }, self_audit: false }] }, ran);
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1');
  const run = env.repo.runsFor('S-1').at(-1)!;
  env.git.pointerIntact = async (_main, path) => !path.includes(env.repo.worktreesFor('S-1').find(w => w.repo === 'api')!.path);
  await env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'x' });
  await env.engine.idle();
  expect(ran.calls).toEqual([]);
  expect(env.repo.getRun(run.id)!.state).toBe('failed');
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(env.repo.openAsks().find(a => a.kind === 'failed')!.body).toBe("api: the .git file of its worktree is not the one drover made the worktree with (changed, replaced or gone), so git run there could be led to a git directory of an agent's making. drover runs nothing more on this ticket: look at the worktree before you retry.");
});

// G4: a worktree whose git directory cannot be found cannot be asked what git would run there: it is refused, not passed.
test('a new worktree whose git directory cannot be found fails the ticket', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  env.git.gitDir = async () => null;
  await env.engine.startTicket('S-1');
  await env.engine.idle();
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(env.repo.runsFor('S-1')).toEqual([]);
  expect(env.repo.openAsks().find(a => a.kind === 'failed')!.body).toBe("api: drover cannot find the git directory of its new worktree, so it cannot tell whether git would start a file from that worktree.");
});
