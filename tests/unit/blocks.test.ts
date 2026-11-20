import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Engine } from '../../src/engine/engine';
import { RoundTimers } from '../../src/engine/loop';
import { HerdrError } from '../../src/herdr/driver';
import type { MockHerdr } from '../../src/herdr/mock';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, checks, fakeGit, feedbackPath, liveRun, openAsk, setup, started, teardown } from './helpers';

afterEach(teardown);

const SCREEN = 'Allow read of src? (y/n)';
const HINT = 'Answer with the keys to press, separated by spaces, for example: 1 enter';
const REVIEW = { id: 'review', owner: 'skeptic', prompt: 'prompts/review.md' };
const OPENCODE = '---\nagent: opencode\ncan: [read_code, comment, reject_stage]\n---\nYou look for bugs.\n';
const REFUSED = 'answer with 1 to 8 keys separated by spaces, each a single letter or digit or one of: enter, esc, tab, space, backspace, up, down, left, right';

interface Env { engine: Engine; herdr: MockHerdr; repo: Repo; clock: { t: number; now(): number }; paneId: string }

/** Ticket S-1 at its only stage, review, run by an `opencode` skeptic whose pane shows SCREEN. */
async function atReview(stage: Record<string, unknown> = {}, opts: { dry?: boolean } = {}): Promise<Env> {
  const env = await setup({ stages: [{ ...REVIEW, ...stage }] });
  writeFileSync(`${env.projectRoot}/personas/skeptic.md`, OPENCODE);
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1', opts);
  const paneId = liveRun(env.repo).paneId!;
  env.herdr.show(paneId, SCREEN);
  return { ...env, paneId };
}

/** Moves the clock on by `ms`, then one tick. */
async function tick(env: { engine: Engine; clock: { t: number } }, ms = 0) {
  env.clock.t += ms;
  await env.engine.tick();
  await env.engine.idle();
}

/** The pane shows `blocked` on two ticks 11 s apart: the block ask is raised. */
async function blocked(env: Env) {
  env.herdr.setStatus(env.paneId, 'blocked');
  await tick(env);
  await tick(env, 11_000);
}

const sentKeys = (herdr: MockHerdr) => herdr.calls.filter(c => c.method === 'sendKeys').map(c => c.args);
const blockAsks = (repo: Repo) => repo.openAsks().filter(a => a.kind === 'block');
const actions = (repo: Repo) => repo.logFor('S-1').map(e => e.action);
/** A new engine on the same store and herdr, as a restarted daemon has. */
const restartedEngine = (env: Env) =>
  new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, git: fakeGit(env.repo) });
const AGENT_BLOCKED = () => new HerdrError('agent_blocked', 'agent is blocked');

// ---- raising ----

test('a blocked pane becomes a question with the screen text, each line marked', async () => {
  const env = await atReview();
  await blocked(env);
  const ask = openAsk(env.repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'block', type: 'question', title: 'skeptic is blocked in review', runId: liveRun(env.repo).id, options: [] });
  const lines = ask.body.split('\n');
  expect(lines[0]).toBe("The agent's screen:");
  expect(lines.slice(-3)).toEqual([`| ${SCREEN}`, '', HINT]);
  expect(lines.slice(1, -2).every(l => l.startsWith('| '))).toBe(true); // the launch prompt the mock echoes is screen text too
  expect(env.herdr.calls.filter(c => c.method === 'read')).toEqual([{ method: 'read', args: [env.paneId, 40] }]);
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(liveRun(env.repo).state).toBe('working');
  expect(env.repo.logFor('S-1').at(-1)).toMatchObject({ action: 'ask.raise', actor: 'daemon' });
  // The screen text reaches no pane.
  expect(env.herdr.prompts(env.paneId).some(p => p.includes(SCREEN))).toBe(false);
});

test('the screen is capped in bytes, its last lines kept', async () => {
  const env = await atReview();
  for (let i = 0; i < 40; i++) env.herdr.show(env.paneId, `${i}`.padEnd(300, 'x'));
  await blocked(env);
  const body = openAsk(env.repo, 'S-1').body;
  expect(Buffer.byteLength(body)).toBeLessThan(4096 + 200);
  const lines = body.split('\n');
  expect(lines[1]).toBe('| …');
  expect(lines.at(-3)).toBe(`| ${'39'.padEnd(300, 'x')}`);
  expect(body).not.toContain(SCREEN); // cut from the top
});

test('a single screen line over the cap keeps its end', async () => {
  const env = await atReview();
  env.herdr.show(env.paneId, `${'a'.repeat(20_000)}END`);
  await blocked(env);
  const body = openAsk(env.repo, 'S-1').body;
  expect(Buffer.byteLength(body)).toBeLessThan(4096 + 200);
  expect(body.split('\n').at(-3)).toEndWith('aaaEND');
});

test('one blocked snapshot is not enough', async () => {
  const env = await atReview();
  env.herdr.setStatus(env.paneId, 'blocked');
  await tick(env);
  await tick(env, 9_000); // blocked twice, under 10 s apart
  expect(blockAsks(env.repo)).toEqual([]);
  env.herdr.setStatus(env.paneId, 'working');
  await tick(env, 2_000);
  env.herdr.setStatus(env.paneId, 'blocked');
  await tick(env, 10_000); // 21 s after the first sighting, but another status came between
  expect(blockAsks(env.repo)).toEqual([]);
  expect(env.herdr.calls.some(c => c.method === 'read')).toBe(false);
  await tick(env, 10_000); // 10 s after the second streak began
  expect(blockAsks(env.repo)).toHaveLength(1);
});

test('a fake agent is never asked about', async () => {
  const env = await atStage('S-1', 'review');
  const paneId = liveRun(env.repo).paneId!;
  env.herdr.setStatus(paneId, 'blocked');
  for (let i = 0; i < 4; i++) await tick(env, 11_000);
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(env.herdr.calls.some(c => c.method === 'read')).toBe(false);
});

test('a real persona on a dry ticket is the fake agent and is never asked about', async () => {
  const env = await atReview({}, { dry: true });
  expect(env.herdr.calls.some(c => c.method === 'startAgent')).toBe(false);
  env.herdr.setStatus(env.paneId, 'blocked');
  for (let i = 0; i < 4; i++) await tick(env, 11_000);
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.herdr.calls.some(c => c.method === 'read')).toBe(false);
});

test('no second ask while one is open', async () => {
  const env = await atReview();
  await blocked(env);
  for (let i = 0; i < 3; i++) await tick(env, 11_000);
  expect(env.repo.openAsks()).toHaveLength(1);
  expect(env.herdr.calls.filter(c => c.method === 'read')).toHaveLength(1);
});

test('a pane gone between the snapshot and the read is interrupted and its stage restarted, not failed', async () => {
  const env = await atReview();
  const run = liveRun(env.repo);
  const read = env.herdr.read.bind(env.herdr);
  env.herdr.read = async (paneId, lines) => {
    env.herdr.killPane(paneId);
    return read(paneId, lines);
  };
  await blocked(env);
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'review', n: run.n + 1, state: 'working' });
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(env.repo.openAsks()).toEqual([]);
  expect(actions(env.repo)).not.toContain('stage.fail');
});

// ---- answering ----

test('the answer is sent as keys', async () => {
  const env = await atReview();
  await blocked(env);
  const ask = openAsk(env.repo, 'S-1');
  const prompts = env.herdr.calls.filter(c => c.method === 'prompt').length;
  await answer(env.engine, env.repo, 'S-1', 'y enter');
  expect(sentKeys(env.herdr)).toEqual([[env.paneId, ['y', 'enter']]]);
  expect(env.herdr.calls.filter(c => c.method === 'prompt').length).toBe(prompts);
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(env.repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'y enter', deliveredAt: expect.any(Number) });
  expect(liveRun(env.repo)).toMatchObject({ paneId: env.paneId, state: 'working' });
  // The timers start again: the pane, still blocked, must be seen so twice more.
  await tick(env);
  expect(blockAsks(env.repo)).toEqual([]);
  await tick(env, 10_000);
  expect(blockAsks(env.repo)).toHaveLength(1);
});

test.each([
  '', 'y; rm -rf /', 'a b c d e f g h i', 'x'.repeat(17), 'y\u0003', 'é', 'ctrl+c', 'ctrl+z', 'ctrl+d', 'hello', 'ENTER', 'Esc',
  '-x', '--session', '--', 'yy', 'enter+y', 'f1', 'escape',
])('answer %p is refused', async a => {
  const env = await atReview();
  await blocked(env);
  const ask = openAsk(env.repo, 'S-1');
  await expect(env.engine.answerAsk(ask.id, { answer: a })).rejects.toMatchObject({ code: 'bad_answer', message: REFUSED });
  expect(env.repo.getAsk(ask.id)).toMatchObject({ state: 'open', answer: null });
  expect(actions(env.repo)).not.toContain('ask.answer');
  expect(sentKeys(env.herdr)).toEqual([]);
});

test.each([
  ['esc', ['esc']], [' 1   enter ', ['1', 'enter']], ['Y', ['Y']],
  ['a b c d e f g h', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']],
  ['tab space backspace up down left right', ['tab', 'space', 'backspace', 'up', 'down', 'left', 'right']],
])('answer %p is sent as %p', async (a, keys) => {
  const env = await atReview();
  await blocked(env);
  await answer(env.engine, env.repo, 'S-1', a);
  expect(sentKeys(env.herdr)).toEqual([[env.paneId, keys]]);
});

test('an answer whose pane is gone restarts the stage, sends no keys and tells the new run nothing of them', async () => {
  const env = await atReview();
  await blocked(env);
  const run = liveRun(env.repo);
  const ask = openAsk(env.repo, 'S-1');
  env.herdr.killPane(env.paneId);
  await answer(env.engine, env.repo, 'S-1', 'y enter');
  expect(sentKeys(env.herdr)).toEqual([]);
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  const again = liveRun(env.repo);
  expect(again).toMatchObject({ stageId: 'review', n: run.n + 1, state: 'working' });
  expect(existsSync(feedbackPath(again))).toBe(false);
  expect(env.herdr.prompts(again.paneId!).some(p => p.includes('was answered'))).toBe(false);
  expect(env.repo.getAsk(ask.id)!.appliedAt).not.toBeNull();
  expect(actions(env.repo)).toContain('ask.drop');
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
});

test.each([
  ['its id now names a pane of another workspace', (h: MockHerdr, paneId: string) => void h.recyclePane(paneId)],
  ['herdr restarted and it is on a new terminal', (h: MockHerdr) => h.restart()],
])('no keys are sent to a pane when %s: the run is interrupted', async (_why, change) => {
  const env = await atReview();
  await blocked(env);
  const run = liveRun(env.repo);
  change(env.herdr, env.paneId);
  await answer(env.engine, env.repo, 'S-1', 'y enter');
  expect(sentKeys(env.herdr)).toEqual([]);
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'review', n: run.n + 1 });
  expect(actions(env.repo)).toContain('ask.drop');
});

test('keys recorded but never sent are sent by the next daemon, once', async () => {
  const env = await atReview();
  await blocked(env);
  const ask = openAsk(env.repo, 'S-1');
  env.repo.answerAsk(ask.id, '1 enter', null); // the daemon died before sending the keys
  const engine = restartedEngine(env);
  await engine.reconcile();
  await engine.idle();
  await engine.reconcile();
  await engine.idle();
  expect(sentKeys(env.herdr)).toEqual([[env.paneId, ['1', 'enter']]]);
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(env.repo.getAsk(ask.id)!.deliveredAt).not.toBeNull();
});

test('keys recorded but never sent, for a pane that is gone, are dropped from the restarted stage', async () => {
  const env = await atReview();
  await blocked(env);
  const run = liveRun(env.repo);
  const ask = openAsk(env.repo, 'S-1');
  env.repo.answerAsk(ask.id, '1 enter', null); // the daemon died before sending the keys
  env.herdr.killPane(env.paneId);
  const engine = restartedEngine(env);
  await engine.reconcile();
  await engine.idle();
  const again = liveRun(env.repo);
  expect(again.n).toBe(run.n + 1);
  expect(readFileSync(feedbackPath(again), 'utf8')).not.toContain('was answered');
  expect(env.repo.getAsk(ask.id)!.appliedAt).not.toBeNull();
  expect(sentKeys(env.herdr)).toEqual([]);
});

// ---- a blocked agent is never prompted ----

test('a blocked pane is not nudged; its nudge waits for another status, unspent', () => {
  const t = new RoundTimers();
  t.start(1, 0);
  expect(t.observe(1, 'blocked', 61_000, 60_000)).toBeNull();
  expect(t.observe(1, 'blocked', 90_000, 60_000)).toBeNull();
  expect(t.observe(1, 'working', 91_000, 60_000)).toBe('nudge');
  const s = new RoundTimers();
  s.start(2, 0);
  expect(s.observe(2, 'working', 61_000, 60_000)).toBe('nudge');
  expect(s.observe(2, 'blocked', 121_001, 60_000)).toBe('stop'); // a stop types nothing: it still applies
});

test('review never nudges a pane shown blocked', async () => {
  const env = await started('S-1', { stages: [{ ...REVIEW, timeout: 1 }] });
  const paneId = liveRun(env.repo).paneId!;
  env.herdr.setStatus(paneId, 'blocked'); // the fake agent: no block ask, so only the nudge is in play
  await tick(env, 61_000);
  await tick(env, 10_000);
  expect(env.herdr.prompts(paneId)).toEqual([]);
  env.herdr.setStatus(paneId, 'working');
  await tick(env, 1_000);
  expect(env.herdr.prompts(paneId)).toHaveLength(1);
  expect(actions(env.repo)).toContain('stage.nudge');
});

test('a nudge herdr refuses because the agent is blocked is logged, and the run goes on', async () => {
  const env = await atReview({ timeout: 1 });
  env.herdr.setStatus(env.paneId, 'working');
  env.herdr.failNext('prompt', AGENT_BLOCKED());
  await tick(env, 61_000);
  expect(liveRun(env.repo)).toMatchObject({ paneId: env.paneId, state: 'working' });
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(actions(env.repo).filter(a => a === 'prompt.blocked')).toHaveLength(1);
  expect(actions(env.repo)).not.toContain('stage.nudge');
  expect(actions(env.repo)).not.toContain('stage.fail');
});

test('a check-failure prompt herdr refuses because the agent is blocked does not fail the run', async () => {
  const env = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', check: { api: 'true' }, max_attempts: 3 }] }, checks(['fail:boom']));
  writeFileSync(`${env.projectRoot}/personas/minimalist.md`, '---\nagent: claude\ncan: [read_code, edit_code, run_tests]\n---\nSmall.\n');
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1');
  const run = liveRun(env.repo);
  env.herdr.failNext('prompt', AGENT_BLOCKED());
  await env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'ok' });
  await env.engine.idle();
  expect(env.repo.getRun(run.id)).toMatchObject({ state: 'working', round: 2 });
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(actions(env.repo)).toContain('prompt.blocked');
  expect(actions(env.repo)).not.toContain('stage.fail');
});

test('an answer herdr refuses because the agent is blocked stays undelivered and goes once the pane is not blocked', async () => {
  const env = await atReview();
  const run = liveRun(env.repo);
  const ask = await env.engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  env.herdr.setStatus(env.paneId, 'blocked');
  await answer(env.engine, env.repo, 'S-1', 'jobs');
  const text = `Your ask ${ask.id} was answered: jobs`;
  expect(env.herdr.prompts(env.paneId)).not.toContain(text);
  expect(env.repo.getAsk(ask.id)!.deliveredAt).toBeNull();
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(actions(env.repo)).toContain('prompt.blocked');
  expect(actions(env.repo)).not.toContain('stage.fail');
  await tick(env, 5_000); // still shown blocked: not tried again
  expect(env.herdr.calls.filter(c => c.method === 'prompt' && c.args[1] === text)).toHaveLength(1);
  env.herdr.setStatus(env.paneId, 'working');
  await tick(env, 1_000);
  await tick(env, 1_000);
  expect(env.herdr.prompts(env.paneId).filter(p => p === text)).toHaveLength(1);
  expect(env.repo.getAsk(ask.id)!.deliveredAt).not.toBeNull();
});

test('an answer refused while blocked goes after the block is answered with keys', async () => {
  const env = await atReview();
  const run = liveRun(env.repo);
  const ask = await env.engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  env.herdr.setStatus(env.paneId, 'blocked');
  await answer(env.engine, env.repo, 'S-1', 'jobs');
  await tick(env);
  await tick(env, 11_000);
  expect(blockAsks(env.repo)).toHaveLength(1);
  await answer(env.engine, env.repo, 'S-1', 'esc');
  expect(sentKeys(env.herdr)).toEqual([[env.paneId, ['esc']]]);
  env.herdr.setStatus(env.paneId, 'working');
  await tick(env, 1_000);
  await tick(env, 1_000);
  expect(env.herdr.prompts(env.paneId).filter(p => p === `Your ask ${ask.id} was answered: jobs`)).toHaveLength(1);
  expect(env.repo.getAsk(ask.id)!.deliveredAt).not.toBeNull();
});
