import { afterEach, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { armCrashPoint, CRASH_POINTS, crashPoint, CrashPointHit, disarmCrashPoints, firedCrashPoints } from '../../src/engine/crashpoint';
import { crashedAt } from './helpers';

/*
 * The crash points (src/engine/crashpoint.ts): a named no-op between an outside effect and the store write that records it, which a
 * test arms to stop the engine right there. The tests of each point sit beside the tests of the code they cut (recovery, commit,
 * remember, ownership), each through `crashAt` (helpers.ts), which fails unless the point it armed fired.
 */
afterEach(disarmCrashPoints);

const ROOT = join(import.meta.dir, '..', '..');
const files = (dir: string): string[] => readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.ts')).map(f => join(dir, f));

test('an unarmed point returns and records nothing', () => {
  for (const name of CRASH_POINTS) crashPoint(name);
  expect([...firedCrashPoints()]).toEqual([]);
});

test('an armed point throws once, named, and is recorded as fired', () => {
  armCrashPoint('commit.made');
  crashPoint('pane.split'); // another point: nothing
  let hit: unknown;
  try {
    crashPoint('commit.made');
  } catch (e) {
    hit = e;
  }
  expect(hit).toBeInstanceOf(CrashPointHit);
  expect(hit).toMatchObject({ name: 'commit.made' });
  expect([...firedCrashPoints()]).toEqual(['commit.made']);
  crashPoint('commit.made'); // once
  disarmCrashPoints();
  expect([...firedCrashPoints()]).toEqual([]);
});

test('nothing under src/ but crashpoint.ts can arm a point', () => {
  const arming = files('src').filter(f => f !== join('src', 'engine', 'crashpoint.ts') && readFileSync(join(ROOT, f), 'utf8').includes('armCrashPoint'));
  expect(arming).toEqual([]);
});

test('every crash point has a test that armed it and saw it fire', () => { // plan 6, Q2: `crashAt` fails a test whose point did not fire
  const armed = crashedAt(files('tests/unit').filter(f => f.endsWith('.test.ts') && !f.endsWith('crashpoint.test.ts')).map(f => readFileSync(join(ROOT, f), 'utf8')));
  expect(CRASH_POINTS.filter(name => !armed.has(name))).toEqual([]);
});
