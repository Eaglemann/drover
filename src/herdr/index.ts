import type { HerdrDriver } from './driver';
import { MockHerdr } from './mock';
import { RealHerdr } from './real';

/**
 * The one place that picks a herdr driver. The in-memory mock is for drover's own tests: it is used
 * only when `DROVER_TEST=1` is set as well, so a stray `DROVER_HERDR=mock` in someone's environment
 * cannot point a real state directory at nothing.
 */
export function createHerdr(): HerdrDriver {
  const session = process.env.DROVER_HERDR_SESSION || undefined;
  if (process.env.DROVER_HERDR === 'mock') {
    if (process.env.DROVER_TEST === '1') {
      const mock = new MockHerdr();
      mock.socket = `/mock/${session ?? 'default'}/herdr.sock`;
      return mock;
    }
    console.error('warning: DROVER_HERDR=mock is ignored without DROVER_TEST=1; using herdr');
  }
  return new RealHerdr({ session });
}
