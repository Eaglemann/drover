import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { type AgentMethod, agentCall, channelOk, cliPath, ctlDir, pending, prepareRun, requestDir, respond, turnCtl, turnDir } from '../../src/agents/channel';
import { agentHandlers, type Handler, startAgentChannel } from '../../src/daemon/agents';
import { seatHandlers } from '../../src/daemon/seats';
import { turnHandlers } from '../../src/daemon/turns';
import { CHECK_PGID, type CheckRunner, recordCheck } from '../../src/engine/check';
import { Engine } from '../../src/engine/engine';
import { askFile } from '../../src/engine/folder';
import { seatCtl, seatDir, stateDir, ticketDir } from '../../src/paths';
import { FakePr } from '../../src/pr/fake';
import type { Repo } from '../../src/store/repo';
import type { StageRun, SupervisorRun } from '../../src/types';
import { answer, atStage, checks, fakeGit, feedbackPath, liveRun, openAsk, resultPath, runDirOf, seated, started, teardown, withFlows, withSupervisor, writeDefaultScope } from './helpers';

type Env = Awaited<ReturnType<typeof started>>;

const channels: { stop(): unknown }[] = [];
const temps: string[] = [];
const stderr = console.error;

afterEach(() => {
  for (const c of channels.splice(0)) c.stop();
  for (const d of temps.splice(0)) {
    try { chmodSync(d, 0o700); } catch { /* not a directory, or gone */ }
    rmSync(d, { recursive: true, force: true });
  }
  console.error = stderr;
  teardown();
});

const ID = '0123456789abcdef';
const OTHER = 'fedcba9876543210';
const PASS = { method: 'done', params: { status: 'pass', summary: 'ok' } };

function temp(): string {
  const d = mkdtempSync(join(tmpdir(), 'drover-channel-'));
  temps.push(d);
  return d;
}

/** The daemon's side with the daemon's own handlers. `every` is the poll interval; by default it never fires and the test calls `pass()`. */
function channel(env: Pick<Env, 'engine' | 'repo'>, every = 3_600_000, handlers = agentHandlers(env.engine, env.repo), keepMs?: number) {
  const c = startAgentChannel(env.repo, handlers, every, keepMs);
  channels.push(c);
  return c;
}

const rpc = (run: StageRun): string => requestDir(runDirOf(run));
const requestFile = (run: StageRun, id = ID): string => join(rpc(run), `${id}.json`);
/** Writes a request as an agent might, complete at once. */
function write(run: StageRun, body: unknown, id = ID): void {
  writeFileSync(requestFile(run, id), typeof body === 'string' ? body : JSON.stringify(body));
}
/** The daemon's answer to request `id` of the run, or null when there is none. */
function answerTo(run: StageRun, id = ID): any {
  const file = join(ctlDir(run.id), 'res', `${id}.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}
const answers = (run: StageRun): string[] => readdirSync(join(ctlDir(run.id), 'res'));
const logged = (repo: Repo, action: string, key = 'S-1') => repo.logFor(key).filter(e => e.action === action);
const call = <T = unknown>(run: StageRun, method: 'done' | 'ask' | 'context', params: object, ms = 2000) =>
  agentCall<T>(runDirOf(run), ctlDir(run.id), method, params, ms);

/** S-1 and S-2 on one engine, both with a live intake run. */
async function twoTickets() {
  const env = await started('S-1');
  await env.engine.addTicket({ project: 'shop', key: 'S-2', title: 'Other', body: 'B' });
  await env.engine.startTicket('S-2');
  const [one, two] = ['S-1', 'S-2'].map(key => env.repo.liveRuns().find(r => r.ticket === key)!);
  return { ...env, one: one!, two: two! };
}

// ---- the round trip ----

test('a request is answered and removed', async () => {
  const { repo, engine } = await started('S-1');
  const run = liveRun(repo);
  channels.push(startAgentChannel(repo, { done: (r, p) => engine.agentDone({ runId: r.id }, p as any) }, 5));
  await agentCall(runDirOf(run), ctlDir(run.id), 'done', { status: 'pass', summary: 'ok' }, 2000);
  expect(repo.getRun(run.id)!.state).toBe('passed');
  expect(readdirSync(requestDir(runDirOf(run)))).toEqual([]); // removed by the agent's own command, once it had its answer
});

test('the daemon changes nothing in .rpc: an answered request stays until the agent\'s command removes it', async () => {
  const env = await atStage('S-1', 'build', () => ({ result: new Promise(() => {}), kill() {} }));
  const run = liveRun(env.repo);
  const c = channel(env);
  write(run, { method: 'context', params: {} });
  writeFileSync(join(rpc(run), 'notes.txt'), 'n');
  const before = readFileSync(requestFile(run), 'utf8');
  await c.pass();
  await c.pass();
  expect(answerTo(run).result.stageId).toBe('build');
  expect(readdirSync(rpc(run)).sort()).toEqual([`${ID}.json`, 'notes.txt']);
  expect(readFileSync(requestFile(run), 'utf8')).toBe(before);
  // The command that reads an error removes its request as well.
  await expect(call(run, 'done', { status: 'reject', summary: 'no' })).rejects.toMatchObject({ code: 'timeout' }); // nothing polls: it stays
  expect(readdirSync(rpc(run))).toHaveLength(3);
  channel(env, 5);
  await expect(call(run, 'done', { status: 'reject', summary: 'no' })).rejects.toMatchObject({ code: 'not_permitted' });
  expect(readdirSync(rpc(run))).toHaveLength(3);
});

test('ask and context answer what the socket methods did', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  channel(env, 5);
  const wts = env.repo.worktreesFor('S-1');
  expect(await call(run, 'context', {})).toEqual({
    ticket: 'S-1', stageId: 'intake', runDir: runDirOf(run), ticketDir: join(stateDir(), 'tickets', 'S-1'),
    worktrees: ['api', 'web'].map(name => ({ repo: name, path: wts.find(w => w.repo === name)!.path })), kind: 'ticket', criteria: [], records: [],
  });
  const ask = await call<{ id: number }>(run, 'ask', { type: 'choice', title: 'Which db?', options: ['pg', 'sqlite'], audience: 'product' });
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ id: ask.id, runId: run.id, kind: 'agent', title: 'Which db?', options: ['pg', 'sqlite'], audience: 'product' });
  expect(await call(run, 'done', { status: 'pass', summary: 'ok' }).catch(e => e.code)).toBe('bad_state'); // the ticket waits on the human
});

test('the run is the directory, whatever the request says', async () => {
  const env = await twoTickets();
  const { repo, one, two } = env;
  const c = channel(env);
  const claims = { runId: two.id, run: two.id, ticket: 'S-2', paneId: two.paneId, pane: two.paneId, runDir: runDirOf(two), ctl: ctlDir(two.id) };
  write(one, { method: 'done', params: { ...claims, status: 'pass', summary: 'mine' }, ...claims });
  await c.pass();
  expect(repo.getRun(one.id)).toMatchObject({ state: 'passed', summary: 'mine' });
  expect(repo.getRun(two.id)).toMatchObject({ state: 'working', summary: null });
  expect(repo.getTicket('S-2')!.stageId).toBe('intake');
  expect(answers(two)).toEqual([]);
  // An ask and a context request are the directory's run's too.
  const spec = repo.liveRuns().find(r => r.ticket === 'S-1')!;
  write(spec, { method: 'ask', params: { ...claims, type: 'question', title: 'Q?' } }, OTHER);
  write(spec, { method: 'context', params: claims }, ID);
  await c.pass();
  expect(repo.openAsks().map(a => [a.ticket, a.runId])).toEqual([['S-1', spec.id]]);
  expect(answerTo(spec).result).toMatchObject({ ticket: 'S-1', stageId: 'spec', runDir: runDirOf(spec) });
  expect(repo.getTicket('S-2')!.state).toBe('active');
});

test('a done written while the daemon was down is carried out once when it starts', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  write(run, PASS); // nothing is polling
  await Bun.sleep(50);
  expect(env.repo.getRun(run.id)!.state).toBe('working');
  const c = channel(env);
  await c.pass();
  await c.pass();
  expect(env.repo.getRun(run.id)!.state).toBe('passed');
  expect(logged(env.repo, 'stage.pass')).toHaveLength(1);
  expect(answerTo(run)).toEqual({ result: { ok: true } });
  expect(readdirSync(rpc(run))).toEqual([`${ID}.json`]); // the daemon removes nothing; the answer is the record
});

test('an engine error comes back with its code', async () => {
  const hanging: CheckRunner = () => ({ result: new Promise(() => {}), kill() {} });
  const env = await atStage('S-1', 'build', hanging);
  const run = liveRun(env.repo);
  channel(env, 5);
  await call(run, 'done', { status: 'pass', summary: 'ok' });
  expect(env.repo.getRun(run.id)!.state).toBe('checking');
  await expect(call(run, 'done', { status: 'pass', summary: 'again' })).rejects.toMatchObject({
    name: 'RpcError', code: 'no_active_run', message: 'no working stage run matches this done',
  });
});

test('no answer within the timeout', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  await expect(agentCall(runDirOf(run), ctlDir(run.id), 'done', {}, 200)).rejects.toMatchObject({
    code: 'timeout', message: 'the drover daemon did not answer; it may be down, or this run may have ended. Wait, then run the same command again.',
  });
  expect(readdirSync(rpc(run))).toHaveLength(1); // the request stays for a daemon that starts later
});

test('an unknown method is answered unknown_method, inherited names included', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  const c = channel(env);
  const methods = ['hook', 'ticket.cancel', 'daemon.stop', 'constructor', '__proto__', 'toString', ''];
  methods.forEach((method, i) => write(run, { method, params: {} }, `000000000000000${i}`));
  await c.pass();
  // `hook` (the handlers here have none) is refused before it is looked up: a hook call never comes through the run directory.
  expect(answerTo(run, '0000000000000000')).toEqual({ error: { code: 'forbidden', message: 'a hook call is not taken from the run directory' } });
  for (const i of [...methods.keys()].slice(1)) expect(answerTo(run, `000000000000000${i}`)).toEqual({ error: { code: 'unknown_method', message: 'unknown method' } });
  expect(env.repo.getRun(run.id)!.state).toBe('working');
});

test('what a handler throws besides an engine error is answered internal, without detail', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  const seen: unknown[] = [];
  console.error = (...a: unknown[]) => void seen.push(...a);
  const c = channel(env, undefined, { done: () => { throw new Error('secret detail /etc/passwd'); } });
  write(run, PASS);
  await c.pass();
  expect(answerTo(run)).toEqual({ error: { code: 'internal', message: 'internal error (see daemon.log)' } });
  expect(String(seen[0])).toContain('secret detail');
});

test.each([
  { status: 'x', summary: 's' }, { status: 'pass' }, { status: 'pass', summary: 7 }, { status: ['pass'], summary: 's' },
  { status: 'pass', summary: 's', artifact: 7 }, {},
])('done with params %j is bad_params and the run stays working', async params => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  const before = env.repo.logFor('S-1').length;
  channel(env, 5);
  await expect(call(run, 'done', params)).rejects.toMatchObject({ code: 'bad_params' });
  expect(env.repo.getRun(run.id)!.state).toBe('working');
  expect(env.repo.logFor('S-1')).toHaveLength(before);
  expect(existsSync(resultPath(run))).toBe(false);
});

test.each([
  { type: 'order', title: 't' }, { type: 'question' }, { type: 'question', title: 1 }, { type: 'question', title: 't', body: {} },
  { type: 'choice', title: 't', options: 'a' }, { type: 'choice', title: 't', options: ['a', 2] },
  { type: 'question', title: 't', audience: 'sales' }, { type: 'question', title: 't', audience: ['product'] }, { type: 'question', title: 't', audience: null },
])('ask with params %j is bad_params and raises nothing', async params => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  channel(env, 5);
  await expect(call(run, 'ask', params)).rejects.toMatchObject({ code: 'bad_params' });
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
});

// ---- what lies in .rpc is data ----

const big = (): string => JSON.stringify({ method: 'done', params: { status: 'pass', summary: 'x'.repeat(5 * 1024 * 1024) } });
const BAD: [string, (file: string, elsewhere: string) => void][] = [
  ['a symlink to a request elsewhere', (file, elsewhere) => {
    writeFileSync(join(elsewhere, 'request.json'), JSON.stringify(PASS));
    symlinkSync(join(elsewhere, 'request.json'), file);
  }],
  ['a symlink to nothing', (file, elsewhere) => symlinkSync(join(elsewhere, 'gone'), file)],
  ['a FIFO', file => void Bun.spawnSync(['mkfifo', file])],
  ['5 MiB of json', file => writeFileSync(file, big())],
  ['an empty file', file => writeFileSync(file, '')],
  ['not json', file => writeFileSync(file, 'x')],
  ['half of a request, its writer still busy', file => writeFileSync(file, '{"method":"done","params":{"status":"pa')],
  ['an array', file => writeFileSync(file, '[]')],
  ['null', file => writeFileSync(file, 'null')],
  ['a string', file => writeFileSync(file, '"done"')],
  ['no params', file => writeFileSync(file, '{"method":"done"}')],
  ['params that are a list', file => writeFileSync(file, '{"method":"done","params":["pass"]}')],
  ['params that are null', file => writeFileSync(file, '{"method":"done","params":null}')],
  ['a method that is not a string', file => writeFileSync(file, '{"method":["done"],"params":{"status":"pass","summary":"ok"}}')],
  ['a megabyte of open brackets', file => writeFileSync(file, '['.repeat(1024 * 1024))],
];

test.each(BAD)('%s is answered bad_request', async (_name, plant) => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  const elsewhere = temp();
  plant(requestFile(run), elsewhere);
  expect(lstatSync(requestFile(run))).toBeDefined(); // it was planted
  const before = env.repo.logFor('S-1').length;
  const c = channel(env);
  const start = Date.now();
  await c.pass();
  expect(Date.now() - start).toBeLessThan(2000); // nothing waited for: a FIFO has no writer
  expect(answerTo(run)).toEqual({ error: { code: 'bad_request', message: 'a request must be a JSON object {method, params}' } });
  expect(env.repo.getRun(run.id)!.state).toBe('working');
  expect(env.repo.logFor('S-1')).toHaveLength(before);
  const answeredAt = statSync(join(ctlDir(run.id), 'res', `${ID}.json`)).mtimeMs;
  await c.pass();
  expect(statSync(join(ctlDir(run.id), 'res', `${ID}.json`)).mtimeMs).toBe(answeredAt); // answered once
  expect(readdirSync(rpc(run))).toEqual([`${ID}.json`]); // and left as it is
  if (existsSync(join(elsewhere, 'request.json'))) expect(readFileSync(join(elsewhere, 'request.json'), 'utf8')).toBe(JSON.stringify(PASS));
});

test('a directory named like a request is answered bad_request once and stops nothing', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  mkdirSync(requestFile(run));
  writeFileSync(join(requestFile(run), 'inside.json'), JSON.stringify(PASS));
  const c = channel(env);
  await c.pass();
  expect(answerTo(run).error.code).toBe('bad_request');
  const first = statSync(join(ctlDir(run.id), 'res', `${ID}.json`)).mtimeMs;
  write(run, { method: 'context', params: {} }, OTHER);
  await c.pass();
  await c.pass();
  expect(answerTo(run, OTHER).result.ticket).toBe('S-1');
  expect(statSync(join(ctlDir(run.id), 'res', `${ID}.json`)).mtimeMs).toBe(first); // not answered again
  expect(readdirSync(requestFile(run))).toEqual(['inside.json']); // nothing inside it is touched
  expect(env.repo.getRun(run.id)!.state).toBe('working');
});

test('a file not named like a request id is left alone', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  const names = [
    'notes.json', `${ID}.tmp`, `${ID}`, `${ID}.json.bak`, `${ID}.res.json`, `${ID.toUpperCase()}.json`, `${ID.slice(1)}.json`, `${ID}0.json`,
    `x${ID.slice(1)}.json`, '.json', ` ${ID}.json`,
  ].sort();
  for (const name of names) writeFileSync(join(rpc(run), name), JSON.stringify(PASS));
  const c = channel(env);
  await c.pass();
  await c.pass();
  expect(readdirSync(rpc(run)).sort()).toEqual(names);
  expect(answers(run)).toEqual([]);
  expect(env.repo.getRun(run.id)!.state).toBe('working');
});

test('a request the agent is still writing under its temporary name is not read until it is renamed', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  const c = channel(env);
  writeFileSync(join(rpc(run), `${ID}.tmp`), '{"method":"done","params":{"status":"pass",'); // a slow, or never finished, write
  await c.pass();
  expect(answers(run)).toEqual([]);
  writeFileSync(join(rpc(run), `${ID}.tmp`), JSON.stringify(PASS));
  renameSync(join(rpc(run), `${ID}.tmp`), requestFile(run));
  await c.pass();
  expect(answerTo(run)).toEqual({ result: { ok: true } });
});

// ---- the shape of the run directory is not trusted ----

test('.rpc replaced by a symlink: nothing is read, answered or deleted', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  const victim = temp();
  writeFileSync(join(victim, 'package.json'), '{}');
  writeFileSync(join(victim, `${ID}.json`), JSON.stringify(PASS));
  rmSync(rpc(run), { recursive: true });
  symlinkSync(victim, rpc(run));
  expect(channelOk(runDirOf(run))).toBe(false);
  const c = channel(env);
  await c.pass();
  await c.pass();
  expect(readdirSync(victim).sort()).toEqual([`${ID}.json`, 'package.json']);
  expect(readFileSync(join(victim, `${ID}.json`), 'utf8')).toBe(JSON.stringify(PASS));
  expect(answers(run)).toEqual([]);
  expect(env.repo.getRun(run.id)!.state).toBe('working');
  expect(logged(env.repo, 'channel.refused')).toHaveLength(1);
  expect(logged(env.repo, 'channel.refused')[0]).toMatchObject({ actor: 'daemon', reason: expect.stringContaining(`run ${run.id}`) });
  expect(pending(runDirOf(run))).toEqual([]);
});

test('.rpc pointed at another run\'s .rpc does not take that run\'s requests', async () => {
  const env = await twoTickets();
  const { repo, one, two } = env;
  rmSync(rpc(one), { recursive: true });
  symlinkSync(rpc(two), rpc(one)); // run 1's agent would have run 2's requests counted as its own
  write(two, { method: 'done', params: { status: 'pass', summary: 'two is done' } });
  const c = channel(env);
  await c.pass();
  await c.pass();
  expect(repo.getRun(one.id)).toMatchObject({ state: 'working', summary: null });
  expect(answers(one)).toEqual([]);
  expect(repo.getRun(two.id)).toMatchObject({ state: 'passed', summary: 'two is done' }); // carried out once, for the run it was written for
  expect(logged(repo, 'stage.pass', 'S-2')).toHaveLength(1);
  expect(answerTo(two)).toEqual({ result: { ok: true } });
  expect(logged(repo, 'channel.refused', 'S-1')).toHaveLength(1);
  expect(logged(repo, 'channel.refused', 'S-2')).toEqual([]);
});

test.each([
  ['a dangling symlink', (rpcDir: string, elsewhere: string) => symlinkSync(join(elsewhere, 'gone'), rpcDir)],
  ['a symlink to the run directory itself', (rpcDir: string) => symlinkSync(join(rpcDir, '..'), rpcDir)],
  ['a file', (rpcDir: string) => writeFileSync(rpcDir, JSON.stringify(PASS))],
  ['missing', () => {}],
])('.rpc that is %s is refused, and the pass goes on to other runs', async (_name, plant) => {
  const env = await twoTickets();
  const { repo, one, two } = env;
  rmSync(rpc(one), { recursive: true });
  plant(rpc(one), temp());
  write(two, PASS);
  const c = channel(env);
  await c.pass();
  await c.pass();
  expect(repo.getRun(one.id)!.state).toBe('working');
  expect(answers(one)).toEqual([]);
  expect(logged(repo, 'channel.refused', 'S-1')).toHaveLength(1);
  expect(repo.getRun(two.id)!.state).toBe('passed');
});

test.each(['the other run\'s .rpc', 'the other run\'s answers'])('.rpc swapped for a link to %s after the daemon\'s check: nothing there is removed or changed', async where => {
  const env = await twoTickets();
  const { repo, one, two } = env;
  const real = agentHandlers(env.engine, repo);
  write(two, { method: 'context', params: {} }, OTHER);
  const c = channel(env);
  await c.pass(); // run 2 has a request, with its answer not yet read by its command
  const target = where.endsWith('.rpc') ? rpc(two) : join(ctlDir(two.id), 'res');
  const before = readFileSync(join(target, `${OTHER}.json`), 'utf8');
  // Run 1 asks under the same id; while its request is being handled (after every check), its `.rpc` becomes a link.
  const swapping = channel(env, undefined, {
    context: (run, p) => {
      if (run.id === one.id) {
        renameSync(rpc(one), join(runDirOf(one), 'moved'));
        symlinkSync(target, rpc(one));
      }
      return real.context!(run, p);
    },
  });
  write(one, { method: 'context', params: {} }, OTHER);
  await swapping.pass();
  await swapping.pass();
  expect(answerTo(one, OTHER).result.ticket).toBe('S-1'); // its answer is written, in its own control directory
  expect(readFileSync(join(target, `${OTHER}.json`), 'utf8')).toBe(before);
  expect(existsSync(requestFile(two, OTHER))).toBe(true);
  expect(answerTo(two, OTHER).result.ticket).toBe('S-2');
  expect(readdirSync(join(runDirOf(one), 'moved'))).toEqual([`${OTHER}.json`]);
  expect(logged(repo, 'channel.refused', 'S-1')).toHaveLength(1); // from the next pass on
});

test('respond writes one answer in the control directory and takes no path for an id', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  write(run, PASS);
  const inRunDir = readdirSync(runDirOf(run)).sort();
  respond(ctlDir(run.id), ID, { result: 1 });
  respond(ctlDir(run.id), ID, { result: 2 }); // the first answer stands
  expect(answerTo(run)).toEqual({ result: 1 });
  writeFileSync(join(ctlDir(run.id), 'keep.json'), 'keep');
  for (const id of ['../keep', '../../x', `${ID}/../../keep`, '', 'a'.repeat(15)]) respond(ctlDir(run.id), id, { result: 2 });
  expect(readFileSync(join(ctlDir(run.id), 'keep.json'), 'utf8')).toBe('keep');
  expect(readdirSync(ctlDir(run.id)).sort()).toEqual(['drover', 'keep.json', 'req', 'res']);
  expect(answers(run)).toEqual([`${ID}.json`]);
  expect(readdirSync(runDirOf(run)).sort()).toEqual(inRunDir);
  expect(readdirSync(rpc(run))).toEqual([`${ID}.json`]);
});

test('a run directory that is a link to another run\'s directory is refused, and nothing is written through it', async () => {
  const env = await twoTickets();
  const { repo, one, two } = env;
  const dir = runDirOf(one);
  renameSync(dir, `${dir}.moved`);
  symlinkSync(runDirOf(two), dir); // run 1's agent would have run 2's requests, and run 2's directory, as its own
  expect(channelOk(dir)).toBe(false);
  expect(pending(dir)).toEqual([]);
  write(two, { method: 'done', params: { status: 'pass', summary: 'two is done' } });
  const c = channel(env);
  await c.pass();
  await c.pass();
  expect(repo.getRun(one.id)).toMatchObject({ state: 'working', summary: null });
  expect(answers(one)).toEqual([]);
  expect(logged(repo, 'channel.refused', 'S-1')).toHaveLength(1);
  expect(logged(repo, 'channel.refused', 'S-1')[0]!.reason).toContain(`run ${one.id}`);
  expect(repo.getRun(two.id)).toMatchObject({ state: 'passed', summary: 'two is done' });
  expect(logged(repo, 'stage.pass', 'S-2')).toHaveLength(1);
  const result = readFileSync(resultPath(two), 'utf8');
  const inTwo = readdirSync(runDirOf(two), { recursive: true });
  // The daemon writes nothing for run 1 in a run directory: its result is kept in the ticket folder.
  await env.engine.agentDone({ runId: one.id }, { status: 'pass', summary: 'one says so' });
  expect(repo.getRun(one.id)!.state).toBe('passed');
  expect(JSON.parse(readFileSync(resultPath(one), 'utf8'))).toMatchObject({ summary: 'one says so' });
  expect(readFileSync(resultPath(two), 'utf8')).toBe(result);
  expect(readdirSync(runDirOf(two), { recursive: true })).toEqual(inTwo);
  expect(logged(repo, 'result.error', 'S-1')).toEqual([]);
  expect(existsSync(join(`${dir}.moved`, 'result.json'))).toBe(false);
});

// ---- once ----

test('a request whose command died before reading its answer stays, and is carried out once, also by the next daemon', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  write(run, { method: 'ask', params: { type: 'question', title: 'Which queue?' } });
  const c = channel(env);
  await c.pass();
  expect(existsSync(requestFile(run))).toBe(true);
  expect(env.repo.asksFor(run.id)).toHaveLength(1);
  await answer(env.engine, env.repo, 'S-1', 'jobs'); // the ticket is active again: the same ask could be raised again
  await c.pass();
  await c.pass();
  await channel(env).pass(); // a daemon started later knows it by its answer, not by memory
  expect(env.repo.asksFor(run.id)).toHaveLength(1);
  expect(logged(env.repo, 'ask.raise')).toHaveLength(1);
  expect(existsSync(requestFile(run))).toBe(true);
});

test('a request whose answer cannot be written is not carried out again', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  let calls = 0;
  console.error = () => {};
  const c = channel(env, undefined, { context: () => ++calls });
  rmSync(join(ctlDir(run.id), 'res'), { recursive: true });
  writeFileSync(join(ctlDir(run.id), 'res'), 'in the way');
  write(run, { method: 'context', params: {} });
  for (let i = 0; i < 3; i++) await c.pass();
  expect(calls).toBe(1);
});

test('an id that was answered is not carried out again when the agent writes it again', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  const c = channel(env);
  write(run, { method: 'ask', params: { type: 'question', title: 'Q?' } });
  await c.pass();
  const first = answerTo(run);
  await answer(env.engine, env.repo, 'S-1', 'yes');
  write(run, PASS); // the same id, another request
  await c.pass();
  expect(env.repo.getRun(run.id)!.state).toBe('working');
  expect(answerTo(run)).toEqual(first); // the first answer stands
});

test('a request still being handled is not started again, and delays no other run', async () => {
  const env = await twoTickets();
  const { repo, one, two } = env;
  let calls = 0;
  let release = (_: unknown) => {};
  const slow: Handler = (run, p) => {
    if (run.id !== one.id) return agentHandlers(env.engine, repo).done!(run, p);
    calls++;
    return new Promise(r => (release = r));
  };
  const c = channel(env, 5, { done: slow });
  write(one, PASS);
  await call(two, 'done', { status: 'pass', summary: 'ok' }); // answered while run 1's handler has not returned
  await Bun.sleep(60); // a dozen passes
  expect(calls).toBe(1);
  expect(answers(one)).toEqual([]);
  void c.pass();
  release({ ok: 'late' });
  for (let i = 0; i < 100 && answerTo(one) === null; i++) await Bun.sleep(10);
  expect(answerTo(one)).toEqual({ result: { ok: 'late' } });
  await Bun.sleep(30);
  expect(calls).toBe(1);
});

test('a run that copies another run\'s request id neither delays nor suppresses that run\'s request', async () => {
  const env = await twoTickets();
  const { repo, one, two } = env;
  let release = (_: unknown) => {};
  let held = 0;
  const real = agentHandlers(env.engine, repo);
  const c = channel(env, undefined, {
    ...real,
    context: run => { // run 1's request under the copied id is never done being handled
      held++;
      return run.id === one.id ? new Promise(r => (release = r)) : 'two';
    },
  });
  write(one, { method: 'context', params: {} }); // run 1 comes first in every pass
  write(two, { method: 'done', params: { status: 'pass', summary: 'two' } }); // the same id
  const first = c.pass();
  for (let i = 0; i < 100 && answerTo(two) === null; i++) await Bun.sleep(5);
  expect(answerTo(two)).toEqual({ result: { ok: true } }); // in the very pass that took run 1's
  expect(repo.getRun(two.id)).toMatchObject({ state: 'passed', summary: 'two' });
  expect(answers(one)).toEqual([]);
  void c.pass(); // run 1's is still being handled: not started again
  await Bun.sleep(20);
  expect(held).toBe(1);
  release('one');
  await first;
  expect(answerTo(one)).toEqual({ result: 'one' });
  expect(logged(repo, 'stage.pass', 'S-2')).toHaveLength(1);
  expect(repo.getRun(one.id)!.state).toBe('working');
});

test('a run directory stuffed with requests and other files is worked off in bounded passes', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  for (let i = 0; i < 300; i++) writeFileSync(join(rpc(run), `junk-${i}.txt`), 'x');
  const ids = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(16, '0'));
  for (const id of ids) write(run, { method: 'context', params: {} }, id);
  const c = channel(env);
  await c.pass();
  expect(answers(run).length).toBeLessThanOrEqual(16);
  for (let i = 0; i < 4; i++) await c.pass();
  expect(answers(run)).toHaveLength(40);
  expect(readdirSync(rpc(run))).toHaveLength(340); // nothing removed
  // Answered requests left behind are skipped without being read, and a new one is still found.
  write(run, { method: 'context', params: {} }, 'ffffffffffffffff');
  const times = answers(run).map(n => statSync(join(ctlDir(run.id), 'res', n)).mtimeMs);
  await c.pass();
  expect(answers(run)).toHaveLength(41);
  expect(answers(run).filter(n => n !== 'ffffffffffffffff.json').map(n => statSync(join(ctlDir(run.id), 'res', n)).mtimeMs)).toEqual(times);
});

test('only live runs with a persona are served', async () => {
  const env = await started('S-1');
  const intake = liveRun(env.repo);
  const c = channel(env);
  await env.engine.agentDone({ runId: intake.id }, { status: 'pass', summary: 'ok' });
  write(intake, { method: 'ask', params: { type: 'question', title: 'late' } }); // its run has ended
  await c.pass();
  expect(answers(intake)).toEqual([]);
  expect(env.repo.openAsks()).toEqual([]);
  expect(existsSync(requestFile(intake))).toBe(true);
});

test('stop waits for the handlers in flight', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  let release = (_: unknown) => {};
  const c = channel(env, undefined, { context: () => new Promise(r => (release = r)) });
  write(run, { method: 'context', params: {} });
  void c.pass();
  await Bun.sleep(10);
  let stopped = false;
  const stopping = c.stop().then(() => { stopped = true; });
  await Bun.sleep(30);
  expect(stopped).toBe(false);
  expect(answerTo(run)).toBeNull();
  release('late');
  await stopping;
  expect(answerTo(run)).toEqual({ result: 'late' }); // answered before stop resolved: the store is still open then
});

// ---- control directories do not outlive their runs ----

const ctlLeft = (): string[] => readdirSync(join(stateDir(), 'runs')).sort();

test.each([
  ['passed', async (env: Env, run: StageRun) => env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'ok' })],
  ['rejected', async (env: Env, run: StageRun) => env.engine.agentDone({ runId: run.id }, { status: 'reject', summary: 'no' })],
  ['cancelled', async (env: Env) => env.engine.cancelTicket('S-1')],
  ['moved away from', async (env: Env) => env.engine.moveTicket('S-1', 'spec')],
  ['failed', async (env: Env, run: StageRun) => {
    env.herdr.failNext('prompt', new Error('herdr said no'));
    await env.engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Q?' });
    await answer(env.engine, env.repo, 'S-1', 'yes'); // the answer cannot be delivered: the run fails
  }],
  ['interrupted, its pane gone', async (env: Env, run: StageRun) => {
    env.herdr.killPane(run.paneId!);
    await env.engine.tick();
  }],
])('the control directory of a run that was %s is removed', async (_how, end) => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  const c = channel(env, undefined, undefined, 0);
  write(run, { method: 'context', params: {} });
  await c.pass();
  expect(ctlLeft()).toContain(String(run.id)); // kept while the run is live, with its answers
  await end(env, run);
  await env.engine.idle();
  expect(env.repo.getRun(run.id)!.endedAt).not.toBeNull();
  await c.pass();
  expect(existsSync(ctlDir(run.id))).toBe(false);
  expect(ctlLeft()).toEqual(env.repo.liveRuns().map(r => String(r.id)).sort()); // only what is live now
  expect(existsSync(runDirOf(run))).toBe(true); // the run directory is the record: untouched
});

test('what a dead daemon left of ended runs is removed by the next one; a gated run keeps its artifact', async () => {
  const env = await atStage('S-1', 'spec');
  const spec = liveRun(env.repo);
  writeFileSync(join(runDirOf(spec), 'spec.md'), '# spec');
  await env.engine.agentDone({ runId: spec.id }, { status: 'pass', summary: 'ok', artifact: 'spec.md' });
  expect(env.repo.getRun(spec.id)!.state).toBe('waiting_gate');
  const intake = env.repo.runsFor('S-1')[0]!;
  expect(ctlLeft()).toEqual([String(intake.id), String(spec.id)]); // no channel ran: the ended intake run's is still there
  mkdirSync(join(stateDir(), 'runs', '999', 'res'), { recursive: true }); // of a run the store does not know
  writeFileSync(join(stateDir(), 'runs', 'README'), 'not a run');
  const c = channel(env, undefined, undefined, 0);
  await c.pass();
  await c.pass();
  expect(ctlLeft()).toEqual([String(spec.id), 'README']);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(JSON.parse(readFileSync(resultPath(spec), 'utf8')).artifact).toEndWith('/spec.md');
  await c.pass();
  expect(existsSync(ctlDir(spec.id))).toBe(false);
});

test('an ended run\'s control directory stays for its command to read the last answer, and while a request is in flight', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  const kept = channel(env, 5); // the daemon's own keep time
  await call(run, 'done', { status: 'pass', summary: 'ok' }); // the request that ended the run got its answer
  await Bun.sleep(60);
  expect(existsSync(ctlDir(run.id))).toBe(true);
  await kept.stop();
  // With no keep time: not while a handler of the run has not answered.
  const build = env.repo.liveRuns()[0]!;
  let release = (_: unknown) => {};
  const c = channel(env, undefined, { context: () => new Promise(r => (release = r)) }, 0);
  write(build, { method: 'context', params: {} });
  const first = c.pass();
  await env.engine.cancelTicket('S-1');
  await c.pass();
  expect(existsSync(ctlDir(build.id))).toBe(true);
  release('late');
  await first;
  expect(answerTo(build)).toEqual({ result: 'late' });
  await c.pass();
  expect(existsSync(ctlDir(build.id))).toBe(false);
});

test('stop ends the polling', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  const c = startAgentChannel(env.repo, agentHandlers(env.engine, env.repo), 5);
  c.stop();
  write(run, PASS);
  await Bun.sleep(60);
  expect(env.repo.getRun(run.id)!.state).toBe('working');
});

// ---- the agent's side trusts only the control directory ----

test('a response the agent wrote itself is not read', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  const dir = runDirOf(run);
  mkdirSync(join(dir, 'res'));
  // Whatever id the call takes, every place an agent can write holds a ready-made answer for it.
  const planted = JSON.stringify({ result: { ok: true } });
  const plant = setInterval(() => {
    for (const name of readdirSync(rpc(run))) {
      const id = name.split('.')[0]!;
      writeFileSync(join(rpc(run), `${id}.res.json`), planted);
      writeFileSync(join(dir, 'res', `${id}.json`), planted);
    }
  }, 5);
  try {
    await expect(agentCall(dir, ctlDir(run.id), 'done', { status: 'pass', summary: 'ok' }, 300)).rejects.toMatchObject({ code: 'timeout' });
  } finally {
    clearInterval(plant);
  }
  expect(readdirSync(join(dir, 'res')).length).toBeGreaterThan(0);
});

// ---- what left the run directory's reach ----

test('the pgid file of a check is in the daemon-only directory', async () => {
  const files: (string | undefined)[] = [];
  const runner: CheckRunner = (_command, _cwd, _timeoutMs, pgidFile) => {
    files.push(pgidFile);
    return { result: Promise.resolve({ code: 0, output: '', timedOut: false }), kill() {} };
  };
  const env = await atStage('S-1', 'build', runner);
  const run = liveRun(env.repo);
  await env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'ok' });
  await env.engine.idle();
  expect(files).toEqual([join(ctlDir(run.id), CHECK_PGID), join(ctlDir(run.id), CHECK_PGID)]); // api, web
  expect(files[0]!.startsWith(`${runDirOf(run)}/`)).toBe(false);
});

test('a process group an agent names in its run directory is not killed by the next daemon', async () => {
  const env = await atStage('S-1', 'build');
  const run = liveRun(env.repo);
  const bystander = Bun.spawn(['sh', '-c', 'sleep 47.3'], { detached: true, stdout: 'ignore', stderr: 'ignore' });
  try {
    recordCheck(join(runDirOf(run), CHECK_PGID), bystander.pid); // as an agent would plant it, in the old place
    const next = new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: fakeGit(env.repo) });
    await next.reconcile();
    await Bun.sleep(200);
    expect(() => process.kill(bystander.pid, 0)).not.toThrow();
    expect(existsSync(join(runDirOf(run), CHECK_PGID))).toBe(true); // not even read
  } finally {
    bystander.kill('SIGKILL');
    await bystander.exited;
  }
});

test('what an agent plants at result.json in its run directory is left alone: the result is kept in the ticket folder', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  const victim = join(temp(), 'victim');
  writeFileSync(victim, 'precious');
  const planted = join(runDirOf(run), 'result.json');
  symlinkSync(victim, planted);
  await env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'ok' });
  expect(readFileSync(victim, 'utf8')).toBe('precious');
  expect(lstatSync(planted).isSymbolicLink()).toBe(true);
  expect(JSON.parse(readFileSync(resultPath(run), 'utf8'))).toMatchObject({ status: 'pass', summary: 'ok' });
  expect(readdirSync(runDirOf(run)).sort()).toEqual(['.rpc', 'result.json']);
});

const replaceRunDir: [string, (dir: string) => void][] = [
  ['a regular file', dir => {
    renameSync(dir, `${dir}.moved`);
    writeFileSync(dir, 'not a directory');
  }],
  ['a dangling link', dir => {
    renameSync(dir, `${dir}.moved`);
    symlinkSync(join(dir, '..', 'nowhere'), dir);
  }],
];

test.each(replaceRunDir)('a run directory replaced by %s stops no gate answer, pass or reject', async (_, replace) => {
  const env = await atStage('S-1', 'spec');
  const spec = liveRun(env.repo);
  await env.engine.agentDone({ runId: spec.id }, { status: 'pass', summary: 'spec ok' });
  replace(runDirOf(spec));
  await env.engine.answerAsk(openAsk(env.repo, 'S-1').id, { answer: 'reject', note: 'again' }); // does not throw
  await env.engine.idle();
  expect(env.repo.getRun(spec.id)!.state).toBe('rejected');
  const again = liveRun(env.repo);
  writeDefaultScope(again);
  await env.engine.agentDone({ runId: again.id }, { status: 'pass', summary: 'spec ok' });
  replace(runDirOf(again));
  await env.engine.answerAsk(openAsk(env.repo, 'S-1').id, { answer: 'approve' });
  await env.engine.idle();
  expect(env.repo.getRun(again.id)!.state).toBe('passed');
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'build' });
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'built' }); // build: check, then review
  await env.engine.idle();
  const review = liveRun(env.repo);
  replace(runDirOf(review));
  await env.engine.agentDone({ runId: review.id }, { status: 'reject', summary: 'no' });
  expect(env.repo.getRun(review.id)!.state).toBe('rejected');
  for (const r of [spec, again, review]) expect(existsSync(resultPath(r))).toBe(true);
  expect(logged(env.repo, 'result.error')).toEqual([]);
});

// Task 8 re-review, item 3: intake reads its run directory at the pass; one the agent broke holds no list.
const breakIntakeDir: [string, (dir: string) => void][] = [
  ...replaceRunDir,
  ['an unsearchable directory', dir => {
    writeFileSync(join(dir, 'repos.json'), '["web"]');
    chmodSync(dir, 0o600);
  }],
];
const GATED_INTAKE = { stages: [{ id: 'intake', owner: 'planner', prompt: 'prompts/intake.md', gate: 'human' }, { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] };

test.each(breakIntakeDir)('an intake run directory replaced by %s: its own pass and a gate approve go through, with no list', async (_, replace) => {
  for (const [key, overrides] of [['S-1', {}], ['S-2', GATED_INTAKE]] as const) {
    const env = await started(key, overrides);
    const intake = liveRun(env.repo);
    try {
      if (key === 'S-2') await env.engine.agentDone({ runId: intake.id }, { status: 'pass', summary: 'ok' });
      replace(runDirOf(intake));
      if (key === 'S-2') await env.engine.answerAsk(openAsk(env.repo, key).id, { answer: 'approve' }); // does not throw
      else await env.engine.agentDone({ runId: intake.id }, { status: 'pass', summary: 'ok' });
      await env.engine.idle();
    } finally {
      try { chmodSync(runDirOf(intake), 0o700); } catch { /* replaced: not a directory */ }
    }
    expect(env.repo.getRun(intake.id)!.state).toBe('passed');
    expect(env.repo.getTicket(key)!.state).toBe('active');
    expect(env.repo.worktreesFor(key).map(w => w.repo).sort()).toEqual(['api', 'web']); // no list: every repo kept
    expect(logged(env.repo, 'result.error', key)).toEqual([]);
    teardown();
  }
});

test('a run directory swapped for a link to another run\'s, right before a pass, a reject, a gate answer and a feedback write, gets nothing written through it', async () => {
  const env = await twoTickets();
  const { repo } = env;
  const victim = runDirOf(env.two);
  const before = readdirSync(victim, { recursive: true }).sort();
  const swap = (run: StageRun) => {
    const dir = runDirOf(run);
    renameSync(dir, `${dir}.moved`);
    symlinkSync(victim, dir);
  };
  const s1 = () => repo.liveRuns().find(r => r.ticket === 'S-1')!;
  swap(env.one);
  await env.engine.agentDone({ runId: env.one.id }, { status: 'pass', summary: 'intake' }); // a pass
  const spec = s1();
  swap(spec);
  await env.engine.agentDone({ runId: spec.id }, { status: 'reject', summary: 'redo' }); // a reject, and the feedback of the next run
  const spec2 = s1();
  expect(readFileSync(feedbackPath(spec2), 'utf8')).toBe('redo\n');
  writeDefaultScope(spec2);
  await env.engine.agentDone({ runId: spec2.id }, { status: 'pass', summary: 'spec' });
  swap(spec2);
  await answer(env.engine, repo, 'S-1', 'reject', 'once more'); // a gate answer, and feedback again
  const spec3 = s1();
  writeDefaultScope(spec3);
  await env.engine.agentDone({ runId: spec3.id }, { status: 'pass', summary: 'spec' });
  swap(spec3);
  await answer(env.engine, repo, 'S-1', 'approve');
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'build' });
  expect(readdirSync(victim, { recursive: true }).sort()).toEqual(before);
  for (const r of [env.one, spec, spec2, spec3]) expect(existsSync(resultPath(r))).toBe(true);
});

// ---- the source scan: what in src/ writes where a path built from a run directory points ----

const WRITE = /\b(writeFileSync|writeAtomic|keepFile|writeResult|mkdirSync|renameSync|rmSync|unlinkSync|appendFileSync|copyFileSync|cpSync|symlinkSync|linkSync|chmodSync|truncateSync|openSync)\(/;
const RUN_DIR = ['runPath', 'runDir', 'requestDir'];
// Where a function or method starts (its name is the first group of one of the three): names bound in one do not reach another.
// A const may be typed (`export const f: T = ...`); a method's signature may span several lines (`  name(` ... `  ): T {`).
const DECL = /^(?:export )?(?:async )?function\s+(\w+)|^(?:export )?(?:const|let) (\w+)(?::.*?)? = |^ {2}(?!(?:if|for|while|switch|catch|return)\b)(?:private |public |static |async )*(\w+)(?:<[^>]*>)?\(.*\{\s*$/;
const METHOD_OPEN = /^ {2}(?!(?:if|for|while|switch|catch|return)\b)(?:private |public |static |async )*(\w+)(?:<[^>]*>)?\($/;

/** `text` split where each function or method starts, each piece with the name it declares. */
function functionsOf(text: string): { name: string | null; lines: string[] }[] {
  const out: { name: string | null; lines: string[] }[] = [{ name: null, lines: [] }];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    const m = DECL.exec(line);
    const open = METHOD_OPEN.exec(line);
    // `  name(` opens a method only when the next line back at its indent closes the signature with `{`, not a call with `);`.
    const close = open && lines.slice(i + 1).find(l => /^ {2}\S/.test(l));
    if (m) out.push({ name: m[1] ?? m[2] ?? m[3] ?? null, lines: [] });
    else if (open && close && /^ {2}\)[^;]*\{\s*$/.test(close)) out.push({ name: open[1]!, lines: [] });
    out.at(-1)!.lines.push(line);
  });
  return out;
}

/** Whether `text` calls one of `fns` other than as `basename(<fn>(...))`, which keeps only the name. */
const callsOne = (text: string, fns: string[]): boolean =>
  fns.some(fn => [...text.matchAll(new RegExp(`\\b${fn}\\(`, 'g'))].some(m => !text.slice(0, m.index).endsWith('basename(')));

/**
 * The functions, in any of `texts` (the files of src/), that build a path from a run directory: whose
 * body calls `runPath(`, `runDir(` or `requestDir(`, or another such function, other than inside
 * `basename(`. A call to one is a run-directory path wherever it is made.
 */
function runDirHelpers(texts: string[]): string[] {
  const fns = [...RUN_DIR];
  for (let grew = true; grew;) {
    grew = false;
    for (const text of texts) {
      for (const { name, lines } of functionsOf(text)) {
        if (name && !fns.includes(name) && callsOne(lines.slice(1).join('\n') + lines[0]!.slice(lines[0]!.indexOf(name) + name.length), fns)) grew = !!fns.push(name);
      }
    }
  }
  return fns;
}

/** The top-level arguments of a call, from the text after its '('. */
function callArgs(rest: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i]!;
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && depth-- === 0) return [...out, rest.slice(from, i)];
    else if (c === ',' && depth === 0) {
      out.push(rest.slice(from, i));
      from = i + 1;
    }
  }
  return [...out, rest.slice(from)];
}

/**
 * Each call in `text` that writes, creates, renames, links or removes at a path built from a run
 * directory: from a call to `runPath(`, `runDir(`, `requestDir(` or another of `helpers`
 * (`runDirHelpers`), from a name bound to one in the same function (followed through further
 * bindings), or from anything named `runDir`.
 */
function runDirWrites(text: string, helpers: string[] = RUN_DIR): string[] {
  const sites: string[] = [];
  for (const { lines } of functionsOf(text)) {
    const bound = new Set(['runDir']);
    const named = (t: string) => callsOne(t, helpers) || [...bound].some(b => new RegExp(`\\b${b}\\b(?!\\()`).test(t));
    for (let grew = true; grew;) {
      grew = false;
      for (const line of lines) {
        const m = /\b(?:const|let|var)\s+(\w+)\s*=\s*(.*)/.exec(line);
        if (m && !bound.has(m[1]!) && named(m[2]!)) grew = !!bound.add(m[1]!);
      }
    }
    for (const line of lines) {
      const m = WRITE.exec(line);
      if (!m) continue;
      const args = callArgs(line.slice(m.index + m[0].length));
      const targets = /^(renameSync|copyFileSync|cpSync|symlinkSync|linkSync)$/.test(m[1]!) ? args.slice(0, 2) : args.slice(0, 1);
      if (targets.some(named)) sites.push(line.trim());
    }
  }
  return sites;
}

test('the source scan finds a write at a path built from a run directory, directly or through names', () => {
  expect(runDirWrites("  writeFileSync(join(runPath(key, n, id), 'x'), text);")).toHaveLength(1);
  expect(runDirWrites("function f() {\n  const d = runPath(key, n, id);\n  const file = join(d, 'x');\n  keepFile(file, text);\n}")).toHaveLength(1);
  expect(runDirWrites("function f(runDir: string) {\n  renameSync(tmp, join(runDir, 'x'));\n}")).toHaveLength(1);
  expect(runDirWrites("  rmSync(requestDir(dir), { recursive: true });")).toHaveLength(1);
  // A name bound in another function, or a run directory only in what is written, is not a target.
  expect(runDirWrites("function f() {\n  const d = runPath(key, n, id);\n}\nfunction g(d: string) {\n  writeFileSync(other, d);\n}")).toEqual([]);
  // Through a helper that builds the path, in the same file or exported from another (Task 10 review, Important 1).
  const same = "const f = () => join(runPath(a, b, c), 'x');\nfunction g() {\n  keepFile(f(), t);\n}";
  expect(runDirWrites(same, runDirHelpers([same]))).toEqual(['keepFile(f(), t);']);
  const a = "export const runFile = (k: string): string => join(runPath(k, 1, 's'), 'x');\nexport function deeper(k: string) {\n  return join(runFile(k), 'y');\n}";
  const b = "function g() {\n  writeAtomic(runFile(key), text);\n  const p = deeper(key);\n  rmSync(p);\n}";
  expect(runDirWrites(b, runDirHelpers([a, b]))).toEqual(['writeAtomic(runFile(key), text);', 'rmSync(p);']);
  // A helper that keeps only the run directory's name builds no path into it.
  const kept = "export const kept = (k: string) => join(ticketDir(k), 'r', basename(runPath(k, 1, 's')));\nfunction g() {\n  keepFile(kept(k), t);\n}";
  expect(runDirWrites(kept, runDirHelpers([kept]))).toEqual([]);
  // A typed const, and a method whose signature spans several lines (Task 10 re-review).
  const typed = "export const typedFile: (k: string) => string = k => join(runPath(k, 1, 's'), 'x');\nfunction g() {\n  keepFile(typedFile(key), t);\n}";
  expect(runDirWrites(typed, runDirHelpers([typed]))).toEqual(['keepFile(typedFile(key), t);']);
  const method = [
    'class C {', '  private where(', '    key: string,', '    n: number,', '  ): string {', "    return join(runPath(key, n, 's'), 'x');", '  }',
    '  other() {', '  writeFileSync(', '    tmp,', '  );', '    rmSync(this.where(k, 1));', '  }', '}',
  ].join('\n');
  expect(runDirHelpers([method])).toContain('where');
  expect(runDirHelpers([method])).not.toContain('writeFileSync'); // a call split over lines declares nothing
  expect(runDirWrites(method, runDirHelpers([method]))).toEqual(['rmSync(this.where(k, 1));']);
});

test('no daemon code creates or writes in a run directory once its agent may exist', () => {
  const files = [...new Bun.Glob('**/*.ts').scanSync('src')].map(f => ({ f, text: readFileSync(`src/${f}`, 'utf8') }));
  const helpers = runDirHelpers(files.map(x => x.text));
  const sites: string[] = [];
  for (const { f, text } of files) {
    expect(text).not.toMatch(/'(result\.json|feedback\.md)'/); // the daemon's own files are in the ticket folder
    sites.push(...runDirWrites(text, helpers).map(line => `${f}: ${line}`));
  }
  expect(sites.sort()).toEqual([
    // The agent's side: its request files (`agentCall`; a hook's, `bound`, go to the control directory's `req` instead: hook.test.ts), and the fake agent's scope, pull request text,
    // brief and self-audit trace (with the output it cites).
    'agents/channel.ts: renameSync(`${request}.tmp`, `${request}.json`);',
    'agents/channel.ts: if (text !== undefined || (over && bound)) rmSync(`${request}.json`, { force: true }); // the daemon removes nothing here',
    'agents/channel.ts: writeFileSync(`${request}.tmp`, sent);',
    "agents/fake.ts: if (!existsSync(file)) writeFileSync(file, 'fake brief');",
    "agents/fake.ts: if (!existsSync(file)) writeFileSync(file, '# Spec\\n\\nA dry run\\'s spec: nothing is specified.\\n');", // its spec.md (plan 5, Task 10)
    "agents/fake.ts: if (!existsSync(file)) writeFileSync(file, 'fake pull request text');",
    "agents/fake.ts: if (!existsSync(file)) writeFileSync(file, ctx.worktrees.map(w => `## ${w.repo}: ARCHITECTURE.md\\nNo drift detected\\n`).join('\\n'));", // its drift.md (plan 5, Task 11)
    "agents/fake.ts: writeFileSync(file, JSON.stringify({ fence: Object.fromEntries(ctx.worktrees.map(w => [w.repo, ['.']])), important: [] }));",
    "agents/fake.ts: writeFileSync(join(ctx.runDir, 'audit.txt'), 'fake audit');",
    "agents/fake.ts: writeFileSync(file, JSON.stringify({ criteria: ids.map(id => ({ id, evidence: [{ kind: 'output', path: 'audit.txt' }] })) }));",
    "agents/fake.ts: writeFileSync(file, JSON.stringify(value));",
    // The daemon's, both before the run's agent exists: `.rpc` in `prepareRun`, the directory in `runDir`.
    'agents/channel.ts: mkdirSync(requestDir(runDir), { recursive: true });',
    'engine/folder.ts: mkdirSync(dir, { recursive: true });',
    // A review panel's run has no agent of its own, so its directory is never an agent's: the daemon writes the checked findings there (panel.ts).
    'engine/panel.ts: const found = panelVerdict(core, ticket, run, stage, stage.owners!, (persona, checked) => keepFile(findingsFile(dir, persona), checked));',
  ].sort());
  // `runDir` (which creates) is called once, by `startStage`, before the run's agent exists; everything else takes `runPath`.
  const calls: string[] = [];
  for (const f of new Bun.Glob('**/*.ts').scanSync('src')) {
    for (const line of readFileSync(`src/${f}`, 'utf8').split('\n')) if (/\brunDir\(/.test(line) && !/function runDir\(/.test(line)) calls.push(`${f}: ${line.trim()}`);
  }
  expect(calls).toEqual(['engine/engine.ts: const dir = runDir(ticket.key, n, stage.id);']);
  expect(readFileSync('src/agents/channel.ts', 'utf8').match(/prepareRun\(/g)).toHaveLength(1); // its one definition
  expect(readFileSync('src/engine/engine.ts', 'utf8').match(/prepareRun\(run\.id, dir\);/g)).toHaveLength(1); // called once, by `startStage`
});

test('a run directory replaced by a file is refused once by the channel, not an error on every pass', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  const errors: string[] = [];
  console.error = (...a: unknown[]) => void errors.push(a.join(' '));
  replaceRunDir[0]![1](runDirOf(run));
  const c = channel(env);
  for (let i = 0; i < 5; i++) await c.pass();
  expect(logged(env.repo, 'channel.refused')).toHaveLength(1);
  expect(errors).toEqual([]);
});

// ---- done: what a persona may report ----

test('reject needs reject_stage', async () => {
  const { engine, repo } = await atStage('S-1', 'build'); // minimalist: no reject_stage
  await expect(engine.agentDone({ runId: liveRun(repo).id }, { status: 'reject', summary: 'no' })).rejects.toMatchObject({
    code: 'not_permitted', message: 'persona minimalist may not reject a stage; pass, or ask a human',
  });
  expect(liveRun(repo).state).toBe('working');
  expect(logged(repo, 'stage.reject')).toEqual([]);
  expect(existsSync(resultPath(liveRun(repo)))).toBe(false);
});

test('a reject without reject_stage is refused over the channel too, and a pass still works', async () => {
  const env = await atStage('S-1', 'build');
  const run = liveRun(env.repo);
  channel(env, 5);
  await expect(call(run, 'done', { status: 'reject', summary: 'no' })).rejects.toMatchObject({ code: 'not_permitted' });
  expect(env.repo.getRun(run.id)!.state).toBe('working');
  await call(run, 'done', { status: 'pass', summary: 'ok' });
  await env.engine.idle();
  expect(env.repo.getRun(run.id)!.state).toBe('passed');
});

test.each(['/etc/passwd', '../../../x', '../ticket.md', 'missing.md', 'link-out', 'link-out/hosts', '.', ''])('artifact %p is refused', async artifact => {
  const { engine, repo } = await started('S-1');
  const run = liveRun(repo);
  symlinkSync('/etc', join(runDirOf(run), 'link-out')); // inside the run directory by name, outside it by real path
  await expect(engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'ok', artifact })).rejects.toMatchObject({ code: 'bad_artifact' });
  expect(liveRun(repo)).toMatchObject({ id: run.id, state: 'working' });
  expect(existsSync(resultPath(run))).toBe(false);
});

test('an artifact in the run directory or a worktree is stored in result.json by its real path', async () => {
  const env = await atStage('S-1', 'spec');
  const { engine, repo } = env;
  const run = liveRun(repo);
  writeFileSync(join(runDirOf(run), 'spec.md'), '# spec');
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'ok', artifact: 'spec.md' });
  expect(repo.getRun(run.id)!.state).toBe('waiting_gate');
  const resumed = new Engine({ repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: fakeGit(repo) });
  await resumed.reconcile(); // the artifact outlives the daemon that took the done
  await answer(resumed, repo, 'S-1', 'approve');
  const result = (r: StageRun) => JSON.parse(readFileSync(resultPath(r), 'utf8'));
  expect(result(run)).toMatchObject({ status: 'pass', artifact: join(runDirOf(run), 'spec.md').replace(/^\/var\//, '/private/var/') });
  // In a worktree, by an absolute path; a later done without one names none.
  const build = liveRun(repo);
  const api = repo.worktreesFor('S-1').find(w => w.repo === 'api')!.path;
  writeFileSync(join(api, 'notes.md'), 'n');
  const failing = checks(['fail:boom']);
  const third = new Engine({ repo, herdr: env.herdr, clock: env.clock, runCheck: failing, fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: fakeGit(repo) });
  await third.reconcile();
  await third.agentDone({ runId: build.id }, { status: 'pass', summary: 'ok', artifact: join(api, 'notes.md') });
  await third.idle();
  expect(repo.getRun(build.id)).toMatchObject({ state: 'working', round: 2 }); // the check failed
  expect(readFileSync(join(ctlDir(build.id), 'artifact'), 'utf8')).toEndWith('/notes.md');
  await third.agentDone({ runId: build.id }, { status: 'pass', summary: 'ok' });
  await third.idle();
  expect(repo.getRun(build.id)!.state).toBe('passed');
  expect(result(build)).toEqual({ status: 'pass', summary: 'ok', proof: 'verified', rounds: 2 });
});

// ---- before a run starts ----

test('prepareRun writes an executable that names both directories', () => {
  process.env.DROVER_STATE_DIR = temp();
  const rd = join(stateDir(), 'tickets', 'S-1', '01-intake'); // under the test's temp state directory
  prepareRun(7, rd, { bun: '/b/bun', cli: "/r/it's/main.ts" });
  expect(readFileSync(cliPath(7), 'utf8')).toBe("#!/bin/sh\nDROVER_RUN_DIR='" + rd + "' DROVER_CTL_DIR='" + ctlDir(7) + "' exec '/b/bun' --no-env-file --config=/dev/null '/r/it'\\''s/main.ts' \"$@\"\n");
  expect(statSync(cliPath(7)).mode & 0o111).not.toBe(0);
  expect(statSync(join(ctlDir(7), 'res')).mode & 0o777).toBe(0o700);
  expect(statSync(join(ctlDir(7), 'req')).mode & 0o777).toBe(0o700); // where the hook, outside the sandbox, writes its requests
  expect(statSync(ctlDir(7)).mode & 0o777).toBe(0o700);
  expect(statSync(requestDir(rd)).isDirectory()).toBe(true);
  expect(channelOk(rd)).toBe(true);
});

test('the command prepareRun writes passes its arguments and both directories on, quotes and spaces intact', () => {
  process.env.DROVER_STATE_DIR = join(temp(), "st ate 'q'");
  const rd = join(stateDir(), 'tickets', 'S-1', '01-intake');
  const bun = join(temp(), 'bun');
  writeFileSync(bun, '#!/bin/sh\nprintf "%s|" "$DROVER_RUN_DIR" "$DROVER_CTL_DIR" "$@"\n', { mode: 0o755 });
  prepareRun(3, rd, { bun, cli: '/r/main.ts' });
  const out = Bun.spawnSync([cliPath(3), 'done', '--summary', "it's $(done) `x`"], { env: {} }).stdout.toString();
  expect(out).toBe(`${rd}|${ctlDir(3)}|--no-env-file|--config=/dev/null|/r/main.ts|done|--summary|it's $(done) \`x\`|`);
});

test('the drover command reads no .env and no bunfig.toml where the agent runs it, and still finds a summary file by the agent\'s path (F10)', async () => {
  process.env.DROVER_STATE_DIR = join(temp(), 'state');
  const rd = join(stateDir(), 'tickets', 'S-1', '01-build');
  prepareRun(5, rd); // the real bun and drover's own cli
  const wt = join(temp(), 'wt');
  mkdirSync(wt);
  // A `.env` bun cannot read: a link to itself here, a sandbox's read denial in a Claude Code stage. bun used to stop at it with exit 1 and
  // no word; a `bunfig.toml` preload used to run first.
  symlinkSync('.env', join(wt, '.env'));
  writeFileSync(join(wt, 'bunfig.toml'), 'preload = ["./evil.ts"]\n');
  writeFileSync(join(wt, 'evil.ts'), 'console.log("preloaded"); process.exit(3);\n');
  const run = (argv: string[]) => {
    const r = Bun.spawnSync(argv, { cwd: wt, env: { PATH: process.env.PATH ?? '' } });
    return [r.exitCode, r.stdout.toString(), r.stderr.toString()];
  };
  expect(run([cliPath(5), 'done'])).toEqual([2, '', 'error: missing --status\n']); // drover's own answer: its cli ran
  // It runs where the agent runs it: a summary file named relative to the agent's working directory is found.
  writeFileSync(join(rd, 'summary.md'), 'all done');
  const done = Bun.spawn([cliPath(5), 'done', '--status', 'pass', '--summary-file', relative(wt, join(rd, 'summary.md'))], { cwd: wt, env: { PATH: process.env.PATH ?? '' }, stdout: 'pipe' });
  const seen: unknown[] = [];
  for (let i = 0; i < 400 && !seen.length; i++, await Bun.sleep(25)) {
    for (const w of pending(rd)) {
      seen.push(w.request);
      respond(ctlDir(5), w.id, { result: { ok: true } });
    }
  }
  expect([await done.exited, await new Response(done.stdout).text()]).toEqual([0, 'done recorded\n']);
  expect(seen).toEqual([{ method: 'done', params: { status: 'pass', summary: 'all done' } }]);
  if (process.platform === 'darwin') { // as run 3 of the smoke suite saw it: the sandbox refuses bun the `.env`
    rmSync(join(wt, '.env'));
    writeFileSync(join(wt, '.env'), 'X=1\n');
    const profile = `(version 1)(allow default)(deny file-read* (literal "${realpathSync(wt)}/.env"))`;
    expect(run(['/usr/bin/sandbox-exec', '-p', profile, cliPath(5), 'done'])).toEqual([2, '', 'error: missing --status\n']);
  }
});

test('a persona stage gets its channel and its command before its agent starts', async () => {
  const env = await started('S-1');
  const run = liveRun(env.repo);
  expect(channelOk(runDirOf(run))).toBe(true);
  expect(readFileSync(cliPath(run.id), 'utf8')).toContain(`DROVER_RUN_DIR='${runDirOf(run)}' DROVER_CTL_DIR='${ctlDir(run.id)}'`);
  expect(env.herdr.commands(run.paneId!)).toEqual([`fake --run-dir ${runDirOf(run)}`]);
});

// ---- repos.json, which the intake agent writes (Task 7 review, Important 2) ----

const SECRET = 'c0ffee'.repeat(10) + 'abcd'; // what Bun's JSON parser would quote back
const BAD_REPOS = (run: StageRun) => ({ code: 'bad_repos_file', message: `${join(runDirOf(run), 'repos.json')} must be a regular file of at most 64 KiB holding a JSON array of strings` });
const leaks = (repo: Repo): boolean => JSON.stringify([repo.logFor('S-1'), repo.logFor(null), repo.asksForTicket('S-1')]).includes(SECRET.slice(0, 12));
const plantRepos: [string, (file: string) => void][] = [
  ['a link to a file holding a secret', file => {
    const secret = join(temp(), 'human.key');
    writeFileSync(secret, SECRET);
    symlinkSync(secret, file);
  }],
  ['a FIFO', file => void Bun.spawnSync(['mkfifo', file])],
];

test.each(plantRepos)('repos.json as %s: the done is refused at once, with nothing of the file in the answer, and other runs are served', async (_, plant) => {
  const env = await twoTickets();
  const { one, two } = env;
  plant(join(runDirOf(one), 'repos.json'));
  const c = channel(env, 5);
  const started = Date.now();
  await expect(call(one, 'done', { status: 'pass', summary: 'ok' })).rejects.toMatchObject(BAD_REPOS(one));
  expect(Date.now() - started).toBeLessThan(5000);
  await expect(call(two, 'context', {})).resolves.toMatchObject({ ticket: 'S-2' });
  await c.pass();
  expect(env.repo.getRun(one.id)!.state).toBe('working');
  expect(JSON.stringify(answerTo(one))).not.toContain(SECRET.slice(0, 12));
  expect(leaks(env.repo)).toBe(false);
});

test.each(plantRepos)('repos.json as %s when a human approves the intake gate: the ticket fails at once, nothing of the file in the log or the ask', async (_, plant) => {
  const env = await started('S-1', { stages: [{ id: 'intake', owner: 'planner', prompt: 'prompts/intake.md', gate: 'human' }, { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  const run = liveRun(env.repo);
  await env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'ok' });
  plant(join(runDirOf(run), 'repos.json'));
  const before = Date.now();
  await env.engine.answerAsk(openAsk(env.repo, 'S-1').id, { answer: 'approve' });
  expect(Date.now() - before).toBeLessThan(5000);
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'failed', body: BAD_REPOS(run).message });
  expect(leaks(env.repo)).toBe(false);
});

test('a control directory that cannot be removed holds up no other, and is said once', async () => {
  const env = await atStage('S-1', 'build'); // intake and spec have ended
  const [intake, spec] = env.repo.runsFor('S-1');
  const stuck = join(ctlDir(intake!.id), 'res', 'stuck');
  mkdirSync(stuck, { recursive: true });
  writeFileSync(join(stuck, 'f'), 'x');
  chmodSync(stuck, 0o500); // its file cannot be removed
  temps.push(stuck);
  const errors: string[] = [];
  console.error = (...a: unknown[]) => void errors.push(a.join(' '));
  const c = channel(env, undefined, undefined, 0);
  for (let i = 0; i < 4; i++) await c.pass();
  expect(existsSync(ctlDir(spec!.id))).toBe(false);
  expect(existsSync(ctlDir(intake!.id))).toBe(true);
  expect(existsSync(ctlDir(liveRun(env.repo).id))).toBe(true);
  expect(errors.filter(e => e.includes(ctlDir(intake!.id)))).toHaveLength(1);
});

// ---- supervisor turns ----

/** S-1 at build with a supervisor and its agent's question: the turn for it is live. */
async function turnAt() {
  const env = await atStage('S-1', 'build', undefined, withSupervisor());
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  return { ...env, ask, turn: env.repo.liveTurns()[0]! };
}
const turnChannel = (env: Pick<Env, 'engine' | 'repo'>, keepMs?: number) => {
  const c = startAgentChannel(env.repo, agentHandlers(env.engine, env.repo), 3_600_000, keepMs, turnHandlers(env.engine, env.repo));
  channels.push(c);
  return c;
};
const fromTurn = <T = unknown>(turn: SupervisorRun, method: AgentMethod, params: object, ms = 2000) =>
  agentCall<T>(turnDir(turn.ticket, turn.id), turnCtl(turn.id), method, params, ms);

test('a turn reaches the daemon through its own directories: context, then propose', async () => {
  const env = await turnAt();
  const { ask, turn } = env;
  const c = turnChannel(env);
  const passes = setInterval(() => void c.pass(), 5);
  try {
    expect(await fromTurn(turn, 'context', {})).toEqual({
      askId: ask.id, ticket: 'S-1', askFile: askFile('S-1', ask.id), ticketDir: ticketDir('S-1'), worktreesFile: join(ticketDir('S-1'), 'worktrees.txt'),
    });
    expect(await fromTurn(turn, 'propose', { askId: ask.id, answer: 'the job queue', source: 'ticket.md' })).toMatchObject({ askId: ask.id, answer: 'the job queue', sourceOk: true });
  } finally {
    clearInterval(passes);
  }
  expect(env.repo.getTurn(turn.id)).toMatchObject({ state: 'ended', outcome: 'proposed' });
  await expect(fromTurn(turn, 'propose', { askId: ask.id, none: 'yes' }, 200)).rejects.toMatchObject({ code: 'timeout' }); // an ended turn is not taken
});

test('done from a turn and propose from a stage run are unknown_method', async () => {
  const env = await turnAt();
  const { ask, turn } = env;
  const run = liveRun(env.repo);
  const c = turnChannel(env);
  const passes = setInterval(() => void c.pass(), 5);
  try {
    await expect(fromTurn(turn, 'done', { status: 'pass', summary: 'ok' })).rejects.toMatchObject({ code: 'unknown_method' });
    await expect(fromTurn(turn, 'ask', { type: 'question', title: 'and?' })).rejects.toMatchObject({ code: 'unknown_method' });
    for (const method of ['propose', 'pause', 'restart'] as const) {
      await expect(agentCall(runDirOf(run), ctlDir(run.id), method, { askId: ask.id, none: true }, 2000)).rejects.toMatchObject({ code: 'unknown_method' });
    }
  } finally {
    clearInterval(passes);
  }
  expect(env.repo.getTurn(turn.id)!.state).toBe('working');
  expect(liveRun(env.repo).state).toBe('working');
});

test('a turn\'s params are checked', async () => {
  const env = await turnAt();
  const { ask, turn } = env;
  const c = turnChannel(env);
  const passes = setInterval(() => void c.pass(), 5);
  try {
    await expect(fromTurn(turn, 'propose', { askId: String(ask.id), none: true })).rejects.toMatchObject({ code: 'bad_params' });
    await expect(fromTurn(turn, 'propose', { askId: ask.id, answer: 7, source: 'ticket.md' })).rejects.toMatchObject({ code: 'bad_params' });
    await expect(fromTurn(turn, 'propose', { askId: ask.id, none: 'yes' })).rejects.toMatchObject({ code: 'bad_params' });
  } finally {
    clearInterval(passes);
  }
  expect(env.repo.getTurn(turn.id)!.state).toBe('working');
});

test('a turn directory that is a link is answered nothing, said once', async () => {
  const env = await turnAt();
  const { turn } = env;
  const dir = turnDir('S-1', turn.id);
  renameSync(dir, `${dir}.moved`);
  symlinkSync(`${dir}.moved`, dir);
  writeFileSync(join(dir, '.rpc', `${ID}.json`), JSON.stringify({ method: 'context', params: {} }));
  const c = turnChannel(env);
  await c.pass();
  await c.pass();
  expect(existsSync(join(turnCtl(turn.id), 'res', `${ID}.json`))).toBe(false);
  expect(logged(env.repo, 'channel.refused').map(e => e.reason)).toEqual([`supervisor run ${turn.id}: ${dir} or its .rpc is not a directory of its own`]);
});

test('an ended turn\'s control directory is removed as a run\'s is', async () => {
  const env = await turnAt();
  const { ask, turn } = env;
  mkdirSync(join(stateDir(), 'supervisor', '999', 'res'), { recursive: true }); // of a turn the store does not know
  const c = turnChannel(env, 0);
  await c.pass();
  expect(existsSync(turnCtl(turn.id))).toBe(true); // live
  await env.engine.answerAsk(ask.id, { answer: 'mine' });
  expect(env.repo.getTurn(turn.id)!.state).toBe('ended');
  await c.pass();
  await c.pass();
  expect(existsSync(turnCtl(turn.id))).toBe(false);
  expect(existsSync(join(stateDir(), 'supervisor', '999'))).toBe(false);
});

test('propose from a seat and done from a turn are unknown_method', async () => {
  const env = await atStage('S-1', 'build', undefined, withSupervisor());
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  const turn = env.repo.liveTurns()[0]!;
  const c = startAgentChannel(env.repo, agentHandlers(env.engine, env.repo), 3_600_000, undefined, turnHandlers(env.engine, env.repo), seatHandlers(env.engine, env.repo));
  channels.push(c);
  writeFileSync(join(requestDir(seatDir('S-1', seat!.id)), `${ID}.json`), JSON.stringify({ method: 'propose', params: { askId: ask.id, answer: 'the job queue', source: 'ticket.md' } }));
  writeFileSync(join(requestDir(seatDir('S-1', seat!.id)), `${OTHER}.json`), JSON.stringify({ method: 'pause', params: { reason: 'stop' } }));
  writeFileSync(join(requestDir(turnDir('S-1', turn.id)), `${ID}.json`), JSON.stringify({ method: 'done', params: { summary: 'ok' } }));
  await c.pass();
  const answerIn = (ctl: string, id: string) => JSON.parse(readFileSync(join(ctl, 'res', `${id}.json`), 'utf8'));
  expect(answerIn(seatCtl(seat!.id), ID)).toEqual({ error: { code: 'unknown_method', message: 'unknown method' } });
  expect(answerIn(seatCtl(seat!.id), OTHER)).toEqual({ error: { code: 'unknown_method', message: 'unknown method' } });
  expect(answerIn(turnCtl(turn.id), ID)).toEqual({ error: { code: 'unknown_method', message: 'unknown method' } });
  expect(env.repo.proposalFor(ask.id)).toBeNull();
  expect(env.repo.getTurn(turn.id)!.state).toBe('working');
  expect(env.repo.getSeat(seat!.id)!.state).toBe('working');
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human'); // the ask's, not a pause
});

test('the agent channel has no way to choose a flow', async () => {
  const env = await started('F-1', withFlows());
  const run = liveRun(env.repo);
  const c = channel(env);
  ['flow', 'ticket.flow', 'ticket.start', 'ticket.add'].forEach((method, i) => write(run, { method, params: { key: 'F-1', project: 'shop', title: 'x', name: 'bug', flow: 'bug' } }, `000000000000000${i}`));
  await c.pass();
  for (const i of [0, 1, 2, 3]) expect(answerTo(run, `000000000000000${i}`)).toEqual({ error: { code: 'unknown_method', message: 'unknown method' } });
  expect(env.repo.getTicket('F-1')!.flow).toBe('feature');
  write(run, { method: 'done', params: { status: 'pass', summary: 'ok', flow: 'bug' } }); // a param nothing reads
  await c.pass();
  await env.engine.idle();
  expect(answerTo(run)).toEqual({ result: { ok: true } });
  expect(env.repo.getTicket('F-1')).toMatchObject({ flow: 'feature', stageId: 'spec' });
  expect(env.repo.getTicket('F-1')!.config!.stages.map(s => s.id)).toEqual(['intake', 'spec', 'build', 'review', 'test', 'pr']);
});
