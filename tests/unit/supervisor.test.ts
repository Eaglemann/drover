import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { turnDir } from '../../src/agents/channel';
import { cancel, closeLeftPanes, takeOver } from '../../src/engine/control';
import { Engine } from '../../src/engine/engine';
import { askFile } from '../../src/engine/folder';
import { propose } from '../../src/engine/proposals';
import { MAX_TURNS_PER_ASK, TURN_TIMEOUT_MS } from '../../src/engine/supervisor';
import { FakePr } from '../../src/pr/fake';
import type { Repo } from '../../src/store/repo';
import type { SupervisorRun } from '../../src/types';
import { atStage, checks, crashable, crashAt, fakeGit, liveRun, started, teardown, tempProject, withSupervisor } from './helpers';

afterEach(teardown);

type Env = Awaited<ReturnType<typeof started>>;

const turnOf = (repo: Repo, askId: number): SupervisorRun[] => repo.turnsForAsk(askId);
const paneThere = async (env: Env, paneId: string | null): Promise<boolean> => (await env.herdr.snapshot()).some(p => p.paneId === paneId);

/** S-1 at build with a supervisor, its agent asking a question. */
async function asked(overrides: Record<string, unknown> = {}) {
  const env = await atStage('S-1', 'build', undefined, { ...withSupervisor(), ...overrides });
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  return { ...env, ask, turn: env.repo.liveTurns()[0]! };
}

/** S-1 and S-2 of one project with a supervisor, each with a live intake run. */
async function twoTickets(overrides: Record<string, unknown> = {}) {
  const env = await started('S-1', { ...withSupervisor(), ...overrides });
  await env.engine.addTicket({ project: 'shop', key: 'S-2', title: 'Other', body: 'B' });
  await env.engine.startTicket('S-2');
  const run = (key: string) => env.repo.liveRuns().find(r => r.ticket === key)!;
  return { ...env, one: run('S-1'), two: run('S-2') };
}

test('a question ask starts one turn in the ticket\'s workspace', async () => {
  const { engine, repo, herdr } = await atStage('S-1', 'build', undefined, withSupervisor());
  const ask = await engine.raiseAsk({ runId: liveRun(repo).id }, { type: 'question', title: 'Which queue?' });
  const [turn, ...more] = repo.liveTurns();
  expect(more).toEqual([]);
  expect(turn).toMatchObject({ askId: ask.id, ticket: 'S-1', project: 'shop', persona: 'dispatcher', state: 'working' });
  expect(turn!.terminalId).toBe((await herdr.snapshot()).find(p => p.paneId === turn!.paneId)!.terminalId!);
  expect(herdr.calls.filter(c => c.method === 'splitPane').at(-1)!.args[0]).toBe(repo.worktreesFor('S-1')[0]!.rootPaneId);
  expect(herdr.commands(turn!.paneId!)).toEqual([`fake --run-dir ${turnDir('S-1', turn!.id)}`]);
  expect(readFileSync(askFile('S-1', ask.id), 'utf8')).toBe(`Ask ${ask.id} (question, agent)\nTitle: Which queue?\nBody:\n\n`);
  expect(repo.logFor('S-1').find(e => e.action === 'supervisor.start')).toMatchObject({ actor: 'daemon', reason: `ask ${ask.id}` });
});

test('a daemon that dies right after it split a supervisor turn\'s pane: the turn ends at the restart, and the pane it cannot prove it made is left open and named', async () => {
  crashable();
  const env = await atStage('S-1', 'build', undefined, withSupervisor());
  const before = (await env.herdr.snapshot()).map(p => p.paneId);
  let ask = 0;
  await crashAt('pane.split', env, async () => (ask = (await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' })).id));
  const [first, ...more] = turnOf(env.repo, ask);
  expect(first).toMatchObject({ state: 'ended', outcome: 'interrupted', paneId: null });
  const recorded = more.map(t => t.paneId);
  const split = (await env.herdr.snapshot()).map(p => p.paneId).filter(p => !before.includes(p) && !recorded.includes(p));
  expect(split).toHaveLength(1);
  expect(env.herdr.calls.some(c => c.method === 'closePane' && c.args[0] === split[0])).toBe(false);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'pane.orphan' && e.reason!.includes(split[0]!))).toHaveLength(1);
});

test('a choice ask file lists its options', async () => {
  const { engine, repo } = await atStage('S-1', 'build', undefined, withSupervisor());
  const ask = await engine.raiseAsk({ runId: liveRun(repo).id }, { type: 'choice', title: 'Which store?', body: 'We need one.', options: ['redis', 'in-process'] });
  expect(readFileSync(askFile('S-1', ask.id), 'utf8')).toBe(`Ask ${ask.id} (choice, agent)\nTitle: Which store?\nOptions:\nredis\nin-process\nBody:\nWe need one.\n`);
});

test.each([['approve'], ['task']] as const)('a %s ask gets no turn', async type => {
  const { engine, repo } = await atStage('S-1', 'build', undefined, withSupervisor());
  await engine.raiseAsk({ runId: liveRun(repo).id }, { type, title: 'Can I?' });
  expect(repo.liveTurns()).toEqual([]);
  expect(repo.turnsForProject('shop')).toEqual([]);
});

test('a block ask gets no turn', async () => {
  const { engine, repo } = await atStage('S-1', 'build', undefined, withSupervisor());
  const run = liveRun(repo);
  // As raiseBlock records one (a real agent stopped on its own dialog): a question of kind block.
  repo.atomically(() => {
    repo.setTicketState('S-1', 'waiting_human');
    repo.insertAsk({ ticket: 'S-1', runId: run.id, type: 'question', title: 'blocked', body: 'screen', options: [], kind: 'block', subject: null });
  });
  await engine.tick();
  expect(repo.turnsForProject('shop')).toEqual([]);
});

test('a stopped stage\'s choice gets a turn', async () => {
  const { engine, repo, clock } = await atStage('S-1', 'build', undefined, withSupervisor());
  clock.t += 61 * 60_000; // past the stage's timeout: nudged
  await engine.tick();
  clock.t += 61 * 60_000; // past twice that: it stops for the human
  await engine.tick();
  const stop = repo.openAsks()[0]!;
  expect(stop).toMatchObject({ kind: 'stopped_stage', type: 'choice' });
  expect(repo.liveTurns()).toMatchObject([{ askId: stop.id }]);
});

test('no supervisor configured: no turn', async () => {
  const { engine, repo, herdr } = await atStage('S-1', 'build');
  const before = herdr.calls.length;
  await engine.raiseAsk({ runId: liveRun(repo).id }, { type: 'question', title: 'Which queue?' });
  expect(repo.turnsForProject('shop')).toEqual([]);
  expect(herdr.calls.slice(before).map(c => c.method)).not.toContain('splitPane');
});

test('one turn per project at a time, asks in id order', async () => {
  const env = await twoTickets();
  const first = await env.engine.raiseAsk({ runId: env.two.id }, { type: 'question', title: 'S-2 first' });
  const second = await env.engine.raiseAsk({ runId: env.one.id }, { type: 'question', title: 'S-1 second' });
  expect(env.repo.liveTurns()).toMatchObject([{ askId: first.id, ticket: 'S-2' }]);
  await env.engine.op(core => propose(core, env.repo.liveTurns()[0]!.id, { askId: first.id, answer: 'yes', source: 'ticket.md' }));
  expect(env.repo.liveTurns()).toMatchObject([{ askId: second.id, ticket: 'S-1' }]);
});

test('turns of two projects run side by side', async () => {
  const env = await atStage('S-1', 'build', undefined, withSupervisor());
  const other = tempProject({ ...withSupervisor(), name: 'mall' });
  await env.engine.addProject(other);
  await env.engine.addTicket({ project: 'mall', key: 'M-1', title: 'M', body: 'B' });
  await env.engine.startTicket('M-1');
  const a = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'one' });
  const b = await env.engine.raiseAsk({ runId: env.repo.liveRuns().find(r => r.ticket === 'M-1')!.id }, { type: 'question', title: 'two' });
  expect(env.repo.liveTurns().map(t => [t.project, t.askId])).toEqual([['shop', a.id], ['mall', b.id]]);
});

test('a turn does not count against max_agents', async () => {
  const env = await started('S-1', { ...withSupervisor(), limits: { max_agents: 1 } });
  await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  expect(env.repo.liveTurns()).toHaveLength(1);
  expect(env.repo.liveTurns()[0]!.state).toBe('working');
});

test('a turn that never proposes ends after 10 minutes and the ask stays open', async () => {
  const { engine, repo, clock, ask, turn, herdr } = await asked();
  clock.t += TURN_TIMEOUT_MS - 1;
  await engine.tick();
  expect(repo.getTurn(turn.id)!.state).toBe('working');
  clock.t += 2;
  await engine.tick();
  expect(repo.getTurn(turn.id)).toMatchObject({ state: 'ended', outcome: 'timed_out', endedAt: clock.t });
  expect(herdr.calls.filter(c => c.method === 'closePane').map(c => c.args[0])).toContain(turn.paneId);
  expect(await paneThere({ herdr } as Env, turn.paneId)).toBe(false);
  expect(repo.getAsk(ask.id)!.state).toBe('open');
  expect(repo.proposalFor(ask.id)).toBeNull();
  expect(repo.liveTurns()).toEqual([]); // and no second turn for it
  expect(repo.logFor('S-1').find(e => e.action === 'supervisor.end')).toMatchObject({ actor: 'daemon', reason: expect.stringMatching(/^timed_out: /) });
});

test('a turn whose pane disappears ends interrupted; the ask gets one more turn, never a third', async () => {
  const { engine, repo, herdr, ask, turn } = await asked();
  herdr.killPane(turn.paneId!);
  await engine.tick();
  expect(repo.getTurn(turn.id)).toMatchObject({ state: 'ended', outcome: 'interrupted' });
  const [again] = repo.liveTurns();
  expect(again).toMatchObject({ askId: ask.id, state: 'working' });
  expect(again!.id).not.toBe(turn.id);
  herdr.killPane(again!.paneId!);
  await engine.tick();
  expect(repo.getTurn(again!.id)).toMatchObject({ state: 'ended', outcome: 'interrupted' });
  await engine.tick();
  expect(turnOf(repo, ask.id)).toHaveLength(MAX_TURNS_PER_ASK);
  expect(repo.liveTurns()).toEqual([]);
  expect(repo.getAsk(ask.id)!.state).toBe('open');
});

test('a pane that comes back on another terminal is gone: the turn ends interrupted and its pane is not closed', async () => {
  const { engine, repo, herdr, turn } = await asked();
  herdr.restart();
  const before = herdr.calls.length;
  await engine.tick();
  expect(repo.getTurn(turn.id)).toMatchObject({ state: 'ended', outcome: 'interrupted' });
  expect(herdr.calls.slice(before).filter(c => c.method === 'closePane').map(c => c.args[0])).not.toContain(turn.paneId);
});

test('a declined ask, and a timed-out one, get no second turn', async () => {
  const env = await twoTickets();
  const one = await env.engine.raiseAsk({ runId: env.one.id }, { type: 'question', title: 'one' });
  const two = await env.engine.raiseAsk({ runId: env.two.id }, { type: 'question', title: 'two' });
  const t1 = env.repo.liveTurns()[0]!;
  expect(await env.engine.op(core => propose(core, t1.id, { askId: one.id, none: true }))).toBeNull();
  expect(env.repo.getTurn(t1.id)).toMatchObject({ state: 'ended', outcome: 'declined' });
  const t2 = env.repo.liveTurns()[0]!;
  expect(t2.askId).toBe(two.id);
  env.clock.t += TURN_TIMEOUT_MS + 1;
  await env.engine.tick();
  expect(env.repo.getTurn(t2.id)!.outcome).toBe('timed_out');
  await env.engine.tick();
  expect(env.repo.liveTurns()).toEqual([]);
  expect(turnOf(env.repo, one.id)).toHaveLength(1);
  expect(turnOf(env.repo, two.id)).toHaveLength(1);
  expect(env.repo.openAsks().map(a => a.id)).toEqual([one.id, two.id]);
});

test('a turn ends when the human answers its ask first', async () => {
  const { engine, repo, herdr, ask, turn } = await asked();
  await engine.answerAsk(ask.id, { answer: 'the job queue' });
  expect(repo.getTurn(turn.id)).toMatchObject({ state: 'ended', outcome: 'superseded' });
  expect(await paneThere({ herdr } as Env, turn.paneId)).toBe(false);
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'the job queue' });
});

test('take over ends the ticket\'s turn and starts no new one', async () => {
  const { engine, repo, herdr, turn } = await asked();
  await engine.op(core => takeOver(core, core.ticket('S-1')));
  expect(repo.getTurn(turn.id)).toMatchObject({ state: 'ended', outcome: 'superseded' });
  expect(await paneThere({ herdr } as Env, turn.paneId)).toBe(false);
  await engine.tick();
  expect(repo.liveTurns()).toEqual([]);
});

test('cancel ends the ticket\'s turn and closes its pane before the worktrees go', async () => {
  const { engine, repo, herdr, turn } = await asked();
  await engine.cancelTicket('S-1');
  expect(repo.getTurn(turn.id)).toMatchObject({ state: 'ended', outcome: 'superseded' });
  const closes = herdr.calls.findIndex(c => c.method === 'closePane' && c.args[0] === turn.paneId);
  expect(closes).toBeGreaterThan(-1);
  expect(closes).toBeLessThan(herdr.calls.findIndex(c => c.method === 'removeWorktree'));
});

test('a daemon restart ends live turns and keeps proposals', async () => {
  const env = await twoTickets();
  const one = await env.engine.raiseAsk({ runId: env.one.id }, { type: 'question', title: 'one' });
  const two = await env.engine.raiseAsk({ runId: env.two.id }, { type: 'question', title: 'two' });
  const proposal = await env.engine.op(core => propose(core, env.repo.liveTurns()[0]!.id, { askId: one.id, answer: 'yes', source: 'ticket.md' }));
  const live = env.repo.liveTurns()[0]!;
  expect(live.askId).toBe(two.id);
  const next = new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: fakeGit(env.repo) });
  await next.reconcile();
  expect(env.repo.getTurn(live.id)).toMatchObject({ state: 'ended', outcome: 'interrupted' });
  expect(await paneThere(env, live.paneId)).toBe(false);
  expect(env.repo.proposalFor(one.id)).toEqual(proposal);
  // Interrupted once: its ask gets its second turn from the new daemon.
  expect(env.repo.liveTurns()).toMatchObject([{ askId: two.id, state: 'working' }]);
});

// ---- fix round 1: an ended turn's pane is closed later when it could not be then ----

/** The engine's next snapshots fail while `down` is true. */
function flaky(env: Env) {
  const snapshot = env.herdr.snapshot.bind(env.herdr);
  const state = { down: false };
  env.herdr.snapshot = async () => {
    if (state.down) throw new Error('herdr is down');
    return snapshot();
  };
  return state;
}

test('a turn timed out while herdr cannot be read has its pane closed by a later tick', async () => {
  const env = await asked();
  const herdr = flaky(env);
  herdr.down = true;
  env.clock.t += TURN_TIMEOUT_MS + 1;
  await env.engine.tick();
  expect(env.repo.getTurn(env.turn.id)).toMatchObject({ state: 'ended', outcome: 'timed_out', paneId: env.turn.paneId });
  herdr.down = false;
  expect(await paneThere(env, env.turn.paneId)).toBe(true);
  await env.engine.tick();
  expect(await paneThere(env, env.turn.paneId)).toBe(false);
  expect(env.repo.getTurn(env.turn.id)!.paneId).toBeNull(); // closed: nothing left to do
  const closes = env.herdr.calls.filter(c => c.method === 'closePane').length;
  await env.engine.tick();
  expect(env.herdr.calls.filter(c => c.method === 'closePane')).toHaveLength(closes); // and not tried again
});

test('a turn timed out while herdr cannot be read has its pane closed by the ticket\'s cancel, before its worktrees go', async () => {
  const env = await asked();
  const herdr = flaky(env);
  herdr.down = true;
  env.clock.t += TURN_TIMEOUT_MS + 1;
  await env.engine.tick();
  herdr.down = false;
  await env.engine.op(core => cancel(core, core.ticket('S-1'))); // the cancel itself, not a supervise after it
  const close = env.herdr.calls.findIndex(c => c.method === 'closePane' && c.args[0] === env.turn.paneId);
  expect(close).toBeGreaterThan(-1);
  expect(close).toBeLessThan(env.herdr.calls.findIndex(c => c.method === 'removeWorktree'));
});

test('closeLeftPanes closes the ticket\'s ended turns\' panes', async () => {
  const env = await asked();
  const herdr = flaky(env);
  herdr.down = true;
  env.clock.t += TURN_TIMEOUT_MS + 1;
  await env.engine.tick();
  herdr.down = false;
  expect(await env.engine.op(core => closeLeftPanes(core, 'S-1'))).toContain(env.turn.paneId!);
  expect(await paneThere(env, env.turn.paneId)).toBe(false);
});

test('a close herdr refused is tried again', async () => {
  const env = await asked();
  env.herdr.failNext('closePane');
  await env.engine.answerAsk(env.ask.id, { answer: 'mine' });
  expect(env.repo.getTurn(env.turn.id)).toMatchObject({ outcome: 'superseded', paneId: env.turn.paneId });
  expect(await paneThere(env, env.turn.paneId)).toBe(true);
  await env.engine.tick();
  expect(await paneThere(env, env.turn.paneId)).toBe(false);
  expect(env.repo.getTurn(env.turn.id)!.paneId).toBeNull();
});

test('an ended turn whose pane is gone, or is someone else\'s now, is not closed and is dropped', async () => {
  const env = await asked();
  const herdr = flaky(env);
  herdr.down = true;
  env.clock.t += TURN_TIMEOUT_MS + 1;
  await env.engine.tick();
  herdr.down = false;
  env.herdr.recyclePane(env.turn.paneId!); // the id names a stranger's pane now
  const before = env.herdr.calls.length;
  await env.engine.tick();
  expect(env.herdr.calls.slice(before).filter(c => c.method === 'closePane')).toEqual([]);
  expect(env.repo.getTurn(env.turn.id)!.paneId).toBeNull();
});

test('a herdr reconnect does not end a live turn whose pane is still there', async () => {
  const env = await asked();
  await env.engine.reconcile('reconnect');
  expect(env.repo.getTurn(env.turn.id)!.state).toBe('working');
  expect(await paneThere(env, env.turn.paneId)).toBe(true);
  env.herdr.restart(); // herdr itself restarted: the pane is back on another terminal
  await env.engine.reconcile('reconnect');
  expect(env.repo.getTurn(env.turn.id)).toMatchObject({ state: 'ended', outcome: 'interrupted' });
});

// ---- Task 4 re-review minors ----

test('an ended turn whose pane came back on another terminal is not closed, and the pane it leaves open is logged', async () => {
  const env = await asked();
  const herdr = flaky(env);
  herdr.down = true;
  env.clock.t += TURN_TIMEOUT_MS + 1;
  await env.engine.tick();
  herdr.down = false;
  env.herdr.restart(); // the same id, in the same workspace, on another terminal
  const before = env.herdr.calls.length;
  await env.engine.tick();
  expect(env.herdr.calls.slice(before).filter(c => c.method === 'closePane')).toEqual([]);
  expect(await paneThere(env, env.turn.paneId)).toBe(true);
  expect(env.repo.getTurn(env.turn.id)!.paneId).toBeNull();
  expect(env.repo.logFor('S-1').filter(e => e.action === 'supervisor.pane').map(e => e.reason))
    .toEqual([`supervisor run ${env.turn.id}: pane ${env.turn.paneId} is not the ticket's own any more; left open`]);
});

test('after closing one ended turn\'s pane, the next is judged on a fresh snapshot', async () => {
  const env = await twoTickets();
  const one = await env.engine.raiseAsk({ runId: env.one.id }, { type: 'question', title: 'one' });
  const two = await env.engine.raiseAsk({ runId: env.two.id }, { type: 'question', title: 'two' });
  const close = env.herdr.closePane.bind(env.herdr);
  env.herdr.closePane = async () => {
    throw new Error('refused');
  };
  await env.engine.answerAsk(one.id, { answer: 'jobs' });
  await env.engine.answerAsk(two.id, { answer: 'redis' });
  const [first, next] = [turnOf(env.repo, one.id)[0]!, turnOf(env.repo, two.id)[0]!];
  expect([first.paneId, next.paneId].every(p => p !== null)).toBe(true); // both closes refused: both still to close
  env.herdr.closePane = close;
  const before = env.herdr.calls.length;
  await env.engine.tick();
  const calls = env.herdr.calls.slice(before).map(c => (c.method === 'closePane' ? `close ${c.args[0]}` : c.method)).filter(m => m === 'snapshot' || m.startsWith('close'));
  const at = calls.indexOf(`close ${first.paneId}`);
  expect(at).toBeGreaterThan(-1);
  expect(calls.slice(at + 1, at + 3)).toEqual(['snapshot', `close ${next.paneId}`]);
});

test('a turn whose terminal could not be read at its split has it recorded from the next snapshot', async () => {
  const env = await atStage('S-1', 'build', undefined, withSupervisor());
  const snapshot = env.herdr.snapshot.bind(env.herdr);
  let splits = 0;
  const split = env.herdr.splitPane.bind(env.herdr);
  env.herdr.splitPane = async (...a: Parameters<typeof split>) => {
    splits++;
    return split(...a);
  };
  env.herdr.snapshot = async () => {
    if (splits === 1) {
      splits++; // the one snapshot right after the turn's split fails
      throw new Error('herdr is down');
    }
    return snapshot();
  };
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  const turn = turnOf(env.repo, ask.id)[0]!;
  expect(turn).toMatchObject({ state: 'working', terminalId: null });
  await env.engine.tick();
  expect(env.repo.getTurn(turn.id)!.terminalId).toBe((await snapshot()).find(p => p.paneId === turn.paneId)!.terminalId!);
});

test('a close herdr keeps refusing is logged once for the turn', async () => {
  const env = await asked();
  const close = env.herdr.closePane.bind(env.herdr);
  env.herdr.closePane = async () => {
    throw new Error('refused');
  };
  await env.engine.answerAsk(env.ask.id, { answer: 'mine' });
  await env.engine.tick();
  await env.engine.tick();
  const errors = () => env.repo.logFor('S-1').filter(e => e.action === 'herdr.error' && e.reason!.includes(env.turn.paneId!));
  expect(errors()).toHaveLength(1);
  env.herdr.closePane = close;
  await env.engine.tick();
  expect(await paneThere(env, env.turn.paneId)).toBe(false);
  expect(errors()).toHaveLength(1);
});
