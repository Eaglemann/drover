import { afterAll, afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalise, runCheck } from '../../src/engine/check';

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
  const r = await runCheck('env', tmp, 5000);
  expect(r.output).not.toContain('GH_TOKEN'); expect(r.output).not.toContain('AWS_SECRET');
  expect(r.output).toContain('PATH=');
});

test('runs in the given directory', async () => {
  const r = await runCheck('pwd -P', tmp, 5000);
  expect(r).toMatchObject({ code: 0, timedOut: false });
  expect(r.output.trim()).toEndWith(tmp.split('/').at(-1)!);
});

test('non-zero exit and merged output', async () => {
  const r = await runCheck('echo out; echo err 1>&2; exit 3', tmp, 5000);
  expect(r.code).toBe(3); expect(r.output).toContain('out'); expect(r.output).toContain('err');
});

test('a hanging command is killed', async () => {
  const r = await runCheck('sleep 30', tmp, 300);
  expect(r.timedOut).toBe(true); expect(r.output).toEndWith('[check timed out]');
});

test('the whole process group is killed on timeout', async () => {
  const started = Date.now();
  const r = await runCheck('sleep 30 & sleep 30; wait', tmp, 300);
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
  const r = await runCheck('(sleep 7.31) >/dev/null 2>&1 & echo ok', tmp, 5000);
  expect(r).toMatchObject({ code: 0, timedOut: false, output: 'ok\n' });
  expect(await stillRunning('sleep 7.31')).toBe(false);
});

test('a background child holding the output does not turn a pass into a timeout', async () => {
  const started = Date.now();
  const r = await runCheck('sleep 3.17 & echo hi; exit 0', tmp, 2000);
  expect(r).toEqual({ code: 0, output: 'hi\n', timedOut: false });
  expect(Date.now() - started).toBeLessThan(1000);
  expect(await stillRunning('sleep 3.17')).toBe(false);
});

test('output is cut to the last 64 KiB', async () => {
  const r = await runCheck('yes x | head -c 300000; echo TAIL', tmp, 5000);
  expect(r.output.length).toBeLessThanOrEqual(65536 + 32); expect(r.output).toContain('TAIL');
});

test('normalise removes times', () =>
  expect(normalise('2026-11-19T10:00:01Z FAIL a.test (12ms) at 10:00:02 took 1.4s')).toBe(normalise('2026-11-19T11:30:00Z FAIL a.test (93ms) at 11:30:09 took 2.1s')));

test('normalise keeps what is not a time', () => {
  expect(normalise('FAIL a.test expected 3 got 4')).toBe('FAIL a.test expected 3 got 4');
  expect(normalise('expected 3 got 4')).not.toBe(normalise('expected 3 got 5'));
});
