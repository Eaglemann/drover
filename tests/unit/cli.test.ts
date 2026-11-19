import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../../src/cli/main';
import { acquireLock } from '../../src/daemon/lock';
import { liveRun, openAsk, teardown } from './helpers';
import { serve, stopServers } from './helpers-server';

const savedPane = process.env.HERDR_PANE_ID;

beforeEach(() => { delete process.env.HERDR_PANE_ID; });
afterEach(async () => {
  await stopServers();
  teardown();
  if (savedPane === undefined) delete process.env.HERDR_PANE_ID;
  else process.env.HERDR_PANE_ID = savedPane;
});

async function run(...argv: string[]) {
  let out = '', err = '';
  const code = await main(argv, { out: s => (out += s), err: s => (err += s) });
  return { code, out, err };
}

/** An engine with SHOP-1 added and started, so run 1 of `intake` is live. */
async function withStartedTicket() {
  const env = await serve();
  expect((await run('ticket', 'add', 'SHOP-1', '--project', 'shop', '--title', 'Fix')).code).toBe(0);
  expect((await run('ticket', 'start', 'SHOP-1')).code).toBe(0);
  return env;
}

test('ticket add then list', async () => {
  await serve();
  const add = await run('ticket', 'add', 'SHOP-1', '--project', 'shop', '--title', 'Fix');
  expect(add).toEqual({ code: 0, out: 'SHOP-1 added\n', err: '' });
  expect((await run('ticket', 'list')).out).toBe('SHOP-1  new  -\n');
});

test('--json prints one document', async () => {
  await serve();
  await run('ticket', 'add', 'SHOP-1', '--project', 'shop', '--title', 'Fix');
  const { out } = await run('ticket', 'list', '--json');
  expect(out.trim().split('\n')).toHaveLength(1);
  expect(JSON.parse(out)).toMatchObject([{ key: 'SHOP-1', state: 'new' }]);
});

test('project add and list', async () => {
  const { projectRoot } = await serve();
  expect((await run('project', 'add', projectRoot)).out).toBe('project shop added\n');
  expect((await run('project', 'list')).out).toBe(`shop  ${projectRoot}\n`);
});

test('ticket add reads the body from a file', async () => {
  const { repo } = await serve();
  const dir = mkdtempSync('/tmp/drv-');
  writeFileSync(join(dir, 'body.md'), 'details here');
  try {
    expect((await run('ticket', 'add', 'SHOP-1', '--project', 'shop', '--title', 'T', '--body-file', join(dir, 'body.md'))).code).toBe(0);
    expect(repo.getTicket('SHOP-1')).not.toBeNull();
    expect((await run('ticket', 'add', 'SHOP-2', '--project', 'shop', '--title', 'T', '--body-file', join(dir, 'missing'))).code).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ticket start, show, pause, resume, move, cancel', async () => {
  const { repo } = await serve();
  await run('ticket', 'add', 'SHOP-1', '--project', 'shop', '--title', 'Fix');
  expect((await run('ticket', 'start', 'SHOP-1', '--dry')).out).toBe('SHOP-1 started\n');
  expect(repo.getTicket('SHOP-1')!.dry).toBe(true);
  const show = (await run('ticket', 'show', 'SHOP-1')).out.split('\n');
  expect(show[0]).toBe('SHOP-1  active  intake');
  expect(show[1]).toBe('runs:');
  expect(show[2]).toMatch(/^ {2}01 intake {2}\w+ {2}- {2}round 1$/);
  expect(show).toContain('worktrees:');
  expect((await run('ticket', 'pause', 'SHOP-1')).out).toBe('SHOP-1 paused\n');
  expect((await run('ticket', 'resume', 'SHOP-1')).out).toBe('SHOP-1 resumed\n');
  expect((await run('ticket', 'move', 'SHOP-1', 'spec')).out).toBe('SHOP-1 moved to spec\n');
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('spec');
  expect((await run('ticket', 'cancel', 'SHOP-1')).out).toBe('SHOP-1 cancelled\n');
  expect((await run('log', 'SHOP-1')).out).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z {2}human {2}ticket\.add {2}\n/);
});

test('done without a pane or --run is a usage error', async () => {
  await serve();
  const r = await run('done', '--status', 'pass', '--summary', 'x');
  expect(r).toMatchObject({ code: 2, err: 'error: run this inside a drover agent pane, or pass --run\n' });
});

test('done uses HERDR_PANE_ID', async () => {
  const { repo, engine } = await withStartedTicket();
  process.env.HERDR_PANE_ID = liveRun(repo).paneId!;
  expect((await run('done', '--status', 'pass', '--summary', 'ok')).code).toBe(0);
  await engine.idle();
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('spec');
});

test('done --run works without a pane', async () => {
  const { repo, engine } = await withStartedTicket();
  expect((await run('done', '--status', 'pass', '--summary', 'ok', '--run', String(liveRun(repo).id))).code).toBe(0);
  await engine.idle();
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('spec');
});

test('ask prints the wait instruction and shows in the inbox', async () => {
  const { repo } = await withStartedTicket();
  const r = await run('ask', '--type', 'choice', '--title', 'Which db?', '--option', 'pg', '--option', 'sqlite', '--run', String(liveRun(repo).id));
  const id = openAsk(repo, 'SHOP-1').id;
  expect(r).toEqual({ code: 0, out: `ask ${id} raised. Stop here and wait; the answer will arrive as a prompt.\n`, err: '' });
  expect(openAsk(repo, 'SHOP-1').options).toEqual(['pg', 'sqlite']);
  expect((await run('inbox')).out).toBe(`#${id}  SHOP-1  choice  Which db?\n`);
});

test('answer answers an ask', async () => {
  const { repo } = await withStartedTicket();
  await run('ask', '--type', 'question', '--title', 'Q?', '--run', String(liveRun(repo).id));
  const id = openAsk(repo, 'SHOP-1').id;
  expect((await run('answer', String(id), 'yes', '--note', 'because')).out).toBe(`ask ${id} answered\n`);
  expect(repo.getAsk(id)).toMatchObject({ state: 'answered', answer: 'yes', note: 'because' });
});

test('accept approves an approve ask', async () => {
  const { repo, engine } = await withStartedTicket();
  for (let i = 0; i < 2; i++) { // intake, then spec, which ends at a human gate
    await run('done', '--status', 'pass', '--summary', 'ok', '--run', String(liveRun(repo).id));
    await engine.idle();
  }
  const ask = openAsk(repo, 'SHOP-1');
  expect(ask.type).toBe('approve');
  expect((await run('accept', String(ask.id))).out).toBe(`ask ${ask.id} answered\n`);
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'approve' });
});

test('accept on a question ask exits 2', async () => {
  const { repo } = await withStartedTicket();
  await run('ask', '--type', 'question', '--title', 'Q?', '--run', String(liveRun(repo).id));
  const id = openAsk(repo, 'SHOP-1').id;
  expect(await run('accept', String(id))).toMatchObject({ code: 2, err: 'error: accept only applies to approve and task asks\n' });
  expect(repo.getAsk(id)!.state).toBe('open');
});

test('daemon error is one line and exit 1', async () => {
  await serve();
  const r = await run('ticket', 'start', 'NOPE');
  expect(r.code).toBe(1);
  expect(r.err).toBe('error: unknown ticket: NOPE\n');
  expect(r.err).not.toMatch(/\bat /);
});

test('missing required flag exits 2 and names the flag', async () => {
  await serve();
  const r = await run('ticket', 'add', 'SHOP-1', '--title', 'x');
  expect(r.code).toBe(2);
  expect(r.err).toContain('--project');
});

test('usage errors: unknown command, wrong argument count, unknown flag, bad status', async () => {
  await serve();
  expect((await run('frobnicate')).code).toBe(2);
  expect((await run()).code).toBe(2);
  expect((await run('ticket', 'show')).code).toBe(2);
  expect((await run('ticket', 'list', '--bogus')).code).toBe(2);
  expect((await run('done', '--status', 'maybe', '--summary', 'x', '--run', '1')).code).toBe(2);
});

test('daemon status and stop', async () => {
  const stops: number[] = [];
  const { server, dir } = await serve({}, () => stops.push(1));
  const lock = acquireLock(dir); // what the daemon process would hold
  expect(await run('daemon', 'status')).toEqual({ code: 0, out: `running (pid ${process.pid})\n`, err: '' });
  lock.release();
  expect(await run('daemon', 'stop')).toEqual({ code: 0, out: 'stopped\n', err: '' });
  expect(stops).toEqual([1]);
  await server.close();
  expect(await run('daemon', 'status')).toEqual({ code: 1, out: 'not running\n', err: '' });
  expect(await run('daemon', 'stop')).toEqual({ code: 0, out: 'not running\n', err: '' });
});

test('queued ticket with runs shows (slot)', async () => {
  const { repo } = await serve();
  repo.insertTicket({ key: 'Q-1', project: 'shop', title: 't', state: 'queued', stageId: 'build', dry: false, config: null });
  repo.insertRun({ ticket: 'Q-1', stageId: 'intake', n: 1, round: 1, persona: null, paneId: null, state: 'passed', proof: 'reported', summary: null, lastOutput: null, startedAt: 0, endedAt: 1 });
  expect((await run('ticket', 'list')).out).toBe('Q-1  queued (slot)  build\n');
});
