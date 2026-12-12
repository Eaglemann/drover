import { PROTOCOL } from '../../src/daemon/protocol';
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';
import { call } from '../../src/daemon/client';
import { stateDir as stateDirOf } from '../../src/paths';
import { keyPath } from '../../src/daemon/key';
import { bindSession } from '../../src/daemon/main';
import { acquireLock, LockHeldError } from '../../src/daemon/lock';
import { startServer } from '../../src/daemon/server';
import { HerdrError } from '../../src/herdr/driver';
import { createHerdr } from '../../src/herdr/index';
import { MockHerdr } from '../../src/herdr/mock';
import { RealHerdr } from '../../src/herdr/real';
import { liveRun, runDirOf, seated, teardown } from './helpers';
import { serve, stopServers } from './helpers-server';

const MAIN = resolve(import.meta.dir, '../../src/daemon/main.ts');
const noAuto = { autoStart: false };
const savedHerdr = process.env.DROVER_HERDR;
const savedTest = process.env.DROVER_TEST;
// The mock driver is honoured only together with DROVER_TEST=1; every daemon these tests start gets both.
const MOCK = { DROVER_HERDR: 'mock', DROVER_TEST: '1' };

const stateDirs = new Set<string>(); // every state directory these tests gave a daemon

/** A fresh, short state directory (the socket path is limited), remembered so its daemons can be found. */
function stateDir(): string {
  const dir = mkdtempSync('/tmp/drv-');
  stateDirs.add(dir);
  return dir;
}

/**
 * The daemons running on one of this file's own state directories, found by `DROVER_STATE_DIR` in
 * their environment (`ps e`): a daemon someone else started, a real one included, never matches.
 */
function daemonPids(): number[] {
  const lines = Bun.spawnSync(['ps', 'axeww', '-o', 'pid=,command=']).stdout.toString().split('\n');
  const mine = (line: string) => [...stateDirs].some(d => `${line} `.includes(` DROVER_STATE_DIR=${d} `));
  return lines.filter(l => l.includes('daemon/main.ts') && mine(l)).map(l => Number.parseInt(l, 10));
}

/** Kills every daemon process these tests started, and returns how many were running. */
function sweep(): number {
  const mine = daemonPids();
  for (const pid of mine) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  return mine.length;
}

test('sweep only finds daemons on this file\'s own state directories', async () => {
  const mine = stateDir();
  const foreign = mkdtempSync('/tmp/drv-'); // not registered: stands for anyone else's daemon
  const script = join(mine, 'daemon', 'main.ts'); // a stand-in whose command line looks like a daemon's
  mkdirSync(join(mine, 'daemon'));
  writeFileSync(script, 'await Bun.sleep(30000);\n');
  const spawn = (dir: string) => Bun.spawn(['bun', script], { env: { ...process.env, DROVER_STATE_DIR: dir } });
  const [ours, theirs] = [spawn(mine), spawn(foreign)];
  try {
    await Bun.sleep(200);
    expect(daemonPids()).toEqual([ours.pid]);
    expect(sweep()).toBe(1);
    await ours.exited;
    expect(theirs.killed).toBe(false);
    expect(theirs.exitCode).toBeNull();
  } finally {
    ours.kill('SIGKILL');
    theirs.kill('SIGKILL');
    await theirs.exited;
    for (const d of [mine, foreign]) rmSync(d, { recursive: true, force: true });
  }
});

afterEach(async () => {
  sweep();
  await stopServers();
  teardown();
  if (savedHerdr === undefined) delete process.env.DROVER_HERDR;
  else process.env.DROVER_HERDR = savedHerdr;
  if (savedTest === undefined) delete process.env.DROVER_TEST;
  else process.env.DROVER_TEST = savedTest;
});

/** Sends raw text on one connection and collects `n` response lines. */
function raw(socket: string, text: string | string[], n: number): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(socket);
    let buf = '';
    conn.on('connect', async () => {
      for (const part of [text].flat()) {
        conn.write(part);
        await Bun.sleep(30); // let each write travel as its own chunk
      }
    });
    conn.on('data', d => {
      buf += d;
      const lines = buf.split('\n').filter(Boolean);
      if (lines.length >= n) { conn.destroy(); resolve(lines); }
    });
    conn.on('error', reject);
  });
}

/** One request object sent as one line; its parsed answer. */
async function ask(socket: string, req: object): Promise<any> {
  return JSON.parse((await raw(socket, `${JSON.stringify(req)}\n`, 1))[0]!);
}

const FORBIDDEN = { error: { code: 'forbidden', message: 'this command is for the human at the terminal' } };

test('ping needs no key', async () => {
  const { socket } = await serve();
  expect(await ask(socket, { id: '1', method: 'ping', params: {} })).toEqual({ id: '1', result: { type: 'pong', protocol: PROTOCOL } });
});

test.each([undefined, '', 'x'.repeat(64), 'a'.repeat(63), 42])('a call with key %p is forbidden, with the same answer', async key => {
  const { socket } = await serve();
  expect(await ask(socket, { id: '1', method: 'ticket.list', params: {}, key })).toEqual({ id: '1', ...FORBIDDEN });
});

test('a right-length key that differs in its last digit is forbidden', async () => {
  const { socket, key } = await serve();
  const wrong = key.slice(0, -1) + (key.endsWith('0') ? '1' : '0');
  expect(await ask(socket, { id: '1', method: 'ticket.list', params: {}, key: wrong })).toEqual({ id: '1', ...FORBIDDEN });
  expect(await ask(socket, { id: '2', method: 'ticket.list', params: {}, key })).toEqual({ id: '2', result: [] });
});

test('an unknown method without the key is forbidden, not unknown: the method table is not probed', async () => {
  const { socket } = await serve();
  expect(await ask(socket, { id: '1', method: 'nope', params: {} })).toEqual({ id: '1', ...FORBIDDEN });
});

test('daemon.stop without the key is forbidden and the daemon keeps running', async () => {
  let stopped = 0;
  const { socket } = await serve({}, () => { stopped++; });
  expect(await ask(socket, { id: '1', method: 'daemon.stop', params: {} })).toEqual({ id: '1', ...FORBIDDEN });
  expect(stopped).toBe(0);
  expect(await call('ping', {}, noAuto)).toEqual({ type: 'pong', protocol: PROTOCOL });
});

test('the client sends the key', async () => {
  await serve();
  expect(await call('ticket.list', {}, noAuto)).toEqual([]);
});

test('the client reads the key file on every call; without one it sends none and is forbidden', async () => {
  const { dir, key } = await serve();
  rmSync(keyPath(dir));
  await expect(call('ticket.list', {}, noAuto)).rejects.toMatchObject({ code: 'forbidden', message: 'this command is for the human at the terminal' });
  expect(await call('ping', {}, noAuto)).toEqual({ type: 'pong', protocol: PROTOCOL });
  writeFileSync(keyPath(dir), key, { mode: 0o600 });
  expect(await call('ticket.list', {}, noAuto)).toEqual([]);
});

test('forbidden changes nothing', async () => {
  const { socket, repo } = await serve();
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: '' }, noAuto);
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  const before = { ticket: repo.getTicket('SHOP-1'), runs: repo.runsFor('SHOP-1'), log: repo.logFor('SHOP-1') };
  expect(await ask(socket, { id: '1', method: 'ticket.cancel', params: { key: 'SHOP-1' } })).toEqual({ id: '1', ...FORBIDDEN });
  expect({ ticket: repo.getTicket('SHOP-1'), runs: repo.runsFor('SHOP-1'), log: repo.logFor('SHOP-1') }).toEqual(before);
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
});

test('ping', async () => {
  await serve();
  expect(await call('ping', {}, noAuto)).toEqual({ type: 'pong', protocol: PROTOCOL });
});

test('engine errors come back with their code', async () => {
  await serve();
  await expect(call('ticket.start', { key: 'NOPE' }, noAuto)).rejects.toMatchObject({ code: 'unknown_ticket' });
});

test('config errors and bad params map to their codes', async () => {
  await serve();
  await expect(call('project.add', { path: '/nonexistent/project' }, noAuto)).rejects.toMatchObject({ code: 'config_error' });
  await expect(call('ticket.start', {}, noAuto)).rejects.toMatchObject({ code: 'bad_params', message: expect.stringContaining('key') });
  await expect(call('ticket.add', { project: 'shop', key: 3, title: 't' }, noAuto)).rejects.toMatchObject({ code: 'bad_params', message: expect.stringContaining('key') });
});

test('herdr errors map to herdr_<code>; anything else is internal with no detail', async () => {
  const { engine } = await serve();
  engine.pauseTicket = async () => { throw new HerdrError('dirty', 'worktree is dirty'); };
  await expect(call('ticket.pause', { key: 'x' }, noAuto)).rejects.toMatchObject({ code: 'herdr_dirty', message: 'worktree is dirty' });
  engine.pauseTicket = async () => { throw new Error('secret detail'); };
  const stderr = console.error;
  console.error = () => {}; // the server logs the stack there
  try {
    const err = await call('ticket.pause', { key: 'x' }, noAuto).catch(e => e);
    expect(err).toMatchObject({ code: 'internal', message: 'internal error (see daemon.log)' });
  } finally {
    console.error = stderr;
  }
});

test('malformed line gets an error with empty id and the connection stays usable', async () => {
  const { socket } = await serve();
  const [bad, good] = (await raw(socket, 'not json\n{"id":"7","method":"ping","params":{}}\n', 2)).map(l => JSON.parse(l));
  expect(bad).toMatchObject({ id: '', error: { code: 'bad_request' } });
  expect(good).toEqual({ id: '7', result: { type: 'pong', protocol: PROTOCOL } });
});

test('a request split across two writes and two requests in one write are all answered', async () => {
  const { socket } = await serve();
  const split = await raw(socket, ['{"id":"s","meth', 'od":"ping","params":{}}\n'], 1);
  expect(JSON.parse(split[0]!)).toEqual({ id: 's', result: { type: 'pong', protocol: PROTOCOL } });
  const both = await raw(socket, '{"id":"1","method":"ping","params":{}}\n{"id":"2","method":"ping","params":{}}\n', 2);
  expect(both.map(l => JSON.parse(l).id)).toEqual(['1', '2']);
});

test('a handler that throws a non-Error value maps to internal', async () => {
  const { engine } = await serve();
  engine.pauseTicket = async () => { throw 'just a string'; };
  const stderr = console.error;
  console.error = () => {};
  try {
    await expect(call('ticket.pause', { key: 'x' }, noAuto)).rejects.toMatchObject({ code: 'internal', message: 'internal error (see daemon.log)' });
  } finally {
    console.error = stderr;
  }
});

test('unknown method', async () => {
  await serve();
  await expect(call('nope', {}, noAuto)).rejects.toMatchObject({ code: 'unknown_method' });
});

test('two requests on one connection are answered in order', async () => {
  const { socket, key, projectRoot } = await serve();
  const lines = await raw(socket, [
    { id: 'a', method: 'project.list', params: {}, key }, { id: 'b', method: 'ping', params: {} }, { id: 'c', method: 'inbox', params: {}, key },
  ].map(r => `${JSON.stringify(r)}\n`).join(''), 3);
  expect(lines.map(l => JSON.parse(l))).toEqual([
    { id: 'a', result: [{ name: 'shop', path: projectRoot, auto: false, supervisorTokens: 2000000, defaultFlow: 'default' }] }, { id: 'b', result: { type: 'pong', protocol: PROTOCOL } }, { id: 'c', result: [] },
  ]);
});

test.each(['agent.done', 'agent.ask', 'agent.context'])('%s is not on the socket', async method => {
  const { socket, key, repo } = await serve();
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: '' }, noAuto);
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  const run = liveRun(repo);
  const params = { runId: run.id, paneId: run.paneId, status: 'pass', summary: 'ok', type: 'question', title: 'Q?' };
  expect(await ask(socket, { id: '1', method, params, key })).toEqual({ id: '1', error: { code: 'unknown_method', message: `unknown method: ${method}` } });
  expect(repo.getRun(run.id)!.state).toBe('working');
  expect(repo.openAsks()).toEqual([]);
});

test('a server is not started with an empty key', async () => {
  const { engine, repo, herdr, dir } = await serve();
  const socket = join(dir, 'other.sock');
  await expect(startServer({ engine, repo, herdr, key: '' }, socket)).rejects.toThrow('the daemon cannot serve without its human key');
  expect(existsSync(socket)).toBe(false);
});

test('a line over 1 MiB closes that connection', async () => {
  const { socket } = await serve();
  const closed = await new Promise<boolean>(resolve => {
    const conn = createConnection(socket);
    conn.on('connect', () => conn.write('x'.repeat(1024 * 1024 + 10)));
    conn.on('close', () => resolve(true));
    conn.on('error', () => {});
  });
  expect(closed).toBe(true);
  expect(await call('ping', {}, noAuto)).toEqual({ type: 'pong', protocol: PROTOCOL });
});

test('the socket is mode 0600 and a missing state directory is created 0700', async () => {
  const { socket, engine, repo, herdr } = await serve();
  expect(statSync(socket).mode & 0o777).toBe(0o600);
  const parent = mkdtempSync('/tmp/drv-');
  try {
    const nested = join(parent, 'sub');
    const server = await startServer({ engine, repo, herdr, key: 'k' }, join(nested, 's.sock'));
    try {
      expect(statSync(nested).mode & 0o777).toBe(0o700);
    } finally {
      await server.close();
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('a socket path that is too long fails clearly', async () => {
  const { engine, repo, herdr, key } = await serve();
  await expect(startServer({ engine, repo, herdr, key }, `/tmp/${'a'.repeat(120)}.sock`)).rejects.toThrow(/too long/);
});

test('ticket.list and ticket.show omit the config snapshot unless asked', async () => {
  await serve();
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' }, noAuto);
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  const [row] = await call<any[]>('ticket.list', {}, noAuto);
  expect(row).toMatchObject({ key: 'SHOP-1', state: 'active', stageId: 'intake', runCount: 1 });
  expect('config' in row).toBe(false);
  const show = await call<any>('ticket.show', { key: 'SHOP-1' }, noAuto);
  expect('config' in show.ticket).toBe(false);
  expect(show.runs).toHaveLength(1);
  expect(show.worktrees.length).toBeGreaterThan(0);
  const full = await call<any>('ticket.show', { key: 'SHOP-1', config: true }, noAuto);
  expect(full.ticket.config.name).toBe('shop');
});

test('inbox and ask.answer round-trip an agent\'s ask', async () => {
  const { repo, engine } = await serve();
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: '' }, noAuto);
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  const run = liveRun(repo);
  const ask = await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which?' });
  const inbox = await call<any[]>('inbox', {}, noAuto);
  expect(inbox.map(a => a.id)).toEqual([ask.id]);
  await call('ask.answer', { id: ask.id, answer: 'this one' }, noAuto);
  await engine.idle();
  expect(await call<any[]>('inbox', {}, noAuto)).toEqual([]);
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'ok' });
  await engine.idle();
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('spec');
  const log = await call<any[]>('log', { ticket: 'SHOP-1' }, noAuto);
  expect(log.map(e => e.action)).toContain('ticket.start');
});

test('ticket.focus refuses a ticket with no agent pane', async () => {
  const { repo, herdr } = await serve();
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: '' }, noAuto);
  await expect(call('ticket.focus', { key: 'SHOP-1' }, noAuto)).rejects.toMatchObject({ code: 'bad_state', message: 'ticket SHOP-1 has no workspace left' });
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  const run = liveRun(repo);
  expect(await call('ticket.focus', { key: 'SHOP-1' }, noAuto)).toEqual({ ok: true });
  expect(herdr.calls.filter(c => c.method === 'focusPane').map(c => c.args)).toEqual([[run.paneId]]);
  herdr.recyclePane(run.paneId!); // its id now names a pane elsewhere: not the ticket's
  expect(await call('ticket.focus', { key: 'SHOP-1' }, noAuto)).toEqual({ ok: true }); // so the workspace is what it goes to
  expect(herdr.calls.filter(c => c.method === 'focusPane')).toHaveLength(1);
  expect(herdr.calls.at(-1)).toEqual({ method: 'focusWorkspace', args: [repo.worktreesFor('SHOP-1')[0]!.workspaceId] });
  await expect(call('ticket.focus', { key: 'NOPE' }, noAuto)).rejects.toMatchObject({ code: 'unknown_ticket' });
});

test('g on a ticket at its gate focuses its workspace', async () => {
  const { repo, herdr } = await serve();
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: '' }, noAuto);
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  const run = liveRun(repo);
  const wt = repo.worktreesFor('SHOP-1')[0]!;
  await herdr.splitPane(run.paneId!); // the workspace stays open
  herdr.killPane(run.paneId!); // the run has no live pane
  expect(await call('ticket.focus', { key: 'SHOP-1' }, noAuto)).toEqual({ ok: true });
  expect(herdr.calls.at(-1)).toEqual({ method: 'focusWorkspace', args: [wt.workspaceId] });
});

test('g during a review panel focuses a reviewer pane', async () => {
  const env = await serve();
  const { repo, herdr } = env;
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: '' }, noAuto);
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  const run = liveRun(repo);
  const [seat] = await seated(env, 'SHOP-1', 'reviewer', ['skeptic']);
  const paneId = await herdr.splitPane(run.paneId!);
  repo.setSeatState(seat!.id, 'working', { paneId, terminalId: (await herdr.snapshot()).find(p => p.paneId === paneId)!.terminalId! });
  herdr.killPane(run.paneId!); // a panel's run has no pane of its own
  expect(await call('ticket.focus', { key: 'SHOP-1' }, noAuto)).toEqual({ ok: true });
  expect(herdr.calls.filter(c => c.method === 'focusPane').map(c => c.args)).toEqual([[paneId]]); // the engine's own passes also look at herdr
});

test('g goes to the first worktree in config order that is still open', async () => {
  const { repo, herdr } = await serve({ repos: { web: 'repos/web', api: 'repos/api' } });
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: '' }, noAuto);
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  const [web, api] = ['web', 'api'].map(name => repo.worktreesFor('SHOP-1').find(w => w.repo === name)!);
  herdr.killPane(liveRun(repo).paneId!); // no pane of the run: the workspace is what g goes to
  expect(await call('ticket.focus', { key: 'SHOP-1' }, noAuto)).toEqual({ ok: true });
  expect(herdr.calls.at(-1)).toEqual({ method: 'focusWorkspace', args: [web!.workspaceId] });
  herdr.closeWorkspaceByUser(web!.workspaceId);
  expect(await call('ticket.focus', { key: 'SHOP-1' }, noAuto)).toEqual({ ok: true });
  expect(herdr.calls.at(-1)).toEqual({ method: 'focusWorkspace', args: [api!.workspaceId] });
});

test('g on a ticket with no workspace left says so', async () => {
  const { repo, herdr } = await serve();
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: '' }, noAuto);
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  for (const wt of repo.worktreesFor('SHOP-1')) herdr.closeWorkspaceByUser(wt.workspaceId); // every one: another still open is where g goes
  await expect(call('ticket.focus', { key: 'SHOP-1' }, noAuto)).rejects.toMatchObject({ code: 'bad_state', message: 'ticket SHOP-1 has no workspace left' });
});

test('ticket.show gives each run its artifact', async () => {
  const { repo, engine } = await serve();
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: '' }, noAuto);
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  const run = liveRun(repo);
  const file = join(runDirOf(run), 'notes.md');
  writeFileSync(file, 'what intake found');
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'ok', artifact: file });
  await engine.idle();
  const show = await call<any>('ticket.show', { key: 'SHOP-1' }, noAuto);
  expect(show.runs.map((r: { stageId: string; artifact: string | null }) => [r.stageId, r.artifact])).toEqual([['intake', realpathSync(file)], ['spec', null]]);
  expect(show.ticket.takenOver).toBe(false);
});

/** SHOP-1 started on a git whose snapshots give the tree `now()` names; `since` lists herdr's calls of a method after a point. */
async function diffable(now: () => string) {
  const env = await serve();
  const snapshot = env.git.snapshot;
  env.git.snapshot = async (co, ...rest) => ({ ...(await snapshot(co, ...rest))!, tree: now() });
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: '' }, noAuto);
  const since = (n: number, method: string) => env.herdr.calls.slice(n).filter(c => c.method === method).map(c => c.args);
  return { ...env, since };
}

const BASE = 'ab12'.repeat(10);
const END = 'cd34'.repeat(16); // a sha256 id

test('ticket.diff types no path: from the run\'s base tree to the worktree\'s tree now', async () => {
  let tree = BASE;
  const env = await diffable(() => tree);
  await expect(call('ticket.diff', { key: 'SHOP-1' }, noAuto)).rejects.toMatchObject({ code: 'bad_state' });
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  tree = END; // what the agent made of the worktree since its base
  const [api] = env.repo.worktreesFor('SHOP-1');
  const before = env.herdr.calls.length, shots = env.git.calls.length;
  const { paneId } = await call<{ paneId: string }>('ticket.diff', { key: 'SHOP-1' }, noAuto);
  expect(env.git.calls.slice(shots).filter(c => c.startsWith('snapshot'))).toEqual([...env.repo.worktreesFor('SHOP-1').map(w => `snapshot ${w.path}`), `snapshot ${api!.path}`]); // the look at the files a shell reads, then the tree now
  expect(env.since(before, 'splitPane')).toEqual([[api!.rootPaneId, { cwd: api!.path }]]);
  const typed = env.since(before, 'runInPane');
  expect(typed).toEqual([[paneId, `git --no-pager diff --no-color --no-ext-diff --no-textconv ${BASE} ${END} | cat -v`]]);
  expect(typed[0]![1]).not.toContain('/');

  // A diff plugin herdr has, by its id or by its name: its first pane opens in the first worktree, and nothing is typed.
  env.herdr.addPlugin('herdr-reviewr', ['review', 'other']);
  const plugin = await call<{ paneId: string }>('ticket.diff', { key: 'SHOP-1' }, noAuto);
  env.herdr.addPlugin('herdr-reviewr', []);
  env.herdr.addPlugin('x.annotate', ['notes']);
  const list = env.herdr.plugins.bind(env.herdr);
  env.herdr.plugins = async () => (await list()).map(p => (p.pluginId === 'x.annotate' ? { ...p, name: 'herdr-annotate' } : p));
  await call('ticket.diff', { key: 'SHOP-1' }, noAuto);
  expect(env.since(before, 'openPluginPane')).toEqual([
    ['herdr-reviewr', 'review', { targetPaneId: api!.rootPaneId, cwd: api!.path, placement: 'split' }],
    ['x.annotate', 'notes', { targetPaneId: api!.rootPaneId, cwd: api!.path, placement: 'split' }],
  ]);
  expect(plugin.paneId).not.toBe(paneId);
  expect(env.since(before, 'runInPane')).toHaveLength(1);
});

test('ticket.diff opens no shell in a worktree whose files a new shell reads are not as committed', async () => {
  let tree = BASE;
  const env = await diffable(() => tree);
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  tree = END;
  const [api] = env.repo.worktreesFor('SHOP-1');
  writeFileSync(join(api!.path, '.envrc'), 'export X=1\n'); // an agent wrote it, and git ignores it: your shell's direnv-style hook would load it
  env.git.ignored = async (_path, files) => files.filter(f => f === '.envrc');
  const indexes: string[] = [];
  const snapshot = env.git.snapshot.bind(env.git);
  env.git.snapshot = async (co, index, opts) => (indexes.push(index), snapshot(co, index, opts));
  const before = env.herdr.calls.length;
  await expect(call('ticket.diff', { key: 'SHOP-1' }, noAuto)).rejects.toMatchObject({
    code: 'bad_state',
    message: 'agent or config files differ from the last commit of the ticket\'s branch, and an agent started now would load them: api:.envrc. Revert them, or commit them on that branch yourself',
  });
  expect(env.herdr.calls.slice(before).filter(c => c.method === 'splitPane' || c.method === 'runInPane')).toEqual([]);
  // Its look has an index file of its own: a launch's look of the same run may be writing the launch one.
  expect(indexes.length).toBeGreaterThan(0);
  for (const i of indexes) expect(i).toMatch(/\.(api|web)\.diff\.index$/);
});

test('ticket.diff takes the judged end the record holds, from the latest run whatever its state', async () => {
  const env = await diffable(() => BASE);
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  const run = liveRun(env.repo);
  const file = join(stateDirOf(), 'tickets', 'SHOP-1', 'diffs', `01-${run.stageId}.json`);
  const rec = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...rec, end: { api: { ...rec.base.api, tree: END } } }));
  env.repo.setRunState(run.id, 'failed'); // a stopped or failed run is the one a human most wants to look at
  const before = env.herdr.calls.length, shots = env.git.calls.length;
  await call('ticket.diff', { key: 'SHOP-1' }, noAuto);
  expect(env.since(before, 'runInPane').map(a => a[1])).toEqual([`git --no-pager diff --no-color --no-ext-diff --no-textconv ${BASE} ${END} | cat -v`]);
  expect(env.git.calls.slice(shots).filter(c => c.startsWith('snapshot'))).toHaveLength(env.repo.worktreesFor('SHOP-1').length); // only the look at the files a shell reads: the tree now was not needed
});

test.each([
  ['a recorded base', 't0', BASE, 'ticket SHOP-1 has no recorded base to diff against'],
  ['the tree now', BASE, 'zz', 'ticket SHOP-1: the worktree\'s tree to diff against could not be read'],
])('ticket.diff refuses %s that is not a hex tree id, and splits and types nothing', async (_, base, now, message) => {
  let tree = base;
  const env = await diffable(() => tree);
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  tree = now;
  const before = env.herdr.calls.length;
  await expect(call('ticket.diff', { key: 'SHOP-1' }, noAuto)).rejects.toMatchObject({ code: 'bad_state', message });
  expect(env.herdr.calls.slice(before).filter(c => c.method === 'splitPane' || c.method === 'runInPane')).toEqual([]);
});

test('board, inbox and stats take a project', async () => {
  const { engine, repo } = await serve();
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: '' }, noAuto);
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  const board = await call<any>('board', {}, noAuto);
  expect(board.projects.map((p: { name: string }) => p.name)).toEqual(['shop']);
  expect(board.projects[0].tickets).toMatchObject([{ key: 'SHOP-1', mark: '*', stageId: 'intake' }]);
  expect(await call('board', { project: 'other' }, noAuto)).toEqual({ projects: [] });
  await engine.raiseAsk({ runId: liveRun(repo).id }, { type: 'question', title: 'Which?' });
  expect(await call<any[]>('inbox', { project: 'shop' }, noAuto)).toMatchObject([{ title: 'Which?', mark: '^' }]);
  expect(await call('inbox', { project: 'other' }, noAuto)).toEqual([]);
  expect(await call('stats', { project: 'shop' }, noAuto)).toMatchObject({ personas: [{ persona: 'planner', stage: 'intake', runs: 1 }], supervisors: [{ project: 'shop' }] });
  await expect(call('board', { project: 3 }, noAuto)).rejects.toMatchObject({ code: 'bad_params' });
});

test('daemon.stop answers ok first and then calls onStop', async () => {
  let stopped = 0;
  await serve({}, () => { stopped++; });
  expect(await call('daemon.stop', {}, noAuto)).toEqual({ ok: true });
  expect(stopped).toBe(1);
});

test('closing the server removes the socket file', async () => {
  const { socket, server } = await serve();
  await server.close();
  expect(existsSync(socket)).toBe(false);
  await expect(call('ping', {}, noAuto)).rejects.toMatchObject({ code: 'daemon_unavailable' });
});

test('lock: second holder refused, dead pid replaced, release only removes our own', () => {
  const dir = mkdtempSync('/tmp/drv-');
  const lock = acquireLock(dir);
  expect(() => acquireLock(dir)).toThrow(LockHeldError);
  lock.release();
  expect(existsSync(join(dir, 'daemon.lock'))).toBe(false);

  writeFileSync(join(dir, 'daemon.lock'), '999999999');
  const again = acquireLock(dir);
  expect(readFileSync(join(dir, 'daemon.lock'), 'utf8')).toBe(String(process.pid));
  writeFileSync(join(dir, 'daemon.lock'), '1');
  again.release();
  expect(existsSync(join(dir, 'daemon.lock'))).toBe(true);
  rmSync(dir, { recursive: true, force: true });
});

test('lock: an empty or garbage lock file counts as held, never as dead', async () => {
  const dir = mkdtempSync('/tmp/drv-');
  try {
    for (const content of ['', 'garbage']) {
      writeFileSync(join(dir, 'daemon.lock'), content);
      expect(() => acquireLock(dir)).toThrow(LockHeldError);
      expect(readFileSync(join(dir, 'daemon.lock'), 'utf8')).toBe(content);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lock: only one of many simultaneous acquirers wins and no temp files are left', async () => {
  const dir = mkdtempSync('/tmp/drv-');
  try {
    const procs = Array.from({ length: 6 }, () => Bun.spawn(['bun', '-e',
      `import {acquireLock} from ${JSON.stringify(resolve(import.meta.dir, '../../src/daemon/lock.ts'))};
       try { acquireLock(${JSON.stringify(dir)}); await Bun.sleep(300); process.exit(0) } catch (e) { process.exit(e.name === 'LockHeldError' ? 1 : 9) }`]));
    const codes = await Promise.all(procs.map(p => p.exited));
    expect(codes.filter(c => c === 0)).toHaveLength(1);
    expect(codes.filter(c => c === 1)).toHaveLength(5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createHerdr picks the mock only when asked, and only under DROVER_TEST=1', async () => {
  Object.assign(process.env, MOCK);
  expect(createHerdr()).toBeInstanceOf(MockHerdr);
  delete process.env.DROVER_TEST;
  const warned: string[] = [];
  const error = console.error;
  console.error = (line: string) => void warned.push(line);
  try {
    expect(createHerdr()).toBeInstanceOf(RealHerdr); // a stray DROVER_HERDR=mock does not switch a real daemon to the mock
  } finally {
    console.error = error;
  }
  expect(warned).toEqual(['warning: DROVER_HERDR=mock is ignored without DROVER_TEST=1; using herdr']);
  delete process.env.DROVER_HERDR;
  expect(createHerdr()).toBeInstanceOf(RealHerdr);
});

test('the state directory is bound to the herdr session of its first start', async () => {
  const { repo, herdr } = await serve();
  herdr.socket = '/sessions/a/herdr.sock';
  await bindSession(repo, herdr);
  await bindSession(repo, herdr); // the same session again
  expect(repo.getMeta('herdr_socket')).toBe('/sessions/a/herdr.sock');
  herdr.socket = '/sessions/b/herdr.sock';
  await expect(bindSession(repo, herdr)).rejects.toMatchObject({
    message: 'this drover state belongs to herdr session /sessions/a/herdr.sock; current session is /sessions/b/herdr.sock (set DROVER_HERDR_SESSION, or use another DROVER_STATE_DIR)',
  });
  expect(repo.getMeta('herdr_socket')).toBe('/sessions/a/herdr.sock');
});

test('a daemon started against another herdr session than the state belongs to refuses with one line and reconciles nothing', () => withFreshDir(async dir => {
  const session = process.env.DROVER_HERDR_SESSION;
  delete process.env.DROVER_HERDR_SESSION;
  try {
    expect(await call('ping', {})).toEqual({ type: 'pong', protocol: PROTOCOL }); // first start: bound to the default session
    expect(await call('daemon.stop', {})).toEqual({ ok: true });
    for (let i = 0; i < 100 && existsSync(join(dir, 'daemon.lock')); i++) await Bun.sleep(50);
    const p = Bun.spawn(['bun', MAIN], { env: { ...process.env, ...MOCK, DROVER_STATE_DIR: dir, DROVER_HERDR_SESSION: 'other' }, stderr: 'pipe' });
    expect(await p.exited).toBe(1);
    expect((await new Response(p.stderr).text()).trim().split('\n')).toEqual([
      'error: this drover state belongs to herdr session /mock/default/herdr.sock; current session is /mock/other/herdr.sock (set DROVER_HERDR_SESSION, or use another DROVER_STATE_DIR)',
    ]);
    expect(existsSync(join(dir, 'daemon.lock'))).toBe(false);
    expect(existsSync(join(dir, 'drover.sock'))).toBe(false);
    expect(await call('ping', {})).toEqual({ type: 'pong', protocol: PROTOCOL }); // the right session still starts
  } finally {
    if (session !== undefined) process.env.DROVER_HERDR_SESSION = session;
  }
}), 20000);

test('DROVER_HERDR=mock without DROVER_TEST=1 is ignored with one warning line: the daemon uses herdr', async () => {
  const dir = stateDir();
  const bin = stubHerdr({ running: false }); // first on PATH: no real herdr is reached
  try {
    const env: Record<string, string | undefined> = { ...process.env, DROVER_STATE_DIR: dir, DROVER_HERDR: 'mock', PATH: `${bin}:${process.env.PATH}` };
    delete env.DROVER_TEST;
    delete env.DROVER_HERDR_SESSION;
    const p = Bun.spawn(['bun', MAIN], { env, stderr: 'pipe' });
    expect(await p.exited).toBe(1);
    expect((await new Response(p.stderr).text()).trim().split('\n')).toEqual([
      'warning: DROVER_HERDR=mock is ignored without DROVER_TEST=1; using herdr',
      'error: herdr is not running (start it with: herdr)',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test('second daemon on the same state dir exits 1 with one line', async () => {
  const dir = stateDir();
  const lock = acquireLock(dir);
  try {
    const p = Bun.spawn(['bun', MAIN], { env: { ...process.env, ...MOCK, DROVER_STATE_DIR: dir }, stderr: 'pipe' });
    expect(await p.exited).toBe(1);
    const err = (await new Response(p.stderr).text()).trim();
    expect(err.split('\n')).toEqual([`drover daemon is already running for ${dir}`]);
  } finally {
    lock.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A directory with a stub `herdr` whose `status --json` reports `server`; first on PATH, it keeps tests away from any real herdr. */
function stubHerdr(server: object): string {
  const bin = mkdtempSync('/tmp/drv-');
  writeFileSync(join(bin, 'herdr'), `#!/bin/sh\necho '${JSON.stringify({ server })}'\n`, { mode: 0o755 });
  return bin;
}

/** Starts a daemon on the real driver against a stub herdr; returns its exit code, stderr and whether the lock is gone. */
async function daemonAgainst(server: object) {
  const dir = stateDir();
  const bin = stubHerdr(server);
  try {
    const env: Record<string, string | undefined> = { ...process.env, DROVER_STATE_DIR: dir, PATH: `${bin}:${process.env.PATH}` };
    delete env.DROVER_HERDR;
    delete env.DROVER_TEST;
    delete env.DROVER_HERDR_SESSION;
    const p = Bun.spawn(['bun', MAIN], { env, stderr: 'pipe' });
    return { code: await p.exited, stderr: (await new Response(p.stderr).text()).trim(), lockGone: !existsSync(join(dir, 'daemon.lock')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
}

test('a daemon whose herdr is not running prints one line, frees the lock and exits 1', async () => {
  expect(await daemonAgainst({ running: false })).toEqual({
    code: 1, stderr: 'error: herdr is not running (start it with: herdr)', lockGone: true,
  });
});

test('a daemon whose herdr speaks an unsupported protocol prints one line, frees the lock and exits 1', async () => {
  expect(await daemonAgainst({ running: true, protocol: 99 })).toEqual({
    code: 1, stderr: 'error: herdr protocol 99 is not supported by this drover (supports: 22)', lockGone: true,
  });
});

/** A fresh state dir with a mock-herdr daemon wanted; the daemon the test starts is killed whatever happens. */
async function withFreshDir(body: (dir: string) => Promise<void>, mock = true): Promise<void> {
  const dir = stateDir();
  process.env.DROVER_STATE_DIR = dir;
  if (mock) Object.assign(process.env, MOCK);
  else {
    delete process.env.DROVER_HERDR;
    delete process.env.DROVER_TEST;
  }
  try {
    await body(dir);
  } finally {
    const pid = Number.parseInt(existsSync(join(dir, 'daemon.lock')) ? readFileSync(join(dir, 'daemon.lock'), 'utf8') : '', 10);
    if (pid > 0) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    sweep(); // last resort: any daemon these tests started
    rmSync(dir, { recursive: true, force: true });
  }
}

test('auto-start: call starts a daemon, reuses it, and daemon.stop removes socket and lock', () => withFreshDir(async dir => {
  expect(await call('ping', {})).toEqual({ type: 'pong', protocol: PROTOCOL });
  const pid = Number(readFileSync(join(dir, 'daemon.lock'), 'utf8'));
  // The daemon made the key before listening; it is the human's only, and nowhere else to be read.
  const key = readFileSync(keyPath(dir), 'utf8');
  expect(statSync(keyPath(dir)).mode & 0o777).toBe(0o600);
  expect(await call('ticket.list', {})).toEqual([]);
  const ps = Bun.spawnSync(['ps', 'eww', '-o', 'command=', '-p', String(pid)]).stdout.toString();
  expect(ps).toContain('daemon/main.ts');
  expect(ps).not.toContain(key);
  expect(readFileSync(join(dir, 'daemon.log'), 'utf8')).not.toContain(key);
  expect(await call('ping', {})).toEqual({ type: 'pong', protocol: PROTOCOL });
  expect(Number(readFileSync(join(dir, 'daemon.lock'), 'utf8'))).toBe(pid);
  expect(await call('daemon.stop', {})).toEqual({ ok: true });
  for (let i = 0; i < 100 && (existsSync(join(dir, 'drover.sock')) || existsSync(join(dir, 'daemon.lock'))); i++) await Bun.sleep(50);
  expect(existsSync(join(dir, 'drover.sock'))).toBe(false);
  expect(existsSync(join(dir, 'daemon.lock'))).toBe(false);
}), 15000);

test('auto-start runs the daemon in the state directory and reads no .env or bunfig.toml from the caller\'s directory', () => withFreshDir(async dir => {
  const here = mkdtempSync('/tmp/drv-cwd-');
  const marker = join(here, 'preload-ran');
  writeFileSync(join(here, 'bunfig.toml'), 'preload = ["./x.ts"]\n');
  writeFileSync(join(here, 'x.ts'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x');\n`);
  writeFileSync(join(here, '.env'), 'DROVER_ENV_PROBE=fromenv\n');
  writeFileSync(join(here, '.env.development'), 'DROVER_ENV_PROBE=fromenv\n');
  const was = process.cwd();
  process.chdir(here);
  try {
    expect(await call('ping', {})).toEqual({ type: 'pong', protocol: PROTOCOL });
  } finally {
    process.chdir(was);
  }
  const pid = Number(readFileSync(join(dir, 'daemon.lock'), 'utf8'));
  const ps = Bun.spawnSync(['ps', 'eww', '-o', 'command=', '-p', String(pid)]).stdout.toString();
  expect(ps).toContain('--no-env-file --config=/dev/null');
  expect(ps).not.toContain('DROVER_ENV_PROBE');
  const cwd = Bun.spawnSync(['lsof', '-a', '-p', String(pid), '-d', 'cwd', '-Fn']).stdout.toString();
  expect(cwd.split('\n').find(l => l.startsWith('n'))).toBe(`n${realpathSync(dir)}`);
  expect(existsSync(marker)).toBe(false);
  rmSync(here, { recursive: true, force: true });
}), 15000);

test('a relative DROVER_STATE_DIR is made absolute: auto-start still runs the daemon in the state directory', () => withFreshDir(async parent => {
  const dir = join(parent, 'state');
  stateDirs.add(dir);
  process.env.DROVER_STATE_DIR = 'state';
  const was = process.cwd();
  process.chdir(parent);
  try {
    expect(stateDirOf()).toBe(join(realpathSync(parent), 'state'));
    expect(await call('ping', {})).toEqual({ type: 'pong', protocol: PROTOCOL });
  } finally {
    process.chdir(was);
  }
  const pid = Number(readFileSync(join(dir, 'daemon.lock'), 'utf8'));
  const cwd = Bun.spawnSync(['lsof', '-a', '-p', String(pid), '-d', 'cwd', '-Fn']).stdout.toString();
  expect(cwd.split('\n').find(l => l.startsWith('n'))).toBe(`n${realpathSync(dir)}`);
  process.kill(pid, 'SIGKILL');
}), 15000);

test('two concurrent calls on a fresh state dir end with exactly one daemon and both succeed', () => withFreshDir(async dir => {
  const answers = await Promise.all([call('ping', {}), call('ping', {})]);
  expect(answers).toEqual([{ type: 'pong', protocol: PROTOCOL }, { type: 'pong', protocol: PROTOCOL }]);
  await Bun.sleep(300); // the loser exits on its own
  const pid = Number(readFileSync(join(dir, 'daemon.lock'), 'utf8'));
  expect(daemonPids()).toEqual([pid]);
}), 15000);

test('a stale socket file and a lock holding a dead pid do not stop auto-start', () => withFreshDir(async dir => {
  const made = Bun.spawnSync(['python3', '-c', 'import socket,sys;socket.socket(socket.AF_UNIX).bind(sys.argv[1])', join(dir, 'drover.sock')]);
  expect(made.exitCode).toBe(0);
  writeFileSync(join(dir, 'daemon.lock'), '999999999');
  expect(await call('ping', {})).toEqual({ type: 'pong', protocol: PROTOCOL });
  expect(Number(readFileSync(join(dir, 'daemon.lock'), 'utf8'))).not.toBe(999999999);
}), 15000);

test('a failed auto-start reports daemon_unavailable promptly and leaves no process', () => withFreshDir(async dir => {
  const bin = stubHerdr({ running: false });
  const path = process.env.PATH;
  const session = process.env.DROVER_HERDR_SESSION;
  process.env.PATH = `${bin}:${path}`; // the auto-started daemon inherits it
  delete process.env.DROVER_HERDR_SESSION;
  try {
    const started = Date.now();
    writeFileSync(join(dir, 'daemon.log'), 'an older line from an earlier start\n');
    await expect(call('ping', {})).rejects.toMatchObject({
      code: 'daemon_unavailable',
      message: `could not start the drover daemon: error: herdr is not running (start it with: herdr) (see ${join(dir, 'daemon.log')})`,
    });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(existsSync(join(dir, 'daemon.lock'))).toBe(false);
    expect(readFileSync(join(dir, 'daemon.log'), 'utf8')).toContain('error: herdr is not running (start it with: herdr)');
    await Bun.sleep(100);
    expect(daemonPids()).toEqual([]);
  } finally {
    process.env.PATH = path;
    if (session !== undefined) process.env.DROVER_HERDR_SESSION = session;
    rmSync(bin, { recursive: true, force: true });
  }
}, false), 15000);

test('a daemon that never answers makes the call time out', async () => {
  const { socket } = await serve();
  rmSync(socket);
  const { createServer } = await import('node:net');
  const mute = createServer(() => {}).listen(socket);
  try {
    await expect(call('ping', {}, { autoStart: false, timeoutMs: 100 })).rejects.toMatchObject({ code: 'timeout' });
  } finally {
    mute.close();
  }
});

test('a response that is not JSON is a bad_response', async () => {
  const { socket } = await serve();
  rmSync(socket);
  const { createServer } = await import('node:net');
  const odd = createServer(c => c.write('not json\n')).listen(socket);
  try {
    await expect(call('ping', {}, { autoStart: false })).rejects.toMatchObject({ code: 'bad_response' });
  } finally {
    odd.close();
  }
});

// ---- kept rounds and reject notes over the socket (Task A3) ----

/** SHOP-1 on one gated editing stage; `fail` has its agent report a pass on the tree `now` and the human reject it at the gate: a kept round. */
async function twoRounds() {
  let tree = BASE;
  const env = await serve({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', gate: 'human' }], repos: { api: 'repos/api' } });
  const snapshot = env.git.snapshot;
  env.git.snapshot = async (co, ...rest) => ({ ...(await snapshot(co, ...rest))!, tree });
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: '' }, noAuto);
  await call('ticket.start', { key: 'SHOP-1', dry: true }, noAuto);
  const fail = async (now: string) => {
    tree = now;
    await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'built' });
    await env.engine.idle();
    await call('ask.answer', { id: env.repo.openAsks()[0]!.id, answer: 'reject' }, noAuto);
    await env.engine.idle();
  };
  const since = (n: number, method: string) => env.herdr.calls.slice(n).filter(c => c.method === method).map(c => c.args);
  return { ...env, fail, since };
}

test('ticket.diff with rounds types the diff of the last two kept rounds, and ticket.rounds gives it as text', async () => {
  const env = await twoRounds();
  await env.fail(BASE);
  await expect(call('ticket.diff', { key: 'SHOP-1', rounds: true }, noAuto)).rejects.toMatchObject({ code: 'no_rounds', message: 'ticket SHOP-1 has fewer than two kept rounds' });
  await expect(call('ticket.rounds', { key: 'SHOP-1' }, noAuto)).rejects.toMatchObject({ code: 'no_rounds' });
  await env.fail(END);
  const [api] = env.repo.worktreesFor('SHOP-1');
  env.herdr.addPlugin('herdr-reviewr', ['review']); // a diff plugin shows the stage's diff, not two rounds: it is not asked
  const before = env.herdr.calls.length;
  const { paneId } = await call<{ paneId: string }>('ticket.diff', { key: 'SHOP-1', rounds: true }, noAuto);
  expect(env.since(before, 'splitPane')).toEqual([[api!.rootPaneId, { cwd: api!.path }]]);
  expect(env.since(before, 'runInPane')).toEqual([[paneId, `git --no-pager diff --no-color --no-ext-diff --no-textconv ${BASE} ${END} | cat -v`]]);
  expect(env.since(before, 'openPluginPane')).toEqual([]);
  await expect(call('ticket.diff', { key: 'SHOP-1', rounds: 'yes' }, noAuto)).rejects.toMatchObject({ code: 'bad_params' });

  env.git.diffTrees = async () => ({ text: '+a\n', cut: false });
  expect(await call('ticket.rounds', { key: 'SHOP-1' }, noAuto)).toEqual([{ repo: 'api', from: BASE, to: END, text: '+a\n', cut: false, fromRound: '01-build round 1', toRound: '02-build round 1' }]);
  expect(await call<unknown[]>('ticket.rounds', { key: 'SHOP-1', stage: 'build', rounds: [2, 1] }, noAuto)).toMatchObject([{ from: END, to: BASE }]);
  await expect(call('ticket.rounds', { key: 'SHOP-1', rounds: [1, 3] }, noAuto)).rejects.toMatchObject({ code: 'bad_rounds' });
  for (const rounds of [[1], [1, 2, 3], ['1', '2'], '1..2', [1.5, 2]]) await expect(call('ticket.rounds', { key: 'SHOP-1', rounds }, noAuto)).rejects.toMatchObject({ code: 'bad_params' });
  await expect(call('ticket.rounds', { key: 'NOPE-1' }, noAuto)).rejects.toMatchObject({ code: 'unknown_ticket' });
});

test('ticket.diff with rounds refuses kept trees that are no object ids, and types nothing', async () => {
  const env = await twoRounds();
  await env.fail('t1; rm -rf ~');
  await env.fail(END);
  const before = env.herdr.calls.length;
  await expect(call('ticket.diff', { key: 'SHOP-1', rounds: true }, noAuto)).rejects.toMatchObject({ code: 'bad_state' });
  expect(env.herdr.calls.slice(before).filter(c => c.method === 'splitPane' || c.method === 'runInPane')).toEqual([]);
});

test('ask.notes opens an editor on the ask\'s notes file beside the board, and a reject then takes what was saved', async () => {
  const env = await serve({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', gate: 'human' }], repos: { api: 'repos/api' } });
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: '' }, noAuto);
  await call('ticket.start', { key: 'SHOP-1', dry: true }, noAuto);
  const run = liveRun(env.repo);
  const question = await env.engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which?' });
  await expect(call('ask.notes', { id: question.id }, noAuto)).rejects.toMatchObject({ code: 'bad_ask', message: 'notes go with a reject of a gate or of a human stage' });
  await call('ask.answer', { id: question.id, answer: 'this one' }, noAuto);
  await env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'built' });
  await env.engine.idle();
  const gate = env.repo.openAsks()[0]!;
  expect(gate.kind).toBe('gate');
  const file = join(stateDirOf(), 'tickets', 'SHOP-1', 'asks', `${gate.id}.notes.txt`);
  const [api] = env.repo.worktreesFor('SHOP-1');
  const board = (await env.herdr.snapshot())[0]!.paneId; // any pane herdr shows stands for the board's own
  const before = env.herdr.calls.length;
  const since = (method: string) => env.herdr.calls.slice(before).filter(c => c.method === method).map(c => c.args);
  const { paneId } = await call<{ paneId: string }>('ask.notes', { id: gate.id, pane: board }, noAuto);
  expect(readFileSync(file, 'utf8')).toBe('');
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(since('splitPane')).toEqual([[board, { cwd: process.env.HOME }]]); // the human's home, never a worktree an agent wrote
  expect(since('runInPane')).toEqual([[paneId, `"\${EDITOR:-vi}" '${file}'`]]);
  // what the human saved is kept when the editor is opened again; a pane herdr does not show falls back to the ticket's root pane
  writeFileSync(file, 'api:a.txt:1 fix this\nand the naming\n');
  writeFileSync(join(api!.path, 'a.txt'), 'one\n');
  await call('ask.notes', { id: gate.id, pane: 'gone-pane' }, noAuto);
  expect(readFileSync(file, 'utf8')).toBe('api:a.txt:1 fix this\nand the naming\n');
  expect(since('splitPane').at(-1)).toEqual([api!.rootPaneId, { cwd: process.env.HOME }]);
  await expect(call('ask.notes', { id: 999 }, noAuto)).rejects.toMatchObject({ code: 'unknown_ask' });
  await expect(call('ask.notes', { id: 'x' }, noAuto)).rejects.toMatchObject({ code: 'bad_params' });
  // notes over the socket: with the answer, or from the file the editor left
  await expect(call('ask.answer', { id: gate.id, answer: 'approve', notes: 'x' }, noAuto)).rejects.toMatchObject({ code: 'bad_answer' });
  await expect(call('ask.answer', { id: gate.id, answer: 'reject', notes: 7 }, noAuto)).rejects.toMatchObject({ code: 'bad_params' });
  await call('ask.answer', { id: gate.id, answer: 'reject' }, noAuto);
  await env.engine.idle();
  expect(JSON.parse(readFileSync(join(stateDirOf(), 'tickets', 'SHOP-1', 'reject.human.json'), 'utf8'))).toEqual({
    findings: [{ severity: 'blocking', repo: 'api', file: 'a.txt', line: 1, text: 'fix this' }], notes: ['and the naming'] });
  await expect(call('ask.notes', { id: gate.id }, noAuto)).rejects.toMatchObject({ code: 'already_answered' });
  // the next gate: a draft that is a link is not opened in an editor, and a reject that cannot take it says so in its answer (fix round 1, Minor 4 and 5)
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'built' });
  await env.engine.idle();
  const next = env.repo.openAsks()[0]!;
  const planted = join(stateDirOf(), 'tickets', 'SHOP-1', 'asks', `${next.id}.notes.txt`);
  symlinkSync(file, planted);
  const panes = env.herdr.calls.length;
  await expect(call('ask.notes', { id: next.id }, noAuto)).rejects.toMatchObject({ code: 'bad_state', message: 'the notes file of this ask is not a regular file of drover\'s own; nothing was opened' });
  expect(env.herdr.calls.slice(panes).filter(c => c.method === 'splitPane' || c.method === 'runInPane')).toEqual([]);
  expect(await call('ask.answer', { id: next.id, answer: 'reject' }, noAuto)).toEqual({ ok: true, warning: 'the notes file of this ask could not be read (it must be a regular file of at most 64 KiB): the reject went through without notes' });
  await env.engine.idle();
  expect(existsSync(join(stateDirOf(), 'tickets', 'SHOP-1', 'reject.human.json'))).toBe(false);
});

test('the socket protocol is at the version whose asks carry their audience', () => { // 10: project.add answers offers; 11: plan 5, Task 9 (board tickets carry vaultFailed); 12: Task 11; 13: plan 6, Task 2; 14: Task 4; 15: Task 2's fix round; 16: luumo flow, Task 1
  expect(PROTOCOL).toBe(16);
});

test('concurrent health calls share one herdr check in flight; the next call after it settles starts another', async () => { // plan 6 fix round, Task 4 M1
  const { herdr } = await serve();
  let started = 0;
  let settle!: () => void;
  herdr.ensureReady = () => { started++; return new Promise<void>(r => { settle = r; }); };
  const all = await Promise.all(Array.from({ length: 5 }, () => call<{ verdict: string }>('health', {}, noAuto)));
  expect(all.map(h => h.verdict)).toEqual(Array(5).fill('FAILING'));
  expect(started).toBe(1);
  expect((await call<{ verdict: string }>('health', {}, noAuto)).verdict).toBe('FAILING'); // still that one check
  expect(started).toBe(1);
  settle();
  await new Promise(r => setTimeout(r, 0));
  herdr.ensureReady = async () => { started++; };
  expect((await call<{ verdict: string }>('health', {}, noAuto)).verdict).toBe('OK');
  expect(started).toBe(2);
});

// Plan 6 Task 4: `health`, what `drover daemon status` says first. FAILING: herdr does not answer within its bound. DEGRADED: a kind held by
// a limit, a failed ticket, an ask waiting more than a day. `ping` answers as it did.
test('health is OK, DEGRADED for each of a limit hold, failed tickets and asks waiting over a day, and FAILING when herdr does not answer', async () => {
  const { repo, herdr } = await serve();
  expect(await call('ping', {}, noAuto)).toEqual({ type: 'pong', protocol: PROTOCOL });
  expect(await call('health', {}, noAuto)).toEqual({ verdict: 'OK', reasons: [], waiting: 0, failed: 0 });
  repo.setHold({ kind: 'claude', since: Date.now(), resetsAt: null, probeAt: null, asked: false });
  expect(await call('health', {}, noAuto)).toEqual({ verdict: 'DEGRADED', reasons: ['claude held by a limit'], waiting: 0, failed: 0 });
  repo.dropHold('claude');
  const ticket = (key: string, state: 'failed' | 'waiting_human') => repo.insertTicket({ key, project: 'shop', title: 't', state, stageId: 'build', dry: false, config: null, queuedSeq: null, budgetGrants: 0, auto: null, takenOver: false, kind: 'ticket', flow: null });
  ticket('F-1', 'failed');
  ticket('F-2', 'failed');
  ticket('W-1', 'waiting_human');
  const ask = () => repo.insertAsk({ ticket: 'W-1', runId: null, type: 'approve', title: 'x', body: '', options: [], kind: 'vault', subject: null });
  const old = ask();
  ask(); // just raised: not counted
  const aged = repo.insertAsk({ ticket: 'W-1', runId: null, type: 'approve', title: 'y', body: '', options: [], kind: 'vault', subject: null });
  const setCreated = (id: number, at: number) => (repo as unknown as { db: { query(sql: string): { run(...a: unknown[]): void } } }).db.query('UPDATE asks SET created_at = ? WHERE id = ?').run(at, id);
  setCreated(old.id, Date.now() - 25 * 3_600_000);
  setCreated(aged.id, Date.now() - 23 * 3_600_000); // under a day
  const degraded = await call('health', {}, noAuto);
  expect(degraded).toEqual({ verdict: 'DEGRADED', reasons: expect.arrayContaining(['2 tickets failed', '1 ask waiting more than 24 hours']), waiting: 1, failed: 2 });
  setCreated(aged.id, Date.now() - 48 * 3_600_000);
  repo.answerAsk(old.id, 'approve', null, null); // answered: no longer waiting
  expect(await call('health', {}, noAuto)).toMatchObject({ waiting: 1, failed: 2 });
  herdr.failNext('ensureReady');
  expect(await call('health', {}, noAuto)).toEqual({ verdict: 'FAILING', reasons: ['herdr does not answer', '2 tickets failed', '1 ask waiting more than 24 hours'], waiting: 1, failed: 2 });
  // A herdr that never answers is given 2 s, not its own 30.
  herdr.ensureReady = () => new Promise<void>(() => {});
  const t0 = Date.now();
  expect(await call('health', {}, noAuto)).toMatchObject({ verdict: 'FAILING', reasons: ['herdr does not answer', '2 tickets failed', '1 ask waiting more than 24 hours'] });
  expect(Date.now() - t0).toBeGreaterThanOrEqual(1900);
  expect(Date.now() - t0).toBeLessThan(4000);
  expect(await call('ping', {}, noAuto)).toEqual({ type: 'pong', protocol: PROTOCOL });
});

test('project.add answers the offers, and project.onboard adds a ticket that is not started', async () => {
  const { projectRoot: path, repo } = await serve();
  writeFileSync(join(path, 'repos/api/ARCHITECTURE.md'), '# api\n');
  const added = await call<{ offers: string[] }>('project.add', { path }, noAuto);
  expect(added.offers).toHaveLength(1);
  expect(added.offers[0]).toMatch(/^repo web has no ARCHITECTURE\.md: .* drover project onboard shop --repo web$/);
  expect(await call('project.onboard', { project: 'shop', repo: 'web' }, noAuto)).toMatchObject({ key: 'ONBOARD-web', state: 'new', project: 'shop', flow: null, kind: 'ticket', title: 'Onboard web: ARCHITECTURE.md and dependency rules' });
  expect(readFileSync(join(stateDirOf(), 'tickets', 'ONBOARD-web', 'ticket.md'), 'utf8')).toContain('Write ARCHITECTURE.md at the top of the repo web');
  // added as any ticket is, by the human, and not started: no run, no worktree, nothing in herdr
  expect(repo.logFor('ONBOARD-web').map(e => [e.actor, e.action])).toEqual([['human', 'ticket.add']]);
  expect(repo.runsFor('ONBOARD-web')).toEqual([]);
  expect(repo.worktreesFor('ONBOARD-web')).toEqual([]);
  await expect(call('project.onboard', { project: 'shop', repo: 'web' }, noAuto)).rejects.toMatchObject({ code: 'duplicate_ticket', message: 'ticket ONBOARD-web already exists' });
});

test('project.onboard refuses what it cannot onboard, and is for the human only', async () => {
  const { projectRoot: path, repo, socket } = await serve();
  writeFileSync(join(path, 'repos/api/ARCHITECTURE.md'), '# api\n');
  await expect(call('project.onboard', { project: 'shop', repo: 'api' }, noAuto)).rejects.toMatchObject({ code: 'bad_state', message: 'repo api already has ARCHITECTURE.md' });
  await expect(call('project.onboard', { project: 'shop', repo: 'nope' }, noAuto)).rejects.toMatchObject({ code: 'unknown_repo', message: 'unknown repo nope; repos: api, web' });
  await expect(call('project.onboard', { project: 'nope', repo: 'web' }, noAuto)).rejects.toMatchObject({ code: 'unknown_project', message: 'unknown project: nope' });
  await expect(call('project.onboard', { project: 'shop' }, noAuto)).rejects.toMatchObject({ code: 'bad_params' });
  await expect(call('project.onboard', { project: 'shop', repo: 7 }, noAuto)).rejects.toMatchObject({ code: 'bad_params' });
  expect(await ask(socket, { id: '1', method: 'project.onboard', params: { project: 'shop', repo: 'web' } })).toEqual({ id: '1', ...FORBIDDEN });
  expect(repo.listTickets()).toEqual([]);
  expect(existsSync(join(stateDirOf(), 'tickets', 'ONBOARD-web'))).toBe(false);
});

// Fix round 1: on a volume that folds case two such keys are one ticket folder; refused everywhere, by the name of the ticket that exists.
test('a ticket key that differs from an existing one only by case is refused with a fixed text, through ticket.add and project.onboard', async () => {
  const { repo } = await serve();
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' }, noAuto);
  await expect(call('ticket.add', { project: 'shop', key: 'shop-1', title: 'other', body: 'other' }, noAuto)).rejects.toMatchObject({ code: 'duplicate_ticket', message: 'a ticket whose key differs only by case exists: SHOP-1' });
  await expect(call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: '' }, noAuto)).rejects.toMatchObject({ code: 'duplicate_ticket', message: 'ticket SHOP-1 already exists' });
  await call('ticket.add', { project: 'shop', key: 'onboard-WEB', title: 'mine', body: '' }, noAuto);
  await expect(call('project.onboard', { project: 'shop', repo: 'web' }, noAuto)).rejects.toMatchObject({ code: 'duplicate_ticket', message: 'a ticket whose key differs only by case exists: onboard-WEB' });
  expect(repo.listTickets().map(t => t.key)).toEqual(['SHOP-1', 'onboard-WEB']);
  expect(readFileSync(join(stateDirOf(), 'tickets', 'SHOP-1', 'ticket.md'), 'utf8')).toContain('B'); // the first ticket's folder is as it was
  expect(readFileSync(join(stateDirOf(), 'tickets', 'SHOP-1', 'ticket.md'), 'utf8')).not.toContain('other');
  expect(readdirSync(join(stateDirOf(), 'tickets')).sort()).toEqual(['SHOP-1', 'onboard-WEB']);
});

test('a repo path that stopped being a folder refuses project.add and project.onboard by name, never as an internal error', async () => {
  const { projectRoot: path } = await serve();
  rmSync(join(path, 'repos/web'), { recursive: true });
  writeFileSync(join(path, 'repos/web'), '');
  await expect(call('project.add', { path }, noAuto)).rejects.toMatchObject({ code: 'config_error', message: expect.stringContaining('repo web:') });
  await expect(call('project.onboard', { project: 'shop', repo: 'web' }, noAuto)).rejects.toMatchObject({ code: 'config_error', message: expect.stringContaining('repo web:') });
});

test('project.add carries the vault warnings', async () => { // plan 5, Task 9 fix round 1 (M6)
  const { projectRoot: path } = await serve();
  const vault = mkdtempSync('/tmp/drv-'); // a plain folder under a temp root: no repository
  try {
    writeFileSync(join(path, 'drover.yaml'), `${readFileSync(join(path, 'drover.yaml'), 'utf8')}vault:\n  path: ${vault}\n  mcp: tolaria\n`);
    const added = await call<{ warnings: string[] }>('project.add', { path }, noAuto);
    expect(added.warnings).toContain('vault.mcp is not used yet: Keeper reads the vault\'s files');
    expect(added.warnings).toContain('vault: the vault is not the top of a git repository: no note is written until that changes');
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});
