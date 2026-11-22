import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../../src/engine/engine';
import { HerdrError } from '../../src/herdr/driver';
import type { MockHerdr } from '../../src/herdr/mock';
import { ticketDir } from '../../src/paths';
import { FakePr } from '../../src/pr/fake';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, blockRunDir, checks, clockAt, fakeGit, feedbackPath, liveRun, openAsk, runDirOf, setup, teardown, writeDefaultScope } from './helpers';

afterEach(teardown);

interface Env { engine: Engine; repo: Repo; herdr: MockHerdr; clock: ReturnType<typeof clockAt> }

const feedbackOf = (env: Env) => readFileSync(feedbackPath(liveRun(env.repo)), 'utf8');

async function done(env: Env, status: 'pass' | 'reject', summary = 'ok') {
  const run = liveRun(env.repo);
  if (run.stageId === 'spec') writeDefaultScope(run);
  await env.engine.agentDone({ runId: run.id }, { status, summary });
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
  repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: fakeGit(env.repo),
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

// ---- fix round 1: a stage that cannot start fails the ticket, never leaves it active without a run ----

const failEntries = (repo: Repo) => repo.logFor('S-1').filter(e => e.action === 'stage.fail' || e.action === 'ticket.fail');
const illegal = (repo: Repo) => repo.logFor('S-1').filter(e => (e.reason ?? '').includes('illegal_transition'));
const nn = (n: number, stageId: string) => `${String(n).padStart(2, '0')}-${stageId}`;

test('more rounds whose stage cannot start fails the ticket with the cause; the answer is applied once', async () => {
  const env = await stoppedReview();
  const { repo, engine } = env;
  const ask = openAsk(repo, 'S-1');
  const n = repo.runsFor('S-1').length + 1;
  blockRunDir('S-1', n, 'build');
  await engine.answerAsk(ask.id, { answer: 'more rounds' }); // resolves
  await engine.idle();
  expect(repo.getTicket('S-1')!.state).toBe('failed');
  expect(repo.runsFor('S-1')).toHaveLength(n - 1);
  expect(failEntries(repo).map(e => e.action)).toEqual(['stage.fail']);
  expect(failEntries(repo)[0]!.reason).toContain(nn(n, 'build'));
  expect(openAsk(repo, 'S-1')).toMatchObject({ kind: 'failed', body: expect.stringContaining(nn(n, 'build')) });
  expect(applies(repo, ask.id)).toBe(1);
  expect(illegal(repo)).toEqual([]);
});

test('retry whose stage cannot start fails the ticket again with the cause and a new ask; the answer is applied once', async () => {
  const env = await failedAtLaunch();
  const { repo, engine } = env;
  const first = openAsk(repo, 'S-1');
  blockRunDir('S-1', 2, 'intake');
  await engine.answerAsk(first.id, { answer: 'retry' }); // resolves
  await engine.idle();
  expect(repo.getTicket('S-1')!.state).toBe('failed');
  expect(repo.runsFor('S-1')).toHaveLength(1);
  expect(failEntries(repo).at(-1)).toMatchObject({ action: 'stage.fail', reason: expect.stringContaining(nn(2, 'intake')) });
  const again = openAsk(repo, 'S-1');
  expect(again).toMatchObject({ kind: 'failed', body: expect.stringContaining(nn(2, 'intake')) });
  expect(again.id).not.toBe(first.id);
  expect(applies(repo, first.id)).toBe(1);
  expect(illegal(repo)).toEqual([]);
});

test('a reject-limit stop whose feedback cannot be kept fails the ticket, the reject kept as recorded', async () => {
  const env = await atStage('S-1', 'review');
  const { repo } = env;
  await rejects(env, 2);
  await done(env, 'pass'); // build, back to review
  mkdirSync(join(ticketDir('S-1'), 'pending-feedback.md')); // the pending feedback file cannot be written
  const run = liveRun(repo);
  await env.engine.agentDone({ runId: run.id }, { status: 'reject', summary: 'reject 3' }); // resolves
  await env.engine.idle();
  expect(repo.getRun(run.id)!.state).toBe('rejected');
  expect(repo.getTicket('S-1')!.state).toBe('failed');
  expect(repo.liveRuns()).toEqual([]);
  expect(failEntries(repo).map(e => e.action)).toEqual(['stage.fail']);
  expect(failEntries(repo)[0]!.reason).toContain('pending-feedback.md');
  expect(openAsk(repo, 'S-1').kind).toBe('failed');
  expect(repo.asksForTicket('S-1').some(a => a.kind === 'reject_limit')).toBe(false);
  expect(illegal(repo)).toEqual([]);
});

test('while a reconcile after a herdr reconnect is still due, a stage that needs an agent parks instead of starting', async () => {
  const env = await atStage('S-1', 'review');
  const { repo, engine, herdr } = env;
  await engine.reconcile(); // the daemon's start
  const snapshot = herdr.snapshot.bind(herdr);
  let down = true;
  herdr.snapshot = async () => {
    if (down) throw new HerdrError('failed', 'herdr is down');
    return snapshot();
  };
  await engine.reconcile('reconnect');
  const splits = herdr.calls.filter(c => c.method === 'splitPane').length;
  const runs = repo.runsFor('S-1').length;
  await done(env, 'reject', 'not yet');
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'queued', stageId: 'build' });
  expect(repo.runsFor('S-1')).toHaveLength(runs);
  await engine.tick();
  await engine.idle();
  expect(repo.getTicket('S-1')!.state).toBe('queued'); // still due: the scheduler waits
  expect(herdr.calls.filter(c => c.method === 'splitPane').length).toBe(splits);
  down = false;
  await engine.tick();
  await engine.idle();
  expect(repo.getTicket('S-1')!.state).toBe('active');
  expect(liveRun(repo)).toMatchObject({ stageId: 'build', state: 'working' });
  expect(feedbackOf(env)).toBe('not yet\n');
});

test('a take over stored but not applied before a crash pauses the ticket once at start', async () => {
  const env = await stoppedReview();
  const { repo } = env;
  const ask = openAsk(repo, 'S-1');
  repo.answerAsk(ask.id, 'take over', null);
  const engine = restarted(env);
  await engine.reconcile();
  await engine.idle();
  await engine.reconcile();
  await engine.idle();
  expect(repo.getTicket('S-1')!.state).toBe('paused');
  expect(repo.liveRuns()).toEqual([]);
  expect(applies(repo, ask.id)).toBe(1);
  expect(repo.logFor('S-1').filter(e => e.action === 'recover.apply')).toHaveLength(1);
});

test('an answer stored for a ticket that ended before the restart is only marked applied', async () => {
  const env = await failedAtLaunch();
  const { repo } = env;
  const ask = openAsk(repo, 'S-1');
  repo.answerAsk(ask.id, 'retry', null);
  repo.setTicketState('S-1', 'cancelled'); // ended by other means before the answer was carried out
  const runs = repo.runsFor('S-1').length;
  const engine = restarted(env);
  await engine.reconcile();
  await engine.idle();
  expect(repo.getTicket('S-1')!.state).toBe('cancelled');
  expect(repo.runsFor('S-1')).toHaveLength(runs);
  expect(repo.getAsk(ask.id)!.appliedAt).not.toBeNull();
  expect(applies(repo, ask.id)).toBe(1);
  expect(repo.logFor('S-1').filter(e => e.action === 'recover.apply')).toEqual([]);
});

// ---- Task 5 review items ----

const pendingFile = () => join(ticketDir('S-1'), 'pending-feedback.md');

test('more rounds reads the pending feedback before the ticket changes: if that throws, nothing has changed and recovery applies it later', async () => {
  const env = await stoppedReview();
  const { repo } = env;
  const ask = openAsk(repo, 'S-1');
  rmSync(pendingFile());
  mkdirSync(join(pendingFile(), 'x'), { recursive: true }); // neither feedback nor removable while the folder is read-only
  chmodSync(ticketDir('S-1'), 0o500);
  try {
    await expect(env.engine.answerAsk(ask.id, { answer: 'more rounds' })).rejects.toThrow();
    await env.engine.idle();
    expect(repo.getTicket('S-1')).toMatchObject({ state: 'waiting_human', stageId: 'build' });
    expect(repo.liveRuns()).toEqual([]);
    expect(repo.getAsk(ask.id)!.appliedAt).toBeNull();
  } finally {
    chmodSync(ticketDir('S-1'), 0o700);
  }
  const next = restarted(env);
  await next.reconcile();
  await next.idle();
  expect(repo.getTicket('S-1')!.state).toBe('active');
  expect(liveRun(repo).stageId).toBe('build');
  expect(repo.getAsk(ask.id)!.appliedAt).not.toBeNull();
  expect(existsSync(pendingFile())).toBe(false);
});

test('a directory in place of the pending feedback is no feedback: more rounds starts the target without it', async () => {
  const env = await stoppedReview();
  rmSync(pendingFile());
  mkdirSync(join(pendingFile(), 'x'), { recursive: true });
  await answer(env.engine, env.repo, 'S-1', 'more rounds');
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(liveRun(env.repo).stageId).toBe('build');
  expect(existsSync(feedbackPath(liveRun(env.repo)))).toBe(false);
  expect(existsSync(pendingFile())).toBe(false);
});

test('recovery that cannot continue a ticket fails it instead of leaving it active without a run', async () => {
  const env = await atStage('S-1', 'build');
  const run = liveRun(env.repo);
  env.repo.setRunState(run.id, 'interrupted', { endedAt: 0 });
  mkdirSync(feedbackPath(run), { recursive: true }); // its feedback cannot be read back: continuing throws
  const next = restarted(env);
  await next.reconcile();
  await next.idle();
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(env.repo.liveRuns()).toEqual([]);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'failed', body: expect.stringContaining('EISDIR') });
});

test('retry on a failed ticket is applied even with a directory in place of the pending feedback', async () => {
  const env = await failedAtLaunch();
  const { repo } = env;
  const ask = openAsk(repo, 'S-1');
  mkdirSync(join(pendingFile(), 'x'), { recursive: true });
  await answer(env.engine, repo, 'S-1', 'retry');
  expect(repo.getAsk(ask.id)!.appliedAt).not.toBeNull();
  expect(repo.getTicket('S-1')!.state).toBe('active');
  expect(liveRun(repo)).toMatchObject({ stageId: 'intake', state: 'working' });
  expect(existsSync(pendingFile())).toBe(false);
  expect(repo.openAsks()).toEqual([]);
});

test('a move whose pending feedback cannot be removed changes nothing: the run still works', async () => {
  const env = await atStage('S-1', 'build');
  const run = liveRun(env.repo);
  mkdirSync(join(pendingFile(), 'x'), { recursive: true });
  chmodSync(ticketDir('S-1'), 0o500);
  try {
    await expect(env.engine.moveTicket('S-1', 'spec')).rejects.toThrow();
  } finally {
    chmodSync(ticketDir('S-1'), 0o700);
  }
  expect(env.repo.getRun(run.id)!.state).toBe('working');
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'build' });
});

test('pending feedback too large to read, or not a file, is dropped and logged', async () => {
  const env = await stoppedReview();
  writeFileSync(pendingFile(), `stage: build\n${'x'.repeat(8 * 1024 * 1024)}`);
  await answer(env.engine, env.repo, 'S-1', 'more rounds');
  expect(liveRun(env.repo).stageId).toBe('build');
  expect(existsSync(feedbackPath(liveRun(env.repo)))).toBe(false);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'feedback.drop')).toEqual([
    expect.objectContaining({ actor: 'daemon', reason: `${pendingFile()} is not a regular file of at most 8 MiB` }),
  ]);
});
