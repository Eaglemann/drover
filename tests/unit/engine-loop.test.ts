import { afterEach, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckRunner } from '../../src/engine/check';
import { Engine } from '../../src/engine/engine';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, checks, liveRun, runDirOf, setup, started, teardown } from './helpers';

afterEach(teardown);

const pass = { status: 'pass', summary: 'built it' } as const;
const MIN = 60_000;
const OPTIONS = ['more rounds', 'take over', 'cancel'];
const NUDGE = 'If you are finished, run drover done. If you are stuck, run drover ask.';
const actions = (repo: Repo, key = 'SHOP-1') => repo.logFor(key).map(e => e.action);
const worktree = (repo: Repo, name: string, key = 'SHOP-1') => repo.worktreesFor(key).find(w => w.repo === name)!;

// Checks run outside the queue: these wait until any check an operation started has been applied.
async function done(engine: Engine, runId: number, r: { status: 'pass' | 'reject'; summary: string } = pass) {
  await engine.agentDone({ runId }, r);
  await engine.idle();
}
async function tick(engine: Engine) {
  await engine.tick();
  await engine.idle();
}
async function changed(engine: Engine) {
  await engine.herdrChanged();
  await engine.idle();
}
async function until(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await Bun.sleep(1);
  expect(cond()).toBe(true);
}

/** A runner whose first call waits until `release()`; every call passes. */
function blockedFirst() {
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  const calls: string[] = [];
  const runner: CheckRunner = async (_command, cwd) => {
    calls.push(cwd);
    if (calls.length === 1) await gate;
    return { code: 0, output: '', timedOut: false };
  };
  return { runner, calls, release };
}

/** Two tickets on one engine, both at build. */
async function twoAtBuild(runner?: CheckRunner) {
  const env = await setup({}, runner);
  const { engine, repo } = env;
  for (const key of ['SHOP-1', 'SHOP-2']) {
    await engine.addTicket({ project: 'shop', key, title: `Ticket ${key}`, body: 'Body' });
    await engine.startTicket(key);
  }
  const runOf = (key: string) => repo.liveRuns().find(r => r.ticket === key)!;
  for (const key of ['SHOP-1', 'SHOP-2']) {
    while (repo.getTicket(key)!.stageId !== 'build') {
      if (repo.getTicket(key)!.state === 'waiting_human') await answer(engine, repo, key, 'approve'); // the spec gate
      else await done(engine, runOf(key).id);
    }
  }
  return { ...env, runOf };
}

test('check waits until herdr stops reporting working', async () => {
  const runner = checks();
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  herdr.setStatus(run.paneId!, 'working');
  await done(engine, run.id);
  expect(repo.getRun(run.id)!.state).toBe('checking');
  expect(runner.calls).toEqual([]);
  await tick(engine);
  await changed(engine);
  expect(runner.calls).toEqual([]);
  herdr.setStatus(run.paneId!, 'idle');
  await changed(engine);
  expect(runner.calls).toEqual([
    { command: 'true', cwd: worktree(repo, 'api').path },
    { command: 'true', cwd: worktree(repo, 'web').path },
  ]);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified', summary: 'built it' });
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('review');
});

test('the pre-check wait is forced after 60 seconds', async () => {
  const runner = checks();
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  herdr.setStatus(run.paneId!, 'working');
  await done(engine, run.id);
  clock.t += 59_000;
  await tick(engine);
  expect(runner.calls).toEqual([]);
  expect(actions(repo)).not.toContain('check.forced');
  clock.t += 2_000;
  await tick(engine);
  expect(runner.calls.length).toBe(2);
  expect(repo.logFor('SHOP-1').find(e => e.action === 'check.forced')).toMatchObject({ actor: 'daemon' });
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
});

test('a pane gone from herdr no longer counts as working', async () => {
  const runner = checks();
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  herdr.setStatus(run.paneId!, 'working');
  await done(engine, run.id);
  herdr.killPane(run.paneId!);
  await tick(engine);
  expect(runner.calls.length).toBe(2);
  expect(repo.getRun(run.id)!.state).toBe('passed');
});

test('a failed snapshot is logged and the check waits for the next tick', async () => {
  const runner = checks();
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  herdr.failNext('snapshot');
  await done(engine, run.id);
  expect(repo.getRun(run.id)!.state).toBe('checking');
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'herdr.error', actor: 'daemon', reason: expect.stringContaining('snapshot') });
  expect(runner.calls).toEqual([]);
  await tick(engine);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
});

test('a check in flight does not hold up another ticket', async () => {
  const { runner, calls, release } = blockedFirst();
  const { engine, repo, runOf } = await twoAtBuild(runner);
  const a = runOf('SHOP-1');
  await engine.agentDone({ runId: a.id }, pass);
  await until(() => calls.length === 1);
  const b = runOf('SHOP-2');
  await engine.agentDone({ runId: b.id }, pass);
  await until(() => repo.getTicket('SHOP-2')!.stageId === 'review');
  expect(repo.getRun(b.id)).toMatchObject({ state: 'passed', proof: 'verified' });
  expect(repo.getRun(a.id)!.state).toBe('checking');
  await engine.tick(); // must not start a second check for A (no idle(): A's check is still held)
  expect(calls.filter(c => c === worktree(repo, 'api').path).length).toBe(1);
  release();
  await engine.idle();
  expect(repo.getRun(a.id)).toMatchObject({ state: 'passed', proof: 'verified' });
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('review');
});

test('a check result arriving after the ticket left active is discarded', async () => {
  const { runner, release } = blockedFirst();
  const { engine, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, pass);
  repo.updateTicket('SHOP-1', { state: 'paused' });
  release();
  await engine.idle();
  expect(repo.getRun(run.id)).toMatchObject({ state: 'checking', proof: null });
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'check.discard', actor: 'daemon' });
  expect(actions(repo)).not.toContain('check.pass');
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'paused', stageId: 'build' });
});

test('a check result from an earlier round is discarded and frees the slot', async () => {
  const { runner, calls, release } = blockedFirst();
  const { engine, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, pass);
  await until(() => calls.length === 1);
  repo.updateRun(run.id, { round: 2 }); // a later path restarted the round while the check ran
  await engine.tick(); // the slot is busy: no second check
  expect(calls.length).toBe(1);
  release();
  await engine.idle();
  expect(calls.length).toBe(2); // the held check finished both repos
  expect(repo.getRun(run.id)).toMatchObject({ state: 'checking', round: 2, proof: null });
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'check.discard', actor: 'daemon', reason: expect.stringContaining('round 1') });
  await tick(engine);
  expect(calls.length).toBe(4);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified', round: 2 });
});

test('a check whose repos were all pruned passes as reported', async () => {
  const runner = checks();
  const { engine, repo } = await started('SHOP-1', {
    stages: [
      { id: 'intake', owner: 'planner', prompt: 'prompts/intake.md' },
      { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', check: { web: 'true' } },
    ],
  }, runner);
  writeFileSync(`${runDirOf(liveRun(repo))}/repos.json`, '["api"]');
  await done(engine, liveRun(repo).id);
  const build = liveRun(repo);
  await done(engine, build.id);
  expect(runner.calls).toEqual([]);
  expect(repo.getRun(build.id)).toMatchObject({ state: 'passed', proof: 'reported' });
  expect(repo.logFor('SHOP-1').find(e => e.action === 'check.skip')).toMatchObject({ actor: 'daemon', reason: 'no worktree for any checked repo' });
  expect(repo.getTicket('SHOP-1')!.state).toBe('done');
});

test('a check outcome that cannot be applied fails the run instead of re-checking', async () => {
  const runner = checks();
  const { engine, repo } = await started('SHOP-1', {
    stages: [
      { id: 'intake', owner: 'planner', prompt: 'prompts/intake.md', check: { api: 'true' } },
      { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' },
    ],
  }, runner);
  const run = liveRun(repo);
  writeFileSync(`${runDirOf(run)}/repos.json`, '{oops');
  await done(engine, run.id);
  expect(repo.getRun(run.id)!.state).toBe('failed');
  expect(repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'stage.fail', actor: 'daemon' });
  await tick(engine);
  expect(runner.calls.length).toBe(1);
});

test('failure is fed back to the same pane and the round increases', async () => {
  const runner = checks(['fail:boom in api']);
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  await done(engine, run.id);
  expect(liveRun(repo)).toMatchObject({ id: run.id, paneId: run.paneId, round: 2, state: 'working', lastOutput: 'api\nboom in api' });
  expect(herdr.prompts(run.paneId!).at(-1)).toBe('The check failed in api:\nboom in api\nFix it, then run drover done again.');
  expect(herdr.calls.filter(c => c.method === 'prompt').at(-1)!.args[2]).toEqual({ fake: true }); // the fixture's personas are fake
  expect(herdr.calls.some(c => c.method === 'closePane' && c.args[0] === run.paneId)).toBe(false);
  expect(repo.logFor('SHOP-1').find(e => e.action === 'check.fail')).toMatchObject({ actor: 'daemon', reason: 'api' });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'build' });
});

test('pass after a failure is verified', async () => {
  const runner = checks(['fail:x']);
  const { engine, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  await done(engine, run.id);
  await done(engine, run.id, { status: 'pass', summary: 'fixed' });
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
  await done(engine, run.id);
  await done(engine, run.id);
  expect(repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 2 });
  const [ask] = repo.openAsks();
  expect(ask).toMatchObject({ ticket: 'SHOP-1', runId: run.id, type: 'choice', title: 'build stopped: no progress', options: OPTIONS });
  expect(ask!.body).toContain('FAIL a.test (93ms)');
  expect(herdr.prompts(run.paneId!).length).toBe(1);
  // stage.stop comes before the ask it raises, so recovery can tell a stop whose ask was never stored
  expect(repo.logFor('SHOP-1').slice(-2)).toEqual([
    expect.objectContaining({ action: 'stage.stop', actor: 'daemon', reason: 'no progress' }),
    expect.objectContaining({ action: 'ask.raise', actor: 'daemon' }),
  ]);
});

test('the same output from another repo is progress', async () => {
  const runner = checks(['fail:same', 'pass', 'fail:same']);
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  await done(engine, run.id);
  await done(engine, run.id);
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 3, lastOutput: 'web\nsame' });
  expect(herdr.prompts(run.paneId!).at(-1)).toContain('The check failed in web');
  expect(repo.openAsks()).toEqual([]);
});

test('three different failures stop for rounds', async () => {
  const runner = checks(['fail:x', 'fail:y', 'fail:z']);
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  for (let i = 0; i < 3; i++) await done(engine, run.id);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 3, lastOutput: 'api\nz' });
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
  await done(engine, run.id);
  expect(repo.getRun(run.id)!.round).toBe(2);
  await done(engine, run.id);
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
  await done(engine, run.id);
  expect(herdr.prompts(run.paneId!).at(-1)).toBe('The check failed in api:\n[setup failed]\nno deps\nFix it, then run drover done again.');
  expect(repo.getRun(run.id)!.lastOutput).toBe('api\n[setup failed]\nno deps');
  expect(worktree(repo, 'api').setupDone).toBe(false);
  await done(engine, run.id);
  const setupCmd = `sh '${join(projectRoot, 'scripts/setup.sh')}'`;
  expect(runner.calls.map(c => c.command)).toEqual([setupCmd, setupCmd, 'true', setupCmd, 'true']);
  expect(repo.getRun(run.id)!.state).toBe('passed');
});

test('second repo is not checked when the first fails', async () => {
  const runner = checks(['fail:api broken']);
  const { engine, repo } = await atStage('SHOP-1', 'build', runner);
  await done(engine, liveRun(repo).id);
  expect(runner.calls).toEqual([{ command: 'true', cwd: worktree(repo, 'api').path }]);
});

test('a repo pruned at intake is not checked', async () => {
  const runner = checks();
  const { engine, repo } = await started('SHOP-1', {}, runner);
  writeFileSync(`${runDirOf(liveRun(repo))}/repos.json`, '["web"]');
  await done(engine, liveRun(repo).id);
  await done(engine, liveRun(repo).id);
  await answer(engine, repo, 'SHOP-1', 'approve'); // the spec gate
  await done(engine, liveRun(repo).id);
  expect(runner.calls).toEqual([{ command: 'true', cwd: worktree(repo, 'web').path }]);
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('review');
});

test('a runner that throws counts as a failed check', async () => {
  const runner = async () => { throw new Error('spawn failed: no such directory'); };
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  await done(engine, run.id);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 2 });
  expect(herdr.prompts(run.paneId!).at(-1)).toContain('[check runner error] spawn failed: no such directory');
});

test('a failed feedback prompt fails the run and the ticket', async () => {
  const runner = checks(['fail:x']);
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  herdr.failNext('prompt');
  await done(engine, run.id);
  expect(repo.getRun(run.id)!.state).toBe('failed');
  expect(repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'stage.fail', actor: 'daemon' });
  expect(repo.liveRuns()).toEqual([]);
});

test('round timeout nudges once, then stops', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  clock.t += 30 * MIN;
  await tick(engine);
  expect(herdr.prompts(run.paneId!)).toEqual([]);
  clock.t += 31 * MIN;
  await tick(engine);
  await tick(engine);
  expect(herdr.prompts(run.paneId!)).toEqual([`You have been working for 61 minutes. ${NUDGE}`]);
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'stage.nudge', actor: 'daemon' });
  clock.t += 61 * MIN;
  await tick(engine);
  expect(repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(repo.getRun(run.id)!.state).toBe('working');
  expect(repo.openAsks()).toEqual([expect.objectContaining({ runId: run.id, type: 'choice', title: 'build stopped: timed out', options: OPTIONS })]);
  expect(repo.logFor('SHOP-1').slice(-2).map(e => `${e.action} ${e.reason}`)).toEqual(['stage.stop timed out', 'ask.raise choice: build stopped: timed out']);
});

test('a quiet nudge does not shorten the round', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  herdr.setStatus(run.paneId!, 'idle');
  await changed(engine);
  clock.t += 60_000;
  await changed(engine);
  expect(herdr.prompts(run.paneId!)).toEqual([`You have been working for 1 minutes. ${NUDGE}`]);
  herdr.setStatus(run.paneId!, 'working');
  clock.t = 2 * MIN;
  await changed(engine);
  clock.t = 61 * MIN;
  await tick(engine);
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(`You have been working for 61 minutes. ${NUDGE}`);
  clock.t = 119 * MIN;
  await tick(engine);
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(herdr.prompts(run.paneId!).length).toBe(2);
  clock.t = 121 * MIN;
  await tick(engine);
  expect(repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(repo.openAsks()[0]).toMatchObject({ title: 'build stopped: timed out' });
});

test('an agent seen working again can be quiet-nudged again', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  herdr.setStatus(run.paneId!, 'idle');
  await changed(engine);
  clock.t += 60_000;
  await changed(engine);
  herdr.setStatus(run.paneId!, 'working');
  clock.t += 60_000;
  await changed(engine);
  herdr.setStatus(run.paneId!, 'idle');
  clock.t += 60_000;
  await changed(engine);
  clock.t += 60_000;
  await changed(engine);
  expect(herdr.prompts(run.paneId!).length).toBe(2);
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
});

test('a timeout after a failed check asks with the raw output', async () => {
  const { engine, repo, clock } = await atStage('SHOP-1', 'build', checks(['fail:FAIL a.test (12ms)']));
  await done(engine, liveRun(repo).id);
  clock.t += 61 * MIN;
  await tick(engine);
  clock.t += 61 * MIN;
  await tick(engine);
  expect(repo.openAsks()[0]).toMatchObject({ title: 'build stopped: timed out', body: 'FAIL a.test (12ms)' });
});

test('a broken ticket does not stop the review of the others', async () => {
  const { engine, herdr, repo, clock, runOf } = await twoAtBuild();
  const cfg = repo.getTicket('SHOP-1')!.config!;
  repo.updateTicket('SHOP-1', { config: { ...cfg, stages: cfg.stages.filter(s => s.id !== 'build') } });
  clock.t += 61 * MIN;
  await tick(engine);
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'review.error', actor: 'daemon', reason: expect.stringContaining('build') });
  expect(herdr.prompts(runOf('SHOP-2').paneId!)).toEqual([`You have been working for 61 minutes. ${NUDGE}`]);
});

test('no timers run for a ticket that is not active', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  clock.t += 61 * MIN;
  await tick(engine);
  clock.t += 61 * MIN;
  await tick(engine);
  clock.t += 600 * MIN;
  await tick(engine);
  expect(herdr.prompts(run.paneId!).length).toBe(1);
  expect(repo.openAsks().length).toBe(1);
});

test('a new round restarts the round timer', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build', checks(['fail:x']));
  const run = liveRun(repo);
  clock.t += 50 * MIN;
  await done(engine, run.id);
  clock.t += 20 * MIN;
  await tick(engine);
  expect(herdr.prompts(run.paneId!).length).toBe(1); // the feedback only
  clock.t += 41 * MIN;
  await tick(engine);
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(`You have been working for 61 minutes. ${NUDGE}`);
});

test('a new engine on an existing store starts the round timer from now', async () => {
  const { herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  clock.t += 100 * MIN;
  const engine = new Engine({ repo, herdr, clock, runCheck: checks(), fakeAgentCommand: id => `fake --run ${id}` });
  await tick(engine);
  expect(herdr.prompts(run.paneId!)).toEqual([]);
  clock.t += 61 * MIN;
  await tick(engine);
  expect(herdr.prompts(run.paneId!).length).toBe(1);
});

test('quiet agent is nudged, then stops', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  herdr.setStatus(run.paneId!, 'idle');
  await changed(engine);
  clock.t += 30_000;
  await changed(engine);
  expect(herdr.prompts(run.paneId!)).toEqual([]);
  clock.t += 30_000;
  herdr.setStatus(run.paneId!, 'done');
  await changed(engine);
  expect(herdr.prompts(run.paneId!)).toEqual([`You have been working for 1 minutes. ${NUDGE}`]);
  clock.t += 4 * MIN;
  await tick(engine);
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  clock.t += 1 * MIN;
  await tick(engine);
  expect(herdr.prompts(run.paneId!).length).toBe(1);
  expect(repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(repo.openAsks()[0]).toMatchObject({ title: 'build stopped: timed out', type: 'choice' });
});

test('an agent that works between quiet snapshots is not nudged', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  herdr.setStatus(run.paneId!, 'idle');
  await changed(engine);
  clock.t += 40_000;
  herdr.setStatus(run.paneId!, 'working');
  await changed(engine);
  clock.t += 40_000;
  herdr.setStatus(run.paneId!, 'idle');
  await tick(engine);
  expect(herdr.prompts(run.paneId!)).toEqual([]);
  clock.t += 60_000;
  await tick(engine);
  expect(herdr.prompts(run.paneId!).length).toBe(1);
});

test('a failed nudge fails the run and the ticket', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  herdr.failNext('prompt');
  clock.t += 61 * MIN;
  await tick(engine);
  expect(repo.getRun(run.id)!.state).toBe('failed');
  expect(repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'stage.fail' });
});

test('a stage without check passes as reported', async () => {
  const runner = checks(['fail:never used']);
  const { engine, repo } = await started('SHOP-1', {}, runner);
  const run = liveRun(repo);
  await done(engine, run.id);
  expect(runner.calls).toEqual([]);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'reported' });
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('spec');
});
