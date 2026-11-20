import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { RUN_TRANSITIONS, runTo, TICKET_TRANSITIONS, TURN_TRANSITIONS, ticketTo, turnTo } from '../../src/engine/transitions';
import { openDb } from '../../src/store/db';
import { Repo } from '../../src/store/repo';
import type { RunState, TicketState, TurnState } from '../../src/types';

const TICKET_STATES = Object.keys(TICKET_TRANSITIONS) as TicketState[];
const RUN_STATES = Object.keys(RUN_TRANSITIONS) as RunState[];
const TURN_STATES = Object.keys(TURN_TRANSITIONS) as TurnState[];

function repoWithTicket(state: TicketState): Repo {
  const r = new Repo(openDb(':memory:'));
  r.insertTicket({ key: 'S-1', project: 'shop', title: 't', state, stageId: null, dry: false, config: null, queuedSeq: null, budgetGrants: 0, auto: null, takenOver: false });
  return r;
}

function repoWithRun(state: RunState): { r: Repo; id: number } {
  const r = repoWithTicket('active');
  const run = r.insertRun({
    ticket: 'S-1', stageId: 'build', n: 1, round: 1, persona: 'm', paneId: null, state, proof: null, summary: null, lastOutput: null,
    startedAt: 0, endedAt: null, terminalId: null, gateAt: null, stops: 0, stopCause: null, transcript: null, tokens: null, cacheTokens: null,
  });
  return { r, id: run.id };
}

test.each(Object.entries(TICKET_TRANSITIONS))('ticket %s', (from, allowed) => {
  for (const to of TICKET_STATES) {
    const r = repoWithTicket(from as TicketState);
    if (to === from || allowed.includes(to)) {
      ticketTo(r, 'S-1', to);
      expect(r.getTicket('S-1')!.state).toBe(to);
    } else expect(() => ticketTo(r, 'S-1', to)).toThrow(`ticket S-1: ${from} -> ${to}`);
  }
});

test.each(Object.entries(RUN_TRANSITIONS))('run %s', (from, allowed) => {
  for (const to of RUN_STATES) {
    const { r, id } = repoWithRun(from as RunState);
    if (to === from || allowed.includes(to)) {
      runTo(r, id, to);
      expect(r.getRun(id)!.state).toBe(to);
    } else expect(() => runTo(r, id, to)).toThrow(`run ${id}: ${from} -> ${to}`);
  }
});

function repoWithTurn(state: TurnState): { r: Repo; id: number } {
  const r = new Repo(openDb(':memory:'));
  const t = r.insertTurn({ project: 'shop', ticket: 'S-1', askId: 1, persona: 'd', paneId: null, terminalId: null, state, outcome: null, transcript: null, tokens: null, cacheTokens: null, startedAt: 0, endedAt: null });
  return { r, id: t.id };
}

test.each(Object.entries(TURN_TRANSITIONS))('turn %s', (from, allowed) => {
  for (const to of TURN_STATES) {
    const { r, id } = repoWithTurn(from as TurnState);
    if (to === from || allowed.includes(to)) {
      turnTo(r, id, to, { tokens: 3 });
      expect(r.getTurn(id)).toMatchObject({ state: to, tokens: 3 });
    } else {
      expect(() => turnTo(r, id, to, { tokens: 3 })).toThrow(`turn ${id}: ${from} -> ${to}`);
      expect(r.getTurn(id)).toMatchObject({ state: from, tokens: null });
    }
  }
});

test('a move writes the patch with the state; a move to the same state only applies the patch', () => {
  const r = repoWithTicket('queued');
  ticketTo(r, 'S-1', 'active', { stageId: 'build' });
  expect(r.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'build' });
  ticketTo(r, 'S-1', 'active', { stageId: 'review' });
  expect(r.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'review' });
  const { r: rr, id } = repoWithRun('working');
  runTo(rr, id, 'passed', { summary: 'ok', endedAt: 5 });
  expect(rr.getRun(id)).toMatchObject({ state: 'passed', summary: 'ok', endedAt: 5 });
});

test('an illegal move writes nothing, patch included', () => {
  const r = repoWithTicket('done');
  expect(() => ticketTo(r, 'S-1', 'active', { stageId: 'x' })).toThrow('ticket S-1: done -> active');
  expect(r.getTicket('S-1')).toMatchObject({ state: 'done', stageId: null });
  const { r: rr, id } = repoWithRun('passed');
  expect(() => runTo(rr, id, 'waiting_gate', { summary: 'x' })).toThrow(`run ${id}: passed -> waiting_gate`);
  expect(rr.getRun(id)).toMatchObject({ state: 'passed', summary: null });
});

test('updateTicket and updateRun refuse a patch that carries a state, and write nothing', () => {
  const r = repoWithTicket('queued');
  expect(() => r.updateTicket('S-1', { stageId: 'build', state: 'done' } as any)).toThrow('a patch cannot change the state');
  expect(r.getTicket('S-1')).toMatchObject({ state: 'queued', stageId: null });
  const { r: rr, id } = repoWithRun('working');
  expect(() => rr.updateRun(id, { round: 2, state: 'passed' } as any)).toThrow('a patch cannot change the state');
  expect(rr.getRun(id)).toMatchObject({ state: 'working', round: 1 });
});

test('turn state is written nowhere else', () => {
  for (const dir of ['src/engine', 'src/daemon']) {
    for (const f of readdirSync(dir).filter(f => f !== 'transitions.ts')) {
      const text = readFileSync(`${dir}/${f}`, 'utf8');
      expect(text).not.toMatch(/setTurnState/);
      expect(text).not.toMatch(/updateTurn\([^)]*\bstate:/);
    }
  }
});

test('state is written nowhere else', () => {
  for (const f of readdirSync('src/engine').filter(f => f !== 'transitions.ts')) {
    const text = readFileSync(`src/engine/${f}`, 'utf8');
    expect(text).not.toMatch(/setTicketState|setRunState/);
    expect(text).not.toMatch(/update(Ticket|Run)\([^)]*\bstate:/);
  }
});

test('a run that works again is no longer at its gate: the move clears gateAt, and no other move does', () => {
  const { r, id } = repoWithRun('working');
  runTo(r, id, 'checking');
  runTo(r, id, 'waiting_gate', { gateAt: 7 });
  runTo(r, id, 'checking'); // its gate was approved; the commit is being made
  expect(r.getRun(id)!.gateAt).toBe(7);
  runTo(r, id, 'working', { round: 2 });
  expect(r.getRun(id)).toMatchObject({ state: 'working', round: 2, gateAt: null });
});
