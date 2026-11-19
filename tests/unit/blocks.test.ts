import { afterEach, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { Engine } from '../../src/engine/engine';
import type { MockHerdr } from '../../src/herdr/mock';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, checks, fakeGit, liveRun, openAsk, setup, teardown } from './helpers';

afterEach(teardown);

const SCREEN = 'Allow read of src? (y/n)';
const HINT = 'Answer with the keys to press, separated by spaces, for example: 1 enter';

interface Env { engine: Engine; herdr: MockHerdr; repo: Repo; clock: { t: number; now(): number }; paneId: string }

/** Ticket S-1 at its only stage, review, run by an `opencode` skeptic whose pane shows SCREEN. */
async function atReview(): Promise<Env> {
  const env = await setup({ stages: [{ id: 'review', owner: 'skeptic', prompt: 'prompts/review.md' }] });
  writeFileSync(`${env.projectRoot}/personas/skeptic.md`, '---\nagent: opencode\ncan: [read_code, comment, reject_stage]\n---\nYou look for bugs.\n');
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1');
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

test('a blocked pane becomes a question with the screen text', async () => {
  const env = await atReview();
  await blocked(env);
  const ask = openAsk(env.repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'block', type: 'question', title: 'skeptic is blocked in review', runId: liveRun(env.repo).id, options: [] });
  expect(ask.body.startsWith("The agent's screen:\n")).toBe(true);
  expect(ask.body).toContain(SCREEN);
  expect(ask.body.endsWith(`${SCREEN}\n\n${HINT}`)).toBe(true);
  expect(env.herdr.calls.filter(c => c.method === 'read')).toEqual([{ method: 'read', args: [env.paneId, 40] }]);
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(liveRun(env.repo).state).toBe('working');
  expect(env.repo.logFor('S-1').at(-1)).toMatchObject({ action: 'ask.raise', actor: 'daemon' });
  // The screen text reaches no pane.
  expect(env.herdr.prompts(env.paneId).some(p => p.includes(SCREEN))).toBe(false);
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

test.each(['', 'y; rm -rf /', 'a b c d e f g h i', 'x'.repeat(17), 'y\u0003', 'é'])('answer %p is refused', async a => {
  const env = await atReview();
  await blocked(env);
  const ask = openAsk(env.repo, 'S-1');
  await expect(env.engine.answerAsk(ask.id, { answer: a })).rejects.toMatchObject({ code: 'bad_answer' });
  expect(env.repo.getAsk(ask.id)).toMatchObject({ state: 'open', answer: null });
  expect(env.repo.logFor('S-1').some(e => e.action === 'ask.answer')).toBe(false);
  expect(sentKeys(env.herdr)).toEqual([]);
});

test.each([['esc', ['esc']], [' 1   enter ', ['1', 'enter']], ['a b c d e f g h', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']], ['ctrl+c', ['ctrl+c']]])(
  'answer %p is sent as %p', async (a, keys) => {
    const env = await atReview();
    await blocked(env);
    await answer(env.engine, env.repo, 'S-1', a);
    expect(sentKeys(env.herdr)).toEqual([[env.paneId, keys]]);
  },
);

test('a fake agent is never asked about', async () => {
  const env = await atStage('S-1', 'review');
  const paneId = liveRun(env.repo).paneId!;
  env.herdr.setStatus(paneId, 'blocked');
  for (let i = 0; i < 4; i++) await tick(env, 11_000);
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(env.herdr.calls.some(c => c.method === 'read')).toBe(false);
});

test('no second ask while one is open', async () => {
  const env = await atReview();
  await blocked(env);
  for (let i = 0; i < 3; i++) await tick(env, 11_000);
  expect(env.repo.openAsks()).toHaveLength(1);
  expect(env.herdr.calls.filter(c => c.method === 'read')).toHaveLength(1);
});

test('an answer whose pane is gone restarts the stage and sends no keys', async () => {
  const env = await atReview();
  await blocked(env);
  const run = liveRun(env.repo);
  env.herdr.killPane(env.paneId);
  await answer(env.engine, env.repo, 'S-1', 'y enter');
  expect(sentKeys(env.herdr)).toEqual([]);
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'review', n: run.n + 1, state: 'working' });
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
});

test('keys recorded but never sent are sent by the next daemon, once', async () => {
  const env = await atReview();
  await blocked(env);
  const ask = openAsk(env.repo, 'S-1');
  env.repo.answerAsk(ask.id, '1 enter', null); // the daemon died before sending the keys
  const engine = new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, git: fakeGit(env.repo) });
  await engine.reconcile();
  await engine.idle();
  await engine.reconcile();
  await engine.idle();
  expect(sentKeys(env.herdr)).toEqual([[env.paneId, ['1', 'enter']]]);
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(env.repo.getAsk(ask.id)!.deliveredAt).not.toBeNull();
});
