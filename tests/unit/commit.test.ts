import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { cliPath } from '../../src/agents/channel';
import { Engine } from '../../src/engine/engine';
import type { CheckRunner } from '../../src/engine/check';
import type { Change, Committed } from '../../src/engine/git';
import { madeFor } from '../../src/engine/stage-diff';
import { ticketDir } from '../../src/paths';
import { FakePr } from '../../src/pr/fake';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, checks, crashable, crashAt, type FakeGit, feedbackPath, liveRun, openAsk, runDirOf, setup, teardown } from './helpers';

// The stage's commit in the engine, git scripted (`fakeGit`); the commit itself is tested on real repositories in git.test.ts.

afterEach(teardown);

const pass = { status: 'pass', summary: 'ok' } as const;
type Env = Awaited<ReturnType<typeof setup>> & { git: FakeGit };
const path = (repo: Repo, name: string): string => repo.worktreesFor('S-1').find(w => w.repo === name)!.path;
const actions = (repo: Repo): string[] => repo.logFor('S-1').map(e => e.action);
const REFUSED: Committed = { ok: false, changed: false, output: 'husky - pre-commit hook exited with code 1 (12ms)' };
const CHANGED: Committed = { ok: false, changed: true, output: '' };

async function done(env: { engine: Engine; repo: Repo }): Promise<void> {
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass);
  await env.engine.idle();
}

async function tick(env: { engine: Engine }): Promise<void> {
  await env.engine.tick();
  await env.engine.idle();
}

async function at(stageId: string, overrides: Record<string, unknown> = {}, runCheck: CheckRunner = checks()) {
  const env = await atStage('S-1', stageId, runCheck, overrides) as Env;
  const commits = () => env.git.calls.filter(c => c.startsWith('commit')).map(c => c.replace(`commit ${path(env.repo, 'api')}`, 'api').replace(`commit ${path(env.repo, 'web')}`, 'web'));
  return { ...env, api: path(env.repo, 'api'), web: path(env.repo, 'web'), run: liveRun(env.repo), commits };
}

/** The fixture's flow with a human gate on build, whose persona holds `commit`. */
const GATED = {
  stages: [
    { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', check: { api: 'true' }, gate: 'human', max_attempts: 3 },
    { id: 'review', owner: 'skeptic', prompt: 'prompts/review.md', on_reject: 'build' },
  ],
};

test('a passing stage is committed once per changed worktree: after the diff check, with its agent\'s pane closed and gone, before the pass', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const pane = env.run.paneId!;
  const commit = env.git.commit;
  const open: boolean[] = [];
  env.git.commit = async (co, ...rest) => {
    open.push((await env.herdr.snapshot()).some(p => p.paneId === pane)); // is the agent's pane still there when git commits?
    return commit(co, ...rest);
  };
  await done(env);
  expect(open).toEqual([false, false]);
  expect(env.commits()).toEqual(['api S-1: build t1', 'web S-1: build t0']);
  const made = env.repo.logFor('S-1').filter(e => e.action === 'stage.commit');
  expect(made.map(e => [e.actor, e.reason])).toEqual([['daemon', expect.stringMatching(/^api c\d+$/)]]); // web had nothing to commit
  expect(actions(env.repo).slice(-5)).toEqual(['check.pass', 'commit.closed', 'stage.commit', 'stage.pass', 'stage.start']);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', proof: 'verified', paneId: null });
});

test('a pane that cannot be confirmed closed: nothing is committed, the next tick tries again, and after the stage\'s timeout the human is asked', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const close = env.herdr.closePane.bind(env.herdr);
  env.herdr.closePane = async () => {
    throw new Error('herdr says no');
  };
  await done(env);
  expect(env.commits()).toEqual([]);
  expect(liveRun(env.repo)).toMatchObject({ id: env.run.id, state: 'checking', paneId: env.run.paneId });
  expect(env.repo.logFor('S-1').at(-1)).toMatchObject({ action: 'commit.wait' });
  // herdr unreadable is no confirmation either.
  const snapshot = env.herdr.snapshot.bind(env.herdr);
  env.herdr.closePane = close;
  env.herdr.snapshot = async () => {
    throw new Error('herdr is down');
  };
  await env.engine.tick();
  await env.engine.idle();
  expect(env.commits()).toEqual([]);
  // Back, and closable: the next tick commits and passes.
  env.herdr.snapshot = snapshot;
  await env.engine.tick();
  await env.engine.idle();
  expect(env.commits()).toHaveLength(2);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
}, 20_000);

test('a pane that stays open past the stage\'s timeout stops the stage for the human', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.herdr.closePane = async () => {
    throw new Error('herdr says no');
  };
  await done(env);
  env.clock.t += 61 * 60_000; // the stage's timeout is 60 minutes
  await env.engine.tick();
  await env.engine.idle();
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: its pane could not be closed for the commit' });
  expect(env.commits()).toEqual([]);
}, 20_000);

test('with a gate nothing is committed until the gate is approved; the approval commits once', async () => {
  const env = await at('build', GATED);
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate', title: 'build ready' });
  expect(env.commits()).toEqual([]);
  expect((await env.herdr.snapshot()).some(p => p.paneId === env.run.paneId)).toBe(true); // the agent stays while the human decides
  const gate = openAsk(env.repo, 'S-1');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.commits()).toEqual(['api S-1: build t1', 'web S-1: build t0']);
  expect(actions(env.repo).slice(-6)).toEqual(['ask.answer', 'ask.apply', 'commit.closed', 'stage.commit', 'stage.pass', 'stage.start']);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.pass').at(-1)!.actor).toBe('human');
  expect(env.repo.getAsk(gate.id)).toMatchObject({ appliedAt: expect.any(Number) });
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit')).toHaveLength(1);
});

test('a persona without commit commits nothing', async () => {
  const env = await at('spec'); // the planner
  await env.engine.agentDone({ runId: env.run.id }, pass);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(liveRun(env.repo).stageId).toBe('build');
  expect(env.commits()).toEqual([]);
  expect(actions(env.repo)).not.toContain('stage.commit');
});

test.each(['gate reject', 'diff reject', 'stop for rounds', 'cancel', 'move', 'pause'])('%s commits nothing', async how => {
  const env = await at('build', how === 'gate reject' ? GATED : {});
  env.git.edit(env.api, how === 'diff reject' || how === 'stop for rounds' ? [{ path: '.env', status: 'A' }] : [{ path: 'src/a.ts', status: 'M' }]);
  if (how === 'cancel') await env.engine.cancelTicket('S-1');
  else if (how === 'move') await env.engine.moveTicket('S-1', 'build');
  else if (how === 'pause') await env.engine.pauseTicket('S-1');
  else {
    await done(env);
    await answer(env.engine, env.repo, 'S-1', 'reject');
    if (how === 'stop for rounds') {
      for (let i = 0; i < 2; i++) {
        await done(env);
        await answer(env.engine, env.repo, 'S-1', 'reject');
      }
      expect(openAsk(env.repo, 'S-1').kind).toBe('stopped_stage');
    }
  }
  await env.engine.idle();
  expect(env.commits()).toEqual([]);
  expect(actions(env.repo)).not.toContain('stage.commit');
});

test('a stage its agent rejects commits nothing, and the build it sends back is committed again only for what changed', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  await done(env);
  expect(env.commits()).toEqual(['api S-1: build t1', 'web S-1: build t0']);
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'reject', summary: 'not yet' });
  await env.engine.idle();
  expect(liveRun(env.repo).stageId).toBe('build');
  expect(env.commits()).toHaveLength(2);
  await done(env); // nothing new: nothing to commit
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit')).toHaveLength(1);
});

/** The build run that took over from `env.run` after its commit could not be made. */
function fresh(env: Awaited<ReturnType<typeof at>>, round: number) {
  expect(env.repo.getRun(env.run.id)!.state).toBe('interrupted');
  const next = liveRun(env.repo);
  expect(next).toMatchObject({ stageId: 'build', state: 'working', round });
  expect(next.id).not.toBe(env.run.id);
  expect(next.paneId).not.toBe(env.run.paneId);
  return next;
}

test('a refused commit goes to a fresh agent with git\'s output in a note, and the stage does not pass', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, REFUSED);
  await done(env);
  const next = fresh(env, 2);
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'build' });
  const file = join(ticketDir('S-1'), 'notes', '03-01-commit-output.txt');
  expect(readFileSync(file, 'utf8')).toBe(REFUSED.output);
  expect(readFileSync(feedbackPath(next), 'utf8')).toBe(`The commit of the previous attempt was refused in api. Its output is in ${file}. Fix what it reports, then report again. Do not commit yourself.\n`);
  expect(actions(env.repo)).not.toContain('stage.commit');
  expect(env.repo.logFor('S-1').some(e => e.action === 'commit.fail' && e.reason === 'api: refused')).toBe(true);
  // The fresh agent's reported pass is checked, judged and committed.
  await done(env);
  expect(env.repo.getRun(next.id)).toMatchObject({ state: 'passed', round: 2 });
  expect(env.commits()).toEqual(['api S-1: build t1', 'api S-1: build t1', 'web S-1: build t0']);
});

test('the same refusal twice stops for no progress with the output for the human', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, REFUSED, { ...REFUSED, output: 'husky - pre-commit hook exited with code 1 (93ms)' });
  await done(env);
  const next = fresh(env, 2);
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', runId: next.id, title: 'build stopped: no progress', body: 'husky - pre-commit hook exited with code 1 (93ms)' });
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
});

test('a refusal in the last round stops for rounds used up', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, { ...REFUSED, output: 'one' }, { ...REFUSED, output: 'two' }, { ...REFUSED, output: 'three' });
  for (let i = 0; i < 3; i++) await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: rounds used up', body: 'three' });
});

test('a worktree that changed after it was judged: nothing is committed, a fresh agent reports, and its diff is judged', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, CHANGED);
  await done(env);
  const next = fresh(env, 2);
  expect(readFileSync(feedbackPath(next), 'utf8')).toStartWith('Nothing was committed: the worktree for api changed after the stage\'s changes were checked');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'commit.fail').map(e => e.reason)).toEqual(['api: the worktree changed after it was judged']);
  await done(env);
  expect(env.repo.getRun(next.id)!.state).toBe('passed');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit')).toHaveLength(1);
});

test('what changed after it was judged is judged, not committed unseen', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const commit = env.git.commit;
  let first = true;
  env.git.commit = async (co, ...rest) => {
    if (first && co.path === env.api) {
      first = false;
      env.git.edit(env.api, [{ path: '.env', status: 'A' }]); // slipped in between the judgement and the commit
    }
    return commit(co, ...rest);
  };
  await done(env);
  fresh(env, 2);
  expect(actions(env.repo)).not.toContain('stage.commit');
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'diff' });
  expect(openAsk(env.repo, 'S-1').body).toMatch(/^never_auto: api:\.env: secrets: /);
  expect(actions(env.repo)).not.toContain('stage.commit');
});

test('a worktree that keeps changing stops the stage for no progress', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, CHANGED, CHANGED);
  await done(env);
  fresh(env, 2);
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: no progress' });
  expect(actions(env.repo)).not.toContain('stage.commit');
});

test('one worktree committed, the next refused: the first commit stays and is not repeated', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.edit(env.web, [{ path: 'src/w.ts', status: 'M' }]);
  env.git.refuse(env.web, REFUSED);
  await done(env);
  const next = fresh(env, 2);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit').map(e => e.reason!.split(' ')[0])).toEqual(['api']);
  expect(readFileSync(feedbackPath(next), 'utf8')).toStartWith('The commit of the previous attempt was refused in web.');
  await done(env);
  expect(env.repo.getRun(next.id)!.state).toBe('passed');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit').map(e => e.reason!.split(' ')[0])).toEqual(['api', 'web']);
  // The agent of the stage after is not held to the daemon's own commits.
  await done(env);
  expect(env.repo.openAsks().map(a => a.kind)).toEqual(['human_stage']);
});

test('a commit refused after its gate was approved: the fresh agent\'s pass comes to the gate again', async () => {
  const env = await at('build', GATED);
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, REFUSED);
  await done(env);
  const gate = openAsk(env.repo, 'S-1');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  const next = fresh(env, 2);
  expect(env.repo.getAsk(gate.id)).toMatchObject({ appliedAt: expect.any(Number) });
  expect(env.repo.openAsks()).toEqual([]);
  await done(env);
  const again = openAsk(env.repo, 'S-1');
  expect(again).toMatchObject({ kind: 'gate', title: 'build ready', runId: next.id });
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.getRun(next.id)!.state).toBe('passed');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit')).toHaveLength(1);
});

test('a worktree that changed under an approved gate: nothing is committed, and the fresh agent\'s pass comes to the gate again', async () => {
  const env = await at('build', GATED);
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, CHANGED);
  await done(env);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  const next = fresh(env, 2);
  expect(actions(env.repo)).not.toContain('stage.commit');
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate', title: 'build ready', runId: next.id });
});

// ---- a daemon that stops between the steps ----

async function restarted(env: Env): Promise<Engine> {
  const engine = new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: env.git });
  await engine.reconcile();
  await engine.idle();
  await engine.tick();
  await engine.idle();
  return engine;
}

test.each(['no gate', 'gate'])('restart after the pane was closed and while the commit is being made (%s): the commit goes on, no agent is started, the stage passes once', async kind => {
  const env = await at('build', kind === 'gate' ? GATED : {});
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const commit = env.git.commit;
  env.git.commit = () => new Promise(() => {}); // the daemon dies while git commits
  await env.engine.agentDone({ runId: env.run.id }, pass);
  if (kind === 'gate') {
    for (let i = 0; i < 200 && !env.repo.openAsks().length; i++) await Bun.sleep(1);
    await env.engine.answerAsk(openAsk(env.repo, 'S-1').id, { answer: 'approve' });
  }
  for (let i = 0; i < 200 && liveRun(env.repo).paneId !== null; i++) await Bun.sleep(1);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'checking', paneId: null }); // closed, not yet committed
  const starts = env.herdr.calls.filter(c => c.method === 'runInPane').length;
  env.git.commit = commit;
  await restarted(env);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit')).toHaveLength(1);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.pass' && e.reason === 'ok')).toHaveLength(kind === 'gate' ? 1 : 3);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'gate.wait')).toHaveLength(kind === 'gate' ? 1 : 1); // the spec's, or the build's: asked once
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(env.herdr.calls.filter(c => c.method === 'runInPane').length).toBe(starts + 1); // review's agent only
});

test.each(['no gate', 'gate'])('a daemon that dies right after it closed the agent\'s pane for the commit (%s) commits after the restart: no fresh agent, no round used, no second gate', async kind => {
  crashable();
  const env = await at('build', kind === 'gate' ? GATED : {});
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  if (kind === 'gate') await done(env);
  const starts = env.herdr.calls.filter(c => c.method === 'runInPane').length;
  const engine = await crashAt('commit.pane_closed', env, () => (kind === 'gate' ? answer(env.engine, env.repo, 'S-1', 'approve') : done(env)));
  expect(env.herdr.calls.some(c => c.method === 'closePane' && c.args[0] === env.run.paneId)).toBe(true);
  await engine.tick();
  await engine.idle();
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', round: 1, paneId: null });
  expect(env.repo.runsFor('S-1').filter(r => r.stageId === 'build')).toHaveLength(1);
  expect(env.commits().filter(c => c.startsWith('api'))).toHaveLength(1);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'gate.wait' && e.reason === 'build')).toHaveLength(kind === 'gate' ? 1 : 0);
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(env.herdr.calls.filter(c => c.method === 'runInPane').length).toBe(starts + 1); // review's agent only
});

test('a run whose diff record is gone when its pane is closed for the commit is still not taken for one whose pane vanished after a restart', async () => {
  crashable();
  const env = await at('build', GATED);
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  await done(env);
  rmSync(join(ticketDir('S-1'), 'diffs', `${basename(runDirOf(env.run))}.json`)); // the record `finishStage` would keep its mark in
  const engine = await crashAt('commit.pane_closed', env, () => answer(env.engine, env.repo, 'S-1', 'approve'));
  await engine.tick();
  await engine.idle();
  expect(actions(env.repo)).not.toContain('recover.interrupt');
  expect(env.repo.runsFor('S-1').filter(r => r.stageId === 'build')).toHaveLength(1);
  // With no record of what was judged, the diff check judges the stage's changes again, and asks the human about them (C8).
  expect(env.repo.getRun(env.run.id)).toMatchObject({ round: 1, state: 'checking' });
  expect(env.repo.openAsks().map(a => [a.kind, a.title, a.runId])).toEqual([['diff', 'build: 2 change(s) need your approval', env.run.id]]);
});

test('a daemon that dies right after git made the stage\'s commit finds that commit after the restart and makes none twice', async () => {
  crashable();
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const engine = await crashAt('commit.made', env, () => done(env));
  await engine.tick();
  await engine.idle();
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.commits().filter(c => c.startsWith('api'))).toHaveLength(1);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit').map(e => e.reason)).toEqual([expect.stringMatching(/^api c\d+ \(made before the daemon stopped or the stage paused\)$/)]);
  expect(env.repo.openAsks()).toEqual([]);
});

test('restart after the commit was made and before the pass: nothing is committed twice', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const commit = env.git.commit;
  env.git.commit = async (co, message, tree, branch, index, pgid) => {
    await commit(co, message, tree, branch, index, pgid); // git made the commit
    return new Promise(() => {}); // and the daemon died before it knew
  };
  await env.engine.agentDone({ runId: env.run.id }, pass);
  await Bun.sleep(30);
  expect(env.repo.getRun(env.run.id)!.state).toBe('checking');
  env.git.commit = commit;
  await restarted(env);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  // The commit the stopped daemon made is found and taken as made: it is not made again, nor held against the stage.
  expect(env.commits().filter(c => c.startsWith('api'))).toHaveLength(1);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit').map(e => e.reason)).toEqual([expect.stringMatching(/^api c\d+ \(made before the daemon stopped or the stage paused\)$/)]);
  expect(env.repo.openAsks()).toEqual([]);
});

test('paused while the commit is being made, resumed while herdr cannot be read: the stage is not started again, and the commit is made once when herdr is read', async () => {
  const env = await at('build', GATED);
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  await done(env);
  const commit = env.git.commit;
  let release!: () => void;
  const held = new Promise<void>(r => (release = r));
  const signals: (AbortSignal | undefined)[] = [];
  env.git.commit = async (co, ...rest) => {
    signals.push(co.signal);
    await held; // git still committing when the ticket is paused
    return commit(co, ...rest);
  };
  const gate = openAsk(env.repo, 'S-1');
  await env.engine.answerAsk(gate.id, { answer: 'approve' });
  await env.engine.pauseTicket('S-1');
  // A commit that has started is not killed (git would leave its index.lock): it ends, and its outcome is discarded.
  release();
  await env.engine.idle();
  expect(signals).toEqual([undefined, undefined]);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'checking', paneId: null });
  expect(env.repo.logFor('S-1').at(-1)!.action).toBe('commit.discard');
  expect(env.commits()).toEqual(['api S-1: build t1', 'web S-1: build t0']);
  env.git.commit = commit;
  const snapshot = env.herdr.snapshot.bind(env.herdr);
  env.herdr.snapshot = async () => {
    throw new Error('herdr is down');
  };
  await env.engine.resumeTicket('S-1');
  await tick(env);
  // Nothing is concluded while herdr cannot be read: the run waits as it is, no stage is started.
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'checking', paneId: null });
  expect(env.commits()).toEqual(['api S-1: build t1', 'web S-1: build t0']); // only the one the pause did not kill
  env.herdr.snapshot = snapshot;
  await tick(env);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  // The commit goes on and finds api's made already (by the commit the pause did not kill): nothing is committed twice, and that commit is logged.
  expect(env.commits()).toEqual(['api S-1: build t1', 'web S-1: build t0', 'web S-1: build t0']);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit').map(e => e.reason)).toEqual([expect.stringMatching(/^api c\d+ \(made before the daemon stopped or the stage paused\)$/)]);
  expect(actions(env.repo)).not.toContain('stage.restart');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.pass').at(-1)!.actor).toBe('human'); // the approval was for this very tree
  expect(env.repo.logFor('S-1').filter(e => e.action === 'gate.wait')).toHaveLength(1);
  await tick(env);
  expect(liveRun(env.repo).stageId).toBe('review');
});

test('paused while the commit is being made and parked at resume: the commit goes on when the ticket has its slot', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const commit = env.git.commit;
  let release!: () => void;
  const held = new Promise<void>(r => (release = r));
  env.git.commit = async (...a) => {
    await held;
    return commit(...a);
  };
  await env.engine.agentDone({ runId: env.run.id }, pass);
  for (let i = 0; i < 200 && liveRun(env.repo).paneId !== null; i++) await Bun.sleep(1);
  await env.engine.pauseTicket('S-1');
  release(); // the commit that had started ends; its outcome is discarded
  await env.engine.idle();
  expect(env.repo.logFor('S-1').at(-1)!.action).toBe('commit.discard');
  env.git.commit = commit;
  env.repo.setTicketState('S-1', 'queued'); // as a resume that found no slot leaves it
  await tick(env); // the scheduler continues it (`proceed`), the review goes on with its commit
  await tick(env);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(actions(env.repo)).not.toContain('stage.restart');
  expect(env.commits().filter(c => c.startsWith('api'))).toEqual(['api S-1: build t1']); // the commit the pause did not kill is found, not made again
});

test('resumed after a pause during its commit, a run whose pane was closed for the commit keeps its round', async () => {
  const env = await at('build', {}, checks(['fail:api says no'])); // its first check fails: the run is in round 2
  await done(env);
  expect(liveRun(env.repo)).toMatchObject({ id: env.run.id, state: 'working', round: 2 });
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const commit = env.git.commit;
  let release!: () => void;
  const held = new Promise<void>(r => (release = r));
  env.git.commit = async (...a) => {
    await held;
    return commit(...a);
  };
  await env.engine.agentDone({ runId: env.run.id }, pass);
  for (let i = 0; i < 200 && liveRun(env.repo).paneId !== null; i++) await Bun.sleep(1);
  await env.engine.pauseTicket('S-1');
  release();
  await env.engine.idle();
  env.git.commit = commit;
  await env.engine.resumeTicket('S-1');
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'checking', paneId: null, round: 2 }); // not a fresh round count: its commit goes on
  await tick(env);
  await tick(env);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', round: 2 });
  expect(actions(env.repo)).not.toContain('stage.restart');
});

test('an ask raised while the stage\'s commit is in flight is not raised: the commit goes on and the stage passes once', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  let release!: () => void;
  const held = new Promise<void>(r => (release = r));
  const commit = env.git.commit;
  let entered = false;
  env.git.commit = async (...a) => {
    entered = true;
    await held;
    return commit(...a);
  };
  await env.engine.agentDone({ runId: env.run.id }, pass);
  for (let i = 0; i < 500 && !entered; i++) await Bun.sleep(2);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'checking', paneId: null });
  // A hook call judged just before the pane closed queues its grant ask; a late request of the agent asks too.
  const g = env.repo.insertGrant({ ticket: 'S-1', runId: env.run.id, kind: 'once', key: 'shell:x', detail: '{}', state: 'pending', askId: null });
  await env.engine.raiseGrantAsk(env.run.id, g.id, 'allow x', 'body');
  await expect(env.engine.raiseAsk({ runId: env.run.id }, { type: 'question', title: 'q' })).rejects.toMatchObject({ code: 'no_active_run' });
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(env.repo.grantsForRun(env.run.id).find(x => x.id === g.id)!.state).toBe('rejected');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'grant.drop').at(-1)!.reason).toBe(`grant ${g.id}: its agent's pane was closed for its commit`);
  release();
  await env.engine.idle();
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.commits().filter(c => c.startsWith('api'))).toHaveLength(1);
  expect(actions(env.repo)).not.toContain('stage.restart');
});

// ---- fix round 1 ----

test('committing that throws is said and is a refused commit: a fresh agent is told, nothing hangs', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const commit = env.git.commit;
  env.git.commit = async () => {
    throw new Error('disk on fire');
  };
  const said = console.error;
  const errors: unknown[] = [];
  console.error = (...a: unknown[]) => void errors.push(a);
  try {
    await done(env);
  } finally {
    console.error = said;
  }
  expect(errors).toHaveLength(1);
  const next = fresh(env, 2);
  expect(readFileSync(join(ticketDir('S-1'), 'notes', '03-01-commit-output.txt'), 'utf8')).toBe('drover failed while committing: disk on fire (see daemon.log)');
  env.git.commit = commit;
  await done(env);
  expect(env.repo.getRun(next.id)!.state).toBe('passed');
});

/** The next commit in api is one a hook changed: its tree is `hooktree`, which differs from the judged one by `delta`. */
function hooked(env: Awaited<ReturnType<typeof at>>, delta: Change[]): void {
  const { commit, changes, snapshot, commitInfo } = env.git;
  env.git.commit = async (co, ...rest) => {
    const r = await commit(co, ...rest);
    if (!r.ok || r.sha === null) return r;
    env.git.commit = async (c, message, tree, ...more) => (c.path === env.api && tree === 'hooktree' ? { ok: true, sha: null, tree } : commit(c, message, tree, ...more));
    // The worktree is as the commit left it.
    env.git.snapshot = async (c, index) => (c.path === env.api ? { tree: 'hooktree', ignored: [], submodules: [], presentSkip: [] } : snapshot(c, index));
    env.git.commitInfo = async (c, sha) => {
      const info = await commitInfo(c, sha);
      return info && sha === r.sha ? { ...info, tree: 'hooktree' } : info;
    };
    return { ...r, committed: 'hooktree' };
  };
  env.git.changes = async (co, from, to) => (to === 'hooktree' ? delta : from === 'hooktree' ? [] : changes(co, from, to));
}
const endTree = (): string => JSON.parse(readFileSync(join(ticketDir('S-1'), 'diffs', '03-build.json'), 'utf8')).end.api.tree;

test('what a commit hook changed is judged at once: nothing found, the committed tree is the next base', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  hooked(env, [{ path: 'src/formatted.ts', status: 'M' }]);
  await done(env);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'commit.differs').map(e => e.reason)).toEqual(['api: a commit hook changed what was committed; its changes were judged and need nobody']);
  expect(endTree()).toBe('hooktree');
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.repo.openAsks()).toEqual([]);
});

test('what a commit hook changed and needs a human is asked about before the stage goes on; approve takes it', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  hooked(env, [{ path: 'package.json', status: 'M' }]);
  await done(env);
  const ask = openAsk(env.repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'diff', type: 'approve', title: 'build: a commit hook made 1 change(s) that need your approval', body: 'ask_first: api:package.json: dependencies', runId: env.run.id });
  expect(env.repo.getRun(env.run.id)!.state).toBe('checking');
  expect(endTree()).toBe('t1'); // not adopted yet
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(endTree()).toBe('hooktree');
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit')).toHaveLength(1);
  expect(liveRun(env.repo).stageId).toBe('review');
});

test('drover\'s own commit stays the run\'s when a hook changed it: kept while the hook\'s changes are asked about, and after they are approved (C6)', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  hooked(env, [{ path: 'package.json', status: 'M' }]);
  await done(env);
  const sha = env.repo.logFor('S-1').find(e => e.action === 'stage.commit')!.reason!.split(' ')[1];
  const made = () => madeFor(env.repo.getTicket('S-1')!, env.repo.getRun(env.run.id)!, 'api');
  expect(made()).toBe(sha); // what `lastHead` names for the vault's source line
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(made()).toBe(sha);
});

test('rejecting what a commit hook changed stops the stage for the human: no agent can undo a commit', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  hooked(env, [{ path: '.env', status: 'A' }]);
  await done(env);
  expect(openAsk(env.repo, 'S-1').body).toMatch(/^never_auto: api:\.env: secrets: /);
  const prompts = env.herdr.prompts(env.run.paneId!).length;
  await answer(env.engine, env.repo, 'S-1', 'reject');
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: a commit hook changed files that were not approved', options: ['more rounds', 'take over', 'cancel'] });
  expect(env.herdr.prompts(env.run.paneId!).length).toBe(prompts);
  expect(liveRun(env.repo)).toMatchObject({ id: env.run.id, state: 'working', round: 1 });
});

test('the commit is made on the ticket\'s branch: the engine names it', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const branches: string[] = [];
  const commit = env.git.commit;
  env.git.commit = async (co, message, tree, branch, ...rest) => {
    branches.push(branch);
    return commit(co, message, tree, branch, ...rest);
  };
  await done(env);
  expect(branches).toEqual(['feat/S-1-ticket-s-1', 'feat/S-1-ticket-s-1']);
});

// ---- fix round 4: a gate's approval is for one reported pass and the trees judged then ----

/**
 * A gated build whose gate was approved while its pane could not be closed: nothing is committed, the
 * run is `checking` with its agent alive. `restart` swaps the engine for a new one on the same store.
 */
async function approvedUnclosed(runCheck: CheckRunner = checks()) {
  const env = await at('build', GATED, runCheck);
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const close = env.herdr.closePane.bind(env.herdr);
  env.herdr.closePane = async () => {
    throw new Error('herdr says no');
  };
  await done(env);
  const gate = openAsk(env.repo, 'S-1');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.getAsk(gate.id)).toMatchObject({ appliedAt: expect.any(Number), subject: expect.stringContaining('t1') });
  expect(liveRun(env.repo)).toMatchObject({ id: env.run.id, state: 'checking', paneId: env.run.paneId, gateAt: expect.any(Number) });
  expect(env.commits()).toEqual([]);
  const out = {
    ...env, gate,
    closable: () => void (env.herdr.closePane = close),
    restart: async (really: boolean) => {
      if (really) out.engine = await restarted(out);
    },
  };
  return out;
}

/** The gate is asked again on the same run, nothing was committed; approving it commits once, as the human's pass. */
async function gatedAgain(env: Awaited<ReturnType<typeof approvedUnclosed>>): Promise<void> {
  const again = openAsk(env.repo, 'S-1');
  expect(again).toMatchObject({ kind: 'gate', title: 'build ready', runId: env.run.id });
  expect(again.id).not.toBe(env.gate.id);
  expect(env.commits()).toEqual([]);
  expect(actions(env.repo)).not.toContain('stage.commit');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit')).toHaveLength(1);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.pass').at(-1)!.actor).toBe('human');
}

test.each([false, true])('approved, the close not confirmed, a diff reject on the retry: the agent\'s next pass comes to the gate again (daemon restarted at each step: %p)', async restart => {
  const env = await approvedUnclosed();
  env.git.edit(env.api, [{ path: '.env', status: 'A' }]); // the agent, still alive, went on
  await env.restart(restart);
  await tick(env);
  await tick(env);
  // A tree its check did not run on, with a finding: asked about at once (its check runs again once nothing is left to ask about).
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'diff', runId: env.run.id });
  await env.restart(restart);
  await answer(env.engine, env.repo, 'S-1', 'reject');
  expect(liveRun(env.repo)).toMatchObject({ id: env.run.id, state: 'working', round: 2, gateAt: null });
  await env.restart(restart);
  env.git.revert(env.api); // the agent reverted it
  rmSync(join(env.api, '.env'));
  env.closable();
  await done(env);
  await env.restart(restart);
  await gatedAgain(env);
}, 30_000);

test('a close meant for an earlier pass is not this pass\'s: after a reject and a resume, the pane vanishing during the check interrupts the run', async () => {
  let hold = false;
  const runner = checks();
  const held: CheckRunner = (...a) => {
    if (!hold) return runner(...a);
    let end!: (r: { code: number; output: string; timedOut: boolean }) => void;
    return { result: new Promise(r => (end = r)), kill: () => end({ code: 1, output: 'killed', timedOut: false }) }; // a check still running, until it is killed
  };
  const env = await approvedUnclosed(held); // the close for the first pass's commit was never confirmed: its mark is round 1, no stop
  env.git.edit(env.api, [{ path: '.env', status: 'A' }]);
  await tick(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'diff', runId: env.run.id });
  await answer(env.engine, env.repo, 'S-1', 'reject');
  expect(liveRun(env.repo)).toMatchObject({ id: env.run.id, state: 'working', round: 2 });
  await env.engine.pauseTicket('S-1');
  await env.engine.resumeTicket('S-1');
  await env.engine.idle();
  expect(liveRun(env.repo)).toMatchObject({ id: env.run.id, state: 'working', round: 1 }); // the mark's round again
  env.git.revert(env.api);
  rmSync(join(env.api, '.env'));
  hold = true; // the check of this pass is still running when the pane vanishes
  await env.engine.agentDone({ runId: env.run.id }, pass);
  env.clock.t += 61_000;
  await env.engine.tick(); // the check starts and runs
  env.herdr.killPane(env.run.paneId!);
  await env.engine.tick();
  expect(env.repo.getRun(env.run.id)!.state).toBe('interrupted');
  hold = false;
  await env.engine.idle();
  expect(env.commits()).toEqual([]);
});

test.each([false, true])('approved, the close not confirmed until the stage\'s timeout, more rounds: the next pass comes to the gate again (daemon restarted at each step: %p)', async restart => {
  const env = await approvedUnclosed();
  await env.restart(restart);
  await tick(env); // (a new daemon starts the wait anew)
  env.clock.t += 61 * 60_000;
  await tick(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: its pane could not be closed for the commit' });
  expect(liveRun(env.repo)).toMatchObject({ id: env.run.id, state: 'working', gateAt: null });
  await env.restart(restart);
  await answer(env.engine, env.repo, 'S-1', 'more rounds');
  expect(env.herdr.prompts(env.run.paneId!).at(-1)).toStartWith('You have 3 more rounds.');
  await env.restart(restart);
  env.closable();
  await done(env);
  await env.restart(restart);
  await gatedAgain(env);
}, 30_000);

test('approved, the close not confirmed, and the worktree is another tree at the retry: the gate is asked again for that tree', async () => {
  const env = await approvedUnclosed();
  env.git.edit(env.api, [{ path: 'src/b.ts', status: 'M' }]); // nothing that needs an approval of its own
  env.closable();
  await tick(env);
  // Not the tree its check ran on: the check runs again before the gate is asked again.
  expect(actions(env.repo).slice(-1)).toEqual(['check.stale']);
  expect(env.repo.openAsks()).toEqual([]);
  await tick(env);
  const log = actions(env.repo);
  expect(log.lastIndexOf('check.pass')).toBeGreaterThan(log.lastIndexOf('check.stale'));
  expect(log.lastIndexOf('gate.void')).toBeGreaterThan(log.lastIndexOf('check.pass'));
  expect(env.repo.logFor('S-1').filter(e => e.action === 'gate.void')).toHaveLength(1);
  expect(openAsk(env.repo, 'S-1').subject).toContain('t2');
  await gatedAgain(env);
  expect(env.commits()).toEqual(['api S-1: build t2', 'web S-1: build t0']);
});

test('approved, the close not confirmed, and the agent is given an answer: the approval is void', async () => {
  const env = await approvedUnclosed();
  await env.engine.raiseAsk({ runId: env.run.id }, { type: 'question', title: 'one more thing?' });
  await answer(env.engine, env.repo, 'S-1', 'go on');
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'checking', gateAt: null });
  env.closable();
  await tick(env);
  await gatedAgain(env);
});

test('approved, the close not confirmed, the daemon restarted, nothing changed: the approval stands and commits once', async () => {
  const env = await approvedUnclosed();
  env.closable();
  await env.restart(true);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'gate.wait')).toHaveLength(1);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit')).toHaveLength(1);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.pass').at(-1)!.actor).toBe('human');
}, 20_000);

test('a gated stage whose commit a hook changed: approving the hook\'s changes passes as the human\'s', async () => {
  const env = await at('build', GATED);
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  hooked(env, [{ path: 'package.json', status: 'M' }]);
  await done(env);
  await answer(env.engine, env.repo, 'S-1', 'approve'); // the gate
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'diff', title: 'build: a commit hook made 1 change(s) that need your approval' });
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.pass').at(-1)!.actor).toBe('human');
});

// ---- fix round 4: the wait for the pane to close ----

test('the close went through but could not be confirmed: the next tick confirms it and commits; the run is not interrupted', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const close = env.herdr.closePane.bind(env.herdr);
  const snapshot = env.herdr.snapshot.bind(env.herdr);
  let down = false;
  env.herdr.closePane = async id => {
    await close(id);
    down = true; // closed, and herdr cannot be read right after
  };
  env.herdr.snapshot = async () => {
    if (down) throw new Error('herdr is down');
    return snapshot();
  };
  await done(env);
  expect(env.repo.logFor('S-1').at(-1)).toMatchObject({ action: 'commit.wait' });
  expect(env.commits()).toEqual([]);
  down = false;
  await tick(env);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', paneId: null });
  expect(actions(env.repo)).not.toContain('recover.interrupt');
  expect(env.commits()).toEqual(['api S-1: build t1', 'web S-1: build t0']);
}, 20_000);

test('the wait for the pane to close does not count the time the ticket waited on a human', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.herdr.closePane = async () => {
    throw new Error('herdr says no');
  };
  await done(env);
  expect(env.repo.logFor('S-1').at(-1)).toMatchObject({ action: 'commit.wait' });
  await env.engine.raiseAsk({ runId: env.run.id }, { type: 'question', title: 'one more thing?' }); // the agent, still alive
  env.clock.t += 61 * 60_000; // the human takes longer than the stage's timeout
  await answer(env.engine, env.repo, 'S-1', 'go on');
  await tick(env);
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.logFor('S-1').at(-1)).toMatchObject({ action: 'commit.wait' });
  env.clock.t += 61 * 60_000;
  await tick(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: its pane could not be closed for the commit' });
}, 20_000);

test('while the close cannot be confirmed the diff is judged again only when a worktree changed', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const close = env.herdr.closePane.bind(env.herdr);
  env.herdr.closePane = async () => {
    throw new Error('herdr says no');
  };
  const { changes } = env.git;
  let compared = 0;
  env.git.changes = async (...a) => {
    compared++;
    return changes(...a);
  };
  await done(env);
  const first = compared;
  const looks = () => env.git.calls.filter(c => c.startsWith('snapshot')).length;
  const looked = looks();
  expect(first).toBeGreaterThan(0);
  await tick(env);
  await tick(env);
  expect(looks()).toBe(looked + 4); // each worktree is looked at on each tick
  expect(compared).toBe(first); // and found as it was judged: nothing is compared or judged again
  env.git.edit(env.api, [{ path: '.env', status: 'A' }]);
  await tick(env);
  expect(compared).toBeGreaterThan(first);
  // What changed meanwhile is judged at once; the check runs again once nothing is left to ask about.
  expect(actions(env.repo).at(-1)).toBe('ask.raise');
  expect(openAsk(env.repo, 'S-1').body).toMatch(/^never_auto: api:\.env: secrets: /);
  env.herdr.closePane = close;
}, 30_000);

test('a pane back under its id on another terminal: its agent is gone, the fresh shell there is closed once the close is confirmed, and the commit is made', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.herdr.restart(); // behind the daemon's back: the id now names a fresh terminal in the ticket's own workspace
  await done(env);
  expect(env.herdr.calls.filter(c => c.method === 'closePane').map(c => c.args[0])).toContain(env.run.paneId);
  expect((await env.herdr.snapshot()).some(p => p.paneId === env.run.paneId)).toBe(false);
  expect(actions(env.repo).filter(a => a.startsWith('commit.') || a === 'stage.commit')).toEqual(['commit.restored', 'commit.closed', 'stage.commit']);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.commits()).toEqual(['api S-1: build t1', 'web S-1: build t0']);
});

// ---- fix round 4: what a run sent back from its commit hands on ----

test('the fresh agent after a refused commit is given the feedback its stage was started with, after the note', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  await done(env);
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'reject', summary: 'handle the empty list' }); // review sends build back
  await env.engine.idle();
  const second = liveRun(env.repo);
  expect(readFileSync(feedbackPath(second), 'utf8')).toBe('handle the empty list\n');
  env.git.edit(env.api, [{ path: 'src/b.ts', status: 'M' }]);
  env.git.refuse(env.api, REFUSED);
  await done(env);
  const third = liveRun(env.repo);
  expect(third).toMatchObject({ stageId: 'build', round: 2 });
  expect(third.id).not.toBe(second.id);
  expect(readFileSync(feedbackPath(third), 'utf8')).toMatch(/^The commit of the previous attempt was refused in api\. Its output is in \S+commit-output\.txt\. Fix what it reports, then report again\. Do not commit yourself\.\n\nhandle the empty list\n$/);
});

test('the round and the last output of a run sent back from its commit survive a wait for the stage to start', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, REFUSED, REFUSED);
  const snapshot = env.herdr.snapshot.bind(env.herdr);
  const commit = env.git.commit;
  let down = false;
  env.herdr.snapshot = async () => {
    if (down) throw new Error('herdr is down');
    return snapshot();
  };
  env.git.commit = async (...a) => {
    env.git.commit = commit;
    down = true; // herdr drops while git commits: the reconcile after it is due, so the stage sent back cannot start yet
    void env.engine.reconcile('reconnect');
    return commit(...a);
  };
  await done(env);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'interrupted', round: 1, lastOutput: expect.stringMatching(/^sent back from its commit\ncommit api\nhusky/) });
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'queued', stageId: 'build' });
  expect(env.repo.liveRuns()).toEqual([]);
  down = false;
  await tick(env);
  const next = liveRun(env.repo);
  expect(next).toMatchObject({ stageId: 'build', state: 'working', round: 2, lastOutput: expect.stringMatching(/^commit api\nhusky/) });
  expect(readFileSync(feedbackPath(next), 'utf8')).toStartWith('The commit of the previous attempt was refused in api.');
  await done(env); // the same refusal again
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', runId: next.id, title: 'build stopped: no progress' });
  // A run that ended any other way hands nothing on.
  await env.engine.moveTicket('S-1', 'build');
  await env.engine.idle();
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', round: 1, lastOutput: null });
});

// ---- fix round 5: a proof is for the tree its check ran on; a pane meant to go stays meant to go ----

/** A check runner that counts its calls and fails while `failing` is set. */
function counted() {
  const calls: string[] = [];
  const state = { failing: false };
  const runner: CheckRunner = (command, cwd) => {
    calls.push(cwd);
    const result = state.failing ? { code: 1, output: 'expected 2, got 3', timedOut: false } : { code: 0, output: '', timedOut: false };
    return { result: Promise.resolve(result), kill() {} };
  };
  return { runner, calls, state };
}

/** An ungated build whose check passed and whose pane could not be closed: the agent is alive, nothing is committed. */
async function checkedUnclosed() {
  const check = counted();
  const env = await at('build', {}, check.runner);
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const close = env.herdr.closePane.bind(env.herdr);
  env.herdr.closePane = async () => {
    throw new Error('herdr says no');
  };
  const before = check.calls.length;
  await done(env);
  expect(check.calls.length).toBe(before + 2); // api and web
  expect(env.repo.logFor('S-1').at(-1)).toMatchObject({ action: 'commit.wait' });
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'checking', proof: 'verified' });
  return { ...env, check, checked: check.calls.length, closable: () => void (env.herdr.closePane = close) };
}

test('the agent changed the worktree after its check passed, while its pane could not be closed: the check runs again on the new tree before the commit', async () => {
  const env = await checkedUnclosed();
  env.git.edit(env.api, [{ path: 'src/b.ts', status: 'M' }]); // the agent, still alive, went on
  await tick(env);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'checking', proof: null });
  expect(actions(env.repo).at(-1)).toBe('check.stale');
  expect(env.commits()).toEqual([]);
  env.closable();
  await tick(env);
  expect(env.check.calls.length).toBe(env.checked + 2);
  expect(env.commits()).toEqual(['api S-1: build t2', 'web S-1: build t0']);
  const log = actions(env.repo);
  expect(log.slice(log.indexOf('check.stale'))).toEqual(['check.stale', 'check.pass', 'check.pass', 'commit.closed', 'stage.commit', 'stage.pass', 'stage.start']);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
}, 20_000);

test('the check run again on the new tree fails: the run goes back to work as after any failed check, and nothing is committed', async () => {
  const env = await checkedUnclosed();
  env.git.edit(env.api, [{ path: 'src/b.ts', status: 'M' }]);
  await tick(env);
  env.check.state.failing = true;
  await tick(env);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'working', round: 2, proof: null });
  expect(env.herdr.prompts(env.run.paneId!).at(-1)).toStartWith('The check failed in api.');
  expect(env.commits()).toEqual([]);
  // Its next pass is checked and judged afresh, and committed.
  env.check.state.failing = false;
  env.closable();
  await done(env);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.commits()).toEqual(['api S-1: build t2', 'web S-1: build t0']);
}, 20_000);

test('the check runs once on the normal path, also when the close is confirmed only at the next tick', async () => {
  const env = await checkedUnclosed();
  await tick(env); // nothing changed: the diff is as judged
  env.closable();
  await tick(env);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.check.calls.length).toBe(env.checked);
  expect(actions(env.repo)).not.toContain('check.stale');
}, 20_000);

test('a gated stage: after its gate was approved and the agent changed the worktree, the check runs again before the gate is asked again', async () => {
  const check = counted();
  const env = await at('build', GATED, check.runner);
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.herdr.closePane = async () => {
    throw new Error('herdr says no');
  };
  await done(env);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  const checked = check.calls.length;
  env.git.edit(env.api, [{ path: 'src/b.ts', status: 'M' }]);
  await tick(env);
  expect(env.repo.openAsks()).toEqual([]);
  expect(check.calls.length).toBe(checked);
  await tick(env);
  expect(check.calls.length).toBe(checked + 1); // the gated build checks api only
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate', subject: expect.stringContaining('t2') });
  expect(env.commits()).toEqual([]);
}, 20_000);

/** A build without a check whose pane was closed, but herdr could not be read right after: the close is not confirmed. */
const UNCHECKED = {
  stages: [
    { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', max_attempts: 3 },
    { id: 'review', owner: 'skeptic', prompt: 'prompts/review.md', on_reject: 'build' },
  ],
};

async function closedUnconfirmed() {
  const env = await at('build', UNCHECKED);
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const close = env.herdr.closePane.bind(env.herdr);
  const snapshot = env.herdr.snapshot.bind(env.herdr);
  const herdr = { down: false };
  env.herdr.closePane = async id => {
    await close(id);
    herdr.down = true;
  };
  env.herdr.snapshot = async () => {
    if (herdr.down) throw new Error('herdr is down');
    return snapshot();
  };
  await done(env);
  expect(env.repo.logFor('S-1').at(-1)).toMatchObject({ action: 'commit.wait' });
  herdr.down = false;
  return { ...env, herdr: Object.assign(env.herdr, { state: herdr }) };
}

test('the close went through unconfirmed and a diff ask came in between: after the answer the close is confirmed, not taken for a vanished pane', async () => {
  const env = await closedUnconfirmed();
  env.git.edit(env.api, [{ path: 'package.json', status: 'M' }]); // someone else's change, which needs an approval
  await tick(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'diff', runId: env.run.id });
  // The approval's diff is read again outside the queue; a review comes while it is.
  const { snapshot } = env.git;
  let release = (): void => {};
  const held = new Promise<void>(r => (release = r));
  env.git.snapshot = async (...a) => {
    await held;
    return snapshot(...a);
  };
  await env.engine.answerAsk(openAsk(env.repo, 'S-1').id, { answer: 'approve', why: 'test' });
  await env.engine.tick();
  expect(env.repo.getRun(env.run.id)!.state).toBe('checking');
  env.git.snapshot = snapshot;
  release();
  await env.engine.idle();
  expect(actions(env.repo)).not.toContain('recover.interrupt');
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', paneId: null });
  expect(env.commits()).toEqual(['api S-1: build t2', 'web S-1: build t0']);
}, 20_000);

test('the close went through unconfirmed and the ticket was paused: resumed, the close is confirmed and the commit made; the stage does not start again', async () => {
  const env = await closedUnconfirmed();
  await env.engine.pauseTicket('S-1');
  await env.engine.resumeTicket('S-1');
  await env.engine.idle();
  expect(env.repo.getRun(env.run.id)!.state).toBe('checking');
  await tick(env);
  expect(actions(env.repo)).not.toContain('stage.restart');
  expect(actions(env.repo)).not.toContain('recover.interrupt');
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', paneId: null });
  expect(env.commits()).toEqual(['api S-1: build t1', 'web S-1: build t0']);
}, 20_000);

test('a ticket moved to the same stage while the stage sent back from its commit has not started again starts it in its first round', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, REFUSED);
  const snapshot = env.herdr.snapshot.bind(env.herdr);
  const commit = env.git.commit;
  let down = false;
  env.herdr.snapshot = async () => {
    if (down) throw new Error('herdr is down');
    return snapshot();
  };
  env.git.commit = async (...a) => {
    env.git.commit = commit;
    down = true; // as in the test above: the stage sent back cannot start yet
    void env.engine.reconcile('reconnect');
    return commit(...a);
  };
  await done(env);
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'queued', stageId: 'build' });
  await env.engine.pauseTicket('S-1'); // held there: no run of the stage has started since
  down = false;
  await tick(env);
  expect(env.repo.liveRuns()).toEqual([]);
  await env.engine.moveTicket('S-1', 'build');
  await env.engine.idle();
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', round: 1, lastOutput: null });
  expect(env.repo.getRun(env.run.id)!.lastOutput).toMatch(/^commit api\nhusky/); // the output is kept, without the mark
});

// ---- a commit a killed job made (plan 3, task 2) ----

/** Build passes and its commit is held; the ticket is paused while git commits, then `finish` ends that commit. The job's outcome is discarded. */
async function pausedInCommit(env: Awaited<ReturnType<typeof at>>, finish: (...a: Parameters<FakeGit['commit']>) => Promise<Committed>): Promise<void> {
  let release!: () => void;
  const held = new Promise<void>(r => (release = r));
  env.git.commit = async (...a) => {
    await held;
    return finish(...a);
  };
  await env.engine.agentDone({ runId: env.run.id }, pass);
  for (let i = 0; i < 200 && liveRun(env.repo).paneId !== null; i++) await Bun.sleep(1);
  await env.engine.pauseTicket('S-1');
  release();
  await env.engine.idle();
  expect(env.repo.logFor('S-1').at(-1)!.action).toBe('commit.discard');
  expect(actions(env.repo)).not.toContain('stage.commit');
}

test.each([
  ['its changes need nobody', [{ path: 'src/formatted.ts', status: 'M' }]],
  ['one of its changes needs a human', [{ path: 'package.json', status: 'M' }]],
] as [string, Change[]][])('a commit made by a killed job is found on resume, logged once and its hook delta judged (%s)', async (what, delta) => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  hooked(env, delta);
  const { commit } = env.git;
  await pausedInCommit(env, commit); // git made the commit, and a hook changed it
  const rec = () => JSON.parse(readFileSync(join(ticketDir('S-1'), 'diffs', '03-build.json'), 'utf8'));
  expect(rec().committing).toEqual({ api: 'h0', web: 'h0' });
  await env.engine.resumeTicket('S-1');
  await tick(env);
  expect(env.commits().filter(c => c.startsWith('api'))).toEqual(['api S-1: build t1']); // not made again
  const made = env.repo.logFor('S-1').filter(e => e.action === 'stage.commit');
  expect(made.map(e => e.reason)).toEqual([expect.stringMatching(/^api c\d+ \(made before the daemon stopped or the stage paused\)$/)]);
  const differs = env.repo.logFor('S-1').filter(e => e.action === 'commit.differs').map(e => e.reason);
  if (what === 'its changes need nobody') {
    expect(differs).toEqual(['api: a commit hook changed what was committed; its changes were judged and need nobody']);
    expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
    expect(endTree()).toBe('hooktree');
    expect(env.repo.openAsks()).toEqual([]);
    expect(rec().committing).toEqual({ web: 'h0' }); // api's commit is applied
    return;
  }
  expect(differs).toEqual(['api: a commit hook changed what was committed; 1 of its changes need a human']);
  expect(env.repo.openAsks()).toMatchObject([{ kind: 'diff', title: 'build: a commit hook made 1 change(s) that need your approval', body: 'ask_first: api:package.json: dependencies', runId: env.run.id }]);
  expect(env.repo.getRun(env.run.id)!.state).toBe('checking');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(endTree()).toBe('hooktree');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit')).toHaveLength(1);
});

test.each([
  ['another subject', 'wip', ['h0'], null],
  ['another parent', 'S-1: build', ['h7'], null],
  ['a merge', 'S-1: build', ['h0', 'h8'], null],
  ['another branch', 'S-1: build', ['h0'], 'wip/other'],
] as [string, string, string[], string | null][])('a HEAD moved by something else is not taken for drover\'s commit (%s)', async (_, subject, parents, branch) => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const { commit, facts, commitInfo } = env.git;
  await pausedInCommit(env, async () => REFUSED); // git made no commit
  env.git.commit = commit;
  // Someone else commits in the worktree while the ticket is paused.
  env.git.facts = async co => {
    const f = (await facts(co))!;
    return co.path === env.api ? { ...f, head: 'h9', branch: branch ?? f.branch } : f;
  };
  env.git.commitInfo = async (co, sha) => (sha === 'h9' ? { parents, subject, tree: 't9' } : commitInfo(co, sha));
  env.git.refuse(env.api, CHANGED);
  await env.engine.resumeTicket('S-1');
  await tick(env);
  expect(env.commits().filter(c => c.startsWith('api'))).toEqual(['api S-1: build t1']);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'commit.fail').map(e => e.reason)).toEqual(['api: the worktree changed after it was judged']);
  fresh(env, 2);
  expect(actions(env.repo)).not.toContain('stage.commit');
});

test('a killed job that made no commit commits on resume as today', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const { commit } = env.git;
  await pausedInCommit(env, async () => REFUSED); // the daemon stopped the job before git committed
  env.git.commit = commit;
  await env.engine.resumeTicket('S-1');
  await tick(env);
  expect(env.commits()).toEqual(['api S-1: build t1', 'web S-1: build t0']);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit').map(e => e.reason)).toEqual([expect.stringMatching(/^api c\d+$/)]);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
});

test('the skip-worktree files a sparse worktree had on disk at the stage\'s base are what its later snapshots and its commit take as files', async () => {
  const env = await at('spec');
  env.git.presentSkip(env.api, ['docs/x.md']); // from the spec's base on
  const shots: unknown[] = [];
  const kept: unknown[] = [];
  const { snapshot, commit } = env.git;
  env.git.snapshot = async (co, index, opts) => {
    if (co.path === env.api) shots.push(opts);
    return snapshot(co, index, opts);
  };
  env.git.commit = async (co, ...rest) => {
    if (co.path === env.api) kept.push(rest[6]);
    return commit(co, ...rest);
  };
  await env.engine.agentDone({ runId: env.run.id }, pass);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  const build = liveRun(env.repo);
  expect(build.stageId).toBe('build');
  expect(JSON.parse(readFileSync(join(ticketDir('S-1'), 'diffs', '03-build.json'), 'utf8')).base.api.presentSkip).toEqual(['docs/x.md']);
  shots.length = 0;
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  await done(env);
  expect(env.repo.getRun(build.id)!.state).toBe('passed');
  expect(shots.length).toBeGreaterThan(0);
  expect(shots.every(o => JSON.stringify(o) === JSON.stringify({ presentSkipAtBase: ['docs/x.md'] }))).toBe(true);
  expect(kept).toEqual([{ presentSkipAtBase: ['docs/x.md'] }]);
});

test('a commit a killed job made is taken from the tree handed to git commit, as the job had it (its filters run)', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  hooked(env, [{ path: 'src/formatted.ts', status: 'M' }]);
  const { commit, changes } = env.git;
  await pausedInCommit(env, commit);
  const filtered = 'f'.repeat(40);
  mkdirSync(join(env.api, '.git'), { recursive: true }); // the fake's git directory
  writeFileSync(join(env.api, '.git', 'drover-staged'), `${filtered}\n`);
  const from: string[] = [];
  env.git.changes = async (co, a, b) => {
    if (b === 'hooktree') from.push(a);
    return changes(co, a, b);
  };
  await env.engine.resumeTicket('S-1');
  await tick(env);
  expect(from).toEqual([filtered]);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit')).toHaveLength(1);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
});
