import { afterEach, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { call } from '../../src/daemon/client';
import { flowConfig, loadProject } from '../../src/config/project';
import { propose } from '../../src/engine/proposals';
import type { InboxLineRow, StatsData } from '../../src/cli/format';
import { boardView, type InboxRow, inboxRows, stats, ticketMark } from '../../src/engine/views';
import type { ProjectConfig, PrRow, RunState, Seat, StageRun, Ticket, TicketState } from '../../src/types';
import { atStage, BUG_FLOW, liveRun, setup, teardown, withFlows, withSupervisor } from './helpers';
import { serve, stopServers } from './helpers-server';

afterEach(async () => {
  await stopServers();
  teardown();
});

/** An engine with project shop and nothing started: tickets and runs are written to the store as a test needs them. */
async function store(overrides: Record<string, unknown> = {}) {
  const env = await setup(overrides);
  const config = loadProject(env.projectRoot);
  let seq = 0;
  const ticket = (key: string, state: TicketState, extra: Partial<Ticket> = {}): Ticket => {
    const t: Ticket = {
      key, project: 'shop', title: `Title ${key}`, state, stageId: state === 'new' ? null : 'build', dry: false, config: state === 'new' ? null : config,
      queuedSeq: state === 'new' ? null : ++seq, budgetGrants: 0, auto: null, takenOver: false, kind: 'ticket', flow: null, ...extra,
    };
    env.repo.insertTicket(t);
    return t;
  };
  const run = (key: string, state: RunState, extra: Partial<StageRun> = {}): StageRun => env.repo.insertRun({
    ticket: key, stageId: 'build', n: env.repo.runsFor(key).length + 1, round: 1, persona: 'minimalist', paneId: null, state, proof: null, summary: null,
    lastOutput: null, startedAt: 0, endedAt: null, terminalId: null, gateAt: null, stops: 0, stopCause: null, transcript: null, tokens: null, cacheTokens: null, audit: null, lastTrees: null, session: null, limited: 0, limitUntil: null, ...extra,
  });
  const flow = (...ids: string[]): ProjectConfig => ({ ...config, stages: ids.map(id => ({ ...config.stages[0]!, id })) });
  const seat = (r: StageRun, persona: string, state: Seat['state'], extra: Partial<Seat> = {}): Seat => env.repo.insertSeat({
    ticket: r.ticket, runId: r.id, role: 'reviewer', persona, try: 1, round: 1, paneId: null, terminalId: null, state, outcome: null, transcript: null, tokens: null, cacheTokens: null,
    startedAt: 0, endedAt: null, ...extra,
  });
  const pull = (key: string, url: string | null, state: PrRow['state'], repoName = 'api'): void => env.repo.upsertPr({
    ticket: key, repo: repoName, branch: 'b', remote: 'origin', remoteUrl: null, state, url, number: 1, head: null, seen: { comments: [], failedHead: null },
  });
  return { ...env, config, ticket, run, flow, seat, pull };
}

test('marks follow the spec\'s legend', async () => {
  const { repo, ticket, run } = await store();
  const working = ticket('S-1', 'active');
  run('S-1', 'working');
  const waiting = ticket('S-2', 'waiting_human');
  const takenOver = ticket('S-3', 'paused', { takenOver: true });
  run('S-3', 'working');
  const failed = ticket('S-4', 'failed');
  const queued = ticket('S-5', 'queued');
  expect([working, waiting, takenOver, failed, queued].map(t => ticketMark(repo, t))).toEqual(['*', '^', '=', '!', ' ']);
  expect(boardView(repo).projects[0]!.tickets).toEqual([
    { key: 'S-1', title: 'Title S-1', stageId: 'build', mark: '*', takenOver: false, auto: null, prs: [], seats: 0, held: null, vaultFailed: false },
    { key: 'S-2', title: 'Title S-2', stageId: 'build', mark: '^', takenOver: false, auto: null, prs: [], seats: 0, held: null, vaultFailed: false },
    { key: 'S-3', title: 'Title S-3', stageId: 'build', mark: '=', takenOver: true, auto: null, prs: [], seats: 0, held: null, vaultFailed: false },
    { key: 'S-4', title: 'Title S-4', stageId: 'build', mark: '!', takenOver: false, auto: null, prs: [], seats: 0, held: null, vaultFailed: false },
    { key: 'S-5', title: 'Title S-5', stageId: 'build', mark: ' ', takenOver: false, auto: null, prs: [], seats: 0, held: null, vaultFailed: false },
  ]);
});

test('a failed ticket shows once, as its ask with !', async () => {
  const { repo, herdr, engine } = await serve();
  await engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: '' });
  await engine.startTicket('S-1');
  herdr.failNext('splitPane');
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ok' }); // spec cannot be launched
  expect(repo.getTicket('S-1')!.state).toBe('failed');
  const rows = inboxRows(repo);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: 'failed', mark: '!', ticket: 'S-1', stageId: 'spec', proposal: null });
  expect(await call('failed', {}, { autoStart: false })).toEqual([]);
  expect((await call<{ id: number }[]>('inbox', {}, { autoStart: false })).map(r => r.id)).toEqual([rows[0]!.id]);
});

test('the inbox row carries the open proposal', async () => {
  const env = await atStage('S-1', 'build', undefined, withSupervisor());
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  expect(inboxRows(env.repo)).toMatchObject([{ id: ask.id, mark: '^', stageId: 'build', proposal: null }]);
  const turn = env.repo.liveTurns()[0]!;
  const p = await env.engine.op(core => propose(core, turn.id, { askId: ask.id, answer: 'the job queue', source: 'ticket.md' }));
  expect(inboxRows(env.repo)).toMatchObject([{ id: ask.id, type: 'question', title: 'Which queue?', proposal: { id: p!.id, answer: 'the job queue', source: 'ticket.md', sourceOk: true } }]);
  expect(Object.keys(inboxRows(env.repo)[0]!.proposal!).sort()).toEqual(['answer', 'id', 'source', 'sourceOk']);
  expect(inboxRows(env.repo, 'other')).toEqual([]);
  await env.engine.answerAsk(ask.id, { answer: 'the mail queue' });
  expect(inboxRows(env.repo)).toEqual([]);
});

test('board columns follow the earliest ticket\'s flow, others appended', async () => {
  const { repo, ticket, run, flow } = await store();
  ticket('S-1', 'active', { config: flow('intake', 'triage', 'build', 'ship') });
  run('S-1', 'working', { startedAt: 20 });
  ticket('S-2', 'done', { config: flow('intake', 'spec', 'build') });
  run('S-2', 'passed', { startedAt: 10, endedAt: 15 });
  ticket('S-3', 'new');
  expect(boardView(repo).projects[0]!.columns).toEqual(['intake', 'spec', 'build', 'triage', 'ship']);
});

test('header counts: 3/5 active, 2/8 agents; the supervisor working and its budget', async () => {
  const { repo, ticket, run, config } = await store();
  ticket('S-1', 'active', { config: { ...config, limits: { ...config.limits, maxActiveTickets: 2, maxAgents: 2 } } });
  run('S-1', 'working', { startedAt: 1 });
  ticket('S-2', 'active', { config: { ...config, supervisor: 'dispatcher' } });
  run('S-2', 'checking', { startedAt: 2 });
  ticket('S-3', 'active');
  run('S-3', 'waiting_gate', { startedAt: 0, persona: null });
  ticket('S-4', 'queued');
  run('S-4', 'interrupted', { startedAt: 0, endedAt: 1 });
  ticket('S-5', 'paused'); // its agent still works, but holds no slot: max_agents does not count it (schedule.ts slotFree)
  run('S-5', 'working', { startedAt: 0 });
  repo.setSupervisorTokens('shop', 1000);
  repo.insertTurn({ project: 'shop', ticket: 'S-1', askId: 1, persona: 'dispatcher', paneId: null, terminalId: null, state: 'ended', outcome: 'declined',
    transcript: null, tokens: 400, cacheTokens: 0, startedAt: 0, endedAt: 1 });
  repo.insertTurn({ project: 'shop', ticket: 'S-2', askId: 2, persona: 'dispatcher', paneId: null, terminalId: null, state: 'working', outcome: null,
    transcript: null, tokens: 700, cacheTokens: 0, startedAt: 2, endedAt: null });
  repo.setProjectAuto('shop', true);
  const view = boardView(repo).projects[0]!;
  expect(view).toMatchObject({ name: 'shop', active: 3, maxActive: 5, agents: 2, maxAgents: 8, auto: true });
  expect(view.supervisor).toEqual({ persona: 'dispatcher', working: true, over: true, tokens: 1100, cap: 1000 });
});

test('a project with no ticket started has the default limits, no supervisor and no tokens', async () => {
  const { repo } = await store();
  expect(boardView(repo)).toEqual({ projects: [{
    name: 'shop', active: 0, maxActive: 5, agents: 0, maxAgents: 8, auto: false,
    supervisor: { persona: null, working: false, over: false, tokens: null, cap: 2_000_000 }, columns: [], tickets: [], flows: [], reviews: [], inbox: [], limits: [],
  }] });
  expect(boardView(repo, 'other')).toEqual({ projects: [] });
});

test('done, cancelled and new tickets are not on the board', async () => {
  const { repo, ticket } = await store();
  ticket('S-1', 'done');
  ticket('S-2', 'cancelled');
  ticket('S-3', 'new');
  ticket('S-4', 'waiting_human', { auto: true });
  ticket('S-5', 'queued');
  repo.queueTicket('S-4'); // last in line now
  expect(boardView(repo).projects[0]!.tickets.map(t => [t.key, t.auto])).toEqual([['S-5', null], ['S-4', true]]);
});

test('a review ticket is in reviews, not in the columns', async () => {
  const { repo, ticket, run, flow, pull } = await store();
  ticket('S-1', 'active');
  run('S-1', 'working', { startedAt: 1 });
  ticket('api-pr-17', 'active', { kind: 'review', title: 'api#17: Add cart', stageId: 'brief', config: flow('review', 'brief', 'read') });
  run('api-pr-17', 'working', { stageId: 'brief', startedAt: 2 });
  pull('api-pr-17', 'https://github.com/acme/api/pull/17', 'reviewing');
  ticket('api-pr-9', 'done', { kind: 'review', stageId: 'read' }); // an ended review is off the board, as an ended ticket is
  const view = boardView(repo).projects[0]!;
  expect(view.tickets.map(t => t.key)).toEqual(['S-1']);
  expect(view.reviews).toEqual([{ key: 'api-pr-17', title: 'api#17: Add cart', stageId: 'brief', mark: '*', url: 'https://github.com/acme/api/pull/17', takenOver: false, auto: null }]);
  ticket('web-pr-2', 'paused', { kind: 'review', stageId: 'brief', takenOver: true, auto: true });
  expect(boardView(repo).projects[0]!.reviews[1]).toMatchObject({ key: 'web-pr-2', mark: '=', takenOver: true, auto: true, url: '' });
  expect(view.columns).toEqual(repo.getTicket('S-1')!.config!.stages.map(s => s.id)); // a review's stages are no columns
  expect(view.active).toBe(1); // as max_active_tickets is enforced: a review takes no ticket slot
});

test('a watching ticket is marked ~ and carries its pull request', async () => {
  const { repo, ticket, pull } = await store();
  ticket('S-1', 'watching', { stageId: 'watch' });
  pull('S-1', 'https://github.com/acme/api/pull/1', 'open');
  pull('S-1', 'https://github.com/acme/web/pull/2', 'merged', 'web'); // only what is open
  pull('S-1', null, 'pushed', 'docs');
  const view = boardView(repo).projects[0]!;
  expect(view.tickets[0]).toMatchObject({ mark: '~', prs: ['https://github.com/acme/api/pull/1'] });
});

test('the agents count includes live seats', async () => {
  const { repo, ticket, run, seat } = await store();
  ticket('S-1', 'active', { stageId: 'review' });
  const panel = run('S-1', 'working', { stageId: 'review', persona: null });
  seat(panel, 'skeptic', 'working');
  seat(panel, 'security', 'working');
  seat(panel, 'coverage', 'queued');
  seat(panel, 'standards', 'ended', { outcome: 'done', endedAt: 1 });
  ticket('S-2', 'active');
  run('S-2', 'working', { startedAt: 1 });
  const view = boardView(repo).projects[0]!;
  expect(view.agents).toBe(3);
  expect(view.tickets.find(t => t.key === 'S-1')!.seats).toBe(3);
  expect(view.tickets.find(t => t.key === 'S-2')!.seats).toBe(0);
});

test('a one-off loop is a ticket on the board, in a column of its own stage', async () => {
  const { repo, ticket, run, flow } = await store();
  ticket('LOOP-1', 'active', { kind: 'loop', stageId: 'loop', config: flow('loop') });
  run('LOOP-1', 'working', { stageId: 'loop' });
  const view = boardView(repo).projects[0]!;
  expect(view.columns).toEqual(['loop']);
  expect(view.tickets).toMatchObject([{ key: 'LOOP-1', stageId: 'loop', mark: '*' }]);
  expect(view.reviews).toEqual([]);
});

test('a ticket of another flow is in its flow row, not in the columns', async () => {
  const { repo, config, ticket, run, projectRoot } = await store(withFlows([...BUG_FLOW, { id: 'ship', owner: 'human', instructions: 'prompts/manual-test.md' }]));
  const bug = flowConfig(config, 'bug')!;
  ticket('F-1', 'active', { flow: 'feature', config: flowConfig(config, 'feature') });
  ticket('B-1', 'active', { flow: 'bug', stageId: 'review', config: bug });
  run('B-1', 'working', { stageId: 'review' });
  ticket('F-2', 'active', { flow: null }); // started before a flow was recorded at start: counted as the default flow's
  ticket('B-2', 'new', { flow: 'bug' }); // not started: off the board
  ticket('B-3', 'done', { flow: 'bug', config: bug }); // ended: off the board
  ticket('LOOP-1', 'active', { kind: 'loop', stageId: 'loop', config: { ...config, stages: [{ ...config.stages[0]!, id: 'loop' }] } }); // a loop has no flow
  ticket('Z-1', 'active', { flow: 'zeta', stageId: 'build', config: bug }); // flows the project had when these started
  ticket('A-1', 'active', { flow: 'alpha', stageId: 'build', config: bug });
  ticket('Z-2', 'queued', { flow: 'zeta', stageId: 'build', config: bug });
  const view = boardView(repo).projects[0]!;
  expect(view.tickets.map(t => t.key)).toEqual(['F-1', 'F-2', 'LOOP-1']);
  expect(view.flows.map(f => [f.name, f.tickets.map(t => t.key)])).toEqual([['alpha', ['A-1']], ['bug', ['B-1']], ['zeta', ['Z-1', 'Z-2']]]); // by flow name, whatever the queue's order
  expect(view.flows[1]).toEqual({ name: 'bug', tickets: [{ key: 'B-1', title: 'Title B-1', stageId: 'review', mark: '*', takenOver: false, auto: null, prs: [], seats: 0, held: null, vaultFailed: false }] });
  expect(view.columns).toEqual(['intake', 'spec', 'build', 'review', 'test', 'pr', 'loop']); // `ship`, a stage of the bug flow alone, is no column
  expect(view.active).toBe(6); // a ticket in a flow row takes a slot as any other
  // The default flow is the one stored for the project (at `project add`, and at each ticket start): the project's file is not read here.
  const file = `${projectRoot}/drover.yaml`;
  writeFileSync(file, 'name: [');
  expect(boardView(repo).projects[0]).toEqual(view);
  repo.setDefaultFlow('shop', 'bug');
  const turned = boardView(repo).projects[0]!;
  expect(turned.tickets.map(t => t.key)).toEqual(['B-1', 'F-2', 'LOOP-1']);
  expect(turned.flows.map(f => [f.name, f.tickets.map(t => t.key)])).toEqual([['alpha', ['A-1']], ['feature', ['F-1']], ['zeta', ['Z-1', 'Z-2']]]);
});

test('a project with no default flow stored takes each ticket\'s own flow for it: no flow row', async () => {
  const { repo, config, ticket } = await store(withFlows());
  repo.addProject('old', '/nowhere'); // as a store of before has it: no default flow
  ticket('O-1', 'active', { project: 'old', flow: 'default' });
  ticket('O-2', 'active', { project: 'old', flow: 'bug', config: flowConfig(config, 'bug') });
  const view = boardView(repo, 'old').projects[0]!;
  expect(view.tickets.map(t => t.key)).toEqual(['O-1', 'O-2']);
  expect(view.flows).toEqual([]);
});

test('a project of top-level stages has no flow row', async () => {
  const { repo, ticket } = await store();
  ticket('S-1', 'active', { flow: 'default' });
  ticket('S-2', 'active', { flow: null });
  const view = boardView(repo).projects[0]!;
  expect(view.tickets.map(t => t.key)).toEqual(['S-1', 'S-2']);
  expect(view.flows).toEqual([]);
});

test('the CLI\'s own row types take the views\' shapes', () => {
  // format.ts declares them by hand (the CLI an agent runs loads no engine code); `bun run typecheck` fails here when the two part ways.
  const rows = (r: InboxRow[]): InboxLineRow[] => r;
  const data = (d: ReturnType<typeof stats>): StatsData => d;
  expect([rows([]), data({ personas: [], supervisors: [] })]).toEqual([[], { personas: [], supervisors: [] }]);
});

test('a limited ticket is marked z, a queued one says the hold it waits for, and the project shows its holds', async () => {
  const { repo, ticket, run } = await store();
  const at = new Date(2026, 10, 22, 10, 0).getTime();
  const limited = ticket('S-1', 'limited');
  run('S-1', 'working');
  ticket('S-2', 'queued');
  ticket('S-3', 'queued', { stageId: 'test' }); // a human's stage: no agent of a held kind
  expect(ticketMark(repo, limited)).toBe('z');
  expect(boardView(repo, undefined, at).projects[0]).toMatchObject({ limits: [], tickets: [{ key: 'S-1', mark: 'z', held: null }, { key: 'S-2', held: null }, { key: 'S-3', held: null }] });
  repo.setHold({ kind: 'fake', since: at, resetsAt: new Date(2026, 10, 22, 14, 10).getTime(), probeAt: null, asked: false });
  repo.setHold({ kind: 'codex', since: at, resetsAt: null, probeAt: at + 60_000, asked: false });
  const view = boardView(repo, undefined, at).projects[0]!;
  expect(view.limits).toEqual(['codex limit, reset unknown', 'fake limit, resets 14:10']);
  expect(view.tickets.map(t => t.held)).toEqual([null, 'fake limit, resets 14:10', null]); // the minimalist is a fake agent
  expect(boardView(repo, undefined, new Date(2026, 10, 22, 14, 11).getTime()).projects[0]!.tickets[1]!.held).toBeNull(); // its reset has passed
});

test('limits and limits.clear over the socket; ping needs no key', async () => {
  const env = await serve();
  const at = Date.now() + 3600_000;
  env.repo.setHold({ kind: 'claude', since: Date.now(), resetsAt: at, probeAt: null, asked: false });
  const view = await call<{ holds: { kind: string; text: string }[]; limited: unknown[]; warnings: string[] }>('limits', {});
  expect(view).toMatchObject({ holds: [{ kind: 'claude', resetsAt: at, text: expect.stringMatching(/^claude limit, resets \d\d:\d\d$/) }], limited: [], warnings: [] });
  await expect(call('limits.clear', { kind: 'gpt' })).rejects.toMatchObject({ code: 'bad_params' });
  await call('limits.clear', { kind: 'claude' });
  expect(env.repo.getHold('claude')).toBeNull();
  expect((await call<{ projects: { limits: string[] }[] }>('board', {})).projects[0]!.limits).toEqual([]);
});
