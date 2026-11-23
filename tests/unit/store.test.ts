import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/store/db';
import { seatCtl, seatDir, seatIdOf, seatsDir, ticketDir } from '../../src/paths';
import { Repo } from '../../src/store/repo';
import type { PrRow } from '../../src/types';

const repo = () => new Repo(openDb(':memory:'));
const ticket = { key: 'SHOP-1', project: 'shop', title: 't', state: 'new', stageId: null, dry: false, config: null, queuedSeq: null, budgetGrants: 0, auto: null, takenOver: false, kind: 'ticket', flow: null } as const;
const runExtras = { terminalId: null, gateAt: null, stops: 0, stopCause: null, transcript: null, tokens: null, cacheTokens: null,
  audit: null, lastTrees: null, session: null, limited: 0, limitUntil: null };

test('ticket round trip keeps config snapshot as JSON', () => {
  const r = repo();
  r.insertTicket({ ...ticket, config: { name: 'shop', stages: [] } as any });
  expect(r.getTicket('SHOP-1')!.config!.name).toBe('shop');
  r.setTicketState('SHOP-1', 'queued');
  expect(r.getTicket('SHOP-1')!.state).toBe('queued');
});
test('duplicate ticket key throws', () => {
  const r = repo(); r.insertTicket(ticket);
  expect(() => r.insertTicket(ticket)).toThrow();
});
test('asks open then answered', () => {
  const r = repo(); r.insertTicket(ticket);
  const a = r.insertAsk({ ticket: 'SHOP-1', runId: null, type: 'choice', title: 'x', body: '', options: ['a', 'b'], kind: 'agent', subject: null });
  expect(r.openAsks().length).toBe(1);
  r.answerAsk(a.id, 'a', 'because');
  expect(r.openAsks().length).toBe(0);
  expect(r.getAsk(a.id)!.note).toBe('because');
});
test('log is append-only and ordered', () => {
  const r = repo();
  r.log({ ticket: 'SHOP-1', actor: 'daemon', action: 'start' });
  r.log({ ticket: 'SHOP-1', actor: 'human', action: 'pause', reason: 'lunch' });
  expect(r.logFor('SHOP-1').map(e => e.action)).toEqual(['start', 'pause']);
});
test('openDb twice on one file is harmless', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drover-'));
  try {
    const f = join(dir, 'store.db');
    openDb(f).close(); expect(() => openDb(f).close()).not.toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the tables on hot paths are indexed', () => {
  const db = openDb(':memory:');
  const names = (db.query(`SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name`).all() as { name: string }[]).map(r => r.name);
  expect(names).toEqual(['idx_asks_run', 'idx_asks_ticket_state', 'idx_grants_run', 'idx_log_ticket_action', 'idx_proposals_ask', 'idx_runs_ticket', 'idx_seats_run', 'idx_turns_ask', 'idx_turns_project']);
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 5 });
});

test('ticket rows without their config snapshot, and daemon-level log entries', () => {
  const r = repo();
  r.insertTicket({ ...ticket, config: { name: 'shop', stages: [] } as any });
  expect(r.ticketRows()).toEqual([{ key: 'SHOP-1', project: 'shop', state: 'new', kind: 'ticket', queuedSeq: null }]);
  r.log({ ticket: null, actor: 'daemon', action: 'herdr.error' });
  r.log({ ticket: 'SHOP-1', actor: 'daemon', action: 'x' });
  expect(r.logFor(null).map(e => e.action)).toEqual(['herdr.error']);
});

test('queueTicket numbers tickets in call order', () => {
  const r = repo();
  r.insertTicket(ticket); r.insertTicket({ ...ticket, key: 'SHOP-2' });
  r.queueTicket('SHOP-1', 'build'); r.queueTicket('SHOP-2'); r.queueTicket('SHOP-1');
  const [a, b] = [r.getTicket('SHOP-1')!, r.getTicket('SHOP-2')!];
  expect(b.queuedSeq).toBeLessThan(a.queuedSeq!);
  expect(a).toMatchObject({ stageId: 'build', state: 'new' });
  expect(b.stageId).toBeNull();
});
test('an answer keeps its reason and its time', () => {
  const r = repo(); r.insertTicket(ticket);
  const ask = r.insertAsk({ ticket: 'SHOP-1', runId: null, type: 'approve', title: 'x', body: '', options: [], kind: 'grant', subject: null });
  expect(ask).toMatchObject({ why: null, answeredAt: null });
  expect(r.getAsk(ask.id)).toEqual(ask);
  r.answerAsk(ask.id, 'approve', null, 'the migration is additive');
  expect(r.getAsk(ask.id)).toMatchObject({ why: 'the migration is additive', answeredAt: expect.any(Number) });
  const plain = r.insertAsk({ ticket: 'SHOP-1', runId: null, type: 'approve', title: 'y', body: '', options: [], kind: 'gate', subject: null });
  r.answerAsk(plain.id, 'approve', 'ok');
  expect(r.getAsk(plain.id)).toMatchObject({ note: 'ok', why: null });
});
test('markAsk sets one column', () => {
  const r = repo(); r.insertTicket(ticket);
  const a = r.insertAsk({ ticket: 'SHOP-1', runId: null, type: 'question', title: 'x', body: '', options: [], kind: 'agent', subject: null });
  expect(a).toMatchObject({ appliedAt: null, deliveredAt: null, deferredAt: null });
  const before = Date.now();
  r.markAsk(a.id, 'delivered');
  const got = r.getAsk(a.id)!;
  expect(got.deliveredAt).toBeGreaterThanOrEqual(before);
  expect(got).toMatchObject({ appliedAt: null, deferredAt: null, kind: 'agent', subject: null });
});
test('new ticket, run and worktree fields round trip', () => {
  const r = repo(); r.insertTicket({ ...ticket, budgetGrants: 2 });
  r.updateTicket('SHOP-1', { budgetGrants: 3 });
  expect(r.getTicket('SHOP-1')).toMatchObject({ budgetGrants: 3, queuedSeq: null });
  const run = r.insertRun({ ticket: 'SHOP-1', stageId: 'build', n: 1, round: 1, persona: 'm', paneId: null, state: 'working', proof: null, summary: null, lastOutput: null, startedAt: 1, endedAt: null, ...runExtras });
  r.updateRun(run.id, { terminalId: 't7', gateAt: 9, stops: 1, stopCause: 'timed out', transcript: '/x.jsonl', tokens: 120, cacheTokens: 80 });
  expect(r.getRun(run.id)).toMatchObject({ terminalId: 't7', gateAt: 9, stops: 1, stopCause: 'timed out', transcript: '/x.jsonl', tokens: 120, cacheTokens: 80 });
  const wt = { ticket: 'SHOP-1', repo: 'api', path: '/wt', workspaceId: 'w1', rootPaneId: 'w1:p1', branch: 'b', setupDone: false, kept: true };
  r.upsertWorktree(wt);
  expect(r.worktreesFor('SHOP-1')[0]!.kept).toBe(true);
  r.upsertWorktree({ ...wt, kept: false });
  expect(r.worktreesFor('SHOP-1')[0]!.kept).toBe(false);
});
test('grants round trip and filter by run', () => {
  const r = repo();
  const g = r.insertGrant({ ticket: 'SHOP-1', runId: 1, kind: 'once', key: 'bash:git push', detail: 'git push', state: 'pending', askId: null });
  r.insertGrant({ ticket: 'SHOP-1', runId: 2, kind: 'file', key: 'write:/a', detail: '/a', state: 'granted', askId: 4 });
  r.insertGrant({ ticket: 'SHOP-2', runId: 3, kind: 'once', key: 'k', detail: 'd', state: 'pending', askId: null });
  expect(r.grantsForRun(1)).toEqual([g]);
  expect(r.grantsForTicket('SHOP-1').map(x => x.runId)).toEqual([1, 2]);
  r.updateGrant(g.id, { state: 'granted', askId: 9 });
  expect(r.grantsForRun(1)).toEqual([{ ...g, state: 'granted', askId: 9 }]);
});

test('turns and proposals round trip', () => {
  const r = repo();
  const t = r.insertTurn({ project: 'shop', ticket: 'S-1', askId: 1, persona: 'dispatcher', paneId: null, terminalId: null, state: 'starting', outcome: null, transcript: null, tokens: null, cacheTokens: null, startedAt: 1, endedAt: null });
  expect(r.liveTurns().map(x => x.id)).toEqual([t.id]);
  expect(r.getTurn(t.id)).toEqual(t);
  r.updateTurn(t.id, { paneId: 'w1:p2', tokens: 5 });
  r.setTurnState(t.id, 'working', {});
  expect(r.liveTurns().map(x => x.paneId)).toEqual(['w1:p2']);
  expect(() => r.updateTurn(t.id, { state: 'ended' } as any)).toThrow('a patch cannot change the state');
  const p = r.insertProposal({ askId: 1, turnId: t.id, answer: 'in-process', source: '/t/ticket.md', sourceOk: true, state: 'open' });
  expect(r.proposalFor(1)).toEqual(p);
  expect(r.proposalFor(2)).toBeNull();
  const p2 = r.insertProposal({ askId: 1, turnId: t.id, answer: 'queue', source: '/t/ticket.md', sourceOk: false, state: 'open' });
  expect(r.proposalFor(1)).toEqual(p2);
  r.updateProposal(p2.id, { state: 'applied' });
  expect(r.proposalFor(1)!.state).toBe('applied');
  r.setTurnState(t.id, 'ended', { outcome: 'proposed', endedAt: 2 });
  expect(r.liveTurns()).toEqual([]);
  expect(r.turnsForAsk(1).map(x => x.outcome)).toEqual(['proposed']);
  expect(r.turnsForProject('shop').length).toBe(1);
  expect(r.turnsForProject('other')).toEqual([]);
});

test('project auto and supervisor tokens', () => {
  const r = repo();
  r.addProject('shop', '/p');
  r.setProjectAuto('shop', true);
  r.setSupervisorTokens('shop', 100);
  expect(r.getProject('shop')).toEqual({ name: 'shop', path: '/p', auto: true, supervisorTokens: 100, defaultFlow: null }); // no default flow stored yet
  r.setDefaultFlow('shop', 'feature');
  expect(r.listProjects()).toEqual([{ name: 'shop', path: '/p', auto: true, supervisorTokens: 100, defaultFlow: 'feature' }]);
  r.addProject('shop', '/q');
  expect(r.getProject('shop')).toMatchObject({ path: '/q', auto: true, supervisorTokens: 100, defaultFlow: 'feature' });
});

test('a ticket keeps auto and takenOver', () => {
  const r = repo();
  r.insertTicket({ ...ticket, auto: true, takenOver: true });
  expect(r.getTicket('SHOP-1')).toMatchObject({ auto: true, takenOver: true });
  r.updateTicket('SHOP-1', { auto: null, takenOver: false });
  expect(r.getTicket('SHOP-1')).toMatchObject({ auto: null, takenOver: false });
  r.updateTicket('SHOP-1', { auto: false });
  expect(r.getTicket('SHOP-1')!.auto).toBe(false);
});

test('main workspaces are recorded once per checkout', () => {
  const r = repo();
  r.recordMainWorkspace('/repo/api', 'w1', 'term_1');
  r.recordMainWorkspace('/repo/api', 'w2', 'term_2');
  r.recordMainWorkspace('/repo/web', 'w3', 'term_3');
  expect(r.mainWorkspaces()).toEqual([{ repoPath: '/repo/api', workspaceId: 'w2', terminalId: 'term_2' }, { repoPath: '/repo/web', workspaceId: 'w3', terminalId: 'term_3' }]);
  r.dropMainWorkspace('/repo/api');
  expect(r.mainWorkspaces()).toEqual([{ repoPath: '/repo/web', workspaceId: 'w3', terminalId: 'term_3' }]);
});

const seat = { ticket: 'S-1', runId: 1, role: 'reviewer', persona: 'skeptic', try: 1, round: 1, paneId: null, terminalId: null, state: 'queued', outcome: null, transcript: null, tokens: null, cacheTokens: null, startedAt: null, endedAt: null } as const;

test('seats and prs round trip', () => {
  const r = repo();
  const s = r.insertSeat(seat);
  expect(r.getSeat(s.id)).toEqual({ ...seat, id: s.id });
  expect(r.liveSeats().map(x => x.id)).toEqual([s.id]);
  r.upsertPr({ ticket: 'S-1', repo: 'api', branch: 'feat/S-1-x', remote: 'origin', remoteUrl: '/r/api.git', state: 'new', url: null, number: null, head: null, seen: { comments: [], failedHead: null } });
  expect(r.prsFor('S-1')[0]).toMatchObject({ state: 'new', seen: { comments: [], failedHead: null } });
  expect(r.prsFor('S-2')).toEqual([]);
});

test('a seat is patched without its state, listed by run and by ticket, and live until it has ended', () => {
  const r = repo();
  const a = r.insertSeat(seat);
  const b = r.insertSeat({ ...seat, runId: 2, role: 'judge', state: 'working' });
  const c = r.insertSeat({ ...seat, ticket: 'S-2', runId: 3, state: 'starting' });
  r.updateSeat(a.id, { paneId: 'w1:p2', terminalId: 'term_1', tokens: 7, cacheTokens: 2, transcript: '/t.jsonl', startedAt: 5 });
  expect(r.getSeat(a.id)).toMatchObject({ state: 'queued', paneId: 'w1:p2', terminalId: 'term_1', tokens: 7, cacheTokens: 2, transcript: '/t.jsonl', startedAt: 5 });
  expect(() => r.updateSeat(a.id, { try: 2, state: 'ended' } as any)).toThrow('a patch cannot change the state');
  expect(r.getSeat(a.id)).toMatchObject({ state: 'queued', try: 1 });
  r.setSeatState(b.id, 'ended', { outcome: 'done', endedAt: 9 });
  expect(r.getSeat(b.id)).toMatchObject({ state: 'ended', outcome: 'done', endedAt: 9, role: 'judge' });
  expect(r.liveSeats().map(x => x.id)).toEqual([a.id, c.id]);
  expect(r.seatsForRun(2).map(x => x.id)).toEqual([b.id]);
  expect(r.seatsForTicket('S-1').map(x => x.id)).toEqual([a.id, b.id]);
  expect(r.getSeat(99)).toBeNull();
});

test('a pr row is replaced by its ticket and repo, and found by its url', () => {
  const r = repo();
  const row: PrRow = { ticket: 'S-1', repo: 'api', branch: 'feat/S-1-x', remote: 'origin', remoteUrl: null, state: 'new', url: null, number: null, head: null, seen: { comments: [], failedHead: null } };
  r.upsertPr(row);
  r.upsertPr({ ...row, repo: 'web' });
  const open: PrRow = { ...row, remoteUrl: '/r/api.git', state: 'open', url: 'https://github.com/acme/api/pull/7', number: 7, head: 'abc', seen: { comments: ['c1'], failedHead: 'abc' } };
  r.upsertPr(open);
  expect(r.prsFor('S-1')).toEqual([open, { ...row, repo: 'web' }]);
  expect(r.prByUrl('https://github.com/acme/api/pull/7')).toEqual([open]);
  expect(r.prByUrl('https://github.com/acme/api/pull/8')).toEqual([]);
});

test('a limit hold round trips and is dropped', () => {
  const r = repo();
  r.setHold({ kind: 'claude', since: 1000, resetsAt: 5000, probeAt: null, asked: false });
  expect(r.getHold('claude')).toEqual({ kind: 'claude', since: 1000, resetsAt: 5000, probeAt: null, asked: false });
  r.setHold({ kind: 'claude', since: 1000, resetsAt: null, probeAt: 7000, asked: true });
  expect(r.holds()).toEqual([{ kind: 'claude', since: 1000, resetsAt: null, probeAt: 7000, asked: true }]);
  expect(r.getHold('codex')).toBeNull(); r.dropHold('claude'); expect(r.holds()).toEqual([]);
});

test('the new run fields round trip', () => {
  const r = repo();
  const run = r.insertRun({ ticket: 'S-1', stageId: 'build', n: 1, round: 1, persona: 'm', paneId: null, state: 'working', proof: null, summary: null, lastOutput: null, startedAt: 0, endedAt: null, ...runExtras });
  expect(r.getRun(run.id)).toMatchObject({ audit: null, lastTrees: null, session: null, limited: 0, limitUntil: null });
  r.updateRun(run.id, { audit: { trees: '[["api","t1"]]', trace: 'h1' }, lastTrees: '[["api","t1"]]', session: 'a'.repeat(8), limited: 2, limitUntil: 9000 });
  expect(r.getRun(run.id)).toMatchObject({ audit: { trees: '[["api","t1"]]', trace: 'h1' }, lastTrees: '[["api","t1"]]', session: 'a'.repeat(8), limited: 2, limitUntil: 9000 });
  r.updateRun(run.id, { audit: null });
  expect(r.getRun(run.id)!.audit).toBeNull();
  const full = r.insertRun({ ...run, n: 2, audit: { trees: 't', trace: 'h' }, lastTrees: 't', session: 's', limited: 1, limitUntil: 5 });
  expect(r.getRun(full.id)).toMatchObject({ audit: { trees: 't', trace: 'h' }, lastTrees: 't', session: 's', limited: 1, limitUntil: 5 });
});

test('a ticket keeps its kind and flow', () => {
  const r = repo();
  r.insertTicket({ ...ticket, kind: 'loop', flow: null });
  r.insertTicket({ ...ticket, key: 'SHOP-2', flow: 'bug' });
  expect(r.getTicket('SHOP-1')).toMatchObject({ kind: 'loop', flow: null });
  expect(r.getTicket('SHOP-2')).toMatchObject({ kind: 'ticket', flow: 'bug' });
  r.updateTicket('SHOP-2', { flow: 'feature' });
  expect(r.getTicket('SHOP-2')!.flow).toBe('feature');
});

test('a seat has its own directory in the ticket folder and a control directory in the state directory', () => {
  expect(seatsDir('/st')).toBe('/st/seats');
  expect(seatCtl(7, '/st')).toBe('/st/seats/7');
  expect(seatDir('S-1', 7)).toBe(join(ticketDir('S-1'), 'seat-7'));
  expect(seatIdOf(seatDir('S-1', 7))).toBe(7);
  for (const path of ['/t/S-1/seat-0', '/t/S-1/seat-07', '/t/S-1/sup-7', '/t/S-1/seat-7x', '/t/S-1/seat-7/findings.json', '/t/S-1/seat-']) expect(seatIdOf(path)).toBeNull();
});
