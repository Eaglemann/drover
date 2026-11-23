import type { PaneInfo } from '../herdr/driver';
import type { Actor, Ask, Proof, Stage, StageRun, Ticket } from '../types';
import type { Job } from './commands';
import type { CheckOutcome, CheckStep } from './loop';
import type { EngineDeps } from './engine';
import type { PendingPrompts } from './pending';

/** What the ask and ticket-command operations use of the engine; all of it runs inside the engine's queue. */
export interface Core {
  deps: EngineDeps;
  ticket(key: string): Ticket;
  stage(ticket: Ticket, id: string): Stage;
  snapshot(): Promise<PaneInfo[] | null>; // every pane herdr has, or null when it cannot be read (logged on change)
  // The run's pane as the snapshot shows it, while it is the ticket's own (ownership.ts) and still on
  // the terminal first seen for the run (`terminalId`); undefined when it is gone.
  runPane(ticket: Ticket, run: StageRun, panes: PaneInfo[]): PaneInfo | undefined;
  prompts: PendingPrompts; // prompts herdr refused because the agent was blocked, waiting to be sent (pending.ts)
  foreign: Set<string>; // `<ticket> <paneId>` of panes already logged as `pane.foreign` by this engine (ownership.ts)
  startTimer(runId: number, feedback?: string | null): void; // the round timer, from now
  dropTimers(runId: number): void; // round, quiet, pre-check and pane-close timers, and the run's check in flight (killed)
  hasCheck(runId: number): boolean; // whether this engine has a check of the run in flight, or other work of it outside the queue
  // Work of the run outside the queue, one piece at a time; `apply` gets what it found inside the queue, null when it was killed (commands.ts).
  startJob<T>(runId: number, job: Job<T>, apply: (outcome: T | null) => Promise<void>): void;
  // The run's check commands outside the queue (`InFlight.start`, commands.ts); `apply` gets the outcome inside the queue, null when it was killed.
  startCheck(runId: number, steps: CheckStep[], timeoutMs: number, apply: (outcome: CheckOutcome | null) => Promise<void>, look?: (ctl: { signal: AbortSignal; until: number }) => Promise<string | null>): void;
  // A stage that cannot start fails the ticket instead of throwing; only an error in recording that is thrown (engine.ts).
  startStage(ticket: Ticket, stage: Stage, feedback?: string): Promise<void>;
  // `answered`: the gate or human-stage ask this carries out; its `ask.apply` is logged with the run's new state.
  passRun(ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string, actor: Actor, answered?: Ask): Promise<void>;
  rejectRun(ticket: Ticket, run: StageRun, stage: Stage, summary: string, actor: Actor, answered?: Ask): Promise<void>;
  // Ends the run's timers and check, then fails the run while it is open and the ticket unless it has ended (`failTicket`).
  failRun(ticket: Ticket, run: StageRun, e: unknown): void;
  // The only move to `failed`: the run, when given and still open, and the ticket unless it has ended; logged
  // as `action` (default `stage.fail` with a run, else `ticket.fail`); a `failed` ask is raised unless the ticket has one open.
  failTicket(ticket: Ticket, reason: string, run?: StageRun, action?: 'stage.fail' | 'ticket.fail'): void;
  advance(ticket: Ticket, stage: Stage): Promise<void>; // after `stage` passed: the next stage, or done
}
