import { afterAll, afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killRecordedCheck, normalise, recordCheck, runCheck, runGroup } from '../../src/engine/check';

const tmp = mkdtempSync(join(tmpdir(), 'drover-check-'));
const saved = { GH_TOKEN: process.env.GH_TOKEN, AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY };

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test('environment is stripped', async () => {
  process.env.GH_TOKEN = 'secret'; process.env.AWS_SECRET_ACCESS_KEY = 'x';
  const r = await runCheck('env', tmp, 5000).result;
  expect(r.output).not.toContain('GH_TOKEN'); expect(r.output).not.toContain('AWS_SECRET');
  expect(r.output).toContain('PATH=');
});

test('runs in the given directory', async () => {
  const r = await runCheck('pwd -P', tmp, 5000).result;
  expect(r).toMatchObject({ code: 0, timedOut: false });
  expect(r.output.trim()).toEndWith(tmp.split('/').at(-1)!);
});

test('non-zero exit and merged output', async () => {
  const r = await runCheck('echo out; echo err 1>&2; exit 3', tmp, 5000).result;
  expect(r.code).toBe(3); expect(r.output).toContain('out'); expect(r.output).toContain('err');
});

test('a hanging command is killed', async () => {
  const r = await runCheck('sleep 30', tmp, 300).result;
  expect(r.timedOut).toBe(true); expect(r.output).toEndWith('[check timed out]');
});

test('the whole process group is killed on timeout', async () => {
  const started = Date.now();
  const r = await runCheck('sleep 30 & sleep 30; wait', tmp, 300).result;
  expect(r.timedOut).toBe(true);
  expect(Date.now() - started).toBeLessThan(5000);
});

/** Whether a process whose command line contains `marker` is running; waits up to 500 ms for it to go. */
async function stillRunning(marker: string): Promise<boolean> {
  const running = () => Bun.spawnSync(['ps', '-axo', 'command']).stdout.toString().split('\n').some(l => l.includes(marker));
  for (let i = 0; i < 50 && running(); i++) await Bun.sleep(10);
  return running();
}

test('a background child does not outlive the check', async () => {
  const r = await runCheck('(sleep 7.31) >/dev/null 2>&1 & echo ok', tmp, 5000).result;
  expect(r).toMatchObject({ code: 0, timedOut: false, output: 'ok\n' });
  expect(await stillRunning('sleep 7.31')).toBe(false);
});

test('a background child holding the output does not turn a pass into a timeout', async () => {
  const started = Date.now();
  const r = await runCheck('sleep 3.17 & echo hi; exit 0', tmp, 2000).result;
  expect(r).toEqual({ code: 0, output: 'hi\n', timedOut: false });
  expect(Date.now() - started).toBeLessThan(2000); // inside the check's own 2 s limit, and long before the background sleep ends
  expect(await stillRunning('sleep 3.17')).toBe(false);
});

test('a descendant that left the process group and holds the output cannot hang the check', async () => {
  const started = Date.now();
  // The child starts its own session (as anything that daemonises does), so killing the group misses it and it keeps the pipe.
  const r = await runCheck(`python3 -c 'import os,time; os.setsid(); time.sleep(9.77)' & echo hi; exit 0`, tmp, 20_000).result;
  try {
    expect(r).toEqual({ code: 0, output: 'hi\n', timedOut: false });
    expect(Date.now() - started).toBeLessThan(4000); // the pipes are waited for 2 s at most
  } finally {
    Bun.spawnSync(['pkill', '-f', 'time.sleep\\(9.77\\)']);
  }
}, 15_000);

test('a running check can be killed, with everything it started', async () => {
  const started = Date.now();
  const check = runCheck('sleep 31.7 & sleep 31.7; wait', tmp, 60_000);
  await Bun.sleep(100);
  check.kill();
  const r = await check.result;
  expect(r.code).not.toBe(0);
  expect(r.timedOut).toBe(false);
  expect(Date.now() - started).toBeLessThan(3000);
  expect(await stillRunning('sleep 31.7')).toBe(false);
});

test('a check records its process group while it runs, and the record is gone when it ends', async () => {
  const file = join(tmp, 'check.pgid');
  const check = runCheck('sleep 0.3', tmp, 5000, file);
  const [pid, ...start] = readFileSync(file, 'utf8').trim().split(' ');
  expect(Number(pid)).toBeGreaterThan(1);
  expect(start.join(' ')).not.toBe('');
  await check.result;
  expect(existsSync(file)).toBe(false);
});

test('a group recorded by a daemon that died is killed only when pid and start time both match', async () => {
  const file = join(tmp, 'check.pgid');
  const spawn = () => Bun.spawn(['sh', '-c', 'sleep 41.3 & sleep 41.3; wait'], { detached: true, stdout: 'ignore', stderr: 'ignore' });
  // Another process now has that pid: the start time differs, so it is left alone.
  const stranger = spawn();
  try {
    recordCheck(file, stranger.pid);
    const [pid] = readFileSync(file, 'utf8').split(' ');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, `${pid} Thu Jan  1 00:00:00 1970\n`);
    killRecordedCheck(file);
    expect(existsSync(file)).toBe(false);
    await Bun.sleep(100);
    expect(stranger.exitCode).toBeNull();
    // The check a killed daemon left running: same pid, same start time.
    recordCheck(file, stranger.pid);
    killRecordedCheck(file);
    expect(existsSync(file)).toBe(false);
    await stranger.exited;
    expect(await stillRunning('sleep 41.3')).toBe(false);
    killRecordedCheck(file); // no record: nothing to do
  } finally {
    try { process.kill(-stranger.pid, 'SIGKILL'); } catch { /* gone */ }
  }
});

test('output is cut to the last 64 KiB', async () => {
  const r = await runCheck('yes x | head -c 300000; echo TAIL', tmp, 5000).result;
  expect(r.output.length).toBeLessThanOrEqual(65536 + 32); expect(r.output).toContain('TAIL');
});

test('normalise removes times', () =>
  expect(normalise('2026-11-19T10:00:01Z FAIL a.test (12ms) at 10:00:02 took 1.4s')).toBe(normalise('2026-11-19T11:30:00Z FAIL a.test (93ms) at 11:30:09 took 2.1s')));

test('normalise keeps what is not a time', () => {
  expect(normalise('FAIL a.test expected 3 got 4')).toBe('FAIL a.test expected 3 got 4');
  expect(normalise('expected 3 got 4')).not.toBe(normalise('expected 3 got 5'));
});

test('runGroup also gives what was printed on standard output alone', async () => {
  const r = await runGroup(['sh', '-c', 'echo out; echo err >&2; echo more'], process.cwd(), { PATH: process.env.PATH! }, 5000).result;
  expect(r.stdout).toBe('out\nmore\n');
  expect(r.output).toContain('err');
  expect(r.output).toContain('out');
  const big = await runGroup(['sh', '-c', 'head -c 200000 /dev/zero | tr "\\0" x'], process.cwd(), { PATH: process.env.PATH! }, 5000, undefined, 1 << 20).result;
  expect(big.stdout).toHaveLength(200000); // its own limit, when one is given
  expect(big.output.length).toBeLessThanOrEqual(65536);
});
