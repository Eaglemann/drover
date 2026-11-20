import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The human key: every socket method but `ping` needs it. Only the human's own processes can read it
 * (mode 0600 in the 0700 state directory); no agent sandbox may, so an agent cannot use the socket.
 */
export const keyPath = (stateDir: string): string => join(stateDir, 'human.key');

const refused = (file: string): Error => new Error(`${file} is not a drover key; remove it and start the daemon again`);

/**
 * What an existing key file holds, or null when there is none. The file must be the human's own: a
 * regular file, never a link, owned by this user and closed to everyone else. Anything else is refused.
 */
function readOwn(file: string): string | null {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') throw refused(file); // a symbolic link
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o077) !== 0 || st.uid !== process.getuid!()) throw refused(file);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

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
  const key = readOwn(file);
  // An empty or edited file must not become a key anyone can guess.
  if (key === null || !/^[0-9a-f]{64}$/.test(key)) throw refused(file);
  return key;
}

/** The key as the file holds it, or null when there is no file. */
export function readKey(stateDir: string): string | null {
  return readOwn(keyPath(stateDir));
}
