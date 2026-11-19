import { type HerdrDriver, HerdrError } from './driver';
import { MockHerdr } from './mock';

/** The one place that picks a herdr driver. */
export function createHerdr(): HerdrDriver {
  if (process.env.DROVER_HERDR === 'mock') return new MockHerdr();
  throw new HerdrError('not_running', 'the real herdr driver is not built yet');
}
