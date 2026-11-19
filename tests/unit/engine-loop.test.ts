import { afterEach, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../../src/engine/engine';
import type { Repo } from '../../src/store/repo';
import { atStage, checks, liveRun, runDirOf, started, teardown } from './helpers';

afterEach(teardown);

const pass = { status: 'pass', summary: 'built it' } as const;
const MIN = 60_000;
const OPTIONS = ['more rounds', 'take over', 'cancel'];
const NUDGE = 'If you are finished, run drover done. If you are stuck, run drover ask.';
const actions = (repo: Repo) => repo.logFor('SHOP-1').map(e => e.action);
const worktree = (repo: Repo, name: string) => repo.worktreesFor('SHOP-1').find(w => w.repo === name)!;

test('check waits until herdr stops reporting working', async () => {
  const runner = checks();
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  herdr.setStatus(run.paneId!, 'working');
  await engine.agentDone({ runId: run.id }, pass);
  expect(repo.getRun(run.id)!.state).toBe('checking');
  expect(runner.calls).toEqual([]);
  await engine.tick();
  await engine.herdrChanged();
  expect(runner.calls).toEqual([]);
  herdr.setStatus(run.paneId!, 'idle');
  await engine.herdrChanged();
  expect(runner.calls).toEqual([
    { command: 'true', cwd: worktree(repo, 'api').path },
    { command: 'true', cwd: worktree(repo, 'web').path },
  ]);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified', summary: 'built it' });
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('review');
});

test('a pane gone from herdr no longer counts as working', async () => {
  const runner = checks();
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  herdr.setStatus(run.paneId!, 'working');
  await engine.agentDone({ runId: run.id }, pass);
  herdr.killPane(run.paneId!);
  await engine.tick();
  expect(runner.calls.length).toBe(2);
  expect(repo.getRun(run.id)!.state).toBe('passed');
});

test('a failed snapshot is logged and the check waits for the next tick', async () => {
  const runner = checks();
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  herdr.failNext('snapshot');
  await engine.agentDone({ runId: run.id }, pass);
  expect(repo.getRun(run.id)!.state).toBe('checking');
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'herdr.error', actor: 'daemon', reason: expect.stringContaining('snapshot') });
  expect(runner.calls).toEqual([]);
  await engine.tick();
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
});

test('failure is fed back to the same pane and the round increases', async () => {
  const runner = checks(['fail:boom in api']);
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, pass);
  expect(liveRun(repo)).toMatchObject({ id: run.id, paneId: run.paneId, round: 2, state: 'working', lastOutput: 'boom in api' });
  expect(herdr.prompts(run.paneId!).at(-1)).toBe('The check failed in api:\nboom in api\nFix it, then run drover done again.');
  expect(herdr.calls.some(c => c.method === 'closePane' && c.args[0] === run.paneId)).toBe(false);
  expect(repo.logFor('SHOP-1').find(e => e.action === 'check.fail')).toMatchObject({ actor: 'daemon', reason: 'api' });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'build' });
});

test('pass after a failure is verified', async () => {
  const runner = checks(['fail:x']);
  const { engine, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, pass);
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'fixed' });
  expect(runner.calls.map(c => c.command)).toEqual(['true', 'true', 'true']);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified', round: 2, summary: 'fixed' });
  expect(JSON.parse(readFileSync(join(runDirOf(run), 'result.json'), 'utf8'))).toEqual({ status: 'pass', summary: 'fixed', proof: 'verified', rounds: 2 });
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('review');
  expect(actions(repo).filter(a => a === 'check.pass').length).toBe(2);
});

test('same failure twice stops for no progress on round 2', async () => {
  const runner = checks(['fail:FAIL a.test (12ms)', 'fail:FAIL a.test (93ms)']);
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, pass);
  await engine.agentDone({ runId: run.id }, pass);
  expect(repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 2 });
  const [ask] = repo.openAsks();
  expect(ask).toMatchObject({ ticket: 'SHOP-1', runId: run.id, type: 'choice', title: 'build stopped: no progress', options: OPTIONS });
  expect(ask!.body).toContain('FAIL a.test (93ms)');
  expect(herdr.prompts(run.paneId!).length).toBe(1);
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'stage.stop', actor: 'daemon', reason: 'no progress' });
});

test('three different failures stop for rounds', async () => {
  const runner = checks(['fail:x', 'fail:y', 'fail:z']);
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  for (let i = 0; i < 3; i++) await engine.agentDone({ runId: run.id }, pass);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 3, lastOutput: 'z' });
  expect(repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  const [ask] = repo.openAsks();
  expect(ask).toMatchObject({ type: 'choice', title: 'build stopped: rounds used up', options: OPTIONS });
  expect(ask!.body).toContain('z');
  expect(herdr.prompts(run.paneId!).length).toBe(2);
});

test('setup runs once per worktree before the first check', async () => {
  const runner = checks(['pass', 'pass', 'pass', 'fail:web broken']);
  const { engine, repo, projectRoot } = await atStage('SHOP-1', 'build', runner, { setup: 'scripts/setup.sh' });
  const run = liveRun(repo);
  const api = worktree(repo, 'api').path;
  const web = worktree(repo, 'web').path;
  const setupCmd = `sh '${join(projectRoot, 'scripts/setup.sh')}'`;
  await engine.agentDone({ runId: run.id }, pass);
  expect(repo.getRun(run.id)!.round).toBe(2);
  await engine.agentDone({ runId: run.id }, pass);
  expect(runner.calls).toEqual([
    { command: setupCmd, cwd: api }, { command: 'true', cwd: api },
    { command: setupCmd, cwd: web }, { command: 'true', cwd: web },
    { command: 'true', cwd: api }, { command: 'true', cwd: web },
  ]);
  expect(repo.worktreesFor('SHOP-1').map(w => w.setupDone)).toEqual([true, true]);
  expect(repo.getRun(run.id)!.state).toBe('passed');
});

test('a setup failure is a check failure and setup runs again next round', async () => {
  const runner = checks(['fail:no deps']);
  const { engine, herdr, repo, projectRoot } = await atStage('SHOP-1', 'build', runner, { setup: 'scripts/setup.sh' });
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, pass);
  expect(herdr.prompts(run.paneId!).at(-1)).toBe('The check failed in api:\n[setup failed]\nno deps\nFix it, then run drover done again.');
  expect(worktree(repo, 'api').setupDone).toBe(false);
  await engine.agentDone({ runId: run.id }, pass);
  const setupCmd = `sh '${join(projectRoot, 'scripts/setup.sh')}'`;
  expect(runner.calls.map(c => c.command)).toEqual([setupCmd, setupCmd, 'true', setupCmd, 'true']);
  expect(repo.getRun(run.id)!.state).toBe('passed');
});

test('second repo is not checked when the first fails', async () => {
  const runner = checks(['fail:api broken']);
  const { engine, repo } = await atStage('SHOP-1', 'build', runner);
  await engine.agentDone({ runId: liveRun(repo).id }, pass);
  expect(runner.calls).toEqual([{ command: 'true', cwd: worktree(repo, 'api').path }]);
});

test('a repo pruned at intake is not checked', async () => {
  const runner = checks();
  const { engine, repo } = await started('SHOP-1', {}, runner);
  writeFileSync(`${runDirOf(liveRun(repo))}/repos.json`, '["web"]');
  for (let i = 0; i < 3; i++) await engine.agentDone({ runId: liveRun(repo).id }, pass);
  expect(runner.calls).toEqual([{ command: 'true', cwd: worktree(repo, 'web').path }]);
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('review');
});

test('a runner that throws counts as a failed check', async () => {
  const runner = async () => { throw new Error('spawn failed: no such directory'); };
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, pass);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 2 });
  expect(herdr.prompts(run.paneId!).at(-1)).toContain('spawn failed: no such directory');
});

test('a failed feedback prompt fails the run and the ticket', async () => {
  const runner = checks(['fail:x']);
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  herdr.failNext('prompt');
  await engine.agentDone({ runId: run.id }, pass);
  expect(repo.getRun(run.id)!.state).toBe('failed');
  expect(repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'stage.fail', actor: 'daemon' });
  expect(repo.liveRuns()).toEqual([]);
});

test('round timeout nudges once, then stops', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  clock.t += 30 * MIN;
  await engine.tick();
  expect(herdr.prompts(run.paneId!)).toEqual([]);
  clock.t += 31 * MIN;
  await engine.tick();
  await engine.tick();
  expect(herdr.prompts(run.paneId!)).toEqual([`You have been working for 61 minutes. ${NUDGE}`]);
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'stage.nudge', actor: 'daemon' });
  clock.t += 61 * MIN;
  await engine.tick();
  expect(repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(repo.getRun(run.id)!.state).toBe('working');
  expect(repo.openAsks()).toEqual([expect.objectContaining({ runId: run.id, type: 'choice', title: 'build stopped: timed out', options: OPTIONS })]);
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'stage.stop', reason: 'timed out' });
});

test('no timers run for a ticket that is not active', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  clock.t += 61 * MIN;
  await engine.tick();
  clock.t += 61 * MIN;
  await engine.tick();
  clock.t += 600 * MIN;
  await engine.tick();
  expect(herdr.prompts(run.paneId!).length).toBe(1);
  expect(repo.openAsks().length).toBe(1);
});

test('a new round restarts the round timer', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build', checks(['fail:x']));
  const run = liveRun(repo);
  clock.t += 50 * MIN;
  await engine.agentDone({ runId: run.id }, pass);
  clock.t += 20 * MIN;
  await engine.tick();
  expect(herdr.prompts(run.paneId!).length).toBe(1); // the feedback only
  clock.t += 41 * MIN;
  await engine.tick();
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(`You have been working for 61 minutes. ${NUDGE}`);
});

test('a new engine on an existing store starts the round timer from now', async () => {
  const { herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  clock.t += 100 * MIN;
  const engine = new Engine({ repo, herdr, clock, runCheck: checks(), fakeAgentCommand: id => `fake --run ${id}` });
  await engine.tick();
  expect(herdr.prompts(run.paneId!)).toEqual([]);
  clock.t += 61 * MIN;
  await engine.tick();
  expect(herdr.prompts(run.paneId!).length).toBe(1);
});

test('quiet agent is nudged, then stops', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  herdr.setStatus(run.paneId!, 'idle');
  await engine.herdrChanged();
  clock.t += 30_000;
  await engine.herdrChanged();
  expect(herdr.prompts(run.paneId!)).toEqual([]);
  clock.t += 30_000;
  herdr.setStatus(run.paneId!, 'done');
  await engine.herdrChanged();
  expect(herdr.prompts(run.paneId!)).toEqual([`You have been working for 1 minutes. ${NUDGE}`]);
  clock.t += 4 * MIN;
  await engine.tick();
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  clock.t += 1 * MIN;
  await engine.tick();
  expect(herdr.prompts(run.paneId!).length).toBe(1);
  expect(repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(repo.openAsks()[0]).toMatchObject({ title: 'build stopped: timed out', type: 'choice' });
});

test('an agent that works between quiet snapshots is not nudged', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  herdr.setStatus(run.paneId!, 'idle');
  await engine.herdrChanged();
  clock.t += 40_000;
  herdr.setStatus(run.paneId!, 'working');
  await engine.herdrChanged();
  clock.t += 40_000;
  herdr.setStatus(run.paneId!, 'idle');
  await engine.tick();
  expect(herdr.prompts(run.paneId!)).toEqual([]);
  clock.t += 60_000;
  await engine.tick();
  expect(herdr.prompts(run.paneId!).length).toBe(1);
});

test('a failed nudge fails the run and the ticket', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  herdr.failNext('prompt');
  clock.t += 61 * MIN;
  await engine.tick();
  expect(repo.getRun(run.id)!.state).toBe('failed');
  expect(repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'stage.fail' });
});

test('a stage without check passes as reported', async () => {
  const runner = checks(['fail:never used']);
  const { engine, repo } = await started('SHOP-1', {}, runner);
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, pass);
  expect(runner.calls).toEqual([]);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'reported' });
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('spec');
});
