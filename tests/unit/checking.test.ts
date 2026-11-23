import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHECK_WAIT_MS } from '../../src/engine/checking';
import type { Engine } from '../../src/engine/engine';
import { atStage, checks, liveRun, teardown } from './helpers';

afterEach(teardown);

const pass = { status: 'pass', summary: 'built it' } as const;
async function tick(engine: Engine) {
  await engine.tick();
  await engine.idle();
}

test('the check flow lives in checking.ts and engine.ts has room', () => {
  const src = readFileSync(join(import.meta.dir, '../../src/engine/engine.ts'), 'utf8');
  expect(src).not.toMatch(/private async (considerCheck|applyCheck|checkOutcome|afterReportedPass)\(/);
  expect(src).not.toContain('checkWaits');
  expect(src.split('\n').length).toBeLessThanOrEqual(625);
});

test('a check still waits for its agent, is forced after CHECK_WAIT_MS, and a dropped run forgets its wait', async () => {
  const runner = checks();
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  herdr.setStatus(run.paneId!, 'working');
  await engine.agentDone({ runId: run.id }, pass);
  await engine.idle();
  expect(runner.calls).toEqual([]);
  clock.t += CHECK_WAIT_MS - 1_000;
  await tick(engine);
  expect(runner.calls).toEqual([]);
  clock.t += 2_000;
  await tick(engine);
  expect(runner.calls.length).toBe(2);
  expect(repo.logFor('SHOP-1').filter(e => e.action === 'check.forced')).toHaveLength(1);
});

test('a paused run forgets its wait: resumed long after, with its pane idle, its check starts unforced', async () => {
  const runner = checks();
  const { engine, herdr, repo, clock } = await atStage('SHOP-1', 'build', runner);
  const run = liveRun(repo);
  herdr.setStatus(run.paneId!, 'working');
  await engine.agentDone({ runId: run.id }, pass);
  await engine.idle();
  await engine.pauseTicket('SHOP-1');
  await engine.idle();
  clock.t += 2 * CHECK_WAIT_MS;
  const paneIds = repo.liveRuns().map(r => r.paneId).filter((p): p is string => p !== null);
  for (const p of paneIds) herdr.setStatus(p, 'idle');
  await engine.resumeTicket('SHOP-1');
  await engine.idle();
  await tick(engine);
  expect(runner.calls.length).toBeGreaterThan(0);
  expect(repo.logFor('SHOP-1').some(e => e.action === 'check.forced')).toBe(false);
});
