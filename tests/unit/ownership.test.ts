import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Engine } from '../../src/engine/engine';
import type { MockHerdr } from '../../src/herdr/mock';
import { FakePr } from '../../src/pr/fake';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, checks, fakeGit, feedbackPath, liveRun, openAsk, runDirOf, teardown, writePrText } from './helpers';

afterEach(teardown);

// herdr hands ids out again after a restart (src/herdr/real.ts): a pane or workspace is drover's only
// while the snapshot shows it in a workspace recorded for the ticket, opened for the recorded path.

const pass = { status: 'pass', summary: 'ok' } as const;
const MIN = 60_000;
const actions = (repo: Repo, key = 'SHOP-1') => repo.logFor(key).map(e => e.action);
const calls = (herdr: MockHerdr, method: string) => herdr.calls.filter(c => c.method === method).map(c => c.args[0]);
const worktree = (repo: Repo, name: string) => repo.worktreesFor('SHOP-1').find(w => w.repo === name)!;
const foreign = (repo: Repo) => repo.logFor('SHOP-1').filter(e => e.action === 'pane.foreign').map(e => e.reason);
const feedbackOf = (repo: Repo) => readFileSync(feedbackPath(liveRun(repo)), 'utf8');

async function tick(engine: Engine) {
  await engine.tick();
  await engine.idle();
}

/** At build after review rejected once: the rejected review run's pane was left open for inspection. */
async function afterReject() {
  const env = await atStage('SHOP-1', 'review');
  const review = liveRun(env.repo);
  await env.engine.agentDone({ runId: review.id }, { status: 'reject', summary: 'null check missing' });
  await env.engine.idle();
  return { ...env, review };
}

/** At review; the api root pane is lost by `lose`, then review rejects: build has to start without the recorded root. */
async function afterRejectWith(lose: (h: MockHerdr) => (paneId: string) => void) {
  const env = await atStage('SHOP-1', 'review');
  const review = liveRun(env.repo);
  lose(env.herdr).call(env.herdr, worktree(env.repo, 'api').rootPaneId);
  await env.engine.agentDone({ runId: review.id }, { status: 'reject', summary: 'null check missing' });
  await env.engine.idle();
  return { ...env, review };
}

async function finish(engine: Engine, repo: Repo) {
  for (let t = repo.getTicket('SHOP-1')!; t.state !== 'done'; t = repo.getTicket('SHOP-1')!) {
    if (t.state === 'waiting_human') await answer(engine, repo, 'SHOP-1', openAsk(repo, 'SHOP-1').type === 'task' ? 'pass' : 'approve');
    else if (t.state === 'active') {
      if (liveRun(repo).stageId === 'pr') writePrText(liveRun(repo));
      await engine.agentDone({ runId: liveRun(repo).id }, pass);
      await engine.idle();
    } else throw new Error(`ticket is ${t.state}`);
  }
}

// ---- closing panes ----

test('done closes the panes left open by its runs, but not a pane id that now belongs to another workspace', async () => {
  const { engine, herdr, repo, review } = await afterReject();
  herdr.killPane(review.paneId!);
  herdr.recyclePane(review.paneId!); // herdr restarted and gave the id to a stranger's pane
  await finish(engine, repo);
  expect(calls(herdr, 'closePane')).not.toContain(review.paneId);
  expect(foreign(repo)).toEqual([review.paneId]); // said once
  expect((await herdr.snapshot()).some(p => p.paneId === review.paneId)).toBe(true);
});

test('done does not ask herdr to close panes that are long gone', async () => {
  const { engine, herdr, repo, review } = await afterReject();
  herdr.killPane(review.paneId!);
  await finish(engine, repo);
  expect(calls(herdr, 'closePane')).not.toContain(review.paneId);
  expect(foreign(repo)).toEqual([]);
});

test('done still closes a left pane that is its own', async () => {
  const { engine, herdr, repo, review } = await afterReject();
  await finish(engine, repo);
  expect(calls(herdr, 'closePane')).toContain(review.paneId);
});

test('cancel closes and removes only what is the ticket\'s own', async () => {
  const { engine, herdr, repo, review } = await afterReject();
  const build = liveRun(repo);
  herdr.killPane(review.paneId!);
  herdr.recyclePane(review.paneId!);
  const api = worktree(repo, 'api');
  const web = worktree(repo, 'web');
  herdr.recycleWorkspace(web.workspaceId); // the id now names a workspace opened for another checkout
  const open = herdr.openWorktree.bind(herdr);
  const reopened: string[] = [];
  herdr.openWorktree = async path => {
    const opened = await open(path);
    reopened.push(opened.workspaceId);
    return opened;
  };
  await engine.cancelTicket('SHOP-1');
  await engine.idle();
  expect(calls(herdr, 'closePane')).toEqual(expect.arrayContaining([build.paneId]));
  expect(calls(herdr, 'closePane')).not.toContain(review.paneId);
  // web's workspace is gone and its folder is still the checkout of the ticket's branch: herdr opens it again, and that workspace is removed, never the recycled id.
  expect(calls(herdr, 'openWorktree')).toEqual([web.path]);
  expect(reopened).toHaveLength(1);
  expect(calls(herdr, 'removeWorktree')).toEqual([api.workspaceId, reopened[0]]);
  expect(reopened[0]).not.toBe(web.workspaceId);
  expect(repo.worktreesFor('SHOP-1')).toEqual([]);
  expect(repo.logFor('SHOP-1').find(e => e.action === 'worktree.reopen')).toMatchObject({ reason: expect.stringContaining('web') });
  expect(repo.logFor('SHOP-1').filter(e => e.action === 'worktree.gone')).toEqual([]);
  expect((await herdr.snapshot()).some(p => p.workspaceId === web.workspaceId)).toBe(true); // the stranger's workspace is untouched
});

test('a pass, a move and a gate reject do not close a pane id that is no longer the ticket\'s', async () => {
  // pass
  let env = await atStage('SHOP-1', 'build');
  let run = liveRun(env.repo);
  env.herdr.killPane(run.paneId!);
  env.herdr.recyclePane(run.paneId!);
  await env.engine.agentDone({ runId: run.id }, pass);
  await env.engine.idle();
  expect(env.repo.getRun(run.id)!.state).toBe('passed');
  expect(calls(env.herdr, 'closePane')).not.toContain(run.paneId);
  teardown();
  // move
  env = await atStage('SHOP-1', 'build');
  run = liveRun(env.repo);
  env.herdr.killPane(run.paneId!);
  env.herdr.recyclePane(run.paneId!);
  await env.engine.moveTicket('SHOP-1', 'spec');
  await env.engine.idle();
  expect(calls(env.herdr, 'closePane')).not.toContain(run.paneId);
  expect(liveRun(env.repo).stageId).toBe('spec');
  teardown();
  // gate reject
  env = await atStage('SHOP-1', 'spec');
  run = liveRun(env.repo);
  await env.engine.agentDone({ runId: run.id }, pass);
  env.herdr.killPane(run.paneId!);
  env.herdr.recyclePane(run.paneId!);
  await answer(env.engine, env.repo, 'SHOP-1', 'reject', 'again');
  expect(calls(env.herdr, 'closePane')).not.toContain(run.paneId);
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'spec', state: 'working' });
});

// ---- prompting ----

test('a pane id that is no longer the ticket\'s is never prompted: its run is interrupted and the stage starts again', async () => {
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  herdr.killPane(run.paneId!);
  const stranger = herdr.recyclePane(run.paneId!);
  clock.t += 61 * MIN; // the round nudge would be due
  await tick(engine);
  expect(herdr.prompts(run.paneId!)).toEqual([]);
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  const next = liveRun(repo);
  expect(next).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
  expect((await herdr.snapshot()).find(p => p.paneId === next.paneId)!.workspaceId).not.toBe(stranger);
  expect(foreign(repo)).toEqual([run.paneId]);
});

test('a failed check is not reported to a pane that is no longer the ticket\'s: the run is interrupted and its stage starts again', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', checks(['fail:x']));
  const run = liveRun(repo);
  const snapshot = herdr.snapshot.bind(herdr);
  // The pane is handed to a stranger while the check runs: the first snapshot (before the check) still shows it.
  let n = 0;
  herdr.snapshot = async () => {
    if (n++ === 1) {
      herdr.killPane(run.paneId!);
      herdr.recyclePane(run.paneId!);
    }
    return snapshot();
  };
  await engine.agentDone({ runId: run.id }, pass);
  await engine.idle();
  expect(herdr.prompts(run.paneId!)).toEqual([]);
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  expect(liveRun(repo)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
  expect(liveRun(repo).paneId).not.toBe(run.paneId);
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
});

// ---- splitting: the root pane (item 7) ----

test('with the root pane closed, the agent starts in a pane split from another pane of the workspace, which becomes the root', async () => {
  const { engine, herdr, repo, review } = await afterRejectWith(h => h.killPane);
  const api = worktree(repo, 'api');
  const build = liveRun(repo);
  expect(build).toMatchObject({ stageId: 'build', state: 'working' });
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(calls(herdr, 'splitPane').at(-1)).toBe(review.paneId); // the rejected review's pane, left open, was there
  expect(api.rootPaneId).toBe(review.paneId!);
  expect((await herdr.snapshot()).find(p => p.paneId === build.paneId)!.workspaceId).toBe(api.workspaceId);
  // And by a move, again and again: nothing fails.
  for (const stage of ['spec', 'build']) {
    await engine.moveTicket('SHOP-1', stage);
    await engine.idle();
    expect(liveRun(repo)).toMatchObject({ stageId: stage, state: 'working' });
    expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  }
});

test('a root pane id that now belongs to another workspace is not split', async () => {
  let stranger = '';
  const { herdr, repo, review } = await afterRejectWith(h => pane => {
    h.killPane(pane);
    stranger = h.recyclePane(pane);
  });
  const api = worktree(repo, 'api');
  expect(calls(herdr, 'splitPane').at(-1)).toBe(review.paneId);
  expect((await herdr.snapshot()).find(p => p.paneId === liveRun(repo).paneId)!.workspaceId).toBe(api.workspaceId);
  expect((await herdr.snapshot()).filter(p => p.workspaceId === stranger)).toHaveLength(1); // nothing was added to the stranger's workspace
  expect(foreign(repo)).toHaveLength(1);
});

test('closing the last pane of a worktree workspace does not lose the workspace: a new root is split off first', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  const api = worktree(repo, 'api');
  herdr.killPane(api.rootPaneId); // closed by hand: the run's pane is now the only one, and herdr closes a workspace with its last pane
  await engine.agentDone({ runId: run.id }, pass);
  await engine.idle();
  expect(calls(herdr, 'closePane')).toContain(run.paneId);
  const root = worktree(repo, 'api').rootPaneId;
  expect(root).not.toBe(api.rootPaneId);
  expect((await herdr.snapshot()).find(p => p.paneId === root)!.workspaceId).toBe(api.workspaceId);
  expect(liveRun(repo)).toMatchObject({ stageId: 'review', state: 'working' });
  expect(repo.openAsks()).toEqual([]);
  // The same at cancel: the worktree is still there to be removed.
  await engine.cancelTicket('SHOP-1');
  await engine.idle();
  expect(calls(herdr, 'removeWorktree')).toContain(api.workspaceId);
  expect(repo.worktreesFor('SHOP-1')).toEqual([]);
});

// ---- a workspace with no pane, or opened for another checkout, is a missing worktree ----

for (const [what, lose] of [
  ['closed', (herdr: MockHerdr, ws: string) => herdr.closeWorkspaceByUser(ws)],
  ['handed to another checkout', (herdr: MockHerdr, ws: string) => void herdr.recycleWorkspace(ws)],
] as const) {
  test(`a worktree whose workspace was ${what} while the daemon runs: the next stage starts no agent and asks`, async () => {
    const { engine, herdr, repo } = await atStage('SHOP-1', 'spec');
    const run = liveRun(repo);
    await engine.agentDone({ runId: run.id }, pass); // at the gate: no live agent
    await engine.idle();
    const api = worktree(repo, 'api');
    lose(herdr, api.workspaceId);
    const splits = calls(herdr, 'splitPane').length;
    await answer(engine, repo, 'SHOP-1', 'approve'); // build would start
    expect(calls(herdr, 'splitPane')).toHaveLength(splits);
    expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'waiting_human', stageId: 'build' });
    expect(openAsk(repo, 'SHOP-1')).toMatchObject({ type: 'approve', title: 'worktree for api is missing', runId: null });
    expect(repo.runsFor('SHOP-1').at(-1)).toMatchObject({ stageId: 'build', state: 'interrupted' });
    await expect(engine.moveTicket('SHOP-1', 'build')).rejects.toMatchObject({ code: 'bad_state' });
    await answer(engine, repo, 'SHOP-1', 'approve');
    expect(liveRun(repo)).toMatchObject({ stageId: 'build', state: 'working' });
    expect(feedbackOf(repo)).toContain('The worktree for api was recreated.');
    expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  });
}

test('recovery takes a worktree for missing when its workspace id now names another checkout', async () => {
  const env = await atStage('SHOP-1', 'spec');
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass);
  await env.engine.idle();
  const web = worktree(env.repo, 'web');
  env.herdr.recycleWorkspace(web.workspaceId);
  const engine = await restarted(env);
  expect(env.repo.openAsks().map(a => a.title)).toEqual(['spec ready', 'worktree for web is missing']);
  expect(calls(env.herdr, 'removeWorktree')).toEqual([]);
  await secondChangesNothing(env, engine);
});

// ---- a pane that disappears while the daemon runs (item 2) ----

test('a working run whose pane disappears is interrupted at once and its stage starts again, told so', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  herdr.killPane(run.paneId!);
  await engine.herdrChanged();
  await engine.idle();
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  expect(liveRun(repo)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(feedbackOf(repo)).toBe('The previous attempt was interrupted.\n');
  expect(actions(repo)).toEqual(expect.arrayContaining(['recover.interrupt', 'recover.restart', 'stage.restart']));
  expect(actions(repo)).not.toContain('stage.fail');
});

test('a checking run whose pane disappears is interrupted too, and its check is killed', async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  let kills = 0;
  let started = 0;
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build', () => {
    started++;
    return { result: gate.then(() => ({ code: 0, output: '', timedOut: false })), kill() { kills++; release(); } };
  });
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, pass);
  for (let i = 0; i < 200 && started === 0; i++) await Bun.sleep(1);
  herdr.killPane(run.paneId!);
  await engine.tick();
  await engine.idle();
  expect(kills).toBe(1);
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  expect(liveRun(repo)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
});

test('a run in its last round whose pane disappears stops for the human instead of starting again', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  repo.updateRun(run.id, { round: 3 });
  herdr.killPane(run.paneId!);
  await tick(engine);
  expect(repo.getRun(run.id)!.state).toBe('working');
  expect(repo.getTicket('SHOP-1')!.state).toBe('waiting_human');
  const ask = openAsk(repo, 'SHOP-1');
  expect(ask).toMatchObject({ title: 'build stopped: interrupted', options: ['more rounds', 'take over', 'cancel'] });
  expect(ask.body).not.toContain('daemon was restarted');
  await tick(engine);
  expect(repo.openAsks()).toHaveLength(1);
});

test('nothing is concluded about panes while herdr cannot be read', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  herdr.killPane(run.paneId!);
  herdr.failNext('snapshot');
  await tick(engine);
  expect(repo.getRun(run.id)!.state).toBe('working');
  expect(repo.getTicket('SHOP-1')!.state).toBe('active');
});

// ---- herdr restarted under a running daemon ----

test('herdr restarted while the daemon runs: the reconnect reconciles, and a run whose pane came back on a new terminal starts again', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  herdr.onReconnect(() => void engine.reconcile()); // as the daemon wires it
  await tick(engine); // the engine has seen the run's pane once
  herdr.restart(); // same pane ids, new terminals: the agent in the pane is gone
  await engine.idle();
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  const next = liveRun(repo);
  expect(next).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
  expect(feedbackOf(repo)).toBe('The previous attempt was interrupted.\n');
  // The new run's pane is on the terminal it was started on: nothing more happens.
  await tick(engine);
  await engine.reconcile();
  await engine.idle();
  expect(liveRun(repo).id).toBe(next.id);
});

test('a reconnect with every pane still on its terminal changes nothing', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  await engine.reconcile(); // the daemon's reconcile at start
  await tick(engine);
  const before = { log: repo.logFor('SHOP-1').length, prompts: herdr.prompts(run.paneId!).length };
  herdr.onReconnect(() => void engine.reconcile());
  for (const cb of [() => engine.reconcile()]) await cb(); // the connection dropped and came back; herdr did not restart
  await engine.idle();
  expect(liveRun(repo).id).toBe(run.id);
  expect({ log: repo.logFor('SHOP-1').length, prompts: herdr.prompts(run.paneId!).length }).toEqual(before);
});

// ---- recovery and answers ----

/** A new engine on the same store and herdr, reconciled: a restarted daemon. */
async function restarted(env: { repo: Repo; herdr: MockHerdr; clock: { now(): number }; engine: Engine }): Promise<Engine> {
  await env.engine.idle();
  const { Engine } = await import('../../src/engine/engine');
  const engine = new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: fakeGit(env.repo) });
  await engine.reconcile();
  await engine.idle();
  return engine;
}

/** Reconciling again, on the same engine and on a fresh one, changes nothing: store, log and herdr calls other than reads. */
async function secondChangesNothing(env: { repo: Repo; herdr: MockHerdr; clock: { now(): number }; engine: Engine }, engine: Engine) {
  const state = () => ({
    tickets: env.repo.listTickets().map(t => `${t.key} ${t.state} ${t.stageId}`),
    runs: env.repo.runsFor('SHOP-1').map(r => `${r.n} ${r.stageId} ${r.state} ${r.paneId}`),
    asks: env.repo.openAsks().map(a => a.id),
    worktrees: env.repo.worktreesFor('SHOP-1'),
    log: env.repo.logFor('SHOP-1').filter(e => e.action !== 'recover.nudge').map(e => `${e.action} ${e.reason}`),
    calls: env.herdr.calls.filter(c => c.method !== 'snapshot' && !(c.method === 'prompt' && String(c.args[1]).startsWith('The drover daemon was restarted.'))).length,
  });
  const before = state();
  await engine.reconcile();
  await engine.idle();
  expect(state()).toEqual(before);
  await restarted({ ...env, engine }); // a fresh engine nudges working agents again, by design
  expect(state()).toEqual(before);
}

test('recovery closes neither a starting run\'s pane nor a passed run\'s pane when the id is no longer the ticket\'s', async () => {
  // A run still starting: its pane would be closed, since what runs in it is unknown.
  let env = await atStage('SHOP-1', 'build');
  let run = liveRun(env.repo);
  env.repo.setRunState(run.id, 'starting');
  env.herdr.killPane(run.paneId!);
  env.herdr.recyclePane(run.paneId!);
  let engine = await restarted(env);
  expect(calls(env.herdr, 'closePane')).not.toContain(run.paneId);
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
  await secondChangesNothing(env, engine);
  teardown();
  // A pass recorded, the daemon dead before closing the pane and going on.
  env = await atStage('SHOP-1', 'build');
  run = liveRun(env.repo);
  env.repo.setRunState(run.id, 'passed', { summary: 'ok', endedAt: 0 });
  env.herdr.killPane(run.paneId!);
  env.herdr.recyclePane(run.paneId!);
  engine = await restarted(env);
  expect(calls(env.herdr, 'closePane')).not.toContain(run.paneId);
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'review', state: 'working' });
  await secondChangesNothing(env, engine);
});

test('an answer is not typed into a pane id that is no longer the ticket\'s: the stage starts again with it', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  await engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'Which queue?' });
  herdr.killPane(run.paneId!);
  herdr.recyclePane(run.paneId!);
  await answer(engine, repo, 'SHOP-1', 'jobs');
  expect(herdr.prompts(run.paneId!)).toEqual([]);
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  expect(feedbackOf(repo)).toBe(`Your ask ${repo.lastAnsweredAsk(run.id)!.id} was answered: jobs\n`);
});

test('resume does not go on in a pane id that is no longer the ticket\'s: the stage starts again', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'build');
  const run = liveRun(repo);
  await engine.pauseTicket('SHOP-1');
  herdr.killPane(run.paneId!);
  herdr.recyclePane(run.paneId!);
  await engine.resumeTicket('SHOP-1');
  await engine.idle();
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  expect(liveRun(repo)).toMatchObject({ stageId: 'build', n: run.n + 1, state: 'working' });
});
