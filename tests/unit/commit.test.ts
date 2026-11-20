import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliPath } from '../../src/agents/channel';
import { Engine } from '../../src/engine/engine';
import type { Change, Committed } from '../../src/engine/git';
import { ticketDir } from '../../src/paths';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, checks, type FakeGit, liveRun, openAsk, setup, teardown } from './helpers';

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

async function at(stageId: string, overrides: Record<string, unknown> = {}) {
  const env = await atStage('S-1', stageId, checks(), overrides) as Env;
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

test('a passing stage is committed once per changed worktree, after the diff check, before the pass', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  await done(env);
  expect(env.commits()).toEqual(['api S-1: build t1', 'web S-1: build t0']);
  const log = env.repo.logFor('S-1');
  const made = log.filter(e => e.action === 'stage.commit');
  expect(made.map(e => [e.actor, e.reason])).toEqual([['daemon', expect.stringMatching(/^api c\d+$/)]]); // web had nothing to commit
  expect(actions(env.repo).slice(-4)).toEqual(['check.pass', 'stage.commit', 'stage.pass', 'stage.start']);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
});

test('with a gate nothing is committed until the gate is approved', async () => {
  const env = await at('build', GATED);
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate', title: 'build ready' });
  expect(env.commits()).toEqual([]);
  const gate = openAsk(env.repo, 'S-1');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.commits()).toEqual(['api S-1: build t1', 'web S-1: build t0']);
  expect(actions(env.repo).slice(-5)).toEqual(['ask.answer', 'stage.commit', 'stage.pass', 'ask.apply', 'stage.start']);
  expect(env.repo.getAsk(gate.id)).toMatchObject({ appliedAt: expect.any(Number) });
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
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

test('a refused commit sends the agent back with git\'s output in a note and the stage does not pass', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, REFUSED);
  await done(env);
  expect(liveRun(env.repo)).toMatchObject({ id: env.run.id, state: 'working', round: 2, proof: null });
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'build' });
  const file = join(ticketDir('S-1'), 'notes', '03-01-commit-output.txt');
  expect(env.herdr.prompts(env.run.paneId!).at(-1))
    .toBe(`The commit was refused in api. Its output is in ${file}. Fix what it reports, then run ${cliPath(env.run.id)} done again. Do not commit yourself.`);
  expect(readFileSync(file, 'utf8')).toBe(REFUSED.output);
  expect(actions(env.repo)).not.toContain('stage.commit');
  expect(env.repo.logFor('S-1').at(-1)).toMatchObject({ action: 'commit.fail', reason: 'api: refused' });
  // The next reported pass is checked, judged and committed again.
  await done(env);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', round: 2 });
  expect(env.commits()).toEqual(['api S-1: build t1', 'api S-1: build t1', 'web S-1: build t0']);
});

test('the same refusal twice stops for no progress with the output for the human', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, REFUSED, { ...REFUSED, output: 'husky - pre-commit hook exited with code 1 (93ms)' });
  await done(env);
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: no progress', body: 'husky - pre-commit hook exited with code 1 (93ms)' });
  expect(liveRun(env.repo)).toMatchObject({ state: 'working', round: 2 });
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
});

test('a refusal in the last round stops for rounds used up', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, { ...REFUSED, output: 'one' }, { ...REFUSED, output: 'two' }, { ...REFUSED, output: 'three' });
  for (let i = 0; i < 3; i++) await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: rounds used up', body: 'three' });
});

test('a worktree that changed after it was judged is judged again, then committed', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, CHANGED);
  const judged = () => env.git.calls.filter(c => c === `snapshot ${env.api}`).length;
  const before = judged();
  await done(env);
  expect(judged()).toBe(before + 2);
  expect(env.commits()).toEqual(['api S-1: build t1', 'api S-1: build t1', 'web S-1: build t0']);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', round: 1 });
  expect(env.repo.logFor('S-1').filter(e => e.action === 'commit.fail').map(e => e.reason)).toEqual(['api: the worktree changed after it was judged']);
});

test('what changed after it was judged is judged, not committed unseen', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const commit = env.git.commit;
  let first = true;
  env.git.commit = async (co, message, tree, branch, index, pgid) => {
    if (first && co.path === env.api) {
      first = false;
      env.git.edit(env.api, [{ path: '.env', status: 'A' }]); // slipped in between the judgement and the commit
    }
    return commit(co, message, tree, branch, index, pgid);
  };
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'diff' });
  expect(openAsk(env.repo, 'S-1').body).toMatch(/^never_auto: api:\.env: secrets: /);
  expect(actions(env.repo)).not.toContain('stage.commit');
});

test('a worktree that keeps changing is a commit failure', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, CHANGED, CHANGED);
  await done(env);
  expect(liveRun(env.repo)).toMatchObject({ state: 'working', round: 2 });
  const file = join(ticketDir('S-1'), 'notes', '03-01-commit-output.txt');
  expect(readFileSync(file, 'utf8')).toBe('the worktree kept changing while it was being committed');
  expect(env.herdr.prompts(env.run.paneId!).at(-1)).toStartWith('The commit was refused in api.');
});

test('one worktree committed, the next refused: the first commit stays and is not repeated', async () => {
  const env = await at('build');
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.edit(env.web, [{ path: 'src/w.ts', status: 'M' }]);
  env.git.refuse(env.web, REFUSED);
  await done(env);
  expect(liveRun(env.repo)).toMatchObject({ state: 'working', round: 2 });
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit').map(e => e.reason!.split(' ')[0])).toEqual(['api']);
  expect(env.herdr.prompts(env.run.paneId!).at(-1)).toStartWith('The commit was refused in web.');
  await done(env);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit').map(e => e.reason!.split(' ')[0])).toEqual(['api', 'web']);
  // The agent of the stage after is not held to the daemon's own commits.
  await done(env);
  expect(env.repo.openAsks().map(a => a.kind)).toEqual(['human_stage']);
});

test('a commit refused after its gate was approved: the gate is asked again after the next reported pass', async () => {
  const env = await at('build', GATED);
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, REFUSED);
  await done(env);
  const gate = openAsk(env.repo, 'S-1');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(liveRun(env.repo)).toMatchObject({ id: env.run.id, state: 'working', round: 2 });
  expect(env.repo.getAsk(gate.id)).toMatchObject({ appliedAt: expect.any(Number) });
  expect(env.repo.openAsks()).toEqual([]);
  await done(env);
  const again = openAsk(env.repo, 'S-1');
  expect(again).toMatchObject({ kind: 'gate', title: 'build ready' });
  expect(again.id).not.toBe(gate.id);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
});

test('a worktree that changed under an approved gate goes back to its gate once it is judged again', async () => {
  const env = await at('build', GATED);
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.refuse(env.api, CHANGED);
  await done(env);
  const gate = openAsk(env.repo, 'S-1');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  const again = openAsk(env.repo, 'S-1');
  expect(again).toMatchObject({ kind: 'gate', title: 'build ready' });
  expect(again.id).not.toBe(gate.id);
  expect(env.repo.getRun(env.run.id)!.state).toBe('waiting_gate');
  expect(actions(env.repo)).not.toContain('stage.commit');
});

// ---- a daemon that stops between the steps ----

async function restarted(env: Env): Promise<Engine> {
  const engine = new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, git: env.git });
  await engine.reconcile();
  await engine.idle();
  await engine.tick();
  await engine.idle();
  return engine;
}

test.each(['no gate', 'gate'])('restart while the commit is being made (%s): it is made again and the stage passes once', async kind => {
  const env = await at('build', kind === 'gate' ? GATED : {});
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const commit = env.git.commit;
  env.git.commit = () => new Promise(() => {}); // the daemon dies while git commits
  await env.engine.agentDone({ runId: env.run.id }, pass);
  for (let i = 0; i < 100 && !env.repo.openAsks().length && liveRun(env.repo).proof === null; i++) await Bun.sleep(1);
  if (kind === 'gate') {
    for (let i = 0; i < 100 && !env.repo.openAsks().length; i++) await Bun.sleep(1);
    await env.engine.answerAsk(openAsk(env.repo, 'S-1').id, { answer: 'approve' });
    expect(env.repo.getRun(env.run.id)!.state).toBe('waiting_gate');
  } else {
    await Bun.sleep(20);
    expect(env.repo.getRun(env.run.id)!.state).toBe('checking');
  }
  env.git.commit = commit;
  await restarted(env);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit')).toHaveLength(1);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.pass' && e.reason === 'ok')).toHaveLength(kind === 'gate' ? 1 : 3);
  expect(liveRun(env.repo).stageId).toBe('review');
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
  // The second attempt found the tree already committed: the daemon's own commit is not held against the stage.
  expect(env.commits().filter(c => c.startsWith('api'))).toHaveLength(2);
  expect(env.repo.openAsks()).toEqual([]);
});

test('paused while an approved gate\'s commit is being made: resume carries the approval out', async () => {
  const env = await at('build', GATED);
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  await done(env);
  const commit = env.git.commit;
  env.git.commit = (co, ...rest) => new Promise((_, reject) => co.signal!.addEventListener('abort', () => reject(new Error('killed')))); // ends when the job is killed
  const gate = openAsk(env.repo, 'S-1');
  await env.engine.answerAsk(gate.id, { answer: 'approve' });
  await env.engine.pauseTicket('S-1');
  await env.engine.idle();
  expect(env.repo.getRun(env.run.id)!.state).toBe('waiting_gate');
  expect(env.repo.getAsk(gate.id)).toMatchObject({ state: 'answered', appliedAt: null });
  expect(env.repo.logFor('S-1').at(-1)!.action).toBe('commit.discard');
  env.git.commit = commit;
  await env.engine.resumeTicket('S-1');
  await env.engine.idle();
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.repo.getAsk(gate.id)).toMatchObject({ appliedAt: expect.any(Number) });
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit')).toHaveLength(1);
});

// ---- fix round 1 ----

test('committing that throws is said and is a refused commit: the agent is sent back, nothing hangs', async () => {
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
  expect(liveRun(env.repo)).toMatchObject({ id: env.run.id, state: 'working', round: 2 });
  expect(readFileSync(join(ticketDir('S-1'), 'notes', '03-01-commit-output.txt'), 'utf8')).toBe('drover failed while committing: disk on fire (see daemon.log)');
  env.git.commit = commit;
  await done(env);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
});

/** The next commit in api is one a hook changed: its tree is `hooktree`, which differs from the judged one by `delta`. */
function hooked(env: Awaited<ReturnType<typeof at>>, delta: Change[]): void {
  const { commit, changes } = env.git;
  env.git.commit = async (co, ...rest) => {
    const r = await commit(co, ...rest);
    env.git.commit = commit;
    return r.ok && r.sha !== null ? { ...r, committed: 'hooktree' } : r;
  };
  env.git.changes = async (co, from, to) => (to === 'hooktree' ? delta : changes(co, from, to));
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
  await answer(env.engine, env.repo, 'S-1', 'approve'); // (on real worktrees the committed tree is then the next base: diff-real.test.ts)
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit')).toHaveLength(1);
  expect(liveRun(env.repo).stageId).toBe('review');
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
