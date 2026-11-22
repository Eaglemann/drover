import type { Repo } from '../store/repo';
import type { RunState, Seat, SeatState, StageRun, SupervisorRun, Ticket, TicketState, TurnState } from '../types';
import { EngineError } from './errors';

/*
 * The legal state moves of tickets, runs, supervisor turns and seats, and the only place that writes a state:
 * every ticket, run, turn and seat state change goes through `ticketTo`, `runTo`, `turnTo` or `seatTo`.
 */

export const TICKET_TRANSITIONS: Record<TicketState, readonly TicketState[]> = {
  new: ['queued', 'cancelled'],
  queued: ['active', 'waiting_human', 'paused', 'failed', 'cancelled'],
  active: ['queued', 'waiting_human', 'paused', 'done', 'failed', 'cancelled', 'watching', 'limited'],
  waiting_human: ['active', 'queued', 'paused', 'failed', 'cancelled', 'limited'],
  paused: ['active', 'queued', 'waiting_human', 'failed', 'cancelled'],
  failed: ['active', 'cancelled'],
  done: [], cancelled: [],
  // watching its pull requests: it holds no slot, and ends through `active`
  watching: ['active', 'cancelled', 'failed'],
  // its agent kind's plan limit is hit: it waits for the reset
  limited: ['active', 'paused', 'waiting_human', 'cancelled', 'failed'],
};

export const RUN_TRANSITIONS: Record<RunState, readonly RunState[]> = {
  starting: ['working', 'waiting_gate', 'failed', 'interrupted'],
  working: ['checking', 'waiting_gate', 'passed', 'rejected', 'failed', 'interrupted'],
  checking: ['working', 'waiting_gate', 'passed', 'failed', 'interrupted'],
  // `checking`: its gate was approved for a persona that commits; its pane is closed and the commit made before it passes (stage-diff.ts)
  waiting_gate: ['checking', 'passed', 'rejected', 'failed', 'interrupted'],
  passed: [], rejected: [], failed: [], interrupted: [],
};

export const TURN_TRANSITIONS: Record<TurnState, readonly TurnState[]> = {
  starting: ['working', 'ended'], working: ['ended'], ended: [],
};

export const SEAT_TRANSITIONS: Record<SeatState, readonly SeatState[]> = {
  queued: ['starting', 'ended'], starting: ['working', 'ended'], working: ['ended'], ended: [],
};

/**
 * Moves the ticket to `to`, writing `patch` in the same statement. A move to the state it already
 * has only applies the patch; a move not in the table throws and writes nothing. Only a paused
 * ticket is taken over (control.ts): any move to another state ends a take over.
 */
export function ticketTo(repo: Repo, key: string, to: TicketState, patch: Omit<Partial<Ticket>, 'key' | 'state'> = {}): void {
  const from = repo.getTicket(key)!.state;
  if (from !== to && !TICKET_TRANSITIONS[from].includes(to)) throw new EngineError('illegal_transition', `ticket ${key}: ${from} -> ${to}`);
  repo.setTicketState(key, to, to === 'paused' ? patch : { ...patch, takenOver: false });
}

/**
 * As `ticketTo`, for a stage run. A run that is `working` (again) is not at a gate: `gateAt` is
 * cleared with the move, so an approval given at its gate, which was for what it had reported then,
 * does not stand for what it reports next (stage-diff.ts).
 */
export function runTo(repo: Repo, id: number, to: RunState, patch: Omit<Partial<StageRun>, 'id' | 'state'> = {}): void {
  const from = repo.getRun(id)!.state;
  if (from !== to && !RUN_TRANSITIONS[from].includes(to)) throw new EngineError('illegal_transition', `run ${id}: ${from} -> ${to}`);
  repo.setRunState(id, to, to === 'working' ? { ...patch, gateAt: null } : patch);
}

/** As `ticketTo`, for a supervisor turn. */
export function turnTo(repo: Repo, id: number, to: TurnState, patch: Omit<Partial<SupervisorRun>, 'id' | 'state'> = {}): void {
  const from = repo.getTurn(id)!.state;
  if (from !== to && !TURN_TRANSITIONS[from].includes(to)) throw new EngineError('illegal_transition', `turn ${id}: ${from} -> ${to}`);
  repo.setTurnState(id, to, patch);
}

/** As `ticketTo`, for a seat. */
export function seatTo(repo: Repo, id: number, to: SeatState, patch: Omit<Partial<Seat>, 'id' | 'state'> = {}): void {
  const from = repo.getSeat(id)!.state;
  if (from !== to && !SEAT_TRANSITIONS[from].includes(to)) throw new EngineError('illegal_transition', `seat ${id}: ${from} -> ${to}`);
  repo.setSeatState(id, to, patch);
}
