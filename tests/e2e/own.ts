/*
 * The one variable that says which daemon the test process talks to is `DROVER_STATE_DIR`, and every world of the e2e suite sets it
 * (world.ts). Bun does not stop a test body that ran out of time, so a world whose test is over can still be at work when the next
 * world has set the variable: a request it sent then would go to the other world's daemon. Every request of a world passes here first.
 */

/** Throws unless the test process still points at `state`, the state directory of the world that asks. */
export function stillOwn(state: string): void {
  if (process.env.DROVER_STATE_DIR !== state) throw new Error(`this world is over: the test process now points at ${process.env.DROVER_STATE_DIR ?? 'no state directory'}, not at ${state}`);
}
