import { afterEach, expect, test } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { Engine } from '../../src/engine/engine';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, atWatch, checks, liveRun, teardown } from './helpers';

// A ticket's worktrees at its end (control.ts `finishTicket`), and a worktree whose workspace is gone from herdr (worktrees.ts `removeWorktree`).

afterEach(teardown);

const logged = (repo: Repo, action: string) => repo.logFor('S-1').filter(e => e.action === action);

test('a worktree whose workspace is gone but whose checkout is the ticket\'s branch is reopened and removed', async () => {
  const { repo, herdr, pr, url, poll } = await atWatch();
  const wt = repo.worktreesFor('S-1')[0]!;
  herdr.closeWorkspaceByUser(wt.workspaceId); // gone from herdr; the folder exists, and the fake git says it is on the ticket's branch
  expect(existsSync(wt.path)).toBe(true);
  pr.prs[url('api')]!.state = 'merged';
  const from = herdr.calls.length;
  await poll(); // the ticket is done: `finishTicket`
  expect(repo.getTicket('S-1')!.state).toBe('done');
  const calls = herdr.calls.slice(from).filter(c => c.method === 'openWorktree' || c.method === 'removeWorktree');
  expect(calls.map(c => c.method)).toEqual(['openWorktree', 'removeWorktree']);
  expect(calls[0]!.args).toEqual([wt.path]);
  expect(calls[1]!.args).not.toEqual([wt.workspaceId]); // the workspace herdr opened just now, not the id recorded before
  expect(logged(repo, 'worktree.reopen')).toHaveLength(1);
  expect(logged(repo, 'worktree.remove')).toHaveLength(1);
  expect(logged(repo, 'worktree.gone')).toEqual([]);
  expect(repo.worktreesFor('S-1')).toEqual([]);
  expect(existsSync(wt.path)).toBe(false);
});

test('a gone workspace whose folder is on another branch, or is no folder, only loses its record', async () => {
  const { repo, herdr, pr, git, url, poll } = await atWatch({ repos: ['api', 'web'] });
  const [api, web] = ['api', 'web'].map(name => repo.worktreesFor('S-1').find(w => w.repo === name)!) as [ReturnType<Repo['worktreesFor']>[number], ReturnType<Repo['worktreesFor']>[number]];
  herdr.closeWorkspaceByUser(api.workspaceId);
  herdr.closeWorkspaceByUser(web.workspaceId);
  const branch = git.branch;
  git.branch = async (path, main) => (path === api.path ? 'main' : branch(path, main)); // someone switched api's checkout
  rmSync(web.path, { recursive: true, force: true });
  pr.prs[url('api')]!.state = 'merged';
  pr.prs[url('web')]!.state = 'merged';
  await poll();
  expect(repo.getTicket('S-1')!.state).toBe('done');
  expect(herdr.calls.filter(c => c.method === 'openWorktree')).toEqual([]);
  expect(repo.logFor('S-1').filter(e => e.action === 'worktree.gone')).toHaveLength(2);
  expect(repo.worktreesFor('S-1')).toEqual([]);
  expect(existsSync(api.path)).toBe(true); // what is on disk was left
});

test('a worktree that herdr cannot open again keeps its record', async () => {
  const { repo, herdr, pr, url, poll } = await atWatch();
  herdr.closeWorkspaceByUser(repo.worktreesFor('S-1')[0]!.workspaceId);
  herdr.failNext('openWorktree');
  pr.prs[url('api')]!.state = 'merged';
  await poll();
  expect(repo.getTicket('S-1')!.state).toBe('done');
  expect(repo.worktreesFor('S-1').map(w => w.repo)).toEqual(['api']);
  expect(logged(repo, 'herdr.error').at(-1)!.reason).toContain('api');
  expect(herdr.calls.filter(c => c.method === 'removeWorktree')).toEqual([]);
});

test('a reopened worktree that is dirty is kept, under the workspace herdr opened', async () => {
  const { repo, herdr, pr, url, poll } = await atWatch();
  const wt = repo.worktreesFor('S-1')[0]!;
  herdr.markDirty(wt.workspaceId);
  herdr.closeWorkspaceByUser(wt.workspaceId);
  pr.prs[url('api')]!.state = 'merged';
  await poll();
  expect(repo.getTicket('S-1')!.state).toBe('done');
  const removed = herdr.calls.filter(c => c.method === 'removeWorktree').map(c => c.args[0]);
  expect(removed).toHaveLength(1);
  expect(removed[0]).not.toBe(wt.workspaceId);
  expect(repo.worktreesFor('S-1')).toEqual([expect.objectContaining({ repo: 'api', workspaceId: removed[0], kept: true })]);
  expect(logged(repo, 'worktree.reopen')).toHaveLength(1);
  expect(logged(repo, 'worktree.keep')).toHaveLength(1);
  expect(existsSync(wt.path)).toBe(true);
});

test('a worktree whose folder another workspace is open on is not adopted: its record stays, said once', async () => {
  const { engine, repo, herdr, pr, url, poll } = await atWatch();
  const wt = repo.worktreesFor('S-1')[0]!;
  herdr.closeWorkspaceByUser(wt.workspaceId);
  const theirs = await herdr.openWorktree(wt.path); // the human opened the checkout again by hand
  const from = herdr.calls.length;
  pr.prs[url('api')]!.state = 'merged';
  await poll();
  expect(repo.getTicket('S-1')!.state).toBe('done');
  expect((await engine.closeTicket('S-1')).worktrees.map(w => w.outcome)).toEqual(['failed']);
  expect(herdr.calls.slice(from).filter(c => c.method === 'openWorktree' || c.method === 'removeWorktree')).toEqual([]);
  expect(repo.worktreesFor('S-1').map(w => w.workspaceId)).toEqual([wt.workspaceId]);
  expect(logged(repo, 'worktree.foreign')).toHaveLength(1);
  expect(logged(repo, 'worktree.gone')).toEqual([]);
  expect((await herdr.snapshot()).some(p => p.workspaceId === theirs.workspaceId)).toBe(true);
  expect(existsSync(wt.path)).toBe(true);
});

test('a cleanup that could not read herdr says so in the ticket\'s log, and a daemon that starts does it', async () => {
  const { repo, herdr, pr, clock, git, url, poll } = await atWatch();
  const snapshot = herdr.snapshot.bind(herdr);
  herdr.snapshot = async () => { throw new Error('herdr is down'); };
  pr.prs[url('api')]!.state = 'merged';
  await poll();
  expect(repo.getTicket('S-1')!.state).toBe('done');
  expect(repo.worktreesFor('S-1').map(w => w.repo)).toEqual(['api']);
  expect(logged(repo, 'worktree.unread')).toHaveLength(1);
  herdr.snapshot = snapshot;
  const engine = new Engine({ repo, herdr, clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr, git });
  await engine.reconcile();
  await engine.idle();
  expect(repo.worktreesFor('S-1')).toEqual([]);
  expect(logged(repo, 'worktree.remove').map(e => e.reason)).toEqual(['api: ticket done']);
  expect(logged(repo, 'recover.remove').map(e => e.reason)).toEqual(['api']);
});

test('a restarted daemon leaves the worktrees of a done ticket of a flow without watch alone', async () => {
  const { engine, repo, herdr, clock, pr, git } = await atStage('S-1', 'pr');
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ok' });
  await answer(engine, repo, 'S-1', 'approve');
  expect(repo.getTicket('S-1')!.state).toBe('done');
  const next = new Engine({ repo, herdr, clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr, git });
  await next.reconcile();
  await next.idle();
  expect(repo.worktreesFor('S-1').map(w => w.repo)).toEqual(['api', 'web']);
  expect(herdr.calls.filter(c => c.method === 'removeWorktree')).toEqual([]);
});

test('a done ticket of a flow without watch keeps its worktrees until ticket close', async () => {
  const { engine, repo, herdr } = await atStage('S-1', 'pr'); // the shop fixture as it is: its last stage is pr
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ok' });
  await answer(engine, repo, 'S-1', 'approve');
  expect(repo.getTicket('S-1')!.state).toBe('done');
  expect(repo.worktreesFor('S-1').map(w => w.repo)).toEqual(['api', 'web']);
  expect(herdr.calls.filter(c => c.method === 'removeWorktree')).toEqual([]);
  const report = await engine.closeTicket('S-1');
  expect(report.worktrees.map(w => w.outcome)).toEqual(['removed', 'removed']);
});
