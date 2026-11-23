import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

export function stateDir(): string {
  const { DROVER_STATE_DIR, XDG_STATE_HOME } = process.env;
  if (DROVER_STATE_DIR) return resolve(DROVER_STATE_DIR);
  if (XDG_STATE_HOME) return resolve(XDG_STATE_HOME, 'drover');
  return join(homedir(), '.local', 'state', 'drover');
}

export const socketPath = (): string => join(stateDir(), 'drover.sock');

export const ticketDir = (key: string): string => join(stateDir(), 'tickets', key);

// A supervisor turn's two directories: its own, `sup-<n>` in its ticket's folder (the one it may write), and its control
// directory, `supervisor/<n>` in the state directory (daemon-only). Every place that builds or recognises them uses these.
export const turnsDir = (state: string = stateDir()): string => join(resolve(state), 'supervisor');
export const turnCtl = (turnId: number, state: string = stateDir()): string => join(turnsDir(state), String(turnId));
export const turnDir = (ticketKey: string, turnId: number): string => join(ticketDir(ticketKey), `sup-${turnId}`);
/** The id of the turn whose own directory `path` is by its name (`sup-<n>`, as `turnDir` writes it), else null. */
export function turnIdOf(path: string): number | null {
  const n = /^sup-([1-9]\d*)$/.exec(basename(path))?.[1];
  return n === undefined ? null : Number(n);
}

// A seat's two directories, as a turn's: its own, `seat-<n>` in its ticket's folder, and its control directory, `seats/<n>` in the state directory (daemon-only).
export const seatsDir = (state: string = stateDir()): string => join(resolve(state), 'seats');
export const seatCtl = (seatId: number, state: string = stateDir()): string => join(seatsDir(state), String(seatId));
export const seatDir = (ticketKey: string, seatId: number): string => join(ticketDir(ticketKey), `seat-${seatId}`);
/** The id of the seat whose own directory `path` is by its name (`seat-<n>`, as `seatDir` writes it), else null. */
export function seatIdOf(path: string): number | null {
  const n = /^seat-([1-9]\d*)$/.exec(basename(path))?.[1];
  return n === undefined ? null : Number(n);
}

/** An agent session's id as drover takes one: a lower-case UUID by pattern (engine/resume.ts, agents/launch.ts). */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Where drover itself makes the worktree of a review (engine/worktrees.ts `makeWorktree`): beside the state directory, not in it (no
 * agent may read the state directory), one folder per ticket.
 */
export const reviewTree = (ticketKey: string, repo: string): string => join(`${stateDir()}-worktrees`, ticketKey, repo);
