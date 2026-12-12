import { afterEach, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCOPE_LOST, STOP_OPTIONS } from '../../src/engine/asks';
import { cliPath, ctlDir } from '../../src/agents/channel';
import { CHECK_PGID, type CheckRunner, recordCheck } from '../../src/engine/check';
import { firedCrashPoints } from '../../src/engine/crashpoint';
import { Engine } from '../../src/engine/engine';
import { holdSpec } from '../../src/engine/gates';
import { NOT_STARTED as LAUNCH_CUT, PANE_LOST } from '../../src/engine/stage-diff';
import { readApproved, scopeText, widen } from '../../src/policy/scope';
import { HerdrError } from '../../src/herdr/driver';
import type { MockHerdr } from '../../src/herdr/mock';
import { ticketDir } from '../../src/paths';
import { PrError } from '../../src/pr/driver';
import { FakePr } from '../../src/pr/fake';
import type { Repo } from '../../src/store/repo';
import type { StageRun, TicketState } from '../../src/types';
import { answer, atStage, checks, crashable, crashAt, fakeGit, feedbackPath, liveRun, openAsk, runDirOf, setup, started, teardown, withScriptStage } from './helpers';

afterEach(teardown);

const NUDGE = (id: number) => `The drover daemon was restarted. If you had already finished, run ${cliPath(id)} done again; otherwise carry on.`;
const pass = { status: 'pass', summary: 'ok' } as const;

interface Env { engine: Engine; herdr: MockHerdr; repo: Repo; clock: { now(): number } }

/** A new engine on the same store and herdr, as a restarted daemon has; `reconcile` is not called yet. */
function restarted(env: Env, runCheck: CheckRunner = checks()): Engine {
  return new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck, fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: fakeGit(env.repo) });
}

async function reconciled(env: Env, runCheck?: CheckRunner): Promise<Engine> {
  await env.engine.idle();
  const engine = restarted(env, runCheck);
  await engine.reconcile();
  await engine.idle();
  return engine;
}

const actions = (repo: Repo, key = 'SHOP-1') => repo.logFor(key).map(e => e.action);
const recoverEntries = (repo: Repo, key = 'SHOP-1') => repo.logFor(key).filter(e => e.action.startsWith('recover.'));
const promptsTo = (herdr: MockHerdr, paneId: string) => herdr.calls.filter(c => c.method === 'prompt' && c.args[0] === paneId).map(c => c.args[1]);
const feedbackOf = (run: StageRun) => readFileSync(feedbackPath(run), 'utf8');
const answered = (repo: Repo, run: StageRun, text: string) => `Your ask ${repo.lastAnsweredAsk(run.id)!.id} was answered: ${text}`;
const nonSnapshotCalls = (herdr: MockHerdr) => herdr.calls.filter(c => c.method !== 'snapshot').length;
/** The `ask.apply` entries of an ask: the record that its answer was carried out. */
const applies = (repo: Repo, askId: number, key = 'SHOP-1') =>
  repo.logFor(key).filter(e => e.actor === 'daemon' && e.action === 'ask.apply' && e.reason === String(askId));
const applyEntries = (repo: Repo) => recoverEntries(repo).filter(e => e.action === 'recover.apply').map(e => e.reason);
const creates = (herdr: MockHerdr) => herdr.calls.filter(c => c.method === 'createWorktree').length;
const NOT_STARTED = { code: 'bad_state', message: 'drover has not finished starting; herdr could not be read yet' };
const WORKTREE_FIRST = { code: 'bad_state', message: 'answer the missing worktree ask for SHOP-1 first' };

/** A restarted daemon whose reconcile could not read herdr. */
async function unreconciled(env: Env): Promise<Engine> {
  await env.engine.idle();
  env.herdr.failNext('snapshot');
  const engine = restarted(env);
  await engine.reconcile();
  await engine.idle();
  return engine;
}

/** Everything a reconcile could change: the store's tickets, runs, asks, worktrees and log, and herdr calls other than snapshot. */
function stateOf(env: Env, ignoreNudges = false) {
  const { repo, herdr } = env;
  const tickets = repo.listTickets();
  const nudge = (c: { method: string; args: unknown[] }) => ignoreNudges && c.method === 'prompt' && String(c.args[1]).startsWith('The drover daemon was restarted.');
  return {
    tickets,
    runs: tickets.flatMap(t => repo.runsFor(t.key)),
    asks: tickets.flatMap(t => repo.openAsks().filter(a => a.ticket === t.key)),
    worktrees: tickets.flatMap(t => repo.worktreesFor(t.key)),
    log: tickets.flatMap(t => repo.logFor(t.key)).filter(e => !(ignoreNudges && (e.action === 'recover.nudge' || e.action === 'pane.foreign')))
      .map(e => `${e.actor} ${e.action} ${e.reason}`),
    calls: herdr.calls.filter(c => c.method !== 'snapshot' && !nudge(c)).length,
  };
}

// ---- live runs of active tickets ----

test('a checkout on the ticket\'s branch that drover did not set out to make is never taken as its worktree, nor removed with the ticket', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'Ticket SHOP-1', body: 'Body' });
  const own = mkdtempSync(join(tmpdir(), 'drover-owner-checkout-'));
  try {
    const theirs = await env.herdr.openWorktree(own); // the owner's checkout, open in herdr
    const branch = env.git.branch;
    env.git.branch = async (path, main) => (path === own ? 'feat/SHOP-1-ticket-shop-1' : branch(path, main));
    await env.engine.startTicket('SHOP-1');
    expect(env.repo.logFor('SHOP-1').map(e => e.action)).not.toContain('worktree.adopt');
    expect(env.repo.worktreesFor('SHOP-1').map(w => w.path)).not.toContain(own);
    await env.engine.cancelTicket('SHOP-1');
    await env.engine.idle();
    expect(env.herdr.calls.filter(c => c.method === 'removeWorktree').map(c => c.args[0])).not.toContain(theirs.workspaceId);
    expect(existsSync(own)).toBe(true);
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
});

test('a refusal that the owner\'s checkout on the ticket\'s branch causes arms nothing: after retry that checkout is not taken, and cancel removes nothing of the owner\'s', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'Ticket SHOP-1', body: 'Body' });
  const own = mkdtempSync(join(tmpdir(), 'drover-owner-checkout-'));
  try {
    const theirs = await env.herdr.openWorktree(own); // the owner's checkout of api on the ticket's branch, open in herdr
    const branch = env.git.branch;
    env.git.branch = async (path, main) => (path === own ? 'feat/SHOP-1-ticket-shop-1' : branch(path, main));
    const create = env.herdr.createWorktree.bind(env.herdr);
    env.herdr.createWorktree = async (main, b) => { // as git refuses a branch checked out elsewhere
      if (main.endsWith('/repos/api')) throw new HerdrError('failed', `fatal: '${b}' is already checked out at '${own}'`);
      return create(main, b);
    };
    await env.engine.startTicket('SHOP-1').catch(() => {});
    expect(env.repo.getTicket('SHOP-1')!.state).toBe('failed');
    await answer(env.engine, env.repo, 'SHOP-1', 'retry').catch(() => {});
    expect(env.repo.logFor('SHOP-1').map(e => e.action)).not.toContain('worktree.adopt');
    expect(env.repo.worktreesFor('SHOP-1').map(w => w.path)).not.toContain(own);
    await env.engine.cancelTicket('SHOP-1');
    await env.engine.idle();
    expect(env.herdr.calls.filter(c => c.method === 'removeWorktree').map(c => c.args[0])).not.toContain(theirs.workspaceId);
    expect(existsSync(own)).toBe(true);
    expect(['api', 'web'].map(name => env.repo.getMeta(`worktree_making SHOP-1 ${name}`))).toEqual([null, null]); // no mark outlives the ticket
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
});

test('a daemon that dies right after herdr made a worktree and before it recorded it starts the ticket in that worktree after the restart, and makes no second one', async () => {
  crashable();
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'Ticket SHOP-1', body: 'Body' });
  // As herdr's `worktree create` (a `git worktree add` of the branch): the checkout is on the ticket's branch, and a branch checked out once is not made again.
  const made = new Map<string, { main: string; branch: string }>(); // by the checkout's path
  const create = env.herdr.createWorktree.bind(env.herdr);
  env.herdr.createWorktree = async (main, branch) => {
    if ([...made.values()].some(m => m.main === main && m.branch === branch)) throw new Error(`fatal: '${branch}' is already checked out`);
    const wt = await create(main, branch);
    made.set(wt.path, { main, branch });
    return wt;
  };
  const branch = env.git.branch;
  env.git.branch = async (path, main) => (made.get(path)?.main === main ? made.get(path)!.branch : branch(path, main));
  const engine = await crashAt('worktree.created', env, () => env.engine.startTicket('SHOP-1'));
  await engine.idle();
  const [first] = made.keys();
  expect(env.herdr.calls.filter(c => c.method === 'createWorktree')).toHaveLength(2); // one per repo
  expect(env.repo.worktreesFor('SHOP-1').map(w => w.path).sort()).toEqual([...made.keys()].sort());
  expect(env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!.path).toBe(first!);
  expect(env.repo.logFor('SHOP-1').filter(e => e.action === 'worktree.adopt').map(e => e.reason)).toEqual([expect.stringContaining(first!)]);
  expect(new Set((await env.herdr.snapshot()).map(p => p.workspaceId)).size).toBe(2); // no workspace left behind
  expect(env.herdr.calls.filter(c => c.method === 'renameWorkspace').map(c => c.args)).toContainEqual([env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!.workspaceId, 'SHOP-1 api']); // the adopted one is named
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(liveRun(env.repo)).toMatchObject({ state: 'working' });
});

/**
 * herdr's `worktree create` as git does it (a branch checked out once is not checked out again), on `env`, with git telling each
 * checkout's branch; `throwing`: whether a create of api throws, given whether it was made (`after`) or not.
 */
function asGit(env: Awaited<ReturnType<typeof setup>>, throwing: (main: string, n: number) => 'before' | 'after' | null = () => null) {
  const made = new Map<string, { main: string; branch: string }>(); // by the checkout's path
  const create = env.herdr.createWorktree.bind(env.herdr);
  let n = 0;
  env.herdr.createWorktree = async (main, branch) => {
    const when = throwing(main, ++n);
    if (when === 'before') throw new HerdrError('failed', 'herdr did not answer in time');
    if ([...made.values()].some(m => m.main === main && m.branch === branch)) throw new HerdrError('failed', `fatal: '${branch}' is already checked out`);
    const wt = await create(main, branch);
    made.set(wt.path, { main, branch });
    if (when === 'after') throw new HerdrError('failed', 'herdr did not answer in time');
    return wt;
  };
  const branch = env.git.branch;
  env.git.branch = async (path, main) => (made.get(path)?.main === main ? made.get(path)!.branch : branch(path, main));
  return made;
}
const API_FIRST = (main: string, n: number): 'before' | 'after' | null => (main.endsWith('/repos/api') && n === 1 ? 'before' : null);

test('a create that threw and made nothing arms nothing: a checkout the owner makes on drover\'s branch before the retry is not taken, nor removed', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'Ticket SHOP-1', body: 'Body' });
  asGit(env, API_FIRST);
  await env.engine.startTicket('SHOP-1').catch(() => {});
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('failed');
  const own = mkdtempSync(join(tmpdir(), 'drover-owner-checkout-'));
  try {
    const theirs = await env.herdr.openWorktree(own); // the owner checks out drover's branch to look into the failure
    const branch = env.git.branch;
    env.git.branch = async (path, main) => (path === own ? 'feat/SHOP-1-ticket-shop-1' : branch(path, main));
    await answer(env.engine, env.repo, 'SHOP-1', 'retry').catch(() => {});
    expect(env.repo.logFor('SHOP-1').map(e => e.action)).not.toContain('worktree.adopt');
    expect(env.repo.worktreesFor('SHOP-1').map(w => w.path)).not.toContain(own);
    await env.engine.cancelTicket('SHOP-1');
    await env.engine.idle();
    expect(env.herdr.calls.filter(c => c.method === 'removeWorktree').map(c => c.args[0])).not.toContain(theirs.workspaceId);
    expect(existsSync(own)).toBe(true);
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
});

test('a create that threw after herdr made the worktree: the retry takes that worktree, and makes no second one', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'Ticket SHOP-1', body: 'Body' });
  const made = asGit(env, (main, n) => (main.endsWith('/repos/api') && n === 1 ? 'after' : null));
  await env.engine.startTicket('SHOP-1').catch(() => {});
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('failed');
  const [first] = made.keys();
  await answer(env.engine, env.repo, 'SHOP-1', 'retry');
  expect(env.repo.logFor('SHOP-1').filter(e => e.action === 'worktree.adopt').map(e => e.reason)).toEqual([expect.stringContaining(first!)]);
  expect(env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!.path).toBe(first!);
  expect(env.herdr.calls.filter(c => c.method === 'createWorktree')).toHaveLength(2); // api once, web once
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
});

test('a worktree a daemon left behind when it died is still taken after one start that could not read herdr', async () => {
  crashable();
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'Ticket SHOP-1', body: 'Body' });
  const made = asGit(env);
  // The first look createWorktrees takes after the restart cannot be read.
  const snapshot = env.herdr.snapshot.bind(env.herdr);
  let unread = false;
  env.herdr.snapshot = async () => {
    if (!unread && firedCrashPoints().size && new Error().stack!.includes('createWorktrees')) {
      unread = true;
      throw new HerdrError('failed', 'herdr could not be read');
    }
    return snapshot();
  };
  const engine = await crashAt('worktree.created', env, () => env.engine.startTicket('SHOP-1'));
  expect(unread).toBe(true);
  const [first] = made.keys();
  if (env.repo.getTicket('SHOP-1')!.state === 'failed') await answer(engine, env.repo, 'SHOP-1', 'retry');
  expect(env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')?.path).toBe(first!);
  expect(env.repo.logFor('SHOP-1').filter(e => e.action === 'worktree.adopt')).toHaveLength(1);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
});

test('a daemon that dies right after it recorded a gate\'s answer carries that answer out after the restart, once', async () => {
  crashable();
  const env = await atStage('SHOP-1', 'spec');
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass);
  await env.engine.idle();
  const gate = openAsk(env.repo, 'SHOP-1');
  expect(gate.kind).toBe('gate');
  const engine = await crashAt('ask.applied', env, () => env.engine.answerAsk(gate.id, { answer: 'approve' }));
  expect(env.repo.getAsk(gate.id)).toMatchObject({ state: 'answered', answer: 'approve' });
  expect(applies(env.repo, gate.id)).toHaveLength(1);
  expect(applyEntries(env.repo)).toEqual([`ask ${gate.id}: approve`]);
  expect(env.repo.runsFor('SHOP-1').filter(r => r.stageId === 'build')).toHaveLength(1);
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
  await engine.reconcile(); // a second restart changes nothing
  expect(applies(env.repo, gate.id)).toHaveLength(1);
});

/** The panes of the ticket's worktrees that no worktree, run, seat or supervisor turn records. */
async function unrecorded(env: Env, key = 'SHOP-1'): Promise<string[]> {
  const { repo } = env;
  const wts = repo.worktreesFor(key);
  const recorded = new Set<string | null>([...wts.map(w => w.rootPaneId), ...repo.runsFor(key).map(r => r.paneId), ...repo.seatsForTicket(key).map(s => s.paneId)]);
  return (await env.herdr.snapshot()).filter(p => wts.some(w => w.workspaceId === p.workspaceId) && !recorded.has(p.paneId)).map(p => p.paneId);
}

test('a daemon that dies right after it split a run\'s pane: after the restart the stage runs once, and the pane it cannot prove it made is left open and named once', async () => {
  crashable();
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'Ticket SHOP-1', body: 'Body' });
  await crashAt('pane.split', env, () => env.engine.startTicket('SHOP-1'));
  const [first, second, ...more] = env.repo.runsFor('SHOP-1');
  expect(more).toEqual([]);
  expect(first).toMatchObject({ state: 'interrupted', paneId: null });
  expect(second).toMatchObject({ stageId: first!.stageId, state: 'working', round: 1 });
  expect(env.herdr.calls.filter(c => c.method === 'runInPane')).toHaveLength(1); // the restarted run's agent only
  const left = await unrecorded(env);
  expect(left).toHaveLength(1); // herdr names no pane's maker: nothing proves this one is drover's
  expect(env.herdr.calls.some(c => c.method === 'closePane' && c.args[0] === left[0])).toBe(false);
  expect(env.repo.logFor('SHOP-1').filter(e => e.action === 'pane.orphan' && e.reason!.includes(left[0]!))).toHaveLength(1);
});

test('agent still present: nothing restarts, the working agent is nudged once', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  const runs = env.repo.runsFor('SHOP-1');
  const launches = () => env.herdr.calls.filter(c => c.method === 'splitPane' || c.method === 'runInPane').length;
  const launched = launches();
  const engine = await reconciled(env);
  expect(env.repo.runsFor('SHOP-1')).toEqual(runs);
  expect(promptsTo(env.herdr, run.paneId!)).toEqual([NUDGE(run.id)]);
  expect(launches()).toBe(launched);
  expect(recoverEntries(env.repo)).toEqual([expect.objectContaining({ actor: 'daemon', action: 'recover.nudge' })]);

  await engine.reconcile();
  await engine.idle();
  expect(promptsTo(env.herdr, run.paneId!)).toEqual([NUDGE(run.id)]); // once per engine
  expect(recoverEntries(env.repo)).toHaveLength(1);
});

test('pane gone mid-stage: interrupted and restarted within rounds', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.herdr.killPane(run.paneId!);
  await reconciled(env);
  const runs = env.repo.runsFor('SHOP-1');
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  const fresh = runs.at(-1)!;
  expect(fresh).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working', round: 2 }); // the interruption used the first round
  expect(feedbackOf(fresh)).toContain('The previous attempt was interrupted.');
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.interrupt', 'recover.restart']);
  expect(promptsTo(env.herdr, fresh.paneId!)).toEqual([]); // a run this engine started is not nudged
});

// E-I2, S-I1 (K6): the interruption a restarted daemon finds uses one attempt, however often recovery looks at it.
test('a daemon restart with the pane gone counts one attempt, not two, also when the daemon died half way through it', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { lastOutput: 'api\nboom' });
  env.herdr.killPane(run.paneId!);
  await reconciled(env);
  const fresh = env.repo.runsFor('SHOP-1').at(-1)!;
  expect(fresh).toMatchObject({ n: run.n + 1, state: 'working', round: 2, lastOutput: 'api\nboom' });
  await reconciled(env); // a second restart finds nothing new
  expect(env.repo.runsFor('SHOP-1').at(-1)).toMatchObject({ id: fresh.id, state: 'working', round: 2, lastOutput: 'api\nboom' });
  // The daemon died after it marked the run and before it ended it: the next one ends it, and the round is counted once.
  env.repo.updateRun(fresh.id, { round: 1, lastOutput: `${PANE_LOST}api\nboom` });
  env.herdr.killPane(fresh.paneId!);
  await reconciled(env);
  expect(env.repo.getRun(fresh.id)).toMatchObject({ state: 'interrupted', lastOutput: `${PANE_LOST}api\nboom` });
  expect(env.repo.runsFor('SHOP-1').at(-1)).toMatchObject({ n: fresh.n + 1, state: 'working', round: 2, lastOutput: 'api\nboom' });
});

test('a starting run with no pane is interrupted and restarted', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.setRunState(run.id, 'starting', { paneId: null });
  await reconciled(env);
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  expect(env.repo.runsFor('SHOP-1').at(-1)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working', round: 1 }); // EN-F5.3: its agent never had a prompt: no attempt was used
  expect(env.repo.getRun(run.id)!.lastOutput).toBe(LAUNCH_CUT); // marked: the run that follows is in its round, with its limit count (C3)
});

// EN-F5.1 (K5): a pane lost while its agent waited on its own ask is an interruption like any other.
test('a pane lost while its agent waited on its ask uses an attempt at the answer, and in the last round stops instead of starting over', async () => {
  const env = await atStage('SHOP-1', 'build');
  const { repo, engine } = env;
  const lose = async (): Promise<void> => {
    const run = liveRun(repo);
    await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
    env.herdr.killPane(run.paneId!);
    await answer(engine, repo, 'SHOP-1', 'jobs');
    await engine.idle();
  };
  await lose();
  expect(liveRun(repo)).toMatchObject({ stageId: 'build', state: 'working', round: 2 });
  expect(feedbackOf(liveRun(repo))).toContain('jobs'); // the answer still reaches the fresh agent
  await lose();
  const last = liveRun(repo);
  expect(last.round).toBe(3);
  for (let i = 0; i < 3; i++) {
    if (repo.openAsks().some(a => a.kind === 'stopped_stage')) break;
    await lose();
  }
  expect(openAsk(repo, 'SHOP-1')).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: interrupted', runId: last.id });
  expect(repo.runsFor('SHOP-1').filter(r => r.stageId === 'build').map(r => r.round)).toEqual([1, 2, 3]);
  // The stop's own `more rounds` is the human starting it over: a first round, with the answer that waited.
  await answer(engine, repo, 'SHOP-1', 'more rounds');
  await engine.idle();
  expect(liveRun(repo)).toMatchObject({ stageId: 'build', state: 'working', round: 1 });
  expect(feedbackOf(liveRun(repo))).toContain('jobs');
});

test('a starting run whose pane is present has its pane closed and is restarted', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.setRunState(run.id, 'starting');
  await reconciled(env);
  expect(env.herdr.calls).toContainEqual({ method: 'closePane', args: [run.paneId] });
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  expect(env.repo.runsFor('SHOP-1').at(-1)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
  expect(promptsTo(env.herdr, run.paneId!)).toEqual([]);
});

test('pane gone with no rounds left: stopped-stage ask, no restart', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { round: 3 }); // build has max_attempts 3
  env.herdr.killPane(run.paneId!);
  const runs = env.repo.runsFor('SHOP-1').length;
  const engine = await reconciled(env);
  expect(env.repo.runsFor('SHOP-1')).toHaveLength(runs);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  const ask = openAsk(env.repo, 'SHOP-1');
  expect(ask).toMatchObject({ runId: run.id, type: 'choice', title: 'build stopped: interrupted', options: [...STOP_OPTIONS] });
  expect(ask.body).toContain('daemon was restarted');
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.stop']);

  // It is the stopped-stage ask: more rounds starts the stage again, since the pane is gone.
  await answer(engine, env.repo, 'SHOP-1', 'more rounds');
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  expect(env.repo.runsFor('SHOP-1').at(-1)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
});

test('run in checking: not nudged, and its check runs again on the next tick', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.herdr.setStatus(run.paneId!, 'working'); // the check waits for the agent to stop
  await env.engine.agentDone({ runId: run.id }, pass);
  await env.engine.idle();
  expect(env.repo.getRun(run.id)!.state).toBe('checking');
  const runCheck = checks();
  const engine = await reconciled(env, runCheck);
  expect(promptsTo(env.herdr, run.paneId!)).toEqual([]);
  expect(runCheck.calls).toEqual([]);
  env.herdr.setStatus(run.paneId!, 'idle');
  await engine.tick();
  await engine.idle();
  expect(runCheck.calls).toHaveLength(2); // api and web
  expect(env.repo.getRun(run.id)!).toMatchObject({ state: 'passed', proof: 'verified' });
});

test('a check left running by a daemon that was killed is killed before the run is checked again', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.setRunState(run.id, 'checking', { summary: 'ok' });
  const left = Bun.spawn(['sh', '-c', 'sleep 43.1 & sleep 43.1; wait'], { detached: true, stdout: 'ignore', stderr: 'ignore' });
  const file = join(ctlDir(run.id), CHECK_PGID);
  try {
    recordCheck(file, left.pid); // as the dead daemon's runner did
    const runCheck = checks();
    const engine = await reconciled(env, runCheck);
    await left.exited;
    expect(existsSync(file)).toBe(false);
    const left43 = () => Bun.spawnSync(['pgrep', '-f', 'sleep 43.1']).stdout.toString().trim();
    for (let i = 0; i < 50 && left43() !== ''; i++) await Bun.sleep(10); // the kill is reaped a moment later
    expect(left43()).toBe('');
    await engine.tick();
    await engine.idle();
    expect(runCheck.calls).toHaveLength(2);
    expect(env.repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
    await secondChangesNothing(env, engine);
  } finally {
    try { process.kill(-left.pid, 'SIGKILL'); } catch { /* gone */ }
  }
});

test('active ticket with no live run and no ask is started at its stage', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.setRunState(run.id, 'interrupted');
  await reconciled(env);
  expect(env.repo.runsFor('SHOP-1').at(-1)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.start']);
});

// ---- an operation cut short between recording a run's end and what follows ----

/**
 * Reconciles again on the same engine, then on a fresh one (another daemon restart), and expects no
 * change; the fresh engine's nudges of working agents, and its `pane.foreign` entries (said once per
 * engine), are by design and left out of the comparison.
 */
async function secondChangesNothing(env: Env, engine: Engine) {
  const before = stateOf(env);
  await engine.reconcile();
  await engine.idle();
  expect(stateOf(env)).toEqual(before);
  const quiet = stateOf(env, true);
  await reconciled(env);
  expect(stateOf(env, true)).toEqual(quiet);
}

/** The ticket's run at `stageId` is recorded with `patch`, the ticket left active on that stage: the daemon died there. */
async function endedAt(stageId: string, patch: Partial<StageRun>) {
  const env = await atStage('SHOP-1', stageId);
  const run = liveRun(env.repo);
  const { state, ...rest } = patch;
  env.repo.setRunState(run.id, state ?? run.state, { summary: 'ok', endedAt: 0, ...rest });
  return { ...env, run };
}

const stagesRun = (repo: Repo) => repo.runsFor('SHOP-1').map(r => `${r.stageId} ${r.state}`);

test('a pass recorded before the next stage started advances instead of running the stage again', async () => {
  const env = await endedAt('build', { state: 'passed', proof: 'verified' });
  const engine = await reconciled(env);
  expect(stagesRun(env.repo).slice(-2)).toEqual(['build passed', 'review working']);
  expect(env.repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'review' });
  expect(env.herdr.calls).toContainEqual({ method: 'closePane', args: [env.run.paneId] });
  expect(recoverEntries(env.repo)).toEqual([expect.objectContaining({ actor: 'daemon', action: 'recover.advance', reason: 'build passed' })]);
  await secondChangesNothing(env, engine);
});

test('a pass of the last stage, its gate approved, finishes the ticket', async () => {
  const env = await endedAt('pr', { state: 'passed', proof: 'reported' });
  const gate = env.repo.insertAsk({ ticket: 'SHOP-1', runId: env.run.id, type: 'approve', title: 'pr ready', body: '', options: [], kind: 'gate', subject: null });
  env.repo.answerAsk(gate.id, 'approve', null);
  const runs = env.repo.runsFor('SHOP-1').length;
  const engine = await reconciled(env);
  expect(env.repo.runsFor('SHOP-1')).toHaveLength(runs);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('done');
  expect(actions(env.repo).slice(-2)).toEqual(['recover.advance', 'ticket.done']);
  await secondChangesNothing(env, engine);
});

test('a reject recorded before the ticket moved goes to the onReject stage with its summary', async () => {
  const env = await endedAt('review', { state: 'rejected', summary: 'needs tests' });
  const engine = await reconciled(env);
  expect(stagesRun(env.repo).slice(-2)).toEqual(['review rejected', 'build working']);
  expect(feedbackOf(env.repo.runsFor('SHOP-1').at(-1)!)).toBe('needs tests\n');
  expect(env.repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'build' });
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.advance']);
  await secondChangesNothing(env, engine);
});

test('a gate held without its ask has the ask raised again', async () => {
  const env = await endedAt('spec', { state: 'waiting_gate', proof: 'reported' });
  const scope = { fence: { api: ['src'] }, important: [{ category: 'dependencies', repo: 'api', file: 'package.json', why: 'adds a library' }] };
  holdSpec(env.repo.getTicket('SHOP-1')!, env.run, scope); // kept at its pass, as `agentDone` does
  const runs = env.repo.runsFor('SHOP-1').length;
  const engine = await reconciled(env);
  expect(env.repo.runsFor('SHOP-1')).toHaveLength(runs);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(openAsk(env.repo, 'SHOP-1')).toMatchObject({ runId: env.run.id, type: 'approve', title: 'spec ready' });
  expect(openAsk(env.repo, 'SHOP-1').body).toBe(`${scopeText(scope)}\n\nSummary written by the agent:\nok`); // the kept copy, as first shown
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.gate']);
  await secondChangesNothing(env, engine);
});

test('an approval recorded between the spec pass and its gate is shown when recovery raises the gate, and kept by the approve', async () => { // Task 10 re-review
  const env = await endedAt('spec', { state: 'waiting_gate', proof: 'reported' }); // passed; died before its gate ask was stored
  holdSpec(env.repo.getTicket('SHOP-1')!, env.run, { fence: { api: ['src'] }, important: [] });
  widen({ repo: env.repo }, 'SHOP-1', { repo: 'api', path: 'docs/x.md', category: 'architecture', why: 'approved at the spec diff check' });
  const engine = await reconciled(env);
  expect(openAsk(env.repo, 'SHOP-1').body).toBe([
    'Important changes:\n- none\n\nScope fence:\n- api:\n    src',
    'Approved earlier, kept:\nImportant changes:\n- architecture in api: approved at the spec diff check\n    docs/x.md',
    'Scope fence:\n- api, widened during the ticket:\n    docs/x.md',
    'Summary written by the agent:\nok',
  ].join('\n\n'));
  widen({ repo: env.repo }, 'SHOP-1', { repo: 'web', path: 'Dockerfile', category: 'infra', why: 'approved later still' }); // after the gate was raised
  const again = await reconciled({ ...env, engine }); // a restart between the hold and the answer
  await answer(again, env.repo, 'SHOP-1', 'approve');
  expect(readApproved('SHOP-1')).toMatchObject({
    fence: { api: ['src', 'docs/x.md'], web: ['Dockerfile'] },
    important: [
      { category: 'architecture', repo: 'api', file: 'docs/x.md', approved: 'later' },
      { category: 'infra', repo: 'web', file: 'Dockerfile', approved: 'later' },
    ],
  });
});

test('a spec gate held without its ask and without a kept scope runs the spec again instead', async () => { // Task 10 review, Important 5
  const env = await endedAt('spec', { state: 'waiting_gate', proof: 'reported' }); // a store from before scopes were kept
  const engine = await reconciled(env);
  expect(env.repo.getRun(env.run.id)!.state).toBe('interrupted');
  expect(env.repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'spec' });
  const again = liveRun(env.repo);
  expect(again).toMatchObject({ stageId: 'spec', n: env.run.n + 1, state: 'working' });
  expect(feedbackOf(again)).toBe(`${SCOPE_LOST}\n`);
  expect(env.repo.openAsks()).toEqual([]);
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.gate']);
  await secondChangesNothing(env, engine);
});

test('an active ticket that never got a run starts its first stage', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  await env.engine.startTicket('SHOP-1');
  const run = liveRun(env.repo);
  // The repo has no delete for runs; the run the first engine started is removed through SQL.
  (env.repo as unknown as { db: { query(sql: string): { run(...a: unknown[]): void } } }).db
    .query('DELETE FROM stage_runs WHERE id = ?').run(run.id);
  env.repo.updateTicket('SHOP-1', { stageId: null }); // died after `active`, before the first run was recorded
  const engine = await reconciled(env);
  expect(stagesRun(env.repo)).toEqual(['intake working']);
  expect(recoverEntries(env.repo).map(e => `${e.action} ${e.reason}`)).toEqual(['recover.start intake']);
  await secondChangesNothing(env, engine);
});

test('a snapshot failure changes nothing and logs recover.error', async () => {
  const env = await atStage('SHOP-1', 'build');
  env.herdr.killPane(liveRun(env.repo).paneId!);
  await env.engine.idle();
  const before = stateOf(env);
  env.herdr.failNext('snapshot');
  const engine = restarted(env);
  await engine.reconcile();
  await engine.idle();
  expect(stateOf(env)).toEqual(before);
  // The error belongs to no ticket; the repo has no reader for those, so the table is read directly.
  const db = (env.repo as unknown as { db: { query(sql: string): { all(): unknown[] } } }).db;
  expect(db.query(`SELECT ticket, actor, action FROM log WHERE action LIKE 'recover.%'`).all()).toEqual([
    { ticket: null, actor: 'daemon', action: 'recover.error' },
  ]);
});

// ---- tickets not active ----

test('waiting_human and paused tickets with a gone pane are untouched, their asks too', async () => {
  const env = await atStage('SHOP-1', 'build');
  const asked = liveRun(env.repo);
  await env.engine.raiseAsk({ runId: asked.id }, { type: 'question', title: 'Which queue?' });
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-2', title: 'T2', body: 'B' });
  await env.engine.startTicket('SHOP-2');
  const paused = env.repo.runsFor('SHOP-2').at(-1)!;
  await env.engine.pauseTicket('SHOP-2');
  env.herdr.killPane(asked.paneId!);
  env.herdr.killPane(paused.paneId!);
  await env.engine.idle();
  const before = stateOf(env);
  await reconciled(env);
  expect(stateOf(env)).toEqual(before);
});

test('a parked ticket with a deferred answer is continued after reconcile when a slot is free', async () => {
  const env = await setup({ limits: { max_active_tickets: 1 } });
  const { engine, repo } = env;
  for (const key of ['SHOP-1', 'SHOP-2']) await engine.addTicket({ project: 'shop', key, title: key, body: 'B' });
  await engine.startTicket('SHOP-1');
  const run = liveRun(repo);
  await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  await engine.startTicket('SHOP-2'); // takes the slot SHOP-1 freed
  await answer(engine, repo, 'SHOP-1', 'jobs'); // no slot: deferred
  expect(repo.getTicket('SHOP-1')!.state).toBe('queued');
  repo.setTicketState('SHOP-2', 'cancelled'); // the slot was freed just before the daemon died
  await reconciled(env);
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(promptsTo(env.herdr, run.paneId!)).toEqual([answered(repo, run, 'jobs')]);
  expect(actions(repo)).toContain('ask.deliver');
});

// ---- missing worktrees ----

/** At build, with the web worktree's workspace gone from herdr (the agent works in api's). */
async function webGone() {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  const web = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'web')!;
  await env.herdr.removeWorktree(web.workspaceId);
  return { ...env, run, web };
}

test('missing worktree asks before recreating, and the ask is raised once', async () => {
  const env = await webGone();
  const engine = await reconciled(env);
  expect(env.repo.getRun(env.run.id)!.state).toBe('interrupted');
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  const ask = openAsk(env.repo, 'SHOP-1');
  expect(ask).toMatchObject({ runId: null, type: 'approve', title: 'worktree for web is missing' });
  expect(ask.body).toContain(env.web.path);
  expect(ask.body).toContain(env.web.branch);
  expect(env.repo.logFor('SHOP-1').filter(e => e.action === 'recover.ask')).toEqual([
    expect.objectContaining({ actor: 'daemon', reason: `${ask.id}:web` }),
  ]);
  expect(env.herdr.calls.filter(c => c.method === 'createWorktree')).toHaveLength(2); // only the first engine's

  const before = stateOf(env);
  await engine.reconcile();
  await engine.idle();
  expect(stateOf(env)).toEqual(before);
  await reconciled(env); // and on a further restart
  expect(stateOf(env)).toEqual(before);
});

test('approving a missing worktree recreates it on the stored branch and restarts the stage', async () => {
  const env = await webGone();
  const engine = await reconciled(env);
  const runs = env.repo.runsFor('SHOP-1').length;
  await answer(engine, env.repo, 'SHOP-1', 'approve');
  const config = env.repo.getTicket('SHOP-1')!.config!;
  expect(env.herdr.calls.filter(c => c.method === 'createWorktree').at(-1)!.args).toEqual([config.repos.web, env.web.branch, 'SHOP-1 web']);
  const web = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'web')!;
  expect(web.workspaceId).not.toBe(env.web.workspaceId);
  expect(web).toMatchObject({ branch: env.web.branch, setupDone: false });
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  const fresh = env.repo.runsFor('SHOP-1').at(-1)!;
  expect(env.repo.runsFor('SHOP-1')).toHaveLength(runs + 1);
  expect(fresh).toMatchObject({ stageId: 'build', state: 'working' });
  expect(feedbackOf(fresh)).toContain('The worktree for web was recreated.');
  expect(env.repo.openAsks()).toEqual([]);
});

test('a worktree whose workspace was closed keeps its checkout: approving opens that checkout again instead of creating one', async () => {
  const env = await atStage('SHOP-1', 'build');
  const web = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'web')!;
  env.repo.upsertWorktree({ ...web, setupDone: true });
  env.herdr.closeWorkspaceByUser(web.workspaceId); // as a user closing it in herdr: the directory and the branch stay
  expect(existsSync(web.path)).toBe(true);
  const engine = await reconciled(env);
  expect(openAsk(env.repo, 'SHOP-1').title).toBe('worktree for web is missing');
  const created = creates(env.herdr);
  await answer(engine, env.repo, 'SHOP-1', 'approve');
  expect(creates(env.herdr)).toBe(created); // `worktree create` would be refused: the directory exists
  expect(env.herdr.calls.filter(c => c.method === 'openWorktree').map(c => c.args)).toEqual([[web.path, env.repo.getTicket('SHOP-1')!.config!.repos.web]]); // with its main checkout: herdr asks for one when no workspace is active
  const again = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'web')!;
  expect(again).toMatchObject({ path: web.path, branch: web.branch, setupDone: false });
  expect(again.workspaceId).not.toBe(web.workspaceId);
  expect(env.herdr.calls.filter(c => c.method === 'renameWorkspace').at(-1)!.args).toEqual([again.workspaceId, 'SHOP-1 web']); // opened by its folder's name, so named again
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
  await secondChangesNothing(env, engine);
});

test('a herdr failure recreating the worktree fails the ticket and the answer', async () => {
  const env = await webGone();
  const engine = await reconciled(env);
  env.herdr.failNext('createWorktree');
  const ask = openAsk(env.repo, 'SHOP-1');
  await expect(engine.answerAsk(ask.id, { answer: 'approve' })).rejects.toMatchObject({ code: 'herdr_failed' });
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('failed');
  // Ruling L: the failed recreate is over (`ask.apply`), and the worktree is asked about again.
  expect(actions(env.repo).slice(-5)).toEqual(['ask.apply', 'ticket.fail', 'ask.raise', 'ask.raise', 'recover.ask']); // the failed ask, then the worktree's
});

test('rejecting a missing worktree cancels the ticket', async () => {
  const env = await webGone();
  const engine = await reconciled(env);
  await answer(engine, env.repo, 'SHOP-1', 'reject');
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  expect(env.herdr.calls.filter(c => c.method === 'createWorktree')).toHaveLength(2);
});

// ---- idempotence ----

test('reconcile twice changes nothing the second time', async () => {
  const env = await setup();
  const { engine, repo, herdr } = env;
  for (const key of ['SHOP-1', 'SHOP-2', 'SHOP-3', 'SHOP-4']) {
    await engine.addTicket({ project: 'shop', key, title: key, body: 'B' });
    await engine.startTicket(key);
  }
  const liveOf = (key: string) => repo.runsFor(key).at(-1)!;
  herdr.killPane(liveOf('SHOP-2').paneId!); // restarted
  repo.setRunState(liveOf('SHOP-3').id, 'interrupted'); // started again
  const w4 = repo.worktreesFor('SHOP-4').find(w => w.repo === 'web')!;
  await herdr.removeWorktree(w4.workspaceId); // asked about
  const second = await reconciled(env);
  expect(recoverEntries(repo, 'SHOP-1').map(e => e.action)).toEqual(['recover.nudge']);
  expect(recoverEntries(repo, 'SHOP-2').map(e => e.action)).toEqual(['recover.interrupt', 'recover.restart']);
  expect(recoverEntries(repo, 'SHOP-3').map(e => e.action)).toEqual(['recover.start']);
  expect(recoverEntries(repo, 'SHOP-4').map(e => e.action)).toEqual(['recover.interrupt', 'recover.ask']);
  const before = stateOf(env);
  await second.reconcile();
  await second.idle();
  expect(stateOf(env)).toEqual(before);
});

// ---- review round 1: missing worktrees and other asks (finding 1, ruling A) ----

/** At spec, its agent done: the run waits at the gate with its ask open. */
async function atGate() {
  const env = await atStage('SHOP-1', 'spec');
  const run = liveRun(env.repo);
  await env.engine.agentDone({ runId: run.id }, pass);
  await env.engine.idle();
  expect(openAsk(env.repo, 'SHOP-1').title).toBe('spec ready');
  return { ...env, run };
}

async function removeWeb(env: Env) {
  const web = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'web')!;
  await env.herdr.removeWorktree(web.workspaceId);
  return web;
}

const missingAsk = (repo: Repo) => repo.openAsks().find(a => a.kind === 'missing_worktree')!;
const gateAsk = (repo: Repo) => repo.openAsks().find(a => a.runId !== null)!;

test('probe A: a gate waiting when a worktree goes missing keeps its run and ask; the recreate restarts nothing', async () => {
  const env = await atGate();
  await removeWeb(env);
  const engine = await reconciled(env);
  expect(env.repo.getRun(env.run.id)!.state).toBe('waiting_gate');
  expect(gateAsk(env.repo)).toMatchObject({ runId: env.run.id, title: 'spec ready' });
  expect(missingAsk(env.repo).title).toBe('worktree for web is missing');
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  await secondChangesNothing(env, engine);

  const runs = stagesRun(env.repo);
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  expect(stagesRun(env.repo)).toEqual(runs); // spec is not run again
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(env.repo.openAsks().map(a => a.title)).toEqual(['spec ready']);
  await secondChangesNothing(env, engine);

  await answer(engine, env.repo, 'SHOP-1', 'approve');
  expect(stagesRun(env.repo).slice(-2)).toEqual(['spec passed', 'build working']);
});

test('probe A2: while a worktree is asked about, every other answer is refused and nothing is written', async () => {
  const env = await atGate();
  await removeWeb(env);
  const engine = await reconciled(env);
  const gate = gateAsk(env.repo);
  const log = env.repo.logFor('SHOP-1').length;
  await expect(engine.answerAsk(gate.id, { answer: 'approve' })).rejects.toMatchObject({
    code: 'bad_state', message: 'answer the missing worktree ask for SHOP-1 first',
  });
  expect(env.repo.getAsk(gate.id)!.state).toBe('open');
  expect(env.repo.logFor('SHOP-1')).toHaveLength(log);

  await secondChangesNothing(env, engine);

  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  await answer(engine, env.repo, 'SHOP-1', 'approve');
  expect(stagesRun(env.repo).slice(-2)).toEqual(['spec passed', 'build working']);
  await secondChangesNothing(env, engine);
});

test('probe B: approving a missing worktree after a pass that was not followed advances instead of running the stage again', async () => {
  const env = await endedAt('build', { state: 'passed', proof: 'verified' });
  await removeWeb(env);
  const engine = await reconciled(env);
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  expect(stagesRun(env.repo).slice(-2)).toEqual(['build passed', 'review working']);
  expect(env.repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'review' });
  await secondChangesNothing(env, engine);
});

test('a worktree list that cannot be written after a recreate is logged, and the ticket goes on', async () => { // Task 8 re-review, minor 2
  const env = await endedAt('build', { state: 'passed', proof: 'verified' });
  await removeWeb(env);
  const engine = await reconciled(env);
  const list = join(ticketDir('SHOP-1'), 'worktrees.txt');
  const { herdr } = env;
  const create = herdr.createWorktree.bind(herdr);
  herdr.createWorktree = async (path, branch) => {
    const made = await create(path, branch);
    rmSync(list, { force: true });
    mkdirSync(join(list, 'blocked'), { recursive: true }); // a directory in the list's place: it cannot be written now
    return made;
  };
  const snapshot = herdr.snapshot.bind(herdr);
  herdr.snapshot = async () => {
    if (lstatSync(list, { throwIfNoEntry: false })?.isDirectory()) rmSync(list, { recursive: true }); // it can be written again by the next launch
    return snapshot();
  };
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  expect(env.repo.logFor('SHOP-1').filter(e => e.action === 'worktree.list_error')).toHaveLength(1);
  expect(stagesRun(env.repo).slice(-2)).toEqual(['build passed', 'review working']);
  expect(readFileSync(list, 'utf8')).toContain('web: ');
});

test('approving a missing worktree after an interrupted run restarts its stage with the recreate sentence and its feedback', async () => {
  const env = await atStage('SHOP-1', 'review');
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'reject', summary: 'needs tests' }); // build run 2, fed back
  await env.engine.idle();
  const build = liveRun(env.repo);
  await removeWeb(env);
  const engine = await reconciled(env);
  expect(env.repo.getRun(build.id)!.state).toBe('interrupted');
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  const fresh = liveRun(env.repo);
  expect(fresh).toMatchObject({ stageId: 'build', n: build.n + 1 });
  expect(feedbackOf(fresh)).toBe('The worktree for web was recreated.\n\nneeds tests\n');
  await secondChangesNothing(env, engine);
});

test('a paused ticket with a missing worktree stays paused, its ask answerable, and paused after the recreate', async () => {
  const env = await atStage('SHOP-1', 'build');
  await env.engine.pauseTicket('SHOP-1');
  const gone = await removeWeb(env);
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('paused');
  await secondChangesNothing(env, engine);
  const runs = env.repo.runsFor('SHOP-1').length;
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('paused');
  expect(env.repo.runsFor('SHOP-1')).toHaveLength(runs);
  // No agent started, yet the worktree list names the recreated checkout, not the one that was gone.
  const web = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'web')!;
  expect(web.path).not.toBe(gone.path);
  expect(readFileSync(join(ticketDir('SHOP-1'), 'worktrees.txt'), 'utf8')).toBe(env.repo.worktreesFor('SHOP-1').map(w => `${w.repo}: ${w.path}\n`).join(''));
  await engine.resumeTicket('SHOP-1'); // resume does the rest
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', n: runs + 1 });
});

test('cancel supersedes an open missing-worktree ask; move is refused while it is open', async () => {
  const env = await atStage('SHOP-1', 'build');
  await removeWeb(env);
  const engine = await reconciled(env);
  const ask = missingAsk(env.repo);
  const before = stateOf(env);
  await expect(engine.moveTicket('SHOP-1', 'build')).rejects.toMatchObject({
    code: 'bad_state', message: 'answer the missing worktree ask for SHOP-1 first',
  });
  await engine.idle();
  expect(stateOf(env)).toEqual(before); // nothing written, the ask still open
  await engine.cancelTicket('SHOP-1');
  await engine.idle();
  expect(env.repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'superseded' });
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  await secondChangesNothing(env, engine);
});

// ---- review round 1: delivery cut short (finding 2, ruling B) ----

/** At build, the agent's question answered by the human, the daemon dead before delivering it. */
async function answeredUndelivered(overrides: Record<string, unknown> = {}) {
  const env = await atStage('SHOP-1', 'build', undefined, overrides);
  const run = liveRun(env.repo);
  const ask = await env.engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  await env.engine.idle();
  env.repo.answerAsk(ask.id, 'jobs', null);
  env.repo.log({ ticket: 'SHOP-1', actor: 'human', action: 'ask.answer', reason: 'jobs' });
  return { ...env, run, ask };
}

const delivers = (repo: Repo, askId: number) => repo.logFor('SHOP-1').filter(e => e.action === 'ask.deliver' && e.reason === String(askId));

test('probe C: an answer logged as delivered whose prompt may not have gone out: back to work and nudged once, not prompted twice', async () => {
  const env = await answeredUndelivered();
  env.repo.markAsk(env.ask.id, 'delivered');
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(promptsTo(env.herdr, env.run.paneId!)).toEqual([NUDGE(env.run.id)]);
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.resume', 'recover.nudge']);
  await secondChangesNothing(env, engine);
});

test('an answer never delivered is delivered once on reconcile', async () => {
  const env = await answeredUndelivered();
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(promptsTo(env.herdr, env.run.paneId!)).toEqual([answered(env.repo, env.run, 'jobs')]);
  expect(delivers(env.repo, env.ask.id)).toHaveLength(1);
  await secondChangesNothing(env, engine);
});

test('an answer never delivered, with no slot, is deferred and delivered when a slot frees', async () => {
  const env = await answeredUndelivered({ limits: { max_active_tickets: 1 } });
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-2', title: 'T2', body: 'B' });
  await env.engine.startTicket('SHOP-2'); // takes the slot
  await env.engine.idle();
  expect(env.repo.getTicket('SHOP-2')!.state).toBe('active');
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('queued');
  expect(actions(env.repo)).toContain('ask.defer');
  expect(promptsTo(env.herdr, env.run.paneId!)).toEqual([]);
  await secondChangesNothing(env, engine);
  await engine.cancelTicket('SHOP-2');
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(promptsTo(env.herdr, env.run.paneId!)).toEqual([answered(env.repo, env.run, 'jobs')]);
});

test('an ask never stored: the ticket goes back to work with a nudge, or is parked without one when there is no slot', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.setTicketState('SHOP-1', 'waiting_human'); // raise died before storing its ask
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(promptsTo(env.herdr, run.paneId!)).toEqual([NUDGE(run.id)]);
  await secondChangesNothing(env, engine);
  teardown();

  const full = await atStage('SHOP-1', 'build', undefined, { limits: { max_active_tickets: 1 } });
  const parked = liveRun(full.repo);
  full.repo.setTicketState('SHOP-1', 'waiting_human');
  await full.engine.addTicket({ project: 'shop', key: 'SHOP-2', title: 'T2', body: 'B' });
  await full.engine.startTicket('SHOP-2');
  const second = await reconciled(full);
  expect(full.repo.getTicket('SHOP-1')!.state).toBe('queued');
  expect(promptsTo(full.herdr, parked.paneId!)).toEqual([]);
  expect(recoverEntries(full.repo).map(e => e.action)).toEqual(['recover.resume']);
  await secondChangesNothing(full, second);
});

test('a stop whose ask was never stored has the stopped-stage ask raised again', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.setTicketState('SHOP-1', 'waiting_human');
  env.repo.updateRun(run.id, { stops: 1, stopCause: 'timed out' });
  const engine = await reconciled(env);
  expect(openAsk(env.repo, 'SHOP-1')).toMatchObject({ runId: run.id, type: 'choice', title: 'build stopped: timed out', options: [...STOP_OPTIONS] });
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.reask']);
  await secondChangesNothing(env, engine);
  await answer(engine, env.repo, 'SHOP-1', 'more rounds');
  expect(promptsTo(env.herdr, run.paneId!).at(-1)).toContain('You have 3 more rounds.');
  await secondChangesNothing(env, engine);
});

test('a human stage held without its task ask has it raised again', async () => {
  const env = await atStage('SHOP-1', 'test');
  const run = env.repo.runsFor('SHOP-1').at(-1)!;
  const ask = openAsk(env.repo, 'SHOP-1');
  env.repo.answerAsk(ask.id, 'superseded', null); // as if never stored: no usable ask on the run
  const engine = await reconciled(env);
  expect(openAsk(env.repo, 'SHOP-1')).toMatchObject({ runId: run.id, type: 'task', title: 'test to do' });
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.gate']);
  await secondChangesNothing(env, engine);
});

test('deliver records deliveredAt before the prompt (ask.deliver once it went out), and logs ask.deliver before the restart when the pane is gone', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  const ask = await env.engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  env.herdr.failNext('prompt');
  await answer(env.engine, env.repo, 'SHOP-1', 'jobs');
  expect(actions(env.repo).slice(-3)).toEqual(['ask.answer', 'stage.fail', 'ask.raise']); // the prompt failed: it did not go out
  expect(env.repo.getAsk(ask.id)!.deliveredAt).not.toBeNull(); // at most once: a failed send is not tried again
  await secondChangesNothing(env, await reconciled(env));
  teardown();

  const gone = await atStage('SHOP-1', 'build');
  const r = liveRun(gone.repo);
  await gone.engine.raiseAsk({ runId: r.id }, { type: 'question', title: 'Which queue?' });
  gone.herdr.killPane(r.paneId!);
  await answer(gone.engine, gone.repo, 'SHOP-1', 'jobs');
  const tail = actions(gone.repo);
  const at = tail.lastIndexOf('ask.answer');
  expect(tail.slice(at + 1, at + 3)).toEqual(['ask.deliver', 'stage.restart']);
  expect(ask.id).toBeGreaterThan(0);
  await secondChangesNothing(gone, await reconciled(gone));
});

// ---- review round 1: gate answered, not applied (finding 3, ruling C) ----

test('probe D: a gate reject cut short is applied with its note, not asked again', async () => {
  const env = await atGate();
  const gate = openAsk(env.repo, 'SHOP-1');
  env.repo.answerAsk(gate.id, 'reject', 'redo the API part');
  env.repo.setTicketState('SHOP-1', 'active'); // died closing the pane
  const engine = await reconciled(env);
  expect(env.repo.openAsks()).toEqual([]);
  expect(stagesRun(env.repo).slice(-2)).toEqual(['spec rejected', 'spec working']);
  expect(feedbackOf(liveRun(env.repo))).toBe('redo the API part\n');
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.apply']);
  expect(applies(env.repo, gate.id)).toHaveLength(1);
  await secondChangesNothing(env, engine);
});

test('a gate approval cut short is applied: the stage passes and the ticket advances', async () => {
  const env = await atGate();
  const gate = openAsk(env.repo, 'SHOP-1');
  env.repo.answerAsk(gate.id, 'approve', null); // died before the ticket went active
  const engine = await reconciled(env);
  expect(stagesRun(env.repo).slice(-2)).toEqual(['spec passed', 'build working']);
  expect(applyEntries(env.repo)).toEqual([`ask ${gate.id}: approve`]);
  expect(applies(env.repo, gate.id)).toHaveLength(1);
  await secondChangesNothing(env, engine);
});

test('a human-stage fail cut short is applied: rejected to its onReject stage with the note', async () => {
  const env = await atStage('SHOP-1', 'test');
  const task = openAsk(env.repo, 'SHOP-1');
  env.repo.answerAsk(task.id, 'fail', 'checkout breaks');
  const engine = await reconciled(env);
  expect(stagesRun(env.repo).slice(-2)).toEqual(['test rejected', 'build working']);
  expect(feedbackOf(liveRun(env.repo))).toBe('checkout breaks\n');
  expect(applyEntries(env.repo)).toEqual([`ask ${task.id}: fail`]);
  expect(applies(env.repo, task.id)).toHaveLength(1);
  await secondChangesNothing(env, engine);
});

// ---- review round 1: feedback carried over (finding 4, ruling D) ----

test('a feedback.md its agent plants in its run directory is not read into the next run\'s feedback: the daemon reads its own copy', async () => {
  const env = await atStage('SHOP-1', 'review');
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'reject', summary: 'needs tests' });
  await env.engine.idle();
  const build = liveRun(env.repo);
  const secret = join(ticketDir('SHOP-1'), '..', '..', 'human.key'); // a file the daemon can read and no agent may
  writeFileSync(secret, 'the-human-key');
  symlinkSync(secret, join(runDirOf(build), 'feedback.md'));
  env.herdr.killPane(build.paneId!);
  await reconciled(env);
  const fresh = liveRun(env.repo);
  expect(fresh.n).toBe(build.n + 1);
  expect(feedbackOf(fresh)).toBe('The previous attempt was interrupted.\n\nneeds tests\n');
  expect(existsSync(join(runDirOf(fresh), 'feedback.md'))).toBe(false);
  expect(readFileSync(secret, 'utf8')).toBe('the-human-key');
});

test('an interrupted run passes on its own feedback after the interrupt sentence', async () => {
  const env = await atStage('SHOP-1', 'review');
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'reject', summary: 'needs tests' });
  await env.engine.idle();
  const build = liveRun(env.repo);
  env.herdr.killPane(build.paneId!);
  const engine = await reconciled(env);
  expect(feedbackOf(liveRun(env.repo))).toBe('The previous attempt was interrupted.\n\nneeds tests\n');
  await secondChangesNothing(env, engine);
});

test('an interrupted run passes on an answer it never got, now logged as delivered', async () => {
  const env = await answeredUndelivered();
  env.herdr.killPane(env.run.paneId!);
  const engine = await reconciled(env);
  const fresh = liveRun(env.repo);
  expect(fresh.n).toBe(env.run.n + 1);
  expect(feedbackOf(fresh)).toBe(`The previous attempt was interrupted.\n\n${answered(env.repo, env.run, 'jobs')}\n`);
  expect(delivers(env.repo, env.ask.id)).toHaveLength(1);
  await secondChangesNothing(env, engine);
});

test('pending feedback is used by a recovery start only when written for that stage; otherwise it is dropped', async () => {
  for (const [stage, used] of [['build', true], ['review', false]] as const) {
    const env = await endedAt('build', { state: 'interrupted' });
    const file = join(ticketDir('SHOP-1'), 'pending-feedback.md');
    writeFileSync(file, `stage: ${stage}\nfrom the reviewer`);
    const engine = await reconciled(env);
    const feedback = feedbackOf(liveRun(env.repo));
    expect(feedback.includes('from the reviewer')).toBe(used);
    expect(feedback.startsWith('The previous attempt was interrupted.')).toBe(true);
    expect(existsSync(file)).toBe(false);
    await secondChangesNothing(env, engine);
    teardown();
  }
});

// ---- review round 1: minors (ruling E) ----

test('an ask that cannot be handled is refused before anything is written', async () => {
  const env = await atStage('SHOP-1', 'build');
  await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  const stray = env.repo.insertAsk({ ticket: 'SHOP-1', runId: null, type: 'question', title: 'stray', body: '', options: [], kind: 'agent', subject: null });
  const log = env.repo.logFor('SHOP-1').length;
  await expect(env.engine.answerAsk(stray.id, { answer: 'x' })).rejects.toMatchObject({ code: 'bad_ask' });
  expect(env.repo.getAsk(stray.id)!.state).toBe('open');
  expect(env.repo.logFor('SHOP-1')).toHaveLength(log);
});

test('a finished ticket has its leftover panes closed, and a cancelled one its worktrees removed, once', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-2', title: 'T2', body: 'B' });
  await env.engine.startTicket('SHOP-2');
  await env.engine.idle();
  const other = env.repo.runsFor('SHOP-2').at(-1)!;
  env.repo.setTicketState('SHOP-1', 'done'); // died before closing its panes
  env.repo.setRunState(run.id, 'rejected');
  env.repo.setTicketState('SHOP-2', 'cancelled'); // died part way through the cancel
  const dirty = env.repo.worktreesFor('SHOP-2').find(w => w.repo === 'web')!;
  env.herdr.markDirty(dirty.workspaceId);
  const engine = await reconciled(env);
  for (const pane of [run.paneId, other.paneId]) expect(env.herdr.calls).toContainEqual({ method: 'closePane', args: [pane] });
  expect(env.repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['api', 'web']); // a done ticket keeps its worktrees
  expect(env.repo.worktreesFor('SHOP-2').map(w => w.repo)).toEqual(['web']); // dirty: kept
  expect(actions(env.repo, 'SHOP-2')).toContain('worktree.keep');
  await secondChangesNothing(env, engine);
});

// ---- review round 2: no agent while a worktree is missing (ruling F) ----

test('probe F: resume is refused while a worktree is missing; the ask stays answerable', async () => {
  const env = await atStage('SHOP-1', 'build');
  await removeWeb(env);
  const engine = await reconciled(env);
  await engine.pauseTicket('SHOP-1');
  const runs = stagesRun(env.repo);
  await expect(engine.resumeTicket('SHOP-1')).rejects.toMatchObject({ code: 'bad_state', message: 'answer the missing worktree ask for SHOP-1 first' });
  await engine.idle();
  expect(stagesRun(env.repo)).toEqual(runs); // no agent started
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('paused');
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('paused');
  await engine.resumeTicket('SHOP-1');
  await engine.idle();
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
  await secondChangesNothing(env, engine);
});

test('probe F2: with the first worktree missing, resume is refused, and after the recreate the agent starts in it', async () => {
  const env = await atStage('SHOP-1', 'build');
  await env.engine.pauseTicket('SHOP-1');
  const api = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!;
  await env.herdr.removeWorktree(api.workspaceId);
  const engine = await reconciled(env);
  await expect(engine.resumeTicket('SHOP-1')).rejects.toMatchObject({ code: 'bad_state' });
  expect(actions(env.repo)).not.toContain('stage.fail');
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  const recreated = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!;
  await engine.resumeTicket('SHOP-1');
  await engine.idle();
  expect(env.herdr.calls.filter(c => c.method === 'splitPane').at(-1)!.args).toEqual([recreated.rootPaneId]);
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
  await secondChangesNothing(env, engine);
});

test('a queued ticket with an open missing-worktree ask is not continued when a slot frees', async () => {
  const env = await atStage('SHOP-1', 'build', undefined, { limits: { max_active_tickets: 1 } });
  await removeWeb(env);
  const engine = await reconciled(env);
  env.repo.setTicketState('SHOP-1', 'queued'); // however it got there
  env.repo.queueTicket('SHOP-1');
  const runs = stagesRun(env.repo);
  await engine.tick(); // any operation ends with schedule()
  await engine.idle();
  expect(stagesRun(env.repo)).toEqual(runs);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(actions(env.repo).at(-1)).toBe('ticket.hold');
  await secondChangesNothing(env, engine);
});

test('a stage that would start an agent while a worktree is missing starts nothing; the recreate goes on from the store', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.insertAsk({ ticket: 'SHOP-1', runId: null, type: 'approve', title: 'worktree for web is missing', body: '', options: [], kind: 'missing_worktree', subject: 'web' });
  await env.engine.agentDone({ runId: run.id }, pass); // build passes; review would start
  await env.engine.idle();
  expect(stagesRun(env.repo).slice(-1)).toEqual(['build passed']);
  expect(env.repo.getTicket('SHOP-1')).toMatchObject({ state: 'waiting_human', stageId: 'build' });
  await answer(env.engine, env.repo, 'SHOP-1', 'approve');
  expect(stagesRun(env.repo).slice(-2)).toEqual(['build passed', 'review working']);
});

test('a missing-worktree ask can be answered on a failed ticket, which stays failed', async () => {
  const env = await atStage('SHOP-1', 'build');
  await removeWeb(env);
  const engine = await reconciled(env);
  env.repo.setTicketState('SHOP-1', 'failed');
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(env.repo.openAsks()).toEqual([]);
});

// ---- review round 2: the human's word is carried out, state first (ruling G) ----

/** At build with its stopped-stage ask answered `answer`; the daemon died before acting on it. */
async function stopAnswered(answer: string, round: number, paneClosed: boolean) {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { round, stops: 1, stopCause: 'no progress' });
  env.repo.setTicketState('SHOP-1', 'waiting_human');
  const ask = env.repo.insertAsk({ ticket: 'SHOP-1', runId: run.id, type: 'choice', title: 'build stopped: no progress', body: 'x', options: [...STOP_OPTIONS], kind: 'stopped_stage', subject: null });
  env.repo.answerAsk(ask.id, answer, null);
  env.repo.log({ ticket: 'SHOP-1', actor: 'human', action: 'ask.answer', reason: answer });
  if (paneClosed) env.herdr.killPane(run.paneId!);
  const runs = env.repo.runsFor('SHOP-1').length;
  const engine = await reconciled(env);
  expect(env.repo.runsFor('SHOP-1')).toHaveLength(runs); // nothing restarted
  expect(promptsTo(env.herdr, run.paneId!)).toEqual([]); // nobody nudged
  expect(env.repo.openAsks()).toEqual([]); // nothing asked again
  expect(recoverEntries(env.repo).map(e => `${e.action} ${e.reason}`)).toEqual([`recover.apply ask ${ask.id}: ${answer}`]);
  expect(applies(env.repo, ask.id)).toHaveLength(1);
  await secondChangesNothing(env, engine);
  return env;
}

test('probe E1: a stop answered cancel, cut short, pane there: the ticket is cancelled', async () => {
  const env = await stopAnswered('cancel', 3, false);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
});

test('probe E2: a stop answered cancel, cut short, pane closed, rounds left: cancelled, not restarted', async () => {
  const env = await stopAnswered('cancel', 1, true);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
});

test('probe E3: a stop answered take over, cut short, pane there: paused, not resumed', async () => {
  const env = await stopAnswered('take over', 3, false);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('paused');
});

test('probe E4: a stop answered cancel, cut short, pane closed, no rounds left: cancelled, not asked again', async () => {
  const env = await stopAnswered('cancel', 3, true);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
});

test('cancel writes its state before any cleanup; one cut short in the cleanup is only tidied on the next start', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  const states: string[] = [];
  const close = env.herdr.closePane.bind(env.herdr);
  env.herdr.closePane = async (paneId: string) => {
    states.push(env.repo.getTicket('SHOP-1')!.state);
    return close(paneId);
  };
  await env.engine.cancelTicket('SHOP-1');
  expect(states).toEqual(['cancelled']);
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  teardown();

  // The daemon died right after the store writes of a cancel: run ended, ticket cancelled, nothing cleaned.
  const cut = await atStage('SHOP-1', 'build');
  const r = liveRun(cut.repo);
  cut.repo.setRunState(r.id, 'interrupted', { endedAt: 0 });
  cut.repo.setTicketState('SHOP-1', 'cancelled');
  cut.repo.log({ ticket: 'SHOP-1', actor: 'human', action: 'ticket.cancel' });
  const runs = stagesRun(cut.repo);
  const engine = await reconciled(cut);
  expect(stagesRun(cut.repo)).toEqual(runs);
  expect(cut.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  expect(cut.herdr.calls).toContainEqual({ method: 'closePane', args: [r.paneId] });
  expect(cut.repo.worktreesFor('SHOP-1')).toEqual([]);
  expect(recoverEntries(cut.repo).map(e => e.action)).toEqual(['recover.close', 'recover.remove', 'recover.remove']);
  await secondChangesNothing(cut, engine);
});

test('a missing-worktree approve cut short is carried out on the next start, not asked again', async () => {
  const env = await atStage('SHOP-1', 'build');
  const web = await removeWeb(env);
  await reconciled(env);
  const ask = missingAsk(env.repo);
  env.repo.answerAsk(ask.id, 'approve', null); // the daemon died before recreating it
  env.repo.log({ ticket: 'SHOP-1', actor: 'human', action: 'ask.answer', reason: 'approve' });
  const engine = await reconciled(env);
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.herdr.calls.filter(c => c.method === 'createWorktree').at(-1)!.args).toEqual([env.repo.getTicket('SHOP-1')!.config!.repos.web, web.branch, 'SHOP-1 web']);
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
  expect(feedbackOf(liveRun(env.repo))).toContain('The worktree for web was recreated.');
  expect(applyEntries(env.repo)).toEqual([`ask ${ask.id}: approve`]);
  expect(applies(env.repo, ask.id)).toHaveLength(1);
  await secondChangesNothing(env, engine);
});

test('a missing-worktree reject cut short is carried out on the next start: the ticket is cancelled', async () => {
  const env = await atStage('SHOP-1', 'build');
  await removeWeb(env);
  await reconciled(env);
  const ask = missingAsk(env.repo);
  env.repo.answerAsk(ask.id, 'reject', null);
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  expect(env.repo.openAsks()).toEqual([]);
  expect(applyEntries(env.repo)).toEqual([`ask ${ask.id}: reject`]);
  expect(applies(env.repo, ask.id)).toHaveLength(1);
  await secondChangesNothing(env, engine);
});

// ---- review round 2: minors (ruling H) ----

test('pending feedback is gone before the launch is awaited, so a crash cannot pass it on twice', async () => {
  const env = await atStage('A', 'test', undefined, { limits: { max_active_tickets: 2 } });
  for (const key of ['B', 'C']) {
    await env.engine.addTicket({ project: 'shop', key, title: key, body: 'B' });
    await env.engine.startTicket(key);
  }
  await answer(env.engine, env.repo, 'A', 'fail', 'checkout breaks'); // parked at build with pending feedback
  const file = join(ticketDir('A'), 'pending-feedback.md');
  expect(existsSync(file)).toBe(true);
  const seen: boolean[] = [];
  const split = env.herdr.splitPane.bind(env.herdr);
  env.herdr.splitPane = async (paneId: string) => {
    seen.push(existsSync(file));
    return split(paneId);
  };
  await env.engine.raiseAsk({ runId: env.repo.runsFor('B').at(-1)!.id }, { type: 'question', title: 'q' }); // frees a slot
  await env.engine.idle();
  expect(seen).toEqual([false]);
  expect(feedbackOf(env.repo.runsFor('A').at(-1)!)).toBe('checkout breaks\n');
});

test('tidying an ended ticket leaves alone a pane id that now belongs to another workspace', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.setRunState(run.id, 'rejected');
  env.repo.setTicketState('SHOP-1', 'done');
  const snapshot = env.herdr.snapshot.bind(env.herdr);
  env.herdr.snapshot = async () => (await snapshot()).map(p => (p.paneId === run.paneId ? { ...p, workspaceId: 'w-someone-else' } : p));
  const engine = await reconciled(env);
  expect(env.herdr.calls.some(c => c.method === 'closePane' && c.args[0] === run.paneId)).toBe(false);
  expect(recoverEntries(env.repo)).toEqual([]);
  await secondChangesNothing(env, engine);
});

test('a human-stage pass cut short is applied: the stage passes and the ticket advances', async () => {
  const env = await atStage('SHOP-1', 'test');
  const task = openAsk(env.repo, 'SHOP-1');
  env.repo.answerAsk(task.id, 'pass', null);
  const engine = await reconciled(env);
  expect(stagesRun(env.repo).slice(-2)).toEqual(['test passed', 'pr working']);
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.apply']);
  expect(applies(env.repo, task.id)).toHaveLength(1);
  await secondChangesNothing(env, engine);
});

test('a recover.stop whose ask was never stored ends with exactly one stopped-stage ask after two starts', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { round: 3 });
  env.herdr.killPane(run.paneId!);
  env.repo.setTicketState('SHOP-1', 'waiting_human');
  env.repo.updateRun(run.id, { stops: 1, stopCause: 'interrupted' });
  env.repo.log({ ticket: 'SHOP-1', actor: 'daemon', action: 'recover.stop', reason: 'gone' });
  await reconciled(env);
  const engine = await reconciled(env);
  expect(env.repo.openAsks()).toEqual([expect.objectContaining({ runId: run.id, title: 'build stopped: interrupted', options: [...STOP_OPTIONS] })]);
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.stop', 'recover.reask']);
  await secondChangesNothing(env, engine);
  await answer(engine, env.repo, 'SHOP-1', 'more rounds'); // the pane is gone: the stage starts again
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', n: run.n + 1 });
});

// ---- review round 3: move waits for the worktree; failed tickets are asked too (rulings I, J) ----

/** Moving is refused while `repoName`'s worktree is asked about; after approving it the move works. */
async function moveRefusedThenWorks(repoName: string) {
  const env = await atStage('SHOP-1', 'build');
  const wt = env.repo.worktreesFor('SHOP-1').find(w => w.repo === repoName)!;
  await env.herdr.removeWorktree(wt.workspaceId);
  const engine = await reconciled(env);
  const ask = missingAsk(env.repo);
  const runs = stagesRun(env.repo);
  await expect(engine.moveTicket('SHOP-1', 'build')).rejects.toMatchObject({
    code: 'bad_state', message: 'answer the missing worktree ask for SHOP-1 first',
  });
  await engine.idle();
  expect(stagesRun(env.repo)).toEqual(runs); // no agent started
  expect(actions(env.repo)).not.toContain('stage.fail');
  expect(env.repo.getAsk(ask.id)!.state).toBe('open');
  await secondChangesNothing(env, engine);
  await engine.answerAsk(ask.id, { answer: 'approve' }); // still answerable
  await engine.idle();
  await engine.moveTicket('SHOP-1', 'review');
  await engine.idle();
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'review', state: 'working' });
  await secondChangesNothing(env, engine);
  return env;
}

test('probe P1a: move with web missing is refused until the worktree is recreated', () => moveRefusedThenWorks('web'));

test('probe P1b: move with api (the first repo) missing is refused, nothing fails', async () => {
  const env = await moveRefusedThenWorks('api');
  const api = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!;
  expect(env.herdr.calls.filter(c => c.method === 'splitPane').at(-1)!.args).toEqual([api.rootPaneId]);
});

test('probe P1c: with api missing, restarts and repeated moves never fail the ticket or lose the ask', async () => {
  const env = await atStage('SHOP-1', 'build');
  const api = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!;
  await env.herdr.removeWorktree(api.workspaceId);
  let engine = await reconciled(env);
  for (let i = 0; i < 2; i++) {
    await expect(engine.moveTicket('SHOP-1', 'build')).rejects.toMatchObject({ code: 'bad_state' });
    engine = await reconciled(env);
    expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
    expect(env.repo.openAsks().map(a => a.title)).toEqual(['worktree for api is missing']);
  }
  await secondChangesNothing(env, engine);
});

test('a failed ticket whose worktree vanished gets the ask, stays failed, and can be moved after the recreate', async () => {
  const env = await atStage('SHOP-1', 'build');
  const api = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!;
  await env.herdr.removeWorktree(api.workspaceId);
  env.repo.setRunState(liveRun(env.repo).id, 'failed', { endedAt: 0 });
  env.repo.setTicketState('SHOP-1', 'failed'); // it failed because the worktree vanished
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(missingAsk(env.repo).title).toBe('worktree for api is missing');
  await secondChangesNothing(env, engine);
  await engine.answerAsk(missingAsk(env.repo).id, { answer: 'approve' });
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('failed');
  await engine.moveTicket('SHOP-1', 'build');
  await engine.idle();
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
  await secondChangesNothing(env, engine);
});

// ---- review round 3: stored answers are matched to the right stop and the right ask (minors) ----

test('probe P2: a take over carried out, resumed, then a new stop with no ask: the new stop is asked, not paused again', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.setTicketState('SHOP-1', 'waiting_human');
  env.repo.updateRun(run.id, { stops: 1, stopCause: 'no progress' });
  const first = env.repo.insertAsk({ ticket: 'SHOP-1', runId: run.id, type: 'choice', title: 'build stopped: no progress', body: 'x', options: [...STOP_OPTIONS], kind: 'stopped_stage', subject: null });
  await env.engine.answerAsk(first.id, { answer: 'take over' });
  await env.engine.resumeTicket('SHOP-1');
  await env.engine.idle();
  env.repo.setTicketState('SHOP-1', 'waiting_human'); // the same run stops again; died before its ask
  env.repo.updateRun(run.id, { stops: 2, stopCause: 'timed out' });
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  expect(openAsk(env.repo, 'SHOP-1')).toMatchObject({ runId: run.id, title: 'build stopped: timed out' });
  expect(recoverEntries(env.repo).map(e => e.action)).toEqual(['recover.reask']);
  await secondChangesNothing(env, engine);
});

test('probe P3: a stop answered cancel, cut short after its run ended: cancelled, not restarted', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.setTicketState('SHOP-1', 'waiting_human');
  env.repo.updateRun(run.id, { stops: 1, stopCause: 'no progress' });
  const ask = env.repo.insertAsk({ ticket: 'SHOP-1', runId: run.id, type: 'choice', title: 'build stopped: no progress', body: 'x', options: [...STOP_OPTIONS], kind: 'stopped_stage', subject: null });
  env.repo.answerAsk(ask.id, 'cancel', null);
  env.repo.setRunState(run.id, 'interrupted', { endedAt: 0 }); // the cancel ended the run, then died
  const runs = stagesRun(env.repo);
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  expect(stagesRun(env.repo)).toEqual(runs);
  expect(recoverEntries(env.repo).map(e => `${e.action} ${e.reason}`)[0]).toBe(`recover.apply ask ${ask.id}: cancel`);
  await secondChangesNothing(env, engine);
});

test('probe P4: a failed ticket\'s reject cut short is carried out, and the ticket cannot be moved before it is', async () => {
  const env = await atStage('SHOP-1', 'build');
  await removeWeb(env);
  await reconciled(env);
  env.repo.setTicketState('SHOP-1', 'failed');
  env.repo.answerAsk(missingAsk(env.repo).id, 'reject', null); // died before the cancel
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  await secondChangesNothing(env, engine);
  teardown();

  // The same reject cut short, but the next start cannot read herdr (ruling M): the ticket cannot be
  // moved out of `failed` before the reject is carried out, which the first tick that reads herdr does.
  const cut = await atStage('SHOP-1', 'build');
  await removeWeb(cut);
  await reconciled(cut);
  cut.repo.setTicketState('SHOP-1', 'failed');
  const ask = missingAsk(cut.repo);
  cut.repo.answerAsk(ask.id, 'reject', null); // died before the cancel
  const next = await unreconciled(cut);
  const runs = stagesRun(cut.repo);
  await expect(next.moveTicket('SHOP-1', 'build')).rejects.toMatchObject(NOT_STARTED);
  await next.idle();
  expect(cut.repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(stagesRun(cut.repo)).toEqual(runs);
  await next.tick();
  await next.idle();
  expect(cut.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  expect(stagesRun(cut.repo)).toEqual(runs);
  expect(applyEntries(cut.repo)).toEqual([`ask ${ask.id}: reject`]);
  expect(applies(cut.repo, ask.id)).toHaveLength(1);
  await secondChangesNothing(cut, next);
});

// ---- review round 4: answers are recorded as carried out (ruling K) ----

/** At build, stopped for no progress: the stopped-stage ask is open and the ticket waits on the human. */
async function stopped() {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.setTicketState('SHOP-1', 'waiting_human');
  env.repo.updateRun(run.id, { stops: 1, stopCause: 'no progress' });
  const ask = env.repo.insertAsk({ ticket: 'SHOP-1', runId: run.id, type: 'choice', title: 'build stopped: no progress', body: 'x', options: [...STOP_OPTIONS], kind: 'stopped_stage', subject: null });
  return { ...env, run, ask };
}

/** Each kind of ask the daemon raises, answered through the engine, so that the answer is carried out. */
const carriedOut: Record<string, () => Promise<Env & { askId: number }>> = {
  'a gate approve': async () => {
    const env = await atGate();
    const askId = openAsk(env.repo, 'SHOP-1').id;
    await answer(env.engine, env.repo, 'SHOP-1', 'approve');
    return { ...env, askId };
  },
  'a human-stage pass': async () => {
    const env = await atStage('SHOP-1', 'test');
    const askId = openAsk(env.repo, 'SHOP-1').id;
    await answer(env.engine, env.repo, 'SHOP-1', 'pass');
    return { ...env, askId };
  },
  'a stop answered take over': async () => {
    const env = await stopped();
    await answer(env.engine, env.repo, 'SHOP-1', 'take over');
    return { ...env, askId: env.ask.id };
  },
  'a stop answered cancel': async () => {
    const env = await stopped();
    await answer(env.engine, env.repo, 'SHOP-1', 'cancel');
    return { ...env, askId: env.ask.id };
  },
  'a missing-worktree approve': async () => {
    const env = await webGone();
    const engine = await reconciled(env);
    const askId = missingAsk(env.repo).id;
    await answer(engine, env.repo, 'SHOP-1', 'approve');
    return { ...env, engine, askId };
  },
  'a missing-worktree reject': async () => {
    const env = await webGone();
    const engine = await reconciled(env);
    const askId = missingAsk(env.repo).id;
    await answer(engine, env.repo, 'SHOP-1', 'reject');
    return { ...env, engine, askId };
  },
};

for (const [what, setup] of Object.entries(carriedOut)) {
  test(`${what} that was carried out is recorded once and never applied again, whatever the human does next`, async () => {
    const env = await setup();
    expect(applies(env.repo, env.askId)).toHaveLength(1);
    const restart = async (state: TicketState) => {
      const engine = await reconciled(env);
      expect(env.repo.getTicket('SHOP-1')!.state).toBe(state);
      expect(applyEntries(env.repo)).toEqual([]);
      expect(applies(env.repo, env.askId)).toHaveLength(1);
      await secondChangesNothing(env, engine);
      return engine;
    };
    const state = env.repo.getTicket('SHOP-1')!.state;
    let engine = await restart(state);
    if (state === 'cancelled') return; // nothing the human can do next
    if (state !== 'paused') await engine.pauseTicket('SHOP-1');
    engine = await restart('paused');
    await engine.resumeTicket('SHOP-1');
    await engine.idle();
    engine = await restart('active');
    await engine.moveTicket('SHOP-1', 'build');
    await engine.idle();
    await restart('active');
  });

  test(`${what} carried out whose ask.apply was not written yet: only ask.apply is logged`, async () => {
    const env = await setup();
    await env.engine.idle();
    const withoutApply = () => {
      const state = stateOf(env, true);
      return { ...state, log: state.log.filter(l => !l.startsWith('daemon ask.apply ')) };
    };
    const before = withoutApply();
    // The store as the daemon leaves it when it dies between the state write and its `ask.apply`,
    // which is also how a store written before `ask.apply` existed looks.
    const { db } = env.repo as unknown as { db: { query(sql: string): { run(): void } } };
    db.query(`DELETE FROM log WHERE action = 'ask.apply'`).run();
    db.query('UPDATE asks SET applied_at = NULL').run();
    const engine = await reconciled(env);
    expect(withoutApply()).toEqual(before);
    // A gate's or human stage's ask whose stage was followed by another run is no longer looked at:
    // only the latest run can hold an answer not carried out (the next test is the gate's own window).
    const followed = what === 'a gate approve' || what === 'a human-stage pass';
    expect(applies(env.repo, env.askId)).toHaveLength(followed ? 0 : 1);
    expect(applyEntries(env.repo)).toEqual([]);
    await secondChangesNothing(env, engine);
  });
}

test('a human-stage pass recorded without its ask.apply is recorded, and the ticket goes on from the pass', async () => {
  const env = await atStage('SHOP-1', 'test');
  const run = env.repo.runsFor('SHOP-1').at(-1)!;
  const task = openAsk(env.repo, 'SHOP-1');
  env.repo.answerAsk(task.id, 'pass', null);
  env.repo.setTicketState('SHOP-1', 'active');
  env.repo.setRunState(run.id, 'passed', { endedAt: 0 }); // died before `ask.apply`
  const engine = await reconciled(env);
  expect(applies(env.repo, task.id)).toHaveLength(1);
  expect(recoverEntries(env.repo).map(e => `${e.action} ${e.reason}`)).toEqual(['recover.advance test passed']);
  expect(stagesRun(env.repo).slice(-2)).toEqual(['test passed', 'pr working']);
  await secondChangesNothing(env, engine);
});

test('a gate approval whose pass was recorded without its ask.apply is recorded, and the ticket goes on from the pass', async () => {
  const env = await atGate();
  const gate = openAsk(env.repo, 'SHOP-1');
  env.repo.answerAsk(gate.id, 'approve', null);
  env.repo.setTicketState('SHOP-1', 'active');
  env.repo.setRunState(env.run.id, 'passed', { endedAt: 0 }); // died before `ask.apply`
  const engine = await reconciled(env);
  expect(applies(env.repo, gate.id)).toHaveLength(1);
  expect(recoverEntries(env.repo).map(e => `${e.action} ${e.reason}`)).toEqual(['recover.advance spec passed']);
  expect(actions(env.repo).filter(a => a === 'stage.pass')).toHaveLength(1); // intake's: spec is not passed again
  expect(stagesRun(env.repo).slice(-2)).toEqual(['spec passed', 'build working']);
  await secondChangesNothing(env, engine);
});

test('a gate reject whose reject was recorded without its ask.apply is recorded, and the stage starts again with the note', async () => {
  const env = await atGate();
  const gate = openAsk(env.repo, 'SHOP-1');
  env.repo.answerAsk(gate.id, 'reject', 'redo the API part');
  env.repo.setTicketState('SHOP-1', 'active');
  env.repo.setRunState(env.run.id, 'rejected', { summary: 'redo the API part', endedAt: 0 }); // died before `ask.apply`
  const engine = await reconciled(env);
  expect(applies(env.repo, gate.id)).toHaveLength(1);
  expect(applyEntries(env.repo)).toEqual([]); // nothing left to carry out
  expect(actions(env.repo).filter(a => a === 'stage.reject')).toHaveLength(0); // spec is not rejected again
  expect(stagesRun(env.repo).slice(-2)).toEqual(['spec rejected', 'spec working']);
  expect(feedbackOf(liveRun(env.repo))).toBe('redo the API part\n');
  await secondChangesNothing(env, engine);
});

test('a human-stage fail whose reject was recorded without its ask.apply is recorded, and the ticket goes on from the reject', async () => {
  const env = await atStage('SHOP-1', 'test');
  const run = env.repo.runsFor('SHOP-1').at(-1)!;
  const task = openAsk(env.repo, 'SHOP-1');
  env.repo.answerAsk(task.id, 'fail', 'checkout breaks');
  env.repo.setTicketState('SHOP-1', 'active');
  env.repo.setRunState(run.id, 'rejected', { summary: 'checkout breaks', endedAt: 0 }); // died before `ask.apply`
  const engine = await reconciled(env);
  expect(applies(env.repo, task.id)).toHaveLength(1);
  expect(applyEntries(env.repo)).toEqual([]);
  expect(recoverEntries(env.repo).map(e => `${e.action} ${e.reason}`)).toEqual(['recover.advance test rejected to build']);
  expect(stagesRun(env.repo).slice(-2)).toEqual(['test rejected', 'build working']);
  expect(feedbackOf(liveRun(env.repo))).toBe('checkout breaks\n');
  await secondChangesNothing(env, engine);
});

test('an agent\'s own approve ask, answered and deferred, is never taken for a gate ask once its run has ended', async () => {
  const env = await atStage('SHOP-1', 'spec'); // spec has a gate, which this run never reached
  const run = liveRun(env.repo);
  const ask = await env.engine.raiseAsk({ runId: run.id }, { type: 'approve', title: 'May I change the schema?' });
  env.repo.answerAsk(ask.id, 'approve', null);
  env.repo.log({ ticket: 'SHOP-1', actor: 'human', action: 'ask.answer', reason: 'approve' });
  env.repo.markAsk(ask.id, 'deferred');
  env.repo.setTicketState('SHOP-1', 'queued'); // no slot: the answer waits
  await env.engine.cancelTicket('SHOP-1');
  await env.engine.idle();
  const engine = await reconciled(env);
  expect(applies(env.repo, ask.id)).toHaveLength(0);
  await secondChangesNothing(env, engine);
  expect(applies(env.repo, ask.id)).toHaveLength(0);
});

test('a worktree kept dirty by the intake prune is not taken for one kept at cancel: recovery removes it once it is clean', async () => {
  const env = await atStage('SHOP-1', 'intake');
  const web = env.repo.worktreesFor('SHOP-1').find(w => w.repo === 'web')!;
  env.herdr.markDirty(web.workspaceId);
  const run = liveRun(env.repo);
  writeFileSync(`${runDirOf(run)}/repos.json`, '["api"]');
  await env.engine.agentDone({ runId: run.id }, pass);
  await env.engine.idle();
  expect(actions(env.repo)).toContain('worktree.prune_keep');
  expect(env.repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['api', 'web']);
  env.herdr.markDirty(web.workspaceId, false); // the human cleaned it up
  await env.engine.idle();
  env.repo.setRunState(liveRun(env.repo).id, 'interrupted', { endedAt: 0 });
  env.repo.setTicketState('SHOP-1', 'cancelled'); // died before the cancel's cleanup
  const engine = await reconciled(env);
  expect(env.repo.worktreesFor('SHOP-1')).toEqual([]);
  await secondChangesNothing(env, engine);
});

test('a worktree recreated on approval that goes missing again is asked about again, not recreated', async () => {
  const env = await carriedOut['a missing-worktree approve']!();
  const before = creates(env.herdr);
  await removeWeb(env);
  const engine = await reconciled(env);
  expect(creates(env.herdr)).toBe(before);
  expect(missingAsk(env.repo)).toMatchObject({ title: 'worktree for web is missing' });
  expect(missingAsk(env.repo).id).not.toBe(env.askId);
  expect(applyEntries(env.repo)).toEqual([]);
  await secondChangesNothing(env, engine);
});

/** `stopped`, answered `take over` (carried out: paused), then moved to build while the project has no agent slot, then web vanishes. */
async function takenOverMovedWebGone() {
  const env = await stopped();
  await answer(env.engine, env.repo, 'SHOP-1', 'take over');
  const { config } = env.repo.getTicket('SHOP-1')!;
  env.repo.updateTicket('SHOP-1', { config: { ...config!, limits: { ...config!.limits, maxAgents: 0 } } });
  await env.engine.moveTicket('SHOP-1', 'build'); // ends the old run; the stage parks: queued, no new run
  await env.engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('queued');
  expect(stagesRun(env.repo).at(-1)).toBe('build interrupted');
  await removeWeb(env);
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  return { ...env, engine };
}

test('probe S1: a take over carried out, then moved, is not applied again when a missing worktree is approved', async () => {
  const env = await takenOverMovedWebGone();
  await answer(env.engine, env.repo, 'SHOP-1', 'approve');
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('queued'); // parked at build again, not paused
  expect(applyEntries(env.repo)).toEqual([]);
  expect(actions(env.repo).filter(a => a === 'ticket.takeover' || a === 'ticket.pause')).toHaveLength(1); // the take over, never again
  await secondChangesNothing(env, env.engine);
});

test('probe S1b: the same, the approve cut short and carried out by recovery', async () => {
  const env = await takenOverMovedWebGone();
  const ask = missingAsk(env.repo);
  env.repo.answerAsk(ask.id, 'approve', null); // died before recreating it
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('queued');
  expect(applyEntries(env.repo)).toEqual([`ask ${ask.id}: approve`]);
  expect(actions(env.repo).filter(a => a === 'ticket.takeover' || a === 'ticket.pause')).toHaveLength(1); // the take over, never again
  await secondChangesNothing(env, engine);
});

// ---- review round 4: a recreate that fails is over (ruling L) ----

test('probe S3: a failed recreate is not retried: the worktree is asked about again and move stays refused', async () => {
  const env = await webGone();
  const engine = await reconciled(env);
  const first = missingAsk(env.repo);
  env.herdr.failNext('createWorktree');
  await expect(engine.answerAsk(first.id, { answer: 'approve' })).rejects.toMatchObject({ code: 'herdr_failed' });
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(applies(env.repo, first.id)).toHaveLength(1);
  const again = missingAsk(env.repo);
  expect(again).toMatchObject({ title: 'worktree for web is missing', state: 'open' });
  expect(again.id).not.toBe(first.id);
  expect(actions(env.repo).at(-1)).toBe('recover.ask');
  expect(env.repo.logFor('SHOP-1').at(-1)!.reason).toBe(`${again.id}:web`);
  await expect(engine.moveTicket('SHOP-1', 'build')).rejects.toMatchObject(WORKTREE_FIRST); // no agent while it is missing
  await engine.idle();
  const attempts = creates(env.herdr);
  await secondChangesNothing(env, engine);
  expect(creates(env.herdr)).toBe(attempts); // no retry on any reconcile
  expect(applyEntries(env.repo)).toEqual([]);

  await engine.answerAsk(again.id, { answer: 'approve' }); // herdr works again
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('failed'); // move is the way out of failed
  expect(env.repo.openAsks().map(a => a.kind)).toEqual(['failed']);
  await engine.moveTicket('SHOP-1', 'build');
  await engine.idle();
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
  await secondChangesNothing(env, engine);
});

test('a recreate that fails when recovery carries a stored approve out is over too', async () => {
  const env = await webGone();
  await reconciled(env);
  const first = missingAsk(env.repo);
  env.repo.answerAsk(first.id, 'approve', null); // died before recreating it
  env.herdr.failNext('createWorktree');
  const engine = await reconciled(env);
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('failed');
  expect(applies(env.repo, first.id)).toHaveLength(1);
  expect(missingAsk(env.repo).id).not.toBe(first.id);
  expect(actions(env.repo).slice(-7)).toEqual(['recover.apply', 'ask.apply', 'ticket.fail', 'ask.raise', 'ask.raise', 'recover.ask', 'recover.error']);
  const attempts = creates(env.herdr);
  await secondChangesNothing(env, engine);
  expect(creates(env.herdr)).toBe(attempts);
  expect(applyEntries(env.repo)).toEqual([`ask ${first.id}: approve`]);
});

// ---- review round 4: a reconcile that could not read herdr is retried, and nothing starts before it (ruling M) ----

test('probe S2: a reject cut short, then a start that cannot read herdr: move is refused, and the first tick that reads herdr cancels', async () => {
  const env = await webGone();
  await reconciled(env);
  const ask = missingAsk(env.repo);
  env.repo.answerAsk(ask.id, 'reject', null); // died before the cancel
  const engine = await unreconciled(env);
  const before = stateOf(env);
  await expect(engine.moveTicket('SHOP-1', 'build')).rejects.toMatchObject(NOT_STARTED);
  await engine.idle();
  expect(stateOf(env)).toEqual(before);
  await engine.tick();
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('cancelled');
  expect(applyEntries(env.repo)).toEqual([`ask ${ask.id}: reject`]);
  expect(applies(env.repo, ask.id)).toHaveLength(1);
  await secondChangesNothing(env, engine);
});

test('until herdr was read, start, resume and move are refused, pause and cancel are not, and every tick tries again', async () => {
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  for (const key of ['SHOP-2', 'SHOP-3']) await env.engine.addTicket({ project: 'shop', key, title: key, body: 'B' });
  const engine = await unreconciled(env);
  await engine.pauseTicket('SHOP-1');
  await engine.cancelTicket('SHOP-3');
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('paused');
  expect(env.repo.getTicket('SHOP-3')!.state).toBe('cancelled');
  const refused = async () => {
    const before = stateOf(env);
    await expect(engine.startTicket('SHOP-2')).rejects.toMatchObject(NOT_STARTED);
    await expect(engine.resumeTicket('SHOP-1')).rejects.toMatchObject(NOT_STARTED);
    await expect(engine.moveTicket('SHOP-1', 'review')).rejects.toMatchObject(NOT_STARTED);
    await engine.idle();
    expect(stateOf(env)).toEqual(before);
  };
  await refused();
  const snapshots = () => env.herdr.calls.filter(c => c.method === 'snapshot').length;
  const tried = snapshots();
  env.herdr.failNext('snapshot');
  await engine.tick(); // tries again, and fails again
  await engine.idle();
  expect(snapshots()).toBeGreaterThan(tried);
  await refused();
  await engine.tick(); // reads herdr: reconciled
  await engine.idle();
  // Logged when the engine could not start, not on every retry.
  expect(env.repo.logFor(null).filter(e => e.action === 'recover.error')).toHaveLength(1);
  await engine.tick(); // reconciled once: not again
  await engine.idle();
  expect(promptsTo(env.herdr, run.paneId!)).toEqual([]); // paused: not nudged
  await engine.startTicket('SHOP-2');
  await engine.resumeTicket('SHOP-1');
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(env.repo.getTicket('SHOP-2')!.state).toBe('active');
  await engine.moveTicket('SHOP-1', 'review');
  await engine.idle();
  expect(env.repo.runsFor('SHOP-1').at(-1)).toMatchObject({ stageId: 'review', state: 'working' });
  await secondChangesNothing(env, engine);
});

test('until herdr was read, a queued ticket is not continued', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  const t = env.repo.getTicket('SHOP-1')!;
  await env.engine.startTicket('SHOP-1');
  env.repo.setTicketState('SHOP-1', 'queued', { stageId: t.stageId }); // as before its first run: the daemon died right after `ticket start`
  (env.repo as unknown as { db: { query(sql: string): { run(): void } } }).db.query('DELETE FROM stage_runs').run();
  const launches = () => env.herdr.calls.filter(c => c.method === 'splitPane' || c.method === 'createWorktree').length;
  const launched = launches();
  const engine = await unreconciled(env);
  await engine.herdrChanged(); // any operation ends with the scheduler
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('queued');
  expect(launches()).toBe(launched);
  await engine.tick();
  await engine.idle();
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(stagesRun(env.repo)).toEqual(['intake working']);
  await secondChangesNothing(env, engine);
});

test('until herdr was read, an answer that would start an agent parks the ticket; it goes on with its feedback once herdr is read', async () => {
  // A gate reject: the stage would start again with the note.
  const env = await atGate();
  const gate = openAsk(env.repo, 'SHOP-1');
  const engine = await unreconciled(env);
  const splits = () => env.herdr.calls.filter(c => c.method === 'splitPane').length;
  const before = splits();
  await answer(engine, env.repo, 'SHOP-1', 'reject', 'redo the API part');
  await engine.herdrChanged();
  await engine.idle();
  expect(splits()).toBe(before); // no agent started
  expect(stagesRun(env.repo).at(-1)).toBe('spec rejected');
  expect(env.repo.getTicket('SHOP-1')).toMatchObject({ state: 'queued', stageId: 'spec' });
  expect(applies(env.repo, gate.id)).toHaveLength(1);
  await engine.tick();
  await engine.idle();
  expect(stagesRun(env.repo).slice(-2)).toEqual(['spec rejected', 'spec working']);
  expect(feedbackOf(liveRun(env.repo))).toBe('redo the API part\n');
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(applyEntries(env.repo)).toEqual([]);
  await secondChangesNothing(env, engine);
  teardown();

  // `more rounds` for a run whose pane is gone: the stage would start again with the delivery text.
  // Until herdr was read nothing is known about the pane: the answer is deferred, not delivered.
  const gone = await stopped();
  gone.herdr.killPane(gone.run.paneId!);
  const next = await unreconciled(gone);
  await answer(next, gone.repo, 'SHOP-1', 'more rounds');
  expect(stagesRun(gone.repo).at(-1)).toBe('build working');
  expect(gone.repo.getTicket('SHOP-1')).toMatchObject({ state: 'queued', stageId: 'build' });
  expect(actions(gone.repo).slice(-2)).toEqual(['ask.defer', 'ticket.queue']);
  expect(delivers(gone.repo, gone.ask.id)).toHaveLength(0);
  await next.tick();
  await next.idle();
  expect(liveRun(gone.repo)).toMatchObject({ stageId: 'build', n: gone.run.n + 1, state: 'working' });
  expect(feedbackOf(liveRun(gone.repo))).toContain('You have 3 more rounds.');
  expect(delivers(gone.repo, gone.ask.id)).toHaveLength(1);
  await secondChangesNothing(gone, next);
});

test('a more-rounds answer whose note cannot be written while restarting is not spent: it is delivered once the note can be', async () => {
  const env = await atStage('SHOP-1', 'build', checks(['fail:same', 'fail:same']));
  const run = liveRun(env.repo);
  for (let i = 0; i < 2; i++) {
    await env.engine.agentDone({ runId: run.id }, pass);
    await env.engine.idle();
  }
  const stop = openAsk(env.repo, 'SHOP-1');
  expect(stop).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: no progress' });
  env.repo.answerAsk(stop.id, 'more rounds', null); // recorded; the daemon died before it was delivered
  env.herdr.killPane(run.paneId!);
  const notes = join(ticketDir('SHOP-1'), 'notes');
  rmSync(notes, { recursive: true });
  writeFileSync(notes, 'in the way'); // `note` cannot write
  await reconciled(env);
  expect(env.repo.getAsk(stop.id)!.deliveredAt).toBeNull();
  expect(delivers(env.repo, stop.id)).toHaveLength(0);
  rmSync(notes);
  await reconciled(env);
  const fresh = liveRun(env.repo);
  expect(fresh).toMatchObject({ stageId: 'build', n: run.n + 1 });
  expect(feedbackOf(fresh)).toContain(`You have 3 more rounds. The last output is in ${join(notes, `0${run.n}-01-check-output.txt`)}.`);
  expect(delivers(env.repo, stop.id)).toHaveLength(1);
});

test('a more-rounds answer to the stop of a run whose pane went in its last round, recorded by a daemon that died before it was carried out, is delivered after the restart: no second stop (C1)', async () => {
  crashable();
  const env = await atStage('SHOP-1', 'build');
  const run = liveRun(env.repo);
  env.repo.updateRun(run.id, { round: 3 });
  env.herdr.killPane(run.paneId!);
  await env.engine.reconcile();
  await env.engine.idle();
  const stop = openAsk(env.repo, 'SHOP-1');
  expect(stop).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: interrupted' });
  await crashAt('ask.applied', env, () => env.engine.answerAsk(stop.id, { answer: 'more rounds' }));
  expect(env.repo.getAsk(stop.id)).toMatchObject({ state: 'answered', answer: 'more rounds' });
  expect(env.repo.getAsk(stop.id)!.deliveredAt).not.toBeNull();
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.getRun(run.id)!.stops).toBe(1);
  const fresh = liveRun(env.repo);
  expect(fresh).toMatchObject({ stageId: 'build', n: run.n + 1, round: 1, state: 'working' });
  expect(feedbackOf(fresh).match(/You have 3 more rounds/g)).toHaveLength(1);
});

// ---- script stages and runs without a persona (C8) ----

const notifyRuns = (repo: Repo) => repo.runsFor('S-1').filter(r => r.stageId === 'notify');
const scriptState = (n = 2, stageId = 'notify') => join(ticketDir('S-1'), 'scripts', `${String(n).padStart(2, '0')}-${stageId}.state`);

/**
 * S-1 in its script-only stage notify, its script running when the daemon stops (`killChecks`): the run
 * is left `checking` with its state file holding `started`. The script ends only when it is killed.
 */
async function stoppedMidScript(overrides = withScriptStage()) {
  const calls: string[] = [];
  const held: CheckRunner = command => {
    calls.push(command);
    let end!: (r: { code: number; output: string; timedOut: boolean }) => void;
    return { result: new Promise(r => (end = r)), kill: () => end({ code: -1, output: '', timedOut: false }) };
  };
  const env = await started('S-1', overrides, held);
  const done = env.engine.agentDone({ runId: liveRun(env.repo).id }, pass); // waits for the script, which is held
  for (let i = 0; i < 2000 && !calls.length; i++) await new Promise(r => setImmediate(r));
  expect(calls).toHaveLength(1);
  env.engine.killChecks(); // the daemon is stopping
  await done;
  expect(notifyRuns(env.repo).map(r => r.state)).toEqual(['checking']);
  expect(readFileSync(scriptState(), 'utf8')).toBe('started');
  return env;
}

test('a script found started after a restart is asked about, not run again', async () => {
  const env = await stoppedMidScript();
  const runCheck = checks();
  const engine = await reconciled(env, runCheck);
  expect(env.repo.openAsks()).toHaveLength(1);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({
    kind: 'script', type: 'choice', options: ['run again', 'it finished', 'cancel'], title: 'notify: its script was started and not seen to end', runId: notifyRuns(env.repo)[0]!.id,
  });
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(runCheck.calls).toEqual([]);
  await engine.reconcile(); // a second reconcile asks nothing more
  expect(env.repo.openAsks()).toHaveLength(1);
  await answer(engine, env.repo, 'S-1', 'it finished');
  expect(runCheck.calls).toEqual([]);
  expect(notifyRuns(env.repo)).toHaveLength(1);
  expect(notifyRuns(env.repo)[0]).toMatchObject({ state: 'passed', proof: 'verified' });
  expect(env.repo.getTicket('S-1')!.state).toBe('done');
});

test('a script found started is run again only on "run again"', async () => {
  const env = await stoppedMidScript();
  const runCheck = checks();
  const engine = await reconciled(env, runCheck);
  await answer(engine, env.repo, 'S-1', 'run again');
  expect(runCheck.calls).toHaveLength(1);
  expect(notifyRuns(env.repo).map(r => r.state)).toEqual(['passed']);
});

test('a script-only run that finished is not run again after a restart', async () => { // C8
  const env = await stoppedMidScript();
  writeFileSync(scriptState(), 'ok'); // the script had exited 0, and the daemon died before the pass
  const runCheck = checks();
  const before = runCheck.calls.length;
  await reconciled(env, runCheck);
  expect(notifyRuns(env.repo)).toHaveLength(1); // no new run number
  expect(notifyRuns(env.repo)[0]!.state).toBe('passed');
  expect(runCheck.calls).toHaveLength(before);
  expect(env.repo.openAsks()).toEqual([]);
  expect(actions(env.repo, 'S-1')).not.toContain('recover.interrupt');
});

test('a script-only run whose script never started is run after a restart, on the same run', async () => { // C8
  const env = await stoppedMidScript();
  rmSync(scriptState()); // the daemon died before the script was started
  const runCheck = checks();
  await reconciled(env, runCheck);
  expect(runCheck.calls).toHaveLength(1);
  expect(notifyRuns(env.repo).map(r => r.state)).toEqual(['passed']);
  expect(actions(env.repo, 'S-1')).not.toContain('recover.interrupt');
});

test('a paused script-only run is entered again at resume, never restarted for lack of a pane', async () => { // C8
  const env = await stoppedMidScript();
  writeFileSync(scriptState(), 'ok');
  const runCheck = checks();
  const engine = restarted(env, runCheck);
  await engine.pauseTicket('S-1');
  await engine.reconcile();
  await engine.resumeTicket('S-1');
  await engine.idle();
  expect(notifyRuns(env.repo).map(r => r.state)).toEqual(['passed']);
  expect(runCheck.calls).toEqual([]);
  expect(actions(env.repo, 'S-1')).not.toContain('stage.restart');
});

test('a run without a persona at its gate is not taken for a human stage after a restart', async () => { // C8
  const env = await atStage('S-1', 'notify', checks(), withScriptStage('scripts/ok.ts', { gate: 'human' }));
  expect(notifyRuns(env.repo).map(r => r.state)).toEqual(['waiting_gate']);
  expect(env.repo.openAsks().map(a => a.kind)).toEqual(['gate']);
  const runCheck = checks();
  const engine = await reconciled(env, runCheck);
  expect(env.repo.openAsks().map(a => a.kind)).toEqual(['gate']); // no human_stage task was raised
  await answer(engine, env.repo, 'S-1', 'approve');
  expect(notifyRuns(env.repo)).toHaveLength(1);
  expect(notifyRuns(env.repo)[0]).toMatchObject({ state: 'passed', proof: 'verified' });
  expect(env.repo.getTicket('S-1')!.state).toBe('done');
  expect(runCheck.calls).toHaveLength(1); // the script runs once, after the approval
});

test('a gate approval recorded for a run without a persona and not carried out is carried out as a gate\'s', async () => { // C8
  const env = await atStage('S-1', 'notify', checks(), withScriptStage('scripts/ok.ts', { gate: 'human' }));
  const gate = openAsk(env.repo, 'S-1');
  env.repo.answerAsk(gate.id, 'approve', null); // the daemon died before carrying it out
  await reconciled(env);
  expect(env.repo.openAsks()).toEqual([]); // not raised again as a human stage's task
  expect(applies(env.repo, gate.id, 'S-1')).toHaveLength(1);
  expect(notifyRuns(env.repo).map(r => r.state)).toEqual(['passed']);
  expect(env.repo.getTicket('S-1')!.state).toBe('done');
});

test('a gate never stored for a run without a persona is raised again as a gate', async () => { // C8
  const env = await atStage('S-1', 'notify', checks(), withScriptStage('scripts/ok.ts', { gate: 'human' }));
  env.repo.answerAsk(openAsk(env.repo, 'S-1').id, 'superseded', null); // as if its ask had never been stored
  await reconciled(env);
  expect(env.repo.openAsks().map(a => `${a.kind} ${a.type}`)).toEqual(['gate approve']);
});

test('a script ask\'s answer recorded and not carried out is carried out once after a restart', async () => {
  const env = await atStage('S-1', 'notify', checks(['fail:boom']), withScriptStage());
  const ask = openAsk(env.repo, 'S-1');
  env.repo.answerAsk(ask.id, 'run again', null); // the daemon died before carrying it out
  const runCheck = checks();
  const engine = await reconciled(env, runCheck);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'recover.apply').map(e => e.reason)).toEqual([`ask ${ask.id}: run again`]);
  expect(runCheck.calls).toHaveLength(1);
  expect(notifyRuns(env.repo).map(r => r.state)).toEqual(['passed']);
  await engine.reconcile();
  await engine.idle();
  expect(applies(env.repo, ask.id, 'S-1')).toHaveLength(1);
  expect(runCheck.calls).toHaveLength(1);
});

/** S-1 at build, a non-committing persona's stage with a human gate and a script; then review. */
const GATED_SCRIPT = {
  stages: [{ id: 'build', owner: 'skeptic', prompt: 'prompts/build.md', gate: 'human', script: 'scripts/ok.ts' }, { id: 'review', owner: 'skeptic', prompt: 'prompts/review.md' }],
};
const buildRun = (repo: Repo) => repo.runsFor('S-1').find(r => r.stageId === 'build')!;

test('a gated stage paused while its script runs again is not stranded at resume', async () => {
  // approve, the script fails, `run again`, pause during the rerun, resume
  let calls = 0;
  const kills: (() => void)[] = [];
  const runner: CheckRunner = () => {
    if (++calls === 1) return { result: Promise.resolve({ code: 1, output: 'boom', timedOut: false }), kill() {} };
    let end!: (r: { code: number; output: string; timedOut: boolean }) => void;
    kills.push(() => end({ code: -1, output: '', timedOut: false }));
    return { result: new Promise(r => (end = r)), kill: () => kills.at(-1)!() };
  };
  const env = await started('S-1', GATED_SCRIPT, runner);
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass);
  await env.engine.idle();
  const gate = openAsk(env.repo, 'S-1');
  expect(gate.kind).toBe('gate');
  await answer(env.engine, env.repo, 'S-1', 'approve'); // the script fails
  expect(openAsk(env.repo, 'S-1').kind).toBe('script');
  await env.engine.answerAsk(openAsk(env.repo, 'S-1').id, { answer: 'run again' }); // held: it does not end
  expect(calls).toBe(2);
  await env.engine.pauseTicket('S-1'); // kills the rerun
  await env.engine.idle();
  expect(env.repo.getTicket('S-1')!.state).toBe('paused');
  await env.engine.resumeTicket('S-1');
  await env.engine.idle();
  // Not waiting on nothing: the human is asked whether the killed script finished, and the gate's approval still stands unapplied.
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(env.repo.openAsks().map(a => a.kind)).toEqual(['script']);
  expect(openAsk(env.repo, 'S-1').options).toEqual(['run again', 'it finished', 'cancel']);
  expect(env.repo.getAsk(gate.id)).toMatchObject({ state: 'answered', answer: 'approve', appliedAt: null });
  expect(calls).toBe(2);
  await answer(env.engine, env.repo, 'S-1', 'it finished');
  expect(buildRun(env.repo).state).toBe('passed');
  expect(env.repo.getAsk(gate.id)!.appliedAt).not.toBeNull();
  expect(env.repo.runsFor('S-1').filter(r => r.stageId === 'build')).toHaveLength(1);
  expect(env.repo.getTicket('S-1')!.stageId).toBe('review');
  expect(calls).toBe(2);
});

test('a ticket paused with a failed script\'s ask open waits on that ask at resume, and its gate approval is not carried out past it', async () => {
  const runCheck = checks(['fail:boom']);
  const env = await started('S-1', GATED_SCRIPT, runCheck);
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass);
  await env.engine.idle();
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.engine.pauseTicket('S-1');
  await env.engine.resumeTicket('S-1');
  await env.engine.idle();
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(env.repo.openAsks().map(a => a.kind)).toEqual(['script']);
  expect(runCheck.calls).toHaveLength(1);
});

test('an approved gate is not raised twice when the daemon stopped between a script ask\'s answer and the script', async () => {
  const env = await started('S-1', GATED_SCRIPT, checks(['fail:boom']));
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass);
  await env.engine.idle();
  const gate = openAsk(env.repo, 'S-1');
  await answer(env.engine, env.repo, 'S-1', 'approve'); // the script fails
  const ask = openAsk(env.repo, 'S-1');
  // `run again` was recorded and applied (the state file forgotten), and the daemon died before the script started.
  env.repo.answerAsk(ask.id, 'run again', null);
  env.repo.markAsk(ask.id, 'applied');
  rmSync(scriptState(1, 'build'));
  const runCheck = checks();
  await reconciled(env, runCheck);
  expect(env.repo.asksForTicket('S-1').filter(a => a.kind === 'gate')).toHaveLength(1); // not asked a second time
  expect(env.repo.openAsks()).toEqual([]);
  expect(applies(env.repo, gate.id, 'S-1')).toHaveLength(1);
  expect(runCheck.calls).toHaveLength(1);
  expect(buildRun(env.repo).state).toBe('passed');
});

test('a paused script-only run waits for a ticket slot at resume, and is entered again on the same run once it has one', async () => {
  const env = await stoppedMidScript({ ...withScriptStage(), limits: { max_active_tickets: 1, max_agents: 2 } });
  rmSync(scriptState());
  const runCheck = checks();
  const engine = restarted(env, runCheck);
  await engine.pauseTicket('S-1');
  await engine.reconcile();
  await engine.addTicket({ project: 'shop', key: 'S-2', title: 'Second', body: 'Body' });
  await engine.startTicket('S-2'); // takes the one ticket slot
  expect(env.repo.getTicket('S-2')!.state).toBe('active');
  await engine.resumeTicket('S-1');
  await engine.idle();
  expect(env.repo.getTicket('S-1')!.state).toBe('queued');
  expect(runCheck.calls).toEqual([]);
  await engine.cancelTicket('S-2'); // the slot is free: the scheduler enters the run again
  await engine.idle();
  expect(notifyRuns(env.repo).map(r => r.state)).toEqual(['passed']);
  expect(runCheck.calls).toHaveLength(1);
  expect(actions(env.repo, 'S-1')).not.toContain('stage.restart');
});

// ---- the pr stage: a push or a pull request that may have half-happened (spec 14) ----

/** S-1 at the gate of its one stage `pr` (the fake planner, who commits when `commits`), api's origin in the fake. */
async function atPrGate(commits = true) {
  const env = await setup({ repos: { api: 'repos/api' }, stages: [{ id: 'pr', owner: 'planner', prompt: 'prompts/pr.md', gate: 'human' }] });
  if (commits) writeFileSync(join(env.projectRoot, 'personas', 'planner.md'), '---\nagent: fake\ncan: [read_code, edit_docs, comment, reject_stage, commit]\n---\nYou plan the work.\n');
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'Fix cart', body: 'B' });
  await env.engine.startTicket('S-1');
  const run = liveRun(env.repo);
  writeFileSync(join(runDirOf(run), 'pr.md'), 'Adds X');
  const api = env.repo.getTicket('S-1')!.config!.repos.api!;
  env.pr.remotes = { [api]: '/r/acme/api.git' };
  env.pr.test = true; // a local repository stands in for github.com
  await env.engine.agentDone({ runId: run.id }, pass);
  await env.engine.idle();
  const calls = (method: string, from = 0) => env.pr.calls.slice(from).filter(c => c.method === method);
  /** A new engine on the same store, herdr, git and remote, as a restarted daemon has; reconciled. */
  const restart = async () => {
    const engine = new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: env.pr, git: env.git });
    await engine.reconcile();
    await engine.idle();
    return engine;
  };
  return { ...env, run, api, calls, restart };
}

test.each([true, false])('a daemon stopped between the push and the pull request repeats nothing and asks (the persona commits: %p)', async commits => {
  const env = await atPrGate(commits);
  const { repo, pr } = env;
  pr.hold('createDraft'); // never released: the daemon stops while `gh pr create` runs
  await env.engine.answerAsk(openAsk(repo, 'S-1').id, { answer: 'approve' });
  while (!env.calls('createDraft').length) await new Promise(r => setImmediate(r));
  expect(repo.prsFor('S-1')[0]).toMatchObject({ state: 'opening', head: 'h0' });
  pr.heads = { [env.api]: { 'feat/S-1-fix-cart': 'h0' } }; // what the push left on the remote
  const before = pr.calls.length;
  const engine = await env.restart();
  expect(repo.prsFor('S-1')[0]!.state).toBe('unsure');
  const ask = openAsk(repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'pr', type: 'choice', options: ['go on', 'cancel'], title: 'pr: api: the daemon stopped during a push or a pull request' });
  expect(ask.body).toContain('the branch on origin is at h0; the local branch is at h0');
  expect(ask.body).toContain('no pull request for the branch was found');
  expect(env.calls('push', before)).toEqual([]);
  expect(env.calls('createDraft', before)).toEqual([]);
  await engine.reconcile(); // a second reconcile changes nothing
  await engine.tick();
  await engine.idle();
  expect(repo.openAsks()).toHaveLength(1);
  expect(env.calls('push', before)).toEqual([]);
  await answer(engine, repo, 'S-1', 'go on');
  expect(env.calls('createDraft', before)).toHaveLength(1);
  expect(env.calls('push', before)).toEqual([]);
  expect(repo.prsFor('S-1')[0]).toMatchObject({ state: 'open', number: 1 });
  expect(repo.runsFor('S-1')[0]!.state).toBe('passed');
});

test('a daemon stopped during the push finds the pull request that was opened and opens no second one', async () => {
  const env = await atPrGate();
  const { repo, pr } = env;
  pr.hold('push');
  await env.engine.answerAsk(openAsk(repo, 'S-1').id, { answer: 'approve' });
  while (!env.calls('push').length) await new Promise(r => setImmediate(r));
  expect(repo.prsFor('S-1')[0]!.state).toBe('pushing');
  const url = 'https://github.com/acme/api/pull/4';
  pr.heads = { [env.api]: { 'feat/S-1-fix-cart': 'h0' } };
  pr.prs[url] = {
    url, number: 4, state: 'open', draft: true, title: 't', body: '', head: 'h0', headRef: 'feat/S-1-fix-cart', baseRef: 'main',
    checks: 'none', failing: [], comments: [], additions: 0, deletions: 0, files: [],
  };
  const before = pr.calls.length;
  const engine = await env.restart();
  expect(openAsk(repo, 'S-1').body).toContain(`a pull request for the branch exists: ${url}`);
  await answer(engine, repo, 'S-1', 'go on');
  expect(env.calls('push', before)).toEqual([]);
  expect(env.calls('createDraft', before)).toEqual([]);
  expect(repo.prsFor('S-1')[0]).toMatchObject({ state: 'open', number: 4, url, head: 'h0' });
  expect(repo.runsFor('S-1')[0]!.state).toBe('passed');
});

test('"go on" recorded and not carried out when the daemon stopped is carried out once', async () => {
  const env = await atPrGate();
  const { repo, pr } = env;
  pr.failNext('push', new PrError('unsure', 'git push to origin did not end in time'));
  await answer(env.engine, repo, 'S-1', 'approve');
  const ask = openAsk(repo, 'S-1');
  repo.answerAsk(ask.id, 'go on', null); // recorded, and the daemon died before anything else
  const engine = await env.restart();
  expect(applies(repo, ask.id, 'S-1')).toHaveLength(1);
  expect(repo.openAsks()).toEqual([]);
  expect(env.calls('push')).toHaveLength(2); // the look had found nothing on the remote
  expect(repo.prsFor('S-1')[0]!.state).toBe('open');
  await engine.reconcile();
  await engine.idle();
  expect(env.calls('push')).toHaveLength(2);
});

test('a push or gh command a killed daemon left running is killed before the remote is looked at', async () => { // review Minor 4
  const env = await atPrGate();
  env.pr.hold('push');
  await env.engine.answerAsk(openAsk(env.repo, 'S-1').id, { answer: 'approve' });
  while (!env.calls('push').length) await new Promise(r => setImmediate(r));
  const left = Bun.spawn(['sh', '-c', 'sleep 47.3'], { detached: true, stdout: 'ignore', stderr: 'ignore' });
  const file = join(ctlDir(env.run.id), CHECK_PGID);
  try {
    recordCheck(file, left.pid); // as the dead daemon's driver did for its `git push`
    await env.restart();
    await left.exited;
    expect(existsSync(file)).toBe(false);
    expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'pr', options: ['go on', 'cancel'] });
    expect(env.calls('push')).toHaveLength(1);
  } finally {
    try { process.kill(-left.pid, 'SIGKILL'); } catch { /* gone */ }
  }
});
