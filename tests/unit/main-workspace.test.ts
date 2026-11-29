import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { HerdrError } from '../../src/herdr/driver';
import { crashable, crashAt, liveRun, setup, teardown } from './helpers';

afterEach(teardown);

/** A one-stage flow whose worktree creation, as herdr's does, opens a workspace for each repo's main checkout unless one is open. */
async function env() {
  const e = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  e.herdr.opensMainCheckout = true;
  const add = (key: string) => e.engine.addTicket({ project: 'shop', key, title: `T ${key}`, body: 'B' });
  const finish = async (key: string) => {
    await e.engine.agentDone({ runId: e.repo.runsFor(key).at(-1)!.id }, { status: 'pass', summary: 'ok' });
    await e.engine.idle();
    expect(e.repo.getTicket(key)!.state).toBe('done');
  };
  const main = async (name: 'api' | 'web') => {
    const path = join(e.projectRoot, 'repos', name);
    const ws = (await e.herdr.snapshot()).find(p => p.workspacePath === path)!;
    return { path, workspaceId: ws.workspaceId, paneId: ws.paneId, terminalId: ws.terminalId! };
  };
  const closed = () => e.herdr.calls.filter(c => c.method === 'closeWorkspace').map(c => c.args[0]);
  const logged = (action: string) => e.repo.logFor(null).filter(l => l.action === action);
  return { ...e, add, finish, main, closed, logged };
}

test('the main checkout workspace herdr opened for a ticket is closed when its last worktree goes', async () => {
  const e = await env();
  await e.add('S-1');
  await e.engine.startTicket('S-1');
  const api = await e.main('api');
  const web = await e.main('web');
  expect(e.repo.mainWorkspaces()).toEqual([
    { repoPath: api.path, workspaceId: api.workspaceId, terminalId: api.terminalId }, { repoPath: web.path, workspaceId: web.workspaceId, terminalId: web.terminalId },
  ]);
  await e.finish('S-1');
  expect(e.closed()).toEqual([]); // a done ticket keeps its worktrees until it is closed
  await e.engine.closeTicket('S-1');
  expect(e.closed()).toEqual([api.workspaceId, web.workspaceId]);
  expect(e.repo.mainWorkspaces()).toEqual([]);
  expect(e.logged('workspace.close').map(l => l.reason)).toEqual([api.path, web.path]);
  expect((await e.herdr.snapshot()).some(p => p.workspacePath === api.path || p.workspacePath === web.path)).toBe(false);
});

test('one that was open before drover created the worktree is never recorded or closed', async () => {
  const e = await env();
  await e.add('S-1');
  const before = await e.herdr.openWorktree(join(e.projectRoot, 'repos', 'api')); // the human had the api checkout open in herdr
  await e.engine.startTicket('S-1');
  const web = await e.main('web');
  expect(e.repo.mainWorkspaces()).toEqual([{ repoPath: web.path, workspaceId: web.workspaceId, terminalId: web.terminalId }]);
  await e.engine.cancelTicket('S-1');
  expect(e.closed()).toEqual([web.workspaceId]);
  expect((await e.herdr.snapshot()).some(p => p.workspaceId === before.workspaceId)).toBe(true);
});

test('one with a second pane, or an agent, is kept', async () => {
  const e = await env();
  await e.add('S-1');
  await e.engine.startTicket('S-1');
  const api = await e.main('api');
  const web = await e.main('web');
  const extra = await e.herdr.splitPane(api.paneId); // the human works in the api checkout
  e.herdr.setStatus(web.paneId, 'idle'); // an agent runs in the web checkout
  await e.finish('S-1');
  await e.engine.closeTicket('S-1');
  await e.engine.closeTicket('S-1');
  expect(e.closed()).toEqual([]);
  expect(e.repo.mainWorkspaces().map(m => m.workspaceId)).toEqual([api.workspaceId, web.workspaceId]);
  expect(e.logged('workspace.keep').map(l => l.reason)).toEqual([expect.stringContaining(api.path), expect.stringContaining(web.path)]); // once per daemon run
  e.herdr.killPane(extra);
  e.herdr.setStatus(web.paneId, 'none');
  await e.engine.closeTicket('S-1');
  expect(e.closed()).toEqual([api.workspaceId, web.workspaceId]);
  expect(e.repo.mainWorkspaces()).toEqual([]);
});

test('it stays while another ticket still has a worktree of that repo', async () => {
  const e = await env();
  await e.add('S-1');
  await e.add('S-2');
  await e.engine.startTicket('S-1');
  await e.engine.startTicket('S-2');
  const api = await e.main('api');
  await e.finish('S-1');
  await e.engine.closeTicket('S-1');
  expect(e.closed()).toEqual([]);
  expect(e.repo.mainWorkspaces().map(m => m.workspaceId)).toContain(api.workspaceId);
  await e.engine.cancelTicket('S-2');
  expect(e.closed()).toContain(api.workspaceId);
  expect(e.repo.mainWorkspaces()).toEqual([]);
});

test('a recorded one that is gone, or whose id now names another checkout, has its record dropped and is never closed', async () => {
  const e = await env();
  await e.add('S-1');
  await e.engine.startTicket('S-1');
  const api = await e.main('api');
  const web = await e.main('web');
  e.herdr.closeWorkspaceByUser(api.workspaceId);
  e.herdr.recycleWorkspace(web.workspaceId); // herdr restarted: the id names something else now
  expect(liveRun(e.repo)).toBeDefined();
  await e.engine.cancelTicket('S-1');
  expect(e.closed()).toEqual([]);
  expect(e.repo.mainWorkspaces()).toEqual([]);
});

test('after a herdr restart one that looks the same (same id, same checkout, one idle pane) is kept: its terminal is not the one recorded', async () => {
  const e = await env();
  await e.add('S-1');
  await e.engine.startTicket('S-1');
  const api = await e.main('api');
  e.herdr.restart(); // every pane on a new terminal
  e.herdr.recycleWorkspace(api.workspaceId, api.path); // the human opened that checkout again and got the same id
  await e.engine.cancelTicket('S-1');
  expect(e.closed()).not.toContain(api.workspaceId);
  expect(e.repo.mainWorkspaces().map(m => m.workspaceId)).toContain(api.workspaceId);
  expect(e.logged('workspace.keep').map(l => l.reason)).toContainEqual(expect.stringContaining(api.path));
});

test('one whose pane runs something besides its shell, or whose processes cannot be read, is kept', async () => {
  const e = await env();
  await e.add('S-1');
  await e.engine.startTicket('S-1');
  const api = await e.main('api');
  const web = await e.main('web');
  e.herdr.setBusy(api.paneId); // a dev server the human started in it
  await e.finish('S-1');
  const unreadable = e.herdr.paneIdle.bind(e.herdr);
  e.herdr.paneIdle = async id => (id === web.paneId ? Promise.reject(new HerdrError('failed', 'process-info failed')) : unreadable(id));
  await e.engine.closeTicket('S-1');
  expect(e.closed()).toEqual([]);
  expect(e.logged('workspace.keep').map(l => l.reason)).toEqual([expect.stringContaining(api.path), expect.stringContaining(web.path)]);
  e.herdr.setBusy(api.paneId, false);
  e.herdr.paneIdle = unreadable;
  await e.engine.closeTicket('S-1');
  expect(e.closed()).toEqual([api.workspaceId, web.workspaceId]);
});

test('herdr refusing to close it while another worktree workspace is linked to it is a keep, logged once, not an error', async () => {
  const e = await env();
  await e.add('S-1');
  await e.engine.startTicket('S-1');
  const api = await e.main('api');
  await e.finish('S-1');
  const refuse = () => e.herdr.failNext('closeWorkspace', new HerdrError('in_use', 'workspace has linked worktree workspaces; use --group (close_group=true in the API) to close the group'));
  refuse();
  await e.engine.closeTicket('S-1');
  refuse();
  await e.engine.closeTicket('S-1'); // the refusal is for the first one closed, api
  expect(e.repo.mainWorkspaces().map(m => m.workspaceId)).toEqual([api.workspaceId]);
  expect(e.logged('workspace.keep').map(l => l.reason)).toEqual([expect.stringContaining(api.path)]);
  expect(e.logged('herdr.error')).toEqual([]);
});

test('after a daemon died right after herdr made a worktree, the main checkout workspace herdr opened for it is recorded, and closed with the ticket (C2)', async () => {
  crashable();
  const e = await env();
  // As herdr's `worktree create` does it with git: a branch checked out once is not made again, and git tells each checkout's branch.
  const made = new Map<string, { main: string; branch: string }>();
  const create = e.herdr.createWorktree.bind(e.herdr);
  e.herdr.createWorktree = async (main, branch) => {
    if ([...made.values()].some(m => m.main === main && m.branch === branch)) throw new Error(`fatal: '${branch}' is already checked out`);
    const wt = await create(main, branch);
    made.set(wt.path, { main, branch });
    return wt;
  };
  const branch = e.git.branch;
  e.git.branch = async (path, main) => (made.get(path)?.main === main ? made.get(path)!.branch : branch(path, main));
  await e.add('S-1');
  const engine = await crashAt('worktree.created', e, () => e.engine.startTicket('S-1'));
  expect(e.repo.logFor('S-1').filter(l => l.action === 'worktree.adopt')).toHaveLength(1);
  const [api, web] = [await e.main('api'), await e.main('web')];
  expect(e.repo.mainWorkspaces().map(m => m.workspaceId).sort()).toEqual([api.workspaceId, web.workspaceId].sort());
  await engine.agentDone({ runId: e.repo.runsFor('S-1').at(-1)!.id }, { status: 'pass', summary: 'ok' });
  await engine.idle();
  await engine.closeTicket('S-1');
  expect(e.closed().sort()).toEqual([api.workspaceId, web.workspaceId].sort());
  expect((await e.herdr.snapshot()).some(p => p.workspacePath === api.path)).toBe(false);
});
