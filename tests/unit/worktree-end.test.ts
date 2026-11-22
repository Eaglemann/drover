import { afterEach, expect, test } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, atWatch, liveRun, teardown } from './helpers';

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
