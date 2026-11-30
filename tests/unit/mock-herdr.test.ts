import { afterEach, beforeEach, expect, test } from 'bun:test';
import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { HerdrError } from '../../src/herdr/driver';
import { MockHerdr } from '../../src/herdr/mock';

let h: MockHerdr;
beforeEach(() => {
  h = new MockHerdr();
});
afterEach(() => h.cleanup());

async function worktree() {
  return h.createWorktree('/repo', 'feat/x');
}
async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(HerdrError);
    return (e as HerdrError).code;
  }
  return 'resolved';
}

test('ensureReady resolves', async () => {
  await h.ensureReady();
});

test('createWorktree returns ids, a real temp dir and a root pane with status none', async () => {
  const a = await worktree();
  const b = await worktree();
  expect(a.workspaceId).toBe('w1');
  expect(b.workspaceId).toBe('w2');
  expect(a.rootPaneId).toBe('w1:p1');
  expect(b.rootPaneId).toBe('w2:p1');
  expect(a.path.startsWith(tmpdir()) || a.path.startsWith('/private' + tmpdir())).toBe(true);
  expect(statSync(a.path).isDirectory()).toBe(true);
  expect(a.path).not.toBe(b.path);
  const snap = await h.snapshot();
  expect(snap).toContainEqual({ paneId: 'w1:p1', workspaceId: 'w1', status: 'none', workspacePath: a.path, terminalId: expect.any(String) });
});

test('splitPane adds a pane in the same workspace; unknown pane rejects', async () => {
  const w = await worktree();
  expect(await h.splitPane(w.rootPaneId)).toBe('w1:p2');
  expect(await h.splitPane(w.rootPaneId)).toBe('w1:p3');
  expect(await h.snapshot()).toContainEqual(expect.objectContaining({ paneId: 'w1:p2', workspaceId: 'w1', status: 'none' }));
  expect(await code(h.splitPane('nope'))).toBe('failed');
});

test('closePane removes the pane and is idempotent', async () => {
  const w = await worktree();
  await h.closePane(w.rootPaneId);
  await h.closePane(w.rootPaneId);
  expect(await h.snapshot()).toEqual([]);
  expect(h.calls.filter(c => c.method === 'closePane')).toHaveLength(2);
});

test('startAgent sets idle; runInPane keeps none; prompt and runInPane are recorded', async () => {
  const w = await worktree();
  const p2 = await h.splitPane(w.rootPaneId);
  await h.startAgent(w.rootPaneId, 'claude', ['--x']);
  await h.runInPane(p2, 'make test');
  await h.prompt(w.rootPaneId, 'do it');
  const snap = await h.snapshot();
  expect(snap.find(p => p.paneId === w.rootPaneId)?.status).toBe('idle');
  expect(snap.find(p => p.paneId === p2)?.status).toBe('none');
  expect(h.prompts(w.rootPaneId)).toEqual(['do it']);
  expect(h.commands(p2)).toEqual(['make test']);
  expect(h.prompts(p2)).toEqual([]);
});

test('startAgent, runInPane and prompt reject for an unknown pane', async () => {
  expect(await code(h.startAgent('x', 'codex', []))).toBe('failed');
  expect(await code(h.runInPane('x', 'ls'))).toBe('failed');
  expect(await code(h.prompt('x', 'hi'))).toBe('failed');
});

test('read returns the last N recorded lines joined by newlines', async () => {
  const w = await worktree();
  await h.runInPane(w.rootPaneId, 'one');
  await h.prompt(w.rootPaneId, 'two');
  await h.runInPane(w.rootPaneId, 'three');
  expect(await h.read(w.rootPaneId, 10)).toBe('one\ntwo\nthree');
  expect(await h.read(w.rootPaneId, 2)).toBe('two\nthree');
  await expect(h.read('gone', 5)).rejects.toMatchObject({ code: 'failed' }); // as herdr's pane_not_found
});

test('snapshot reflects setStatus and omits a killed pane without recording closePane', async () => {
  const w = await worktree();
  const p2 = await h.splitPane(w.rootPaneId);
  h.setStatus(w.rootPaneId, 'working');
  h.killPane(p2);
  expect(await h.snapshot()).toMatchObject([{ paneId: w.rootPaneId, workspaceId: w.workspaceId, status: 'working' }]);
  expect(h.calls.some(c => c.method === 'closePane')).toBe(false);
});

test('prompts and commands survive close and kill', async () => {
  const w = await worktree();
  const p2 = await h.splitPane(w.rootPaneId);
  await h.prompt(w.rootPaneId, 'a');
  await h.runInPane(p2, 'b');
  await h.closePane(w.rootPaneId);
  h.killPane(p2);
  expect(h.prompts(w.rootPaneId)).toEqual(['a']);
  expect(h.commands(p2)).toEqual(['b']);
});

test('removeWorktree rejects dirty after markDirty and keeps the panes', async () => {
  const w = await worktree();
  h.markDirty(w.workspaceId);
  expect(await code(h.removeWorktree(w.workspaceId))).toBe('dirty');
  expect(await h.snapshot()).toHaveLength(1);
});

test('removeWorktree removes the workspace and its panes; unknown workspace resolves', async () => {
  const w = await worktree();
  const other = await worktree();
  await h.splitPane(w.rootPaneId);
  await h.removeWorktree(w.workspaceId);
  await h.removeWorktree('w99');
  expect(await h.snapshot()).toMatchObject([{ paneId: other.rootPaneId, workspaceId: other.workspaceId, status: 'none' }]);
});

test('onChange callbacks run on fire', () => {
  let n = 0;
  h.onChange(() => n++);
  h.onChange(() => n += 10);
  h.fire();
  expect(n).toBe(11);
});

test('calls records every method in order, including failures', async () => {
  const w = await worktree();
  await code(h.splitPane('nope'));
  await h.prompt(w.rootPaneId, 'hi');
  expect(h.calls.map(c => c.method)).toEqual(['createWorktree', 'splitPane', 'prompt']);
  expect(h.calls[0].args).toEqual(['/repo', 'feat/x']);
  expect(h.calls[2].args).toEqual([w.rootPaneId, 'hi']);
});

test('cleanup deletes the temp dirs it created', async () => {
  const w = await worktree();
  h.cleanup();
  expect(() => statSync(w.path)).toThrow();
});

test('failNext rejects the next call of that method once, and still records it', async () => {
  const wt = await worktree();
  h.failNext('splitPane');
  expect(await code(h.splitPane(wt.rootPaneId))).toBe('failed');
  expect(h.calls.filter(c => c.method === 'splitPane').length).toBe(1);
  expect(await h.splitPane(wt.rootPaneId)).toBe(`${wt.workspaceId}:p2`);
  const custom = new HerdrError('dirty', 'custom');
  h.failNext('closePane', custom);
  await expect(h.closePane('x')).rejects.toBe(custom);
});

test('openWorktree returns the open workspace of a checkout, or opens one; a path that is not there rejects', async () => {
  const w = await worktree();
  expect(await h.openWorktree(w.path)).toEqual(w);
  h.closeWorkspaceByUser(w.workspaceId);
  expect((await h.snapshot()).some(p => p.workspaceId === w.workspaceId)).toBe(false);
  const again = await h.openWorktree(w.path);
  expect(again).toMatchObject({ path: w.path, workspaceId: 'w2', rootPaneId: 'w2:p1' });
  expect(await code(h.openWorktree('/no/such/checkout'))).toBe('failed');
});

test('id reuse and restarts can be simulated', async () => {
  const w = await worktree();
  const pane = await h.splitPane(w.rootPaneId);
  h.killPane(pane);
  const stranger = h.recyclePane(pane);
  expect((await h.snapshot()).find(p => p.paneId === pane)).toMatchObject({ workspaceId: stranger, workspacePath: '/somewhere/else' });
  const root = h.recycleWorkspace(w.workspaceId, '/other/checkout');
  expect((await h.snapshot()).filter(p => p.workspaceId === w.workspaceId)).toMatchObject([{ paneId: root, workspacePath: '/other/checkout' }]);
  const before = (await h.snapshot()).map(p => p.terminalId);
  let reconnects = 0;
  h.onReconnect(() => reconnects++);
  h.restart();
  const after = await h.snapshot();
  expect(after.map(p => p.paneId)).toHaveLength(before.length);
  expect(after.some(p => before.includes(p.terminalId))).toBe(false);
  expect(reconnects).toBe(1);
  expect(await h.socketPath()).toBe('/mock/herdr.sock');
});

test('closeWorkspace, focusPane and the plugin methods are recorded; closeWorkspace closes the panes and leaves the checkout', async () => {
  const w = await worktree();
  await h.focusPane(w.rootPaneId);
  await h.closeWorkspace(w.workspaceId);
  await h.closeWorkspace(w.workspaceId); // already gone: no error
  expect((await h.snapshot()).some(p => p.workspaceId === w.workspaceId)).toBe(false);
  expect(statSync(w.path).isDirectory()).toBe(true);
  expect(h.calls.filter(c => ['focusPane', 'closeWorkspace'].includes(c.method)).map(c => [c.method, ...c.args]))
    .toEqual([['focusPane', w.rootPaneId], ['closeWorkspace', w.workspaceId], ['closeWorkspace', w.workspaceId]]);

  expect(await h.plugins()).toEqual([]);
  h.addPlugin('herdr-reviewr', ['review']);
  expect(await h.linkPlugin(process.cwd())).toEqual({ pluginId: 'drover', warnings: [] }); // the manifest in that folder
  expect(await h.plugins()).toEqual([{ pluginId: 'herdr-reviewr', name: 'herdr-reviewr', panes: ['review'] }, { pluginId: 'drover', name: 'drover', panes: ['board'] }]);
  const other = await worktree();
  const split = await h.openPluginPane('drover', 'board', { targetPaneId: other.rootPaneId, placement: 'split' });
  const tab = await h.openPluginPane('drover', 'board', { workspaceId: other.workspaceId, placement: 'tab' });
  expect([split, tab]).toEqual([`${other.workspaceId}:p2`, `${other.workspaceId}:p3`]);
  expect(await code(h.openPluginPane('nope', 'board', { placement: 'tab', workspaceId: other.workspaceId }))).toBe('failed');
});

test('with opensMainCheckout, createWorktree also opens a workspace for the main checkout, as herdr does, unless one is open', async () => {
  h.opensMainCheckout = true;
  const a = await h.createWorktree('/repo', 'feat/a');
  const b = await h.createWorktree('/repo', 'feat/b');
  const mains = (await h.snapshot()).filter(p => p.workspacePath === '/repo');
  expect(mains).toHaveLength(1);
  expect([a.workspaceId, b.workspaceId]).not.toContain(mains[0]!.workspaceId);
});

test('paneIdle says whether the pane runs only its shell (setBusy) and is recorded', async () => {
  const w = await worktree();
  expect(await h.paneIdle(w.rootPaneId)).toBe(true);
  h.setBusy(w.rootPaneId);
  expect(await h.paneIdle(w.rootPaneId)).toBe(false);
  expect(h.calls.filter(c => c.method === 'paneIdle')).toHaveLength(2);
  expect(await code(h.paneIdle('w9:p9'))).toBe('failed');
});

test('the mock records labels, renames, a workspace focus and a notification', async () => {
  const wt = await h.createWorktree('/repo', 'feat/x', 'S-1 api');
  await h.renamePane(wt.rootPaneId, 'S-1 build minimalist');
  await h.renameWorkspace(wt.workspaceId, 'S-1 api');
  await h.focusWorkspace(wt.workspaceId);
  await h.notify('S-1 needs you', 'approve: spec ready', 'request');
  expect(h.calls.map(c => c.method)).toEqual(['createWorktree', 'renamePane', 'renameWorkspace', 'focusWorkspace', 'notify']);
  expect(h.calls[0]!.args).toEqual(['/repo', 'feat/x', 'S-1 api']);
  expect(h.calls[4]!.args).toEqual(['S-1 needs you', 'approve: spec ready', 'request']);
});

test('createWorktree without a label records two arguments, as before', async () => {
  await h.createWorktree('/repo', 'feat/x');
  expect(h.calls[0]!.args).toEqual(['/repo', 'feat/x']);
});
