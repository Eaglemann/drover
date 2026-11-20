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
