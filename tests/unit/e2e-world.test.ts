import { afterEach, expect, test } from 'bun:test';
import { stillOwn } from '../e2e/own';

// E-I1: a world of the e2e suite whose test ran out of time must not reach the daemon of the world that came after it, nor, once that
// one restored the variable, the developer's own daemon.

const saved = process.env.DROVER_STATE_DIR;
afterEach(() => {
  if (saved === undefined) delete process.env.DROVER_STATE_DIR;
  else process.env.DROVER_STATE_DIR = saved;
});

test('a stale world\'s request is refused before it is sent: the variable names another state directory, or none', () => {
  process.env.DROVER_STATE_DIR = '/tmp/drv-e2e-x/w1/state';
  expect(() => stillOwn('/tmp/drv-e2e-x/w1/state')).not.toThrow();
  process.env.DROVER_STATE_DIR = '/tmp/drv-e2e-x/w2/state'; // the next test's world
  expect(() => stillOwn('/tmp/drv-e2e-x/w1/state')).toThrow('this world is over: the test process now points at /tmp/drv-e2e-x/w2/state, not at /tmp/drv-e2e-x/w1/state');
  delete process.env.DROVER_STATE_DIR; // restored to nothing: the developer's own state directory would be next
  expect(() => stillOwn('/tmp/drv-e2e-x/w1/state')).toThrow('this world is over: the test process now points at no state directory');
});

test('the world\'s rpc passes through that guard, and its close restores the variable only while it is its own', async () => {
  const world = await Bun.file(new URL('../e2e/world.ts', import.meta.url)).text();
  expect(world).toMatch(/const rpc = [^\n]*=> \{\n\s+stillOwn\(state\);/);
  expect(world).toContain('if (process.env.DROVER_STATE_DIR === state) {');
  // PR-N6: the two files with a daemon of their own send their requests through the same guard.
  for (const file of ['board.test.ts', 'dry-run.test.ts']) expect(await Bun.file(new URL(`../e2e/${file}`, import.meta.url)).text()).toMatch(/const rpc = async [^\n]*\n\s+stillOwn\(state\);/);
  const isolate = await Bun.file(new URL('../e2e/isolate.ts', import.meta.url)).text();
  expect(isolate).toContain("process.env.DROVER_STATE_DIR = join(ROOT, 'none');");
});
