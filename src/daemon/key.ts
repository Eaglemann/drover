import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The human key: every socket method but `ping` needs it. Only the human's own processes can read it
 * (mode 0600 in the 0700 state directory); no agent sandbox may, so an agent cannot use the socket.
 */
export const keyPath = (stateDir: string): string => join(stateDir, 'human.key');

/** The key, created first when absent (exclusive create, mode 0600, 32 random bytes as hex). */
export function ensureKey(stateDir: string): string {
  const file = keyPath(stateDir);
  try {
    const fd = openSync(file, 'wx', 0o600);
    try {
      writeSync(fd, randomBytes(32).toString('hex'));
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  const key = readFileSync(file, 'utf8');
  // An empty or edited file must not become a key anyone can guess.
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error(`${file} is not a drover key; remove it and start the daemon again`);
  return key;
}

/** The key as the file holds it, or null when there is no file. */
export function readKey(stateDir: string): string | null {
  try {
    return readFileSync(keyPath(stateDir), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}
