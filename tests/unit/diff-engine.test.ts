import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliPath } from '../../src/agents/channel';
import { Engine } from '../../src/engine/engine';
import type { Change } from '../../src/engine/git';
import { ticketDir } from '../../src/paths';
import { recordBase } from '../../src/engine/stage-diff';
import { readApproved } from '../../src/policy/scope';
import { FakePr } from '../../src/pr/fake';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, checks, type FakeGit, liveRun, openAsk, runDirOf, setup, teardown, writePrText } from './helpers';

// The diff check in the engine, git scripted (`fakeGit`): what a stage changed is what the test says it changed.

afterEach(teardown);

const pass = { status: 'pass', summary: 'ok' } as const;
type Env = Awaited<ReturnType<typeof setup>> & { git: FakeGit };
const path = (repo: Repo, name: string): string => repo.worktreesFor('S-1').find(w => w.repo === name)!.path;
const actions = (repo: Repo): string[] => repo.logFor('S-1').map(e => e.action);
const OUTSIDE: Change[] = [{ path: 'lib/x.ts', status: 'A' }];
const FIXED = 'Some of these cannot be approved. When their cause is gone, answer "look again" (the changes are read again; the agent is not told). Reject has the agent revert them all. Or cancel the ticket.';

async function done(env: { engine: Engine; repo: Repo }): Promise<void> {
  if (liveRun(env.repo).stageId === 'pr') writePrText(liveRun(env.repo));
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass);
  await env.engine.idle();
}

/** A ticket at build, its spec approved with a scope fencing api to `src` and `package.json`. */
async function atBuild(overrides: Record<string, unknown> = {}, runCheck = checks()) {
  const env = await atStage('S-1', 'spec', runCheck, overrides) as Env;
  writeFileSync(join(runDirOf(liveRun(env.repo)), 'scope.json'), JSON.stringify({ fence: { api: ['src', 'package.json'], web: ['.'] }, important: [] }));
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
  return { ...env, api: path(env.repo, 'api'), web: path(env.repo, 'web'), run: liveRun(env.repo) };
}

/** A new engine on the same store, herdr and git, reconciled: the daemon was restarted. */
async function restarted(env: Env): Promise<Engine> {
  const engine = new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: env.git });
  await engine.reconcile();
  await engine.idle();
  await engine.tick();
  await engine.idle();
  return engine;
}

test('a stage with violations waits on the human before its gate', async () => {
  const env = await atBuild();
  env.git.edit(env.api, OUTSIDE);
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({
    kind: 'diff', type: 'approve', title: 'build: 1 change(s) need your approval', body: 'fence: api:lib/x.ts: edit outside the fence: api:lib/x.ts',
    subject: '["diff:api:lib/x.ts:fence"]', runId: env.run.id,
  });
  expect(liveRun(env.repo)).toMatchObject({ state: 'checking', proof: 'verified' });
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'waiting_human', stageId: 'build' });
  expect(env.git.calls.filter(c => c.startsWith('commit'))).toEqual([]);
  expect(actions(env.repo).slice(-2)).toEqual(['diff.hold', 'ask.raise']);
});

test('approve widens the fence and the stage passes', async () => {
  const env = await atBuild();
  env.git.edit(env.api, OUTSIDE);
  await done(env);
  const ask = openAsk(env.repo, 'S-1');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'review' });
  expect(readApproved('S-1')!.fence.api).toEqual(['src', 'package.json', 'lib/x.ts']);
  expect(env.repo.grantsForTicket('S-1').map(g => [g.key, g.state, g.kind, g.runId, g.askId])).toEqual([['diff:api:lib/x.ts:fence', 'granted', 'once', env.run.id, ask.id]]);
  expect(env.repo.getAsk(ask.id)).toMatchObject({ appliedAt: expect.any(Number), deliveredAt: null });
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', proof: 'verified', round: 1 });
  expect(env.git.calls.filter(c => c.startsWith('commit')).map(c => c.split(' ').slice(2).join(' '))).toEqual(['S-1: build t1', 'S-1: build t0']);
});

test('reject sends the agent back with the list in a file', async () => {
  const env = await atBuild();
  env.git.edit(env.api, OUTSIDE);
  await done(env);
  const ask = openAsk(env.repo, 'S-1');
  await answer(env.engine, env.repo, 'S-1', 'reject', 'not that folder');
  expect(liveRun(env.repo)).toMatchObject({ id: env.run.id, state: 'working', round: 2, proof: null });
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'build' });
  const file = join(ticketDir('S-1'), 'notes', '03-01-revert.txt');
  expect(env.herdr.prompts(env.run.paneId!).at(-1)).toBe(`These changes were not approved. The list is in ${file}. Revert them, then run ${cliPath(env.run.id)} done again.`);
  expect(readFileSync(file, 'utf8')).toBe('fence: api:lib/x.ts: edit outside the fence: api:lib/x.ts\n\nNote from the human: not that folder\n');
  expect(env.repo.getAsk(ask.id)).toMatchObject({ appliedAt: expect.any(Number), deliveredAt: expect.any(Number) });
  expect(env.repo.grantsForTicket('S-1')).toEqual([]);
  expect(readApproved('S-1')!.fence.api).toEqual(['src', 'package.json']);
  expect(env.git.calls.filter(c => c.startsWith('commit'))).toEqual([]);
  // Not reverted: asked again. Reverted: the stage passes and is committed.
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'diff' });
  await answer(env.engine, env.repo, 'S-1', 'reject');
  expect(liveRun(env.repo)).toMatchObject({ state: 'working', round: 3 });
  env.git.revert(env.api);
  await done(env);
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'review' });
});

test('a reject with no round left stops the stage for the human', async () => {
  const env = await atBuild(); // build has three rounds
  env.git.edit(env.api, OUTSIDE);
  for (const round of [1, 2]) {
    await done(env);
    await answer(env.engine, env.repo, 'S-1', 'reject');
    expect(liveRun(env.repo)).toMatchObject({ state: 'working', round: round + 1 });
  }
  await done(env);
  await answer(env.engine, env.repo, 'S-1', 'reject');
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: rounds used up', body: 'fence: api:lib/x.ts: edit outside the fence: api:lib/x.ts' });
  expect(liveRun(env.repo)).toMatchObject({ state: 'working', round: 3 });
});

test('an edit made after the check passed, while the human decides on the diff, is checked before it is committed as verified', async () => {
  const runner = checks();
  const env = await atBuild({}, runner);
  const before = runner.calls.length;
  env.git.edit(env.api, OUTSIDE);
  await done(env);
  expect(openAsk(env.repo, 'S-1').kind).toBe('diff');
  env.git.edit(env.api, [{ path: 'src/late.ts', status: 'A' }]); // the agent is still live, and edits after its check
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(actions(env.repo).at(-1)).toBe('check.stale');
  expect(liveRun(env.repo)).toMatchObject({ state: 'checking', proof: null });
  expect(env.git.calls.filter(c => c.startsWith('commit'))).toEqual([]);
  await env.engine.tick();
  await env.engine.idle();
  // The check ran a second time, on what is committed; then the stage passed, verified.
  expect(runner.calls.length - before).toBe(2 * 2);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
  expect(env.git.calls.filter(c => c.startsWith(`commit ${env.api}`))).toHaveLength(1);
});

test('a check that changes the worktree each time it runs stops the stage at its second stale run, not for ever', async () => {
  const runner = checks();
  let edit = (_cwd: string) => {};
  const writing = Object.assign((command: string, cwd: string, ms: number, pgid?: string) => {
    edit(cwd); // a snapshot test that writes a file git does not ignore
    return runner(command, cwd, ms, pgid);
  }, { calls: runner.calls });
  const env = await atBuild({}, writing);
  edit = cwd => { if (cwd === env.api) env.git.edit(env.api, [{ path: `src/__snapshots__/${runner.calls.length}.snap`, status: 'A' }]); };
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  await done(env);
  expect(actions(env.repo).filter(a => a === 'check.stale')).toHaveLength(1);
  await env.engine.tick();
  await env.engine.idle();
  expect(actions(env.repo).filter(a => a === 'check.stale')).toHaveLength(1);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: the worktree changed while its check ran', body: expect.stringContaining('.gitignore') });
  expect(liveRun(env.repo)).toMatchObject({ state: 'working', proof: null });
  expect(env.git.calls.filter(c => c.startsWith('commit'))).toEqual([]);
  // More rounds: the count starts again.
  await answer(env.engine, env.repo, 'S-1', 'more rounds');
  edit = () => {};
  await done(env);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
});

test('a stale mark from before a failed re-check and a resume does not stop the stage at its next, single stale run', async () => {
  const runner = checks();
  let edit = (_cwd: string) => {};
  let failing = false;
  const writing = Object.assign((command: string, cwd: string, ms: number, pgid?: string) => {
    edit(cwd);
    if (failing) return { result: Promise.resolve({ code: 1, output: 'broken', timedOut: false }), kill() {} };
    return runner(command, cwd, ms, pgid);
  }, { calls: runner.calls });
  const env = await atBuild({}, writing);
  const once = (name: string) => { let n = 0; edit = cwd => { if (cwd === env.api && n++ === 0) env.git.edit(env.api, [{ path: `src/${name}.ts`, status: 'A' }]); }; };
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  once('first');
  await done(env); // round 1: stale once
  expect(actions(env.repo).filter(a => a === 'check.stale')).toHaveLength(1);
  edit = () => {};
  failing = true;
  await env.engine.tick(); // its re-check fails: round 2
  await env.engine.idle();
  expect(liveRun(env.repo)).toMatchObject({ state: 'working', round: 2 });
  failing = false;
  await env.engine.pauseTicket('S-1');
  await env.engine.resumeTicket('S-1'); // round 1 again
  expect(liveRun(env.repo)).toMatchObject({ state: 'working', round: 1 });
  once('second');
  await done(env); // one legitimate stale
  expect(actions(env.repo).filter(a => a === 'check.stale')).toHaveLength(2);
  edit = () => {};
  await env.engine.tick();
  await env.engine.idle();
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
});

test('a diff ask of a run that failed is superseded by the retry: approving it later grants nothing', async () => {
  const env = await atBuild();
  env.git.edit(env.api, OUTSIDE);
  await done(env);
  const diffAsk = openAsk(env.repo, 'S-1');
  expect(diffAsk.kind).toBe('diff');
  await env.engine.failAgent(env.run.id, 'misplaced');
  await env.engine.idle();
  await env.engine.answerAsk(env.repo.openAsks().find(a => a.kind === 'failed')!.id, { answer: 'retry' });
  await env.engine.idle();
  const run2 = liveRun(env.repo);
  expect(env.repo.getAsk(diffAsk.id)).toMatchObject({ state: 'answered', answer: 'superseded' });
  const q = await env.engine.raiseAsk({ runId: run2.id }, { type: 'question', title: 'q' });
  await expect(env.engine.answerAsk(diffAsk.id, { answer: 'approve', why: 'test' })).rejects.toMatchObject({ code: 'already_answered' });
  expect(env.repo.grantsForTicket('S-1').filter(g => g.key.startsWith('diff:'))).toEqual([]);
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(env.repo.openAsks().map(a => a.id)).toEqual([q.id]);
});

test('check runs before the diff check, the gate after', async () => {
  const runner = checks(['fail:boom']);
  const env = await atBuild({}, runner);
  env.git.edit(env.api, OUTSIDE);
  const snapshots = env.git.calls.length;
  await done(env);
  // The check failed: nothing was read of the diff. (The check took each worktree's tree once, right before its commands.)
  expect(liveRun(env.repo)).toMatchObject({ state: 'working', round: 2 });
  expect(env.git.calls.slice(snapshots)).toEqual([`snapshot ${env.api}`, `snapshot ${env.web}`]);
  await done(env);
  expect(openAsk(env.repo, 'S-1').kind).toBe('diff');
  expect(actions(env.repo).filter(a => ['check.pass', 'diff.hold', 'gate.wait'].includes(a)).slice(-3)).toEqual(['check.pass', 'check.pass', 'diff.hold']);
  // A gated stage: the diff ask comes first, its gate once the diff is clean.
  await answer(env.engine, env.repo, 'S-1', 'approve'); // build passes
  await done(env); // review
  await answer(env.engine, env.repo, 'S-1', 'pass'); // the human's test stage
  env.git.edit(env.web, [{ path: 'README.md', status: 'M' }]);
  await done(env); // pr, by the planner, who may not edit code
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'diff', title: 'pr: 1 change(s) need your approval' });
  expect(openAsk(env.repo, 'S-1').body).toStartWith('power: web:README.md: outside powers (edit_code): ');
  expect(actions(env.repo).filter(a => a === 'gate.wait')).toHaveLength(1); // the spec's: pr is not at its gate yet
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate', title: 'pr ready' });
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.getTicket('S-1')!.state).toBe('done');
});

test('a stage without changes passes exactly as before', async () => {
  const env = await atBuild();
  await done(env);
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'review' });
  expect(env.repo.openAsks()).toEqual([]);
  expect(actions(env.repo).filter(a => a.startsWith('diff.') || a === 'stage.commit')).toEqual([]);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
});

test('approving a skipped test does not pass a later branch switch', async () => {
  const env = await atBuild();
  env.git.edit(env.api, [{ path: 'src/a.test.ts', status: 'M' }], ['  it.skip("works", () => {']);
  await done(env);
  const first = openAsk(env.repo, 'S-1');
  expect(first).toMatchObject({ kind: 'diff', body: 'never_auto: api:.: a test was skipped or narrowed: it.skip("works", () => {' });
  expect(first.subject).toBe(JSON.stringify([`diff:api:.:never_auto:${env.run.id}:a test was skipped or narrowed%3A it.skip("works", () => {`]));
  await answer(env.engine, env.repo, 'S-1', 'approve');
  const review = liveRun(env.repo);
  expect(review.stageId).toBe('review');
  const facts = env.git.facts;
  env.git.facts = async co => ({ ...(await facts(co))!, ...(co.path === env.api ? { branch: 'main' } : {}) });
  await done(env);
  // The approval of the skipped test, in the build run, covers nothing here; and no approval moves a commit off the ticket branch.
  const ask = openAsk(env.repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'diff', runId: review.id, type: 'choice', options: ['look again', 'reject', 'cancel'] });
  expect(ask.body.split('\n')[1]).toBe('never_auto: api:.: left the ticket branch for main: switch back to feat/S-1-ticket-s-1 (cannot be approved)');
});

test('an ask-first change approved at the diff check is listed at the pr gate', async () => {
  const env = await atBuild();
  env.git.edit(env.api, [{ path: 'package.json', status: 'M' }]);
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'diff', body: 'ask_first: api:package.json: dependencies' });
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(readApproved('S-1')!.important).toEqual([{ category: 'dependencies', repo: 'api', file: 'package.json', why: 'approved at the build diff check', approved: 'later', reason: 'test' }]);
  await done(env); // review: the change is in its base, and approved
  await answer(env.engine, env.repo, 'S-1', 'pass');
  await done(env); // pr
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate', title: 'pr ready' });
  expect(openAsk(env.repo, 'S-1').body).toStartWith('Important changes:\n- dependencies in api (your reason: test): approved at the build diff check\n    package.json\n');
});

test('an approval given between a spec pass and its gate answer survives the gate', async () => {
  // The spec stage's agent changed a file in a worktree: its diff ask comes before its gate, and what is approved there is kept by the gate's approval.
  const env = await atStage('S-1', 'spec') as Env;
  const spec = liveRun(env.repo);
  writeFileSync(join(runDirOf(spec), 'scope.json'), JSON.stringify({ fence: { api: ['src'], web: ['.'] }, important: [] }));
  const api = path(env.repo, 'api');
  env.git.edit(api, [{ path: 'docs/decisions/0001.md', status: 'A' }]); // the planner holds edit_docs
  await env.engine.agentDone({ runId: spec.id }, pass);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'diff', runId: spec.id, body: 'ask_first: api:docs/decisions/0001.md: architecture' });
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate', title: 'spec ready' });
  expect(openAsk(env.repo, 'S-1').body).toContain('Approved earlier, kept:\nImportant changes:\n- architecture in api (your reason: test): approved at the spec diff check\n    docs/decisions/0001.md');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  const scope = readApproved('S-1')!;
  expect(scope.important).toEqual([{ category: 'architecture', repo: 'api', file: 'docs/decisions/0001.md', why: 'approved at the spec diff check', approved: 'later', reason: 'test' }]);
  expect(scope.fence.api).toEqual(['src', 'docs/decisions/0001.md']);
  expect(liveRun(env.repo).stageId).toBe('build');
});

test('the next stage starts from the previous end tree when nothing was committed', async () => {
  // review, by a persona without commit, changes a file after it was judged: the human's stage has no diff, pr's base is review's end.
  const env = await atBuild();
  await done(env); // build
  const snapshots = () => env.git.calls.filter(c => c === `snapshot ${env.api}`).length;
  const before = snapshots();
  await done(env); // review: one snapshot, its end
  expect(snapshots()).toBe(before + 1);
  expect(env.git.calls.filter(c => c.startsWith('commit')).length).toBe(2); // build's only
  await answer(env.engine, env.repo, 'S-1', 'pass');
  expect(liveRun(env.repo).stageId).toBe('pr');
  expect(snapshots()).toBe(before + 1); // no snapshot for pr's base
  // What changed after review was judged shows in pr's diff, held against pr's agent.
  env.git.edit(env.api, [{ path: 'src/late.ts', status: 'A' }]);
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'diff', title: 'pr: 1 change(s) need your approval' });
});

test('a run that was never judged leaves its changes to the next run\'s diff', async () => {
  const env = await atBuild();
  env.git.edit(env.api, OUTSIDE);
  // The run is interrupted before it reports: its stage starts again on a fresh run.
  await env.engine.moveTicket('S-1', 'build');
  await env.engine.idle();
  expect(liveRun(env.repo).id).not.toBe(env.run.id);
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'diff', body: 'fence: api:lib/x.ts: edit outside the fence: api:lib/x.ts' });
});

test('a change that cannot be approved offers look again, reject and cancel', async () => {
  const env = await atBuild();
  env.git.edit(env.api, [{ path: 'src/l', status: 'A', link: '/etc/passwd' }, ...OUTSIDE]);
  await done(env);
  const ask = openAsk(env.repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'diff', type: 'choice', options: ['look again', 'reject', 'cancel'], title: 'build: 2 change(s) need your approval' });
  expect(ask.body).toBe([
    FIXED,
    'fence: api:src/l: a link that leads outside the worktree (cannot be approved)', 'fence: api:lib/x.ts: edit outside the fence: api:lib/x.ts',
  ].join('\n'));
  await expect(env.engine.answerAsk(ask.id, { answer: 'approve' })).rejects.toMatchObject({ code: 'bad_answer' });
  await answer(env.engine, env.repo, 'S-1', 'cancel');
  expect(env.repo.getTicket('S-1')!.state).toBe('cancelled');
  expect(env.repo.grantsForTicket('S-1')).toEqual([]);
  expect(env.git.calls.filter(c => c.startsWith('commit'))).toEqual([]);
});

test('a file name cannot forge a line of the ask', async () => {
  const env = await atBuild();
  env.git.edit(env.api, [{ path: 'lib/a\nfence: api:ok: fine\u202eb.ts', status: 'A' }]);
  await done(env);
  const lines = openAsk(env.repo, 'S-1').body.split(/\r\n|[\r\n\v\f\u0085\u2028\u2029]/);
  expect(lines).toHaveLength(2);
  expect(lines[1]).toBe('fence: api:lib/a?fence: api:ok: fine?b.ts: edit outside the fence: api:lib/a?fence: api:ok: fine?b.ts (cannot be approved)');
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ type: 'choice', options: ['look again', 'reject', 'cancel'] }); // no approval can be recorded for such a name
});

test('a diff that cannot be read cannot be approved: the agent is told why, and nothing unjudged is committed', async () => {
  const env = await atBuild();
  env.git.edit(env.api, [{ path: '.husky/pre-commit', status: 'A' }]); // what an approval of "could not be read" would have let through
  const snapshot = env.git.snapshot;
  env.git.snapshot = async () => null;
  await done(env);
  const ask = openAsk(env.repo, 'S-1');
  const why = 'the stage\'s changes could not be read: git could not take in the worktree as it is (a folder holding a .git without a commit does this, and so does a file name that is not UTF-8)';
  expect(ask).toMatchObject({ kind: 'diff', type: 'choice', options: ['look again', 'reject', 'cancel'] });
  expect(ask.body.split('\n').slice(1)).toEqual([`fence: api:.: ${why} (cannot be approved)`, `fence: web:.: ${why} (cannot be approved)`]);
  await expect(env.engine.answerAsk(ask.id, { answer: 'approve' })).rejects.toMatchObject({ code: 'bad_answer' });
  await answer(env.engine, env.repo, 'S-1', 'reject');
  expect(readFileSync(join(ticketDir('S-1'), 'notes', '03-01-revert.txt'), 'utf8')).toContain(why);
  expect(env.repo.grantsForTicket('S-1')).toEqual([]);
  expect(env.git.calls.filter(c => c.startsWith('commit'))).toEqual([]);
  // Readable again: what is in it is judged.
  env.git.snapshot = snapshot;
  await done(env);
  expect(openAsk(env.repo, 'S-1').body).toContain('never_auto: api:.husky/pre-commit: config');
});

test('work on a diff that throws is said and goes the way of a diff nobody could read', async () => {
  const env = await atBuild();
  env.git.changes = async () => {
    throw new Error('boom');
  };
  env.git.edit(env.api, OUTSIDE);
  const said = console.error;
  const errors: unknown[] = [];
  console.error = (...a: unknown[]) => void errors.push(a);
  try {
    await done(env);
  } finally {
    console.error = said;
  }
  expect(errors).toHaveLength(1);
  const ask = openAsk(env.repo, 'S-1');
  expect(ask.type).toBe('choice');
  expect(ask.body.split('\n')[1]).toBe('fence: api:.: the stage\'s changes could not be read: drover failed while reading it (boom; see daemon.log) (cannot be approved)');
  // Not read again and again behind the human's back.
  const calls = env.git.calls.length;
  await env.engine.tick();
  await env.engine.idle();
  expect(env.git.calls.length).toBe(calls);
});

test('the diff is read outside the queue: a ticket command is taken meanwhile and its result is then discarded', async () => {
  const env = await atBuild();
  let release!: () => void;
  const held = new Promise<void>(r => (release = r));
  const snapshot = env.git.snapshot;
  env.git.snapshot = async (co, index) => {
    if (env.repo.getRun(env.run.id)!.proof !== null) await held; // the diff's snapshots, not the check's
    return snapshot(co, index);
  };
  env.git.edit(env.api, OUTSIDE);
  await env.engine.agentDone({ runId: env.run.id }, pass);
  for (let i = 0; i < 50 && liveRun(env.repo).proof === null; i++) await Bun.sleep(1); // its check passed, its diff is being read
  expect(liveRun(env.repo)).toMatchObject({ state: 'checking', proof: 'verified' });
  await env.engine.pauseTicket('S-1'); // not held up by the read
  expect(env.repo.getTicket('S-1')!.state).toBe('paused');
  release();
  await env.engine.idle();
  expect(env.repo.openAsks()).toEqual([]);
  expect(actions(env.repo).at(-1)).toBe('diff.discard');
  // Resumed: the diff is read again, the check is not run again.
  await env.engine.resumeTicket('S-1');
  await env.engine.tick();
  await env.engine.idle();
  expect(openAsk(env.repo, 'S-1').kind).toBe('diff');
});

// ---- a daemon that stops between the steps ----

test('restart with the diff ask open: nothing changes, and it is still answered', async () => {
  const env = await atBuild();
  env.git.edit(env.api, OUTSIDE);
  await done(env);
  const ask = openAsk(env.repo, 'S-1');
  const engine = await restarted(env);
  expect(env.repo.openAsks().map(a => a.id)).toEqual([ask.id]);
  expect(liveRun(env.repo)).toMatchObject({ state: 'checking' });
  await answer(engine, env.repo, 'S-1', 'approve');
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'review' });
});

test('restart before the diff was judged: it is read again, the check is not run again', async () => {
  const runner = checks();
  const env = await atBuild({}, runner);
  env.git.edit(env.api, OUTSIDE);
  const snapshot = env.git.snapshot;
  env.git.snapshot = () => new Promise(() => {}); // the daemon dies while it reads the diff
  await env.engine.agentDone({ runId: env.run.id }, pass);
  for (let i = 0; i < 50 && liveRun(env.repo).proof === null; i++) await Bun.sleep(1);
  const ran = runner.calls.length;
  env.git.snapshot = snapshot;
  await restarted(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'diff', runId: env.run.id });
  expect(runner.calls.length).toBe(ran);
});

test.each(['approve', 'reject', 'cancel'])('restart with %s stored and not carried out: it is carried out once', async word => {
  const env = await atBuild();
  env.git.edit(env.api, word === 'cancel' ? [{ path: 'src/l', status: 'A', link: '/etc/passwd' }] : OUTSIDE);
  await done(env);
  const ask = openAsk(env.repo, 'S-1');
  env.repo.answerAsk(ask.id, word, null); // the answer reached the store, and the daemon died
  const engine = await restarted(env);
  expect(env.repo.getAsk(ask.id)).toMatchObject({ state: 'answered', appliedAt: expect.any(Number) });
  expect(env.repo.logFor('S-1').filter(e => e.action === 'ask.apply' && e.reason === String(ask.id))).toHaveLength(1);
  if (word === 'approve') {
    expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'review' });
    expect(readApproved('S-1')!.fence.api).toContain('lib/x.ts');
    expect(env.repo.grantsForTicket('S-1')).toHaveLength(1);
  } else if (word === 'reject') {
    expect(liveRun(env.repo)).toMatchObject({ id: env.run.id, state: 'working', round: 2 });
    expect(env.herdr.prompts(env.run.paneId!).some(p => p.startsWith('These changes were not approved.'))).toBe(true);
    expect(readdirSync(join(ticketDir('S-1'), 'notes')).filter(f => f.endsWith('-revert.txt'))).toHaveLength(1);
  } else {
    expect(env.repo.getTicket('S-1')!.state).toBe('cancelled');
  }
  // A second restart carries nothing out again.
  const grants = env.repo.grantsForTicket('S-1').length;
  await restarted({ ...env, engine });
  expect(env.repo.logFor('S-1').filter(e => e.action === 'ask.apply' && e.reason === String(ask.id))).toHaveLength(1);
  expect(env.repo.grantsForTicket('S-1')).toHaveLength(grants);
});

test('restart after approve was carried out and before the diff was judged again', async () => {
  const env = await atBuild();
  env.git.edit(env.api, OUTSIDE);
  await done(env);
  const snapshot = env.git.snapshot;
  env.git.snapshot = () => new Promise(() => {});
  await env.engine.answerAsk(openAsk(env.repo, 'S-1').id, { answer: 'approve', why: 'test' });
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'build' });
  expect(liveRun(env.repo).state).toBe('checking');
  env.git.snapshot = snapshot;
  await restarted(env);
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'review' });
  expect(env.repo.grantsForTicket('S-1')).toHaveLength(1);
});

test('an approval is for the findings the ask listed, and nothing an agent wrote names more', async () => {
  const env = await atBuild();
  env.git.edit(env.api, OUTSIDE);
  await done(env);
  const ask = openAsk(env.repo, 'S-1');
  // More changes after the ask was raised: approved are the listed ones; the rest is asked about.
  env.git.edit(env.api, [{ path: 'lib/y.ts', status: 'A' }]);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.grantsForTicket('S-1').map(g => g.key)).toEqual(['diff:api:lib/x.ts:fence']);
  const next = openAsk(env.repo, 'S-1');
  expect(next.id).not.toBe(ask.id);
  expect(next.body).toBe('fence: api:lib/y.ts: edit outside the fence: api:lib/y.ts');
  // The record of what was asked is the daemon's, outside every run directory.
  expect(existsSync(join(ticketDir('S-1'), 'diffs', '03-build.json'))).toBe(true);
  expect(readdirSync(runDirOf(env.run)).filter(f => f !== '.rpc')).toEqual([]);
});

// ---- fix round 2 ----

test('look again reads the diff again without a round and without a word to the agent', async () => {
  const env = await atBuild();
  const facts = env.git.facts;
  env.git.facts = async co => ({ ...(await facts(co))!, ...(co.path === env.api ? { branch: 'main' } : {}) });
  await done(env);
  const ask = openAsk(env.repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'diff', type: 'choice', options: ['look again', 'reject', 'cancel'] });
  const prompts = env.herdr.prompts(env.run.paneId!).length;
  // Not fixed yet: asked again, nothing else changes.
  await answer(env.engine, env.repo, 'S-1', 'look again');
  expect(openAsk(env.repo, 'S-1').id).not.toBe(ask.id);
  expect(liveRun(env.repo)).toMatchObject({ state: 'checking', round: 1 });
  // The human switched the branch back.
  env.git.facts = facts;
  await answer(env.engine, env.repo, 'S-1', 'look again');
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'passed', round: 1 });
  expect(env.herdr.prompts(env.run.paneId!).length).toBe(prompts);
  expect(env.repo.grantsForTicket('S-1')).toEqual([]);
  expect(env.repo.getAsk(ask.id)).toMatchObject({ answer: 'look again', appliedAt: expect.any(Number), deliveredAt: null });
  // An ask every finding of which can be approved has no such answer.
  env.git.edit(env.api, OUTSIDE);
  await done(env); // review
  await expect(env.engine.answerAsk(openAsk(env.repo, 'S-1').id, { answer: 'look again' })).rejects.toMatchObject({ code: 'bad_answer' });
});

test('restart with look again stored and not carried out: it is carried out once', async () => {
  const env = await atBuild();
  const facts = env.git.facts;
  env.git.facts = async co => ({ ...(await facts(co))!, ...(co.path === env.api ? { branch: 'main' } : {}) });
  await done(env);
  const ask = openAsk(env.repo, 'S-1');
  env.git.facts = facts;
  env.repo.answerAsk(ask.id, 'look again', null);
  const engine = await restarted(env);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'ask.apply' && e.reason === String(ask.id))).toHaveLength(1);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  await restarted({ ...env, engine });
  expect(env.repo.logFor('S-1').filter(e => e.action === 'ask.apply' && e.reason === String(ask.id))).toHaveLength(1);
});

test.each([5000, 20_000])('a worktree of %d ordinary files passes a stage, and the daemon\'s tick is not held up', async n => {
  const env = await atBuild();
  for (let i = 0; i < n; i++) {
    if (i % 100 === 0) mkdirSync(join(env.api, 'src', `pkg${i / 100}`), { recursive: true });
    writeFileSync(join(env.api, 'src', `pkg${Math.floor(i / 100)}`, `f${i}.ts`), '');
  }
  let last = performance.now();
  let longest = 0;
  const beat = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 1);
  await done(env);
  clearInterval(beat);
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  expect(longest).toBeLessThan(500); // no long stall of the loop (a wide margin: a loaded machine pauses it too)
}, 60_000);

test('a base without its list of watched files is not carried on: the files are listed at the next look', async () => {
  const env = await atBuild();
  // As a base recorded while the files could not be listed.
  const file = join(ticketDir('S-1'), 'diffs', '03-build.json');
  const rec = JSON.parse(readFileSync(file, 'utf8'));
  for (const name of ['api', 'web']) Object.assign(rec.base[name], { watched: null, unwatched: 'the look did not finish in its time' });
  writeFileSync(file, JSON.stringify(rec));
  await done(env);
  const ask = openAsk(env.repo, 'S-1');
  expect(ask.options).toEqual(['look again', 'reject', 'cancel']);
  expect(ask.body.split('\n')[1]).toBe('fence: api:.: the worktree could not be looked through for the secret, agent and hook files that git ignores: they were not listed when the stage started (the look did not finish in its time); they are listed now, and compared from here on: look again (cannot be approved)');
  expect(JSON.parse(readFileSync(file, 'utf8')).base.api.watched).not.toBeNull();
  await answer(env.engine, env.repo, 'S-1', 'look again');
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
  // And the next run does not start from a list that is missing.
  const next = JSON.parse(readFileSync(join(ticketDir('S-1'), 'diffs', '04-review.json'), 'utf8'));
  expect(next.base.api.watched).not.toBeNull();
});

// A worktree that is no longer a real folder at its recorded path: nothing is run there.
const GONE = /^the worktree for api at .* is no longer a folder of its own \(it is a link, a file, or gone\): nothing was run there$/;
function expectGone(env: Env & { run: { id: number } }, runner: { calls: unknown[] }, ran: number): void {
  expect(env.repo.getRun(env.run.id)!.state).toBe('interrupted');
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'failed', body: expect.stringMatching(GONE) });
  expect(runner.calls.length).toBe(ran);
  expect(env.git.calls.filter(c => c.startsWith('commit'))).toEqual([]);
}

test.each(['linked', 'moved away', 'a file'])('a worktree root that is %s: no check, no git, no commit; the run ends and the human is told', async how => {
  const runner = checks();
  const env = await atBuild({}, runner);
  const ran = runner.calls.length;
  const kept = `${env.api}.kept`;
  renameSync(env.api, kept);
  if (how === 'linked') symlinkSync(kept, env.api);
  if (how === 'a file') writeFileSync(env.api, '');
  const calls = env.git.calls.length;
  await done(env);
  expectGone(env, runner, ran);
  expect(env.git.calls.length).toBe(calls);
  rmSync(env.api, { force: true });
  renameSync(kept, env.api); // for the teardown
});

test('a worktree root swapped while its diff is read ends the run the same way', async () => {
  const runner = checks();
  const env = await atBuild({}, runner);
  const kept = `${env.api}.kept`;
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  const changes = env.git.changes;
  env.git.changes = async (co, from, to) => {
    if (co.path === env.api && !existsSync(kept)) {
      renameSync(env.api, kept);
      symlinkSync(kept, env.api);
    }
    return changes(co, from, to);
  };
  await done(env);
  expectGone(env, runner, runner.calls.length);
  rmSync(env.api, { force: true });
  renameSync(kept, env.api);
});

test('a worktree root swapped while another worktree is committed: nothing is committed there, and the run ends', async () => {
  const env = await atBuild();
  const kept = `${env.web}.kept`;
  env.git.edit(env.api, [{ path: 'src/a.ts', status: 'M' }]);
  env.git.edit(env.web, [{ path: 'src/w.ts', status: 'M' }]);
  const commit = env.git.commit;
  env.git.commit = async (co, ...rest) => {
    if (co.path === env.api) {
      renameSync(env.web, kept);
      symlinkSync(kept, env.web);
    }
    return commit(co, ...rest);
  };
  await done(env);
  expect(env.git.calls.filter(c => c.startsWith('commit')).map(c => c.split(' ')[1])).toEqual([env.api]);
  expect(env.repo.getRun(env.run.id)!.state).toBe('interrupted');
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'failed', body: expect.stringMatching(/^the worktree for web at .* is no longer a folder of its own/) });
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit').map(e => e.reason!.split(' ')[0])).toEqual(['api']); // the commit made before is recorded
  rmSync(env.web, { force: true });
  renameSync(kept, env.web);
});

test('no agent is started in a worktree that is not a folder of its own', async () => {
  const env = await atBuild();
  const kept = `${env.web}.kept`;
  renameSync(env.web, kept);
  symlinkSync(kept, env.web);
  const starts = env.herdr.calls.filter(c => c.method === 'runInPane').length;
  await env.engine.moveTicket('S-1', 'review');
  await env.engine.idle();
  // herdr no longer shows the worktree at its path, so the launch asks about it before anything else; the base of a launch refuses it too.
  expect(openAsk(env.repo, 'S-1').kind).toBe('missing_worktree');
  const core = (env.engine as unknown as { core: Parameters<typeof recordBase>[0] }).core;
  await expect(recordBase(core, env.repo.getTicket('S-1')!, env.run)).rejects.toThrow(/the worktree for web at .* is not a folder of its own \(it is a link, a file, or gone\)/);
  expect(env.herdr.calls.filter(c => c.method === 'runInPane').length).toBe(starts);
  rmSync(env.web);
  renameSync(kept, env.web);
});

// ---- fix round 4 ----

test('a folder that could not be read when the stage started and holds nothing tracked is no finding; a tracked one is, and so is one that became unreadable', async () => {
  const env = await atStage('S-1', 'spec', checks()) as Env;
  const api = path(env.repo, 'api');
  const shut = (body: string): string[] => body.split('\n').filter(l => l.includes('cannot be read'));
  mkdirSync(join(api, 'src/pgdata'), { recursive: true });
  mkdirSync(join(api, 'src/later'), { recursive: true });
  try {
    chmodSync(join(api, 'src/pgdata'), 0o000);
    // During spec git ignores it (the main repository's rules say so): no finding, and the stage's accepted end knows it as unreadable.
    env.git.ignored = async (_path, files) => files.filter(f => f === 'src/pgdata/');
    writeFileSync(join(runDirOf(liveRun(env.repo)), 'scope.json'), JSON.stringify({ fence: { api: ['src'], web: ['.'] }, important: [] }));
    await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass);
    expect(openAsk(env.repo, 'S-1').kind).toBe('gate');
    await answer(env.engine, env.repo, 'S-1', 'approve');
    // At build's base it could not be read. Git ignores it no longer, and the base tree holds nothing of it: still nobody's doing.
    const asked: string[][] = [];
    env.git.ignored = async () => [];
    env.git.holds = async (_co, _tree, paths) => (asked.push(paths), []);
    await done(env);
    expect(env.repo.openAsks()).toEqual([]);
    expect(liveRun(env.repo).stageId).toBe('review');
    expect(asked.filter(paths => !paths.includes('.importlinter'))).toEqual([['src/pgdata']]); // the other question is rules.ts's: whether the judged tree holds a rule file
    // One that becomes unreadable during the stage is a finding, and so is the first once the base tree holds something of it.
    chmodSync(join(api, 'src/later'), 0o000);
    await done(env);
    expect(shut(openAsk(env.repo, 'S-1').body)).toEqual(['fence: api:.: a folder in the worktree cannot be read; restore its permissions or remove it: src/later (cannot be approved)']);
    env.git.holds = async (_co, _tree, paths) => paths;
    await answer(env.engine, env.repo, 'S-1', 'look again');
    expect(shut(openAsk(env.repo, 'S-1').body)).toEqual([expect.stringMatching(/remove it: (src\/later, src\/pgdata|src\/pgdata, src\/later) \(cannot be approved\)$/)]);
    // Whether a tree holds it could not be asked: it stays a finding.
    env.git.holds = async () => null;
    await answer(env.engine, env.repo, 'S-1', 'look again');
    expect(shut(openAsk(env.repo, 'S-1').body)).toHaveLength(1);
    expect(openAsk(env.repo, 'S-1').body).toContain('src/pgdata');
  } finally {
    for (const dir of ['src/pgdata', 'src/later']) chmodSync(join(api, dir), 0o755);
  }
});
