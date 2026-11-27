/**
 * Named points between an outside effect (a pane split, a prompt typed, a commit, a push, a worktree made) and the store write that
 * records it. Unarmed, which is always so in a daemon, a point is one lookup and returns: nothing arms one but a test that imports
 * `armCrashPoint` (no environment variable, config key, socket method or flag). Armed, it throws `CrashPointHit` once, and the test
 * goes on as a daemon that died right there: a new engine on the same store, then `reconcile`.
 */
export const CRASH_POINTS = [
  'pane.split', 'prompt.typed', 'commit.pane_closed', 'commit.made', 'pr.pushed', 'pr.opened',
  'vault.committed', 'vault.reverted', 'vault.restored', 'ask.applied', 'worktree.created',
] as const;
export type CrashPointName = typeof CRASH_POINTS[number];

export class CrashPointHit extends Error {
  constructor(public name: CrashPointName) {
    super(`crash point ${name}`);
  }
}

const armed = new Set<CrashPointName>();
const fired = new Set<CrashPointName>();

export function crashPoint(name: CrashPointName): void {
  if (!armed.delete(name)) return;
  fired.add(name);
  throw new CrashPointHit(name);
}

/** For tests only. */
export function armCrashPoint(name: CrashPointName): void {
  armed.add(name);
}

export function disarmCrashPoints(): void {
  armed.clear();
  fired.clear();
}

export function firedCrashPoints(): ReadonlySet<CrashPointName> {
  return fired;
}
