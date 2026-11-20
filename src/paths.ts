import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function stateDir(): string {
  const { DROVER_STATE_DIR, XDG_STATE_HOME } = process.env;
  if (DROVER_STATE_DIR) return resolve(DROVER_STATE_DIR);
  if (XDG_STATE_HOME) return resolve(XDG_STATE_HOME, 'drover');
  return join(homedir(), '.local', 'state', 'drover');
}

export const socketPath = (): string => join(stateDir(), 'drover.sock');

export const ticketDir = (key: string): string => join(stateDir(), 'tickets', key);
