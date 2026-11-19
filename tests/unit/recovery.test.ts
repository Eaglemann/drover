import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STOP_OPTIONS } from '../../src/engine/asks';
import type { CheckRunner } from '../../src/engine/check';
import { Engine } from '../../src/engine/engine';
import type { MockHerdr } from '../../src/herdr/mock';
import type { Repo } from '../../src/store/repo';
import type { StageRun } from '../../src/types';
import { answer, atStage, checks, liveRun, openAsk, runDirOf, setup, teardown } from './helpers';

afterEach(teardown);

const NUDGE = 'The drover daemon was restarted. If you had already finished, run drover done again; otherwise carry on.';
const pass = { status: 'pass', summary: 'ok' } as const;

interface Env { engine: Engine; herdr: MockHerdr; repo: Repo; clock: { now(): number } }

/** A new engine on the same store and herdr, as a restarted daemon has; `reconcile` is not called yet. */
function restarted(env: Env, runCheck: CheckRunner = checks()): Engine {
  return new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck, fakeAgentCommand: id => `fake --run ${id}` });
}

async function reconciled(env: Env, runCheck?: CheckRunner): Promise<Engine> {
  await env.engine.idle();
  const engine = restarted(env, runCheck);
  await engine.reconcile();
  await engine.idle();
  return engine;
}

const actions = (repo: Repo, key = 'SHOP-1') => repo.logFor(key).map(e => e.action);
const recoverEntries = (repo: Repo, key = 'SHOP-1') => repo.logFor(key).filter(e => e.action.startsWith('recover.'));
const promptsTo = (herdr: MockHerdr, paneId: string) => herdr.calls.filter(c => c.method === 'prompt' && c.args[0] === paneId).map(c => c.args[1]);
const feedbackOf = (run: StageRun) => readFileSync(join(runDirOf(run), 'feedback.md'), 'utf8');
const nonSnapshotCalls = (herdr: MockHerdr) => herdr.calls.filter(c => c.method !== 'snapshot').length;

/** Everything a reconcile could change: the store's tickets, runs, asks, worktrees and log, and herdr calls other than snapshot. */
function stateOf(env: Env) {
  const { repo, herdr } = env;
  const tickets = repo.listTickets();
  return {
    tickets,
    runs: tickets.flatMap(t => repo.runsFor(t.key)),
    asks: tickets.flatMap(t => repo.openAsks().filter(a => a.ticket === t.key)),
    worktrees: tickets.flatMap(t => repo.worktreesFor(t.key)),
    log: tickets.flatMap(t => repo.logFor(t.key)).map(e => `${e.actor} ${e.action} ${e.reason}`),
    calls: nonSnapshotCalls(herdr),
  };
}

// ---- live runs of active tickets ----

test('agent still present: nothing restarts, the working agent is nudged once', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  const runs = env.repo.runsFor('SHOP-1');
  const launches = () => env.herdr.calls.filter(c => c.method === 'splitPane' || c.method === 'runInPane').length;
  const launched = launches();
  const engine = await reconciled(env);
  expect(env.repo.runsFor('SHOP-1')).toEqual(runs);
  expect(promptsTo(env.herdr, run.paneId!)).toEqual([NUDGE]);
  expect(launches()).toBe(launched);
  expect(recoverEntries(env.repo)).toEqual([expect.objectContaining({ actor: 'daemon', action: 'recover.nudge' })]);

  await engine.reconcile();
  await engine.idle();
  expect(promptsTo(env.herdr, run.paneId!)).toEqual([NUDGE]); // once per engine
  expect(recoverEntries(env.repo)).toHaveLength(1);
});

test('pane gone mid-stage: interrupted and restarted within rounds', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.herdr.killPane(run.paneId!);
  await reconciled(env);
  const runs = env.repo.runsFor('SHOP-1');
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  const fresh = runs.at(-1)!;
  expect(fresh).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working', round: 1 });
  expect(feedbackOf(fresh)).toContain('The previous attempt was interrupted.');
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.interrupt', 'recover.restart']);
  expect(promptsTo(env.herdr, fresh.paneId!)).toEqual([]); // a run this engine started is not nudged
});

test('a starting run with no pane is interrupted and restarted', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { state: 'starting', paneId: null });
  await reconciled(env);
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  expect(env.repo.runsFor('SHOP-1').at(-1)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
});

test('a starting run whose pane is present has its pane closed and is restarted', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { state: 'starting' });
  await reconciled(env);
  expect(env.herdr.calls).toContainEqual({ method: 'closePane', args: [run.paneId] });
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  expect(env.repo.runsFor('SHOP-1').at(-1)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
  expect(promptsTo(env.herdr, run.paneId!)).toEqual([]);
});

test('pane gone with no rounds left: stopped-stage ask, no restart', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { round: 3 }); // build has max_attempts 3
  env.herdr.killPane(run.paneId!);
  const runs = env.repo.runsFor('SHOP-1').length;
  const engine = await reconciled(env);
  expect(env.repo.runsFor('SHOP-1')).toHaveLength(runs);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  const ask = openAsk(env.repo, 'SHOP-1');
  expect(ask).toMatchObject({ runId: run.id, type: 'choice', title: 'build stopped: interrupted', options: [...STOP_OPTIONS] });
  expect(ask.body).toContain('daemon was restarted');
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.stop']);

  // It is the stopped-stage ask: more rounds starts the stage again, since the pane is gone.
  await answer(engine, env.repo, 'SHOP-1', 'more rounds');
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  expect(env.repo.runsFor('SHOP-1').at(-1)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
});

test('run in checking: not nudged, and its check runs again on the next tick', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.herdr.setStatus(run.paneId!, 'working'); // the check waits for the agent to stop
  await env.engine.agentDone({ runId: run.id }, pass);
  await env.engine.idle();
  expect(env.repo.getRun(run.id)!.state).toBe('checking');
  const runCheck = checks();
  const engine = await reconciled(env, runCheck);
  expect(promptsTo(env.herdr, run.paneId!)).toEqual([]);
  expect(runCheck.calls).toEqual([]);
  env.herdr.setStatus(run.paneId!, 'idle');
  await engine.tick();
  await engine.idle();
  expect(runCheck.calls).toHaveLength(2); // api and web
  expect(env.repo.getRun(run.id)!).toMatchObject({ state: 'passed', proof: 'verified' });
});

test('active ticket with no live run and no ask is started at its stage', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { state: 'interrupted' });
  await reconciled(env);
  expect(env.repo.runsFor('SHOP-1').at(-1)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.start']);
});

// ---- an operation cut short between recording a run's end and what follows ----

/** Reconciles again on the same engine and expects no change. */
async function secondChangesNothing(env: Env, engine: Engine) {
  const before = stateOf(env);
  await engine.reconcile();
  await engine.idle();
  expect(stateOf(env)).toEqual(before);
}

/** The ticket's run at `stageId` is recorded with `patch`, the ticket left active on that stage: the daemon died there. */
async function endedAt(stageId: string, patch: Partial<StageRun>) {
  const env = await atStage('SHOP-1', stageId);
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { summary: 'ok', endedAt: 0, ...patch });
  return { ...env, run };
}

const stagesRun = (repo: Repo) => repo.runsFor('SHOP-1').map(r => `${r.stageId} ${r.state}`);

test('a pass recorded before the next stage started advances instead of running the stage again', async () => {
  const env = await endedAt('build', { state: 'passed', proof: 'verified' });
  const engine = await reconciled(env);
  expect(stagesRun(env.repo).slice(-2)).toEqual(['build passed', 'review working']);
  expect(env.repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'review' });
  expect(env.herdr.calls).toContainEqual({ method: 'closePane', args: [env.run.paneId] });
  expect(recoverEntries(env.repo)).toEqual([expect.objectContaining({ actor: 'daemon', action: 'recover.advance', reason: 'build passed' })]);
  await secondChangesNothing(env, engine);
});

test('a pass of a gated stage whose gate was never answered raises the gate again', async () => {
  const env = await endedAt('spec', { state: 'passed', proof: 'reported' });
  const runs = env.repo.runsFor('SHOP-1').length;
  const engine = await reconciled(env);
  expect(env.repo.runsFor('SHOP-1')).toHaveLength(runs);
  expect(env.repo.getRun(env.run.id)!.state).toBe('waiting_gate');
  expect(env.repo.getTicket('SHOP-1')).toMatchObject({ state: 'waiting_human', stageId: 'spec' });
  expect(openAsk(env.repo, 'SHOP-1')).toMatchObject({ runId: env.run.id, type: 'approve', title: 'spec ready' });
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.advance']);
  await secondChangesNothing(env, engine);
  // It is the gate: approving it advances to build.
  await answer(engine, env.repo, 'SHOP-1', 'approve');
  expect(stagesRun(env.repo).slice(-2)).toEqual(['spec passed', 'build working']);
});

test('a pass of the last stage, its gate approved, finishes the ticket', async () => {
  const env = await endedAt('pr', { state: 'passed', proof: 'reported' });
  const gate = env.repo.insertAsk({ ticket: 'SHOP-1', runId: env.run.id, type: 'approve', title: 'pr ready', body: '', options: [] });
  env.repo.answerAsk(gate.id, 'approve', null);
  const runs = env.repo.runsFor('SHOP-1').length;
  const engine = await reconciled(env);
  expect(env.repo.runsFor('SHOP-1')).toHaveLength(runs);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('done');
  expect(actions(env.repo).slice(-2)).toEqual(['recover.advance', 'ticket.done']);
  await secondChangesNothing(env, engine);
});

test('a reject recorded before the ticket moved goes to the onReject stage with its summary', async () => {
  const env = await endedAt('review', { state: 'rejected', summary: 'needs tests' });
  const engine = await reconciled(env);
  expect(stagesRun(env.repo).slice(-2)).toEqual(['review rejected', 'build working']);
  expect(feedbackOf(env.repo.runsFor('SHOP-1').at(-1)!)).toBe('needs tests\n');
  expect(env.repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'build' });
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.advance']);
  await secondChangesNothing(env, engine);
});

test('a gate held without its ask has the ask raised again', async () => {
  const env = await endedAt('spec', { state: 'waiting_gate', proof: 'reported' });
  const runs = env.repo.runsFor('SHOP-1').length;
  const engine = await reconciled(env);
  expect(env.repo.runsFor('SHOP-1')).toHaveLength(runs);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(openAsk(env.repo, 'SHOP-1')).toMatchObject({ runId: env.run.id, type: 'approve', title: 'spec ready' });
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.gate']);
  await secondChangesNothing(env, engine);
});

test('an active ticket that never got a run starts its first stage', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  await env.engine.startTicket('SHOP-1');
  const run = liveRun(env.repo);
  // The repo has no delete for runs; the run the first engine started is removed through SQL.
  (env.repo as unknown as { db: { query(sql: string): { run(...a: unknown[]): void } } }).db
    .query('DELETE FROM stage_runs WHERE id = ?').run(run.id);
  env.repo.updateTicket('SHOP-1', { stageId: null }); // died after `active`, before the first run was recorded
  const engine = await reconciled(env);
  expect(stagesRun(env.repo)).toEqual(['intake working']);
  expect(recoverEntries(env.repo).map(e => `${e.action} ${e.reason}`)).toEqual(['recover.start intake']);
  await secondChangesNothing(env, engine);
});

test('a snapshot failure changes nothing and logs recover.error', async () => {
  const env = await atStage('SHOP-1', 'build');
  env.herdr.killPane(liveRun(env.repo).paneId!);
  await env.engine.idle();
  const before = stateOf(env);
  env.herdr.failNext('snapshot');
  const engine = restarted(env);
  await engine.reconcile();
  await engine.idle();
  expect(stateOf(env)).toEqual(before);
  // The error belongs to no ticket; the repo has no reader for those, so the table is read directly.
  const db = (env.repo as unknown as { db: { query(sql: string): { all(): unknown[] } } }).db;
  expect(db.query(`SELECT ticket, actor, action FROM log WHERE action LIKE 'recover.%'`).all()).toEqual([
    { ticket: null, actor: 'daemon', action: 'recover.error' },
  ]);
});

// ---- tickets not active ----

test('waiting_human and paused tickets with a gone pane are untouched, their asks too', async () => {
  const env = await atStage('SHOP-1', 'build');
  const asked = liveRun(env.repo);
  await env.engine.raiseAsk({ runId: asked.id }, { type: 'question', title: 'Which queue?' });
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-2', title: 'T2', body: 'B' });
  await env.engine.startTicket('SHOP-2');
  const paused = env.repo.runsFor('SHOP-2').at(-1)!;
  await env.engine.pauseTicket('SHOP-2');
  env.herdr.killPane(asked.paneId!);
  env.herdr.killPane(paused.paneId!);
  await env.engine.idle();
  const before = stateOf(env);
  await reconciled(env);
  expect(stateOf(env)).toEqual(before);
});

test('a parked ticket with a deferred answer is continued after reconcile when a slot is free', async () => {
  const env = await setup({ limits: { max_active_tickets: 1 } });
  const { engine, repo } = env;
  for (const key of ['SHOP-1', 'SHOP-2']) await engine.addTicket({ project: 'shop', key, title: key, body: 'B' });
  await engine.startTicket('SHOP-1');
  const run = liveRun(repo);
  await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  await engine.startTicket('SHOP-2'); // takes the slot SHOP-1 freed
  await answer(engine, repo, 'SHOP-1', 'jobs'); // no slot: deferred
  expect(repo.getTicket('SHOP-1')!.state).toBe('queued');
  repo.updateTicket('SHOP-2', { state: 'cancelled' }); // the slot was freed just before the daemon died
  await reconciled(env);
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(promptsTo(env.herdr, run.paneId!)).toEqual(['Answer to "Which queue?": jobs']);
  expect(actions(repo)).toContain('ask.deliver');
});

// ---- missing worktrees ----

/** At build, with the web worktree's workspace gone from herdr (the agent works in api's). */
async function webGone() {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  const web = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'web')!;
  await env.herdr.removeWorktree(web.workspaceId);
  return { ...env, run, web };
}

test('missing worktree asks before recreating, and the ask is raised once', async () => {
  const env = await webGone();
  const engine = await reconciled(env);
  expect(env.repo.getRun(env.run.id)!.state).toBe('interrupted');
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  const ask = openAsk(env.repo, 'SHOP-1');
  expect(ask).toMatchObject({ runId: null, type: 'approve', title: 'worktree for web is missing' });
  expect(ask.body).toContain(env.web.path);
  expect(ask.body).toContain(env.web.branch);
  expect(env.repo.logFor('SHOP-1').filter(e => e.action === 'recover.ask')).toEqual([
    expect.objectContaining({ actor: 'daemon', reason: `${ask.id}:web` }),
  ]);
  expect(env.herdr.calls.filter(c => c.method === 'createWorktree')).toHaveLength(2); // only the first engine's

  const before = stateOf(env);
  await engine.reconcile();
  await engine.idle();
  expect(stateOf(env)).toEqual(before);
  await reconciled(env); // and on a further restart
  expect(stateOf(env)).toEqual(before);
});

test('approving a missing worktree recreates it on the stored branch and restarts the stage', async () => {
  const env = await webGone();
  const engine = await reconciled(env);
  const runs = env.repo.runsFor('SHOP-1').length;
  await answer(engine, env.repo, 'SHOP-1', 'approve');
  const config = env.repo.getTicket('SHOP-1')!.config!;
  expect(env.herdr.calls.filter(c => c.method === 'createWorktree').at(-1)!.args).toEqual([config.repos.web, env.web.branch]);
  const web = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'web')!;
  expect(web.workspaceId).not.toBe(env.web.workspaceId);
  expect(web).toMatchObject({ branch: env.web.branch, setupDone: false });
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  const fresh = env.repo.runsFor('SHOP-1').at(-1)!;
  expect(env.repo.runsFor('SHOP-1')).toHaveLength(runs + 1);
  expect(fresh).toMatchObject({ stageId: 'build', state: 'working' });
  expect(feedbackOf(fresh)).toContain('The worktree for web was recreated.');
  expect(env.repo.openAsks()).toEqual([]);
});

test('a herdr failure recreating the worktree fails the ticket and the answer', async () => {
  const env = await webGone();
  const engine = await reconciled(env);
  env.herdr.failNext('createWorktree');
  const ask = openAsk(env.repo, 'SHOP-1');
  await expect(engine.answerAsk(ask.id, { answer: 'approve' })).rejects.toMatchObject({ code: 'herdr_failed' });
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(env.repo.logFor('SHOP-1').at(-1)).toMatchObject({ actor: 'daemon', action: 'ticket.fail' });
});

test('rejecting a missing worktree cancels the ticket', async () => {
  const env = await webGone();
  const engine = await reconciled(env);
  await answer(engine, env.repo, 'SHOP-1', 'reject');
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  expect(env.herdr.calls.filter(c => c.method === 'createWorktree')).toHaveLength(2);
});

// ---- idempotence ----

test('reconcile twice changes nothing the second time', async () => {
  const env = await setup();
  const { engine, repo, herdr } = env;
  for (const key of ['SHOP-1', 'SHOP-2', 'SHOP-3', 'SHOP-4']) {
    await engine.addTicket({ project: 'shop', key, title: key, body: 'B' });
    await engine.startTicket(key);
  }
  const liveOf = (key: string) => repo.runsFor(key).at(-1)!;
  herdr.killPane(liveOf('SHOP-2').paneId!); // restarted
  repo.updateRun(liveOf('SHOP-3').id, { state: 'interrupted' }); // started again
  const w4 = repo.worktreesFor('SHOP-4').find(w => w.repo === 'web')!;
  await herdr.removeWorktree(w4.workspaceId); // asked about
  const second = await reconciled(env);
  expect(recoverEntries(repo, 'SHOP-1').map(e => e.action)).toEqual(['recover.nudge']);
  expect(recoverEntries(repo, 'SHOP-2').map(e => e.action)).toEqual(['recover.interrupt', 'recover.restart']);
  expect(recoverEntries(repo, 'SHOP-3').map(e => e.action)).toEqual(['recover.start']);
  expect(recoverEntries(repo, 'SHOP-4').map(e => e.action)).toEqual(['recover.interrupt', 'recover.ask']);
  const before = stateOf(env);
  await second.reconcile();
  await second.idle();
  expect(stateOf(env)).toEqual(before);
});
