import { type AgentStatus, HerdrError } from '../herdr/driver';
import type { Repo } from '../store/repo';
import type { Actor, Ask, Proof, RunState, Stage, StageRun, Ticket, TicketState } from '../types';
import type { EngineDeps } from './engine';
import { logApplied } from './asks';
import { EngineError, message } from './errors';
import { missingWorktreeOpen } from './worktree-recovery';
import { discardPendingFeedback, park, proceed, slotFree, undelivered } from './schedule';
import { createWorktrees, removeWorktree } from './worktrees';

/** What the ask and ticket-command operations use of the engine; all of it runs inside the engine's queue. */
export interface Core {
  deps: EngineDeps;
  ticket(key: string): Ticket;
  stage(ticket: Ticket, id: string): Stage;
  panes(ticketKey: string | null): Promise<Map<string, AgentStatus> | null>;
  startTimer(runId: number, feedback?: string | null): void; // the round timer, from now
  dropTimers(runId: number): void; // round, quiet and pre-check timers
  startStage(ticket: Ticket, stage: Stage, feedback?: string): Promise<void>;
  // `answered`: the gate or human-stage ask this carries out; its `ask.apply` is logged with the run's new state.
  passRun(ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string, actor: Actor, answered?: Ask): Promise<void>;
  rejectRun(ticket: Ticket, run: StageRun, stage: Stage, summary: string, actor: Actor, answered?: Ask): Promise<void>;
  failRun(ticket: Ticket, run: StageRun, e: unknown): void;
  advance(ticket: Ticket, stage: Stage): Promise<void>; // after `stage` passed: the next stage, or done
}

const OPEN_RUN: RunState[] = ['starting', 'working', 'checking', 'waiting_gate'];

export function findRun(repo: Repo, ref: { runId?: number; paneId?: string }): StageRun | null {
  return ref.runId !== undefined ? repo.getRun(ref.runId) : ref.paneId !== undefined ? repo.runByPane(ref.paneId) : null;
}

/** The ticket's run that has not ended, waiting at a gate included; a ticket has at most one. */
export const openRun = (repo: Repo, key: string): StageRun | undefined =>
  repo.runsFor(key).filter(r => OPEN_RUN.includes(r.state)).at(-1);

function requireState(ticket: Ticket, allowed: TicketState[], what: string): void {
  if (!allowed.includes(ticket.state)) throw new EngineError('bad_state', `cannot ${what} ticket ${ticket.key}: it is ${ticket.state}`);
}

/**
 * Whether the persona's runs on this ticket are drover's fake agent: its own `agent: fake`, or any
 * persona on a dry ticket. The one place that decides, for launching and for prompting.
 */
export function fakeRun(ticket: Ticket, persona: string): boolean {
  return ticket.config!.personas[persona]?.agent === 'fake' || ticket.dry;
}

/**
 * Prompts a run's pane. drover's fake agent is a plain program, so it gets the driver's fixed
 * continue line (`fake: true`) instead of the text; a real agent gets the text.
 */
export async function promptRun(core: Core, ticket: Ticket, run: StageRun, text: string): Promise<void> {
  await core.deps.herdr.prompt(run.paneId!, text, fakeRun(ticket, run.persona!) ? { fake: true } : undefined);
}

export async function closePane(core: Core, ticketKey: string, paneId: string): Promise<void> {
  try {
    await core.deps.herdr.closePane(paneId);
  } catch (e) {
    core.deps.repo.log({ ticket: ticketKey, actor: 'daemon', action: 'herdr.error', reason: `close pane ${paneId}: ${message(e)}` });
  }
}

/**
 * A ticket that ends (cancelled or done) closes every pane still recorded on its runs: a pass closes
 * its own pane, but rejected, failed and interrupted runs may have left theirs open for inspection.
 * With `only`, just the panes it accepts are closed. Returns the panes it tried to close.
 */
export async function closeLeftPanes(core: Core, ticketKey: string, only?: (paneId: string) => boolean): Promise<string[]> {
  const closed: string[] = [];
  for (const run of core.deps.repo.runsFor(ticketKey)) {
    if (!run.paneId || run.state === 'passed' || (only && !only(run.paneId))) continue;
    await closePane(core, ticketKey, run.paneId);
    closed.push(run.paneId);
  }
  return closed;
}

/** Open asks nobody can act on any more are answered `superseded`. */
function supersede(core: Core, ticketKey: string, which: (ask: Ask) => boolean, why: string): void {
  const { repo } = core.deps;
  for (const ask of repo.openAsks()) {
    if (ask.ticket !== ticketKey || !which(ask)) continue;
    repo.answerAsk(ask.id, 'superseded', why);
    repo.log({ ticket: ticketKey, actor: 'daemon', action: 'ask.supersede', reason: `ask ${ask.id}: ${why}` });
  }
}

/** Ends a run that will not finish as `interrupted`; its open asks are superseded, since nobody can act on them. */
export function endRun(core: Core, run: StageRun, why: string): void {
  const { repo, clock } = core.deps;
  core.dropTimers(run.id);
  repo.updateRun(run.id, { state: 'interrupted', endedAt: clock.now() });
  supersede(core, run.ticket, ask => ask.runId === run.id, why);
}

/** The run's pane is gone: the run ends and its stage starts again on a fresh run. */
export async function restartStage(core: Core, ticket: Ticket, run: StageRun, why: string, feedback?: string): Promise<void> {
  const { repo } = core.deps;
  endRun(core, run, why);
  repo.updateTicket(ticket.key, { state: 'active' });
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'stage.restart', reason: why });
  await core.startStage(ticket, core.stage(ticket, run.stageId), feedback);
}

/**
 * Stops the ticket's timers; panes and open asks stay as they are. `answered` is the stopped-stage
 * ask whose `take over` this carries out (see `logApplied`).
 */
export function pause(core: Core, ticket: Ticket, answered?: Ask): void {
  const { repo } = core.deps;
  requireState(ticket, ['queued', 'active', 'waiting_human'], 'pause');
  const run = openRun(repo, ticket.key);
  if (run) core.dropTimers(run.id);
  repo.updateTicket(ticket.key, { state: 'paused' });
  repo.log({ ticket: ticket.key, actor: 'human', action: 'ticket.pause' });
  if (answered) logApplied(repo, answered);
}

/**
 * Back to the open run. A run with an open ask, or waiting at a gate, waits on the human again; the
 * answer copes with a pane that is gone. Otherwise the agent works on in its pane with a fresh round
 * count (and any answer it was not given yet) once there is a slot, or, when the pane is gone, the
 * stage starts again. A ticket paused without an open run was waiting for a slot and waits again.
 * An answer not delivered yet goes as it is: delivery copes with a gone pane by passing it on.
 */
export async function resume(core: Core, ticket: Ticket): Promise<void> {
  const { repo } = core.deps;
  requireState(ticket, ['paused'], 'resume');
  // No agent starts while a worktree is missing (worktree-recovery.ts).
  if (missingWorktreeOpen(repo, ticket.key)) throw new EngineError('bad_state', `answer the missing worktree ask for ${ticket.key} first`);
  const run = openRun(repo, ticket.key);
  repo.log({ ticket: ticket.key, actor: 'human', action: 'ticket.resume' });
  if (!run) return park(repo, ticket.key);
  if (run.state === 'waiting_gate' || repo.openAsks().some(a => a.runId === run.id)) {
    repo.updateTicket(ticket.key, { state: 'waiting_human' });
    return;
  }
  if (!undelivered(repo, run)) {
    const panes = await core.panes(ticket.key);
    if (panes && !panes.has(run.paneId!)) return restartStage(core, ticket, run, 'pane gone at resume');
    repo.updateRun(run.id, { round: 1, lastOutput: null });
  }
  if (slotFree(repo, ticket)) await proceed(core, ticket);
  else park(repo, ticket.key);
}

/**
 * State first, cleanup after: the open run ends, open asks are superseded and the ticket is cancelled
 * with nothing awaited in between; only then are its panes closed and the worktrees herdr reports
 * clean removed, best-effort. A daemon that dies during the cleanup leaves a cancelled ticket, whose
 * leftovers recovery tidies (recovery.ts). `answered` is the ask whose answer this carries out (a
 * stop's `cancel`, a missing worktree's `reject`; see `logApplied`).
 */
export async function cancel(core: Core, ticket: Ticket, answered?: Ask): Promise<void> {
  const { repo } = core.deps;
  requireState(ticket, ['new', 'queued', 'active', 'waiting_human', 'paused', 'failed'], 'cancel');
  const run = openRun(repo, ticket.key);
  if (run) endRun(core, run, 'ticket cancelled');
  supersede(core, ticket.key, () => true, 'ticket cancelled');
  discardPendingFeedback(ticket.key);
  repo.updateTicket(ticket.key, { state: 'cancelled' });
  repo.log({ ticket: ticket.key, actor: 'human', action: 'ticket.cancel' });
  if (answered) logApplied(repo, answered);
  await closeLeftPanes(core, ticket.key);
  for (const wt of repo.worktreesFor(ticket.key)) await removeWorktree(core.deps, wt, 'ticket cancelled');
}

/**
 * Ends the open run, closes its pane and starts `stageId`; also the way out of `failed`. A ticket
 * that never got a run first gets the worktrees its failed activation did not create.
 */
export async function move(core: Core, ticket: Ticket, stageId: string): Promise<void> {
  const { repo } = core.deps;
  requireState(ticket, ['queued', 'active', 'waiting_human', 'paused', 'failed'], 'move');
  // No agent starts while a worktree is missing (worktree-recovery.ts); only cancel supersedes that ask.
  if (missingWorktreeOpen(repo, ticket.key)) throw new EngineError('bad_state', `answer the missing worktree ask for ${ticket.key} first`);
  const stage = core.stage(ticket, stageId);
  // A ticket without runs failed while its worktrees were being created; one with runs may have been pruned at intake.
  if (!repo.runsFor(ticket.key).length) {
    try {
      await createWorktrees(core.deps, ticket);
    } catch (e) {
      repo.updateTicket(ticket.key, { state: 'failed' });
      repo.log({ ticket: ticket.key, actor: 'daemon', action: 'ticket.fail', reason: message(e) });
      if (!(e instanceof HerdrError)) throw e;
      throw new EngineError('herdr_failed', `cannot create the worktrees of ticket ${ticket.key}: ${message(e)}`);
    }
  }
  const run = openRun(repo, ticket.key);
  if (run?.paneId) await closePane(core, ticket.key, run.paneId);
  if (run) endRun(core, run, `ticket moved to ${stageId}`);
  discardPendingFeedback(ticket.key);
  repo.updateTicket(ticket.key, { state: 'active' });
  repo.log({ ticket: ticket.key, actor: 'human', action: 'ticket.move', reason: `${ticket.stageId} -> ${stageId}` });
  await core.startStage(ticket, stage);
}
