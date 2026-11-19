import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class LockHeldError extends Error {
  constructor(public stateDir: string, public pid: number) {
    super(`drover daemon is already running for ${stateDir}`);
    this.name = 'LockHeldError';
  }
}

export const lockPath = (stateDir: string): string => join(stateDir, 'daemon.lock');

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'; // exists, just not ours to signal
  }
}

export const readLockPid = (stateDir: string): number => {
  try { return Number.parseInt(readFileSync(lockPath(stateDir), 'utf8'), 10); } catch { return Number.NaN; }
};

/** Takes `<stateDir>/daemon.lock`, replacing one whose pid is dead or unreadable. */
export function acquireLock(stateDir: string): { release(): void } {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = lockPath(stateDir);
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx' });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) throw e;
      const pid = readLockPid(stateDir);
      if (alive(pid)) throw new LockHeldError(stateDir, pid);
      rmSync(file, { force: true });
    }
  }
  return {
    release() {
      if (readLockPid(stateDir) === process.pid) rmSync(file, { force: true });
    },
  };
}
