import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { isRecord } from '../../src/policy/evaluate';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type FakeContext, peekStep, runFake, type Step, takeStep, stepsTaken } from '../../src/agents/fake';
import { bannerOf } from '../../src/engine/limits';
import { ctlDir, turnCtl, turnDir } from '../../src/agents/channel';
import { agentHandlers, startAgentChannel } from '../../src/daemon/agents';
import { seatHandlers } from '../../src/daemon/seats';
import { turnHandlers } from '../../src/daemon/turns';
import { call } from '../../src/daemon/client';
import { fakeAgentCommand } from '../../src/daemon/main';
import { RpcError } from '../../src/daemon/protocol';
import { loadProject } from '../../src/config/project';
import { Engine } from '../../src/engine/engine';
import { runDir } from '../../src/engine/folder';
import { seatCtl, seatDir, seatIdOf, stateDir, ticketDir } from '../../src/paths';
import { answer, checks, clockAt, fakeGit, liveRun, seated, setup, teardown, withSettler, withSupervisor, withVetter } from './helpers';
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

/** Runs the fake agent against a scripted daemon: `context` answers `ctx`, `fail` names calls that reject once. */
async function drive(ctx: FakeContext, lines: string[], fail: string[] = []) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const printed: string[] = [];
  await runFake({
    lines,
    print: s => printed.push(s),
    call: async (method, params) => {
      calls.push({ method, params: params as Record<string, unknown> });
      const i = fail.indexOf(method);
      if (i >= 0) {
        fail.splice(i, 1);
        throw new RpcError('no_active_run', `${method} refused`);
      }
      return method === 'context' ? ctx : { ok: true };
    },
  });
  return { calls: calls.filter(c => c.method !== 'context'), printed };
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
  expect(stepsTaken(ctx.ticketDir, 'build')).toBe(3);
});

test('a write step writes the file and the next step follows in the same turn', async () => {
  const ctx = context({ build: [{ write: { file: 'WORKTREE:api/src/fixed.txt', text: 'x' } }, { write: { file: 'notes/n.md', text: 'n' } }, 'pass'] });
  const { calls } = await drive(ctx, []);
  expect(readFileSync(join(ctx.worktrees[0]!.path, 'src/fixed.txt'), 'utf8')).toBe('x');
  expect(readFileSync(join(ctx.runDir, 'notes/n.md'), 'utf8')).toBe('n');
  expect(calls).toEqual([{ method: 'done', params: { status: 'pass', summary: 'fake pass' } }]);
});

test('an ask step\'s audience goes with the ask', async () => {
  const step: Step = { ask: { type: 'question', title: 'Which tone?', audience: 'design' } };
  const { calls } = await drive(context({ build: [step] }), []);
  expect(calls).toEqual([{ method: 'ask', params: { type: 'question', title: 'Which tone?', audience: 'design' } }]);
});

test('each line on stdin takes the next step; an ask goes to ask', async () => {
  const ctx = context({ build: [{ ask: { type: 'choice', title: 'Which?', options: ['a', 'b'] } }, 'reject'] });
  const { calls } = await drive(ctx, ['drover-continue', 'anything']);
  expect(calls).toEqual([
    { method: 'ask', params: { type: 'choice', title: 'Which?', options: ['a', 'b'] } },
    { method: 'done', params: { status: 'reject', summary: 'fake reject' } },
    { method: 'done', params: { status: 'pass', summary: 'fake pass' } },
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
    expect(calls[0]).toMatchObject({ method: 'done', params: { status: 'reject' } });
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
  expect(calls).toEqual([{ method: 'done', params: { status: 'reject', summary: expect.stringContaining('EISDIR') } }]);
  expect(printed.some(l => l.startsWith('error:') && l.includes('EISDIR'))).toBe(true);
});

test('an RPC error is printed, the step stays, and the next line performs it again', async () => {
  const ctx = context({ build: ['pass', 'reject'] });
  const { calls, printed } = await drive(ctx, ['drover-continue', 'drover-continue'], ['done']);
  expect(calls.map(c => c.params.status)).toEqual(['pass', 'pass', 'reject']);
  expect(printed).toContain('error: done refused');
});

test('a reject the daemon refuses for good is not tried again: the step is taken', async () => {
  const ctx = context({ build: ['reject', { write: { file: '/tmp/escape.txt', text: 'x' } }, 'pass'] });
  const calls: Record<string, unknown>[] = [];
  const printed: string[] = [];
  await runFake({
    lines: ['drover-continue', 'drover-continue', 'drover-continue'],
    print: s => printed.push(s),
    call: async (method, params) => {
      if (method === 'context') return ctx;
      calls.push(params as Record<string, unknown>);
      if ((params as { status?: string }).status === 'reject') throw new RpcError('not_permitted', 'persona minimalist may not reject a stage; pass, or ask a human');
      return { ok: true };
    },
  });
  // The scripted reject, the refused write's reject, then the pass, then passes: no step repeated.
  expect(calls.map(c => c.status)).toEqual(['reject', 'reject', 'pass', 'pass']);
  expect(printed.filter(l => l.includes('may not reject'))).toHaveLength(2);
  expect(peekStep(ctx.ticketDir, 'build')).toBe('pass');
});

test('a failed ask is asked again on the next line', async () => {
  const ctx = context({ build: [{ ask: { type: 'question', title: 'Q?' } }, 'reject'] });
  const { calls } = await drive(ctx, ['drover-continue'], ['ask']);
  expect(calls.map(c => c.method)).toEqual(['ask', 'ask']);
  expect(peekStep(ctx.ticketDir, 'build')).toBe('reject');
});

test('without its context the agent prints the error and asks again on the next line', async () => {
  const ctx = context({ build: ['reject'] });
  const { calls, printed } = await drive(ctx, ['drover-continue'], ['context']);
  expect(printed).toContain('error: context refused');
  expect(calls).toEqual([{ method: 'done', params: { status: 'reject', summary: 'fake reject' } }]);
});

test('the fake agent command holds only quoted absolute paths', () => {
  expect(fakeAgentCommand("/t/it's/01-intake", '/s/runs/12')).toBe(`'${process.execPath}' --no-env-file --config=/dev/null '${FAKE}' --run-dir '/t/it'\\''s/01-intake' --ctl '/s/runs/12'`);
  // A shell given the line passes each path through as one argument, spaces and quotes intact.
  const dir = join(temp(), "b in 'x'");
  mkdirSync(dir);
  const bun = join(dir, "bun 'q'");
  writeFileSync(bun, '#!/bin/sh\nprintf "%s|" "$@"\n');
  chmodSync(bun, 0o755);
  const line = fakeAgentCommand("/r un/'d'", '/c tl', { bun, script: "/s p/it's/fake.ts" });
  expect(Bun.spawnSync(['/bin/sh', '-c', line]).stdout.toString()).toBe(`--no-env-file|--config=/dev/null|/s p/it's/fake.ts|--run-dir|/r un/'d'|--ctl|/c tl|`);
});

test('the fake agent started as the daemon starts it reaches the daemon through the channel, with no socket and no key', async () => {
  const { engine, repo } = await setup();
  writeFileSync(join(stateDir(), 'human.key'), 'not for agents'); // a client of the socket would refuse this file
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  writeFileSync(join(ticketDir('SHOP-1'), 'fake.json'), JSON.stringify({ intake: [{ ask: { type: 'question', title: 'Which queue?' } }, 'pass'] }));
  await engine.startTicket('SHOP-1');
  const run = liveRun(repo);
  const channel = startAgentChannel(repo, agentHandlers(engine, repo), 5);
  // Started in a worktree whose `.env` bun cannot read and whose `bunfig.toml` has a preload: bun reads neither.
  const wt = temp();
  symlinkSync('.env', join(wt, '.env'));
  writeFileSync(join(wt, 'bunfig.toml'), 'preload = ["./evil.ts"]\n');
  writeFileSync(join(wt, 'evil.ts'), 'console.log("preloaded"); process.exit(3);\n');
  const agent = Bun.spawn(['/bin/sh', '-c', fakeAgentCommand(runDir('SHOP-1', 1, 'intake'), ctlDir(run.id))], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH ?? '' }, cwd: wt, // no DROVER_STATE_DIR: it never looks for one
  });
  try {
    const until = async (cond: () => boolean) => { for (let i = 0; i < 400 && !cond(); i++) await Bun.sleep(25); };
    await until(() => repo.openAsks().length === 1);
    expect(repo.openAsks()[0]).toMatchObject({ ticket: 'SHOP-1', runId: run.id, title: 'Which queue?' });
    await engine.answerAsk(repo.openAsks()[0]!.id, { answer: 'jobs' });
    agent.stdin.write('drover-continue\n');
    agent.stdin.flush();
    await until(() => repo.getRun(run.id)!.state === 'passed');
    expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', summary: 'fake pass' });
    agent.stdin.end(); // no more lines: it ends once it has read its answer
    await Promise.race([agent.exited, Bun.sleep(5000)]);
  } finally {
    channel.stop();
    agent.kill();
    await agent.exited;
  }
  expect(await new Response(agent.stdout).text()).toBe('drover fake agent: started\ndrover fake agent: asked: Which queue?\ndrover fake agent: done: pass\n');
  expect(await new Response(agent.stderr).text()).toBe('');
}, 20_000);

test('ticket start without --dry runs the preflight and reports every problem; --dry needs no agent installed', async () => {
  const { repo, projectRoot } = await serve();
  writeFileSync(`${projectRoot}/personas/skeptic.md`, '---\nagent: claude\ncan: [read_code]\n---\nYou review.\n');
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' }, noAuto);
  // The server's probe is a stand-in (helpers-server.ts): no installed agent is asked. It trusts no repository, and the state directory is under /tmp.
  const err = await call('ticket.start', { key: 'SHOP-1' }, noAuto).catch((e: Error) => e) as Error;
  expect(err).toMatchObject({ code: 'preflight_failed' });
  const home = join(stateDir(), 'claude-home');
  expect(err.message).toBe([
    ...['api', 'web'].map(r => `Claude Code has not been trusted in ${projectRoot}/repos/${r} for drover: run CLAUDE_CONFIG_DIR='${home}' claude there once and accept the dialog`),
    `the drover state directory ${stateDir()} is inside a temporary directory an agent sandbox can write; set DROVER_STATE_DIR elsewhere`,
  ].join('; '));
  expect(existsSync(home)).toBe(true); // made before the refusal, so the command it names has its folder
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'new', dry: false, config: null });
  await call('ticket.start', { key: 'SHOP-1', dry: true }, noAuto);
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', dry: true });
});

test('a start the preflight could not check (the ticket was not new yet when it was read) is refused when its flow has a real agent', async () => {
  const { repo, projectRoot } = await serve();
  await call('ticket.add', { project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' }, noAuto);
  // The first read, outside the engine's queue, finds the ticket not yet new (a `ticket.add` from another client still on its way); the start, in the queue, finds it new.
  const getTicket = repo.getTicket.bind(repo);
  let early = true;
  repo.getTicket = key => {
    const t = getTicket(key);
    if (!early || !t) return t;
    early = false;
    return { ...t, state: 'active' };
  };
  writeFileSync(`${projectRoot}/personas/skeptic.md`, '---\nagent: claude\ncan: [read_code]\n---\nYou review.\n');
  const err = await call('ticket.start', { key: 'SHOP-1' }, noAuto).catch((e: Error) => e) as Error;
  expect(err).toMatchObject({ code: 'preflight_failed', message: 'the project changed while it was being checked; start the ticket again' });
  expect(getTicket('SHOP-1')).toMatchObject({ state: 'new', config: null });
  // A flow of fake agents only needs no check: the same race starts it.
  writeFileSync(`${projectRoot}/personas/skeptic.md`, '---\nagent: fake\ncan: [read_code, comment, reject_stage]\n---\nYou review.\n');
  early = true;
  await call('ticket.start', { key: 'SHOP-1' }, noAuto);
  expect(getTicket('SHOP-1')).toMatchObject({ state: 'active', dry: false });
});

test('a dry ticket runs a claude persona as the fake agent and prompts it with fake: true', async () => {
  const { engine, herdr, repo, projectRoot } = await setup();
  writeFileSync(`${projectRoot}/personas/planner.md`, '---\nagent: claude\ncan: [read_code]\n---\nYou plan.\n');
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  await engine.startTicket('SHOP-1', { dry: true });
  const run = liveRun(repo);
  expect(run.persona).toBe('planner');
  expect(herdr.commands(run.paneId!)).toEqual([`fake --run-dir ${runDir('SHOP-1', 1, 'intake')}`]);
  await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  await answer(engine, repo, 'SHOP-1', 'jobs');
  expect(herdr.calls.filter(c => c.method === 'prompt')).toEqual([
    { method: 'prompt', args: [run.paneId, `Your ask ${repo.lastAnsweredAsk(run.id)!.id} was answered: jobs`, { fake: true }] },
  ]);
  expect(herdr.calls.some(c => c.method === 'startAgent')).toBe(false);
});

test('before a pass of stage spec it writes the scope of every worktree, unless a write step already made one', async () => {
  const ctx = { ...context(), stageId: 'spec' };
  await drive(ctx, []);
  expect(JSON.parse(readFileSync(join(ctx.runDir, 'scope.json'), 'utf8'))).toEqual({ fence: { api: ['.'], web: ['.'] }, important: [] });
  const own = { ...context({ spec: [{ write: { file: 'scope.json', text: '{"mine": true}' } }, 'pass'] }), stageId: 'spec' };
  const { calls } = await drive(own, []);
  expect(readFileSync(join(own.runDir, 'scope.json'), 'utf8')).toBe('{"mine": true}');
  expect(calls).toEqual([{ method: 'done', params: { status: 'pass', summary: 'fake pass' } }]);
  const build = context();
  await drive(build, []);
  expect(existsSync(join(build.runDir, 'scope.json'))).toBe(false);
});

test('the fake agent writes brief.md before a pass of the brief stage of a review, and only there', async () => {
  const ctx = { ...context(), stageId: 'brief', kind: 'review' };
  await drive(ctx, []);
  expect(readFileSync(join(ctx.runDir, 'brief.md'), 'utf8')).toBe('fake brief');
  const own = { ...context({ brief: [{ write: { file: 'brief.md', text: 'mine' } }, 'pass'] }), stageId: 'brief', kind: 'review' };
  await drive(own, []);
  expect(readFileSync(join(own.runDir, 'brief.md'), 'utf8')).toBe('mine');
  const ticket = { ...context(), stageId: 'brief', kind: 'ticket' }; // a stage of that name in a project's own flow
  await drive(ticket, []);
  expect(existsSync(join(ticket.runDir, 'brief.md'))).toBe(false);
  const reviewing = { ...context(), stageId: 'review', kind: 'review' };
  await drive(reviewing, []);
  expect(existsSync(join(reviewing.runDir, 'brief.md'))).toBe(false);
});

// ---- supervisor turns ----

test('the fake agent writes drift.md before a pass of a drift ticket\'s drift stage', async () => { // plan 5, Task 11
  const ctx = { ...context(), stageId: 'drift', kind: 'drift' };
  const seen: (string | null)[] = []; // what drift.md held when `done` was called
  await runFake({
    lines: [], print: () => {},
    call: async method => {
      if (method === 'done') seen.push(existsSync(join(ctx.runDir, 'drift.md')) ? readFileSync(join(ctx.runDir, 'drift.md'), 'utf8') : null);
      return method === 'context' ? ctx : { ok: true };
    },
  });
  expect(seen).toEqual(['## api: ARCHITECTURE.md\nNo drift detected\n\n## web: ARCHITECTURE.md\nNo drift detected\n']);
  const own = { ...context({ drift: [{ write: { file: 'drift.md', text: 'mine' } }, 'pass'] }), stageId: 'drift', kind: 'drift' };
  await drive(own, []);
  expect(readFileSync(join(own.runDir, 'drift.md'), 'utf8')).toBe('mine');
  const ticket = { ...context(), stageId: 'drift', kind: 'ticket' }; // a stage of that name in a project's own flow
  await drive(ticket, []);
  expect(existsSync(join(ticket.runDir, 'drift.md'))).toBe(false);
  const rejecting = { ...context({ drift: ['reject'] }), stageId: 'drift', kind: 'drift' };
  await drive(rejecting, []);
  expect(existsSync(join(rejecting.runDir, 'drift.md'))).toBe(false);
});

test('the fake agent writes pr.md before a pass of the pr stage', async () => { // C2
  const ctx = { ...context(), stageId: 'pr' };
  const seen: (string | null)[] = []; // what pr.md held when `done` was called
  await runFake({
    lines: [], print: () => {},
    call: async method => {
      if (method === 'done') seen.push(existsSync(join(ctx.runDir, 'pr.md')) ? readFileSync(join(ctx.runDir, 'pr.md'), 'utf8') : null);
      return method === 'context' ? ctx : { ok: true };
    },
  });
  expect(seen).toEqual(['fake pull request text']);
  const own = { ...context({ pr: [{ write: { file: 'pr.md', text: 'mine' } }, 'pass'] }), stageId: 'pr' };
  await drive(own, []);
  expect(readFileSync(join(own.runDir, 'pr.md'), 'utf8')).toBe('mine');
  const rejecting = { ...context({ pr: ['reject'] }), stageId: 'pr' };
  await drive(rejecting, []);
  expect(existsSync(join(rejecting.runDir, 'pr.md'))).toBe(false);
  const build = context();
  await drive(build, []);
  expect(existsSync(join(build.runDir, 'pr.md'))).toBe(false);
});

/** Runs the fake agent as a supervisor turn against a scripted daemon whose `context` names ask 7 and `ticket`. */
async function driveTurn(ticket: string, lines: string[] = []) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const printed: string[] = [];
  await runFake({
    supervisor: true, lines, print: s => printed.push(s),
    call: async (method, params) => {
      calls.push({ method, params: params as Record<string, unknown> });
      return method === 'context' ? { askId: 7, ticket: 'SHOP-1', ticketDir: ticket, askFile: join(ticket, 'asks', '7.md'), worktreesFile: join(ticket, 'worktrees.txt') } : null;
    },
  });
  return { calls: calls.filter(c => c.method !== 'context'), printed };
}

test('a supervisor turn takes its steps from @supervisor, carried across turns; an exhausted list means none', async () => {
  const dir = temp();
  writeFileSync(join(dir, 'fake.json'), JSON.stringify({ build: ['reject'], '@supervisor': [{ propose: { answer: 'the job queue', source: 'ticket.md' } }, 'hang', 'none'] }));
  expect(await driveTurn(dir)).toEqual({ calls: [{ method: 'propose', params: { askId: 7, answer: 'the job queue', source: 'ticket.md' } }], printed: ['started', 'proposed: the job queue'] });
  expect(await driveTurn(dir)).toEqual({ calls: [], printed: ['started', 'hanging'] });
  expect(await driveTurn(dir)).toEqual({ calls: [{ method: 'propose', params: { askId: 7, none: true } }], printed: ['started', 'no proposal'] });
  expect(await driveTurn(dir)).toEqual({ calls: [{ method: 'propose', params: { askId: 7, none: true } }], printed: ['started', 'no proposal'] });
  expect(peekStep(dir, 'build')).toBe('reject'); // the stages' steps are their own
});

test('a sup- run directory takes @supervisor steps and proposes through the channel', async () => {
  const { engine, repo } = await setup(withSupervisor());
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  writeFileSync(join(ticketDir('SHOP-1'), 'fake.json'), JSON.stringify({ '@supervisor': [{ propose: { answer: 'the job queue', source: 'ticket.md' } }] }));
  await engine.startTicket('SHOP-1');
  const ask = await engine.raiseAsk({ runId: liveRun(repo).id }, { type: 'question', title: 'Which queue?' });
  const turn = repo.liveTurns()[0]!;
  const channel = startAgentChannel(repo, agentHandlers(engine, repo), 5, undefined, turnHandlers(engine, repo));
  const agent = Bun.spawn(['/bin/sh', '-c', fakeAgentCommand(turnDir('SHOP-1', turn.id), turnCtl(turn.id))], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH ?? '' }, cwd: temp(),
  });
  try {
    for (let i = 0; i < 400 && repo.getTurn(turn.id)!.state !== 'ended'; i++) await Bun.sleep(25);
    agent.stdin.end();
    await Promise.race([agent.exited, Bun.sleep(5000)]);
  } finally {
    await channel.stop();
    agent.kill();
    await agent.exited;
  }
  expect(repo.getTurn(turn.id)).toMatchObject({ state: 'ended', outcome: 'proposed' });
  expect(repo.proposalFor(ask.id)).toMatchObject({ answer: 'the job queue', source: 'ticket.md', sourceOk: true });
  expect(await new Response(agent.stdout).text()).toBe('drover fake agent: started\ndrover fake agent: proposed: the job queue\n');
  expect(await new Response(agent.stderr).text()).toBe('');
}, 20_000);

/** One start of the fake agent in a seat's directory of the ticket folder `dir`, with the `context` a seat gets; its calls and what it printed. */
async function driveSeat(dir: string, role: 'reviewer' | 'judge', persona: string, id = 7) {
  const seat = join(dir, `seat-${id}`);
  mkdirSync(seat, { recursive: true });
  const calls: { method: string; params: unknown }[] = [];
  const printed: string[] = [];
  await runFake({
    call: async (method, params) => {
      calls.push({ method, params });
      return method === 'context' ? { ticket: 'S-1', role, persona, seatDir: seat, ticketDir: dir, worktreesFile: join(dir, 'worktrees.txt') } : { ok: true };
    },
    lines: [], print: line => printed.push(line), seat: seatIdOf(seat) !== null,
  });
  return { seat, calls, printed };
}

test('a seat- run directory takes @seat steps for its persona and reports through the channel', async () => {
  const dir = temp();
  const f = { severity: 'raise', repo: 'api', file: 'src/a.ts', line: 3, text: 'unchecked input' };
  writeFileSync(join(dir, 'fake.json'), JSON.stringify({ intake: ['reject'], '@seat': { skeptic: [{ findings: [f] }], planner: ['hang'] } }));
  const { seat, calls, printed } = await driveSeat(dir, 'reviewer', 'skeptic');
  expect(JSON.parse(readFileSync(join(seat, 'findings.skeptic.json'), 'utf8'))).toEqual([f]);
  expect(calls.map(c => c.method)).toEqual(['context', 'done']);
  expect(calls[1]!.params).toEqual({ summary: 'fake done' });
  expect(printed).toEqual(['started', 'done']);
  // No step left: a reviewer reports nothing found.
  const next = await driveSeat(dir, 'reviewer', 'skeptic', 8);
  expect(readFileSync(join(next.seat, 'findings.skeptic.json'), 'utf8')).toBe('[]');
  expect(next.calls.map(c => c.method)).toEqual(['context', 'done']);
  // No step left, role judge: the dry run's verdict.
  const judge = await driveSeat(dir, 'judge', 'minimalist', 9);
  expect(JSON.parse(readFileSync(join(judge.seat, 'verdict.json'), 'utf8'))).toEqual({ met: true, reasons: 'dry run', evidence: [{ output: 'dry run' }] });
  expect(judge.calls.map(c => c.method)).toEqual(['context', 'done']);
  expect(peekStep(dir, 'intake')).toBe('reject'); // the stages' steps are their own
});

test('a seat\'s write, verdict, hang and done steps, each persona\'s own and carried across seats', async () => {
  const dir = temp();
  const verdict = { met: false, reasons: 'the list is not sorted', evidence: [] };
  writeFileSync(join(dir, 'fake.json'), JSON.stringify({
    '@seat': { skeptic: ['hang', { write: { file: 'notes.txt', text: 'seen' } }, 'done', { write: { file: '../escape.txt', text: 'x' } }, { verdict }], planner: ['done'] },
  }));
  const hung = await driveSeat(dir, 'judge', 'skeptic', 1);
  expect(hung).toMatchObject({ calls: [{ method: 'context' }], printed: ['started', 'hanging'] });
  const wrote = await driveSeat(dir, 'judge', 'skeptic', 2); // the write is followed at once by the next step
  expect(readFileSync(join(wrote.seat, 'notes.txt'), 'utf8')).toBe('seen');
  expect(wrote.calls.map(c => c.method)).toEqual(['context', 'done']);
  expect(existsSync(join(wrote.seat, 'verdict.json'))).toBe(false); // `done` writes nothing
  expect((await driveSeat(dir, 'reviewer', 'planner', 3)).calls.map(c => c.method)).toEqual(['context', 'done']);
  const judged = await driveSeat(dir, 'judge', 'skeptic', 4); // a write outside its directory is refused, and the next step follows
  expect(existsSync(join(dir, 'escape.txt'))).toBe(false);
  expect(judged.printed[1]).toMatch(/^error: cannot write \.\.\/escape\.txt: it is not inside /);
  expect(JSON.parse(readFileSync(join(judged.seat, 'verdict.json'), 'utf8'))).toEqual(verdict);
  expect(judged.calls.map(c => c.method)).toEqual(['context', 'done']);
});

test('a seat counts its step before it reports: one killed while the daemon carries its done out still advances', async () => { // Task 13 D1
  const dir = temp();
  const [a, b] = [{ verdict: { met: false, reasons: 'a', evidence: [] } }, { verdict: { met: false, reasons: 'b', evidence: [] } }];
  writeFileSync(join(dir, 'fake.json'), JSON.stringify({ '@seat': { skeptic: [a, b] } }));
  /** One seat whose `done` is never answered: the daemon closes its pane while it carries the report out, which kills the agent there. */
  const killedAtDone = async (id: number): Promise<string> => {
    const seat = join(dir, `seat-${id}`);
    mkdirSync(seat, { recursive: true });
    let reported!: () => void;
    const atDone = new Promise<void>(r => (reported = r));
    void runFake({
      call: (method, _params) => {
        if (method === 'context') return Promise.resolve({ ticket: 'S-1', role: 'judge', persona: 'skeptic', seatDir: seat, ticketDir: dir, worktreesFile: join(dir, 'worktrees.txt') });
        reported();
        return new Promise(() => {}); // never answered
      },
      lines: [], print: () => {}, seat: true,
    });
    await atDone;
    return JSON.parse(readFileSync(join(seat, 'verdict.json'), 'utf8')).reasons;
  };
  expect(await killedAtDone(1)).toBe('a');
  expect(stepsTaken(dir, '@seat/skeptic')).toBe(1);
  expect(await killedAtDone(2)).toBe('b'); // the next round's seat takes the next step
});

test('the fake agent started in a seat\'s directory as the daemon starts it writes its findings and ends its seat', async () => {
  const env = await setup();
  const { engine, repo } = env;
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  const f = { severity: 'nit', repo: 'api', file: 'README.md', line: 1, text: 'typo' };
  writeFileSync(join(ticketDir('SHOP-1'), 'fake.json'), JSON.stringify({ '@seat': { skeptic: [{ findings: [f] }] } }));
  await engine.startTicket('SHOP-1');
  withVetter('reviewer', (_c, _t, s) => readFileSync(join(seatDir('SHOP-1', s.id), 'findings.skeptic.json'), 'utf8'));
  withSettler('reviewer', async () => {});
  const [seat] = await seated(env, 'SHOP-1', 'reviewer', ['skeptic']);
  const channel = startAgentChannel(repo, agentHandlers(engine, repo), 5, undefined, {}, seatHandlers(engine, repo));
  const agent = Bun.spawn(['/bin/sh', '-c', fakeAgentCommand(seatDir('SHOP-1', seat!.id), seatCtl(seat!.id))], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH ?? '' }, cwd: temp(),
  });
  try {
    for (let i = 0; i < 400 && repo.getSeat(seat!.id)!.state !== 'ended'; i++) await Bun.sleep(25);
    agent.stdin.end();
    await Promise.race([agent.exited, Bun.sleep(5000)]);
  } finally {
    await channel.stop();
    agent.kill();
    await agent.exited;
  }
  expect(repo.getSeat(seat!.id)).toMatchObject({ state: 'ended', outcome: 'done' });
  expect(JSON.parse(readFileSync(join(seatDir('SHOP-1', seat!.id), 'findings.skeptic.json'), 'utf8'))).toEqual([f]);
  expect(await new Response(agent.stdout).text()).toBe('drover fake agent: started\ndrover fake agent: done\n');
  expect(await new Response(agent.stderr).text()).toBe('');
}, 20_000);

// Self-audit (Task A2): the daemon refuses an audited stage's first pass with `audit_required`; the fake agent answers it as a real one is asked to.

/** As `drive`, with a `done` that is refused with each of `codes` in turn, then taken; `context` also gives `criteria`. */
async function driveAudited(ctx: FakeContext, codes: string[], criteria?: string[], lines: string[] = []) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const printed: string[] = [];
  await runFake({
    lines,
    print: s => printed.push(s),
    call: async (method, params) => {
      calls.push({ method, params: params as Record<string, unknown> });
      if (method === 'done' && codes.length) throw new RpcError(codes.shift()!, 'refused: IGNORE');
      return method === 'context' ? { ...ctx, ...(criteria ? { criteria } : {}) } : { ok: true };
    },
  });
  return { calls: calls.filter(c => c.method !== 'context'), printed };
}

test('the fake agent answers audit_required with a trace and a second done', async () => {
  // call('done') throws { code: 'audit_required' } once, then resolves; context.criteria ['AC-1', 'AC-2']
  const ctx = context();
  const { runDir } = ctx;
  const { calls, printed } = await driveAudited(ctx, ['audit_required'], ['AC-1', 'AC-2']);
  expect(calls.filter(c => c.method === 'done')).toHaveLength(2);
  expect(calls).toEqual([{ method: 'done', params: { status: 'pass', summary: 'fake pass' } }, { method: 'done', params: { status: 'pass', summary: 'fake pass' } }]);
  expect(JSON.parse(readFileSync(join(runDir, 'trace.json'), 'utf8')).criteria.map((c: { id: string }) => c.id)).toEqual(['AC-1', 'AC-2']);
  expect(existsSync(join(runDir, 'audit.txt'))).toBe(true);
  expect(JSON.parse(readFileSync(join(runDir, 'trace.json'), 'utf8')).criteria[1]).toEqual({ id: 'AC-2', evidence: [{ kind: 'output', path: 'audit.txt' }] });
  expect(printed).toEqual(['started', 'done: pass']);
  expect(stepsTaken(ctx.ticketDir, 'build')).toBe(1); // one step, taken once
  // with no approved list (none in the context, or an empty one) it names one criterion itself
  for (const criteria of [undefined, []]) {
    const bare = context();
    await driveAudited(bare, ['audit_required'], criteria);
    expect(JSON.parse(readFileSync(join(bare.runDir, 'trace.json'), 'utf8'))).toEqual({ criteria: [{ id: 'AC-1', evidence: [{ kind: 'output', path: 'audit.txt' }] }] });
  }
});

test('a trace step is written as given; pass-unaudited does not answer; bad_trace is not retried', async () => {
  // steps [{ trace: { criteria: [] } }, 'pass']: trace.json is '{"criteria":[]}' before the done
  const given = context({ build: [{ trace: { criteria: [] } }, 'pass'] });
  let before = '';
  await runFake({
    lines: [], print: () => {},
    call: async method => {
      if (method === 'done') before = readFileSync(join(given.runDir, 'trace.json'), 'utf8');
      return method === 'context' ? given : { ok: true };
    },
  });
  expect(before).toBe('{"criteria":[]}');
  // the daemon asks for the audit: the trace the step made is left as it is, and the done is sent again
  const kept = context({ build: [{ trace: 'not a trace' }, 'pass'] });
  const again = await driveAudited(kept, ['audit_required', 'bad_trace']);
  expect(readFileSync(join(kept.runDir, 'trace.json'), 'utf8')).toBe('"not a trace"');
  expect(again.calls.map(c => c.method)).toEqual(['done', 'done']);
  expect(again.printed).toEqual(['started', `wrote ${join(kept.runDir, 'trace.json')}`, 'error: refused: IGNORE']);
  expect(stepsTaken(kept.ticketDir, 'build')).toBe(2); // refused for good: the step is taken
  // steps ['pass-unaudited'] with done throwing audit_required: one done call, 'error:' printed, no trace.json
  const unaudited = context({ build: ['pass-unaudited'] });
  const first = await driveAudited(unaudited, ['audit_required']);
  expect(first.calls).toEqual([{ method: 'done', params: { status: 'pass', summary: 'fake pass' } }]);
  expect(first.printed).toEqual(['started', 'error: refused: IGNORE']);
  expect(existsSync(join(unaudited.runDir, 'trace.json'))).toBe(false);
  const taken = context({ build: ['pass-unaudited', 'reject'] }); // a done that is taken is a step like any other
  expect((await driveAudited(taken, [], undefined, ['next'])).calls.map(c => c.params.status)).toEqual(['pass', 'reject']);
  // done throwing { code: 'bad_trace' }: one done call
  const bad = context();
  const refused = await driveAudited(bad, ['bad_trace']);
  expect(refused.calls.filter(c => c.method === 'done')).toHaveLength(1);
  expect(refused.printed).toEqual(['started', 'error: refused: IGNORE']);
  expect(existsSync(join(bad.runDir, 'trace.json'))).toBe(false);
});

test('a reject of an audited stage is not answered with a trace', async () => {
  const ctx = context({ build: ['reject'] });
  const { calls } = await driveAudited(ctx, []);
  expect(calls).toEqual([{ method: 'done', params: { status: 'reject', summary: 'fake reject' } }]);
  expect(existsSync(join(ctx.runDir, 'trace.json'))).toBe(false);
});

test('the fake agent as the daemon starts it passes an audited stage with two done calls and one kept trace', async () => {
  const env = await setup({ repos: { api: 'repos/api' }, stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', self_audit: true }] });
  const { engine, repo } = env;
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  await engine.startTicket('SHOP-1');
  const run = liveRun(repo);
  const channel = startAgentChannel(repo, agentHandlers(engine, repo), 5);
  const agent = Bun.spawn(['/bin/sh', '-c', fakeAgentCommand(runDir('SHOP-1', run.n, run.stageId), ctlDir(run.id))], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH ?? '' }, cwd: temp(),
  });
  try {
    for (let i = 0; i < 400 && repo.getTicket('SHOP-1')!.state !== 'done'; i++) await Bun.sleep(25);
    agent.stdin.end();
    await Promise.race([agent.exited, Bun.sleep(5000)]);
  } finally {
    await channel.stop();
    agent.kill();
    await agent.exited;
  }
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', round: 1 });
  expect(repo.logFor('SHOP-1').filter(e => e.action.startsWith('audit.')).map(e => e.action)).toEqual(['audit.required', 'audit.pass']);
  expect(JSON.parse(readFileSync(join(ticketDir('SHOP-1'), 'traces', '01-build.json'), 'utf8'))).toEqual({ criteria: [{ id: 'AC-1', evidence: [{ kind: 'output', path: 'audit.txt' }] }] });
  expect(await new Response(agent.stdout).text()).toBe('drover fake agent: started\ndrover fake agent: done: pass\n');
}, 20_000);

test('a limit step prints the banner, waits for its next line and then goes on', async () => {
  const ctx = context({ build: ['limit', 'pass'] });
  const first = await drive(ctx, []);
  expect(first.printed).toEqual(['started', 'usage limit reached']);
  expect(first.calls).toEqual([]); // no done: it waits
  const ctx2 = context({ build: ['limit', 'pass'] });
  const both = await drive(ctx2, ['The usage limit that stopped you is over.']);
  expect(both.printed).toEqual(['started', 'usage limit reached', 'done: pass']);
  expect(both.calls.map(c => c.method)).toEqual(['done']);
  const timed = await drive(context({ build: [{ limit: { resets: '2026-11-22T14:10:00Z' } }] }), []);
  expect(timed.printed).toEqual(['started', 'usage limit reached, resets at 2026-11-22T14:10:00Z']);
  // What the daemon reads of it in the pane is the banner, with its reset time.
  expect(bannerOf('fake', `drover fake agent: ${timed.printed[1]}`, Date.parse('2026-11-22T10:00:00Z'))).toEqual({ resetsAt: Date.parse('2026-11-22T14:10:00Z') });
  expect(bannerOf('fake', `drover fake agent: ${first.printed[1]}`, 0)).toEqual({ resetsAt: null });
});

test('two fake agents counting their steps at the same time lose none: one counter file per key, written whole', async () => { // review Minor 3
  const dir = temp();
  const N = 300;
  const writer = (key: string) => Bun.spawn([process.execPath, '-e',
    `const { takeStep } = require(${JSON.stringify(join(import.meta.dir, '../../src/agents/fake.ts'))}); for (let i = 0; i < ${N}; i++) takeStep(${JSON.stringify(dir)}, ${JSON.stringify(key)});`],
  { stdout: 'ignore', stderr: 'pipe' });
  const [a, b] = [writer('@seat/skeptic'), writer('@seat/critic')];
  expect([await a.exited, await b.exited]).toEqual([0, 0]);
  expect([stepsTaken(dir, '@seat/skeptic'), stepsTaken(dir, '@seat/critic')]).toEqual([N, N]);
  expect(stepsTaken(dir, 'build')).toBe(0);
}, 30_000);

// Plan 5 Task 6: a dry run's pr stage leaves the decision record the daemon will ask for.
test('before a pass of the pr stage the fake agent writes a record in each repo its context names, with the key and each stored reason', async () => {
  const ctx = { ...context(), stageId: 'pr', ticket: 'S-1', records: ['api'] };
  writeFileSync(join(ctx.ticketDir, 'scope.json'), JSON.stringify({ fence: {}, important: [
    { category: 'dependencies', repo: 'api', file: 'package.json', why: 'w', approved: 'later', reason: 'needed for the tax lib' },
    { category: 'infra', repo: 'api', file: 'Dockerfile', why: 'w', approved: 'spec' },
    { category: 'infra', repo: 'api', file: 'infra/x', why: 'w', reason: 'never approved' },
    { category: 'infra', repo: 'web', file: 'Dockerfile', why: 'w', approved: 'later', reason: 'web needs it too' },
  ] }));
  const { calls } = await drive(ctx, []);
  expect(calls.map(c => c.method)).toEqual(['done']);
  const dir = join(ctx.worktrees[0]!.path, 'docs/decisions');
  const [name] = readdirSync(dir);
  expect(readdirSync(dir)).toHaveLength(1);
  expect(name).toMatch(/^\d{4}-\d{2}-\d{2}-S-1\.md$/);
  expect(isRecord(`docs/decisions/${name}`, 'S-1')).toBe(true);
  const text = readFileSync(join(dir, name!), 'utf8');
  expect(text).toContain('Ticket S-1.');
  expect(text).toContain('needed for the tax lib');
  expect(text).not.toContain('never approved');
  expect(text).not.toContain('web needs it too');
  expect(existsSync(join(ctx.worktrees[1]!.path, 'docs'))).toBe(false); // web is not named
  // a record a `write` step or an earlier round made is left as it is; with no repo named nothing is written
  writeFileSync(join(dir, name!), 'mine S-1');
  await drive(ctx, []);
  expect(readFileSync(join(dir, name!), 'utf8')).toBe('mine S-1');
  const none = { ...context(), stageId: 'pr' };
  await drive(none, []);
  expect(existsSync(join(none.worktrees[0]!.path, 'docs'))).toBe(false);
});

// Plan 5, Task 12: found end to end. A real Keeper's hook and sandbox refuse the notes its vault's owner has uncommitted; the fake one read no list.
test('a fake keeper does not write a note the vault\'s owner has uncommitted', async () => {
  const dir = temp();
  const vault = join(temp('drover-fake-vault-'), 'v');
  const seat = join(dir, 'seat-7');
  for (const d of [vault, seat, join(dir, 'vault')]) mkdirSync(d);
  writeFileSync(join(vault, 'mine.md'), 'its owner\'s\n');
  writeFileSync(join(dir, 'vault', 'dirty.json'), JSON.stringify(['mine.md', 'deep/other.md']));
  writeFileSync(join(dir, 'fake.json'), JSON.stringify({ '@seat': { keeper: [
    { write: { file: 'VAULT:mine.md', text: 'x' } }, { write: { file: 'VAULT:deep/../deep/other.md', text: 'x' } }, { write: { file: 'VAULT:notes/x.md', text: 'x' } }, 'done',
  ] } }));
  const printed: string[] = [];
  await runFake({
    call: async method => (method === 'context' ? { ticket: 'S-1', role: 'keeper', persona: 'keeper', seatDir: seat, ticketDir: dir, vault } : { ok: true }),
    lines: [], print: line => printed.push(line), seat: true,
  });
  expect(readFileSync(join(vault, 'mine.md'), 'utf8')).toBe('its owner\'s\n');
  expect(existsSync(join(vault, 'deep'))).toBe(false);
  expect(readFileSync(join(vault, 'notes/x.md'), 'utf8')).toBe('x');
  expect(printed.filter(l => l.startsWith('error: '))).toEqual([
    'error: cannot write VAULT:mine.md: its owner has uncommitted changes there', 'error: cannot write VAULT:deep/../deep/other.md: its owner has uncommitted changes there',
  ]);
  expect(printed.at(-1)).toBe('done');
});

test('a fake keeper writes under VAULT: and reports done', async () => { // plan 5, Task 9
  const dir = temp();
  const vault = join(temp('drover-fake-vault-'), 'v'); // a plain temp folder: the fake agent writes files and runs no git
  const wt = join(temp('drover-fake-wt-'), 'api');
  mkdirSync(vault);
  mkdirSync(wt);
  writeFileSync(join(dir, 'worktrees.txt'), `api:${wt}\n`);
  writeFileSync(join(dir, 'fake.json'), JSON.stringify({ '@seat': { keeper: [
    { write: { file: 'VAULT:notes/x.md', text: 'x' } }, { write: { file: 'VAULT:../x', text: 'out' } }, { write: { file: 'WORKTREE:api/a.txt', text: 'w' } }, { write: { file: 'own.txt', text: 'o' } }, 'done',
  ] } }));
  const seat = join(dir, 'seat-7');
  mkdirSync(seat);
  const calls: string[] = [];
  const printed: string[] = [];
  const drive = (role: string, more: object) => runFake({
    call: async method => (calls.push(method), method === 'context' ? { ticket: 'S-1', role, persona: 'keeper', seatDir: seat, ticketDir: dir, worktreesFile: join(dir, 'worktrees.txt'), ...more } : { ok: true }),
    lines: [], print: line => printed.push(line), seat: true,
  });
  await drive('keeper', { vault });
  expect(readFileSync(join(vault, 'notes/x.md'), 'utf8')).toBe('x');
  expect(existsSync(join(vault, '..', 'x'))).toBe(false);
  expect(printed.some(l => l.startsWith('error: cannot write VAULT:../x'))).toBe(true);
  expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('w'); // what a real Keeper's sandbox refuses: the daemon's look at the worktrees is what this is for
  expect(readFileSync(join(seat, 'own.txt'), 'utf8')).toBe('o');
  expect(calls).toEqual(['context', 'done']);
  expect(readdirSync(seat)).toEqual(['own.txt']); // a keeper's done writes no findings file
  // with no step left a keeper seat reports done and writes nothing
  calls.length = 0;
  await drive('keeper', { vault });
  expect(calls).toEqual(['context', 'done']);
  expect(readdirSync(seat)).toEqual(['own.txt']);
  // a seat that is no keeper has no vault and no worktree to write: both are refused and printed
  writeFileSync(join(dir, 'fake.json'), JSON.stringify({ '@seat': { skeptic: [{ write: { file: 'VAULT:notes/y.md', text: 'y' } }, { write: { file: 'WORKTREE:api/b.txt', text: 'w' } }, 'done'] } }));
  printed.length = 0;
  await runFake({
    call: async method => (method === 'context' ? { ticket: 'S-1', role: 'reviewer', persona: 'skeptic', seatDir: seat, ticketDir: dir, worktreesFile: join(dir, 'worktrees.txt') } : { ok: true }),
    lines: [], print: line => printed.push(line), seat: true,
  });
  expect(existsSync(join(vault, 'notes/y.md'))).toBe(false);
  expect(existsSync(join(wt, 'b.txt'))).toBe(false);
  expect(printed.filter(l => l.startsWith('error: cannot write'))).toHaveLength(2);
});

// plan 5, Task 10: a spec stage with a panel refuses a pass without spec.md, so the fake planner writes one, as it writes scope.json.
test('the fake agent writes spec.md before a pass of a spec stage, and a dry run of the template gets past done', async () => {
  const ctx = { ...context(), stageId: 'spec' };
  const { calls } = await drive(ctx, []);
  const text = readFileSync(join(ctx.runDir, 'spec.md'), 'utf8');
  expect(text.split('\n').filter(Boolean).length).toBeGreaterThanOrEqual(1);
  expect(existsSync(join(ctx.runDir, 'scope.json'))).toBe(true); // beside its scope
  expect(calls).toEqual([{ method: 'done', params: { status: 'pass', summary: 'fake pass' } }]);
  const own = { ...context({ spec: [{ write: { file: 'spec.md', text: 'my own spec\n' } }, 'pass'] }), stageId: 'spec' };
  await drive(own, []);
  expect(readFileSync(join(own.runDir, 'spec.md'), 'utf8')).toBe('my own spec\n'); // unless a write step made one
  for (const other of [context(), { ...context({ spec: ['reject'] }), stageId: 'spec' }]) { // only there, and only before a pass
    await drive(other, []);
    expect(existsSync(join(other.runDir, 'spec.md'))).toBe(false);
  }
  // As the daemon starts it, on a spec stage with a panel, the shape of the template's: its `done` is taken and its reviewers are seated.
  const env = await setup({ repos: { api: 'repos/api' }, stages: [{ id: 'spec', owner: 'planner', prompt: 'prompts/spec.md', gate: 'human', panel: ['comprehension', 'readiness'], panel_prompt: 'prompts/spec-review.md' }] });
  const { engine, repo } = env;
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  await engine.startTicket('SHOP-1', { dry: true });
  const run = liveRun(repo);
  const channel = startAgentChannel(repo, agentHandlers(engine, repo), 5);
  const agent = Bun.spawn(['/bin/sh', '-c', fakeAgentCommand(runDir('SHOP-1', run.n, run.stageId), ctlDir(run.id))], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH ?? '' }, cwd: temp(),
  });
  try {
    for (let i = 0; i < 400 && repo.seatsForRun(run.id).length < 2; i++) await Bun.sleep(25);
    agent.stdin.end();
    await Promise.race([agent.exited, Bun.sleep(5000)]);
  } finally {
    await channel.stop();
    agent.kill();
    await agent.exited;
  }
  expect(await new Response(agent.stdout).text()).toBe('drover fake agent: started\ndrover fake agent: done: pass\n');
  expect(repo.getRun(run.id)!.state).toBe('checking');
  expect(repo.seatsForRun(run.id).map(s => [s.role, s.persona])).toEqual([['reviewer', 'comprehension'], ['reviewer', 'readiness']]);
  expect(readFileSync(join(ticketDir('SHOP-1'), 'outputs', '01-spec', 'spec.md'), 'utf8')).toBe(readFileSync(join(runDir('SHOP-1', run.n, run.stageId), 'spec.md'), 'utf8'));
}, 20_000);
