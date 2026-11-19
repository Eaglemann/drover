import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type FakeContext, peekStep, runFake, type Step, takeStep } from '../../src/agents/fake';
import { call } from '../../src/daemon/client';
import { fakeAgentCommand } from '../../src/daemon/main';
import { RpcError } from '../../src/daemon/protocol';
import { loadProject } from '../../src/config/project';
import { Engine } from '../../src/engine/engine';
import { runDir } from '../../src/engine/folder';
import { ticketDir } from '../../src/paths';
import { answer, checks, clockAt, fakeGit, liveRun, setup, teardown } from './helpers';
import { serve, stopServers } from './helpers-server';

const FAKE = resolve(import.meta.dir, '../../src/agents/fake.ts');
const noAuto = { autoStart: false };
const temps: string[] = [];

afterEach(async () => {
  await stopServers();
  teardown();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Takes the stage's next step, as performing it would. */
function nextStep(ticketDir: string, stageId: string): Step {
  const step = peekStep(ticketDir, stageId);
  takeStep(ticketDir, stageId);
  return step;
}

function temp(prefix = 'drover-fake-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

/** A context with a ticket folder, a run directory and two worktrees, all under one temp dir. */
function context(script?: unknown): FakeContext {
  const root = temp();
  const ctx: FakeContext = {
    ticket: 'SHOP-1', stageId: 'build', ticketDir: join(root, 'ticket'), runDir: join(root, 'ticket', '03-build'),
    worktrees: [{ repo: 'api', path: join(root, 'wt-api') }, { repo: 'web', path: join(root, 'wt-web') }],
  };
  for (const d of [ctx.runDir, ...ctx.worktrees.map(w => w.path)]) mkdirSync(d, { recursive: true });
  if (script !== undefined) writeFileSync(join(ctx.ticketDir, 'fake.json'), JSON.stringify(script));
  return ctx;
}

/** Runs the fake agent against a scripted daemon: `agent.context` answers `ctx`, `fail` names calls that reject once. */
async function drive(ctx: FakeContext, lines: string[], fail: string[] = []) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const printed: string[] = [];
  await runFake({
    runId: 7,
    lines,
    print: s => printed.push(s),
    call: async (method, params) => {
      calls.push({ method, params: params as Record<string, unknown> });
      const i = fail.indexOf(method);
      if (i >= 0) {
        fail.splice(i, 1);
        throw new RpcError('no_active_run', `${method} refused`);
      }
      return method === 'agent.context' ? ctx : { ok: true };
    },
  });
  return { calls: calls.filter(c => c.method !== 'agent.context'), printed };
}

test('steps come in order, then pass; a missing file or stage means pass; peeking takes nothing', () => {
  const ctx = context({ build: ['reject', { ask: { type: 'question', title: 'Which queue?' } }, 'pass'], review: ['reject'] });
  expect(peekStep(ctx.ticketDir, 'build')).toBe('reject');
  expect(nextStep(ctx.ticketDir, 'build')).toBe('reject');
  expect(nextStep(ctx.ticketDir, 'build')).toEqual({ ask: { type: 'question', title: 'Which queue?' } });
  expect(nextStep(ctx.ticketDir, 'review')).toBe('reject');
  expect(nextStep(ctx.ticketDir, 'build')).toBe('pass');
  expect(nextStep(ctx.ticketDir, 'build')).toBe('pass');
  expect(nextStep(ctx.ticketDir, 'review')).toBe('pass');
  expect(nextStep(ctx.ticketDir, 'spec')).toBe('pass');
  expect(nextStep(context().ticketDir, 'build')).toBe('pass');
});

test('consumption is recorded beside the script and survives a new process', () => {
  const ctx = context({ build: ['reject', 'reject', 'pass'] });
  expect(nextStep(ctx.ticketDir, 'build')).toBe('reject');
  const dir = JSON.stringify(ctx.ticketDir);
  const script = `import { peekStep, takeStep } from ${JSON.stringify(FAKE)}; console.log(JSON.stringify(peekStep(${dir}, 'build'))); takeStep(${dir}, 'build');`;
  const other = Bun.spawnSync([process.execPath, '-e', script]);
  expect(other.stdout.toString().trim()).toBe('"reject"');
  expect(nextStep(ctx.ticketDir, 'build')).toBe('pass');
  expect(JSON.parse(readFileSync(join(ctx.ticketDir, 'fake.state.json'), 'utf8'))).toEqual({ build: 3 });
});

test('a write step writes the file and the next step follows in the same turn', async () => {
  const ctx = context({ build: [{ write: { file: 'WORKTREE:api/src/fixed.txt', text: 'x' } }, { write: { file: 'notes/n.md', text: 'n' } }, 'pass'] });
  const { calls } = await drive(ctx, []);
  expect(readFileSync(join(ctx.worktrees[0]!.path, 'src/fixed.txt'), 'utf8')).toBe('x');
  expect(readFileSync(join(ctx.runDir, 'notes/n.md'), 'utf8')).toBe('n');
  expect(calls).toEqual([{ method: 'agent.done', params: { runId: 7, status: 'pass', summary: 'fake pass' } }]);
});

test('each line on stdin takes the next step; an ask goes to agent.ask', async () => {
  const ctx = context({ build: [{ ask: { type: 'choice', title: 'Which?', options: ['a', 'b'] } }, 'reject'] });
  const { calls } = await drive(ctx, ['drover-continue', 'anything']);
  expect(calls).toEqual([
    { method: 'agent.ask', params: { runId: 7, type: 'choice', title: 'Which?', options: ['a', 'b'] } },
    { method: 'agent.done', params: { runId: 7, status: 'reject', summary: 'fake reject' } },
    { method: 'agent.done', params: { runId: 7, status: 'pass', summary: 'fake pass' } },
  ]);
});

test('a write outside the worktree or the run directory is refused and reported as a reject', async () => {
  const away = temp();
  for (const file of ['WORKTREE:api/../escape.txt', '../escape.txt', '/tmp/escape.txt', 'WORKTREE:nope/x.txt', 'WORKTREE:api',
    'WORKTREE:api/link/escape.txt', 'WORKTREE:api/link', 'dangling/escape.txt']) {
    const ctx = context({ build: [{ write: { file, text: 'x' } }, 'pass'] });
    symlinkSync(away, join(ctx.worktrees[0]!.path, 'link')); // a symlink inside the worktree to a directory outside it
    symlinkSync(join(away, 'gone'), join(ctx.runDir, 'dangling'));
    const { calls, printed } = await drive(ctx, []);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'agent.done', params: { runId: 7, status: 'reject' } });
    expect(calls[0]!.params.summary).toContain(file);
    expect(printed.some(l => l.startsWith('error:'))).toBe(true);
    expect(existsSync(join(ctx.worktrees[0]!.path, '..', 'escape.txt'))).toBe(false);
    expect(existsSync(join(ctx.ticketDir, 'escape.txt'))).toBe(false);
    expect(existsSync(join(away, 'escape.txt'))).toBe(false);
    expect(existsSync(join(away, 'gone'))).toBe(false);
    expect(nextStep(ctx.ticketDir, 'build')).toBe('pass'); // the refused write was taken
  }
});

test('a write that fails is reported as a reject with the error', async () => {
  const ctx = context({ build: [{ write: { file: 'notes', text: 'x' } }, 'pass'] });
  mkdirSync(join(ctx.runDir, 'notes'));
  const { calls, printed } = await drive(ctx, []);
  expect(calls).toEqual([{ method: 'agent.done', params: { runId: 7, status: 'reject', summary: expect.stringContaining('EISDIR') } }]);
  expect(printed.some(l => l.startsWith('error:') && l.includes('EISDIR'))).toBe(true);
});

test('an RPC error is printed, the step stays, and the next line performs it again', async () => {
  const ctx = context({ build: ['pass', 'reject'] });
  const { calls, printed } = await drive(ctx, ['drover-continue', 'drover-continue'], ['agent.done']);
  expect(calls.map(c => c.params.status)).toEqual(['pass', 'pass', 'reject']);
  expect(printed).toContain('error: agent.done refused');
});

test('a failed ask is asked again on the next line', async () => {
  const ctx = context({ build: [{ ask: { type: 'question', title: 'Q?' } }, 'reject'] });
  const { calls } = await drive(ctx, ['drover-continue'], ['agent.ask']);
  expect(calls.map(c => c.method)).toEqual(['agent.ask', 'agent.ask']);
  expect(peekStep(ctx.ticketDir, 'build')).toBe('reject');
});

test('without its context the agent prints the error and asks again on the next line', async () => {
  const ctx = context({ build: ['reject'] });
  const { calls, printed } = await drive(ctx, ['drover-continue'], ['agent.context']);
  expect(printed).toContain('error: agent.context refused');
  expect(calls).toEqual([{ method: 'agent.done', params: { runId: 7, status: 'reject', summary: 'fake reject' } }]);
});

test('the fake agent command holds only the run id and quoted absolute paths', () => {
  const saved = process.env.DROVER_STATE_DIR;
  process.env.DROVER_STATE_DIR = '/state dir/it\'s';
  try {
    expect(fakeAgentCommand(12)).toBe(`DROVER_STATE_DIR='/state dir/it'\\''s' '${process.execPath}' '${FAKE}' --run 12`);
  } finally {
    if (saved === undefined) delete process.env.DROVER_STATE_DIR;
    else process.env.DROVER_STATE_DIR = saved;
  }
  // A shell given the line passes each path through as one argument, spaces and quotes intact.
  const dir = join(temp(), "b in 'x'");
  mkdirSync(dir);
  const bun = join(dir, "bun 'q'");
  writeFileSync(bun, '#!/bin/sh\nprintf "%s|" "$DROVER_STATE_DIR" "$@"\n');
  chmodSync(bun, 0o755);
  const line = fakeAgentCommand(5, { bun, script: "/s p/it's/fake.ts", stateDir: "/st ate/'d'" });
  expect(Bun.spawnSync(['/bin/sh', '-c', line]).stdout.toString()).toBe(`/st ate/'d'|/s p/it's/fake.ts|--run|5|`);
});

test('agent.context returns the live run\'s ticket, stage, folders and worktrees; other runs are refused', async () => {
  const { repo } = await serve();
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' }, noAuto);
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  const run = liveRun(repo);
  const wts = repo.worktreesFor('SHOP-1');
  expect(await call('agent.context', { runId: run.id }, noAuto)).toEqual({
    ticket: 'SHOP-1', stageId: 'intake', runDir: runDir('SHOP-1', 1, 'intake'), ticketDir: ticketDir('SHOP-1'),
    worktrees: ['api', 'web'].map(name => ({ repo: name, path: wts.find(w => w.repo === name)!.path })),
  });
  await call('agent.done', { runId: run.id, status: 'pass', summary: 'ok' }, noAuto);
  await expect(call('agent.context', { runId: run.id }, noAuto)).rejects.toMatchObject({ code: 'no_active_run' });
  await expect(call('agent.context', { runId: 999 }, noAuto)).rejects.toMatchObject({ code: 'no_active_run' });
  await expect(call('agent.context', {}, noAuto)).rejects.toMatchObject({ code: 'bad_params' });
});

test('the daemon refuses a non-dry start of a flow with a real agent, and accepts it dry', async () => {
  const { repo, projectRoot } = await serve();
  writeFileSync(`${projectRoot}/personas/skeptic.md`, '---\nagent: claude\ncan: [read_code]\n---\nYou review.\n');
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' }, noAuto);
  await expect(call('ticket.start', { key: 'SHOP-1' }, noAuto)).rejects.toMatchObject({
    code: 'unsupported_flow',
    message: 'real agents need the policy layer, which is not built yet; start this ticket with --dry',
  });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'new', dry: false, config: null });
  await call('ticket.start', { key: 'SHOP-1', dry: true }, noAuto);
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', dry: true });
});

test('a dry ticket runs a claude persona as the fake agent and prompts it with fake: true', async () => {
  const { engine, herdr, repo, projectRoot } = await setup();
  writeFileSync(`${projectRoot}/personas/planner.md`, '---\nagent: claude\ncan: [read_code]\n---\nYou plan.\n');
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  await engine.startTicket('SHOP-1', { dry: true });
  const run = liveRun(repo);
  expect(run.persona).toBe('planner');
  expect(herdr.commands(run.paneId!)).toEqual([`fake --run ${run.id}`]);
  await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  await answer(engine, repo, 'SHOP-1', 'jobs');
  expect(herdr.calls.filter(c => c.method === 'prompt')).toEqual([
    { method: 'prompt', args: [run.paneId, 'Answer to "Which queue?": jobs', { fake: true }] },
  ]);
  expect(herdr.calls.some(c => c.method === 'startAgent')).toBe(false);
});

test('with refuseRealAgents, a stored non-dry ticket with a claude persona fails instead of starting an agent', async () => {
  const { engine, herdr, repo, projectRoot } = await setup();
  writeFileSync(`${projectRoot}/personas/planner.md`, '---\nagent: claude\ncan: [read_code]\n---\nYou plan.\n');
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  // As an older state directory might hold it: started without --dry, before the daemon checked.
  repo.setTicketState('SHOP-1', 'queued', { config: loadProject(projectRoot), dry: false });
  const guarded = new Engine({ repo, herdr, clock: clockAt(), runCheck: checks(), fakeAgentCommand: id => `fake --run ${id}`, git: fakeGit(repo), refuseRealAgents: true });
  await guarded.tick();
  expect(repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(repo.runsFor('SHOP-1')).toEqual([expect.objectContaining({ stageId: 'intake', state: 'failed' })]);
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'stage.fail', reason: 'real agents need the policy layer, which is not built yet' });
  expect(herdr.calls.some(c => c.method === 'startAgent' || c.method === 'splitPane')).toBe(false);
});
