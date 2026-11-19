import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class LockHeldError extends Error {
  constructor(public stateDir: string, public pid: number) {
    super(`drover daemon is already running for ${stateDir}`);
    this.name = 'LockHeldError';
  }
}

export const lockPath = (stateDir: string): string => join(stateDir, 'daemon.lock');

export function pidAlive(pid: number): boolean {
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

const pause = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Links a private file holding our pid to the lock path, so the lock appears whole or not at all. */
function link(stateDir: string): boolean {
  const file = lockPath(stateDir);
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, String(process.pid));
  try {
    linkSync(tmp, file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Takes `<stateDir>/daemon.lock`, replacing one whose pid is dead. Every refusal is a `LockHeldError`. */
export function acquireLock(stateDir: string): { release(): void } {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; !link(stateDir); attempt++) {
    let pid = readLockPid(stateDir);
    if (Number.isNaN(pid)) {
      pause(20); // empty or unreadable: another starter may be mid-write
      pid = readLockPid(stateDir);
    }
    if (Number.isNaN(pid) || pidAlive(pid) || attempt > 0) throw new LockHeldError(stateDir, pid);
    rmSync(lockPath(stateDir), { force: true });
  }
  return {
    release() {
      if (readLockPid(stateDir) === process.pid) rmSync(lockPath(stateDir), { force: true });
    },
  };
}
