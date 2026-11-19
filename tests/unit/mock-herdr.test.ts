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
  expect(snap).toContainEqual({ paneId: 'w1:p1', workspaceId: 'w1', status: 'none' });
});

test('splitPane adds a pane in the same workspace; unknown pane rejects', async () => {
  const w = await worktree();
  expect(await h.splitPane(w.rootPaneId)).toBe('w1:p2');
  expect(await h.splitPane(w.rootPaneId)).toBe('w1:p3');
  expect(await h.snapshot()).toContainEqual({ paneId: 'w1:p2', workspaceId: 'w1', status: 'none' });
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
  expect(await h.read('gone', 5)).toBe('');
});

test('snapshot reflects setStatus and omits a killed pane without recording closePane', async () => {
  const w = await worktree();
  const p2 = await h.splitPane(w.rootPaneId);
  h.setStatus(w.rootPaneId, 'working');
  h.killPane(p2);
  expect(await h.snapshot()).toEqual([{ paneId: w.rootPaneId, workspaceId: w.workspaceId, status: 'working' }]);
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
  expect(await h.snapshot()).toEqual([{ paneId: other.rootPaneId, workspaceId: other.workspaceId, status: 'none' }]);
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
