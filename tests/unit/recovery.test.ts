import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { STOP_OPTIONS } from '../../src/engine/asks';
import type { CheckRunner } from '../../src/engine/check';
import { Engine } from '../../src/engine/engine';
import type { MockHerdr } from '../../src/herdr/mock';
import { ticketDir } from '../../src/paths';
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
function stateOf(env: Env, ignoreNudges = false) {
  const { repo, herdr } = env;
  const tickets = repo.listTickets();
  const nudge = (c: { method: string; args: unknown[] }) => ignoreNudges && c.method === 'prompt' && c.args[1] === NUDGE;
  return {
    tickets,
    runs: tickets.flatMap(t => repo.runsFor(t.key)),
    asks: tickets.flatMap(t => repo.openAsks().filter(a => a.ticket === t.key)),
    worktrees: tickets.flatMap(t => repo.worktreesFor(t.key)),
    log: tickets.flatMap(t => repo.logFor(t.key)).filter(e => !(ignoreNudges && e.action === 'recover.nudge'))
      .map(e => `${e.actor} ${e.action} ${e.reason}`),
    calls: herdr.calls.filter(c => c.method !== 'snapshot' && !nudge(c)).length,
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

/**
 * Reconciles again on the same engine, then on a fresh one (another daemon restart), and expects no
 * change; the fresh engine's nudges of working agents are by design and left out of the comparison.
 */
async function secondChangesNothing(env: Env, engine: Engine) {
  const before = stateOf(env);
  await engine.reconcile();
  await engine.idle();
  expect(stateOf(env)).toEqual(before);
  const quiet = stateOf(env, true);
  await reconciled(env);
  expect(stateOf(env, true)).toEqual(quiet);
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

// ---- review round 1: missing worktrees and other asks (finding 1, ruling A) ----

/** At spec, its agent done: the run waits at the gate with its ask open. */
async function atGate() {
  const env = await atStage('SHOP-1', 'spec');
  const run = liveRun(env.repo);
  await env.engine.agentDone({ runId: run.id }, pass);
  await env.engine.idle();
  expect(openAsk(env.repo, 'SHOP-1').title).toBe('spec ready');
  return { ...env, run };
}

async function removeWeb(env: Env) {
  const web = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'web')!;
  await env.herdr.removeWorktree(web.workspaceId);
  return web;
}

const missingAsk = (repo: Repo) => repo.openAsks().find(a => a.runId === null)!;
const gateAsk = (repo: Repo) => repo.openAsks().find(a => a.runId !== null)!;

test('probe A: a gate waiting when a worktree goes missing keeps its run and ask; the recreate restarts nothing', async () => {
  const env = await atGate();
  await removeWeb(env);
  const engine = await reconciled(env);
  expect(env.repo.getRun(env.run.id)!.state).toBe('waiting_gate');
  expect(gateAsk(env.repo)).toMatchObject({ runId: env.run.id, title: 'spec ready' });
  expect(missingAsk(env.repo).title).toBe('worktree for web is missing');
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  await secondChangesNothing(env, engine);

  const runs = stagesRun(env.repo);
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  expect(stagesRun(env.repo)).toEqual(runs); // spec is not run again
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(env.repo.openAsks().map(a => a.title)).toEqual(['spec ready']);
  await secondChangesNothing(env, engine);

  await answer(engine, env.repo, 'SHOP-1', 'approve');
  expect(stagesRun(env.repo).slice(-2)).toEqual(['spec passed', 'build working']);
});

test('probe A2: while a worktree is asked about, every other answer is refused and nothing is written', async () => {
  const env = await atGate();
  await removeWeb(env);
  const engine = await reconciled(env);
  const gate = gateAsk(env.repo);
  const log = env.repo.logFor('SHOP-1').length;
  await expect(engine.answerAsk(gate.id, { answer: 'approve' })).rejects.toMatchObject({
    code: 'bad_state', message: 'answer the missing worktree ask for SHOP-1 first',
  });
  expect(env.repo.getAsk(gate.id)!.state).toBe('open');
  expect(env.repo.logFor('SHOP-1')).toHaveLength(log);

  await secondChangesNothing(env, engine);

  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  await answer(engine, env.repo, 'SHOP-1', 'approve');
  expect(stagesRun(env.repo).slice(-2)).toEqual(['spec passed', 'build working']);
  await secondChangesNothing(env, engine);
});

test('probe B: approving a missing worktree after a pass that was not followed advances instead of running the stage again', async () => {
  const env = await endedAt('build', { state: 'passed', proof: 'verified' });
  await removeWeb(env);
  const engine = await reconciled(env);
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  expect(stagesRun(env.repo).slice(-2)).toEqual(['build passed', 'review working']);
  expect(env.repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'review' });
  await secondChangesNothing(env, engine);
});

test('approving a missing worktree after an interrupted run restarts its stage with the recreate sentence and its feedback', async () => {
  const env = await atStage('SHOP-1', 'review');
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'reject', summary: 'needs tests' }); // build run 2, fed back
  await env.engine.idle();
  const build = liveRun(env.repo);
  await removeWeb(env);
  const engine = await reconciled(env);
  expect(env.repo.getRun(build.id)!.state).toBe('interrupted');
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  const fresh = liveRun(env.repo);
  expect(fresh).toMatchObject({ stageId: 'build', n: build.n + 1 });
  expect(feedbackOf(fresh)).toBe('The worktree for web was recreated.\n\nneeds tests\n');
  await secondChangesNothing(env, engine);
});

test('a paused ticket with a missing worktree stays paused, its ask answerable, and paused after the recreate', async () => {
  const env = await atStage('SHOP-1', 'build');
  await env.engine.pauseTicket('SHOP-1');
  await removeWeb(env);
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('paused');
  await secondChangesNothing(env, engine);
  const runs = env.repo.runsFor('SHOP-1').length;
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('paused');
  expect(env.repo.runsFor('SHOP-1')).toHaveLength(runs);
  await engine.resumeTicket('SHOP-1'); // resume does the rest
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', n: runs + 1 });
});

test('cancel supersedes an open missing-worktree ask; move is refused while it is open', async () => {
  const env = await atStage('SHOP-1', 'build');
  await removeWeb(env);
  const engine = await reconciled(env);
  const ask = missingAsk(env.repo);
  const before = stateOf(env);
  await expect(engine.moveTicket('SHOP-1', 'build')).rejects.toMatchObject({
    code: 'bad_state', message: 'answer the missing worktree ask for SHOP-1 first',
  });
  await engine.idle();
  expect(stateOf(env)).toEqual(before); // nothing written, the ask still open
  await engine.cancelTicket('SHOP-1');
  await engine.idle();
  expect(env.repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'superseded' });
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  await secondChangesNothing(env, engine);
});

// ---- review round 1: delivery cut short (finding 2, ruling B) ----

/** At build, the agent's question answered by the human, the daemon dead before delivering it. */
async function answeredUndelivered(overrides: Record<string, unknown> = {}) {
  const env = await atStage('SHOP-1', 'build', undefined, overrides);
  const run = liveRun(env.repo);
  const ask = await env.engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  await env.engine.idle();
  env.repo.answerAsk(ask.id, 'jobs', null);
  env.repo.log({ ticket: 'SHOP-1', actor: 'human', action: 'ask.answer', reason: 'jobs' });
  return { ...env, run, ask };
}

const delivers = (repo: Repo, askId: number) => repo.logFor('SHOP-1').filter(e => e.action === 'ask.deliver' && e.reason === String(askId));

test('probe C: an answer logged as delivered whose prompt may not have gone out: back to work and nudged once, not prompted twice', async () => {
  const env = await answeredUndelivered();
  env.repo.log({ ticket: 'SHOP-1', actor: 'daemon', action: 'ask.deliver', reason: String(env.ask.id) });
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(promptsTo(env.herdr, env.run.paneId!)).toEqual([NUDGE]);
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.resume', 'recover.nudge']);
  await secondChangesNothing(env, engine);
});

test('an answer never delivered is delivered once on reconcile', async () => {
  const env = await answeredUndelivered();
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(promptsTo(env.herdr, env.run.paneId!)).toEqual(['Answer to "Which queue?": jobs']);
  expect(delivers(env.repo, env.ask.id)).toHaveLength(1);
  await secondChangesNothing(env, engine);
});

test('an answer never delivered, with no slot, is deferred and delivered when a slot frees', async () => {
  const env = await answeredUndelivered({ limits: { max_active_tickets: 1 } });
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-2', title: 'T2', body: 'B' });
  await env.engine.startTicket('SHOP-2'); // takes the slot
  await env.engine.idle();
  expect(env.repo.getTicket('SHOP-2')!.state).toBe('active');
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('queued');
  expect(actions(env.repo)).toContain('ask.defer');
  expect(promptsTo(env.herdr, env.run.paneId!)).toEqual([]);
  await secondChangesNothing(env, engine);
  await engine.cancelTicket('SHOP-2');
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(promptsTo(env.herdr, env.run.paneId!)).toEqual(['Answer to "Which queue?": jobs']);
});

test('an ask never stored: the ticket goes back to work with a nudge, or is parked without one when there is no slot', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateTicket('SHOP-1', { state: 'waiting_human' }); // raise died before storing its ask
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(promptsTo(env.herdr, run.paneId!)).toEqual([NUDGE]);
  await secondChangesNothing(env, engine);
  teardown();

  const full = await atStage('SHOP-1', 'build', undefined, { limits: { max_active_tickets: 1 } });
  const parked = liveRun(full.repo);
  full.repo.updateTicket('SHOP-1', { state: 'waiting_human' });
  await full.engine.addTicket({ project: 'shop', key: 'SHOP-2', title: 'T2', body: 'B' });
  await full.engine.startTicket('SHOP-2');
  const second = await reconciled(full);
  expect(full.repo.getTicket('SHOP-1')!.state).toBe('queued');
  expect(promptsTo(full.herdr, parked.paneId!)).toEqual([]);
  expect(recoverEntries(full.repo).map(e => e.action)).toEqual(['recover.resume']);
  await secondChangesNothing(full, second);
});

test('a stop whose ask was never stored has the stopped-stage ask raised again', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateTicket('SHOP-1', { state: 'waiting_human' });
  env.repo.log({ ticket: 'SHOP-1', actor: 'daemon', action: 'stage.stop', reason: 'timed out' });
  const engine = await reconciled(env);
  expect(openAsk(env.repo, 'SHOP-1')).toMatchObject({ runId: run.id, type: 'choice', title: 'build stopped: timed out', options: [...STOP_OPTIONS] });
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.reask']);
  await secondChangesNothing(env, engine);
  await answer(engine, env.repo, 'SHOP-1', 'more rounds');
  expect(promptsTo(env.herdr, run.paneId!).at(-1)).toContain('You have 3 more rounds.');
  await secondChangesNothing(env, engine);
});

test('a human stage held without its task ask has it raised again', async () => {
  const env = await atStage('SHOP-1', 'test');
  const run = env.repo.runsFor('SHOP-1').at(-1)!;
  const ask = openAsk(env.repo, 'SHOP-1');
  env.repo.answerAsk(ask.id, 'superseded', null); // as if never stored: no usable ask on the run
  env.repo.log({ ticket: 'SHOP-1', actor: 'daemon', action: 'ask.supersede', reason: `ask ${ask.id}: test` });
  const engine = await reconciled(env);
  expect(openAsk(env.repo, 'SHOP-1')).toMatchObject({ runId: run.id, type: 'task', title: 'test to do' });
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.gate']);
  await secondChangesNothing(env, engine);
});

test('deliver logs ask.deliver just before the prompt, and before the restart when the pane is gone', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  const ask = await env.engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  env.herdr.failNext('prompt');
  await answer(env.engine, env.repo, 'SHOP-1', 'jobs');
  expect(actions(env.repo).slice(-3)).toEqual(['ask.answer', 'ask.deliver', 'stage.fail']);
  await secondChangesNothing(env, await reconciled(env));
  teardown();

  const gone = await atStage('SHOP-1', 'build');
  const r = liveRun(gone.repo);
  await gone.engine.raiseAsk({ runId: r.id }, { type: 'question', title: 'Which queue?' });
  gone.herdr.killPane(r.paneId!);
  await answer(gone.engine, gone.repo, 'SHOP-1', 'jobs');
  const tail = actions(gone.repo);
  const at = tail.lastIndexOf('ask.answer');
  expect(tail.slice(at + 1, at + 3)).toEqual(['ask.deliver', 'stage.restart']);
  expect(ask.id).toBeGreaterThan(0);
  await secondChangesNothing(gone, await reconciled(gone));
});

// ---- review round 1: gate answered, not applied (finding 3, ruling C) ----

test('probe D: a gate reject cut short is applied with its note, not asked again', async () => {
  const env = await atGate();
  const gate = openAsk(env.repo, 'SHOP-1');
  env.repo.answerAsk(gate.id, 'reject', 'redo the API part');
  env.repo.updateTicket('SHOP-1', { state: 'active' }); // died closing the pane
  const engine = await reconciled(env);
  expect(env.repo.openAsks()).toEqual([]);
  expect(stagesRun(env.repo).slice(-2)).toEqual(['spec rejected', 'spec working']);
  expect(feedbackOf(liveRun(env.repo))).toBe('redo the API part\n');
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.apply']);
  await secondChangesNothing(env, engine);
});

test('a gate approval cut short is applied: the stage passes and the ticket advances', async () => {
  const env = await atGate();
  env.repo.answerAsk(openAsk(env.repo, 'SHOP-1').id, 'approve', null); // died before the ticket went active
  const engine = await reconciled(env);
  expect(stagesRun(env.repo).slice(-2)).toEqual(['spec passed', 'build working']);
  await secondChangesNothing(env, engine);
});

test('a human-stage fail cut short is applied: rejected to its onReject stage with the note', async () => {
  const env = await atStage('SHOP-1', 'test');
  env.repo.answerAsk(openAsk(env.repo, 'SHOP-1').id, 'fail', 'checkout breaks');
  const engine = await reconciled(env);
  expect(stagesRun(env.repo).slice(-2)).toEqual(['test rejected', 'build working']);
  expect(feedbackOf(liveRun(env.repo))).toBe('checkout breaks\n');
  await secondChangesNothing(env, engine);
});

// ---- review round 1: feedback carried over (finding 4, ruling D) ----

test('an interrupted run passes on its own feedback after the interrupt sentence', async () => {
  const env = await atStage('SHOP-1', 'review');
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'reject', summary: 'needs tests' });
  await env.engine.idle();
  const build = liveRun(env.repo);
  env.herdr.killPane(build.paneId!);
  const engine = await reconciled(env);
  expect(feedbackOf(liveRun(env.repo))).toBe('The previous attempt was interrupted.\n\nneeds tests\n');
  await secondChangesNothing(env, engine);
});

test('an interrupted run passes on an answer it never got, now logged as delivered', async () => {
  const env = await answeredUndelivered();
  env.herdr.killPane(env.run.paneId!);
  const engine = await reconciled(env);
  const fresh = liveRun(env.repo);
  expect(fresh.n).toBe(env.run.n + 1);
  expect(feedbackOf(fresh)).toBe('The previous attempt was interrupted.\n\nAnswer to "Which queue?": jobs\n');
  expect(delivers(env.repo, env.ask.id)).toHaveLength(1);
  await secondChangesNothing(env, engine);
});

test('pending feedback is used by a recovery start only when written for that stage; otherwise it is dropped', async () => {
  for (const [stage, used] of [['build', true], ['review', false]] as const) {
    const env = await endedAt('build', { state: 'interrupted' });
    const file = join(ticketDir('SHOP-1'), 'pending-feedback.md');
    writeFileSync(file, `stage: ${stage}\nfrom the reviewer`);
    const engine = await reconciled(env);
    const feedback = feedbackOf(liveRun(env.repo));
    expect(feedback.includes('from the reviewer')).toBe(used);
    expect(feedback.startsWith('The previous attempt was interrupted.')).toBe(true);
    expect(existsSync(file)).toBe(false);
    await secondChangesNothing(env, engine);
    teardown();
  }
});

// ---- review round 1: minors (ruling E) ----

test('an ask that cannot be handled is refused before anything is written', async () => {
  const env = await atStage('SHOP-1', 'build');
  await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  const stray = env.repo.insertAsk({ ticket: 'SHOP-1', runId: null, type: 'question', title: 'stray', body: '', options: [] });
  const log = env.repo.logFor('SHOP-1').length;
  await expect(env.engine.answerAsk(stray.id, { answer: 'x' })).rejects.toMatchObject({ code: 'bad_ask' });
  expect(env.repo.getAsk(stray.id)!.state).toBe('open');
  expect(env.repo.logFor('SHOP-1')).toHaveLength(log);
});

test('a finished ticket has its leftover panes closed, and a cancelled one its worktrees removed, once', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-2', title: 'T2', body: 'B' });
  await env.engine.startTicket('SHOP-2');
  await env.engine.idle();
  const other = env.repo.runsFor('SHOP-2').at(-1)!;
  env.repo.updateTicket('SHOP-1', { state: 'done' }); // died before closing its panes
  env.repo.updateRun(run.id, { state: 'rejected' });
  env.repo.updateTicket('SHOP-2', { state: 'cancelled' }); // died part way through the cancel
  const dirty = env.repo.worktreesFor('SHOP-2').find(w => w.repo === 'web')!;
  env.herdr.markDirty(dirty.workspaceId);
  const engine = await reconciled(env);
  for (const pane of [run.paneId, other.paneId]) expect(env.herdr.calls).toContainEqual({ method: 'closePane', args: [pane] });
  expect(env.repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['api', 'web']); // a done ticket keeps its worktrees
  expect(env.repo.worktreesFor('SHOP-2').map(w => w.repo)).toEqual(['web']); // dirty: kept
  expect(actions(env.repo, 'SHOP-2')).toContain('worktree.keep');
  await secondChangesNothing(env, engine);
});

// ---- review round 2: no agent while a worktree is missing (ruling F) ----

test('probe F: resume is refused while a worktree is missing; the ask stays answerable', async () => {
  const env = await atStage('SHOP-1', 'build');
  await removeWeb(env);
  const engine = await reconciled(env);
  await engine.pauseTicket('SHOP-1');
  const runs = stagesRun(env.repo);
  await expect(engine.resumeTicket('SHOP-1')).rejects.toMatchObject({ code: 'bad_state', message: 'answer the missing worktree ask for SHOP-1 first' });
  await engine.idle();
  expect(stagesRun(env.repo)).toEqual(runs); // no agent started
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('paused');
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('paused');
  await engine.resumeTicket('SHOP-1');
  await engine.idle();
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
  await secondChangesNothing(env, engine);
});

test('probe F2: with the first worktree missing, resume is refused, and after the recreate the agent starts in it', async () => {
  const env = await atStage('SHOP-1', 'build');
  await env.engine.pauseTicket('SHOP-1');
  const api = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!;
  await env.herdr.removeWorktree(api.workspaceId);
  const engine = await reconciled(env);
  await expect(engine.resumeTicket('SHOP-1')).rejects.toMatchObject({ code: 'bad_state' });
  expect(actions(env.repo)).not.toContain('stage.fail');
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  const recreated = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!;
  await engine.resumeTicket('SHOP-1');
  await engine.idle();
  expect(env.herdr.calls.filter(c => c.method === 'splitPane').at(-1)!.args).toEqual([recreated.rootPaneId]);
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
  await secondChangesNothing(env, engine);
});

test('a queued ticket with an open missing-worktree ask is not continued when a slot frees', async () => {
  const env = await atStage('SHOP-1', 'build', undefined, { limits: { max_active_tickets: 1 } });
  await removeWeb(env);
  const engine = await reconciled(env);
  env.repo.updateTicket('SHOP-1', { state: 'queued' }); // however it got there
  env.repo.log({ ticket: 'SHOP-1', actor: 'daemon', action: 'ticket.queue' });
  const runs = stagesRun(env.repo);
  await engine.tick(); // any operation ends with schedule()
  await engine.idle();
  expect(stagesRun(env.repo)).toEqual(runs);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(actions(env.repo).at(-1)).toBe('ticket.hold');
  await secondChangesNothing(env, engine);
});

test('a stage that would start an agent while a worktree is missing starts nothing; the recreate goes on from the store', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  const ask = env.repo.insertAsk({ ticket: 'SHOP-1', runId: null, type: 'approve', title: 'worktree for web is missing', body: '', options: [] });
  env.repo.log({ ticket: 'SHOP-1', actor: 'daemon', action: 'recover.ask', reason: `${ask.id}:web` });
  await env.engine.agentDone({ runId: run.id }, pass); // build passes; review would start
  await env.engine.idle();
  expect(stagesRun(env.repo).slice(-1)).toEqual(['build passed']);
  expect(env.repo.getTicket('SHOP-1')).toMatchObject({ state: 'waiting_human', stageId: 'build' });
  await answer(env.engine, env.repo, 'SHOP-1', 'approve');
  expect(stagesRun(env.repo).slice(-2)).toEqual(['build passed', 'review working']);
});

test('a missing-worktree ask can be answered on a failed ticket, which stays failed', async () => {
  const env = await atStage('SHOP-1', 'build');
  await removeWeb(env);
  const engine = await reconciled(env);
  env.repo.updateTicket('SHOP-1', { state: 'failed' });
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(env.repo.openAsks()).toEqual([]);
});

// ---- review round 2: the human's word is carried out, state first (ruling G) ----

/** At build with its stopped-stage ask answered `answer`; the daemon died before acting on it. */
async function stopAnswered(answer: string, round: number, paneClosed: boolean) {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { round });
  env.repo.updateTicket('SHOP-1', { state: 'waiting_human' });
  env.repo.log({ ticket: 'SHOP-1', actor: 'daemon', action: 'stage.stop', reason: 'no progress' });
  const ask = env.repo.insertAsk({ ticket: 'SHOP-1', runId: run.id, type: 'choice', title: 'build stopped: no progress', body: 'x', options: [...STOP_OPTIONS] });
  env.repo.answerAsk(ask.id, answer, null);
  env.repo.log({ ticket: 'SHOP-1', actor: 'human', action: 'ask.answer', reason: answer });
  if (paneClosed) env.herdr.killPane(run.paneId!);
  const runs = env.repo.runsFor('SHOP-1').length;
  const engine = await reconciled(env);
  expect(env.repo.runsFor('SHOP-1')).toHaveLength(runs); // nothing restarted
  expect(promptsTo(env.herdr, run.paneId!)).toEqual([]); // nobody nudged
  expect(env.repo.openAsks()).toEqual([]); // nothing asked again
  expect(recoverEntries(env.repo).map(e => `${e.action} ${e.reason}`)).toEqual([`recover.apply ask ${ask.id}: ${answer}`]);
  await secondChangesNothing(env, engine);
  return env;
}

test('probe E1: a stop answered cancel, cut short, pane there: the ticket is cancelled', async () => {
  const env = await stopAnswered('cancel', 3, false);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
});

test('probe E2: a stop answered cancel, cut short, pane closed, rounds left: cancelled, not restarted', async () => {
  const env = await stopAnswered('cancel', 1, true);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
});

test('probe E3: a stop answered take over, cut short, pane there: paused, not resumed', async () => {
  const env = await stopAnswered('take over', 3, false);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('paused');
});

test('probe E4: a stop answered cancel, cut short, pane closed, no rounds left: cancelled, not asked again', async () => {
  const env = await stopAnswered('cancel', 3, true);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
});

test('cancel writes its state before any cleanup; one cut short in the cleanup is only tidied on the next start', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  const states: string[] = [];
  const close = env.herdr.closePane.bind(env.herdr);
  env.herdr.closePane = async (paneId: string) => {
    states.push(env.repo.getTicket('SHOP-1')!.state);
    return close(paneId);
  };
  await env.engine.cancelTicket('SHOP-1');
  expect(states).toEqual(['cancelled']);
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  teardown();

  // The daemon died right after the store writes of a cancel: run ended, ticket cancelled, nothing cleaned.
  const cut = await atStage('SHOP-1', 'build');
  const r = liveRun(cut.repo);
  cut.repo.updateRun(r.id, { state: 'interrupted', endedAt: 0 });
  cut.repo.updateTicket('SHOP-1', { state: 'cancelled' });
  cut.repo.log({ ticket: 'SHOP-1', actor: 'human', action: 'ticket.cancel' });
  const runs = stagesRun(cut.repo);
  const engine = await reconciled(cut);
  expect(stagesRun(cut.repo)).toEqual(runs);
  expect(cut.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  expect(cut.herdr.calls).toContainEqual({ method: 'closePane', args: [r.paneId] });
  expect(cut.repo.worktreesFor('SHOP-1')).toEqual([]);
  expect(recoverEntries(cut.repo).map(e => e.action)).toEqual(['recover.close', 'recover.remove', 'recover.remove']);
  await secondChangesNothing(cut, engine);
});

test('a missing-worktree approve cut short is carried out on the next start, not asked again', async () => {
  const env = await atStage('SHOP-1', 'build');
  const web = await removeWeb(env);
  await reconciled(env);
  const ask = missingAsk(env.repo);
  env.repo.answerAsk(ask.id, 'approve', null); // the daemon died before recreating it
  env.repo.log({ ticket: 'SHOP-1', actor: 'human', action: 'ask.answer', reason: 'approve' });
  const engine = await reconciled(env);
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.herdr.calls.filter(c => c.method === 'createWorktree').at(-1)!.args).toEqual([env.repo.getTicket('SHOP-1')!.config!.repos.web, web.branch]);
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
  expect(feedbackOf(liveRun(env.repo))).toContain('The worktree for web was recreated.');
  expect(recoverEntries(env.repo).map(e => `${e.action} ${e.reason}`)).toContain(`recover.apply ask ${ask.id}: approve`);
  await secondChangesNothing(env, engine);
});

test('a missing-worktree reject cut short is carried out on the next start: the ticket is cancelled', async () => {
  const env = await atStage('SHOP-1', 'build');
  await removeWeb(env);
  await reconciled(env);
  const ask = missingAsk(env.repo);
  env.repo.answerAsk(ask.id, 'reject', null);
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  expect(env.repo.openAsks()).toEqual([]);
  await secondChangesNothing(env, engine);
});

// ---- review round 2: minors (ruling H) ----

test('pending feedback is gone before the launch is awaited, so a crash cannot pass it on twice', async () => {
  const env = await atStage('A', 'test', undefined, { limits: { max_active_tickets: 2 } });
  for (const key of ['B', 'C']) {
    await env.engine.addTicket({ project: 'shop', key, title: key, body: 'B' });
    await env.engine.startTicket(key);
  }
  await answer(env.engine, env.repo, 'A', 'fail', 'checkout breaks'); // parked at build with pending feedback
  const file = join(ticketDir('A'), 'pending-feedback.md');
  expect(existsSync(file)).toBe(true);
  const seen: boolean[] = [];
  const split = env.herdr.splitPane.bind(env.herdr);
  env.herdr.splitPane = async (paneId: string) => {
    seen.push(existsSync(file));
    return split(paneId);
  };
  await env.engine.raiseAsk({ runId: env.repo.runsFor('B').at(-1)!.id }, { type: 'question', title: 'q' }); // frees a slot
  await env.engine.idle();
  expect(seen).toEqual([false]);
  expect(feedbackOf(env.repo.runsFor('A').at(-1)!)).toBe('checkout breaks\n');
});

test('tidying an ended ticket leaves alone a pane id that now belongs to another workspace', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { state: 'rejected' });
  env.repo.updateTicket('SHOP-1', { state: 'done' });
  const snapshot = env.herdr.snapshot.bind(env.herdr);
  env.herdr.snapshot = async () => (await snapshot()).map(p => (p.paneId === run.paneId ? { ...p, workspaceId: 'w-someone-else' } : p));
  const engine = await reconciled(env);
  expect(env.herdr.calls.some(c => c.method === 'closePane' && c.args[0] === run.paneId)).toBe(false);
  expect(recoverEntries(env.repo)).toEqual([]);
  await secondChangesNothing(env, engine);
});

test('a human-stage pass cut short is applied: the stage passes and the ticket advances', async () => {
  const env = await atStage('SHOP-1', 'test');
  env.repo.answerAsk(openAsk(env.repo, 'SHOP-1').id, 'pass', null);
  const engine = await reconciled(env);
  expect(stagesRun(env.repo).slice(-2)).toEqual(['test passed', 'pr working']);
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.apply']);
  await secondChangesNothing(env, engine);
});

test('a recover.stop whose ask was never stored ends with exactly one stopped-stage ask after two starts', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { round: 3 });
  env.herdr.killPane(run.paneId!);
  env.repo.updateTicket('SHOP-1', { state: 'waiting_human' });
  env.repo.log({ ticket: 'SHOP-1', actor: 'daemon', action: 'recover.stop', reason: 'gone' });
  await reconciled(env);
  const engine = await reconciled(env);
  expect(env.repo.openAsks()).toEqual([expect.objectContaining({ runId: run.id, title: 'build stopped: interrupted', options: [...STOP_OPTIONS] })]);
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.stop', 'recover.reask']);
  await secondChangesNothing(env, engine);
  await answer(engine, env.repo, 'SHOP-1', 'more rounds'); // the pane is gone: the stage starts again
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', n: run.n + 1 });
});

// ---- review round 3: move waits for the worktree; failed tickets are asked too (rulings I, J) ----

/** Moving is refused while `repoName`'s worktree is asked about; after approving it the move works. */
async function moveRefusedThenWorks(repoName: string) {
  const env = await atStage('SHOP-1', 'build');
  const wt = env.repo.worktreesFor('SHOP-1').find(w => w.repo === repoName)!;
  await env.herdr.removeWorktree(wt.workspaceId);
  const engine = await reconciled(env);
  const ask = missingAsk(env.repo);
  const runs = stagesRun(env.repo);
  await expect(engine.moveTicket('SHOP-1', 'build')).rejects.toMatchObject({
    code: 'bad_state', message: 'answer the missing worktree ask for SHOP-1 first',
  });
  await engine.idle();
  expect(stagesRun(env.repo)).toEqual(runs); // no agent started
  expect(actions(env.repo)).not.toContain('stage.fail');
  expect(env.repo.getAsk(ask.id)!.state).toBe('open');
  await secondChangesNothing(env, engine);
  await engine.answerAsk(ask.id, { answer: 'approve' }); // still answerable
  await engine.idle();
  await engine.moveTicket('SHOP-1', 'review');
  await engine.idle();
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'review', state: 'working' });
  await secondChangesNothing(env, engine);
  return env;
}

test('probe P1a: move with web missing is refused until the worktree is recreated', () => moveRefusedThenWorks('web'));

test('probe P1b: move with api (the first repo) missing is refused, nothing fails', async () => {
  const env = await moveRefusedThenWorks('api');
  const api = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!;
  expect(env.herdr.calls.filter(c => c.method === 'splitPane').at(-1)!.args).toEqual([api.rootPaneId]);
});

test('probe P1c: with api missing, restarts and repeated moves never fail the ticket or lose the ask', async () => {
  const env = await atStage('SHOP-1', 'build');
  const api = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!;
  await env.herdr.removeWorktree(api.workspaceId);
  let engine = await reconciled(env);
  for (let i = 0; i < 2; i++) {
    await expect(engine.moveTicket('SHOP-1', 'build')).rejects.toMatchObject({ code: 'bad_state' });
    engine = await reconciled(env);
    expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
    expect(env.repo.openAsks().map(a => a.title)).toEqual(['worktree for api is missing']);
  }
  await secondChangesNothing(env, engine);
});

test('a failed ticket whose worktree vanished gets the ask, stays failed, and can be moved after the recreate', async () => {
  const env = await atStage('SHOP-1', 'build');
  const api = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!;
  await env.herdr.removeWorktree(api.workspaceId);
  env.repo.updateRun(liveRun(env.repo).id, { state: 'failed', endedAt: 0 });
  env.repo.updateTicket('SHOP-1', { state: 'failed' }); // it failed because the worktree vanished
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(missingAsk(env.repo).title).toBe('worktree for api is missing');
  await secondChangesNothing(env, engine);
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('failed');
  await engine.moveTicket('SHOP-1', 'build');
  await engine.idle();
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
  await secondChangesNothing(env, engine);
});

// ---- review round 3: stored answers are matched to the right stop and the right ask (minors) ----

test('probe P2: a take over carried out, resumed, then a new stop with no ask: the new stop is asked, not paused again', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateTicket('SHOP-1', { state: 'waiting_human' });
  env.repo.log({ ticket: 'SHOP-1', actor: 'daemon', action: 'stage.stop', reason: 'no progress' });
  const first = env.repo.insertAsk({ ticket: 'SHOP-1', runId: run.id, type: 'choice', title: 'build stopped: no progress', body: 'x', options: [...STOP_OPTIONS] });
  await env.engine.answerAsk(first.id, { answer: 'take over' });
  await env.engine.resumeTicket('SHOP-1');
  await env.engine.idle();
  env.repo.updateTicket('SHOP-1', { state: 'waiting_human' }); // the same run stops again; died before its ask
  env.repo.log({ ticket: 'SHOP-1', actor: 'daemon', action: 'stage.stop', reason: 'timed out' });
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(openAsk(env.repo, 'SHOP-1')).toMatchObject({ runId: run.id, title: 'build stopped: timed out' });
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.reask']);
  await secondChangesNothing(env, engine);
});

test('probe P3: a stop answered cancel, cut short after its run ended: cancelled, not restarted', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateTicket('SHOP-1', { state: 'waiting_human' });
  env.repo.log({ ticket: 'SHOP-1', actor: 'daemon', action: 'stage.stop', reason: 'no progress' });
  const ask = env.repo.insertAsk({ ticket: 'SHOP-1', runId: run.id, type: 'choice', title: 'build stopped: no progress', body: 'x', options: [...STOP_OPTIONS] });
  env.repo.answerAsk(ask.id, 'cancel', null);
  env.repo.updateRun(run.id, { state: 'interrupted', endedAt: 0 }); // the cancel ended the run, then died
  const runs = stagesRun(env.repo);
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  expect(stagesRun(env.repo)).toEqual(runs);
  expect(recoverEntries(env.repo).map(e => `${e.action} ${e.reason}`)[0]).toBe(`recover.apply ask ${ask.id}: cancel`);
  await secondChangesNothing(env, engine);
});

test('probe P4: a failed ticket\'s reject cut short is carried out, and never after the human has moved it', async () => {
  const env = await atStage('SHOP-1', 'build');
  await removeWeb(env);
  await reconciled(env);
  env.repo.updateTicket('SHOP-1', { state: 'failed' });
  env.repo.answerAsk(missingAsk(env.repo).id, 'reject', null); // died before the cancel
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  await secondChangesNothing(env, engine);
  teardown();

  // The same reject, but the human moved the ticket since: the move wins.
  const moved = await atStage('SHOP-1', 'build');
  await removeWeb(moved);
  await reconciled(moved);
  const ask = missingAsk(moved.repo);
  await moved.engine.answerAsk(ask.id, { answer: 'approve' }); // recreated
  await moved.engine.idle();
  moved.repo.answerAsk(ask.id, 'reject', null); // an old reject on record for the same repo
  await moved.engine.moveTicket('SHOP-1', 'build');
  await moved.engine.idle();
  const next = await reconciled(moved);
  expect(moved.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(liveRun(moved.repo)).toMatchObject({ stageId: 'build', state: 'working' });
  await secondChangesNothing(moved, next);
});
