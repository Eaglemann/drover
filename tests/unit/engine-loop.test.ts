import { afterEach, expect, test } from 'bun:test';
import { lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliPath } from '../../src/agents/channel';
import type { CheckRunner } from '../../src/engine/check';
import { Engine } from '../../src/engine/engine';
import { readTicketRepos, writeRepos } from '../../src/engine/folder';
import { pruneWorktrees } from '../../src/engine/worktrees';
import { FakePr } from '../../src/pr/fake';
import type { Repo } from '../../src/store/repo';
import { ticketDir } from '../../src/paths';
import { answer, atStage, checks, edited, fakeGit, liveRun, resultPath, runDirOf, setup, started, teardown, writeDefaultScope } from './helpers';

afterEach(teardown);

const pass = { status: 'pass', summary: 'built it' } as const;
const MIN = 60_000;
const OPTIONS = ['more rounds', 'take over', 'cancel'];
const NUDGE = (id: number) => `If you are finished, run ${cliPath(id)} done. If you are stuck, run ${cliPath(id)} ask.`;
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
      else {
        if (runOf(key).stageId === 'spec') writeDefaultScope(runOf(key));
        await done(engine, runOf(key).id);
      }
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

test('a pane gone from herdr no longer counts as working: its run is interrupted, not checked', async () => {
  const runner = checks();
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  herdr.setStatus(run.paneId!, 'working');
  await done(engine, run.id);
  herdr.killPane(run.paneId!);
  await tick(engine);
  expect(runner.calls.length).toBe(0);
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  expect(liveRun(repo)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
});

test('a failed snapshot is logged and the check waits for the next tick', async () => {
  const runner = checks();
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  herdr.failNext('snapshot');
  await done(engine, run.id);
  expect(repo.getRun(run.id)!.state).toBe('checking');
  expect(repo.logFor(null).at(-1)).toMatchObject({ action: 'herdr.error', actor: 'daemon', reason: expect.stringContaining('snapshot') });
  expect(runner.calls).toEqual([]);
  await tick(engine);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
});

test('a herdr that cannot be read is logged when that starts and when it ends, not on every tick', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const failing = herdr.snapshot.bind(herdr);
  let broken = true;
  herdr.snapshot = async () => {
    if (broken) throw new Error('herdr is down');
    return failing();
  };
  for (let i = 0; i < 5; i++) await tick(engine);
  await changed(engine);
  const daemonLog = () => repo.logFor(null).map(e => `${e.action} ${e.reason}`);
  expect(daemonLog()).toEqual(['herdr.error snapshot: herdr is down']);
  broken = false;
  await tick(engine);
  await tick(engine);
  expect(daemonLog()).toEqual(['herdr.error snapshot: herdr is down', 'herdr.ok snapshot']);
  broken = true;
  await tick(engine);
  expect(daemonLog().length).toBe(3);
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
  repo.setTicketState('SHOP-1', 'paused');
  release();
  await engine.idle();
  expect(repo.getRun(run.id)).toMatchObject({ state: 'checking', proof: null });
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'check.discard', actor: 'daemon' });
  expect(actions(repo)).not.toContain('check.pass');
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'paused', stageId: 'build' });
});

test('herdr events that arrive together are reviewed once, with one snapshot', async () => {
  const { engine, herdr } = await atStage('SHOP-1', 'build');
  const snapshots = () => herdr.calls.filter(c => c.method === 'snapshot').length;
  const before = snapshots();
  const all = Array.from({ length: 50 }, () => engine.herdrChanged());
  await Promise.all(all);
  await engine.idle();
  expect(snapshots() - before).toBe(1);
  await engine.herdrChanged(); // a later event is reviewed again
  expect(snapshots() - before).toBe(2);
});

test('a stopping daemon kills checks in flight; the run stays checking and the next daemon checks again', async () => {
  const { runner, calls, kills } = blockedFirst();
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, pass);
  await until(() => calls.length === 1);
  engine.killChecks();
  await engine.idle(); // nothing releases the check: this returns only because it was killed
  expect(kills).toHaveLength(1);
  expect(calls).toHaveLength(1);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'checking', round: 1, proof: null });
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(actions(repo)).not.toContain('check.fail'); // a killed check is not a failed one
  expect(herdr.prompts(run.paneId!)).toEqual([]);
  const next = checks();
  const restarted = new Engine({ repo, herdr, clock, runCheck: next, fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: fakeGit(repo) });
  await restarted.reconcile();
  await tick(restarted);
  expect(next.calls).toHaveLength(2);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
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
  expect(repo.logFor('SHOP-1').at(-2)).toMatchObject({ action: 'stage.fail', actor: 'daemon' });
  await tick(engine);
  expect(runner.calls.length).toBe(1);
});

test('failure is fed back to the same pane and the round increases', async () => {
  const runner = checks(['fail:boom in api']);
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  await done(engine, run.id);
  expect(liveRun(repo)).toMatchObject({ id: run.id, paneId: run.paneId, round: 2, state: 'working', lastOutput: 'api\nboom in api' });
  const file = join(ticketDir('SHOP-1'), 'notes', '03-01-check-output.txt');
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(`The check failed in api. Its output is in ${file}. Fix it, then run ${cliPath(run.id)} done again.`);
  expect(readFileSync(file, 'utf8')).toBe('boom in api');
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
  expect(JSON.parse(readFileSync(resultPath(run), 'utf8'))).toEqual({ status: 'pass', summary: 'fixed', proof: 'verified', rounds: 2 });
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
  const env = await atStage('SHOP-1', 'build', runner);
  const { engine, herdr, repo } = env;
  const run = liveRun(repo);
  await done(engine, run.id);
  edited(env, 'SHOP-1');
  await done(engine, run.id);
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 3, lastOutput: 'web\nsame' });
  expect(herdr.prompts(run.paneId!).at(-1)).toContain('The check failed in web');
  expect(repo.openAsks()).toEqual([]);
});

test('three different failures stop for rounds', async () => {
  const runner = checks(['fail:x', 'fail:y', 'fail:z']);
  const env = await atStage('SHOP-1', 'build', runner);
  const { engine, herdr, repo } = env;
  const run = liveRun(repo);
  for (let i = 0; i < 3; i++) {
    edited(env, 'SHOP-1');
    await done(engine, run.id);
  }
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 3, lastOutput: 'api\nz' });
  expect(repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  const [ask] = repo.openAsks();
  expect(ask).toMatchObject({ type: 'choice', title: 'build stopped: rounds used up', options: OPTIONS });
  expect(ask!.body).toContain('z');
  expect(herdr.prompts(run.paneId!).length).toBe(2);
});

const SETUP = { setup: 'scripts/setup.sh' };
const setupCmd = () => `sh '${join(ticketDir('SHOP-1'), 'setup.sh')}'`;

/** SHOP-1 with `setup`, its builder a claude persona, passed through intake and spec up to the build stage's start. */
async function toBuild(runner: CheckRunner, wait = true) {
  const env = await setup(SETUP, runner);
  const { engine, repo, projectRoot } = env;
  writeFileSync(`${projectRoot}/personas/minimalist.md`, '---\nagent: claude\ncan: [read_code, edit_code, run_tests, commit]\n---\nYou build.\n');
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  await engine.startTicket('SHOP-1');
  await done(engine, liveRun(repo).id); // intake
  writeDefaultScope(liveRun(repo));
  await done(engine, liveRun(repo).id); // spec, to its gate
  const gate = repo.openAsks()[0]!;
  if (wait) await answer(engine, repo, 'SHOP-1', 'approve');
  else await engine.answerAsk(gate.id, { answer: 'approve' });
  return env;
}

test('setup runs before the builder starts, not before the planner', async () => {
  const order: string[] = [];
  const runner: CheckRunner = (command, cwd) => {
    order.push(`${command} in ${cwd}`);
    return { result: Promise.resolve({ code: 0, output: '', timedOut: false }), kill() {} };
  };
  const env = await setup(SETUP, runner);
  const { engine, herdr, repo, projectRoot } = env;
  writeFileSync(`${projectRoot}/personas/minimalist.md`, '---\nagent: claude\ncan: [read_code, edit_code, run_tests, commit]\n---\nYou build.\n');
  const startAgent = herdr.startAgent.bind(herdr);
  herdr.startAgent = async (paneId, kind, args) => {
    order.push(`startAgent ${kind}`);
    return startAgent(paneId, kind, args);
  };
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  await engine.startTicket('SHOP-1');
  await done(engine, liveRun(repo).id); // intake
  writeDefaultScope(liveRun(repo));
  await done(engine, liveRun(repo).id); // spec, to its gate
  expect(order).toEqual([]);
  await answer(engine, repo, 'SHOP-1', 'approve');
  expect(order).toEqual([`${setupCmd()} in ${worktree(repo, 'api').path}`, `${setupCmd()} in ${worktree(repo, 'web').path}`, 'startAgent claude']);
  // The copy taken when the ticket started runs, from the ticket folder.
  expect(readFileSync(join(ticketDir('SHOP-1'), 'setup.sh'), 'utf8')).toContain('fixture setup script');
  expect(repo.worktreesFor('SHOP-1').map(w => w.setupDone)).toEqual([true, true]);
  expect(liveRun(repo)).toMatchObject({ stageId: 'build', state: 'working' });
  await done(engine, liveRun(repo).id);
  expect(order.slice(3)).toEqual([`true in ${worktree(repo, 'api').path}`, `true in ${worktree(repo, 'web').path}`]); // set up already: the check only
});

test('a failing setup fails the ticket with the output in a note', async () => {
  const { herdr, repo } = await toBuild(checks(['pass', 'fail:no deps in web']));
  const run = repo.runsFor('SHOP-1').at(-1)!;
  expect(run).toMatchObject({ stageId: 'build', n: 3, state: 'failed', paneId: null });
  expect(repo.getTicket('SHOP-1')!.state).toBe('failed');
  const file = join(ticketDir('SHOP-1'), 'notes', '03-01-setup-output.txt');
  expect(readFileSync(file, 'utf8')).toBe('no deps in web');
  expect(repo.openAsks()).toEqual([expect.objectContaining({ kind: 'failed', body: `setup failed in web; its output is in ${file}` })]);
  expect(repo.worktreesFor('SHOP-1').map(w => [w.repo, w.setupDone])).toEqual([['api', true], ['web', false]]);
  expect(herdr.calls.some(c => c.method === 'startAgent')).toBe(false);
});

test('cancel during setup kills it and starts no agent', async () => {
  const { runner, calls, kills } = blockedFirst();
  const { engine, herdr, repo } = await toBuild(runner, false);
  await until(() => calls.length === 1);
  const run = liveRun(repo);
  expect(run).toMatchObject({ stageId: 'build', state: 'starting', paneId: null });
  const splits = herdr.calls.filter(c => c.method === 'splitPane').length;
  await engine.cancelTicket('SHOP-1');
  await engine.idle();
  expect(kills).toHaveLength(1);
  expect(calls).toHaveLength(1); // the second worktree's setup never started
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  expect(repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  expect(herdr.calls.filter(c => c.method === 'splitPane').length).toBe(splits);
  expect(herdr.calls.some(c => c.method === 'startAgent')).toBe(false);
  expect(actions(repo)).toContain('setup.discard');
});

test('pause during setup kills it; resume starts the stage again, setup first', async () => {
  const { runner, calls, kills } = blockedFirst();
  const { engine, herdr, repo } = await toBuild(runner, false);
  await until(() => calls.length === 1);
  const run = liveRun(repo);
  await engine.pauseTicket('SHOP-1');
  await engine.idle();
  expect(kills).toHaveLength(1);
  expect(repo.getRun(run.id)!.state).toBe('starting');
  expect(herdr.calls.some(c => c.method === 'startAgent')).toBe(false);
  await engine.resumeTicket('SHOP-1');
  await engine.idle();
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  expect(liveRun(repo)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
  expect(calls).toHaveLength(3); // api killed, then api and web again
  expect(herdr.calls.filter(c => c.method === 'startAgent')).toHaveLength(1);
});

test('move during setup kills it and the moved-to stage starts', async () => {
  const { runner, calls, kills } = blockedFirst();
  const { engine, repo } = await toBuild(runner, false);
  await until(() => calls.length === 1);
  const run = liveRun(repo);
  await engine.moveTicket('SHOP-1', 'spec');
  await engine.idle();
  expect(kills).toHaveLength(1);
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  expect(liveRun(repo)).toMatchObject({ stageId: 'spec', state: 'working' });
});

test('a reconcile while setup runs leaves it to go on', async () => {
  const { runner, calls, kills, release } = blockedFirst();
  const { engine, repo } = await toBuild(runner, false);
  await until(() => calls.length === 1);
  const run = liveRun(repo);
  await engine.reconcile('reconnect');
  expect(kills).toEqual([]);
  release();
  await engine.idle();
  expect(liveRun(repo)).toMatchObject({ id: run.id, state: 'working' });
});

test('setup is not run again in a worktree already set up, and not at all without `setup`', async () => {
  const runner = checks();
  const { engine, repo } = await toBuild(runner);
  const run = liveRun(repo);
  await engine.moveTicket('SHOP-1', 'build');
  await engine.idle();
  expect(liveRun(repo)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
  expect(runner.calls.map(c => c.command)).toEqual([setupCmd(), setupCmd()]);
  const plain = checks();
  await atStage('SHOP-2', 'build', plain);
  expect(plain.calls).toEqual([]);
});

test('a crash after the intake pass still prunes', async () => {
  const { herdr, repo, clock } = await started('SHOP-1');
  const run = liveRun(repo);
  // What the daemon leaves when it dies right after recording the pass: the list kept, nothing pruned.
  writeRepos('SHOP-1', ['api']);
  repo.setRunState(run.id, 'passed', { proof: 'reported', summary: 'ok', endedAt: 0 });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'intake' });
  expect(repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['api', 'web']);
  const fresh = new Engine({ repo, herdr, clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: fakeGit(repo) });
  await fresh.reconcile();
  await fresh.idle();
  expect(repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['api']);
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'spec' });
  expect(liveRun(repo)).toMatchObject({ stageId: 'spec', state: 'working' });
});

test('an intake pass keeps its repo list in the ticket folder before it prunes', async () => {
  const { engine, repo } = await started('SHOP-1');
  writeFileSync(`${runDirOf(liveRun(repo))}/repos.json`, '["web", "nope"]');
  await done(engine, liveRun(repo).id);
  expect(readTicketRepos('SHOP-1')).toEqual(['web']);
  expect(repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['web']);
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
  writeDefaultScope(liveRun(repo));
  await done(engine, liveRun(repo).id);
  await answer(engine, repo, 'SHOP-1', 'approve'); // the spec gate
  await done(engine, liveRun(repo).id);
  expect(runner.calls).toEqual([{ command: 'true', cwd: worktree(repo, 'web').path }]);
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('review');
});

test('a worktree list that cannot be written at the intake prune is logged, and the next stage starts', async () => { // Task 8 re-review, minor 2
  const { engine, herdr, repo } = await started('SHOP-1');
  writeFileSync(`${runDirOf(liveRun(repo))}/repos.json`, '["web"]');
  const list = join(ticketDir('SHOP-1'), 'worktrees.txt');
  const remove = herdr.removeWorktree.bind(herdr);
  herdr.removeWorktree = async id => {
    await remove(id);
    rmSync(list, { force: true });
    mkdirSync(join(list, 'blocked'), { recursive: true }); // a directory in the list's place: it cannot be written now
  };
  const snapshot = herdr.snapshot.bind(herdr);
  herdr.snapshot = async () => {
    if (lstatSync(list, { throwIfNoEntry: false })?.isDirectory()) rmSync(list, { recursive: true }); // it can be written again by the next launch
    return snapshot();
  };
  await done(engine, liveRun(repo).id); // intake: does not throw
  expect(repo.logFor('SHOP-1').filter(e => e.action === 'worktree.list_error')).toHaveLength(1);
  expect(liveRun(repo)).toMatchObject({ stageId: 'spec', state: 'working' });
  expect(readFileSync(list, 'utf8')).toBe(`web: ${worktree(repo, 'web').path}\n`);
});

test('a runner that throws counts as a failed check', async () => {
  const runner: CheckRunner = () => { throw new Error('spawn failed: no such directory'); }; // as a spawn that fails does
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  await done(engine, run.id);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 2 });
  expect(readFileSync(join(ticketDir('SHOP-1'), 'notes', '03-01-check-output.txt'), 'utf8')).toBe('[check runner error] spawn failed: no such directory');
});

test('a failed feedback prompt fails the run and the ticket', async () => {
  const runner = checks(['fail:x']);
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  herdr.failNext('prompt');
  await done(engine, run.id);
  expect(repo.getRun(run.id)!.state).toBe('failed');
  expect(repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(repo.logFor('SHOP-1').at(-2)).toMatchObject({ action: 'stage.fail', actor: 'daemon' });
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
  expect(herdr.prompts(run.paneId!)).toEqual([`You have been working for 61 minutes. ${NUDGE(run.id)}`]);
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
  expect(herdr.prompts(run.paneId!)).toEqual([`You have been working for 1 minutes. ${NUDGE(run.id)}`]);
  herdr.setStatus(run.paneId!, 'working');
  clock.t = 2 * MIN;
  await changed(engine);
  clock.t = 61 * MIN;
  await tick(engine);
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(`You have been working for 61 minutes. ${NUDGE(run.id)}`);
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
  const broken = runOf('SHOP-1');
  repo.updateTicket('SHOP-1', { config: { ...cfg, stages: cfg.stages.filter(s => s.id !== 'build') } });
  clock.t += 61 * MIN;
  await tick(engine);
  // Its run fails, once, instead of an error logged on every tick.
  expect(repo.logFor('SHOP-1').at(-2)).toMatchObject({ action: 'stage.fail', actor: 'daemon', reason: expect.stringContaining('build') });
  expect(repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(repo.getRun(broken.id)!.state).toBe('failed');
  expect(herdr.prompts(runOf('SHOP-2').paneId!)).toEqual([`You have been working for 61 minutes. ${NUDGE(runOf('SHOP-2').id)}`]);
  const entries = repo.logFor('SHOP-1').length;
  await tick(engine);
  await tick(engine);
  expect(repo.logFor('SHOP-1').length).toBe(entries);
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
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(`You have been working for 61 minutes. ${NUDGE(run.id)}`);
});

test('a new engine on an existing store starts the round timer from now', async () => {
  const { herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  clock.t += 100 * MIN;
  const engine = new Engine({ repo, herdr, clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: fakeGit(repo) });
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
  expect(herdr.prompts(run.paneId!)).toEqual([`You have been working for 1 minutes. ${NUDGE(run.id)}`]);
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
  expect(repo.logFor('SHOP-1').at(-2)).toMatchObject({ action: 'stage.fail' });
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

test('an intake prune rewrites the worktree list', async () => {
  const { herdr, repo, git } = await started('SHOP-1');
  const list = join(ticketDir('SHOP-1'), 'worktrees.txt');
  expect(readFileSync(list, 'utf8')).toBe(repo.worktreesFor('SHOP-1').map(w => `${w.repo}: ${w.path}\n`).join('')); // written at launch
  await pruneWorktrees({ repo, herdr, git }, repo.getTicket('SHOP-1')!, ['api'], await herdr.snapshot());
  expect(readFileSync(list, 'utf8')).toBe(`api: ${worktree(repo, 'api').path}\n`);
});

test('a reject from the board with no notes param uses the ask\'s notes file when the editor left one', async () => {
  const { engine, repo } = await atStage('SHOP-1', 'spec');
  writeFileSync(join(worktree(repo, 'api').path, 'a.txt'), 'one\n');
  const human = join(ticketDir('SHOP-1'), 'reject.human.json');
  const draft = (id: number) => join(ticketDir('SHOP-1'), 'asks', `${id}.notes.txt`);
  await done(engine, liveRun(repo).id);
  const first = repo.openAsks()[0]!;
  mkdirSync(join(ticketDir('SHOP-1'), 'asks'), { recursive: true });
  writeFileSync(draft(first.id), 'api:a.txt:1 fix\n');
  await engine.answerAsk(first.id, { answer: 'reject' });
  await engine.idle();
  expect(JSON.parse(readFileSync(human, 'utf8'))).toEqual({ findings: [{ severity: 'blocking', repo: 'api', file: 'a.txt', line: 1, text: 'fix' }], notes: [] });
  expect(repo.logFor('SHOP-1').filter(e => e.action === 'reject.notes').map(e => e.reason)).toEqual(['1 anchored, 0 general, 0 anchors not found']);
  // the same file as a symlink, or over 64 KiB: it is not read; the reject goes through with its note alone, and the older notes go
  for (const plant of [(file: string) => symlinkSync(draft(first.id), file), (file: string) => writeFileSync(file, 'x'.repeat(64 * 1024 + 1))]) {
    writeDefaultScope(liveRun(repo));
    await done(engine, liveRun(repo).id);
    const next = repo.openAsks()[0]!;
    plant(draft(next.id));
    await engine.answerAsk(next.id, { answer: 'reject', note: 'again' });
    await engine.idle();
    expect(lstatSync(human, { throwIfNoEntry: false })).toBeUndefined();
    expect(repo.getAsk(next.id)).toMatchObject({ state: 'answered', answer: 'reject', note: 'again' });
    expect(repo.runsFor('SHOP-1').at(-1)).toMatchObject({ stageId: 'spec', state: 'working' });
  }
  // each draft that could not be taken is said, with a fixed reason and nothing of the file (fix round 1, Minor 4)
  expect(repo.logFor('SHOP-1').filter(e => e.action === 'reject.notes').map(e => e.reason)).toEqual(['1 anchored, 0 general, 0 anchors not found', 'the notes file could not be read', 'the notes file could not be read']);
  // notes given with the answer win over the file
  writeDefaultScope(liveRun(repo));
  await done(engine, liveRun(repo).id);
  const last = repo.openAsks()[0]!;
  writeFileSync(draft(last.id), 'from the editor\n');
  await engine.answerAsk(last.id, { answer: 'reject', notes: 'from the command line' });
  await engine.idle();
  expect(JSON.parse(readFileSync(human, 'utf8')).notes).toEqual(['from the command line']);
});
