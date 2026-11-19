import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHECK_PGID, type CheckResult, type CheckRunner, runCheck } from '../../src/engine/check';
import { HerdrError } from '../../src/herdr/driver';
import { ticketDir } from '../../src/paths';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, checks, liveRun, openAsk, runDirOf, setup, teardown } from './helpers';

afterEach(teardown);

const pass = { status: 'pass', summary: 'ok' } as const;
const entries = (repo: Repo, action: string, key = 'S-1') => repo.logFor(key).filter(e => e.action === action);

/** Makes the run directory `<n>-<stageId>` of the ticket impossible to create: a file is in its place. */
function blockRunDir(key: string, n: number, stageId: string): void {
  mkdirSync(ticketDir(key), { recursive: true });
  writeFileSync(join(ticketDir(key), `${String(n).padStart(2, '0')}-${stageId}`), 'not a directory');
}

// ---- checks ----

test('reconcile does not kill a check this daemon started', async () => {
  const sleeping: CheckRunner = (_command, cwd, timeoutMs, pgidFile) => runCheck('sleep 30', cwd, timeoutMs, pgidFile);
  const env = await atStage('S-1', 'build', sleeping);
  const run = liveRun(env.repo);
  const snapshot = env.herdr.snapshot.bind(env.herdr);
  let down = true;
  env.herdr.snapshot = async () => {
    if (down) throw new HerdrError('failed', 'herdr is down');
    return snapshot();
  };
  await env.engine.reconcile(); // cannot read herdr: not reconciled
  await env.engine.agentDone({ runId: run.id }, pass);
  expect(env.repo.getRun(run.id)!.state).toBe('checking');
  env.clock.t += 61_000;
  await env.engine.tick(); // the reconcile fails again; the check is forced
  expect(entries(env.repo, 'check.forced')).toHaveLength(1);
  const [pid] = readFileSync(join(runDirOf(run), CHECK_PGID), 'utf8').split(' ');
  try {
    down = false;
    await env.engine.tick(); // the first reconcile that reads herdr
    await Bun.sleep(300); // a killed check would be reaped and its failure applied by now
    expect(() => process.kill(Number(pid), 0)).not.toThrow();
    expect(env.repo.getRun(run.id)!.state).toBe('checking');
    expect(entries(env.repo, 'check.fail')).toEqual([]);
  } finally {
    env.engine.killChecks();
    await env.engine.idle();
  }
});

test('failRun kills the check in flight', async () => {
  let kills = 0;
  const hanging: CheckRunner = () => {
    let end!: (r: CheckResult) => void;
    return { result: new Promise(r => (end = r)), kill() { kills++; end({ code: -1, output: '', timedOut: false }); } };
  };
  const env = await atStage('S-1', 'build', hanging);
  const run = liveRun(env.repo);
  await env.engine.agentDone({ runId: run.id }, pass);
  expect(env.repo.getRun(run.id)!.state).toBe('checking');
  const config = env.repo.getTicket('S-1')!.config!;
  env.repo.updateTicket('S-1', { config: { ...config, stages: config.stages.filter(s => s.id !== 'build') } }); // review now throws for it
  await env.engine.tick();
  await env.engine.idle();
  expect(kills).toBe(1);
  expect(env.repo.getRun(run.id)!.state).toBe('failed');
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
});

test('a check failure for a pane just gone interrupts, not fails', async () => {
  let fail!: () => void;
  const failing: CheckRunner = () => ({
    result: new Promise<CheckResult>(r => (fail = () => r({ code: 1, output: 'boom', timedOut: false }))), kill() {},
  });
  const env = await atStage('S-1', 'build', failing);
  const run = liveRun(env.repo);
  await env.engine.agentDone({ runId: run.id }, pass);
  env.herdr.killPane(run.paneId!);
  fail();
  await env.engine.idle();
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(entries(env.repo, 'stage.fail')).toEqual([]);
});

// ---- herdr restarts and panes ----

test('a herdr restart is worded as herdr\'s', async () => {
  const env = await atStage('S-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { round: 3 }); // build has max_attempts 3
  env.herdr.restart();
  await env.engine.reconcile('reconnect');
  await env.engine.idle();
  expect(openAsk(env.repo, 'S-1').body).toBe(`herdr was restarted and the pane of run ${run.id} is gone. The stage has no rounds left.`);
});

test('a stage restarted after a herdr restart says so', async () => {
  const env = await atStage('S-1', 'build');
  const run = liveRun(env.repo);
  env.herdr.restart();
  await env.engine.reconcile('reconnect');
  await env.engine.idle();
  expect(entries(env.repo, 'stage.restart').map(e => e.reason)).toEqual([`the pane of run ${run.id} is gone at herdr restart`]);
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', n: run.n + 1 });
});

test('closePane reports false when herdr fails', async () => {
  const env = await atStage('S-1', 'build');
  const run = liveRun(env.repo);
  env.repo.setTicketState('S-1', 'done'); // died before closing its panes
  env.repo.setRunState(run.id, 'rejected');
  env.herdr.failNext('closePane');
  await env.engine.reconcile();
  await env.engine.idle();
  expect(entries(env.repo, 'recover.close')).toEqual([]);
  await env.engine.reconcile(); // tries again, and this time it closes
  await env.engine.idle();
  expect(entries(env.repo, 'recover.close').map(e => e.reason)).toEqual([run.paneId]);
  expect(env.herdr.calls.filter(c => c.method === 'closePane' && c.args[0] === run.paneId)).toHaveLength(2);
});

test('when the snapshot taken at launch fails, the first later sighting records the terminal, and a different one means the pane is gone', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'Ticket S-1', body: 'Body' });
  const split = env.herdr.splitPane.bind(env.herdr);
  let armed = true;
  env.herdr.splitPane = async paneId => {
    const pane = await split(paneId);
    if (armed) env.herdr.failNext('snapshot'); // the snapshot right after the launch split
    armed = false;
    return pane;
  };
  await env.engine.startTicket('S-1');
  await env.engine.idle();
  const run = liveRun(env.repo);
  expect(run).toMatchObject({ state: 'working', terminalId: null });
  await env.engine.tick();
  await env.engine.idle();
  const terminal = (await env.herdr.snapshot()).find(p => p.paneId === run.paneId)!.terminalId!;
  expect(env.repo.getRun(run.id)!.terminalId).toBe(terminal);
  env.herdr.restart(); // the same pane id on a new terminal
  await env.engine.tick();
  await env.engine.idle();
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  expect(liveRun(env.repo)).toMatchObject({ stageId: run.stageId, n: run.n + 1, state: 'working' });
});

// ---- a reopened checkout ----

async function closedCheckout() {
  const env = await atStage('S-1', 'build');
  const web = env.repo.worktreesFor('S-1').find(w => w.repo === 'web')!;
  env.herdr.closeWorkspace(web.workspaceId); // the checkout stays on disk
  await env.engine.reconcile();
  await env.engine.idle();
  return { ...env, web, ask: openAsk(env.repo, 'S-1') };
}

test('a reopened checkout on another branch is refused', async () => {
  const env = await closedCheckout();
  env.git.branch = async () => 'main';
  await expect(env.engine.answerAsk(env.ask.id, { answer: 'approve' })).rejects.toMatchObject({
    code: 'herdr_failed', message: expect.stringContaining(`the checkout at ${env.web.path} is on main, not feat/S-1-`),
  });
  await env.engine.idle();
  expect(env.herdr.calls.filter(c => c.method === 'openWorktree')).toEqual([]);
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  const fresh = env.repo.openAsks().find(a => a.kind === 'missing_worktree')!;
  expect(fresh).toMatchObject({ kind: 'missing_worktree', subject: 'web' });
  expect(fresh.id).not.toBe(env.ask.id);
});

test('a reopened checkout on no branch is refused', async () => {
  const env = await closedCheckout();
  env.git.branch = async () => null;
  await expect(env.engine.answerAsk(env.ask.id, { answer: 'approve' })).rejects.toMatchObject({
    message: expect.stringContaining(`is on no branch, not ${env.web.branch}`),
  });
});

test('a reopened checkout on its branch is adopted', async () => {
  const env = await closedCheckout();
  const asked: string[] = [];
  const branch = env.git.branch;
  env.git.branch = async path => {
    asked.push(path);
    return branch(path);
  };
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(asked).toEqual([env.web.path]);
  expect(env.herdr.calls.filter(c => c.method === 'openWorktree').map(c => c.args)).toEqual([[env.web.path]]);
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
});

// ---- a failure after the run has ended (Task 3 review, Important 1) ----

test('a gate approve whose next stage cannot start: the run stays passed and the ticket fails with the real cause', async () => {
  const env = await atStage('S-1', 'spec');
  const run = liveRun(env.repo);
  await env.engine.agentDone({ runId: run.id }, pass);
  await env.engine.idle();
  const gate = openAsk(env.repo, 'S-1');
  blockRunDir('S-1', run.n + 1, 'build'); // startStage throws before insertRun
  await env.engine.answerAsk(gate.id, { answer: 'approve' }); // does not throw illegal_transition
  await env.engine.idle();
  expect(env.repo.getRun(run.id)!.state).toBe('passed');
  expect(env.repo.runsFor('S-1')).toHaveLength(run.n);
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  const fails = entries(env.repo, 'stage.fail');
  expect(fails).toHaveLength(1);
  expect(fails[0]!.reason).toContain(`${String(run.n + 1).padStart(2, '0')}-build`);
  expect(fails[0]!.reason).not.toContain('illegal_transition');
  expect(entries(env.repo, 'ask.apply').filter(e => e.reason === String(gate.id))).toHaveLength(1);
});

test('a passed check whose next stage cannot start: the run stays passed and the ticket fails', async () => {
  const env = await atStage('S-1', 'build');
  const run = liveRun(env.repo);
  blockRunDir('S-1', run.n + 1, 'review');
  await env.engine.agentDone({ runId: run.id }, pass);
  await env.engine.idle();
  expect(env.repo.getRun(run.id)!).toMatchObject({ state: 'passed', proof: 'verified' });
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(entries(env.repo, 'stage.fail')).toHaveLength(1);
});

test('a pane gone whose stage cannot start again: the run stays interrupted and the ticket fails', async () => {
  const env = await atStage('S-1', 'build');
  const run = liveRun(env.repo);
  env.herdr.killPane(run.paneId!);
  blockRunDir('S-1', run.n + 1, 'build');
  await env.engine.tick();
  await env.engine.idle();
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(entries(env.repo, 'stage.fail')).toHaveLength(1);
  expect(entries(env.repo, 'review.error')).toEqual([]);
});

test('a queued ticket that ended while it was continued keeps its state', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'Ticket S-1', body: 'Body' });
  env.herdr.createWorktree = async () => {
    env.repo.setTicketState('S-1', 'cancelled');
    throw new Error('boom');
  };
  await env.engine.startTicket('S-1');
  await env.engine.idle();
  expect(env.repo.getTicket('S-1')!.state).toBe('cancelled');
  expect(entries(env.repo, 'ticket.fail').map(e => e.reason)).toEqual(['boom']);
});

// ---- store writes ----

test('park writes the queued state and the queue place together, or neither', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'Ticket S-1', body: 'Body' });
  env.repo.queueTicket = () => {
    throw new Error('disk full');
  };
  await expect(env.engine.startTicket('S-1')).rejects.toThrow('disk full');
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'new', queuedSeq: null });
});

test('a stop is counted in SQL, from the stored count, with its cause', async () => {
  const env = await atStage('S-1', 'build');
  const run = liveRun(env.repo);
  env.repo.countStop(run.id, 'timed out');
  env.repo.countStop(run.id, 'no progress'); // no read in between
  expect(env.repo.getRun(run.id)).toMatchObject({ stops: 2, stopCause: 'no progress' });
});

test('an interrupt with no rounds left counts its stop once, at the call site', async () => {
  const env = await atStage('S-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { round: 3 });
  env.herdr.killPane(run.paneId!);
  await env.engine.tick();
  await env.engine.idle();
  expect(env.repo.getRun(run.id)).toMatchObject({ state: 'working', stops: 1, stopCause: 'interrupted' });
  expect(env.repo.openAsks().filter(a => a.kind === 'stopped_stage')).toHaveLength(1);
});

// ---- Task 4 review items ----

test('an agent reject whose target stage cannot start: the run stays rejected and the ticket fails', async () => {
  const env = await atStage('S-1', 'review');
  const run = liveRun(env.repo);
  blockRunDir('S-1', run.n + 1, 'build');
  await env.engine.agentDone({ runId: run.id }, { status: 'reject', summary: 'no' }); // does not throw
  await env.engine.idle();
  expect(env.repo.getRun(run.id)!.state).toBe('rejected');
  expect(env.repo.runsFor('S-1')).toHaveLength(run.n);
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(entries(env.repo, 'stage.fail')).toHaveLength(1);
  expect(entries(env.repo, 'stage.fail')[0]!.reason).toContain(`${String(run.n + 1).padStart(2, '0')}-build`);
  expect(openAsk(env.repo, 'S-1').kind).toBe('failed');
});

test('a gate reject whose stage cannot start again: the run stays rejected, the ticket fails, the answer is applied once', async () => {
  const env = await atStage('S-1', 'spec');
  const run = liveRun(env.repo);
  await env.engine.agentDone({ runId: run.id }, pass);
  await env.engine.idle();
  const gate = openAsk(env.repo, 'S-1');
  blockRunDir('S-1', run.n + 1, 'spec');
  await env.engine.answerAsk(gate.id, { answer: 'reject', note: 'again' }); // does not throw
  await env.engine.idle();
  expect(env.repo.getRun(run.id)!.state).toBe('rejected');
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(entries(env.repo, 'stage.fail')).toHaveLength(1);
  expect(entries(env.repo, 'ask.apply').filter(e => e.reason === String(gate.id))).toHaveLength(1);
});

/** The next write of `state` to a ticket throws, as a store failure would. */
function failNextTicketWrite(repo: Repo, state: string): void {
  const write = repo.setTicketState.bind(repo);
  let armed = true;
  repo.setTicketState = (key, to, patch) => {
    if (armed && to === state) {
      armed = false;
      throw new Error('disk full');
    }
    write(key, to, patch);
  };
}

test('a stopped stage whose state write fails counts no stop', async () => {
  const env = await atStage('S-1', 'build', checks(['fail:x', 'fail:x']));
  const run = liveRun(env.repo);
  await env.engine.agentDone({ runId: run.id }, pass);
  await env.engine.idle(); // round 2
  failNextTicketWrite(env.repo, 'waiting_human');
  await env.engine.agentDone({ runId: run.id }, pass);
  await env.engine.idle(); // the same output: no progress, and the stop cannot be written
  expect(env.repo.getRun(run.id)).toMatchObject({ state: 'failed', stops: 0, stopCause: null });
});

test('an interrupt with no rounds left whose state write fails counts no stop', async () => {
  const env = await atStage('S-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { round: 3 });
  env.herdr.killPane(run.paneId!);
  failNextTicketWrite(env.repo, 'waiting_human');
  await env.engine.tick();
  await env.engine.idle();
  expect(env.repo.getRun(run.id)).toMatchObject({ state: 'failed', stops: 0, stopCause: null });
});

test('a check failure for a pane just gone does not use up the round it never started', async () => {
  let fail!: () => void;
  const failing: CheckRunner = () => ({
    result: new Promise<CheckResult>(r => (fail = () => r({ code: 1, output: 'boom', timedOut: false }))), kill() {},
  });
  const env = await atStage('S-1', 'build', failing);
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { round: 2 }); // build has max_attempts 3: one round left
  await env.engine.agentDone({ runId: run.id }, pass);
  env.herdr.killPane(run.paneId!);
  fail();
  await env.engine.idle();
  expect(env.repo.getRun(run.id)).toMatchObject({ state: 'interrupted', round: 2 });
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
  expect(env.repo.openAsks()).toEqual([]);
});

test('a reconcile after a herdr reconnect that cannot read herdr is tried again on the tick, worded as herdr\'s', async () => {
  const env = await atStage('S-1', 'build');
  const run = liveRun(env.repo);
  await env.engine.reconcile(); // the daemon's start
  const snapshot = env.herdr.snapshot.bind(env.herdr);
  let down = true;
  env.herdr.snapshot = async () => {
    if (down) throw new HerdrError('failed', 'herdr is down');
    return snapshot();
  };
  env.herdr.restart();
  await env.engine.reconcile('reconnect');
  await env.engine.tick();
  await env.engine.idle();
  expect(entries(env.repo, 'stage.restart')).toEqual([]);
  expect(env.repo.logFor(null).filter(e => e.action === 'recover.error')).toHaveLength(1);
  down = false;
  await env.engine.tick();
  await env.engine.idle();
  expect(entries(env.repo, 'stage.restart').map(e => e.reason)).toEqual([`the pane of run ${run.id} is gone at herdr restart`]);
  const after = liveRun(env.repo);
  await env.engine.tick(); // done once: the next tick does not reconcile again
  await env.engine.idle();
  expect(liveRun(env.repo).id).toBe(after.id);
  expect(entries(env.repo, 'stage.restart')).toHaveLength(1);
});
