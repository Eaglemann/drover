import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentStatus } from '../herdr/driver';
import { ticketDir } from '../paths';
import type { Repo } from '../store/repo';
import type { Stage, Ticket } from '../types';
import type { CheckRunner, RunningCheck } from './check';
import { ownDir } from './folder';
import { orderedWorktrees } from './worktrees';

const QUIET_NUDGE_MS = 60_000;
const QUIET_STOP_MS = 5 * 60_000;
const BLOCKED_MS = 10_000;

const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

export interface CheckStep { repo: string; cwd: string; command: string; setup: string | null }
/**
 * `gone`: the repo whose worktree was no longer a folder of its own when its command was due (nothing was run there, nor after).
 * `trees`: what `look` gave right before the first check command (null: it could not be told); left out without a `look` or a command.
 */
export interface CheckOutcome { setUp: string[]; passed: string[]; failure: { repo: string; output: string } | null; gone?: string; trees?: string | null }

/**
 * The command that runs the project's `setup`: the copy of the script taken when the ticket started,
 * written to `setup.sh` in the ticket folder, never the project's live file.
 */
function setupCommand(ticket: Ticket): string {
  const config = ticket.config!;
  const script = config.prompts[config.setup!];
  if (script === undefined) throw new Error(`ticket ${ticket.key} has no copy of its setup script ${config.setup}`);
  const file = join(ticketDir(ticket.key), 'setup.sh');
  writeFileSync(file, script);
  return `sh ${shellQuote(file)}`;
}

/**
 * What `stage.check` runs, read from the store inside the queue: one step per repo in config order,
 * in its worktree; a repo without a worktree (pruned at intake) is skipped. A worktree not yet set
 * up runs the project's `setup` first (`setupCommand`).
 */
export function checkSteps(repo: Repo, ticket: Ticket, stage: Stage): CheckStep[] {
  const config = ticket.config!;
  const worktrees = repo.worktreesFor(ticket.key);
  let command: string | undefined;
  const setup = (): string => (command ??= setupCommand(ticket));
  return Object.entries(stage.check!).flatMap(([name, check]) => {
    const wt = worktrees.find(w => w.repo === name);
    if (!wt) return [];
    return [{ repo: name, cwd: wt.path, command: check, setup: config.setup && !wt.setupDone ? setup() : null }];
  });
}

/** The project's `setup` as steps, one per worktree not yet set up, in config repo order; none without a `setup`. */
export function setupSteps(repo: Repo, ticket: Ticket): CheckStep[] {
  const todo = ticket.config!.setup ? orderedWorktrees(repo, ticket).filter(w => !w.setupDone) : [];
  if (!todo.length) return [];
  const command = setupCommand(ticket);
  return todo.map(w => ({ repo: w.repo, cwd: w.path, command, setup: null }));
}

/**
 * Runs the steps in order and stops at the first failure. It touches no store, so it runs outside
 * the queue. A runner that throws counts as a failure; a setup failure is reported for its repo.
 * `kill()` kills the command that is running and starts no further one; the outcome that follows is
 * a failure the caller must discard. `pgidFile` is passed to each command (see check.ts). `look`
 * runs once, after the first step's setup and right before its check command: what the check runs on
 * (`trees`). A later step's setup comes after it, and what that changes is not what was looked at.
 */
export function runCheckSteps(
  runCheck: CheckRunner, steps: CheckStep[], timeoutMs: number, pgidFile?: string,
  look?: (ctl: { signal: AbortSignal; until: number }) => Promise<string | null>,
): { outcome: Promise<CheckOutcome>; kill(): void } {
  let current: RunningCheck | undefined;
  let killed = false;
  const abort = new AbortController();
  const run = async (command: string, cwd: string): Promise<string | null> => {
    if (killed) return '[check killed]';
    try {
      current = runCheck(command, cwd, timeoutMs, pgidFile);
      const r = await current.result;
      return r.code === 0 && !r.timedOut ? null : r.output;
    } catch (e) {
      return `[check runner error] ${e instanceof Error ? e.message : String(e)}`;
    }
  };
  const all = async (): Promise<CheckOutcome> => {
    const outcome: CheckOutcome = { setUp: [], passed: [], failure: null };
    for (const step of steps) {
      // A worktree an agent turned into a link, a file or nothing: no command of the project runs there, outside every sandbox.
      if (!ownDir(step.cwd)) return { ...outcome, gone: step.repo };
      if (step.setup) {
        const out = await run(step.setup, step.cwd);
        if (out !== null) return { ...outcome, failure: { repo: step.repo, output: `[setup failed]\n${out}` } };
        outcome.setUp.push(step.repo);
      }
      if (look && outcome.trees === undefined) outcome.trees = killed ? null : await look({ signal: abort.signal, until: Date.now() + timeoutMs }).catch(() => null);
      const out = await run(step.command, step.cwd);
      if (out !== null) return { ...outcome, failure: { repo: step.repo, output: out } };
      outcome.passed.push(step.repo);
    }
    return outcome;
  };
  return {
    outcome: all(),
    kill() {
      killed = true;
      abort.abort();
      current?.kill();
    },
  };
}

interface Timer {
  roundStart: number; roundNudged: boolean;
  quietSince: number | null; quietNudgedAt: number | null;
  blockedSince: number | null; // first of the snapshots in a row that showed the pane blocked
  feedback: string | null; // the raw check output this round was started with
}

/**
 * Round and quiet-agent timers of working runs, keyed by run id. Kept in memory only: a run first
 * seen by `observe` (a new engine on an existing store) starts its round at that moment.
 */
export class RoundTimers {
  private timers = new Map<number, Timer>();

  start(runId: number, now: number, feedback: string | null = null): void {
    this.timers.set(runId, { roundStart: now, roundNudged: false, quietSince: null, quietNudgedAt: null, blockedSince: null, feedback });
  }

  drop(runId: number): void {
    this.timers.delete(runId);
  }

  minutes(runId: number, now: number): number {
    return Math.floor((now - this.timers.get(runId)!.roundStart) / 60_000);
  }

  feedback(runId: number): string | null {
    return this.timers.get(runId)?.feedback ?? null;
  }

  /**
   * One snapshot of a working run's pane (`status` undefined when the pane is gone). Two independent
   * timers, each nudging once. Round: nudge after `timeoutMs`, stop after twice that. Quiet: nudge
   * when the pane shows idle or done on snapshots at least a minute apart, stop when it is still
   * quiet five minutes after that nudge; seeing the agent `working` resets the quiet timer entirely.
   * A pane shown `blocked` is never nudged (herdr refuses a prompt to a blocked agent): its nudge waits,
   * unspent, for another status; a stop still applies.
   */
  observe(runId: number, status: AgentStatus | undefined, now: number, timeoutMs: number): 'nudge' | 'stop' | null {
    if (!this.timers.has(runId)) this.start(runId, now);
    const t = this.timers.get(runId)!;
    const quiet = status === 'idle' || status === 'done';
    if (status === 'working') t.quietNudgedAt = null;
    t.quietSince = quiet ? (t.quietSince ?? now) : null;
    const round = now - t.roundStart;
    if (t.roundNudged && round > 2 * timeoutMs) return 'stop';
    if (quiet && t.quietNudgedAt !== null && now - Math.max(t.quietSince!, t.quietNudgedAt) >= QUIET_STOP_MS) return 'stop';
    if (status === 'blocked') return null;
    if (!t.roundNudged && round > timeoutMs) {
      t.roundNudged = true;
      return 'nudge';
    }
    if (quiet && t.quietNudgedAt === null && now - t.quietSince! >= QUIET_NUDGE_MS) {
      t.quietNudgedAt = now;
      return 'nudge';
    }
    return null;
  }

  /**
   * One snapshot of a working run's pane (`status` undefined when the pane is gone): true once the
   * pane has shown `blocked` on two snapshots at least 10 s apart with no other status between.
   * herdr's state is a hint, so one sighting is not enough.
   */
  blocked(runId: number, status: AgentStatus | undefined, now: number): boolean {
    if (!this.timers.has(runId)) this.start(runId, now);
    const t = this.timers.get(runId)!;
    t.blockedSince = status === 'blocked' ? (t.blockedSince ?? now) : null;
    return t.blockedSince !== null && now - t.blockedSince >= BLOCKED_MS;
  }
}
