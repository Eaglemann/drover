import { HerdrError, type PaneInfo } from '../herdr/driver';
import type { Repo } from '../store/repo';
import type { Actor, Ask, ProjectConfig, Proof, RunState, Stage, StageRun, Ticket, TicketState } from '../types';
import type { EngineDeps } from './engine';
import { logApplied } from './asks';
import { EngineError, message } from './errors';
import { ours } from './ownership';
import { missingWorktreeOpen } from './worktree-recovery';
import { discardPendingFeedback, park, proceed, slotFree, undelivered } from './schedule';
import { createWorktrees, type Removal, removeWorktree } from './worktrees';

/** What the ask and ticket-command operations use of the engine; all of it runs inside the engine's queue. */
export interface Core {
  deps: EngineDeps;
  ticket(key: string): Ticket;
  stage(ticket: Ticket, id: string): Stage;
  snapshot(): Promise<PaneInfo[] | null>; // every pane herdr has, or null when it cannot be read (logged on change)
  // The run's pane as the snapshot shows it, while it is the ticket's own (ownership.ts) and still on
  // the terminal first seen for the run (`terminalId`); undefined when it is gone.
  runPane(ticket: Ticket, run: StageRun, panes: PaneInfo[]): PaneInfo | undefined;
  foreign: Set<string>; // `<ticket> <paneId>` of panes already logged as `pane.foreign` by this engine (ownership.ts)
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

/** Whether the persona is drover's fake agent by its own `agent: fake`. */
export const fakePersona = (config: ProjectConfig, persona: string): boolean => config.personas[persona]?.agent === 'fake';

/**
 * Whether the persona's runs on this ticket are drover's fake agent: its own `agent: fake`, or any
 * persona on a dry ticket. The one place that decides, for launching, for prompting and (through
 * `fakePersona`) for the daemon's refusal of real agents.
 */
export function fakeRun(ticket: Ticket, persona: string): boolean {
  return fakePersona(ticket.config!, persona) || ticket.dry;
}

/**
 * Prompts a run's pane, the only way a prompt reaches a pane after its launch. The pane must be the
 * run's own in `panes` (a snapshot the caller has, else one is taken): a pane that is gone, or whose
 * id now names something else, is never prompted, and neither is any pane while herdr cannot be
 * read; both throw. drover's fake agent is a plain program, so it gets the driver's fixed continue
 * line (`fake: true`) instead of the text; a real agent gets the text.
 */
export async function promptRun(core: Core, ticket: Ticket, run: StageRun, text: string, panes?: PaneInfo[]): Promise<void> {
  const seen = panes ?? await core.snapshot();
  if (!seen) throw new HerdrError('failed', `cannot prompt run ${run.id}: herdr cannot be read`);
  if (!core.runPane(ticket, run, seen)) throw new HerdrError('failed', `cannot prompt run ${run.id}: its pane ${run.paneId} is gone`);
  await core.deps.herdr.prompt(run.paneId!, text, fakeRun(ticket, run.persona!) ? { fake: true } : undefined);
}

/**
 * Closes a pane recorded for the ticket, if `panes` (a snapshot the caller has, else one is taken)
 * shows it as the ticket's own. A pane that is gone, or whose id now names something else, is left
 * alone, and so is every pane while herdr cannot be read. Returns whether herdr was asked to close it.
 *
 * herdr closes a workspace with its last pane. When the pane is the last one of its worktree's
 * workspace (the root pane was closed by hand), a fresh pane is split off first and recorded as the
 * root, so the worktree stays open for the next stage, or for its removal.
 */
export async function closePane(core: Core, ticketKey: string, paneId: string, panes?: PaneInfo[] | null): Promise<boolean> {
  const { repo, herdr } = core.deps;
  const seen = panes === undefined ? await core.snapshot() : panes;
  const pane = seen && ours(repo, core.foreign, ticketKey, paneId, seen);
  if (!seen || !pane) return false;
  try {
    const wt = repo.worktreesFor(ticketKey).find(w => w.workspaceId === pane.workspaceId);
    if (wt && !seen.some(p => p.workspaceId === pane.workspaceId && p.paneId !== paneId)) {
      const root = await herdr.splitPane(paneId);
      repo.upsertWorktree({ ...wt, rootPaneId: root });
      repo.log({ ticket: ticketKey, actor: 'daemon', action: 'worktree.root', reason: `${wt.repo}: ${paneId} was its last pane, ${root} is the root now` });
    }
    await herdr.closePane(paneId);
  } catch (e) {
    repo.log({ ticket: ticketKey, actor: 'daemon', action: 'herdr.error', reason: `close pane ${paneId}: ${message(e)}` });
  }
  return true;
}

/**
 * A ticket that ends (cancelled or done) closes every pane still recorded on its runs: a pass closes
 * its own pane, but rejected, failed and interrupted runs may have left theirs open for inspection.
 * Only panes that are still the ticket's own are closed (`closePane`). Returns those.
 */
export async function closeLeftPanes(core: Core, ticketKey: string, panes?: PaneInfo[] | null): Promise<string[]> {
  let seen = panes === undefined ? await core.snapshot() : panes;
  const closed: string[] = [];
  for (const run of core.deps.repo.runsFor(ticketKey)) {
    if (!run.paneId || run.state === 'passed' || closed.includes(run.paneId)) continue;
    if (!(await closePane(core, ticketKey, run.paneId, seen))) continue;
    closed.push(run.paneId);
    seen = await core.snapshot(); // what is left decides whether the next one is a workspace's last pane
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
    const panes = await core.snapshot();
    if (panes && !core.runPane(ticket, run, panes)) return restartStage(core, ticket, run, 'pane gone at resume');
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
  const panes = await core.snapshot(); // after the panes were closed: a workspace may have closed with its last pane
  for (const wt of repo.worktreesFor(ticket.key)) await removeWorktree(core.deps, wt, 'ticket cancelled', panes);
}

export interface CloseReport { worktrees: { repo: string; path: string; outcome: Removal }[] }

/**
 * Cleans up after a ticket that has ended: panes its runs left are closed and each of its worktrees
 * is removed through herdr, which refuses a dirty one (kept, and reported). The branch is never
 * deleted and the ticket stays as it is, with its folder and history. A done ticket keeps its
 * worktrees until this is asked for; a cancelled one may have kept a dirty one.
 */
export async function close(core: Core, ticket: Ticket): Promise<CloseReport> {
  const { repo } = core.deps;
  requireState(ticket, ['done', 'cancelled'], 'close');
  await closeLeftPanes(core, ticket.key);
  const panes = await core.snapshot();
  if (!panes) throw new EngineError('herdr_failed', `cannot close ticket ${ticket.key}: herdr cannot be read`);
  repo.log({ ticket: ticket.key, actor: 'human', action: 'ticket.close' });
  const worktrees: CloseReport['worktrees'] = [];
  for (const wt of repo.worktreesFor(ticket.key)) {
    worktrees.push({ repo: wt.repo, path: wt.path, outcome: await removeWorktree(core.deps, wt, 'ticket closed', panes) });
  }
  return { worktrees };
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
