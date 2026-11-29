import { join } from 'node:path';
import { cliPath, ctlDir } from '../agents/channel';
import type { PaneInfo } from '../herdr/driver';
import type { Repo } from '../store/repo';
import type { Ask, Stage, StageRun, Ticket, TicketState, Worktree } from '../types';
import {
  answersAsFeedback, applyFailed, applyGateAnswer, applyRejectLimit, deliverAll, holdAtGate, insertAsk, isStopAsk, logApplied,
  restartLostScope, STOP_OPTIONS, startHumanStage, unapplied, unappliedGate, undeliveredAnswers,
} from './asks';
import { applyBudget } from './budget';
import { CHECK_PGID, killRecordedCheck } from './check';
import { cancel, cleansAtEnd, closeLeftPanes, closePane, openRun, pause, restartStage } from './control';
import type { Core } from './core';
import { message } from './errors';
import { writeEvidence } from './evidence';
import { feedbackFile, readKept, readTicketRepos } from './folder';
import { scopeKept } from './gates';
import { pruneLeft } from './kept';
import { answerLimit, limited } from './limits';
import { applyGrant, raiseUnraised } from './grants';
import { isOwnerless, startOwnerless } from './ownerless';
import { panesOf, present } from './ownership';
import { answerReviewer } from './panel';
import { sendPrompt } from './pending';
import { answerPr, recoverPrs } from './pr';
import { answerDiff, closeAwaited, NOT_STARTED, PANE_LOST, resumeCommit } from './stage-diff';
import { discardPendingFeedback, park, pendingFeedback, slotFree } from './schedule';
import { answerScript, scriptUnsure } from './scripts';
import { recoverKeepers } from './remember';
import { reconcileSeats } from './seats';
import { reconcileTurns } from './supervisor';
import { runTo, ticketTo } from './transitions';
import { handleMissing, worktreeAsks } from './worktree-recovery';
import { pruneWorktrees, removeWorktree } from './worktrees';

/*
 * Reconciliation of the store with herdr when the daemon starts, from one snapshot. Every action is
 * logged by the daemon as `recover.*`. Open asks are never changed and never raised twice, so a
 * second reconcile changes nothing. A working agent is nudged by an engine's first reconcile, in case
 * its `drover done` failed while the daemon was down; a second daemon restart nudges it again, by design.
 *
 * A ticket that has no open ask may have been cut short inside an operation; what it was doing is
 * read from the store alone (`settle`), and finished as that operation would have. The log is
 * written, never read.
 *
 * Whether the answer to one of the daemon's own asks was carried out is never inferred: carrying it
 * out sets the ask's `appliedAt`, and recovery carries out exactly the answers without one
 * (`unapplied` in asks.ts), each once. Missing worktrees are in worktree-recovery.ts.
 */

const nudgeText = (run: StageRun): string =>
  `The drover daemon was restarted. If you had already finished, run ${cliPath(run.id)} done again; otherwise carry on.`;
const INTERRUPTED = 'The previous attempt was interrupted.';
const CHECKED: TicketState[] = ['active', 'waiting_human', 'paused', 'queued'];

/**
 * Per engine (by its core): true once a reconcile has read herdr, false while it only tried. Nudges
 * are sent only by an engine's first reconcile that read herdr: later, every run has been prompted,
 * held or started by this engine itself.
 */
const reconciled = new WeakMap<Core, boolean>();

/**
 * Whether the engine tried to reconcile and could not read herdr yet. Until it can, which every tick
 * tries again, nothing may start an agent (see engine.ts). Never true for an engine that was not
 * asked to reconcile.
 */
export const notReconciled = (core: Core): boolean => reconciled.get(core) === false;

/** Engines (by their core) whose reconcile after a herdr reconnect could not read herdr and is still due. */
const reconnects = new WeakSet<Core>();

/** The reconcile still due, which every tick tries again: the first one (`start`), or one after a herdr reconnect. */
export const reconcileDue = (core: Core): 'start' | 'reconnect' | null =>
  notReconciled(core) ? 'start' : reconnects.has(core) ? 'reconnect' : null;

/** Whether a reconcile is still due: until it succeeds no agent starts and the scheduler waits (engine.ts). */
export const reconcilePending = (core: Core): boolean => reconcileDue(core) !== null;

/**
 * What reconciliation knows: the snapshot's panes, whether this is the engine's first reconcile, and
 * whether the daemon started (`start`) or herdr's event connection came back (`reconnect`).
 */
interface Seen { panes: PaneInfo[]; first: boolean; cause: 'start' | 'reconnect' }

/** Whether the ticket waits on an ask. One of kind `vault` is beside the ticket (remember.ts): nothing waits on it. */
export const hasOpenAsk = (repo: Repo, key: string): boolean => repo.openAsks().some(a => a.ticket === key && a.kind !== 'vault');

const log = (core: Core, key: string, action: string, reason: string): void =>
  core.deps.repo.log({ ticket: key, actor: 'daemon', action, reason });

export async function reconcile(core: Core, cause: 'start' | 'reconnect' = 'start'): Promise<void> {
  const { repo } = core.deps;
  if (cause === 'start') pruneLeft(core); // kept refs an earlier daemon could not drop are dropped by the next pass (kept.ts)
  if (cause === 'start') recoverPrs(core); // a push or a pull request nobody saw end is asked about before anything is sent (pr.ts)
  const snapshot = await core.snapshot();
  if (!snapshot) {
    // Nothing is guessed: what herdr has is unknown, so nothing changes, and the engine tries again
    // on every tick. Logged when that starts, not on every try (the cause is in `herdr.error`).
    const retry = reconcileDue(core) !== null;
    if (!reconciled.get(core)) reconciled.set(core, false);
    if (cause === 'reconnect') reconnects.add(core);
    if (!retry) repo.log({ ticket: null, actor: 'daemon', action: 'recover.error', reason: 'snapshot: herdr could not be read' });
    return;
  }
  const seen: Seen = { panes: snapshot, first: !reconciled.get(core), cause };
  reconciled.set(core, true);
  reconnects.delete(core);
  if (cause === 'start') orphans(core, snapshot); // before anything is ended or started again
  // First: each seat at work ends, and its retry is queued (seats.ts), so no ticket is parked for a slot one of them held.
  if (cause === 'start') await reconcileSeats(core, snapshot);
  if (cause === 'start') recoverKeepers(core); // a vault commit an earlier daemon made and did not check is checked (remember.ts)
  for (const { key } of repo.ticketRows()) {
    try {
      await reconcileTicket(core, key, seen);
    } catch (e) {
      repo.log({ ticket: key, actor: 'daemon', action: 'recover.error', reason: message(e) });
    }
  }
  if (cause === 'start') await reconcileTurns(core, snapshot); // open proposals stay as stored (spec section 14)
  // A daemon that starts writes the evidence of every ticket that has not ended once: what an earlier one recorded and did not get to write is in it.
  if (seen.first) for (const t of repo.ticketRows()) if (!['new', 'done', 'cancelled'].includes(t.state)) writeEvidence(core, t.key);
}

/**
 * A daemon that died between a pane split and the store write that records it (a run, a seat or a supervisor turn left `starting`
 * with no pane) may have left that pane open. Nothing proves which pane it was: herdr names no pane's maker, and the human opens panes
 * in the same workspaces (a diff, a pull request, notes). So none is closed: each pane of such a ticket's worktrees that nothing
 * records is named in the log (`pane.orphan`), once per daemon start, for the human to close.
 */
function orphans(core: Core, panes: PaneInfo[]): void {
  const { repo } = core.deps;
  for (const t of repo.ticketRows()) {
    const owners = [...repo.runsFor(t.key), ...repo.seatsForTicket(t.key), ...repo.turnsForProject(t.project).filter(x => x.ticket === t.key)];
    if (!owners.some(x => x.state === 'starting' && x.paneId === null)) continue;
    const wts = repo.worktreesFor(t.key);
    const recorded = new Set([...wts.map(w => w.rootPaneId), ...owners.map(x => x.paneId)]);
    for (const pane of wts.flatMap(w => panesOf(w, panes))) {
      if (!recorded.has(pane.paneId)) log(core, t.key, 'pane.orphan', `${pane.paneId}: no run, seat or turn records it; drover cannot tell whether it split it, so it is left open`);
    }
  }
}

async function reconcileTicket(core: Core, key: string, seen: Seen): Promise<void> {
  const { repo } = core.deps;
  // A daemon that was killed may have left a check command running in a worktree: only a ticket's
  // latest run can have one. It is killed before anything is checked again or removed; a check this
  // engine started (before herdr could first be read) is its own and goes on.
  const latest = repo.runsFor(key).at(-1);
  if (seen.first && latest && !core.hasCheck(latest.id)) killRecordedCheck(join(ctlDir(latest.id), CHECK_PGID));
  // A ticket without runs may be part way through creating its worktrees: only one with runs is checked.
  // A worktree is there only while its workspace is open for its path (ownership.ts).
  const missing = !repo.runsFor(key).length ? [] : repo.worktreesFor(key).filter(w => !present(w, seen.panes));
  if (await carryOutWord(core, key, missing)) return; // cancelled or started just now: nothing left to settle
  const ticket = core.ticket(key);
  if (ticket.state === 'done' || ticket.state === 'cancelled') return tidyEnded(core, ticket, seen.panes);
  // A failed ticket is checked for missing worktrees only: it may have failed because one vanished.
  if (!CHECKED.includes(ticket.state) && ticket.state !== 'failed') return;
  if (missing.length) return handleMissing(core, ticket, missing);
  if (ticket.state !== 'paused' && ticket.state !== 'failed' && !hasOpenAsk(repo, key)) await settle(core, ticket, seen);
  // Asks a stopped daemon had queued for denied tool calls, after the settle: a run whose pane is gone was interrupted, and gets none.
  raiseUnraised(core, key);
}

/**
 * The human's recorded word comes first. An answer to one of the daemon's own asks that was recorded
 * and not carried out (`unapplied`) can only be on a missing-worktree ask, a failed ticket's ask or
 * the last ask of the ticket's latest run, since nothing starts on a ticket between an answer and the
 * reconcile after it.
 * A missing worktree's `reject` and a stop's `cancel` cancel the ticket and `take over` pauses it,
 * each logged `recover.apply`. A take over cut short by a crash comes back as a plain pause, not
 * taken over (control.ts `takeOver`): its agent's calls are all denied, which fails closed, and the
 * human takes it over again (`ticket take-over`) to drive it. Carrying out is idempotent: on a ticket that is already there (the
 * daemon died between the state write and its `ask.apply`, or the store is older than `ask.apply`)
 * the ask is only marked applied (`logApplied`). The same goes for a worktree `approve` whose
 * worktree is there and for a gate's or human stage's answer whose run has ended; while those two
 * are still due they are `handleMissing`'s and `settleGate`'s.
 * A reject-limit, failed ticket's, diff, script, pr, reviewer or limit ask's answer is carried out by the function `answer` uses,
 * which marks it applied with its first state write; on an ended ticket it is only marked applied.
 * Returns whether the ticket was cancelled, or a stage started, here: nothing else is left to settle.
 */
async function carryOutWord(core: Core, key: string, missing: Worktree[]): Promise<boolean> {
  const { repo } = core.deps;
  const run = repo.runsFor(key).at(-1);
  const last = run && repo.asksFor(run.id).at(-1);
  const due: [Ask, 'cancel' | 'pause' | 'over' | null][] = worktreeAsks(repo, key).map(w =>
    [w.ask, w.ask.answer === 'reject' ? 'cancel' : missing.some(m => m.repo === w.repo) ? null : 'over']);
  if (last && isStopAsk(last)) due.push([last, last.answer === 'cancel' ? 'cancel' : last.answer === 'take over' ? 'pause' : null]);
  else {
    const gate = last && gateAsk(repo, run, core.stage(core.ticket(key), run.stageId));
    if (gate) due.push([gate, openRun(repo, key)?.id === run.id ? null : 'over']);
  }
  let cancelled = false;
  for (const [ask, word] of due) {
    if (!word || !unapplied(ask)) continue;
    const ticket = core.ticket(key);
    const ended = ticket.state === 'done' || ticket.state === 'cancelled';
    // Already there: ended, or for `take over` paused (a failed ticket has stopped for the human as well).
    if (word === 'over' || ended || (word === 'pause' && (ticket.state === 'paused' || ticket.state === 'failed'))) {
      logApplied(repo, ask);
      continue;
    }
    log(core, key, 'recover.apply', `ask ${ask.id}: ${ask.answer}`);
    if (word === 'pause') pause(core, ticket, ask);
    else {
      await cancel(core, ticket, ask);
      cancelled = true;
    }
  }
  // A grant or budget ask's answer: its store part, once (a budget's reject pauses); the agent is told by `settleLive` (or at resume).
  for (const ask of repo.asksForTicket(key)) {
    if ((ask.kind !== 'grant' && ask.kind !== 'budget') || !unapplied(ask)) continue;
    log(core, key, 'recover.apply', `ask ${ask.id}: ${ask.answer}`);
    if (ask.kind === 'grant') applyGrant(core, ask);
    else applyBudget(core, ask);
  }
  for (const ask of repo.asksForTicket(key)) {
    if ((ask.kind !== 'reject_limit' && ask.kind !== 'failed' && ask.kind !== 'diff' && ask.kind !== 'script' && ask.kind !== 'pr' && ask.kind !== 'reviewer' && ask.kind !== 'limit') || !unapplied(ask)) continue;
    const ticket = core.ticket(key);
    const of = ask.runId === null ? null : repo.getRun(ask.runId);
    // A diff, script, pr or reviewer ask's answer is for its run as the ask left it: on one that has ended, or on a ticket no longer waiting, it is over.
    const over = (ask.kind === 'diff' || ask.kind === 'script' || ask.kind === 'pr' || ask.kind === 'reviewer') && ((ticket.state !== 'waiting_human' && ticket.state !== 'watching') || openRun(repo, key)?.id !== of?.id);
    if (ticket.state === 'done' || ticket.state === 'cancelled' || over) {
      logApplied(repo, ask);
      continue;
    }
    log(core, key, 'recover.apply', `ask ${ask.id}: ${ask.answer}`);
    if (ask.kind === 'script' || ask.kind === 'pr') {
      if (ask.kind === 'pr') await answerPr(core, ticket, of!, ask);
      else await answerScript(core, ticket, of!, core.stage(ticket, of!.stageId), ask);
      return true; // cancelled, or its stage entered again
    }
    if (ask.kind === 'diff') {
      await answerDiff(core, ticket, of!, core.stage(ticket, of!.stageId), ask);
      if (ask.answer === 'cancel') return true;
      continue;
    }
    if (ask.kind === 'reviewer') {
      answerReviewer(core, ticket, of!, ask); // the pass that follows settles the panel, or starts the seat
      continue;
    }
    if (ask.kind === 'limit') {
      await answerLimit(core, ticket, ask); // `keep waiting`: limited again, and the scheduler's; `cancel`: cancelled
      if (ask.answer === 'cancel') return true;
      continue;
    }
    await (ask.kind === 'failed' ? applyFailed : applyRejectLimit)(core, ticket, ask);
    if (ask.answer !== 'take over') return true;
  }
  return cancelled;
}

/**
 * A ticket that is active, waiting on the human or parked, with no open ask. By its open run:
 * - none: an active or waiting ticket goes on from its latest run (`continueTicket`), and fails if that
 *   throws, rather than stay active without a run; a parked one is the scheduler's;
 * - at a gate: the stored answer is applied, or the ask raised again when it was never stored (`settleGate`);
 * - live: see `settleLive`.
 * With `seen` null (no snapshot: after a worktree is recreated) a live run is left as it is.
 */
export async function settle(core: Core, ticket: Ticket, seen: Seen | null, sentence?: string): Promise<void> {
  const { repo } = core.deps;
  const run = openRun(repo, ticket.key);
  if (!run) {
    if (ticket.state === 'queued') return;
    if (ticket.state !== 'active') ticketTo(repo, ticket.key, 'active');
    try {
      return await continueTicket(core, ticket, sentence);
    } catch (e) {
      return core.failTicket(ticket, message(e));
    }
  }
  if (scriptUnsure(core, ticket, run)) return; // its script was running when the daemon stopped: asked about, not run again (scripts.ts)
  if (run.state === 'waiting_gate') return settleGate(core, ticket, run);
  if (seen) await settleLive(core, ticket, run, seen);
}

/**
 * A live run of a ticket with no open ask. A parked ticket is left to the scheduler unless an answer
 * was neither delivered nor deferred. A run whose setup this engine is running is left to it.
 * Otherwise: a run whose pane is gone (unless this engine meant it to go for the commit: stage-diff.ts
 * `closeAwaited`), or that was still starting, is interrupted; a stop whose ask
 * was never stored has it raised again; an answer never delivered is delivered (through the slot
 * check when the ticket is not active); else the ticket goes back to work through the slot check,
 * an ask a stopped daemon had queued for a denied tool call is raised, and without one a working
 * agent is nudged once, since whether its last prompt arrived is not known.
 *
 * A run with no persona that is no human's stage (a script, a panel) has no pane: it is never interrupted
 * or started again for lack of one. It is entered again on the same run (`startOwnerless`), which goes on
 * from the store and the ticket folder, so nothing is repeated.
 */
async function settleLive(core: Core, ticket: Ticket, run: StageRun, { panes, first, cause }: Seen): Promise<void> {
  const { repo } = core.deps;
  const stage = core.stage(ticket, run.stageId);
  if (isOwnerless(run, stage)) {
    if (ticket.state === 'queued') return; // the scheduler's, which enters it again too
    if (ticket.state !== 'active') {
      if (!slotFree(repo, ticket, false)) return park(repo, ticket.key);
      ticketTo(repo, ticket.key, 'active');
    }
    return startOwnerless(core, ticket, run, stage);
  }
  const answers = undeliveredAnswers(repo, run); // every one, in order: several can wait (pending.ts)
  const recoverDeliver = () => log(core, ticket.key, 'recover.deliver', `ask ${answers.map(a => a.id).join(', ')}`);
  if (ticket.state === 'queued') {
    if (!answers.length || answers.some(a => a.deferredAt !== null)) return; // nothing, or a deferred answer the scheduler delivers
    recoverDeliver();
    return deliverAll(core, ticket, run, answers);
  }
  // `recover.reask`, not `recover.stop`: the stop itself is already counted (see `unaskedStop`). The
  // ask copes with a gone pane: `more rounds` then starts the stage again.
  if (unaskedStop(repo, run)) {
    const stopCause = run.stopCause ?? '';
    return raiseStop(core, ticket, run, stopCause, run.lastOutput ?? '', 'recover.reask', stopCause);
  }
  if (run.state === 'starting' && core.hasCheck(run.id)) return; // its setup, in flight in this engine, goes on
  if (await resumeCommit(core, ticket, run)) return; // its pane was closed for its commit (stage-diff.ts): the commit goes on, no agent is restarted
  const there = core.runPane(ticket, run, panes) !== undefined;
  // A stop's answer that waits, for a run whose pane is gone: delivering it starts the stage again (asks.ts `deliver`), no second stop.
  if (!there && answers.some(isStopAsk)) {
    recoverDeliver();
    return deliverAll(core, ticket, run, answers);
  }
  // A run still `starting` with its pane there may be one whose launch prompt waited for a dialog
  // to close (pending.ts): that prompt was in the old daemon's memory, so the run is restarted too.
  if ((!there && !closeAwaited(core, run.id)) || run.state === 'starting') { // (a pane being closed for the commit is meant to go: the next review confirms it)
    return interrupt(core, ticket, run, there, cause === 'reconnect' ? 'herdr_restarted' : 'daemon_restarted', panes);
  }
  if (answers.length) {
    recoverDeliver();
    return deliverAll(core, ticket, run, answers);
  }
  if (ticket.state !== 'active') {
    if (!slotFree(repo, ticket)) {
      log(core, ticket.key, 'recover.resume', `run ${run.id}: no slot, parked`);
      return park(repo, ticket.key);
    }
    ticketTo(repo, ticket.key, 'active');
    log(core, ticket.key, 'recover.resume', `run ${run.id}`);
  }
  // An ask a stopped daemon had queued for a denied tool call comes first: an agent told to wait for it is not nudged.
  raiseUnraised(core, ticket.key);
  if (run.state === 'working' && first && !hasOpenAsk(repo, ticket.key)) await nudge(core, ticket, run, panes);
}

/**
 * Whether the run has a stop whose stopped-stage ask was never stored: more stops counted on it
 * (`stops`) than stopped-stage asks. The cause is the latest stop's (`stopCause`).
 */
const unaskedStop = (repo: Repo, run: StageRun): boolean => run.stops > repo.asksFor(run.id).filter(isStopAsk).length;

/**
 * The stopped-stage ask, as `stopStage` raises it. A new stop is counted by the caller, with its
 * cause, before this stores the ask (see `unaskedStop`); one asked again is not counted again.
 */
function raiseStop(core: Core, ticket: Ticket, run: StageRun, cause: string, body: string, action: string, reason: string): void {
  const { repo } = core.deps;
  const stage = core.stage(ticket, run.stageId);
  core.dropTimers(run.id);
  if (run.state === 'checking') runTo(repo, run.id, 'working'); // a `starting` run stays so: its agent may never have had its prompt
  ticketTo(repo, ticket.key, 'waiting_human');
  log(core, ticket.key, action, reason);
  insertAsk(core, {
    ticket: ticket.key, runId: run.id, type: 'choice', title: `${stage.id} stopped: ${cause}`, body, options: [...STOP_OPTIONS],
    kind: 'stopped_stage', subject: null,
  }, 'daemon');
}

/**
 * The run's gate or human-stage ask: its last ask (nothing but a script ask is raised on a run after it), of the type
 * its stage raises, and never delivered, which only an agent's own ask is. An agent may raise an
 * `approve` of its own, so one counts as the gate's only on a run that reached its gate (`gateAt`).
 */
function gateAsk(repo: Repo, run: StageRun, stage: Stage): Ask | undefined {
  // A script ask can follow an approval that is still being carried out (scripts.ts): the unapplied one is found first.
  const ask = unappliedGate(repo, run) ?? repo.asksFor(run.id).at(-1);
  // A diff or budget ask is of type approve too, and is carried out by `answerDiff` or `applyBudget`.
  if (!ask || ask.deliveredAt !== null || ask.kind === 'diff' || ask.kind === 'budget') return undefined;
  if (stage.owner === 'human') return ask.type === 'task' ? ask : undefined; // (a run without a persona may be a script's or a panel's: no human stage)
  return ask.type === 'approve' && run.gateAt !== null ? ask : undefined;
}

/**
 * A run held at its gate (or a human-owned stage) with no open ask: its ask was answered and the
 * answer not carried out (the daemon died doing so), so it is carried out now; or the ask was never
 * stored, so it is raised again, unless it is a spec gate with no kept scope, whose stage runs again.
 */
async function settleGate(core: Core, ticket: Ticket, run: StageRun): Promise<void> {
  const { repo } = core.deps;
  const stage = core.stage(ticket, run.stageId);
  const ask = gateAsk(repo, run, stage);
  if (ask && unapplied(ask)) {
    log(core, ticket.key, 'recover.apply', `ask ${ask.id}: ${ask.answer}`);
    return applyGateAnswer(core, ticket, run, stage, ask);
  }
  log(core, ticket.key, 'recover.gate', stage.id);
  if (stage.owner === 'human') return startHumanStage(core, ticket, run, stage);
  if (stage.id === 'spec' && !scopeKept(ticket, run)) return restartLostScope(core, ticket, run); // nothing to show the human
  return holdAtGate(core, ticket, run, stage, run.proof ?? 'reported', run.summary ?? '');
}

/**
 * A ticket with no open run, active: the daemon died between a run's end and what follows, and the
 * latest run says where. Passed on the ticket's stage: on as the pass would have gone (its pane
 * closed, after intake the worktrees of the repos it did not keep removed, the next stage or done); a
 * gated run passes only through its gate's answer.
 * Rejected to another stage: that stage, with the summary as feedback. Otherwise the ticket's stage
 * starts, with `sentence` and, after an interrupted run of it, that run's feedback (see `feedbackAfter`),
 * or after a run of it rejected back to itself, that run's summary.
 */
async function continueTicket(core: Core, ticket: Ticket, sentence?: string): Promise<void> {
  const { repo } = core.deps;
  const stage = ticket.stageId === null ? ticket.config!.stages[0]! : core.stage(ticket, ticket.stageId);
  const last = repo.runsFor(ticket.key).at(-1);
  // (A `remember` run that failed holds nothing: the ticket goes on from it as from a pass.)
  if (last?.stageId === stage.id && (last.state === 'passed' || (stage.keeper !== undefined && last.state === 'failed'))) {
    discardPendingFeedback(ticket.key); // a pass carries no feedback forward
    log(core, ticket.key, 'recover.advance', `${stage.id} passed`);
    if (last.paneId) await closePane(core, ticket.key, last.paneId);
    const kept = stage.id === 'intake' ? readTicketRepos(ticket.key) : null;
    if (kept) await pruneWorktrees(core.deps, ticket, kept, await core.snapshot());
    return core.advance(ticket, stage);
  }
  if (last?.stageId === stage.id && last.state === 'rejected' && stage.onReject !== undefined && stage.onReject !== stage.id) {
    log(core, ticket.key, 'recover.advance', `${stage.id} rejected to ${stage.onReject}`);
    return startWithFeedback(core, ticket, core.stage(ticket, stage.onReject), [sentence, last.summary ?? undefined]);
  }
  const interrupted = last?.stageId === stage.id && last.state === 'interrupted' ? last : undefined;
  // Rejected back to itself: the summary is the feedback, unless it was already kept as pending feedback.
  const rejected = last?.stageId === stage.id && last.state === 'rejected' && pendingFeedback(repo, ticket.key, stage.id) === undefined ? last : undefined;
  log(core, ticket.key, 'recover.start', stage.id);
  const parts = interrupted ? feedbackAfter(core, ticket, interrupted, sentence ?? INTERRUPTED) : [sentence, rejected?.summary ?? undefined];
  await startWithFeedback(core, ticket, stage, parts);
}

/**
 * The feedback a stage restarted after interrupting `run` is given (or after its commit could not be
 * made: stage-diff.ts): `sentence`, then the feedback `run` was started with, then the answers it was
 * given but never delivered, in order, now marked delivered; a block's keys are not passed on
 * (`answersAsFeedback`).
 */
export function feedbackAfter(core: Core, ticket: Ticket, run: StageRun, sentence: string): (string | undefined)[] {
  const given = readKept(feedbackFile(ticket.key, run.n, run.stageId))?.trimEnd(); // the daemon's own copy, not the run directory's
  return [sentence, given, answersAsFeedback(core, ticket, run)];
}

/**
 * Starts `stage` (or restarts `restart`'s) with the parts joined by blank lines, after any pending
 * feedback written for this stage; pending feedback for another stage is dropped. The engine drops
 * the pending file as it records the new run; when the stage parks instead, it holds the joined text.
 */
async function startWithFeedback(
  core: Core, ticket: Ticket, stage: Stage, parts: (string | undefined)[], restart?: { run: StageRun; why: string; keepSession: boolean },
): Promise<void> {
  const { repo } = core.deps;
  const all = [...parts, pendingFeedback(core.deps.repo, ticket.key, stage.id)].filter((p): p is string => !!p);
  const feedback = all.length ? all.join('\n\n') : undefined;
  if (restart) await restartStage(core, ticket, restart.run, restart.why, feedback, restart.keepSession);
  else await core.startStage(ticket, stage, feedback);
}

async function nudge(core: Core, ticket: Ticket, run: StageRun, panes: PaneInfo[]): Promise<void> {
  try {
    if (!(await sendPrompt(core, ticket, run, { kind: 'nudge', text: nudgeText(run) }, panes))) return; // the agent is blocked: it waits (pending.ts)
  } catch (e) {
    return core.failRun(ticket, run, e);
  }
  log(core, ticket.key, 'recover.nudge', `run ${run.id}`);
}

/**
 * A live run that will not finish: its pane is gone, or its launch never completed (a pane that is
 * there is closed, since what runs in it is unknown). The stage starts again on a fresh run, with
 * the feedback of `feedbackAfter`; with no rounds left the human chooses instead, through the
 * stopped-stage ask, its run kept `working` as that ask needs (see asks.ts). `when` says whether a
 * restarted daemon found it so, or the reconcile after herdr's event connection came back, or a
 * running daemon saw the pane go (engine.ts `review`, or a check failure it could not prompt).
 */
/** Marks the run as one whose pane was lost (stage-diff.ts `PANE_LOST`), once: the run that follows it is in the next round. */
export function paneLost(core: Core, run: StageRun): void {
  if (!run.lastOutput?.startsWith(PANE_LOST)) core.deps.repo.updateRun(run.id, { lastOutput: `${PANE_LOST}${run.lastOutput ?? ''}` });
}

/** Marks a run cut while still `starting` (stage-diff.ts `NOT_STARTED`), once: the run that follows it is in the same round, with its limit count. */
export function notStarted(core: Core, run: StageRun): void {
  if (!run.lastOutput?.startsWith(NOT_STARTED)) core.deps.repo.updateRun(run.id, { lastOutput: `${NOT_STARTED}${run.lastOutput ?? ''}` });
}

export async function interrupt(
  core: Core, ticket: Ticket, run: StageRun, present: boolean, when: 'daemon_restarted' | 'herdr_restarted' | 'running', panes?: PaneInfo[],
): Promise<void> {
  if (await limited(core, ticket, run)) return; // its record says its agent stopped on a limit: parked, not interrupted (limits.ts)
  const stage = core.stage(ticket, run.stageId);
  const why = run.paneId === null ? `run ${run.id} was starting and has no pane`
    : present ? `run ${run.id} was still starting` : `the pane of run ${run.id} is gone`;
  if (present) await closePane(core, ticket.key, run.paneId!, panes);
  if (run.round >= stage.maxAttempts) {
    const body = when === 'daemon_restarted' ? `The drover daemon was restarted and ${why}. The stage has no rounds left.`
      : when === 'herdr_restarted' ? `herdr was restarted and ${why}. The stage has no rounds left.`
      : `While the stage was running, ${why}. The stage has no rounds left.`;
    // Counted in the same transaction as the stop's state change (see `unaskedStop`).
    return core.deps.repo.atomically(() => {
      core.deps.repo.countStop(run.id, 'interrupted');
      raiseStop(core, ticket, run, 'interrupted', body, 'recover.stop', why);
    });
  }
  // The interruption uses this round: the run that follows is in the next one (stage-diff.ts `carried`). Marked once, also when a daemon died right here.
  // A run still `starting` never had its prompt: it worked on nothing, and uses no attempt (the same round goes on).
  if (run.state !== 'starting') paneLost(core, run);
  else notStarted(core, run);
  log(core, ticket.key, 'recover.interrupt', why);
  log(core, ticket.key, 'recover.restart', stage.id);
  const at = when === 'daemon_restarted' ? ' at daemon restart' : when === 'herdr_restarted' ? ' at herdr restart' : '';
  const restart = { run, why: `${why}${at}`, keepSession: !present }; // its pane went by itself: its session may be resumed (resume.ts); one the daemon closed is not
  await startWithFeedback(core, ticket, stage, feedbackAfter(core, ticket, run, INTERRUPTED), restart);
}

/**
 * A finished ticket keeps nothing open in herdr: panes of its runs that are still there are closed,
 * and the worktrees of a cancelled ticket, or of a done one whose worktrees go at its end (control.ts `cleansAtEnd`), are removed again, except those kept because they were dirty.
 * Only what the snapshot shows as the ticket's own is closed or removed (ownership.ts): after a
 * herdr restart a recorded id may name something else.
 */
async function tidyEnded(core: Core, ticket: Ticket, panes: PaneInfo[]): Promise<void> {
  const { repo } = core.deps;
  const closed = await closeLeftPanes(core, ticket.key, panes);
  for (const pane of closed) log(core, ticket.key, 'recover.close', pane);
  if (ticket.state !== 'cancelled' && !cleansAtEnd(repo, ticket)) return; // (a done ticket whose worktrees go at its end: `finishTicket`)
  const left = repo.worktreesFor(ticket.key).filter(wt => !wt.kept);
  if (!left.length) return;
  const now = closed.length ? await core.snapshot() : panes; // a workspace may have closed with its last pane
  for (const wt of left) {
    log(core, ticket.key, 'recover.remove', wt.repo);
    await removeWorktree(core.deps, wt, ticket.state === 'cancelled' ? 'ticket cancelled' : 'ticket done', now);
  }
}
