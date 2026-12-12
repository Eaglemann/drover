import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { stillOwn } from './own';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse, stringify } from 'yaml';
import { call } from '../../src/daemon/client';
import { RealHerdr } from '../../src/herdr/real';
import { initProject } from '../../src/init/init';
import type { Ask, StageRun, Ticket, TicketState, Worktree } from '../../src/types';
import { writeTempProject } from '../unit/helpers-config';
import { HERDR, isolated } from './isolate';
import {
  clearSession, exited, herdr, noneLeft, type Server, SERVER_PATTERN, SESSION, skip, startServer, stopServer, timed, waitFor,
} from './helpers';

// The whole system on a real herdr server (session drover-test), with the fake agent in every stage.
if (skip) console.log(`skipping the dry-run e2e tests: ${skip}`);

const MAIN = resolve(import.meta.dir, '../../src/daemon/main.ts');
const git = ['git', '-c', 'user.name=test', '-c', 'user.email=test@example.com'];
const ENV = ['DROVER_STATE_DIR', 'DROVER_HERDR_SESSION', 'GIT_CONFIG_GLOBAL'] as const;
const savedEnv = Object.fromEntries(ENV.map(k => [k, process.env[k]]));

let root = ''; // the empty global git config
let state = ''; // drover state dir, short: the socket path is limited
let project = '';
let server: Server | undefined;
let daemon: ReturnType<typeof Bun.spawn> | undefined;
const keys: string[] = [];

// Through the guard a world's requests pass (own.ts): a body of this file that outlived it must not reach the daemon of the file that runs next.
const rpc = async <T = any>(method: string, params: object = {}, timeoutMs?: number): Promise<T> => { // async: a refusal is a rejection, which `stopDaemon` survives
  stillOwn(state);
  return call<T>(method, params, { autoStart: false, timeoutMs });
};
const HOOK_RPC_MS = 5000; // every call made in a hook
const GIT_MS = 5000;

/** Polls `fn` every 200 ms until it returns something other than undefined. */
async function until<T>(what: string, fn: () => Promise<T | undefined>, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms / 1000} s waiting for ${what}`);
    await Bun.sleep(200);
  }
}

const matches = (title: string, want: string | RegExp) => (typeof want === 'string' ? title === want : want.test(title));

async function whenAsked(key: string, title: string | RegExp, ms = 60_000): Promise<Ask> {
  return until(`ask ${title} on ${key}`, async () => (await rpc<Ask[]>('inbox')).find(a => a.ticket === key && matches(a.title, title)), ms);
}

async function answerWhenAsked(key: string, title: string | RegExp, answer: string): Promise<void> {
  await rpc('ask.answer', { id: (await whenAsked(key, title)).id, answer });
}

async function acceptWhenAsked(key: string, title: string | RegExp): Promise<void> {
  const ask = await whenAsked(key, title);
  await rpc('ask.answer', { id: ask.id, answer: ask.type === 'task' ? 'pass' : 'approve' });
}

const show = (key: string) => rpc<{ ticket: Ticket; runs: StageRun[]; worktrees: Worktree[] }>('ticket.show', { key });

async function waitForState(key: string, want: TicketState, ms: number): Promise<void> {
  await until(`${key} to be ${want}`, async () => {
    const { ticket } = await show(key);
    if (ticket.state === want) return true;
    if (['failed', 'cancelled', 'done'].includes(ticket.state)) throw new Error(`${key} is ${ticket.state}, expected ${want}`);
    return undefined;
  }, ms);
}

async function addTicket(key: string, script: object): Promise<void> {
  keys.push(key);
  await rpc('ticket.add', { project: 'shop', key, title: `Dry ${key}` });
  writeFileSync(join(state, 'tickets', key, 'fake.json'), JSON.stringify(script));
  await rpc('ticket.start', { key, dry: true });
}

/** On failure, prints the daemon's own log and the drover log of every ticket started so far. */
async function explained(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    const log = join(state, 'daemon.log');
    console.error(`--- daemon.log (tail) ---\n${existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(-40).join('\n') : '(none)'}`);
    for (const key of keys) {
      const entries = await rpc<{ actor: string; action: string; reason: string | null }[]>('log', { ticket: key }).catch(() => []);
      console.error(`--- ${key} ---\n${entries.map(l => `${l.actor} ${l.action} ${l.reason ?? ''}`).join('\n')}`);
    }
    throw e;
  }
}

/** The fixture project in a temp dir, with real git repos; `build` checks for fixed.txt in api. */
function makeProject(): string {
  const dir = writeTempProject({});
  const file = join(dir, 'drover.yaml');
  const cfg = parse(readFileSync(file, 'utf8'));
  cfg.stages.find((s: { id: string }) => s.id === 'build').check = { api: 'test -f fixed.txt', web: 'true' };
  writeFileSync(file, stringify(cfg));
  for (const name of ['api', 'web']) {
    const repo = join(dir, 'repos', name);
    // A local git user: the daemon commits each passing build as the repository's user.
    const local = [['user.name', 'test'], ['user.email', 'test@example.com']].map(([k, v]) => ['git', '-C', repo, 'config', k!, v!]);
    for (const cmd of [['git', 'init', '-q', '-b', 'main', repo], ...local, [...git, '-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init']]) {
      if (Bun.spawnSync(cmd, { timeout: GIT_MS, env: isolated() }).exitCode !== 0) throw new Error(`${cmd.join(' ')} failed`);
    }
  }
  return dir;
}

/** Which socket file is there (inode and change time, since an inode can be reused), or null. */
const socketId = (): string | null => {
  try {
    const s = statSync(join(state, 'drover.sock'));
    return `${s.ino}:${s.ctimeMs}`;
  } catch {
    return null;
  }
};

/**
 * Starts a daemon on the state dir, its output appended to daemon.log, and waits until it answers.
 * No connect is made before a socket other than `stale` exists: under `bun test` a failed connect
 * to a missing socket can be reported as an unhandled error although the client handles it (seen in
 * 2 runs of 12). Budget: socket 10 s, ping 5 s.
 */
async function startDaemon(stale: string | null = null): Promise<void> {
  const log = openSync(join(state, 'daemon.log'), 'a');
  daemon = Bun.spawn([process.execPath, MAIN], { env: isolated({ DROVER_STATE_DIR: state }), stdout: log, stderr: log }); // its own state directory by name, not whatever the variable holds then
  closeSync(log);
  await waitFor(() => ![null, stale].includes(socketId()), 10_000, 'the daemon socket');
  await waitFor(async () => rpc('ping', {}, 1000).then(() => true, () => false), 5000, 'the daemon');
}

/** Asks the daemon to stop, kills it after 10 s; resolves once it has exited (at most about 15 s). */
async function stopDaemon(): Promise<void> {
  if (!daemon) return;
  await rpc('daemon.stop', {}, HOOK_RPC_MS).catch(() => {});
  await Promise.race([daemon.exited, Bun.sleep(10_000)]);
  if (!exited(daemon)) daemon.kill('SIGKILL');
  await daemon.exited;
}

/** Answers every approve and task ask of `keys` as a human would, until all are done. */
async function finishAll(keys: string[], ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    for (const ask of await rpc<Ask[]>('inbox')) {
      if (!keys.includes(ask.ticket)) continue;
      if (ask.type !== 'approve' && ask.type !== 'task') throw new Error(`unexpected ask on ${ask.ticket}: ${ask.type} ${ask.title}`);
      await rpc('ask.answer', { id: ask.id, answer: ask.type === 'task' ? 'pass' : 'approve' });
    }
    const mine = (await rpc<Ticket[]>('ticket.list')).filter(t => keys.includes(t.key));
    const bad = mine.find(t => t.state === 'failed' || t.state === 'cancelled');
    if (bad) throw new Error(`${bad.key} is ${bad.state}`);
    if (mine.every(t => t.state === 'done')) return;
    if (Date.now() > deadline) throw new Error(`not all done: ${mine.map(t => `${t.key} ${t.state} ${t.stageId}`).join(', ')}`);
    await Bun.sleep(200);
  }
}

/**
 * Every pane a run of these finished tickets had is closed (polled: the ticket shows done before the
 * last close has gone through). drover keeps a finished ticket's worktrees, so herdr keeps their
 * workspaces: each ticket still has both worktrees and their root panes stay open.
 */
async function expectPanesClosed(keys: string[]): Promise<void> {
  const h = new RealHerdr({ session: SESSION, bin: HERDR });
  const runPanes = new Set<string>();
  const roots = new Set<string>();
  for (const key of keys) {
    const { ticket, runs, worktrees } = await show(key);
    expect(ticket.state).toBe('done');
    expect(worktrees.map(w => w.repo).sort()).toEqual(['api', 'web']);
    for (const r of runs) if (r.paneId) runPanes.add(r.paneId);
    for (const w of worktrees) roots.add(w.rootPaneId);
  }
  expect(runPanes.size).toBeGreaterThan(0);
  let open = new Set<string>();
  const stillOpen = () => [...runPanes].filter(p => open.has(p));
  try {
    await waitFor(async () => {
      open = new Set((await h.snapshot()).map(p => p.paneId));
      return stillOpen().length === 0;
    }, 5000, 'the run panes to close');
  } catch (e) {
    throw new Error(`${(e as Error).message}; still open: ${stillOpen().join(', ')}`);
  }
  expect([...roots].filter(p => !open.has(p))).toEqual([]);
}

describe.skipIf(Boolean(skip))('dry run', () => {
  // Budget: clearSession 2 x 10 s, server start 10 s (and up to 25 s to kill it on failure), git 4 x 5 s,
  // daemon socket 10 s, ping 5 s, project.add 5 s: about 95 s at worst.
  beforeAll(() => timed('dry-run beforeAll', async () => {
    root = mkdtempSync(join(tmpdir(), 'drover-dry-'));
    state = mkdtempSync(join(tmpdir(), 'drv-'));
    // An empty global git config for the test's own git, the herdr server's and the daemon's: the developer's is neither used nor at risk.
    writeFileSync(join(root, 'gitconfig'), '');
    process.env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
    clearSession();
    server = await startServer();
    project = makeProject();
    Object.assign(process.env, { DROVER_STATE_DIR: state, DROVER_HERDR_SESSION: SESSION });
    await startDaemon();
    await rpc('project.add', { path: project }, HOOK_RPC_MS);
  }), 120_000);

  // Budget: daemon stop about 15 s, server stop about 15 s, session delete 10 s, leftover polls 2 x 5 s.
  afterAll(() => timed('dry-run afterAll', async () => {
    try {
      try {
        await stopDaemon();
      } finally {
        await stopServer(server);
      }
    } finally {
      herdr('session', 'delete', SESSION);
      for (const d of [root, state, project]) if (d) rmSync(d, { recursive: true, force: true });
      for (const k of ENV) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
    if (daemon) expect(exited(daemon)).toBe(true);
    if (server) expect(exited(server)).toBe(true);
    await noneLeft(SERVER_PATTERN);
    await noneLeft('agents/fake.ts --run');
  }), 90_000);

  test('one ticket, intake to done, with a failing check, a reject and a question', () => explained(async () => {
    await addTicket('SHOP-1', {
      build: ['pass', { write: { file: 'WORKTREE:api/fixed.txt', text: 'x' } }, 'pass', // the first check fails, then the file appears
        'pass'], // the second build run, after the review reject
      review: ['reject', 'pass'],
      spec: [{ ask: { type: 'question', title: 'Which queue?' } }, 'pass'],
    });
    // herdr shows the ticket: its workspace `<KEY> <repo>`, its run panes `<KEY> <stage> <persona>`. The spec pane waits on the question.
    await whenAsked('SHOP-1', 'Which queue?');
    const h = new RealHerdr({ session: SESSION, bin: HERDR });
    const labels = (await h.snapshot()).flatMap(p => [p.label, p.workspaceLabel]);
    expect(labels).toContain('SHOP-1 api');
    expect(labels.some(l => /^SHOP-1 spec \S+$/.test(l ?? ''))).toBe(true);
    await answerWhenAsked('SHOP-1', 'Which queue?', 'the job queue');
    await acceptWhenAsked('SHOP-1', 'spec ready');
    await acceptWhenAsked('SHOP-1', /^test/); // the human test stage
    await acceptWhenAsked('SHOP-1', 'pr ready');
    await waitForState('SHOP-1', 'done', 120_000);
    const { runs } = await show('SHOP-1');
    expect(runs.map(r => `${r.stageId} ${r.state}`)).toEqual([
      'intake passed', 'spec passed', 'build passed', 'review rejected', 'build passed', 'review passed', 'test passed', 'pr passed',
    ]);
    const builds = runs.filter(r => r.stageId === 'build');
    expect(builds[0]).toMatchObject({ proof: 'verified', round: 2 }); // the failing check, then the passing one
    expect(builds[1]).toMatchObject({ proof: 'verified', round: 1 });
    expect(runs.find(r => r.stageId === 'intake')!.proof).toBe('reported');
    // The daemon committed the build's work on the ticket branch; nothing is left uncommitted, and nothing needed an approval.
    const api = (await show('SHOP-1')).worktrees.find(w => w.repo === 'api')!.path;
    const inApi = (...args: string[]) => Bun.spawnSync(['git', '-C', api, ...args], { timeout: GIT_MS, env: isolated() }).stdout.toString();
    expect(inApi('log', '-1', '--format=%s')).toBe('SHOP-1: build\n');
    expect(inApi('status', '--porcelain')).toBe('');
    expect(inApi('show', '--name-only', '--format=', 'HEAD')).toBe('fixed.txt\n');
    const log = await rpc<{ action: string; reason: string | null }[]>('log', { ticket: 'SHOP-1' });
    expect(log.filter(l => l.action === 'stage.commit').map(l => l.reason!.split(' ')[0])).toEqual(['api']);
    expect(log.filter(l => l.action === 'diff.hold')).toEqual([]);
    await expectPanesClosed(['SHOP-1']);
  }), 180_000);

  test('a ticket of the luumo template, intake to done, with a product question and the product sign-off', () => explained(async () => {
    const dir = join(root, 'luumo-shop');
    initProject(dir, 'luumo');
    const repo = join(dir, 'api');
    const local = [['user.name', 'test'], ['user.email', 'test@example.com']].map(([k, v]) => ['git', '-C', repo, 'config', k!, v!]);
    for (const cmd of [['git', 'init', '-q', '-b', 'main', repo], ...local, [...git, '-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init']]) {
      if (Bun.spawnSync(cmd, { timeout: GIT_MS, env: isolated() }).exitCode !== 0) throw new Error(`${cmd.join(' ')} failed`);
    }
    writeFileSync(join(dir, 'drover.yaml'), readFileSync(join(dir, 'drover.yaml'), 'utf8').replace('repos: {}', 'repos:\n  api: ./api'));
    await rpc('project.add', { path: dir }, HOOK_RPC_MS);
    keys.push('LUU-1');
    await rpc('ticket.add', { project: 'luumo-shop', key: 'LUU-1', title: 'Dry LUU-1' });
    writeFileSync(join(state, 'tickets', 'LUU-1', 'fake.json'), JSON.stringify({
      intake: [{ ask: { type: 'question', title: 'EU or US?', audience: 'product' } }, { write: { file: 'intake.md', text: 'class: bounded\n' } }, 'pass'],
      spec: [{ ask: { type: 'approve', title: 'spec: product sign-off', audience: 'product' } }, 'pass'],
      plan: [{ write: { file: 'plan.md', text: '- [ ] task 1\n' } }, 'pass'],
      testing: [{ write: { file: 'testing.md', text: '1. open the page -> expect it\n' } }, 'pass'],
    }));
    await rpc('ticket.start', { key: 'LUU-1', dry: true });
    const seen: string[] = [];
    const take = async (title: string, reply: string) => {
      const ask = await whenAsked('LUU-1', title);
      seen.push(`${ask.type} ${ask.title} ${ask.audience}`);
      await rpc('ask.answer', { id: ask.id, answer: reply });
    };
    await take('EU or US?', 'EU only');
    await take('spec: product sign-off', 'approve');
    await take('spec ready', 'approve');
    await take('plan ready', 'approve');
    await take('test to do', 'pass');
    await take('pr ready', 'approve');
    await waitForState('LUU-1', 'done', 120_000);
    expect(seen).toEqual([
      'question EU or US? product', 'approve spec: product sign-off product', 'approve spec ready engineering', 'approve plan ready engineering',
      'task test to do product', 'approve pr ready engineering',
    ]);
    const { runs } = await show('LUU-1');
    expect(runs.map(r => `${r.stageId} ${r.state}`)).toEqual([
      'intake passed', 'spec passed', 'plan passed', 'build passed', 'review passed', 'testing passed', 'test passed', 'pr passed', 'watch passed',
    ]);
    expect(readFileSync(join(state, 'tickets', 'LUU-1', `${String(runs.find(r => r.stageId === 'testing')!.n).padStart(2, '0')}-testing`, 'testing.md'), 'utf8')).toContain('expect it');
  }), 180_000);

  test('five tickets at once all finish', () => explained(async () => {
    const five = ['S-1', 'S-2', 'S-3', 'S-4', 'S-5'];
    for (const key of five) await addTicket(key, { build: [{ write: { file: 'WORKTREE:api/fixed.txt', text: 'x' } }, 'pass'] });
    await finishAll(five, 240_000);
    await expectPanesClosed(five);
  }), 300_000);

  test('no pane of a finished ticket is left open', () => explained(async () => {
    await addTicket('P-1', { build: [{ write: { file: 'WORKTREE:api/fixed.txt', text: 'x' } }, 'pass'] });
    await finishAll(['P-1'], 120_000);
    await expectPanesClosed(['P-1']);
  }), 180_000);

  const SCRIPT = { build: [{ write: { file: 'WORKTREE:api/fixed.txt', text: 'x' } }, 'pass'] };
  const PASSED = ['intake passed', 'spec passed', 'build passed', 'review passed', 'test passed', 'pr passed'];
  const apiOf = async (key: string) => (await show(key)).worktrees.find(w => w.repo === 'api')!;
  const asksOf = async (key: string) => (await rpc<Ask[]>('inbox')).filter(a => a.ticket === key);

  /** The ticket finished every stage once, and build's check found the file its agent wrote in the api worktree at `path`. */
  async function expectBuiltIn(key: string, path: string): Promise<void> {
    const { runs } = await show(key);
    expect(runs.filter(r => r.state === 'passed').map(r => `${r.stageId} ${r.state}`)).toEqual(PASSED);
    expect(runs.find(r => r.stageId === 'build' && r.state === 'passed')!.proof).toBe('verified');
    expect(existsSync(join(path, 'fixed.txt'))).toBe(true);
    expect(realpathSync((await apiOf(key)).path)).toBe(realpathSync(path));
  }

  // Budget: to the gate 60 s, daemon restart 30 s, the ask 30 s, finishing 120 s.
  test('a worktree whose workspace was closed: asked about after a restart, reopened on approval, the gate kept and the next stage run in it', () => explained(async () => {
    await addTicket('W-1', SCRIPT);
    const gate = await whenAsked('W-1', 'spec ready');
    const api = await apiOf('W-1');
    herdr('workspace', 'close', api.workspaceId); // as a user closing it in herdr: the checkout and its branch stay
    expect(existsSync(api.path)).toBe(true);
    await stopDaemon();
    await startDaemon();
    const missing = await whenAsked('W-1', 'worktree for api is missing', 30_000);
    await expect(rpc('ask.answer', { id: gate.id, answer: 'approve' })).rejects.toMatchObject({ code: 'bad_state' }); // the worktree first
    await rpc('ask.answer', { id: missing.id, answer: 'approve' });
    const reopened = await apiOf('W-1');
    expect(realpathSync(reopened.path)).toBe(realpathSync(api.path)); // the same checkout, opened again
    expect((await new RealHerdr({ session: SESSION, bin: HERDR }).snapshot()).some(p => p.workspaceId === reopened.workspaceId)).toBe(true);
    expect((await asksOf('W-1')).map(a => a.id)).toEqual([gate.id]); // the gate is still there
    expect((await show('W-1')).ticket.state).toBe('waiting_human');
    await rpc('ask.answer', { id: gate.id, answer: 'approve' });
    await finishAll(['W-1'], 120_000);
    await expectBuiltIn('W-1', api.path);
    const log = await rpc<{ action: string }[]>('log', { ticket: 'W-1' });
    expect(log.filter(l => l.action === 'ticket.fail' || l.action === 'stage.fail')).toEqual([]);
    await expectPanesClosed(['W-1']);
  }), 300_000);

  // Budget: to the gate 60 s, the ask 30 s, finishing 120 s.
  test('a workspace closed while the daemon runs: the next stage starts no agent and asks, then goes on in the reopened worktree', () => explained(async () => {
    await addTicket('W-2', SCRIPT);
    const gate = await whenAsked('W-2', 'spec ready');
    const api = await apiOf('W-2');
    herdr('workspace', 'close', api.workspaceId);
    await rpc('ask.answer', { id: gate.id, answer: 'approve' }); // build would start in a workspace that is gone
    const missing = await whenAsked('W-2', 'worktree for api is missing', 30_000);
    const held = await show('W-2');
    expect(held.ticket).toMatchObject({ state: 'waiting_human', stageId: 'build' });
    expect(held.runs.at(-1)).toMatchObject({ stageId: 'build', state: 'interrupted', paneId: null });
    await rpc('ask.answer', { id: missing.id, answer: 'approve' });
    await finishAll(['W-2'], 120_000);
    await expectBuiltIn('W-2', api.path);
    await expectPanesClosed(['W-2']);
  }), 300_000);

  // Budget: to the gate 60 s, finishing 120 s.
  test('a worktree whose root pane was closed by hand still gets the next stages', () => explained(async () => {
    await addTicket('R-1', SCRIPT);
    const gate = await whenAsked('R-1', 'spec ready');
    const api = await apiOf('R-1');
    herdr('pane', 'close', api.rootPaneId); // the spec agent's pane keeps the workspace open
    await rpc('ask.answer', { id: gate.id, answer: 'approve' });
    await finishAll(['R-1'], 120_000);
    await expectBuiltIn('R-1', api.path);
    const now = await apiOf('R-1');
    expect(now.workspaceId).toBe(api.workspaceId);
    expect(now.rootPaneId).not.toBe(api.rootPaneId);
    expect((await asksOf('R-1'))).toEqual([]);
    await expectPanesClosed(['R-1']);
  }), 300_000);

  // Budget: finishing 120 s, the close 30 s.
  test('ticket close removes a done ticket\'s clean worktree and its workspace, keeps the dirty one, and deletes no branch', () => explained(async () => {
    await addTicket('C-1', SCRIPT); // build writes fixed.txt into the api worktree, and the daemon commits it: the worktree is clean
    await finishAll(['C-1'], 120_000);
    const before = (await show('C-1')).worktrees;
    const [api, web] = ['api', 'web'].map(name => before.find(w => w.repo === name)!);
    writeFileSync(join(api!.path, 'left.txt'), 'x'); // left there by hand after the ticket: untracked, so api is dirty
    const closed = await rpc<{ worktrees: { repo: string; outcome: string }[] }>('ticket.close', { key: 'C-1' }, 30_000);
    expect(closed.worktrees.map(w => `${w.repo} ${w.outcome}`)).toEqual(['api dirty', 'web removed']);
    expect(existsSync(web!.path)).toBe(false);
    expect(existsSync(join(api!.path, 'left.txt'))).toBe(true);
    const { ticket, worktrees } = await show('C-1');
    expect(ticket.state).toBe('done');
    expect(worktrees.map(w => w.repo)).toEqual(['api']);
    const open = new Set((await new RealHerdr({ session: SESSION, bin: HERDR }).snapshot()).map(p => p.workspaceId));
    expect(open.has(web!.workspaceId)).toBe(false);
    expect(open.has(api!.workspaceId)).toBe(true);
    const branches = (repo: string) => Bun.spawnSync(['git', '-C', join(project, 'repos', repo), 'branch', '--list', web!.branch], { timeout: GIT_MS, env: isolated() }).stdout.toString();
    expect(branches('web')).toContain(web!.branch); // the worktree is gone, its branch is not
    rmSync(join(api!.path, 'left.txt'));
    expect((await rpc<typeof closed>('ticket.close', { key: 'C-1' }, 30_000)).worktrees.map(w => `${w.repo} ${w.outcome}`)).toEqual(['api removed']);
    expect(existsSync(api!.path)).toBe(false);
    expect(branches('api')).toContain(api!.branch);
  }), 240_000);

  // Budget: to the gate 60 s, herdr stop and start 30 s, the daemon's reconnect 20 s, finishing 120 s.
  test('herdr restarted under the running daemon: the daemon reconciles again and a ticket parked at a gate goes on in its restored worktree', () => explained(async () => {
    await addTicket('H-1', SCRIPT);
    const gate = await whenAsked('H-1', 'spec ready');
    const api = await apiOf('H-1');
    const pid = daemon!.pid;
    await stopServer(server);
    server = await startServer(); // the session comes back: same ids, new terminals
    // The driver reconnects with backoff, and the daemon reconciles; nothing of the parked ticket changes.
    const h = new RealHerdr({ session: SESSION, bin: HERDR });
    await waitFor(async () => (await h.snapshot()).some(p => p.workspaceId === api.workspaceId), 10_000, 'the restored workspace');
    await Bun.sleep(3000);
    expect(exited(daemon!)).toBe(false);
    expect(daemon!.pid).toBe(pid);
    expect((await asksOf('H-1')).map(a => a.id)).toEqual([gate.id]);
    expect((await show('H-1')).ticket.state).toBe('waiting_human');
    await rpc('ask.answer', { id: gate.id, answer: 'approve' });
    await finishAll(['H-1'], 120_000);
    await expectBuiltIn('H-1', api.path);
    expect((await apiOf('H-1')).workspaceId).toBe(api.workspaceId);
    const log = await rpc<{ action: string }[]>('log', { ticket: 'H-1' });
    expect(log.filter(l => ['ticket.fail', 'stage.fail', 'recover.ask', 'pane.foreign'].includes(l.action))).toEqual([]);
    await expectPanesClosed(['H-1']);
  }), 300_000);

  // Budget: the ticket to build 60 s, kill 10 s, restart 15 s, finishing 120 s.
  test('without --dry a flow of fake personas starts (the preflight asks nothing of them) and runs through the same launch path', () => explained(async () => {
    keys.push('ND-1');
    await rpc('ticket.add', { project: 'shop', key: 'ND-1', title: 'Not dry ND-1' });
    writeFileSync(join(state, 'tickets', 'ND-1', 'fake.json'), JSON.stringify({ build: [{ write: { file: 'WORKTREE:api/fixed.txt', text: 'x' } }, 'pass'] }));
    await rpc('ticket.start', { key: 'ND-1' }); // no real agent owns a stage: nothing needs to be installed, and the state directory may lie under the temp directory
    await finishAll(['ND-1'], 120_000);
    const { ticket, runs } = await show('ND-1');
    expect(ticket.dry).toBe(false);
    expect(runs.every(r => r.state === 'passed')).toBe(true);
    await expectPanesClosed(['ND-1']);
  }), 180_000);

  test('a daemon killed mid-stage restarts and the ticket finishes without repeating a stage', () => explained(async () => {
    // The first build check fails (no fixed.txt yet), so the build agent is sent back once: a window
    // in which an agent waits on the daemon.
    await addTicket('K-1', { build: ['pass', { write: { file: 'WORKTREE:api/fixed.txt', text: 'x' } }, 'pass'] });
    await acceptWhenAsked('K-1', 'spec ready');
    await until('K-1 at build', async () => ((await show('K-1')).ticket.stageId === 'build' ? true : undefined), 60_000);
    const killed = daemon!;
    killed.kill('SIGKILL');
    await Promise.race([killed.exited, Bun.sleep(10_000)]);
    expect(exited(killed)).toBe(true);
    // The killed daemon left its lock and socket behind; neither may stop the next one.
    const lock = join(state, 'daemon.lock');
    expect(readFileSync(lock, 'utf8')).toBe(String(killed.pid));
    const stale = socketId();
    expect(stale).not.toBeNull();
    await startDaemon(stale);
    expect(readFileSync(lock, 'utf8')).toBe(String(daemon!.pid));

    await finishAll(['K-1'], 120_000);
    const { runs } = await show('K-1');
    for (const stage of new Set(runs.map(r => r.stageId))) {
      const states = runs.filter(r => r.stageId === stage).map(r => r.state);
      expect(states.some((s, i) => s === 'passed' && states[i - 1] === 'passed')).toBe(false);
    }
    const log = await rpc<{ actor: string; action: string }[]>('log', { ticket: 'K-1' });
    expect(log.filter(l => l.action.startsWith('recover.')).length).toBeGreaterThan(0);
    expect(log.filter(l => l.action.startsWith('recover.')).every(l => l.actor === 'daemon')).toBe(true);
    await expectPanesClosed(['K-1']);
  }), 240_000);
});
