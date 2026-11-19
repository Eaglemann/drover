import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';
import { call } from '../../src/daemon/client';
import { acquireLock, LockHeldError } from '../../src/daemon/lock';
import { startServer } from '../../src/daemon/server';
import { HerdrError } from '../../src/herdr/driver';
import { createHerdr } from '../../src/herdr/index';
import { MockHerdr } from '../../src/herdr/mock';
import { liveRun, teardown } from './helpers';
import { serve, stopServers } from './helpers-server';

const MAIN = resolve(import.meta.dir, '../../src/daemon/main.ts');
const noAuto = { autoStart: false };
const spawned: number[] = [];
const savedHerdr = process.env.DROVER_HERDR;

afterEach(async () => {
  for (const pid of spawned.splice(0)) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  await stopServers();
  teardown();
  if (savedHerdr === undefined) delete process.env.DROVER_HERDR;
  else process.env.DROVER_HERDR = savedHerdr;
});

/** Sends raw text on one connection and collects `n` response lines. */
function raw(socket: string, text: string, n: number): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(socket);
    let buf = '';
    conn.on('connect', () => conn.write(text));
    conn.on('data', d => {
      buf += d;
      const lines = buf.split('\n').filter(Boolean);
      if (lines.length >= n) { conn.destroy(); resolve(lines); }
    });
    conn.on('error', reject);
  });
}

test('ping', async () => {
  await serve();
  expect(await call('ping', {}, noAuto)).toEqual({ type: 'pong' });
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
  await expect(call('agent.done', { runId: 1, status: 'maybe', summary: 's' }, noAuto)).rejects.toMatchObject({ code: 'bad_params', message: expect.stringContaining('status') });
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
  expect(good).toEqual({ id: '7', result: { type: 'pong' } });
});

test('unknown method', async () => {
  await serve();
  await expect(call('nope', {}, noAuto)).rejects.toMatchObject({ code: 'unknown_method' });
});

test('two requests on one connection are answered in order', async () => {
  const { socket } = await serve();
  const lines = await raw(socket,
    '{"id":"a","method":"project.list","params":{}}\n{"id":"b","method":"ping","params":{}}\n{"id":"c","method":"inbox","params":{}}\n', 3);
  expect(lines.map(l => JSON.parse(l).id)).toEqual(['a', 'b', 'c']);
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
  expect(await call('ping', {}, noAuto)).toEqual({ type: 'pong' });
});

test('the socket is mode 0600 and a missing state directory is created 0700', async () => {
  const { socket } = await serve();
  expect(statSync(socket).mode & 0o777).toBe(0o600);
  const parent = mkdtempSync('/tmp/drv-');
  const nested = join(parent, 'sub');
  const { engine, repo } = await serve();
  const server = await startServer({ engine, repo }, join(nested, 's.sock'));
  expect(statSync(nested).mode & 0o777).toBe(0o700);
  await server.close();
  rmSync(parent, { recursive: true, force: true });
});

test('a socket path that is too long fails clearly', async () => {
  const { engine, repo } = await serve();
  await expect(startServer({ engine, repo }, `/tmp/${'a'.repeat(120)}.sock`)).rejects.toThrow(/too long/);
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

test('agent.done and agent.ask drive the engine; inbox and ask.answer round-trip', async () => {
  const { repo, engine } = await serve();
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: '' }, noAuto);
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  const run = liveRun(repo);
  const ask = await call<any>('agent.ask', { runId: run.id, type: 'question', title: 'Which?' }, noAuto);
  const inbox = await call<any[]>('inbox', {}, noAuto);
  expect(inbox.map(a => a.id)).toEqual([ask.id]);
  await call('ask.answer', { id: ask.id, answer: 'this one' }, noAuto);
  await engine.idle();
  expect(await call<any[]>('inbox', {}, noAuto)).toEqual([]);
  await call('agent.done', { runId: run.id, status: 'pass', summary: 'ok' }, noAuto);
  await engine.idle();
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('spec');
  const log = await call<any[]>('log', { ticket: 'SHOP-1' }, noAuto);
  expect(log.map(e => e.action)).toContain('ticket.start');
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

test('lock: an unreadable (garbage) lock file is replaced', async () => {
  const dir = mkdtempSync('/tmp/drv-');
  await Bun.write(join(dir, 'daemon.lock'), 'garbage');
  acquireLock(dir).release();
  expect(existsSync(join(dir, 'daemon.lock'))).toBe(false);
  rmSync(dir, { recursive: true, force: true });
});

test('createHerdr picks the mock only when asked', async () => {
  process.env.DROVER_HERDR = 'mock';
  expect(createHerdr()).toBeInstanceOf(MockHerdr);
  delete process.env.DROVER_HERDR;
  expect(() => createHerdr()).toThrow(HerdrError);
});

test('second daemon on the same state dir exits 1 with one line', async () => {
  const dir = mkdtempSync('/tmp/drv-');
  const lock = acquireLock(dir);
  try {
    const p = Bun.spawn(['bun', MAIN], { env: { ...process.env, DROVER_STATE_DIR: dir, DROVER_HERDR: 'mock' }, stderr: 'pipe' });
    expect(await p.exited).toBe(1);
    const err = (await new Response(p.stderr).text()).trim();
    expect(err.split('\n')).toEqual([`drover daemon is already running for ${dir}`]);
  } finally {
    lock.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a daemon whose herdr is not available prints one error line, frees the lock and exits 1', async () => {
  const dir = mkdtempSync('/tmp/drv-');
  const env: Record<string, string | undefined> = { ...process.env, DROVER_STATE_DIR: dir };
  delete env.DROVER_HERDR;
  const p = Bun.spawn(['bun', MAIN], { env, stderr: 'pipe' });
  expect(await p.exited).toBe(1);
  expect((await new Response(p.stderr).text()).trim()).toBe('error: the real herdr driver is not built yet');
  expect(existsSync(join(dir, 'daemon.lock'))).toBe(false);
  rmSync(dir, { recursive: true, force: true });
});

test('auto-start: call starts a daemon, reuses it, and daemon.stop removes socket and lock', async () => {
  const dir = mkdtempSync('/tmp/drv-');
  process.env.DROVER_STATE_DIR = dir;
  process.env.DROVER_HERDR = 'mock';
  try {
    expect(await call('ping', {})).toEqual({ type: 'pong' });
    const pid = Number(readFileSync(join(dir, 'daemon.lock'), 'utf8'));
    spawned.push(pid);
    expect(await call('ping', {})).toEqual({ type: 'pong' });
    expect(Number(readFileSync(join(dir, 'daemon.lock'), 'utf8'))).toBe(pid);
    expect(await call('daemon.stop', {})).toEqual({ ok: true });
    for (let i = 0; i < 100 && (existsSync(join(dir, 'drover.sock')) || existsSync(join(dir, 'daemon.lock'))); i++) await Bun.sleep(50);
    expect(existsSync(join(dir, 'drover.sock'))).toBe(false);
    expect(existsSync(join(dir, 'daemon.lock'))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
