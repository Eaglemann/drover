import { resolve } from 'node:path';
import type { AgentStatus } from '../herdr/driver';
import type { Repo } from '../store/repo';
import type { Stage, Ticket } from '../types';
import type { CheckRunner } from './check';

const QUIET_NUDGE_MS = 60_000;
const QUIET_STOP_MS = 5 * 60_000;

const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

export interface CheckStep { repo: string; cwd: string; command: string; setup: string | null }
export interface CheckOutcome { setUp: string[]; passed: string[]; failure: { repo: string; output: string } | null }

/**
 * What `stage.check` runs, read from the store inside the queue: one step per repo in config order,
 * in its worktree; a repo without a worktree (pruned at intake) is skipped. A worktree not yet set
 * up runs the project's `setup` first.
 */
export function checkSteps(repo: Repo, ticket: Ticket, stage: Stage): CheckStep[] {
  const config = ticket.config!;
  const worktrees = repo.worktreesFor(ticket.key);
  return Object.entries(stage.check!).flatMap(([name, command]) => {
    const wt = worktrees.find(w => w.repo === name);
    if (!wt) return [];
    const setup = config.setup && !wt.setupDone ? `sh ${shellQuote(resolve(config.root, config.setup))}` : null;
    return [{ repo: name, cwd: wt.path, command, setup }];
  });
}

/**
 * Runs the steps in order and stops at the first failure. It touches no store, so it runs outside
 * the queue. A runner that throws counts as a failure; a setup failure is reported for its repo.
 */
export async function runCheckSteps(runCheck: CheckRunner, steps: CheckStep[], timeoutMs: number): Promise<CheckOutcome> {
  const outcome: CheckOutcome = { setUp: [], passed: [], failure: null };
  const run = async (command: string, cwd: string): Promise<string | null> => {
    try {
      const r = await runCheck(command, cwd, timeoutMs);
      return r.code === 0 && !r.timedOut ? null : r.output;
    } catch (e) {
      return `[check runner error] ${e instanceof Error ? e.message : String(e)}`;
    }
  };
  for (const step of steps) {
    if (step.setup) {
      const out = await run(step.setup, step.cwd);
      if (out !== null) return { ...outcome, failure: { repo: step.repo, output: `[setup failed]\n${out}` } };
      outcome.setUp.push(step.repo);
    }
    const out = await run(step.command, step.cwd);
    if (out !== null) return { ...outcome, failure: { repo: step.repo, output: out } };
    outcome.passed.push(step.repo);
  }
  return outcome;
}

interface Timer { roundStart: number; nudgedAt: number | null; quietSince: number | null }

/**
 * Round and quiet-agent timers of working runs, keyed by run id. Kept in memory only: a run first
 * seen by `observe` (a new engine on an existing store) starts its round at that moment.
 */
export class RoundTimers {
  private timers = new Map<number, Timer>();

  start(runId: number, now: number): void {
    this.timers.set(runId, { roundStart: now, nudgedAt: null, quietSince: null });
  }

  drop(runId: number): void {
    this.timers.delete(runId);
  }

  minutes(runId: number, now: number): number {
    return Math.floor((now - this.timers.get(runId)!.roundStart) / 60_000);
  }

  /**
   * One snapshot of a working run's pane (`status` undefined when the pane is gone). A round gets
   * one nudge: when it outlasts `timeoutMs`, or when the pane has shown idle or done on snapshots at
   * least a minute apart. After the nudge it stops when the round runs another `timeoutMs`, or when
   * the pane stays quiet for five minutes.
   */
  observe(runId: number, status: AgentStatus | undefined, now: number, timeoutMs: number): 'nudge' | 'stop' | null {
    if (!this.timers.has(runId)) this.start(runId, now);
    const t = this.timers.get(runId)!;
    const quiet = status === 'idle' || status === 'done';
    t.quietSince = quiet ? (t.quietSince ?? now) : null;
    const overRound = now - t.roundStart > timeoutMs;
    if (t.nudgedAt === null) {
      if (!overRound && !(quiet && now - t.quietSince! >= QUIET_NUDGE_MS)) return null;
      t.nudgedAt = now;
      return 'nudge';
    }
    if (overRound && now - t.nudgedAt > timeoutMs) return 'stop';
    if (quiet && now - Math.max(t.quietSince!, t.nudgedAt) >= QUIET_STOP_MS) return 'stop';
    return null;
  }
}
