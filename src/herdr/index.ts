import type { HerdrDriver } from './driver';
import { MockHerdr } from './mock';
import { RealHerdr } from './real';

/** The one place that picks a herdr driver. */
export function createHerdr(): HerdrDriver {
  if (process.env.DROVER_HERDR === 'mock') return new MockHerdr();
  return new RealHerdr({ session: process.env.DROVER_HERDR_SESSION });
}
