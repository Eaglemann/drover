import { resolve } from 'node:path';
import type { AgentStatus } from '../herdr/driver';
import type { Repo } from '../store/repo';
import type { Stage, Ticket } from '../types';
import type { CheckRunner } from './check';

const QUIET_NUDGE_MS = 60_000;
const QUIET_STOP_MS = 5 * 60_000;

const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Runs `stage.check` in config order, each command in its repo's worktree; a repo without a
 * worktree (pruned at intake) is skipped. Before a worktree's first check the project's `setup`
 * runs there; the worktree is marked set up only when it exits 0. Stops at the first failure and
 * returns it; a runner that throws counts as a failure. Returns null when every check passed.
 */
export async function runStageCheck(
  { repo, runCheck }: { repo: Repo; runCheck: CheckRunner }, ticket: Ticket, stage: Stage,
): Promise<{ repo: string; output: string } | null> {
  const config = ticket.config!;
  const run = async (command: string, cwd: string) => {
    try {
      const r = await runCheck(command, cwd, stage.timeoutMin * 60_000);
      return r.code === 0 && !r.timedOut ? null : r.output;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  };
  const worktrees = repo.worktreesFor(ticket.key);
  for (const [name, command] of Object.entries(stage.check!)) {
    const wt = worktrees.find(w => w.repo === name);
    if (!wt) continue;
    let failed: string | null = null;
    if (config.setup && !wt.setupDone) {
      const out = await run(`sh ${shellQuote(resolve(config.root, config.setup))}`, wt.path);
      if (out === null) repo.upsertWorktree({ ...wt, setupDone: true });
      else failed = `[setup failed]\n${out}`;
    }
    failed ??= await run(command, wt.path);
    repo.log({ ticket: ticket.key, actor: 'daemon', action: failed === null ? 'check.pass' : 'check.fail', reason: name });
    if (failed !== null) return { repo: name, output: failed };
  }
  return null;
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
