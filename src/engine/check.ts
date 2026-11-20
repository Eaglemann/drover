import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface CheckResult { code: number; output: string; timedOut: boolean }
/** A check command in flight: its result, and a way to kill it now with everything it started. */
export interface RunningCheck { result: Promise<CheckResult>; kill(): void }
/** `pgidFile`: where the command's process group is recorded while it runs (see `recordCheck`). */
export type CheckRunner = (command: string, cwd: string, timeoutMs: number, pgidFile?: string) => RunningCheck;

export const KEEP_ENV = ['PATH', 'HOME', 'LANG', 'TERM', 'TMPDIR', 'SHELL', 'USER'];
const OUTPUT_LIMIT = 65536;
const PIPE_WAIT_MS = 2000;
/** The file in a run's control directory (daemon-only) that holds its running check command's process group (`recordCheck`). */
export const CHECK_PGID = 'check.pgid';

/** When the process started, as `ps` prints it (the same text for the same process), or '' when there is none. */
function startedAt(pid: number): string {
  try {
    return Bun.spawnSync(['ps', '-o', 'lstart=', '-p', String(pid)], { timeout: 2000 }).stdout.toString().trim();
  } catch {
    return '';
  }
}

/**
 * Records the process group of a running check, `<pid> <start time>`, so that a daemon started
 * after this one was killed can stop it (`killRecordedCheck`). The pid alone could by then belong to
 * another process; the start time tells.
 */
export function recordCheck(pgidFile: string, pid: number): void {
  mkdirSync(dirname(pgidFile), { recursive: true, mode: 0o700 });
  writeFileSync(pgidFile, `${pid} ${startedAt(pid)}\n`);
}

/**
 * Kills the process group recorded in `pgidFile`, if its leader is still the process recorded (same
 * pid, same start time), and removes the record. Anything else is left alone.
 */
export function killRecordedCheck(pgidFile: string): void {
  let text: string;
  try {
    text = readFileSync(pgidFile, 'utf8').trim();
  } catch {
    return; // no record
  }
  const space = text.indexOf(' ');
  const pid = Number(text.slice(0, space));
  const start = text.slice(space + 1);
  if (space > 0 && Number.isInteger(pid) && pid > 1 && start !== '' && startedAt(pid) === start) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {} // gone meanwhile
  }
  rmSync(pgidFile, { force: true });
}

/**
 * Runs `command` with `sh -c` in `cwd`, with only the KEEP_ENV variables. stdout and stderr are
 * merged in arrival order and only the last 64 KiB are kept. On timeout the whole process group is
 * killed and the output ends with `[check timed out]`; `kill()` kills the group at once. When `sh`
 * exits, whatever it left running in its group is killed too, so a background child neither outlives
 * the check nor holds its output open. A descendant that left the group (anything that daemonises)
 * can still hold the pipes: they are waited for 2 s at most, then closed.
 */
export const runCheck: CheckRunner = (command, cwd, timeoutMs, pgidFile) => {
  const env: Record<string, string> = {};
  for (const k of KEEP_ENV) if (process.env[k] !== undefined) env[k] = process.env[k];
  return runGroup(['sh', '-c', command], cwd, env, timeoutMs, pgidFile);
};

/** `runCheck` for any program and environment: its own process group, merged and bounded output, killed whole at the time limit. */
export function runGroup(argv: string[], cwd: string, env: Record<string, string>, timeoutMs: number, pgidFile?: string): RunningCheck {
  const proc = Bun.spawn(argv, { cwd, env, stdout: 'pipe', stderr: 'pipe', detached: true });
  const killGroup = () => {
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch {} // ESRCH: nothing left in the group
  };
  const finish = async (): Promise<CheckResult> => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    const chunks: Uint8Array[] = [];
    let size = 0;
    const readers = [proc.stdout.getReader(), proc.stderr.getReader()];
    const drain = async (reader: (typeof readers)[number]) => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        chunks.push(value);
        size += value.length;
        while (size - chunks[0]!.length >= OUTPUT_LIMIT) size -= chunks.shift()!.length;
      }
    };
    const drained = Promise.all(readers.map(drain)).catch(() => {});
    try {
      if (pgidFile) recordCheck(pgidFile, proc.pid);
      await proc.exited;
    } finally {
      clearTimeout(timer);
      killGroup();
      if (pgidFile) rmSync(pgidFile, { force: true });
    }
    let waited: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([drained, new Promise(r => (waited = setTimeout(r, PIPE_WAIT_MS)))]);
    clearTimeout(waited);
    await Promise.all(readers.map(r => r.cancel().catch(() => {}))); // ends a read still waiting on a pipe held elsewhere
    await drained;
    let output = new TextDecoder().decode(Buffer.concat(chunks).subarray(-OUTPUT_LIMIT));
    if (timedOut) output += '\n[check timed out]';
    return { code: proc.exitCode ?? -1, output, timedOut };
  };
  return { result: finish(), kill: killGroup };
}

/** Output with ISO timestamps, clock times and durations (`12ms`, `1.4s`, `3m`) removed, for comparing rounds. */
export function normalise(output: string): string {
  return output
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?/g, '')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(\.\d+)?\b/g, '')
    .replace(/\b\d+(\.\d+)?(ms|s|m)\b/g, '');
}
