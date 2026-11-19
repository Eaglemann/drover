import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../../src/engine/engine';
import type { MockHerdr } from '../../src/herdr/mock';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, checks, clockAt, fakeGit, liveRun, openAsk, runDirOf, setup, teardown } from './helpers';

afterEach(teardown);

interface Env { engine: Engine; repo: Repo; herdr: MockHerdr; clock: ReturnType<typeof clockAt> }

const feedbackOf = (env: Env) => readFileSync(join(runDirOf(liveRun(env.repo)), 'feedback.md'), 'utf8');

async function done(env: Env, status: 'pass' | 'reject', summary = 'ok') {
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status, summary });
  await env.engine.idle();
}

/** At review: the reviewer rejects `n` times, build passing in between; ends after the last reject. */
async function rejects(env: Env, n: number, from = 1) {
  for (let i = from; i < from + n; i++) {
    if (i > from) await done(env, 'pass'); // build, back to review
    await done(env, 'reject', `reject ${i}`);
  }
}

/** S-1 at review, rejected three times: the reject-limit ask is open. */
async function stoppedReview() {
  const env = await atStage('S-1', 'review');
  await rejects(env, 3);
  return env;
}

/** S-1 failed launching its first stage: its failed ask is open. */
async function failedAtLaunch() {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'Ticket S-1', body: 'Body' });
  env.herdr.failNext('splitPane');
  await env.engine.startTicket('S-1');
  await env.engine.idle();
  return env;
}

const restarted = (env: Env) => new Engine({
  repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: id => `fake --run ${id}`, git: fakeGit(env.repo),
});
const applies = (repo: Repo, askId: number) => repo.logFor('S-1').filter(e => e.action === 'ask.apply' && e.reason === String(askId)).length;

test('the third reject of review stops the ticket', async () => {
  const { repo } = await stoppedReview();
  const ask = openAsk(repo, 'S-1');
  expect(ask).toMatchObject({
    kind: 'reject_limit', type: 'choice', title: 'review stopped: rejected 3 times', body: 'reject 3',
    options: ['more rounds', 'take over', 'cancel'],
  });
  expect(repo.getRun(ask.runId!)).toMatchObject({ stageId: 'review', state: 'rejected', summary: 'reject 3' });
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'waiting_human', stageId: 'build' });
  expect(repo.liveRuns().length).toBe(0);
});

test('more rounds starts the target with the summary and counts from zero', async () => {
  const env = await stoppedReview();
  const { repo } = env;
  const first = openAsk(repo, 'S-1');
  await answer(env.engine, repo, 'S-1', 'more rounds');
  expect(repo.getTicket('S-1')!.state).toBe('active');
  expect(liveRun(repo).stageId).toBe('build');
  expect(feedbackOf(env)).toBe('reject 3\n');
  expect(repo.getAsk(first.id)!.appliedAt).not.toBeNull();
  await done(env, 'pass');
  await rejects(env, 2, 4);
  expect(repo.openAsks()).toEqual([]);
  expect(repo.getTicket('S-1')!.state).toBe('active');
  await done(env, 'pass');
  await done(env, 'reject', 'reject 6');
  expect(openAsk(repo, 'S-1')).toMatchObject({ kind: 'reject_limit', title: 'review stopped: rejected 3 times', body: 'reject 6' });
});

test('take over pauses; resume starts the target stage', async () => {
  const env = await stoppedReview();
  const { repo, engine } = env;
  const ask = openAsk(repo, 'S-1');
  await answer(engine, repo, 'S-1', 'take over');
  expect(repo.getTicket('S-1')!.state).toBe('paused');
  expect(repo.getAsk(ask.id)!.appliedAt).not.toBeNull();
  expect(repo.liveRuns()).toEqual([]);
  await engine.resumeTicket('S-1');
  await engine.idle();
  expect(repo.getTicket('S-1')!.state).toBe('active');
  expect(liveRun(repo).stageId).toBe('build');
  expect(feedbackOf(env)).toBe('reject 3\n');
});

test('cancel cancels', async () => {
  const env = await stoppedReview();
  await answer(env.engine, env.repo, 'S-1', 'cancel');
  expect(env.repo.getTicket('S-1')!.state).toBe('cancelled');
});

test('a ticket paused by hand while the reject-limit ask is open waits on it again at resume', async () => {
  const { repo, engine } = await stoppedReview();
  await engine.pauseTicket('S-1');
  await engine.resumeTicket('S-1');
  await engine.idle();
  expect(repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(openAsk(repo, 'S-1').kind).toBe('reject_limit');
  expect(repo.liveRuns()).toEqual([]);
});

test('ticket move supersedes the reject-limit ask', async () => {
  const { repo, engine } = await stoppedReview();
  const ask = openAsk(repo, 'S-1');
  await engine.moveTicket('S-1', 'review');
  await engine.idle();
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'superseded' });
  expect(liveRun(repo).stageId).toBe('review');
});

test('a gate reject is not counted', async () => {
  const env = await atStage('S-1', 'spec');
  for (let i = 0; i < 4; i++) {
    await done(env, 'pass');
    await answer(env.engine, env.repo, 'S-1', 'reject', `not yet ${i}`);
  }
  expect(env.repo.asksForTicket('S-1').some(a => a.kind === 'reject_limit')).toBe(false);
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(liveRun(env.repo).stageId).toBe('spec');
});

test('a failed ticket raises one choice ask', async () => {
  const { repo } = await failedAtLaunch();
  expect(repo.getTicket('S-1')!.state).toBe('failed');
  const ask = openAsk(repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'failed', type: 'choice', runId: null, title: 'S-1 failed', options: ['retry', 'cancel'] });
  expect(ask.body).toContain('splitPane failed (injected)');
  expect(repo.openAsks().length).toBe(1);
});

test('retry restarts the current stage', async () => {
  const env = await failedAtLaunch();
  const { repo } = env;
  const ask = openAsk(repo, 'S-1');
  await answer(env.engine, repo, 'S-1', 'retry');
  expect(repo.getTicket('S-1')!.state).toBe('active');
  expect(repo.runsFor('S-1').map(r => `${r.stageId} ${r.state}`)).toEqual(['intake failed', 'intake working']);
  expect(repo.getAsk(ask.id)!.appliedAt).not.toBeNull();
  expect(repo.openAsks()).toEqual([]);
});

test('retry while a worktree is missing is refused', async () => {
  const env = await failedAtLaunch();
  const { repo, engine } = env;
  repo.insertAsk({ ticket: 'S-1', runId: null, type: 'approve', title: 'worktree for web is missing', body: '', options: [], kind: 'missing_worktree', subject: 'web' });
  const ask = repo.asksForTicket('S-1').find(a => a.kind === 'failed')!;
  await expect(engine.answerAsk(ask.id, { answer: 'retry' })).rejects.toMatchObject({
    code: 'bad_state', message: 'answer the missing worktree ask for S-1 first',
  });
  expect(repo.getAsk(ask.id)!.state).toBe('open');
});

test('cancel on the failed ask cancels the ticket', async () => {
  const env = await failedAtLaunch();
  await answer(env.engine, env.repo, 'S-1', 'cancel');
  expect(env.repo.getTicket('S-1')!.state).toBe('cancelled');
});

test('a second failure while the ask is open raises no second ask', async () => {
  const env = await setup();
  const { repo, engine, herdr } = env;
  await engine.addTicket({ project: 'shop', key: 'S-1', title: 'Ticket S-1', body: 'Body' });
  herdr.failNext('createWorktree');
  await engine.startTicket('S-1');
  await engine.idle();
  expect(repo.getTicket('S-1')!.state).toBe('failed');
  herdr.failNext('createWorktree');
  await expect(engine.moveTicket('S-1', 'intake')).rejects.toMatchObject({ code: 'herdr_failed' });
  expect(repo.getTicket('S-1')!.state).toBe('failed');
  expect(repo.asksForTicket('S-1').filter(a => a.kind === 'failed')).toHaveLength(1);
  expect(repo.logFor('S-1').filter(e => e.action === 'ticket.fail')).toHaveLength(2);
});

test('a retry that fails again raises a new ask and the answer is over', async () => {
  const env = await setup();
  const { repo, engine, herdr } = env;
  await engine.addTicket({ project: 'shop', key: 'S-1', title: 'Ticket S-1', body: 'Body' });
  herdr.failNext('createWorktree');
  await engine.startTicket('S-1');
  await engine.idle();
  const first = openAsk(repo, 'S-1');
  herdr.failNext('createWorktree');
  await expect(engine.answerAsk(first.id, { answer: 'retry' })).rejects.toMatchObject({ code: 'herdr_failed' });
  expect(repo.getTicket('S-1')!.state).toBe('failed');
  expect(repo.getAsk(first.id)!.appliedAt).not.toBeNull();
  expect(openAsk(repo, 'S-1')).toMatchObject({ kind: 'failed', title: 'S-1 failed' });
  expect(openAsk(repo, 'S-1').id).not.toBe(first.id);
});

test('ticket move supersedes the failed ask', async () => {
  const env = await failedAtLaunch();
  const { repo, engine } = env;
  const ask = openAsk(repo, 'S-1');
  await engine.moveTicket('S-1', 'intake');
  await engine.idle();
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'superseded' });
  expect(repo.getTicket('S-1')!.state).toBe('active');
  expect(repo.openAsks()).toEqual([]);
});

test.each(['reject_limit', 'failed'])('a %s answer stored but not applied before a crash is applied once at start', async kind => {
  const env = kind === 'reject_limit' ? await stoppedReview() : await failedAtLaunch();
  const { repo } = env;
  const ask = openAsk(repo, 'S-1');
  expect(ask.kind).toBe(kind as typeof ask.kind);
  const runs = repo.runsFor('S-1').length;
  repo.answerAsk(ask.id, kind === 'reject_limit' ? 'more rounds' : 'retry', null);
  const engine = restarted(env);
  await engine.reconcile();
  await engine.idle();
  await engine.reconcile();
  await engine.idle();
  expect(repo.runsFor('S-1').length).toBe(runs + 1);
  expect(liveRun(repo)).toMatchObject({ stageId: kind === 'reject_limit' ? 'build' : 'intake', state: 'working' });
  expect(repo.getTicket('S-1')!.state).toBe('active');
  expect(repo.getAsk(ask.id)!.appliedAt).not.toBeNull();
  expect(applies(repo, ask.id)).toBe(1);
  expect(repo.logFor('S-1').filter(e => e.action === 'recover.apply')).toHaveLength(1);
  expect(repo.logFor('S-1').some(e => e.action === 'recover.nudge')).toBe(false);
});
