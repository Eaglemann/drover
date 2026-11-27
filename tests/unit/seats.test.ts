import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { agentCall, seatCli } from '../../src/agents/channel';
import { prepareHomes, trustTurnDir } from '../../src/agents/launch';
import { agentHandlers, startAgentChannel } from '../../src/daemon/agents';
import { seatHandlers } from '../../src/daemon/seats';
import { takeOver } from '../../src/engine/control';
import type { Core } from '../../src/engine/core';
import { Engine } from '../../src/engine/engine';
import { EngineError } from '../../src/engine/errors';
import { reconcile } from '../../src/engine/recovery';
import * as roles from '../../src/engine/seat-roles';
import { agentsLive, current, JUDGE_TIMEOUT_MS, keptOf, MAX_TRIES, seatDone, settlers, vetters } from '../../src/engine/seats';
import { runTo } from '../../src/engine/transitions';
import { seatCtl, seatDir, seatIdOf, stateDir, ticketDir } from '../../src/paths';
import { evaluate } from '../../src/policy/evaluate';
import { policyFor } from '../../src/policy/run-policy';
import { FakePr } from '../../src/pr/fake';
import type { Seat, StageRun } from '../../src/types';
import { answer, asPanel, checks, crashable, crashAt, fakeGit, liveRun, ownHome, seated, setup, started, teardown, withSettler, withVetter } from './helpers';

const channels: { stop(): unknown }[] = [];

// Every role has a vetter and a settler, as it will once panels and judges exist: a test puts its own in over these.
beforeEach(() => {
  for (const role of ['reviewer', 'judge'] as const) {
    withVetter(role, () => 'kept');
    withSettler(role, async () => {});
  }
});

afterEach(() => {
  for (const c of channels.splice(0)) c.stop();
  teardown();
});

type Env = Awaited<ReturnType<typeof started>>;

const HOUR = 60 * 60_000; // the fixture's stages have the default timeout
const paneIds = async (env: Env): Promise<string[]> => (await env.herdr.snapshot()).map(p => p.paneId);
const done = (env: Env, id: number, summary = 'ok') => env.engine.op(core => seatDone(core, id, summary));
const states = (env: Env): string[] => env.repo.liveSeats().map(s => s.state);
const logged = (env: Env, action: string, key = 'S-1') => env.repo.logFor(key).filter(e => e.action === action);
/** Sets `max_agents` on the config the ticket started with. */
function maxAgents(env: Env, key: string, n: number): void {
  const config = env.repo.getTicket(key)!.config!;
  env.repo.updateTicket(key, { config: { ...config, limits: { ...config.limits, maxAgents: n } } });
}
/** Adds and starts another ticket on the same engine. */
async function another(env: Env, key: string): Promise<StageRun> {
  await env.engine.addTicket({ project: 'shop', key, title: `Ticket ${key}`, body: 'Body' });
  await env.engine.startTicket(key);
  return env.repo.liveRuns().find(r => r.ticket === key)!;
}

test('seats start in their own panes, each in its own directory', async () => {
  const env = await started('S-1');
  const { repo, herdr } = env;
  const run = liveRun(repo);
  const seats = await seated(env, 'S-1', 'reviewer', ['skeptic', 'planner']);
  expect(states(env)).toEqual(['working', 'working']);
  expect(repo.liveSeats()).toMatchObject([
    { ticket: 'S-1', runId: run.id, role: 'reviewer', persona: 'skeptic', try: 1, round: run.round, outcome: null, startedAt: env.clock.t },
    { ticket: 'S-1', runId: run.id, role: 'reviewer', persona: 'planner', try: 1, round: run.round, outcome: null },
  ]);
  expect(new Set(repo.liveSeats().map(s => s.paneId)).size).toBe(2);
  expect(existsSync(seatDir('S-1', seats[0]!.id))).toBe(true);
  expect(seatDir('S-1', seats[0]!.id)).not.toBe(seatDir('S-1', seats[1]!.id));
  for (const seat of repo.liveSeats()) {
    expect(herdr.commands(seat.paneId!)).toEqual([`fake --run-dir ${seatDir('S-1', seat.id)}`]);
    expect(seat.terminalId).toBe((await herdr.snapshot()).find(p => p.paneId === seat.paneId)!.terminalId!);
    expect(seat.paneId).not.toBe(run.paneId);
    expect(existsSync(seatCli(seat.id))).toBe(true);
  }
  expect(herdr.calls.filter(c => c.method === 'splitPane').slice(-2).map(c => c.args[0])).toEqual(Array(2).fill(repo.worktreesFor('S-1')[0]!.rootPaneId));
  expect(logged(env, 'seat.start').map(e => [e.actor, e.reason])).toEqual([['daemon', 'reviewer skeptic try 1'], ['daemon', 'reviewer planner try 1']]);
});

// Review Focus 4
test('a panel larger than max_agents queues the rest and starts them as seats end', async () => {
  const env = await started('S-1', { limits: { max_agents: 2 } });
  const { repo } = env;
  asPanel(env, 'S-1');
  const seats = await seated(env, 'S-1', 'reviewer', ['skeptic', 'planner', 'minimalist', 'dispatcher']);
  expect(seats.map(s => s.state)).toEqual(['working', 'working', 'queued', 'queued']);
  expect(agentsLive(repo, 'shop')).toBe(2);
  await env.engine.tick();
  expect(states(env)).toEqual(['working', 'working', 'queued', 'queued']); // a pass with no room starts none
  await done(env, seats[0]!.id);
  expect(repo.seatsForRun(seats[0]!.runId).map(s => s.state)).toEqual(['ended', 'working', 'working', 'queued']); // lowest id first
  expect(agentsLive(repo, 'shop')).toBe(2);
  await done(env, seats[1]!.id);
  expect(repo.seatsForRun(seats[0]!.runId).map(s => s.state)).toEqual(['ended', 'ended', 'working', 'working']);
  await done(env, seats[2]!.id);
  await done(env, seats[3]!.id);
  expect(repo.seatsForRun(seats[0]!.runId).map(s => s.outcome)).toEqual(['done', 'done', 'done', 'done']);
  expect(repo.liveSeats()).toEqual([]);
  // No pane of a seat is left: the worktrees' root panes only.
  expect((await paneIds(env)).sort()).toEqual(repo.worktreesFor('S-1').map(w => w.rootPaneId).sort());
});

test('a seat that never reports ends at its timeout, its pane is closed, and it is retried once', async () => {
  const env = await started('S-1');
  const { repo, clock } = env;
  writeFileSync(join(ticketDir('S-1'), 'fake.json'), JSON.stringify({ '@seat': { skeptic: ['hang'] } }));
  const run = asPanel(env, 'S-1');
  const calls: number[] = []; // the seats not ended at each call of the settler
  withSettler('reviewer', async () => void calls.push(repo.liveSeats().length));
  const [first] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  clock.t += HOUR - 1;
  await env.engine.tick();
  expect(repo.getSeat(first!.id)!.state).toBe('working');
  clock.t += 1;
  await env.engine.tick();
  expect(repo.getSeat(first!.id)).toMatchObject({ state: 'ended', outcome: 'timed_out', endedAt: clock.t, paneId: null });
  expect(await paneIds(env)).not.toContain(first!.paneId!);
  const second = repo.seatsForRun(run.id)[1]!;
  expect(second).toMatchObject({ persona: 'skeptic', role: 'reviewer', try: 2, round: run.round, state: 'working', startedAt: clock.t });
  expect(logged(env, 'seat.end').map(e => e.reason)).toEqual(['reviewer skeptic: timed_out: no done after 60 minutes']);
  expect(calls).toEqual([]);
  clock.t += HOUR;
  await env.engine.tick();
  expect(repo.getSeat(second.id)).toMatchObject({ state: 'ended', outcome: 'timed_out', paneId: null });
  expect(await paneIds(env)).not.toContain(second.paneId!);
  expect(repo.seatsForRun(run.id)).toHaveLength(MAX_TRIES); // no third seat
  expect(logged(env, 'seat.retry')).toHaveLength(1);
  expect(calls).toEqual([0]); // the settler, once, with nothing live
});

test('a seat whose pane disappears ends interrupted and is retried', async () => {
  const env = await started('S-1');
  const { repo, herdr } = env;
  const run = liveRun(repo);
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  herdr.killPane(seat!.paneId!);
  await env.engine.tick();
  expect(repo.getSeat(seat!.id)).toMatchObject({ state: 'ended', outcome: 'interrupted' });
  expect(repo.seatsForRun(run.id).at(-1)).toMatchObject({ persona: 'skeptic', try: 2 });
  expect(repo.logFor('S-1').filter(e => e.action === 'seat.retry')).toHaveLength(1);
  expect(logged(env, 'seat.end')[0]!.reason).toBe('reviewer skeptic: interrupted: its pane is gone');
  expect(repo.seatsForRun(run.id).at(-1)!.state).toBe('working'); // started on the same pass
});

test('a daemon that dies right after it split a seat\'s pane: the seat is tried again once, and the pane it cannot prove it made is left open and named', async () => {
  crashable();
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'Ticket S-1', body: 'Body' });
  await env.engine.startTicket('S-1');
  const run = liveRun(env.repo);
  const panes = await paneIds(env);
  await crashAt('pane.split', env, () => seated(env, 'S-1', 'reviewer', ['skeptic']));
  const [first, second, ...more] = env.repo.seatsForRun(run.id);
  expect(more).toEqual([]);
  expect(first).toMatchObject({ state: 'ended', paneId: null, try: 1 });
  expect(second).toMatchObject({ state: 'working', try: 2 });
  const split = (await paneIds(env)).filter(p => !panes.includes(p) && p !== second!.paneId);
  expect(split).toHaveLength(1);
  expect(env.herdr.calls.some(c => c.method === 'closePane' && c.args[0] === split[0])).toBe(false);
  expect(logged(env, 'pane.orphan').filter(e => e.reason!.includes(split[0]!))).toHaveLength(1);
});

test('a seat whose pane came back on another terminal ends interrupted, and that pane is not closed', async () => {
  const env = await started('S-1');
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  env.herdr.restart(); // every pane back under its id, on a new terminal, with nothing running in it
  await env.engine.op(() => {});
  expect(env.repo.getSeat(seat!.id)).toMatchObject({ state: 'ended', outcome: 'interrupted', paneId: null });
  expect(await paneIds(env)).toContain(seat!.paneId!);
  expect(logged(env, 'seat.pane')).toHaveLength(1);
});

test('a real seat whose agent exited ends interrupted; while something runs in its pane it stays', async () => {
  const env = await started('S-1');
  const { repo, herdr } = env;
  const config = repo.getTicket('S-1')!.config!;
  repo.updateTicket('S-1', { config: { ...config, personas: { ...config.personas, skeptic: { ...config.personas.skeptic!, agent: 'claude' } } } });
  const run = liveRun(repo);
  // As a real seat at work will be recorded (Task 9): its pane shows no agent.
  const paneId = await herdr.splitPane(repo.worktreesFor('S-1')[0]!.rootPaneId);
  const seat = repo.insertSeat({
    ticket: 'S-1', runId: run.id, role: 'reviewer', persona: 'skeptic', try: MAX_TRIES, round: run.round, paneId, terminalId: null, state: 'working', outcome: null,
    transcript: null, tokens: null, cacheTokens: null, startedAt: env.clock.t, endedAt: null,
  });
  herdr.setBusy(paneId);
  await env.engine.tick();
  expect(repo.getSeat(seat.id)!.state).toBe('working');
  herdr.setBusy(paneId, false);
  await env.engine.tick();
  expect(repo.getSeat(seat.id)).toMatchObject({ state: 'ended', outcome: 'interrupted', paneId: null });
  expect(logged(env, 'seat.end')[0]!.reason).toBe('reviewer skeptic: interrupted: its agent exited');
  expect(await paneIds(env)).not.toContain(paneId);
  expect(repo.seatsForRun(run.id)).toHaveLength(1); // it was the last try
});

test('a seat of a real agent kind is started as that agent, and is at work once its input box shows', async () => {
  ownHome();
  const env = await started('S-1');
  const { repo } = env;
  const config = repo.getTicket('S-1')!.config!;
  repo.updateTicket('S-1', { config: { ...config, personas: { ...config.personas, skeptic: { ...config.personas.skeptic!, agent: 'codex' } } } });
  const [first] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  // Its agent is up, its input box not yet seen: `starting`, so no pass takes a pane whose agent is still coming up for one whose agent left.
  expect(first).toMatchObject({ state: 'starting', outcome: null });
  expect(env.herdr.calls.filter(c => c.method === 'startAgent').map(c => c.args.slice(0, 2))).toEqual([[first!.paneId, 'codex']]);
  await env.engine.idle();
  expect(repo.getSeat(first!.id)).toMatchObject({ state: 'working', outcome: null });
  await env.engine.tick();
  await env.engine.tick();
  expect(repo.seatsForRun(liveRun(repo).id).map(s => [s.try, s.state])).toEqual([[1, 'working']]); // and it stays so: no try is spent
});

test('a seat that cannot start ends failed and its pane is closed', async () => {
  const env = await started('S-1');
  const { repo, herdr } = env;
  herdr.failNext('runInPane');
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  expect(seat).toMatchObject({ state: 'ended', outcome: 'failed', paneId: null });
  expect(logged(env, 'seat.end')[0]!.reason).toBe('reviewer skeptic: failed: runInPane failed (injected)');
  expect(await paneIds(env)).toHaveLength(repo.worktreesFor('S-1').length + 1); // the root panes and the intake agent's
  expect(repo.seatsForRun(seat!.runId).map(s => [s.try, s.state])).toEqual([[1, 'ended'], [2, 'queued']]); // its retry starts on the next pass
});

test('a pane whose close herdr refused is closed on a later pass', async () => {
  const env = await started('S-1');
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  env.herdr.failNext('closePane');
  await done(env, seat!.id);
  expect(env.repo.getSeat(seat!.id)).toMatchObject({ state: 'ended', outcome: 'done' });
  expect(await paneIds(env)).not.toContain(seat!.paneId!); // closed by the pass that followed the done
  expect(env.repo.getSeat(seat!.id)!.paneId).toBeNull();
  expect(env.herdr.calls.filter(c => c.method === 'closePane' && c.args[0] === seat!.paneId)).toHaveLength(2);
});

test('done ends the seat, closes its pane and is logged', async () => {
  const env = await started('S-1');
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  env.clock.t += 5000;
  await done(env, seat!.id, 'two findings');
  expect(env.repo.getSeat(seat!.id)).toMatchObject({ state: 'ended', outcome: 'done', endedAt: env.clock.t, paneId: null });
  expect(await paneIds(env)).not.toContain(seat!.paneId!);
  expect(logged(env, 'seat.done').map(e => e.reason)).toEqual(['reviewer skeptic: two findings']);
  expect(logged(env, 'seat.retry')).toEqual([]);
  expect(keptOf(env.repo.getSeat(seat!.id)!)).toBe('kept'); // what its role's vetter returned
});

test('a second done from the same seat is refused and changes nothing', async () => {
  const env = await started('S-1');
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  const id = seat!.id;
  await done(env, id);
  const after = env.repo.getSeat(id);
  const log = env.repo.logFor('S-1').length;
  await expect(env.engine.op(c => seatDone(c, id, 'x'))).rejects.toMatchObject({ code: 'no_active_seat' });
  expect(env.repo.getSeat(id)).toEqual(after);
  expect(env.repo.logFor('S-1')).toHaveLength(log);
  await expect(env.engine.op(c => seatDone(c, 999, 'x'))).rejects.toMatchObject({ code: 'no_active_seat' }); // and one that never was
});

test('a done from a queued seat is refused', async () => {
  const env = await started('S-1', { limits: { max_agents: 1 } }); // the intake agent has the one slot
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  expect(seat!.state).toBe('queued');
  await expect(done(env, seat!.id)).rejects.toMatchObject({ code: 'no_active_seat' });
  expect(env.repo.getSeat(seat!.id)!.state).toBe('queued');
});

test('a vetter that throws refuses the done and the seat stays working', async () => {
  const env = await started('S-1');
  const { repo, herdr } = env;
  withVetter('reviewer', () => { throw new EngineError('bad_findings', 'no'); });
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  const id = seat!.id;
  await expect(env.engine.op(c => seatDone(c, id, 'x'))).rejects.toMatchObject({ code: 'bad_findings' });
  expect(repo.getSeat(id)).toMatchObject({ state: 'working', outcome: null });
  expect((await herdr.snapshot()).some(p => p.paneId === repo.getSeat(id)!.paneId!)).toBe(true);
  expect(keptOf(repo.getSeat(id)!)).toBeUndefined();
  expect(logged(env, 'seat.done')).toEqual([]);
});

// C11
test.each(['overwritten', 'removed'] as const)('what the vetter read is kept, and a file %s after done does not change it', async how => {
  const env = await started('S-1');
  const { repo } = env;
  const seen: [string, string][] = [];
  withVetter('reviewer', (_c, ticket, seat) => {
    seen.push([ticket.key, seat.persona]);
    return readFileSync(join(seatDir('S-1', seat.id), 'findings.skeptic.json'), 'utf8');
  });
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  const id = seat!.id;
  const file = join(seatDir('S-1', id), 'findings.skeptic.json');
  writeFileSync(file, '[]');
  await done(env, id);
  expect(seen).toEqual([['S-1', 'skeptic']]);
  if (how === 'overwritten') writeFileSync(file, 'CHANGED');
  else rmSync(file);
  expect(keptOf(repo.getSeat(id)!)).toBe('[]');
  const keptFile = join(seatCtl(id), 'kept.json');
  expect(readFileSync(keptFile, 'utf8')).toBe('[]');
  expect(keptFile.startsWith(seatCtl(id))).toBe(true); // daemon-only
  expect(existsSync(join(seatDir('S-1', id), 'kept.json'))).toBe(false);
});

// m11
test('a settler is called for an active ticket\'s run without proof, once per pass, and not otherwise', async () => {
  const env = await started('S-1');
  const { repo, engine } = env;
  const run = liveRun(repo);
  const calls: number[] = [];
  withSettler('reviewer', async (_core, r) => void calls.push(r.id));
  const seats = await seated(env, 'S-1', 'reviewer', ['skeptic', 'minimalist']);
  await done(env, seats[0]!.id);
  expect(calls).toEqual([]); // one seat is still at work
  await done(env, seats[1]!.id);
  const before = calls.length;
  for (let i = 0; i < 3; i++) await engine.tick();
  expect(calls.slice(before)).toEqual([run.id, run.id, run.id]);
  await engine.pauseTicket('S-1');
  const paused = calls.length;
  for (let i = 0; i < 3; i++) await engine.tick();
  expect(calls).toHaveLength(paused);
  repo.updateRun(run.id, { proof: 'judged' });
  await engine.resumeTicket('S-1');
  expect(repo.getTicket('S-1')!.state).toBe('active');
  for (let i = 0; i < 3; i++) await engine.tick();
  expect(calls).toHaveLength(paused);
});

test('a settler is called only for the role whose seats ended', async () => {
  const env = await started('S-1');
  let called = 0;
  withSettler('reviewer', async () => void called++);
  const seats = await seated(env, 'S-1', 'judge', ['skeptic', 'minimalist']);
  await done(env, seats[0]!.id);
  await done(env, seats[1]!.id);
  await env.engine.tick();
  expect(called).toBe(0); // judges, and the settler is the reviewers'
});

test('a settler that throws fails its run and ticket, once', async () => {
  const env = await started('S-1');
  withSettler('reviewer', async () => { throw new Error('cannot settle'); });
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  await done(env, seat!.id);
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(env.repo.getRun(seat!.runId)!.state).toBe('failed');
  expect(logged(env, 'stage.fail').map(e => e.reason)).toEqual(['cannot settle']);
});

test('a daemon restart ends live seats interrupted, closes their panes and queues the retry', async () => {
  const env = await started('S-1');
  const { repo, herdr, clock } = env;
  const run = liveRun(repo);
  const seats = await seated(env, 'S-1', 'reviewer', ['skeptic', 'minimalist']);
  const oldPanes = seats.map(s => s.paneId!);
  const again = new Engine({ repo, herdr, clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, git: fakeGit(repo), pr: new FakePr() });
  let core!: Core;
  await again.op(c => void (core = c));
  await reconcile(core, 'start'); // as the daemon's first operation does, without the pass that follows it
  expect(repo.seatsForRun(run.id).filter(s => s.outcome === 'interrupted')).toHaveLength(2);
  expect(repo.liveSeats().map(s => [s.try, s.state])).toEqual([[2, 'queued'], [2, 'queued']]); // started on the next pass
  expect((await herdr.snapshot()).filter(p => oldPanes.includes(p.paneId))).toEqual([]);
  expect(logged(env, 'seat.end').map(e => e.reason)).toEqual(['reviewer skeptic: interrupted: the daemon restarted', 'reviewer minimalist: interrupted: the daemon restarted']);
  await again.tick();
  expect(repo.liveSeats().map(s => [s.persona, s.try, s.state])).toEqual([['skeptic', 2, 'working'], ['minimalist', 2, 'working']]);
});

test('a daemon restart leaves a queued seat queued', async () => {
  const env = await started('S-1', { limits: { max_agents: 1 } });
  const { repo, herdr, clock } = env;
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  const again = new Engine({ repo, herdr, clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, git: fakeGit(repo), pr: new FakePr() });
  await again.reconcile();
  expect(repo.liveSeats()).toEqual([{ ...seat!, state: 'queued' }]);
  expect(logged(env, 'seat.end')).toEqual([]);
});

test('cancel ends every seat and leaves no pane; pause ends them and resume seats the unfinished personas again', async () => {
  const env = await started('S-1');
  const { repo, engine } = env;
  const one = await seated(env, 'S-1', 'reviewer', ['skeptic', 'minimalist']);
  const two = await another(env, 'S-2');
  await engine.cancelTicket('S-1');
  expect(repo.seatsForRun(one[0]!.runId).map(s => [s.state, s.outcome, s.paneId])).toEqual([['ended', 'cancelled', null], ['ended', 'cancelled', null]]); // no successor
  for (const s of one) expect(await paneIds(env)).not.toContain(s.paneId!);
  expect(logged(env, 'seat.retry')).toEqual([]);

  const [skeptic, minimalist] = await seated(env, 'S-2', 'reviewer', ['skeptic', 'minimalist']);
  await done(env, skeptic!.id);
  await engine.pauseTicket('S-2');
  expect(repo.getSeat(minimalist!.id)).toMatchObject({ state: 'ended', outcome: 'cancelled', paneId: null });
  expect(await paneIds(env)).not.toContain(minimalist!.paneId!);
  expect(repo.seatsForRun(two.id)).toHaveLength(2);
  expect(logged(env, 'seat.end', 'S-2').map(e => e.reason)).toEqual(['reviewer minimalist: cancelled: ticket S-2 paused']);
  await engine.resumeTicket('S-2');
  expect(repo.seatsForRun(two.id).slice(2)).toMatchObject([{ persona: 'minimalist', role: 'reviewer', try: 1, state: 'working' }]); // none for skeptic
  expect(current(repo, repo.getRun(two.id)!, 'reviewer').map(s => [s.persona, s.outcome])).toEqual([['skeptic', 'done'], ['minimalist', null]]);
});

test('a queued seat of a ticket that ended is ended cancelled, not left waiting', async () => {
  const env = await started('S-1', { limits: { max_agents: 1 } });
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  expect(seat!.state).toBe('queued');
  await env.engine.cancelTicket('S-1');
  expect(env.repo.getSeat(seat!.id)).toMatchObject({ state: 'ended', outcome: 'cancelled' });
});

test('a seat whose run is no longer open is ended cancelled', async () => {
  const env = await started('S-1');
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  await env.engine.moveTicket('S-1', 'intake'); // the run ends, a new one starts in its place
  expect(env.repo.getSeat(seat!.id)).toMatchObject({ state: 'ended', outcome: 'cancelled', paneId: null });
  expect(logged(env, 'seat.end')[0]!.reason).toBe(`reviewer skeptic: cancelled: run ${seat!.runId} is no longer open`);
  expect(await paneIds(env)).not.toContain(seat!.paneId!);
  expect(env.repo.liveSeats()).toEqual([]);
});

test('a resume that starts the run\'s rounds again seats the unfinished persona in the new round', async () => {
  const env = await started('S-1');
  const { repo, engine } = env;
  const run = liveRun(repo);
  repo.updateRun(run.id, { round: 3 });
  const [seat] = await seated(env, 'S-1', 'judge', ['skeptic']);
  expect(seat!.round).toBe(3);
  await engine.pauseTicket('S-1');
  await engine.resumeTicket('S-1');
  const now = repo.getRun(run.id)!;
  expect(now.round).toBe(1);
  expect(current(repo, now, 'judge')).toMatchObject([{ persona: 'skeptic', try: 1, round: 1, state: 'working' }]);
  expect(current(repo, now, 'judge', 'planner')).toEqual([]);
});

// m22
test('take over ends the ticket\'s live seats', async () => {
  const env = await started('S-1');
  const { repo } = env;
  const run = liveRun(repo);
  runTo(repo, run.id, 'checking'); // its builder reported; its judge is at work
  const [seat] = await seated(env, 'S-1', 'judge', ['skeptic']);
  expect(seat!.state).toBe('working');
  await env.engine.op(core => takeOver(core, core.ticket('S-1')));
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'paused', takenOver: true });
  expect(repo.liveSeats()).toEqual([]);
  expect(repo.seatsForRun(run.id)[0]!.outcome).toBe('cancelled');
  expect(await paneIds(env)).not.toContain(seat!.paneId!);
  expect(await paneIds(env)).toContain(run.paneId!); // the pane the human took over stays
});

test('take over of a run whose agents are seats is refused: it has no agent pane', async () => {
  const env = await started('S-1');
  asPanel(env, 'S-1');
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  await expect(env.engine.op(core => takeOver(core, core.ticket('S-1')))).rejects.toMatchObject({ code: 'bad_state', message: 'ticket S-1 has no agent pane to take over' });
  expect(env.repo.getSeat(seat!.id)!.state).toBe('working');
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', takenOver: false });
});

test('a judge seat has 10 minutes whatever the stage timeout', async () => {
  const env = await started('S-1');
  const { repo, clock, engine } = env;
  expect(repo.getTicket('S-1')!.config!.stages[0]!.timeoutMin).toBe(60);
  writeFileSync(join(ticketDir('S-1'), 'fake.json'), JSON.stringify({ '@seat': { skeptic: ['hang'] } }));
  const t0 = clock.t;
  const [seat] = await seated(env, 'S-1', 'judge', ['skeptic']);
  const id = seat!.id;
  clock.t = t0 + 9 * 60_000;
  await engine.tick();
  expect(repo.getSeat(id)!.state).toBe('working');
  clock.t = t0 + JUDGE_TIMEOUT_MS + 1;
  await engine.tick();
  expect(repo.getSeat(id)).toMatchObject({ state: 'ended', outcome: 'timed_out' });
  expect(logged(env, 'seat.end')[0]!.reason).toBe('judge skeptic: timed_out: no done after 10 minutes');
});

// C7a
test('a judge seat starts with max_agents 1 while its builder\'s run is checking', async () => {
  const env = await started('S-1');
  const { repo } = env;
  const builder = liveRun(repo);
  await another(env, 'S-2');
  const panel = asPanel(env, 'S-2');
  for (const key of ['S-1', 'S-2']) maxAgents(env, key, 1);
  runTo(repo, builder.id, 'checking'); // still live: its agent holds the project's one slot
  expect(agentsLive(repo, 'shop')).toBe(1);
  expect(agentsLive(repo, 'shop', builder.id)).toBe(0);
  const [reviewer] = await seated(env, 'S-2', 'reviewer', ['skeptic']);
  const [judge] = await seated(env, 'S-1', 'judge', ['skeptic']);
  await env.engine.op(() => {});
  expect(repo.liveSeats().find(s => s.id === judge!.id)).toMatchObject({ role: 'judge', state: 'working' });
  // The slot rule is the judge's alone: a reviewer of another ticket's panel waits for a slot.
  expect(repo.getSeat(reviewer!.id)).toMatchObject({ runId: panel.id, state: 'queued' });
  expect(agentsLive(repo, 'shop')).toBe(2);
});

// C7b
test('a ticket over its budget starts no seat and raises one budget ask', async () => {
  const env = await started('S-1', { limits: { tokens_per_ticket: 1000 } });
  const { repo, engine } = env;
  const run = asPanel(env, 'S-1'); // working, with no pane
  repo.updateRun(run.id, { tokens: 1500 });
  await seated(env, 'S-1', 'reviewer', ['skeptic', 'planner']);
  for (let i = 0; i < 3; i++) await engine.tick();
  expect(repo.liveSeats().map(s => s.state)).toEqual(['queued', 'queued']);
  expect(repo.openAsks().filter(a => a.kind === 'budget')).toHaveLength(1);
  expect(repo.openAsks()).toHaveLength(1);
  expect(repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(repo.getRun(run.id)!.state).toBe('working'); // nothing of the run is stopped
  await answer(engine, repo, 'S-1', 'approve');
  await engine.tick();
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'active', budgetGrants: 1 });
  expect(repo.liveSeats().map(s => s.state)).toEqual(['working', 'working']);
  expect(repo.getRun(run.id)!.state).toBe('working'); // the same run: nothing was started again
  expect(repo.openAsks()).toEqual([]);
});

// C7b
test('an over-budget judged stage raises the budget ask though its run is checking', async () => {
  const env = await started('S-1', { limits: { tokens_per_ticket: 1000 } });
  const { repo, engine } = env;
  const run = liveRun(repo);
  runTo(repo, run.id, 'checking');
  repo.updateRun(run.id, { tokens: 1500 });
  await seated(env, 'S-1', 'judge', ['skeptic']);
  await engine.tick();
  expect(repo.openAsks().map(a => a.kind)).toEqual(['budget']);
  expect(repo.liveSeats()[0]!.state).toBe('queued');
  expect(repo.getRun(run.id)!.state).toBe('checking'); // it reported done: it is left as it is
  expect(env.herdr.calls.filter(c => c.method === 'sendKeys')).toEqual([]);
  await answer(engine, repo, 'S-1', 'reject'); // a reject pauses the ticket, and its held seat ends
  expect(repo.getTicket('S-1')!.state).toBe('paused');
  expect(repo.seatsForRun(run.id).map(s => s.outcome)).toEqual(['cancelled']);
});

test('a held seat of a ticket that is not active raises no budget ask', async () => {
  const env = await started('S-1', { limits: { tokens_per_ticket: 1000 } });
  const { repo, engine } = env;
  const run = liveRun(repo);
  await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  repo.updateRun(run.id, { tokens: 1500 });
  await seated(env, 'S-1', 'reviewer', ['skeptic']);
  await engine.tick();
  expect(repo.openAsks().map(a => a.kind)).toEqual(['agent']); // the ticket is not active: its seat waits, and nothing more is asked
  expect(states(env)).toEqual(['queued']);
});

// ---- the seat's channel ----

const ID = '0123456789abcdef';
function channel(env: Env) {
  const c = startAgentChannel(env.repo, agentHandlers(env.engine, env.repo), 3_600_000, undefined, {}, seatHandlers(env.engine, env.repo));
  channels.push(c);
  return c;
}
const responseOf = (ctl: string, id: string): unknown => JSON.parse(readFileSync(join(ctl, 'res', `${id}.json`), 'utf8'));
const fromSeat = <T = unknown>(seat: Seat, method: 'done' | 'context', params: object) =>
  agentCall<T>(seatDir(seat.ticket, seat.id), seatCtl(seat.id), method, params, 2000);

test('ask from a seat is unknown_method', async () => {
  const env = await started('S-1');
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  const id = seat!.id;
  writeFileSync(join(seatDir('S-1', id), '.rpc', `${ID}.json`), JSON.stringify({ method: 'ask', params: { type: 'question', title: 'x' } }));
  await channel(env).pass();
  expect(responseOf(seatCtl(id), ID)).toEqual({ error: expect.objectContaining({ code: 'unknown_method' }) });
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.getSeat(id)!.state).toBe('working');
});

test('a seat reaches the daemon through its own directories: context, then done', async () => {
  const env = await started('S-1');
  const [seat] = await seated(env, 'S-1', 'judge', ['skeptic']);
  const c = channel(env);
  const passes = setInterval(() => void c.pass(), 5);
  try {
    expect(await fromSeat(seat!, 'context', {})).toEqual({
      ticket: 'S-1', role: 'judge', persona: 'skeptic', seatDir: seatDir('S-1', seat!.id), ticketDir: ticketDir('S-1'), worktreesFile: join(ticketDir('S-1'), 'worktrees.txt'),
    });
    await expect(fromSeat(seat!, 'done', {})).rejects.toMatchObject({ code: 'bad_params' });
    expect(env.repo.getSeat(seat!.id)!.state).toBe('working');
    expect(await fromSeat(seat!, 'done', { summary: 'met' })).toEqual({ ok: true });
  } finally {
    clearInterval(passes);
  }
  expect(env.repo.getSeat(seat!.id)).toMatchObject({ state: 'ended', outcome: 'done' });
  expect(readFileSync(join(ticketDir('S-1'), 'worktrees.txt'), 'utf8')).toContain('api: ');
});

test('a seat\'s control directory, with what was kept, stays while its run is open and goes once it ended', async () => {
  const env = await started('S-1');
  withVetter('reviewer', () => '[]');
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  const c = startAgentChannel(env.repo, agentHandlers(env.engine, env.repo), 3_600_000, 0, {}, seatHandlers(env.engine, env.repo));
  channels.push(c);
  await done(env, seat!.id);
  await c.pass();
  await c.pass();
  expect(keptOf(env.repo.getSeat(seat!.id)!)).toBe('[]'); // the settler reads it for as long as the run is open
  await env.engine.cancelTicket('S-1');
  await c.pass();
  await c.pass();
  expect(existsSync(seatCtl(seat!.id))).toBe(false);
});

// ---- a seat's directory, as launch.ts and the policy know it ----

test('the read rule and the Codex mark pruning know a seat\'s directory by one shape', async () => {
  const env = await started('S-1');
  const policy = policyFor(env, env.repo.getTicket('S-1')!, liveRun(env.repo), false);
  const config = () => readFileSync(join(stateDir(), 'codex-home', 'config.toml'), 'utf8');
  for (const [name, id] of [['seat-7', 7], ['seat-07', null], ['seat-x', null], ['xseat-7', null]] as const) {
    expect(seatIdOf(name)).toBe(id);
    const dir = join(ticketDir('S-1'), name);
    mkdirSync(dir, { recursive: true });
    // Read: a seat's directory may read the ticket's stage run directories, later ones included; any other name is no seat's.
    const read = evaluate({ ...policy, can: ['read_code'], cwd: dir, runDir: dir }, { kind: 'read', path: join(ticketDir('S-1'), '04-review', 'x') });
    expect([name, read.decision]).toEqual([name, id === null ? 'deny' : 'allow']);
    // Pruning: marked, then a rebuild with no control directory 7: dropped only when it is a seat's.
    prepareHomes(['codex'], [realpathSync(dir)]);
    prepareHomes(['codex']);
    expect([name, config().includes(JSON.stringify(realpathSync(dir)))]).toEqual([name, id === null]);
  }
  // While the seat's control directory is there its mark stays.
  const live = realpathSync(join(ticketDir('S-1'), 'seat-7'));
  mkdirSync(seatCtl(7), { recursive: true });
  prepareHomes(['codex'], [live]);
  prepareHomes(['codex']);
  expect(config()).toContain(JSON.stringify(live));
});

test('a seat reads its own directory and no other seat\'s or turn\'s, and writes only its own', async () => {
  const env = await started('S-1');
  const dir = join(ticketDir('S-1'), 'seat-7');
  for (const d of [dir, join(ticketDir('S-1'), 'seat-8'), join(ticketDir('S-1'), 'sup-3')]) mkdirSync(d, { recursive: true });
  const policy = { ...policyFor(env, env.repo.getTicket('S-1')!, liveRun(env.repo), false), can: ['read_code' as const], cwd: dir, runDir: dir };
  const decision = (kind: 'read' | 'write', path: string) => evaluate(policy, { kind, path }).decision;
  expect(decision('read', join(dir, 'findings.skeptic.json'))).toBe('allow');
  expect(decision('write', join(dir, 'findings.skeptic.json'))).toBe('allow');
  expect(decision('read', join(ticketDir('S-1'), 'seat-8', 'findings.planner.json'))).toBe('deny');
  expect(decision('read', join(ticketDir('S-1'), 'sup-3', 'x'))).toBe('deny');
  expect(decision('write', join(ticketDir('S-1'), '01-intake', 'x'))).toBe('deny');
  expect(decision('read', join(seatCtl(7), 'kept.json'))).toBe('deny'); // the daemon's copy is the daemon's
});

test('marking a turn directory trusted takes out the mark of a seat that is gone and keeps a live seat\'s', async () => {
  await started('S-1');
  const file = join(stateDir(), 'claude-home', '.claude.json');
  const tickets = join(realpathSync(stateDir()), 'tickets', 'S-1');
  const [gone, live, own] = [join(tickets, 'seat-99'), join(tickets, 'seat-5'), join(tickets, 'sup-1')];
  mkdirSync(seatCtl(5), { recursive: true });
  mkdirSync(own, { recursive: true });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const kept = { '/x/seat-3': { hasTrustDialogAccepted: true }, [live]: { hasTrustDialogAccepted: true } }; // `/x/seat-3`: not under <state>/tickets
  writeFileSync(file, JSON.stringify({ projects: { ...kept, [gone]: { hasTrustDialogAccepted: true } } }));
  expect(trustTurnDir(own)).toBeNull();
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ projects: { ...kept, [own]: { hasTrustDialogAccepted: true } } });
});

// ---- fix round 1 ----

test('a done for a role with no vetter is refused, and nothing is kept', async () => {
  const env = await started('S-1');
  delete vetters.reviewer;
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  await expect(done(env, seat!.id)).rejects.toMatchObject({ code: 'no_vetter', message: 'drover cannot check what a reviewer seat wrote, so its done is not taken' });
  expect(env.repo.getSeat(seat!.id)).toMatchObject({ state: 'working', outcome: null });
  expect(keptOf(env.repo.getSeat(seat!.id)!)).toBeUndefined();
  expect(existsSync(join(seatCtl(seat!.id), 'kept.json'))).toBe(false);
});

test('seats that ended for a role with no settler fail the stage, with the reason', async () => {
  const env = await started('S-1');
  delete settlers.reviewer;
  const [seat] = await seated(env, 'S-1', 'reviewer', ['skeptic']);
  await done(env, seat!.id);
  expect(env.repo.getRun(seat!.runId)!.state).toBe('failed');
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(logged(env, 'stage.fail').map(e => e.reason)).toEqual(['no settler is registered for reviewer seats: their stage cannot go on']);
  await env.engine.tick();
  expect(logged(env, 'stage.fail')).toHaveLength(1);
});

test('a seat done before a pause still counts after a resume that starts the rounds again, and the run settles', async () => {
  const env = await started('S-1');
  const { repo, engine } = env;
  const run = liveRun(repo);
  const calls: [string, number, string | null][][] = [];
  withSettler('reviewer', async (_c, r) => void calls.push(current(repo, r, 'reviewer').map(s => [s.persona, s.round, s.outcome])));
  repo.updateRun(run.id, { round: 3 });
  const [skeptic] = await seated(env, 'S-1', 'reviewer', ['skeptic', 'minimalist']);
  await done(env, skeptic!.id);
  await engine.pauseTicket('S-1');
  await engine.resumeTicket('S-1');
  const now = repo.getRun(run.id)!;
  expect(now.round).toBe(1);
  expect(current(repo, now, 'reviewer').map(s => [s.persona, s.round, s.state, s.outcome])).toEqual([['skeptic', 1, 'ended', 'done'], ['minimalist', 1, 'working', null]]);
  expect(repo.seatsForRun(run.id).map(s => [s.persona, s.round, s.outcome])).toEqual([['skeptic', 1, 'done'], ['minimalist', 0, 'cancelled'], ['minimalist', 1, null]]);
  expect(calls).toEqual([]);
  await done(env, repo.liveSeats()[0]!.id);
  expect(calls.at(-1)).toEqual([['skeptic', 1, 'done'], ['minimalist', 1, 'done']]);
});

test('a judged stage paused in a later round is not handed its first round\'s verdict after the resume', async () => {
  const env = await started('S-1');
  const { repo, engine } = env;
  const run = liveRun(repo);
  const [old] = await seated(env, 'S-1', 'judge', ['skeptic']);
  await done(env, old!.id, 'not met');
  repo.updateRun(run.id, { round: 3 }); // two rejected rounds later
  const [third] = await seated(env, 'S-1', 'judge', ['skeptic']);
  const handed: number[][] = [];
  withSettler('judge', async (_c, r) => void handed.push(current(repo, r, 'judge').map(s => s.id)));
  await engine.pauseTicket('S-1'); // its judge of round 3 is at work
  expect(repo.getSeat(third!.id)!.outcome).toBe('cancelled');
  await engine.resumeTicket('S-1');
  await engine.tick();
  const now = repo.getRun(run.id)!;
  expect(now.round).toBe(1);
  expect(repo.getSeat(old!.id)!.round).toBe(0); // no run is ever in round 0
  expect(repo.getSeat(third!.id)!.round).toBe(0);
  const fresh = current(repo, now, 'judge');
  expect(fresh).toMatchObject([{ persona: 'skeptic', try: 1, round: 1, state: 'working' }]);
  expect(handed).toEqual([]); // its judge is at work: nothing is settled
  await done(env, fresh[0]!.id, 'met');
  expect(handed.at(-1)).toEqual([fresh[0]!.id]);
  expect(handed.flat()).not.toContain(old!.id);
});

test('more rounds on a stopped stage starts its rounds again with the present round\'s finished seats, and no older one', async () => {
  const env = await started('S-1');
  const { repo, engine, clock } = env;
  const run = liveRun(repo);
  const [first] = await seated(env, 'S-1', 'judge', ['skeptic']);
  await done(env, first!.id);
  repo.updateRun(run.id, { round: 2 });
  const [second] = await seated(env, 'S-1', 'judge', ['skeptic']);
  await done(env, second!.id);
  for (let i = 0; i < 2; i++) { // past the stage's timeout, then past twice that: it stops for the human
    clock.t += 61 * 60_000;
    await engine.tick();
  }
  await answer(engine, repo, 'S-1', 'more rounds');
  const now = repo.getRun(run.id)!;
  expect(now.round).toBe(1);
  expect(repo.seatsForRun(run.id).map(s => [s.id, s.round])).toEqual([[first!.id, 0], [second!.id, 1]]);
  expect(current(repo, now, 'judge').map(s => s.id)).toEqual([second!.id]);
});

test('one seat the pass cannot look at stops no other seat\'s, and is logged once', async () => {
  const env = await started('S-1');
  const { repo, engine } = env;
  const [broken] = await seated(env, 'S-1', 'judge', ['skeptic']);
  const [later] = await seated(env, 'S-1', 'reviewer', ['minimalist']);
  expect(later!.state).toBe('working');
  repo.updateRun(broken!.runId, { stageId: 'gone' }); // the pass reads the stage of a seat at work for its time limit: this throws for both
  const [queued] = await seated(env, 'S-1', 'reviewer', ['planner']);
  expect(queued!.state).toBe('working'); // started although the two before it could not be looked at
  for (let i = 0; i < 3; i++) await engine.op(() => {});
  expect(repo.logFor(null).filter(e => e.action === 'schedule.error').map(e => e.reason)).toEqual(['seatsPass: ticket S-1 has no stage gone']);
  expect(repo.getSeat(broken!.id)!.state).toBe('working');
});

test('a daemon restart ends the seats before it settles the tickets: a ticket is not parked for a slot its own seat held', async () => {
  const env = await started('S-1');
  const { repo, herdr, clock } = env;
  await seated(env, 'S-1', 'reviewer', ['skeptic']);
  maxAgents(env, 'S-1', 1);
  repo.setTicketState('S-1', 'waiting_human'); // as a daemon left it that died between an answer and what it starts
  const again = new Engine({ repo, herdr, clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, git: fakeGit(repo), pr: new FakePr() });
  let core!: Core;
  await again.op(c => void (core = c));
  await reconcile(core, 'start');
  expect(repo.getTicket('S-1')!.state).toBe('active');
  expect(logged(env, 'ticket.queue')).toHaveLength(1); // its start, and no other
  expect(logged(env, 'seat.end').map(e => e.reason)).toEqual(['reviewer skeptic: interrupted: the daemon restarted']);
});

test('the role tables load from either end of the import cycle, and seats.ts hands out the same tables', async () => {
  expect(settlers).toBe(roles.settlers);
  expect(vetters).toBe(roles.vetters);
  // The leaf has no import that runs: it is evaluated before the body of any module that imports it.
  const leaf = readFileSync(join(import.meta.dir, '../../src/engine/seat-roles.ts'), 'utf8');
  expect(leaf.split('\n').filter(l => /^\s*import\b/.test(l) && !/^\s*import type\b/.test(l))).toEqual([]);
  // A module that registers at load, entered before and after each module of the cycle.
  const src = join(import.meta.dir, '../../src/engine');
  for (const first of ['seats', 'control', 'ownerless', 'schedule', 'budget', 'recovery', 'engine']) {
    for (const order of [[first, 'seat-roles'], ['seat-roles', first]]) {
      const code = `${order.map(m => `const ${m.replace('-', '')} = await import(${JSON.stringify(join(src, `${m}.ts`))});`).join('\n')}
        seatroles.settlers.reviewer = async () => {}; delete seatroles.settlers.reviewer; console.log('loaded');`;
      const r = Bun.spawnSync([process.execPath, '-e', code], { env: { PATH: process.env.PATH ?? '' } });
      expect([order.join(' then '), r.stdout.toString().trim(), r.stderr.toString().trim()]).toEqual([order.join(' then '), 'loaded', '']);
    }
  }
}, 30_000);
