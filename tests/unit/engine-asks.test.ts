import { afterEach, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliPath } from '../../src/agents/channel';
import type { CheckRunner } from '../../src/engine/check';
import { answer as answerAsk } from '../../src/engine/asks';
import { Engine } from '../../src/engine/engine';
import { accept, setAuto } from '../../src/engine/proposals';
import { BAD_WHY, WHY_REQUIRED } from '../../src/engine/why';
import type { MockHerdr } from '../../src/herdr/mock';
import { FakePr } from '../../src/pr/fake';
import type { Repo } from '../../src/store/repo';
import type { Proposal, StageRun } from '../../src/types';
import { answer, atStage, checks, edited, type FakeGit, fakeGit, feedbackPath, liveRun, openAsk, resultPath, runDirOf, setup, teardown, withSupervisor } from './helpers';

afterEach(teardown);

const MIN = 60_000;
const pass = { status: 'pass', summary: 'built it' } as const;
const NUDGE_61 = (id: number) => `You have been working for 61 minutes. If you are finished, run ${cliPath(id)} done. If you are stuck, run ${cliPath(id)} ask.`;
const actions = (repo: Repo, key = 'SHOP-1') => repo.logFor(key).map(e => e.action);
const closed = (herdr: MockHerdr, paneId: string) => herdr.calls.some(c => c.method === 'closePane' && c.args[0] === paneId);
const splits = (herdr: MockHerdr) => herdr.calls.filter(c => c.method === 'splitPane').length;
/** What an answer to the run's latest answered ask is delivered as. */
const answered = (repo: Repo, runId: number, text: string) => `Your ask ${repo.lastAnsweredAsk(runId)!.id} was answered: ${text}`;
const feedbackOf = (run: StageRun) => readFileSync(feedbackPath(run), 'utf8');

async function done(engine: Engine, runId: number, r: { status: 'pass' | 'reject'; summary: string } = pass) {
  await engine.agentDone({ runId }, r);
  await engine.idle();
}
async function tick(engine: Engine) {
  await engine.tick();
  await engine.idle();
}
async function until(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await Bun.sleep(1);
  expect(cond()).toBe(true);
}

/** At build with a check that fails `fails` times in api; three failures stop the stage for rounds. */
async function stoppedAtBuild(fails = ['x', 'y', 'z']) {
  const env = await atStage('SHOP-1', 'build', checks(fails.map(f => `fail:${f}`)));
  const run = liveRun(env.repo);
  for (let i = 0; i < 3; i++) {
    edited(env, 'SHOP-1');
    await done(env.engine, run.id);
  }
  expect(openAsk(env.repo, 'SHOP-1').title).toBe('build stopped: rounds used up');
  return { ...env, run };
}

/** A runner whose first call waits until `release()` or until it is killed (it then fails, as a killed command does); every other call passes. */
function blockedFirst() {
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  const calls: string[] = [];
  const kills: string[] = [];
  const runner: CheckRunner = (_command, cwd) => {
    calls.push(cwd);
    if (calls.length !== 1) return { result: Promise.resolve({ code: 0, output: '', timedOut: false }), kill() {} };
    let killed = false;
    return {
      result: gate.then(() => (killed ? { code: -1, output: 'killed', timedOut: false } : { code: 0, output: '', timedOut: false })),
      kill() {
        killed = true;
        kills.push(cwd);
        release();
      },
    };
  };
  return { runner, calls, kills, release };
}

// ---- agent asks ----

test('agent ask returns at once and parks the ticket', async () => {
  const { engine, repo } = await atStage('SHOP-1', 'build');
  const ask = await engine.raiseAsk({ runId: liveRun(repo).id }, { type: 'question', title: 'Which queue?' });
  expect(ask.state).toBe('open'); expect(repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(repo.openAsks()).toEqual([expect.objectContaining({ id: ask.id, ticket: 'SHOP-1', runId: liveRun(repo).id, type: 'question', body: '', options: [] })]);
  expect(liveRun(repo).state).toBe('working');
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'ask.raise', actor: 'persona:minimalist' });
});

test('prompts to a fake persona carry fake: true; prompts to a claude persona carry no options', async () => {
  const prompts = (herdr: MockHerdr, paneId: string) => herdr.calls.filter(c => c.method === 'prompt' && c.args[0] === paneId).map(c => c.args);
  const fake = await atStage('SHOP-1', 'build');
  const run = liveRun(fake.repo);
  const ask = await fake.engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  await fake.engine.answerAsk(ask.id, { answer: 'jobs' });
  expect(prompts(fake.herdr, run.paneId!)).toEqual([[run.paneId, `Your ask ${ask.id} was answered: jobs`, { fake: true }]]);
  teardown();

  const real = await setup();
  writeFileSync(`${real.projectRoot}/personas/planner.md`, '---\nagent: claude\ncan: [read_code]\n---\nYou plan.\n');
  await real.engine.addTicket({ project: 'shop', key: 'SHOP-2', title: 'T', body: 'B' });
  await real.engine.startTicket('SHOP-2');
  const claude = liveRun(real.repo);
  const ask2 = await real.engine.raiseAsk({ runId: claude.id }, { type: 'question', title: 'Which queue?' });
  await real.engine.answerAsk(ask2.id, { answer: 'jobs' });
  const calls = prompts(real.herdr, claude.paneId!);
  expect(calls).toHaveLength(2); // the launch prompt, then the answer
  for (const args of calls) expect(args).toHaveLength(2);
  expect(calls[1]).toEqual([claude.paneId, `Your ask ${ask2.id} was answered: jobs`]);
});

test('answer is delivered to the pane', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  const ask = await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?', body: 'Two queues exist.' });
  await engine.answerAsk(ask.id, { answer: 'the job queue', note: 'see ADR 4' });
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(`Your ask ${ask.id} was answered: the job queue\nNote: see ADR 4`);
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'build' });
  expect(liveRun(repo)).toMatchObject({ id: run.id, state: 'working' });
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'the job queue', note: 'see ADR 4' });
  expect(repo.logFor('SHOP-1').findLast(e => e.action === 'ask.answer')).toMatchObject({ actor: 'human', reason: 'the job queue', source: 'see ADR 4' });
});

test("an agent's own approve ask is answered on its pane, not as a gate", async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  const ask = await engine.raiseAsk({ runId: run.id }, { type: 'approve', title: 'Drop the old table?' });
  await engine.answerAsk(ask.id, { answer: 'reject' });
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(`Your ask ${ask.id} was answered: reject`);
  expect(repo.getRun(run.id)!.state).toBe('working');
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'build' });
});

test('choice needs 2 to 4 options and the answer must be one of them', async () => {
  const { engine, repo } = await atStage('SHOP-1', 'build');
  const ref = { runId: liveRun(repo).id };
  for (const options of [[], ['a'], ['a', 'b', 'c', 'd', 'e']]) {
    await expect(engine.raiseAsk(ref, { type: 'choice', title: 'Pick', options })).rejects.toMatchObject({ code: 'bad_ask' });
  }
  expect(repo.openAsks()).toEqual([]);
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  const ask = await engine.raiseAsk(ref, { type: 'choice', title: 'Cache where?', options: ['redis', 'in-process'] });
  await expect(engine.answerAsk(ask.id, { answer: 'memcached' })).rejects.toMatchObject({ code: 'bad_answer' });
  expect(repo.getAsk(ask.id)!.state).toBe('open');
  await engine.answerAsk(ask.id, { answer: 'in-process' });
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'in-process' });
});

test('an agent cannot offer the stopped-stage options', async () => {
  const { engine, repo } = await atStage('SHOP-1', 'build');
  const ref = { runId: liveRun(repo).id };
  for (const options of [['more rounds', 'take over', 'cancel'], ['go on', ' Cancel ']]) {
    await expect(engine.raiseAsk(ref, { type: 'choice', title: 'Stop?', options })).rejects.toMatchObject({ code: 'bad_ask' });
  }
  expect(repo.openAsks()).toEqual([]);
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(repo.logFor('SHOP-1').filter(e => e.action === 'ask.raise' && e.actor !== 'daemon')).toEqual([]);
});

test.each([
  ['approve', 'yes', 'approve'],
  ['task', 'done', 'fail'],
  ['question', '  ', 'Redis'],
] as const)('a %s ask refuses %p and takes %p', async (type, bad, good) => {
  const { engine, repo } = await atStage('SHOP-1', 'build');
  const ask = await engine.raiseAsk({ runId: liveRun(repo).id }, { type, title: 'T' });
  await expect(engine.answerAsk(ask.id, { answer: bad })).rejects.toMatchObject({ code: 'bad_answer' });
  expect(repo.getAsk(ask.id)!.state).toBe('open');
  await engine.answerAsk(ask.id, { answer: good });
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: good });
});

test('answering twice is refused', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  const ask = await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  await engine.answerAsk(ask.id, { answer: 'jobs' });
  await expect(engine.answerAsk(ask.id, { answer: 'mail' })).rejects.toMatchObject({ code: 'already_answered' });
  expect(repo.getAsk(ask.id)!.answer).toBe('jobs');
  expect(herdr.prompts(run.paneId!).length).toBe(1);
  await expect(engine.answerAsk(999, { answer: 'x' })).rejects.toMatchObject({ code: 'unknown_ask' });
});

test('done and ask are refused while the ticket waits on a human', async () => {
  const { engine, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  await expect(engine.agentDone({ runId: run.id }, pass)).rejects.toMatchObject({ code: 'bad_state' });
  await expect(engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Again?' })).rejects.toMatchObject({ code: 'bad_state' });
  await engine.idle();
  expect(repo.getRun(run.id)!.state).toBe('working');
  expect(repo.openAsks().length).toBe(1);
  expect(repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
});

test('an ask needs a working or checking run', async () => {
  const { engine, repo } = await atStage('SHOP-1', 'spec');
  const run = liveRun(repo);
  await done(engine, run.id);
  expect(repo.getRun(run.id)!.state).toBe('waiting_gate');
  await expect(engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Q' })).rejects.toMatchObject({ code: 'no_active_run' });
  await expect(engine.raiseAsk({ runId: 999 }, { type: 'question', title: 'Q' })).rejects.toMatchObject({ code: 'no_active_run' });
});

test('an answer to an agent whose pane is gone restarts the stage with the answer', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  herdr.killPane(run.paneId!);
  await answer(engine, repo, 'SHOP-1', 'the job queue');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'interrupted', endedAt: expect.any(Number) });
  const again = liveRun(repo);
  expect(again).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
  expect(feedbackOf(again)).toContain(answered(repo, run.id, 'the job queue'));
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'build' });
  expect(actions(repo)).toContain('stage.restart');
});

test('a failed answer prompt fails the run and the ticket', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  herdr.failNext('prompt');
  await answer(engine, repo, 'SHOP-1', 'jobs');
  expect(repo.getRun(run.id)!.state).toBe('failed');
  expect(repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(repo.logFor('SHOP-1').at(-2)).toMatchObject({ action: 'stage.fail', actor: 'daemon' }); // then the failed ask
});

// ---- gates ----

test('spec gate holds the ticket until approved', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'spec');
  const run = liveRun(repo);
  await done(engine, run.id, { status: 'pass', summary: 'spec written' });
  expect(repo.getRun(run.id)).toMatchObject({ state: 'waiting_gate', summary: 'spec written', endedAt: null });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'waiting_human', stageId: 'spec' });
  const body = 'Important changes:\n- none\n\nScope fence:\n- api:\n    .\n- web:\n    .\n\nSummary written by the agent:\nspec written'; // the scope atStage wrote, then the summary
  expect(openAsk(repo, 'SHOP-1')).toMatchObject({ type: 'approve', title: 'spec ready', body, runId: run.id });
  expect(closed(herdr, run.paneId!)).toBe(false);
  expect(repo.logFor('SHOP-1').find(e => e.action === 'gate.wait')).toMatchObject({ actor: 'daemon', reason: 'spec' });
  expect(repo.logFor('SHOP-1').find(e => e.action === 'ask.raise')).toMatchObject({ actor: 'daemon' });
  await answer(engine, repo, 'SHOP-1', 'approve');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'reported', summary: 'spec written' });
  expect(closed(herdr, run.paneId!)).toBe(true);
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'build' });
  expect(liveRun(repo)).toMatchObject({ stageId: 'build', state: 'working' });
  expect(repo.logFor('SHOP-1').findLast(e => e.action === 'stage.pass')).toMatchObject({ actor: 'human' });
});

test('gate reject returns to the same stage with the note', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'spec');
  const run = liveRun(repo);
  await done(engine, run.id);
  await answer(engine, repo, 'SHOP-1', 'reject', 'cover refunds');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'rejected', summary: 'cover refunds' });
  expect(closed(herdr, run.paneId!)).toBe(true);
  const again = liveRun(repo);
  expect(again).toMatchObject({ stageId: 'spec', n: run.n + 1, state: 'working' });
  expect(feedbackOf(again)).toContain('cover refunds');
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'spec' });
  expect(repo.logFor('SHOP-1').find(e => e.action === 'stage.reject')).toMatchObject({ actor: 'human' });
});

test('gate comes after check', async () => {
  const runner = checks(['fail:x']);
  const { engine, repo } = await atStage('SHOP-1', 'build', runner, {
    stages: [
      { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', check: { api: 'true', web: 'true' }, gate: 'human' },
      { id: 'pr', owner: 'planner', prompt: 'prompts/pr.md', gate: 'human' },
    ],
  });
  const run = liveRun(repo);
  await done(engine, run.id);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 2 });
  expect(repo.openAsks()).toEqual([]);
  await done(engine, run.id, { status: 'pass', summary: 'fixed' });
  expect(repo.getRun(run.id)).toMatchObject({ state: 'waiting_gate', proof: 'verified' });
  expect(openAsk(repo, 'SHOP-1')).toMatchObject({ type: 'approve', title: 'build ready', body: 'Summary written by the agent:\nfixed' }); // every gate sets the agent's summary apart
  await answer(engine, repo, 'SHOP-1', 'approve');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
  expect(JSON.parse(readFileSync(resultPath(run), 'utf8'))).toEqual({ status: 'pass', summary: 'fixed', proof: 'verified', rounds: 2 });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'pr' });
});

// ---- human-owned stages ----

test('human stage raises a task with the instructions and no pane', async () => {
  const { herdr, repo, projectRoot } = await atStage('SHOP-1', 'test');
  const run = repo.runsFor('SHOP-1').at(-1)!;
  expect(run).toMatchObject({ stageId: 'test', persona: null, paneId: null, state: 'waiting_gate' });
  expect(openAsk(repo, 'SHOP-1')).toMatchObject({
    type: 'task', runId: run.id, title: 'test to do', body: readFileSync(join(projectRoot, 'prompts/manual-test.md'), 'utf8'),
  });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'waiting_human', stageId: 'test' });
  expect(splits(herdr)).toBe(repo.runsFor('SHOP-1').filter(r => r.persona !== null).length);
});

test('human fail goes to on_reject', async () => {
  const { engine, repo } = await atStage('SHOP-1', 'test');
  const run = repo.runsFor('SHOP-1').at(-1)!;
  await answer(engine, repo, 'SHOP-1', 'fail', 'checkout breaks on iPhone');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'rejected', summary: 'checkout breaks on iPhone' });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'build' });
  expect(feedbackOf(liveRun(repo))).toContain('checkout breaks on iPhone');
});

test('human pass is verified', async () => {
  const { engine, repo } = await atStage('SHOP-1', 'test');
  const run = repo.runsFor('SHOP-1').at(-1)!;
  await answer(engine, repo, 'SHOP-1', 'pass', 'works on iPhone');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified', summary: 'works on iPhone' });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'pr' });
  expect(liveRun(repo)).toMatchObject({ stageId: 'pr', state: 'working' });
  expect(repo.logFor('SHOP-1').findLast(e => e.action === 'stage.pass')).toMatchObject({ actor: 'human' });
});

test('a gate on a human-owned stage is ignored', async () => {
  const { engine, repo } = await atStage('SHOP-1', 'test', undefined, {
    stages: [
      { id: 'test', owner: 'human', instructions: 'prompts/manual-test.md', gate: 'human' },
      { id: 'pr', owner: 'planner', prompt: 'prompts/pr.md', gate: 'human' },
    ],
  });
  await answer(engine, repo, 'SHOP-1', 'pass');
  expect(repo.openAsks()).toEqual([]);
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'pr' });
});

// ---- stopped stages ----

test('more rounds resets the round budget', async () => {
  const env = await stoppedAtBuild(['x', 'y', 'z', 'u', 'v', 'w']);
  const { engine, herdr, repo, run } = env;
  await answer(engine, repo, 'SHOP-1', 'more rounds');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 1, lastOutput: null });
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(herdr.prompts(run.paneId!).at(-1)).toContain('z');
  await done(engine, run.id);
  edited(env, 'SHOP-1');
  await done(engine, run.id);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 3 });
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  edited(env, 'SHOP-1');
  await done(engine, run.id);
  expect(repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(openAsk(repo, 'SHOP-1')).toMatchObject({ title: 'build stopped: rounds used up', body: 'w' });
});

test('more rounds on a gone pane restarts the stage with the last output', async () => {
  const { engine, herdr, repo, run } = await stoppedAtBuild();
  herdr.killPane(run.paneId!);
  await answer(engine, repo, 'SHOP-1', 'more rounds');
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  const again = liveRun(repo);
  expect(again).toMatchObject({ stageId: 'build', n: run.n + 1, round: 1 });
  expect(feedbackOf(again)).toContain('z');
});

test('take over pauses; resume continues the same run', async () => {
  const { engine, herdr, repo, clock, run } = await stoppedAtBuild();
  await answer(engine, repo, 'SHOP-1', 'take over');
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'paused', takenOver: true });
  expect(repo.getRun(run.id)!.state).toBe('working');
  expect(closed(herdr, run.paneId!)).toBe(false);
  expect(repo.logFor('SHOP-1').slice(-2)).toMatchObject([{ action: 'ticket.takeover', actor: 'human' }, { action: 'ask.apply', actor: 'daemon' }]);
  const prompts = herdr.prompts(run.paneId!).length;
  const panes = splits(herdr);
  clock.t += 300 * MIN;
  await tick(engine);
  expect(herdr.prompts(run.paneId!).length).toBe(prompts);
  await engine.resumeTicket('SHOP-1');
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'build' });
  expect(liveRun(repo)).toMatchObject({ id: run.id, state: 'working', round: 1, lastOutput: null });
  expect(splits(herdr)).toBe(panes);
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'ticket.resume', actor: 'human' });
  clock.t += 30 * MIN;
  await tick(engine);
  expect(herdr.prompts(run.paneId!).length).toBe(prompts);
  clock.t += 31 * MIN;
  await tick(engine);
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(NUDGE_61(run.id));
  expect(herdr.calls.filter(c => c.method === 'prompt').at(-1)!.args[2]).toEqual({ fake: true });
});

test('cancel on a stopped stage cancels the ticket', async () => {
  const { engine, herdr, repo, run } = await stoppedAtBuild();
  const ask = openAsk(repo, 'SHOP-1');
  await answer(engine, repo, 'SHOP-1', 'cancel');
  expect(repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  expect(closed(herdr, run.paneId!)).toBe(true);
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'cancel' });
});

// ---- pause, resume, cancel, move ----

test('pause while a check is in flight discards its result', async () => {
  const { runner, calls, release } = blockedFirst();
  const { engine, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, pass);
  await until(() => calls.length === 1);
  await engine.pauseTicket('SHOP-1');
  release();
  await engine.idle();
  expect(repo.getRun(run.id)).toMatchObject({ state: 'checking', proof: null });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'paused', stageId: 'build' });
  expect(actions(repo)).toContain('check.discard');
  expect(actions(repo)).not.toContain('check.pass');
  await engine.resumeTicket('SHOP-1');
  await tick(engine);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'review' });
});

for (const [what, op] of [
  ['pause', (e: Engine) => e.pauseTicket('SHOP-1')],
  ['cancel', (e: Engine) => e.cancelTicket('SHOP-1')],
  ['move', (e: Engine) => e.moveTicket('SHOP-1', 'spec')],
] as const) {
  test(`${what} kills the check in flight of its ticket, and its result is discarded`, async () => {
    const { runner, calls, kills } = blockedFirst();
    const { engine, repo } = await atStage('SHOP-1', 'build', runner);
    const run = liveRun(repo);
    const api = repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!.path;
    await engine.agentDone({ runId: run.id }, pass);
    await until(() => calls.length === 1);
    await op(engine);
    await engine.idle(); // nothing releases the check: this returns only because it was killed
    expect(kills).toEqual([api]);
    expect(calls).toEqual([api]); // the second repo's command never started
    expect(actions(repo)).toContain('check.discard');
    expect(actions(repo)).not.toContain('check.pass');
    expect(actions(repo)).not.toContain('check.fail');
    expect(repo.getRun(run.id)!.round).toBe(1);
  });
}

test('an ask raised while checking discards the check, which runs again after the answer', async () => {
  const { runner, calls, release } = blockedFirst();
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, pass);
  await until(() => calls.length === 1);
  await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  expect(repo.getRun(run.id)!.state).toBe('checking');
  release();
  await engine.idle();
  expect(repo.getRun(run.id)).toMatchObject({ state: 'checking', proof: null });
  expect(actions(repo)).toContain('check.discard');
  await answer(engine, repo, 'SHOP-1', 'jobs');
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(answered(repo, run.id, 'jobs'));
  await tick(engine);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'review' });
});

test('pause while waiting on a human keeps the ask; resume returns to it', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  const ask = await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  await engine.pauseTicket('SHOP-1');
  expect(repo.getTicket('SHOP-1')!.state).toBe('paused');
  await expect(engine.answerAsk(ask.id, { answer: 'jobs' })).rejects.toMatchObject({ code: 'bad_state' });
  await engine.resumeTicket('SHOP-1');
  expect(repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  await engine.answerAsk(ask.id, { answer: 'jobs' });
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(answered(repo, run.id, 'jobs'));
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
});

test('resume when the pane is gone restarts the stage', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  await engine.pauseTicket('SHOP-1');
  herdr.killPane(run.paneId!);
  await engine.resumeTicket('SHOP-1');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'interrupted', endedAt: expect.any(Number) });
  expect(liveRun(repo)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'build' });
});

test('cancel closes panes, removes clean worktrees, keeps dirty ones', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  const web = repo.worktreesFor('SHOP-1').find(w => w.repo === 'web')!;
  herdr.markDirty(web.workspaceId);
  await engine.cancelTicket('SHOP-1');
  expect(repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'interrupted', endedAt: expect.any(Number) });
  expect(closed(herdr, run.paneId!)).toBe(true);
  expect(herdr.calls.filter(c => c.method === 'removeWorktree').length).toBe(2);
  expect(repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['web']);
  expect(repo.logFor('SHOP-1').find(e => e.action === 'worktree.remove')).toMatchObject({ reason: expect.stringContaining('api') });
  expect(repo.logFor('SHOP-1').find(e => e.action === 'worktree.keep')).toMatchObject({ reason: expect.stringContaining('web') });
  expect(repo.logFor('SHOP-1').find(e => e.action === 'ticket.cancel')).toMatchObject({ actor: 'human' });
  expect(repo.liveRuns()).toEqual([]);
});

test('a worktree herdr fails to remove at cancel is kept and logged', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  herdr.failNext('removeWorktree');
  await engine.cancelTicket('SHOP-1');
  expect(repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  expect(repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['api']);
  expect(repo.logFor('SHOP-1').find(e => e.action === 'herdr.error')).toMatchObject({ reason: expect.stringContaining('api') });
});

test('cancel after a reject closes the rejected run\'s pane', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'review');
  const rejected = liveRun(repo);
  await done(engine, rejected.id, { status: 'reject', summary: 'null check missing' });
  expect(closed(herdr, rejected.paneId!)).toBe(false);
  expect((await herdr.snapshot()).some(p => p.paneId === rejected.paneId)).toBe(true);
  const rebuild = liveRun(repo);
  await engine.cancelTicket('SHOP-1');
  expect(closed(herdr, rejected.paneId!)).toBe(true);
  expect(closed(herdr, rebuild.paneId!)).toBe(true);
  expect(repo.getTicket('SHOP-1')!.state).toBe('cancelled');
});

test('cancel while waiting at a gate', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'spec');
  const run = liveRun(repo);
  await done(engine, run.id);
  const ask = openAsk(repo, 'SHOP-1');
  await engine.cancelTicket('SHOP-1');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'interrupted', endedAt: expect.any(Number) });
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'superseded' });
  expect(closed(herdr, run.paneId!)).toBe(true);
  expect(repo.getTicket('SHOP-1')!.state).toBe('cancelled');
});

test('cancel supersedes open asks', async () => {
  const { engine, repo } = await atStage('SHOP-1', 'build');
  const ask = await engine.raiseAsk({ runId: liveRun(repo).id }, { type: 'question', title: 'Which queue?' });
  await engine.cancelTicket('SHOP-1');
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'superseded', note: expect.stringContaining('cancel') });
  expect(repo.openAsks()).toEqual([]);
  expect(repo.logFor('SHOP-1').find(e => e.action === 'ask.supersede')).toBeDefined();
});

test('move ends the live run as interrupted and starts the target', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  await engine.moveTicket('SHOP-1', 'review');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'interrupted', endedAt: expect.any(Number) });
  expect(closed(herdr, run.paneId!)).toBe(true);
  expect(liveRun(repo)).toMatchObject({ stageId: 'review', n: run.n + 1, state: 'working' });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'review' });
  expect(repo.logFor('SHOP-1').find(e => e.action === 'ticket.move')).toMatchObject({ actor: 'human', reason: expect.stringContaining('review') });
});

test('move supersedes the gate ask', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'spec');
  const run = liveRun(repo);
  await done(engine, run.id);
  const ask = openAsk(repo, 'SHOP-1');
  await engine.moveTicket('SHOP-1', 'intake');
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'superseded' });
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  expect(closed(herdr, run.paneId!)).toBe(true);
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'intake' });
});

test('move takes a failed ticket out of failed', async () => {
  const { engine, herdr, repo } = await setup();
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  herdr.failNext('splitPane');
  await engine.startTicket('SHOP-1');
  expect(repo.getTicket('SHOP-1')!.state).toBe('failed');
  await engine.moveTicket('SHOP-1', 'intake');
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'intake' });
  expect(liveRun(repo)).toMatchObject({ stageId: 'intake', n: 2, state: 'working' });
  expect(repo.runsFor('SHOP-1')[0]!.state).toBe('failed');
});

/** Activation creates the api worktree, then fails on web. */
async function failedOnSecondWorktree() {
  const env = await setup();
  const { engine, herdr, repo } = env;
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  const original = herdr.createWorktree.bind(herdr);
  herdr.createWorktree = async (...args: Parameters<typeof original>) => {
    herdr.createWorktree = original;
    const result = await original(...args);
    herdr.failNext('createWorktree');
    return result;
  };
  await engine.startTicket('SHOP-1');
  expect(repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['api']);
  expect(repo.runsFor('SHOP-1')).toEqual([]);
  return env;
}

test('move out of a failed activation creates the missing worktrees', async () => {
  const { engine, herdr, repo } = await failedOnSecondWorktree();
  await engine.moveTicket('SHOP-1', 'intake');
  expect(herdr.calls.filter(c => c.method === 'createWorktree').length).toBe(3);
  expect(repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['api', 'web']);
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'intake' });
  expect(liveRun(repo)).toMatchObject({ stageId: 'intake', n: 1, state: 'working' });
});

test('move out of a failed activation fails again when the worktree cannot be created', async () => {
  const { engine, herdr, repo } = await failedOnSecondWorktree();
  herdr.failNext('createWorktree');
  await expect(engine.moveTicket('SHOP-1', 'intake')).rejects.toMatchObject({ code: 'herdr_failed' });
  expect(repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'ticket.fail', actor: 'daemon' });
  expect(repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['api']);
  expect(repo.runsFor('SHOP-1')).toEqual([]);
});

test('ticket commands check the ticket state', async () => {
  const { engine, repo } = await atStage('SHOP-1', 'build');
  await expect(engine.resumeTicket('SHOP-1')).rejects.toMatchObject({ code: 'bad_state' });
  await expect(engine.moveTicket('SHOP-1', 'nope')).rejects.toMatchObject({ code: 'unknown_stage' });
  await expect(engine.pauseTicket('SHOP-9')).rejects.toMatchObject({ code: 'unknown_ticket' });
  await engine.pauseTicket('SHOP-1');
  await expect(engine.pauseTicket('SHOP-1')).rejects.toMatchObject({ code: 'bad_state' });
  await engine.cancelTicket('SHOP-1');
  await expect(engine.pauseTicket('SHOP-1')).rejects.toMatchObject({ code: 'bad_state' });
  await expect(engine.resumeTicket('SHOP-1')).rejects.toMatchObject({ code: 'bad_state' });
  await expect(engine.cancelTicket('SHOP-1')).rejects.toMatchObject({ code: 'bad_state' });
  await expect(engine.moveTicket('SHOP-1', 'build')).rejects.toMatchObject({ code: 'bad_state' });
  expect(repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  await engine.addTicket({ project: 'shop', key: 'SHOP-2', title: 'T', body: 'B' });
  await expect(engine.moveTicket('SHOP-2', 'build')).rejects.toMatchObject({ code: 'bad_state' });
});

// ---- timers and restarts ----

test('no timers fire while waiting on a human', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  clock.t += 180 * MIN;
  await tick(engine);
  await tick(engine);
  expect(herdr.prompts(run.paneId!)).toEqual([]);
  expect(repo.openAsks().length).toBe(1);
  expect(repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  await answer(engine, repo, 'SHOP-1', 'jobs');
  clock.t += 30 * MIN;
  await tick(engine);
  expect(herdr.prompts(run.paneId!).length).toBe(1); // the answer only
  clock.t += 31 * MIN;
  await tick(engine);
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(NUDGE_61(run.id));
});

test('a ticket that fails supersedes the open asks of its failed run: none is left open to refuse every answer', async () => {
  const env = await setup();
  const { engine, repo } = env;
  await engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await engine.startTicket('S-1');
  const run = liveRun(repo);
  await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  const ask = openAsk(repo, 'S-1');
  await engine.op(core => core.failTicket(core.ticket('S-1'), 'it broke', repo.getRun(run.id)!));
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'superseded' });
  expect(repo.openAsks().filter(a => a.ticket === 'S-1').map(a => a.kind)).toEqual(['failed']);
  expect(repo.logFor('S-1').filter(e => e.action === 'ask.supersede').map(e => e.reason)).toEqual([`ask ${ask.id}: it broke`]);
});

test('asks survive a new Engine on the same store', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  const before = repo.openAsks();
  const fresh = new Engine({ repo, herdr, clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: fakeGit(repo) });
  await tick(fresh);
  expect(repo.openAsks()).toEqual(before);
  await fresh.answerAsk(before[0]!.id, { answer: 'the job queue' });
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(answered(repo, run.id, 'the job queue'));
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
});

test('an answer given while herdr cannot be read is deferred, not spent, and delivered once herdr is read', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  const ask = await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  const read = herdr.snapshot.bind(herdr);
  let down = true;
  herdr.snapshot = async () => {
    if (down) throw new Error('herdr is down');
    return read();
  };
  await answer(engine, repo, 'SHOP-1', 'jobs');
  expect(repo.getTicket('SHOP-1')!.state).toBe('queued'); // not failed: the answer waits
  expect(repo.getRun(run.id)!.state).toBe('working');
  expect(herdr.prompts(run.paneId!)).toEqual([]);
  expect(actions(repo)).not.toContain('ask.deliver');
  expect(actions(repo).filter(a => a === 'ask.defer')).toHaveLength(1);
  const entries = repo.logFor('SHOP-1').length;
  for (let i = 0; i < 3; i++) await tick(engine); // the scheduler tries on every pass: nothing is logged again
  expect(repo.logFor('SHOP-1').length).toBe(entries);
  down = false;
  await tick(engine);
  expect(herdr.prompts(run.paneId!)).toEqual([answered(repo, run.id, 'jobs')]);
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(repo.logFor('SHOP-1').filter(e => e.action === 'ask.deliver' && e.reason === String(ask.id))).toHaveLength(1);
});

test('an open ask of a run that failed is superseded by the retry, and an ask of an ended run is not answered', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  const q = await env.engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'which db?' });
  await env.engine.failAgent(run.id, 'misplaced');
  await env.engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('failed');
  await env.engine.answerAsk(env.repo.openAsks().find(a => a.kind === 'failed')!.id, { answer: 'retry' });
  await env.engine.idle();
  const run2 = liveRun(env.repo);
  expect(env.repo.getAsk(q.id)).toMatchObject({ state: 'answered', answer: 'superseded' });
  const q2 = await env.engine.raiseAsk({ runId: run2.id }, { type: 'question', title: 'second' });
  await expect(env.engine.answerAsk(q.id, { answer: 'postgres' })).rejects.toMatchObject({ code: 'already_answered' });
  expect(env.repo.openAsks().map(a => a.id)).toEqual([q2.id]);
  // An ask of an ended run still open (from a store written before retries superseded them): refused, nothing written.
  const stale = env.repo.insertAsk({ ticket: 'SHOP-1', runId: run.id, type: 'question', title: 'old', body: '', options: [], kind: 'agent', subject: null });
  await expect(env.engine.answerAsk(stale.id, { answer: 'x' })).rejects.toMatchObject({ code: 'bad_state', message: `ask ${stale.id} is about run ${run.id}, which has ended (failed): its answer would go nowhere` });
  expect(env.repo.getAsk(stale.id)!.state).toBe('open');
  await answer(env.engine, env.repo, 'SHOP-1', 'postgres'); // the new run's own question is answered as usual
  expect(env.repo.getAsk(q2.id)!.answer).toBe('postgres');
  expect(env.repo.getRun(run2.id)!.state).toBe('working');
});

// ---- a reason on an approval ----

/** S-1 at build with an open ask of `kind`, raised as the daemon raises it. */
async function askedFor(kind: 'grant' | 'diff' | 'budget', overrides: Record<string, unknown> = {}) {
  const env = await atStage('S-1', 'build', undefined, { ...(kind === 'budget' ? { limits: { tokens_per_ticket: 1000 } } : {}), ...overrides });
  const run = liveRun(env.repo);
  if (kind === 'grant') {
    const grant = env.repo.insertGrant({ ticket: 'S-1', runId: run.id, kind: 'once', key: 'shell:git push', detail: '{}', state: 'pending', askId: null });
    await env.engine.raiseGrantAsk(run.id, grant.id, 'push: x', 'body');
  } else if (kind === 'diff') {
    (env.git as FakeGit).edit(env.repo.worktreesFor('S-1').find(w => w.repo === 'api')!.path, [{ path: 'package.json', status: 'M' }]);
    await done(env.engine, run.id);
  } else {
    env.repo.updateRun(run.id, { tokens: 1000, cacheTokens: 0 });
    await env.engine.checkBudget('S-1');
  }
  await env.engine.idle();
  const ask = openAsk(env.repo, 'S-1');
  expect(ask).toMatchObject({ kind, type: 'approve', why: null });
  return { ...env, run, ask };
}

test.each(['grant', 'diff', 'budget'] as const)('approving a %s ask without a reason is refused and changes nothing', async kind => {
  const { engine, repo, herdr, ask, run } = await askedFor(kind);
  const before = { log: repo.logFor('S-1').length, prompts: herdr.prompts(run.paneId!).length, grants: repo.grantsForTicket('S-1').map(g => g.state) };
  await expect(engine.answerAsk(ask.id, { answer: 'approve' })).rejects.toMatchObject({ code: 'why_required', message: WHY_REQUIRED });
  await expect(engine.answerAsk(ask.id, { answer: 'approve', note: 'a note is not a reason' })).rejects.toMatchObject({ code: 'why_required' });
  for (const why of ['', '   ', '\n', 'x'.repeat(301)]) {
    await expect(engine.answerAsk(ask.id, { answer: 'approve', why })).rejects.toMatchObject({ code: 'bad_answer', message: BAD_WHY });
  }
  await engine.idle();
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'open', why: null, answer: null, answeredAt: null });
  expect(repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect({ log: repo.logFor('S-1').length, prompts: herdr.prompts(run.paneId!).length, grants: repo.grantsForTicket('S-1').map(g => g.state) }).toEqual(before);
  await engine.answerAsk(ask.id, { answer: 'approve', why: ' it is\nadditive ' });
  await engine.idle();
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'approve', why: 'it is additive', appliedAt: expect.any(Number) });
  expect(repo.logFor('S-1').findLast(e => e.action === 'ask.answer')).toMatchObject({ actor: 'human', reason: 'approve', source: 'it is additive' });
  expect(repo.getTicket('S-1')!.state).toBe('active');
  expect(herdr.calls.filter(c => c.method === 'prompt').some(c => String(c.args[1]).includes('additive'))).toBe(false); // never typed
});

test('with a reason and a note both given, the log\'s source is the reason', async () => {
  const { engine, repo } = await atStage('S-1', 'spec');
  await done(engine, liveRun(repo).id);
  const gate = openAsk(repo, 'S-1');
  await engine.answerAsk(gate.id, { answer: 'approve', note: 'n', why: 'w' });
  await engine.idle();
  expect(repo.getAsk(gate.id)).toMatchObject({ state: 'answered', note: 'n', why: 'w' });
  expect(repo.logFor('S-1').findLast(e => e.action === 'ask.answer')).toMatchObject({ reason: 'approve', source: 'w' });
});

test('with a proposal applied, the log\'s source is the proposal\'s, whatever reason came with it', async () => {
  const { engine, repo } = await atStage('S-1', 'spec');
  await done(engine, liveRun(repo).id);
  const gate = openAsk(repo, 'S-1');
  await engine.op(core => answerAsk(core, gate.id, { answer: 'approve', note: 'n', why: 'w' }, { id: 9, source: 'ticket.md' } as Proposal));
  await engine.idle();
  expect(repo.getAsk(gate.id)).toMatchObject({ state: 'answered', why: 'w' });
  expect(repo.logFor('S-1').findLast(e => e.action === 'ask.answer')).toMatchObject({ reason: 'approve', source: 'proposal 9: ticket.md' });
});

test('a reason is optional at a gate, and refused with anything but approve', async () => {
  const { engine, repo } = await atStage('S-1', 'spec');
  await done(engine, liveRun(repo).id);
  const gate = openAsk(repo, 'S-1');
  for (const a of [{ answer: 'reject', why: 'x' }, { answer: 'approve', why: '' }, { answer: 'approve', why: ' \n ' }, { answer: 'approve', why: 'x'.repeat(301) }]) {
    await expect(engine.answerAsk(gate.id, a)).rejects.toMatchObject({ code: 'bad_answer', message: BAD_WHY });
  }
  expect(repo.getAsk(gate.id)).toMatchObject({ state: 'open', why: null });
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'waiting_human', stageId: 'spec' });
  await engine.answerAsk(gate.id, { answer: 'approve' }); // no reason: a gate needs none
  await engine.idle();
  expect(repo.getAsk(gate.id)).toMatchObject({ state: 'answered', answer: 'approve', why: null });
  expect(liveRun(repo).stageId).toBe('build');
  // An agent's own question takes no reason, and its own approve ask may have one.
  const q = await engine.raiseAsk({ runId: liveRun(repo).id }, { type: 'question', title: 'Q?' });
  await expect(engine.answerAsk(q.id, { answer: 'yes', why: 'x' })).rejects.toMatchObject({ code: 'bad_answer', message: BAD_WHY });
  expect(repo.getAsk(q.id)).toMatchObject({ state: 'open', why: null });
  await engine.answerAsk(q.id, { answer: 'yes' });
  await engine.idle();
  const own = await engine.raiseAsk({ runId: liveRun(repo).id }, { type: 'approve', title: 'May I?' });
  await engine.answerAsk(own.id, { answer: 'approve', why: 'fine\u0007by me' });
  await engine.idle();
  expect(repo.getAsk(own.id)).toMatchObject({ state: 'answered', kind: 'agent', why: 'fine?by me' });
});

test('a gate approved with a reason keeps it on the ask', async () => {
  const { engine, repo } = await atStage('S-1', 'spec');
  await done(engine, liveRun(repo).id);
  const gate = openAsk(repo, 'S-1');
  await engine.answerAsk(gate.id, { answer: 'approve', why: 'fine' });
  await engine.idle();
  expect(repo.getAsk(gate.id)).toMatchObject({ state: 'answered', why: 'fine', appliedAt: expect.any(Number) });
  expect(liveRun(repo).stageId).toBe('build');
});

test('rejecting a diff ask needs no reason', async () => {
  const { engine, repo, ask } = await askedFor('diff');
  await engine.answerAsk(ask.id, { answer: 'reject' });
  await engine.idle();
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'reject', why: null });
});

test('the supervisor and autonomous mode still never approve', async () => {
  const { engine, repo, ask } = await askedFor('grant', withSupervisor());
  await engine.op(core => setAuto(core, { project: 'shop' }, true));
  await tick(engine);
  expect(repo.proposalFor(ask.id)).toBeFalsy();
  expect(repo.turnsForAsk(ask.id)).toEqual([]);
  expect(repo.liveTurns()).toEqual([]);
  await expect(engine.op(core => accept(core, ask.id))).rejects.toMatchObject({ code: 'why_required', message: WHY_REQUIRED });
  await expect(engine.op(core => accept(core, ask.id, 1))).rejects.toMatchObject({ code: 'why_required' });
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'open', why: null });
  expect(repo.grantsForTicket('S-1').map(g => g.state)).toEqual(['pending']);
});
