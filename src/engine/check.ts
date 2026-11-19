export type CheckRunner = (command: string, cwd: string, timeoutMs: number) => Promise<{ code: number; output: string; timedOut: boolean }>;

const KEEP_ENV = ['PATH', 'HOME', 'LANG', 'TERM', 'TMPDIR', 'SHELL', 'USER'];
const OUTPUT_LIMIT = 65536;

/**
 * Runs `command` with `sh -c` in `cwd`, with only the KEEP_ENV variables. stdout and stderr are
 * merged in arrival order and only the last 64 KiB are kept. On timeout the whole process group is
 * killed and the output ends with `[check timed out]`. When `sh` exits, whatever it left running in
 * its group is killed too, so a background child neither outlives the check nor holds its output open.
 */
export const runCheck: CheckRunner = async (command, cwd, timeoutMs) => {
  const env: Record<string, string> = {};
  for (const k of KEEP_ENV) if (process.env[k] !== undefined) env[k] = process.env[k];
  const proc = Bun.spawn(['sh', '-c', command], { cwd, env, stdout: 'pipe', stderr: 'pipe', detached: true });
  const killGroup = () => {
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch {} // ESRCH: nothing left in the group
  };
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup();
  }, timeoutMs);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) {
      chunks.push(chunk);
      size += chunk.length;
      while (size - chunks[0]!.length >= OUTPUT_LIMIT) size -= chunks.shift()!.length;
    }
  };
  const drained = Promise.all([drain(proc.stdout), drain(proc.stderr)]);
  await proc.exited;
  clearTimeout(timer);
  killGroup();
  await drained;
  let output = new TextDecoder().decode(Buffer.concat(chunks).subarray(-OUTPUT_LIMIT));
  if (timedOut) output += '\n[check timed out]';
  return { code: proc.exitCode ?? -1, output, timedOut };
};

/** Output with ISO timestamps, clock times and durations (`12ms`, `1.4s`, `3m`) removed, for comparing rounds. */
export function normalise(output: string): string {
  return output
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?/g, '')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(\.\d+)?\b/g, '')
    .replace(/\b\d+(\.\d+)?(ms|s|m)\b/g, '');
}
