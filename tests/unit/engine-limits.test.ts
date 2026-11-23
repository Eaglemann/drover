import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliPath } from '../../src/agents/channel';
import { Engine } from '../../src/engine/engine';
import { ticketDir } from '../../src/paths';
import { FakePr } from '../../src/pr/fake';
import type { Repo } from '../../src/store/repo';
import type { StageRun } from '../../src/types';
import { atStage, checks, edited, fakeGit, feedbackPath, openAsk, runDirOf, setup, teardown, tempProject, writeDefaultScope, writePrText } from './helpers';

afterEach(teardown);

const MIN = 60_000;
const NUDGE_61 = (id: number) => `You have been working for 61 minutes. If you are finished, run ${cliPath(id)} done. If you are stuck, run ${cliPath(id)} ask.`;
const pass = { status: 'pass', summary: 'ok' } as const;
const limits = (maxActiveTickets: number, maxAgents = 8) => ({ limits: { max_active_tickets: maxActiveTickets, max_agents: maxAgents } });

interface Env { engine: Engine; repo: Repo }

const stateOf = (repo: Repo, key: string) => repo.getTicket(key)!.state;
const liveOf = (repo: Repo, key: string): StageRun | undefined =>
  repo.runsFor(key).filter(r => ['starting', 'working', 'checking'].includes(r.state)).at(-1);
const liveAgents = (repo: Repo) => repo.liveRuns().filter(r => r.persona !== null && stateOf(repo, r.ticket) === 'active').length;
const active = (repo: Repo, project = 'shop') => repo.listTickets(project).filter(t => t.state === 'active').map(t => t.key);
const pending = (key: string) => join(ticketDir(key), 'pending-feedback.md');
const indexOf = (repo: Repo, key: string, action: string) => repo.logFor(key).findIndex(e => e.action === action);
const answered = (repo: Repo, run: StageRun, text: string) => `Your ask ${repo.lastAnsweredAsk(run.id)!.id} was answered: ${text}`;
/** `more rounds` after three failed checks of A's build (run 3): the last output, `z`, is in the run's third note. */
const moreRounds = (run: StageRun, typed: boolean) => {
  const file = join(ticketDir('A'), 'notes', '03-03-check-output.txt');
  expect(readFileSync(file, 'utf8')).toBe('z');
  return `You have 3 more rounds. The last output is in ${file}.${typed ? ` When you are finished, run ${cliPath(run.id)} done.` : ''}`;
};

async function start({ engine }: Env, key: string, project = 'shop') {
  await engine.addTicket({ project, key, title: `Ticket ${key}`, body: 'Body' });
  await engine.startTicket(key);
}
async function done({ engine, repo }: Env, key: string) {
  const run = liveOf(repo, key)!;
  if (run.stageId === 'spec') writeDefaultScope(run);
  if (run.stageId === 'pr') writePrText(run);
  await engine.agentDone({ runId: run.id }, pass);
  await engine.idle();
}
function ask({ engine, repo }: Env, key: string) {
  return engine.raiseAsk({ runId: liveOf(repo, key)!.id }, { type: 'question', title: 'Which queue?' });
}
async function reply({ engine, repo }: Env, key: string, text: string, note?: string) {
  await engine.answerAsk(openAsk(repo, key).id, { answer: text, note });
  await engine.idle();
}

test('sixth ticket waits', async () => {
  const env = await setup();
  for (let i = 1; i <= 6; i++) await start(env, `S-${i}`);
  const { repo } = env;
  expect(active(repo)).toEqual(['S-1', 'S-2', 'S-3', 'S-4', 'S-5']);
  expect(repo.getTicket('S-6')).toMatchObject({ state: 'queued', stageId: null });
  expect(repo.runsFor('S-6')).toEqual([]);
  expect(repo.worktreesFor('S-6')).toEqual([]);
  expect(repo.logFor('S-6').at(-1)).toMatchObject({ action: 'ticket.queue', actor: 'daemon' });
});

test('a ticket waiting on a human frees its slot', async () => {
  const env = await setup();
  for (let i = 1; i <= 6; i++) await start(env, `S-${i}`);
  expect(stateOf(env.repo, 'S-6')).toBe('queued');
  await ask(env, 'S-1');
  const { repo } = env;
  expect(stateOf(repo, 'S-1')).toBe('waiting_human');
  expect(repo.getTicket('S-6')).toMatchObject({ state: 'active', stageId: 'intake' });
  expect(liveOf(repo, 'S-6')).toMatchObject({ stageId: 'intake', state: 'working' });
  expect(active(repo).length).toBe(5);
});

test('an answer given while the project is full waits for a slot, then reaches the pane', async () => {
  const env = await setup(limits(2));
  const { engine, herdr, repo, clock } = env;
  await start(env, 'A');
  await start(env, 'B');
  const run = liveOf(repo, 'A')!;
  const q = await ask(env, 'A');
  await start(env, 'C'); // takes the slot A gave up
  expect(active(repo)).toEqual(['B', 'C']);
  await reply(env, 'A', 'the job queue');
  expect(repo.getAsk(q.id)).toMatchObject({ state: 'answered', answer: 'the job queue' });
  expect(repo.getTicket('A')).toMatchObject({ state: 'queued', stageId: 'intake' });
  expect(repo.getRun(run.id)!.state).toBe('working');
  expect(herdr.prompts(run.paneId!)).toEqual([]);
  expect(repo.logFor('A').find(e => e.action === 'ask.defer')).toMatchObject({ actor: 'daemon', reason: String(q.id) });
  clock.t += 120 * MIN;
  await engine.tick();
  await engine.idle();
  expect(herdr.prompts(run.paneId!)).toEqual([]); // no timers while parked
  await done(env, 'B'); // intake into spec
  await done(env, 'B'); // spec into its gate: B's slot frees
  expect(stateOf(repo, 'B')).toBe('waiting_human');
  expect(repo.getTicket('A')).toMatchObject({ state: 'active', stageId: 'intake' });
  expect(liveOf(repo, 'A')).toMatchObject({ id: run.id, state: 'working' });
  expect(herdr.prompts(run.paneId!)).toEqual([answered(repo, run, 'the job queue')]);
  expect(repo.logFor('A').find(e => e.action === 'ask.deliver')).toMatchObject({ actor: 'daemon', reason: String(q.id) });
  expect(indexOf(repo, 'A', 'ask.deliver')).toBeGreaterThan(indexOf(repo, 'A', 'ask.defer'));
  clock.t += 61 * MIN; // the round timer started at delivery
  await engine.tick();
  await engine.idle();
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(NUDGE_61(run.id));
});

test('more rounds while the project is full waits for a slot', async () => {
  const env = await atStage('A', 'build', checks(['fail:x', 'fail:y', 'fail:z']), limits(2));
  const { herdr, repo } = env;
  const run = liveOf(repo, 'A')!;
  for (let i = 0; i < 3; i++) {
    edited(env, 'A');
    await done(env, 'A');
  }
  expect(openAsk(repo, 'A').title).toBe('build stopped: rounds used up');
  const prompts = herdr.prompts(run.paneId!).length;
  await start(env, 'B');
  await start(env, 'C');
  await reply(env, 'A', 'more rounds');
  expect(repo.getTicket('A')).toMatchObject({ state: 'queued', stageId: 'build' });
  expect(herdr.prompts(run.paneId!).length).toBe(prompts);
  await ask(env, 'B');
  expect(repo.getTicket('A')).toMatchObject({ state: 'active', stageId: 'build' });
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 1, lastOutput: null });
  expect(herdr.prompts(run.paneId!).length).toBe(prompts + 1);
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(moreRounds(run, true));
  expect(indexOf(repo, 'A', 'ask.deliver')).toBeGreaterThan(indexOf(repo, 'A', 'ask.defer'));
});

test('order is first come, first served: a ticket past its gate waits behind one queued earlier', async () => {
  const env = await atStage('A', 'spec', undefined, limits(2));
  const { repo } = env;
  await done(env, 'A'); // spec into its gate: A holds no slot
  await start(env, 'B');
  await start(env, 'C');
  await start(env, 'D'); // never started, queued first
  expect(repo.getTicket('D')).toMatchObject({ state: 'queued', stageId: null });
  await reply(env, 'A', 'approve');
  expect(repo.getTicket('A')).toMatchObject({ state: 'queued', stageId: 'build' });
  expect(liveOf(repo, 'A')).toBeUndefined();
  expect(repo.runsFor('A').at(-1)).toMatchObject({ stageId: 'spec', state: 'passed' });
  await ask(env, 'B');
  expect(repo.getTicket('D')).toMatchObject({ state: 'active', stageId: 'intake' });
  expect(stateOf(repo, 'A')).toBe('queued');
  await ask(env, 'C');
  expect(repo.getTicket('A')).toMatchObject({ state: 'active', stageId: 'build' });
  expect(liveOf(repo, 'A')).toMatchObject({ stageId: 'build', state: 'working' });
});

test('reject feedback survives parking', async () => {
  const env = await atStage('A', 'test', undefined, limits(2));
  const { repo } = env;
  await start(env, 'B');
  await start(env, 'C');
  await reply(env, 'A', 'fail', 'checkout breaks on iPhone');
  expect(repo.getTicket('A')).toMatchObject({ state: 'queued', stageId: 'build' });
  expect(liveOf(repo, 'A')).toBeUndefined();
  await ask(env, 'B');
  const run = liveOf(repo, 'A')!;
  expect(run).toMatchObject({ stageId: 'build', state: 'working' });
  expect(stateOf(repo, 'A')).toBe('active');
  expect(readFileSync(feedbackPath(run), 'utf8')).toBe('checkout breaks on iPhone\n');
  expect(existsSync(pending('A'))).toBe(false);
});

test('pending feedback written for another stage is dropped, not given to the stage that starts', async () => {
  const env = await atStage('A', 'test', undefined, limits(2));
  const { repo } = env;
  await start(env, 'B');
  await start(env, 'C');
  await reply(env, 'A', 'fail', 'checkout breaks on iPhone'); // parked at build
  writeFileSync(pending('A'), 'stage: review\nstale');
  await ask(env, 'B');
  const run = liveOf(repo, 'A')!;
  expect(run).toMatchObject({ stageId: 'build', state: 'working' });
  expect(existsSync(feedbackPath(run))).toBe(false);
  expect(existsSync(pending('A'))).toBe(false);
});

test('a new Engine on the same store continues parked tickets in order', async () => {
  const env = await atStage('A', 'build', undefined, limits(2));
  const { herdr, repo, clock } = env;
  const run = liveOf(repo, 'A')!;
  await ask(env, 'A');
  await start(env, 'B');
  await start(env, 'C');
  await reply(env, 'A', 'jobs');
  await start(env, 'D');
  expect([stateOf(repo, 'A'), stateOf(repo, 'D')]).toEqual(['queued', 'queued']);
  const fresh: Env = { engine: new Engine({ repo, herdr, clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: fakeGit(repo) }), repo };
  await ask(fresh, 'B');
  expect(repo.getTicket('A')).toMatchObject({ state: 'active', stageId: 'build' });
  expect(herdr.prompts(run.paneId!)).toEqual([answered(repo, run, 'jobs')]);
  expect(stateOf(repo, 'D')).toBe('queued');
  await ask(fresh, 'C');
  expect(repo.getTicket('D')).toMatchObject({ state: 'active', stageId: 'intake' });
  expect(repo.worktreesFor('D').map(w => w.repo)).toEqual(['api', 'web']);
});

test('max_agents caps live agents below max_active_tickets', async () => {
  const env = await setup(limits(5, 2));
  const { repo } = env;
  for (const key of ['A', 'B', 'C']) await start(env, key);
  expect(active(repo)).toEqual(['A', 'B']);
  expect(stateOf(repo, 'C')).toBe('queued');
  await ask(env, 'A');
  expect(active(repo)).toEqual(['B', 'C']);
  await reply(env, 'A', 'jobs'); // two tickets active of five, but two agents live of two
  expect(stateOf(repo, 'A')).toBe('queued');
  expect(liveAgents(repo)).toBe(2);
  await done(env, 'B');
  await done(env, 'B'); // into its gate
  expect(active(repo)).toEqual(['A', 'C']);
  expect(liveAgents(repo)).toBe(2);
});

test('limits are per project', async () => {
  const env = await setup();
  await env.engine.addProject(tempProject({ name: 'other' }));
  for (let i = 1; i <= 6; i++) {
    await start(env, `S-${i}`);
    await start(env, `O-${i}`, 'other');
  }
  const { repo } = env;
  expect(active(repo).length).toBe(5);
  expect(active(repo, 'other').length).toBe(5);
  expect([stateOf(repo, 'S-6'), stateOf(repo, 'O-6')]).toEqual(['queued', 'queued']);
  await ask(env, 'O-1');
  expect(stateOf(repo, 'O-6')).toBe('active');
  expect(stateOf(repo, 'S-6')).toBe('queued');
});

test('a gate and a human-owned stage hold no slot and need none', async () => {
  const env = await atStage('A', 'review', undefined, limits(1));
  const { repo } = env;
  await start(env, 'B');
  expect(stateOf(repo, 'B')).toBe('queued');
  await done(env, 'A'); // review into the human-owned test stage, with B waiting
  expect(repo.getTicket('A')).toMatchObject({ state: 'waiting_human', stageId: 'test' });
  expect(stateOf(repo, 'B')).toBe('active');
  await reply(env, 'A', 'pass'); // pr needs an agent
  expect(repo.getTicket('A')).toMatchObject({ state: 'queued', stageId: 'pr' });
  await done(env, 'B');
  await done(env, 'B'); // into its gate
  expect(repo.getTicket('A')).toMatchObject({ state: 'active', stageId: 'pr' });
  await done(env, 'A'); // pr into its gate
  expect(repo.getTicket('A')).toMatchObject({ state: 'waiting_human', stageId: 'pr' });
  await start(env, 'C');
  expect(stateOf(repo, 'C')).toBe('active');
});

test('a parked ticket can be paused, resumed and moved; the move drops its pending feedback', async () => {
  const env = await atStage('A', 'test', undefined, limits(2));
  const { engine, repo } = env;
  await start(env, 'B');
  await start(env, 'C');
  await reply(env, 'A', 'fail', 'checkout breaks on iPhone');
  await engine.pauseTicket('A');
  expect(stateOf(repo, 'A')).toBe('paused');
  await engine.resumeTicket('A'); // still no slot
  expect(repo.getTicket('A')).toMatchObject({ state: 'queued', stageId: 'build' });
  await engine.moveTicket('A', 'review');
  expect(repo.getTicket('A')).toMatchObject({ state: 'queued', stageId: 'review' });
  expect(existsSync(pending('A'))).toBe(false);
  await ask(env, 'B');
  const run = liveOf(repo, 'A')!;
  expect(run).toMatchObject({ stageId: 'review', state: 'working' });
  expect(existsSync(feedbackPath(run))).toBe(false);
});

test('a paused parked ticket resumed with a free slot goes on at once', async () => {
  const env = await atStage('A', 'build', undefined, limits(2));
  const { engine, herdr, repo } = env;
  const run = liveOf(repo, 'A')!;
  await ask(env, 'A');
  await start(env, 'B');
  await start(env, 'C');
  await reply(env, 'A', 'jobs');
  expect(stateOf(repo, 'A')).toBe('queued');
  await engine.pauseTicket('A');
  await ask(env, 'B'); // a slot frees, but A is paused
  expect(stateOf(repo, 'A')).toBe('paused');
  await engine.resumeTicket('A');
  expect(stateOf(repo, 'A')).toBe('active');
  expect(herdr.prompts(run.paneId!)).toEqual([answered(repo, run, 'jobs')]);
});

test('cancelling a parked ticket drops its pending answer', async () => {
  const env = await atStage('A', 'build', undefined, limits(2));
  const { engine, herdr, repo } = env;
  const run = liveOf(repo, 'A')!;
  await ask(env, 'A');
  await start(env, 'B');
  await start(env, 'C');
  await reply(env, 'A', 'jobs');
  await engine.cancelTicket('A');
  expect(stateOf(repo, 'A')).toBe('cancelled');
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  await ask(env, 'B');
  expect(stateOf(repo, 'A')).toBe('cancelled');
  expect(herdr.prompts(run.paneId!)).toEqual([]);
});

test('cancelling a parked ticket drops its pending feedback', async () => {
  const env = await atStage('A', 'test', undefined, limits(2));
  const { engine, repo } = env;
  await start(env, 'B');
  await start(env, 'C');
  await reply(env, 'A', 'fail', 'checkout breaks on iPhone');
  expect(readFileSync(pending('A'), 'utf8')).toBe('stage: build\ncheckout breaks on iPhone'); // the stage it is for, first
  await engine.cancelTicket('A');
  expect(stateOf(repo, 'A')).toBe('cancelled');
  expect(existsSync(pending('A'))).toBe(false);
});

/** A at build with its agent's ask answered while B and C fill the project: the answer is deferred. */
async function deferredAtBuild(text = 'jobs') {
  const env = await atStage('A', 'build', undefined, limits(2));
  const run = liveOf(env.repo, 'A')!;
  await ask(env, 'A');
  await start(env, 'B');
  await start(env, 'C');
  await reply(env, 'A', text);
  expect(stateOf(env.repo, 'A')).toBe('queued');
  return { ...env, run };
}

/** A stopped at build answered `more rounds` while B and C fill the project: the answer is deferred. */
async function deferredMoreRounds() {
  const env = await atStage('A', 'build', checks(['fail:x', 'fail:y', 'fail:z']), limits(2));
  const run = liveOf(env.repo, 'A')!;
  for (let i = 0; i < 3; i++) {
    edited(env, 'A');
    await done(env, 'A');
  }
  await start(env, 'B');
  await start(env, 'C');
  await reply(env, 'A', 'more rounds');
  expect(stateOf(env.repo, 'A')).toBe('queued');
  return { ...env, run };
}

/** The ticket's run after `run` is a fresh build run whose feedback.md carries `text`; the ask was delivered. */
function restartedWith(repo: Repo, run: StageRun, text: (repo: Repo, run: StageRun) => string) {
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  const again = liveOf(repo, 'A')!;
  expect(again).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
  expect(stateOf(repo, 'A')).toBe('active');
  expect(readFileSync(feedbackPath(again), 'utf8')).toContain(text(repo, run));
  expect(indexOf(repo, 'A', 'ask.deliver')).toBeGreaterThan(indexOf(repo, 'A', 'ask.defer'));
}

test.each([
  ['an answer', deferredAtBuild, (repo: Repo, run: StageRun) => answered(repo, run, 'jobs')],
  ['more rounds', deferredMoreRounds, (_: Repo, run: StageRun) => moreRounds(run, false)],
] as const)('%s deferred, paused, its pane gone, then resumed restarts the stage with it', async (_, arrange, text) => {
  const env = await arrange();
  const { engine, herdr, repo, run } = env;
  await engine.pauseTicket('A');
  herdr.killPane(run.paneId!);
  await ask(env, 'B'); // a slot frees while A is paused
  await engine.resumeTicket('A');
  restartedWith(repo, run, text);
});

test.each([
  ['an answer', deferredAtBuild, (repo: Repo, run: StageRun) => answered(repo, run, 'jobs')],
  ['more rounds', deferredMoreRounds, (_: Repo, run: StageRun) => moreRounds(run, false)],
] as const)('%s deferred whose pane is gone by delivery restarts the stage with it', async (_, arrange, text) => {
  const env = await arrange();
  const { herdr, repo, run } = env;
  herdr.killPane(run.paneId!);
  await ask(env, 'B');
  restartedWith(repo, run, text);
});

test('a parked run whose pane is gone starts its stage again instead of going on in a dead pane', async () => {
  const env = await atStage('A', 'build', undefined, limits(2));
  const { engine, herdr, repo } = env;
  const run = liveOf(repo, 'A')!;
  await engine.pauseTicket('A');
  await start(env, 'B');
  await start(env, 'C');
  await engine.resumeTicket('A'); // no slot: parked with its live run
  expect(repo.getTicket('A')).toMatchObject({ state: 'queued', stageId: 'build' });
  herdr.killPane(run.paneId!);
  await ask(env, 'B');
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  expect(liveOf(repo, 'A')).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working', round: 2 }); // EN-F5.2: the same event as a pane lost while active: it counts, once
  expect(stateOf(repo, 'A')).toBe('active');
  expect(repo.logFor('A').filter(e => e.action === 'recover.interrupt').map(e => e.reason)).toEqual([`the pane of run ${run.id} is gone`]);
});

test('a parked run in its last round whose pane is gone stops for the human when it has its slot: no fresh set of rounds', async () => { // EN-F5.2
  const env = await atStage('A', 'build', undefined, limits(2));
  const { engine, herdr, repo } = env;
  const run = liveOf(repo, 'A')!;
  await engine.pauseTicket('A');
  await start(env, 'B');
  await start(env, 'C');
  await engine.resumeTicket('A');
  repo.updateRun(run.id, { round: 3 }); // build has max_attempts 3 (a resume starts the count again: set after it)
  herdr.killPane(run.paneId!);
  await ask(env, 'B');
  expect(repo.runsFor('A').filter(r => r.stageId === 'build')).toHaveLength(1);
  expect(repo.openAsks().find(a => a.ticket === 'A')).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: interrupted' });
});

test('pending feedback survives a new Engine on the same store', async () => {
  const env = await atStage('A', 'test', undefined, limits(2));
  const { herdr, repo, clock } = env;
  await start(env, 'B');
  await start(env, 'C');
  await reply(env, 'A', 'fail', 'checkout breaks on iPhone');
  const fresh: Env = { engine: new Engine({ repo, herdr, clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: fakeGit(repo) }), repo };
  await ask(fresh, 'B');
  const run = liveOf(repo, 'A')!;
  expect(run).toMatchObject({ stageId: 'build', state: 'working' });
  expect(readFileSync(feedbackPath(run), 'utf8')).toBe('checkout breaks on iPhone\n');
  expect(existsSync(pending('A'))).toBe(false);
});

test('a queued ticket whose stage is gone from its config fails alone, and the next one is continued', async () => {
  const env = await setup(limits(2));
  for (const key of ['A', 'X', 'B', 'C']) await start(env, key);
  const { repo } = env;
  expect([stateOf(repo, 'B'), stateOf(repo, 'C')]).toEqual(['queued', 'queued']);
  repo.setTicketState('B', 'queued', { stageId: 'gone' });
  await ask(env, 'A'); // frees a slot
  await env.engine.idle();
  expect(stateOf(repo, 'B')).toBe('failed');
  expect(repo.getTicket('C')).toMatchObject({ state: 'active', stageId: 'intake' });
});
