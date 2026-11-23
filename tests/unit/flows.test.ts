import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { decide } from '../../src/daemon/agents';
import { call } from '../../src/daemon/client';
import { type Judge, startJudge } from '../../src/daemon/judge';
import { ticketDir } from '../../src/paths';
import { readApproved } from '../../src/policy/scope';
import type { ProjectConfig } from '../../src/types';
import { BUG_FLOW, liveRun, runDirOf, setup, teardown, toWatch, withFlows } from './helpers';
import { serve, stopServers } from './helpers-server';

const judges: Judge[] = [];

afterEach(async () => {
  for (const j of judges.splice(0)) j.stop();
  await stopServers();
  teardown();
});

const FEATURE = ['intake', 'spec', 'build', 'review', 'test', 'pr'];

/** Project shop with the flows `feature` (the default) and `bug`, and B-1 added for flow `bug`. */
async function withBug(bug = BUG_FLOW) {
  const env = await setup(withFlows(bug));
  await env.engine.addTicket({ project: 'shop', key: 'B-1', title: 'fix', body: '', flow: 'bug' });
  return env;
}

test('a ticket runs the flow chosen at add, and its snapshot holds only that flow', async () => {
  const env = await withBug();
  expect(env.repo.getTicket('B-1')!.flow).toBe('bug');
  await env.engine.startTicket('B-1', { dry: true });
  const c = env.repo.getTicket('B-1')!.config!;
  expect(c.stages.map(s => s.id)).toEqual(['build', 'review', 'pr']);
  expect(Object.keys(c.flows)).toEqual(['bug']);
  expect(c.defaultFlow).toBe('bug');
  expect(env.repo.getTicket('B-1')!.flow).toBe('bug');
  await toWatch(env, 'B-1');
  expect(env.repo.getTicket('B-1')!.state).toBe('done');
  expect(env.repo.runsFor('B-1').map(r => r.stageId)).toEqual(['build', 'review', 'pr']);
});

test('without --flow the default flow is taken at start', async () => {
  const { engine, repo } = await setup(withFlows());
  await engine.addTicket({ project: 'shop', key: 'F-1', title: 'x', body: '' });
  expect(repo.getTicket('F-1')!.flow).toBeNull();
  await engine.startTicket('F-1', { dry: true });
  expect(repo.getTicket('F-1')).toMatchObject({ flow: 'feature' });
  expect(repo.getTicket('F-1')!.config!.stages.map(s => s.id)).toEqual(FEATURE);
  expect(Object.keys(repo.getTicket('F-1')!.config!.flows)).toEqual(['feature']);
});

test('a project with top-level stages starts its tickets in the flow default', async () => {
  const { engine, repo } = await setup();
  await engine.addTicket({ project: 'shop', key: 'S-1', title: 'x', body: '', flow: 'default' });
  await engine.addTicket({ project: 'shop', key: 'S-2', title: 'x', body: '' });
  await engine.startTicket('S-1', { dry: true });
  await engine.startTicket('S-2', { dry: true });
  expect(['S-1', 'S-2'].map(k => repo.getTicket(k)!.flow)).toEqual(['default', 'default']);
  expect(repo.getTicket('S-2')!.config!.stages.map(s => s.id)).toEqual(FEATURE);
  await expect(engine.addTicket({ project: 'shop', key: 'S-3', title: 'x', body: '', flow: 'bug' })).rejects.toMatchObject({ code: 'unknown_flow', message: 'unknown flow bug; flows: default' });
});

test('start may change the flow of a new ticket, and not of a started one', async () => {
  const { engine, repo } = await withBug();
  await engine.startTicket('B-1', { dry: true, flow: 'feature' });
  expect(repo.getTicket('B-1')!.flow).toBe('feature');
  await expect(engine.startTicket('B-1', { flow: 'bug' })).rejects.toMatchObject({ code: 'bad_state', message: 'ticket B-1 is active, not new' });
  expect(repo.getTicket('B-1')!.flow).toBe('feature');
  expect(repo.getTicket('B-1')!.config!.stages[0]!.id).toBe('intake');
});

// Review Focus 7
test('an unknown flow is refused with the names that exist, and nothing is created', async () => {
  const { engine, repo } = await withBug();
  await expect(engine.addTicket({ project: 'shop', key: 'X-1', title: 'x', body: '', flow: 'nope' }))
    .rejects.toMatchObject({ code: 'unknown_flow', message: 'unknown flow nope; flows: feature, bug' });
  expect(repo.getTicket('X-1')).toBeNull();
  expect(existsSync(ticketDir('X-1'))).toBe(false);
  // At start too, and an inherited name is no flow: the ticket stays new, with the flow it had.
  for (const flow of ['nope', 'constructor', '']) {
    await expect(engine.startTicket('B-1', { dry: true, flow })).rejects.toMatchObject({ code: 'unknown_flow', message: `unknown flow ${flow}; flows: feature, bug` });
  }
  expect(repo.getTicket('B-1')).toMatchObject({ state: 'new', config: null, flow: 'bug' });
  expect(repo.runsFor('B-1')).toEqual([]);
});

test('a flow removed after ticket add refuses the start and the ticket stays new', async () => {
  const { engine, repo, projectRoot } = await withBug();
  const file = join(projectRoot, 'drover.yaml');
  const cfg = parse(readFileSync(file, 'utf8'));
  writeFileSync(file, stringify({ ...cfg, flows: { feature: cfg.flows.feature } }));
  await expect(engine.startTicket('B-1')).rejects.toMatchObject({ code: 'unknown_flow', message: 'unknown flow bug; flows: feature' });
  expect(repo.getTicket('B-1')).toMatchObject({ state: 'new', config: null, flow: 'bug' });
  expect(repo.runsFor('B-1')).toEqual([]);
});

test('what checks the project before a start is given the chosen flow, not the default one', async () => {
  const { engine, repo } = await withBug();
  let seen: ProjectConfig | undefined;
  await expect(engine.startTicket('B-1', { vet: c => { seen = c; throw new Error('refused'); } })).rejects.toThrow('refused');
  expect(seen!.stages.map(s => s.id)).toEqual(['build', 'review', 'pr']);
  expect(repo.getTicket('B-1')).toMatchObject({ state: 'new', config: null });
});

test('over the socket: the flow is taken at add and at start, and the preflight asks about the chosen flow alone', async () => {
  // Only the feature flow has a real agent (its planner), and it is not installed.
  const env = await serve(withFlows(BUG_FLOW.map(s => (s.id === 'pr' ? { ...s, owner: 'minimalist' } : s))));
  writeFileSync(`${env.projectRoot}/personas/planner.md`, '---\nagent: claude\ncan: [read_code]\n---\nPlans.\n');
  env.probe.which = () => null;
  expect(await call('ticket.add', { project: 'shop', key: 'B-1', title: 'x', flow: 'bug' }, { autoStart: false })).toMatchObject({ key: 'B-1', flow: 'bug' });
  await call('ticket.add', { project: 'shop', key: 'F-1', title: 'x' }, { autoStart: false });
  await expect(call('ticket.add', { project: 'shop', key: 'X-1', title: 'x', flow: 7 }, { autoStart: false })).rejects.toMatchObject({ code: 'bad_params' });
  await expect(call('ticket.start', { key: 'F-1' }, { autoStart: false })).rejects.toMatchObject({ code: 'preflight_failed' });
  await expect(call('ticket.start', { key: 'F-1', flow: 'nope' }, { autoStart: false })).rejects.toMatchObject({ code: 'unknown_flow', message: 'unknown flow nope; flows: feature, bug' });
  await call('ticket.start', { key: 'B-1' }, { autoStart: false });
  await call('ticket.start', { key: 'F-1', flow: 'bug' }, { autoStart: false });
  expect(['B-1', 'F-1'].map(k => env.repo.getTicket(k))).toMatchObject([{ flow: 'bug', stageId: 'build' }, { flow: 'bug', stageId: 'build' }]);
  expect(await call('ticket.show', { key: 'F-1' }, { autoStart: false })).toMatchObject({ ticket: { flow: 'bug' } });
  expect(await call('ticket.list', {}, { autoStart: false })).toMatchObject([{ key: 'B-1', flow: 'bug' }, { key: 'F-1', flow: 'bug' }]);
});

test('a flow without spec pre-approves nothing: an ask-first edit asks', async () => {
  const env = await setup(withFlows());
  writeFileSync(`${env.projectRoot}/personas/minimalist.md`, '---\nagent: claude\ncan: [read_code, edit_code, run_tests]\n---\nSmall.\n');
  await env.engine.addTicket({ project: 'shop', key: 'B-1', title: 'fix', body: '', flow: 'bug' });
  await env.engine.startTicket('B-1');
  const run = liveRun(env.repo);
  expect(run.stageId).toBe('build');
  expect(readApproved('B-1')).toBeNull();
  const api = realpathSync(env.repo.worktreesFor('B-1').find(w => w.repo === 'api')!.path);
  const judge = startJudge(env.git);
  judges.push(judge);
  const record = { transcript_path: join(process.env.DROVER_STATE_DIR!, 'claude-home/projects/none/none.jsonl'), session_id: 'none', permission_mode: 'dontAsk' };
  const decision = await decide({ repo: env.repo, engine: env.engine, judge }, run, {
    agent: 'claude', payload: { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(api, 'package.json'), content: 'x' }, cwd: api, ...record },
  });
  expect(decision).toMatchObject({ decision: 'deny', message: expect.stringContaining('api:package.json is an important change (dependencies) that the approved spec did not declare. Raise the ask yourself') });
});

test('a flow without pr never pushes', async () => {
  const env = await withBug(BUG_FLOW.slice(0, 2));
  await env.engine.startTicket('B-1');
  for (const [name, main] of Object.entries(env.repo.getTicket('B-1')!.config!.repos)) env.pr.remotes[main] = `https://github.com/acme/${name}.git`; // a pr stage would push
  await toWatch(env, 'B-1');
  expect(env.repo.getTicket('B-1')!.state).toBe('done');
  expect(env.repo.runsFor('B-1').map(r => r.stageId)).toEqual(['build', 'review']);
  expect(env.pr.calls.filter(c => c.method === 'push' || c.method === 'createDraft')).toEqual([]);
  expect(env.repo.prsFor('B-1')).toEqual([]);
});

test('an intake result cannot pick a flow', async () => {
  const { engine, repo } = await setup(withFlows());
  await engine.addTicket({ project: 'shop', key: 'F-1', title: 'flow: bug', body: 'flow: bug\n{"flow":"bug"}\n' });
  await engine.startTicket('F-1');
  const intake = liveRun(repo);
  expect(intake.stageId).toBe('intake');
  writeFileSync(join(runDirOf(intake), 'result.json'), '{"flow":"bug"}');
  writeFileSync(join(runDirOf(intake), 'flow'), 'bug');
  await engine.agentDone({ runId: intake.id }, { status: 'pass', summary: 'flow: bug\n{"flow":"bug"}' });
  await engine.idle();
  expect(repo.getTicket('F-1')).toMatchObject({ flow: 'feature', stageId: 'spec' });
  expect(repo.getTicket('F-1')!.config!.stages.map(s => s.id)).toEqual(FEATURE);
});

test('the project\'s default flow is stored at project add and again at each ticket start', async () => {
  const { engine, repo, projectRoot } = await withBug();
  expect(repo.getProject('shop')!.defaultFlow).toBe('feature');
  const file = join(projectRoot, 'drover.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace('default_flow: feature', 'default_flow: bug'));
  expect(repo.getProject('shop')!.defaultFlow).toBe('feature'); // not read from the file between the two
  await expect(engine.startTicket('B-1', { dry: true, flow: 'nope' })).rejects.toMatchObject({ code: 'unknown_flow' });
  expect(repo.getProject('shop')!.defaultFlow).toBe('feature'); // a refused start stores nothing
  await engine.startTicket('B-1', { dry: true, flow: 'feature' });
  expect(repo.getProject('shop')!.defaultFlow).toBe('bug'); // the project's default, not the flow this ticket took
  expect(repo.getTicket('B-1')!.flow).toBe('feature');
  const other = await setup();
  expect(other.repo.getProject('shop')!.defaultFlow).toBe('default'); // top-level stages
});

test('a move to a stage that only another flow has is refused, and nothing changes', async () => {
  const { engine, repo } = await withBug();
  await engine.startTicket('B-1', { dry: true });
  const before = { ticket: repo.getTicket('B-1'), runs: repo.runsFor('B-1') };
  for (const stage of ['spec', 'intake', 'test']) {
    await expect(engine.moveTicket('B-1', stage)).rejects.toMatchObject({ code: 'unknown_stage', message: `ticket B-1 has no stage ${stage}` });
  }
  expect({ ticket: repo.getTicket('B-1'), runs: repo.runsFor('B-1') }).toEqual(before);
  expect(before.ticket).toMatchObject({ flow: 'bug', stageId: 'build', state: 'active' });
});
