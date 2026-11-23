import { afterEach, expect, test } from 'bun:test';
import { stats } from '../../src/engine/views';
import type { Repo } from '../../src/store/repo';
import type { RunState, Seat, StageRun } from '../../src/types';
import { setup, teardown, tempProject } from './helpers';

afterEach(teardown);

const runOf = (repo: Repo, ticket: string, stageId: string, persona: string | null, state: RunState, extra: Partial<StageRun> = {}): StageRun => repo.insertRun({
  ticket, stageId, n: repo.runsFor(ticket).length + 1, round: 1, persona, paneId: null, state, proof: null, summary: null, lastOutput: null,
  startedAt: 0, endedAt: null, terminalId: null, gateAt: null, stops: 0, stopCause: null, transcript: null, tokens: null, cacheTokens: null, audit: null, lastTrees: null, session: null, limited: 0, limitUntil: null, ...extra,
});

const turnOf = (repo: Repo, project: string, tokens: number | null) => repo.insertTurn({
  project, ticket: 'S-1', askId: 1, persona: 'dispatcher', paneId: null, terminalId: null, state: 'ended', outcome: 'proposed',
  transcript: null, tokens, cacheTokens: 0, startedAt: 0, endedAt: 1,
});

test('a persona and stage row counts runs, passes, rejects, rounds, tokens and time', async () => {
  const { repo, engine } = await setup();
  await engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: '' });
  runOf(repo, 'S-1', 'review', 'skeptic', 'rejected', { round: 1, tokens: 100, startedAt: 1_000, endedAt: 61_000 });
  runOf(repo, 'S-1', 'review', 'skeptic', 'passed', { round: 2, tokens: 200, proof: 'reported', startedAt: 100_000, endedAt: 190_000 });
  runOf(repo, 'S-1', 'build', 'minimalist', 'passed', { round: 3, proof: 'verified', startedAt: 0, endedAt: 1_000 });
  runOf(repo, 'S-1', 'build', 'minimalist', 'working', { round: 1, startedAt: 5_000 }); // not ended: no time yet
  runOf(repo, 'S-1', 'test', null, 'passed', { proof: 'verified' }); // a human's stage: no persona, no row
  expect(stats(repo).personas.find(r => r.persona === 'skeptic' && r.stage === 'review')).toEqual({
    persona: 'skeptic', stage: 'review', runs: 2, passes: 1, rejects: 1, attempts: 3, tokens: 300, ms: 150_000, proof: { verified: 0, judged: 0, reported: 1 },
  });
  expect(stats(repo).personas).toEqual([
    { persona: 'minimalist', stage: 'build', runs: 2, passes: 1, rejects: 0, attempts: 4, tokens: null, ms: 1_000, proof: { verified: 1, judged: 0, reported: 0 } },
    expect.objectContaining({ persona: 'skeptic', stage: 'review' }),
  ]);
  expect(stats(repo, 'other').personas).toEqual([]);
});

const seatOf = (repo: Repo, run: StageRun, role: Seat['role'], persona: string, extra: Partial<Seat> = {}): Seat => repo.insertSeat({
  ticket: run.ticket, runId: run.id, role, persona, try: 1, round: 1, paneId: null, terminalId: null, state: 'ended', outcome: 'done', transcript: null, tokens: null, cacheTokens: null,
  startedAt: 0, endedAt: null, ...extra,
});

test('reviewer and judge seats are counted for their persona and stage', async () => {
  const { repo, engine } = await setup();
  await engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: '' });
  const panel = runOf(repo, 'S-1', 'review', null, 'passed', { proof: 'judged', startedAt: 0, endedAt: 5_000 }); // the panel's own run has no persona: no row
  seatOf(repo, panel, 'reviewer', 'skeptic', { tokens: 40, startedAt: 2_000, endedAt: 3_000 });
  seatOf(repo, panel, 'reviewer', 'planner2', { outcome: 'timed_out', tokens: 10, startedAt: 0, endedAt: 500 });
  seatOf(repo, panel, 'reviewer', 'coverage', { state: 'working', outcome: null }); // still at work: a run, no tokens or time yet
  seatOf(repo, panel, 'reviewer', 'security', { state: 'queued', outcome: null, startedAt: null }); // waits for a slot: no run yet
  seatOf(repo, panel, 'reviewer', 'standards', { outcome: 'cancelled', startedAt: null, endedAt: 9 }); // cancelled before it started: no run
  seatOf(repo, panel, 'reviewer', 'coverage', { outcome: 'cancelled', startedAt: null, endedAt: 9, try: 2 });
  const built = runOf(repo, 'S-1', 'build', 'minimalist', 'passed', { proof: 'judged', tokens: 100, startedAt: 0, endedAt: 1_000 });
  seatOf(repo, built, 'judge', 'skeptic', { tokens: 5, startedAt: 0, endedAt: 200 });
  const row = (persona: string, stage: string) => stats(repo).personas.find(r => r.persona === persona && r.stage === stage);
  expect(row('skeptic', 'review')).toMatchObject({ runs: 1, passes: 1, tokens: 40, ms: 1000 });
  expect(row('skeptic', 'review')).toEqual({ persona: 'skeptic', stage: 'review', runs: 1, passes: 1, rejects: 0, attempts: 0, tokens: 40, ms: 1000, proof: { verified: 0, judged: 1, reported: 0 } }); // E-M10 (K9): the panel's pass is its finished reviewers' proof
  expect(row('planner2', 'review')).toMatchObject({ runs: 1, passes: 0, tokens: 10 });
  expect(row('coverage', 'review')).toMatchObject({ runs: 1, passes: 0, tokens: null, ms: 0 });
  expect([row('security', 'review'), row('standards', 'review')]).toEqual([undefined, undefined]);
  expect(row('skeptic', 'build')).toMatchObject({ runs: 1, passes: 1, tokens: 5 });
  expect(row('minimalist', 'build')).toMatchObject({ runs: 1, passes: 1, tokens: 100, proof: { verified: 0, judged: 1, reported: 0 } }); // the judged run itself is the builder's
  expect(stats(repo, 'other').personas).toEqual([]);
});

test('supervisor stats per project', async () => {
  const { repo, engine } = await setup();
  await engine.addProject(tempProject({ name: 'other' }));
  const a = turnOf(repo, 'shop', 100);
  const b = turnOf(repo, 'shop', 200);
  turnOf(repo, 'shop', null);
  turnOf(repo, 'other', null);
  repo.insertProposal({ askId: 1, turnId: a.id, answer: 'x', source: 'ticket.md', sourceOk: true, state: 'applied' });
  repo.insertProposal({ askId: 2, turnId: b.id, answer: 'y', source: 'ticket.md', sourceOk: false, state: 'open' });
  expect(stats(repo).supervisors).toEqual([
    { project: 'other', turns: 1, proposals: 0, applied: 0, tokens: null },
    { project: 'shop', turns: 3, proposals: 2, applied: 1, tokens: 300 },
  ]);
  expect(stats(repo, 'shop').supervisors).toEqual([{ project: 'shop', turns: 3, proposals: 2, applied: 1, tokens: 300 }]);
});
