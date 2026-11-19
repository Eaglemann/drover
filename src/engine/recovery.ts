import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PaneInfo } from '../herdr/driver';
import type { Repo } from '../store/repo';
import type { Ask, Stage, StageRun, Ticket, TicketState, Worktree } from '../types';
import {
  applyGateAnswer, backToWork, deliver, deliveryText, holdAtGate, insertAsk, isStopAsk, logApplied, STOP_OPTIONS, startHumanStage,
  unapplied, undeliveredAnswer,
} from './asks';
import { cancel, closeLeftPanes, closePane, type Core, openRun, pause, promptRun, restartStage } from './control';
import { message } from './errors';
import { runDir } from './folder';
import { discardPendingFeedback, park, pendingFeedback, slotFree, undelivered } from './schedule';
import { handleMissing, worktreeAsks } from './worktree-recovery';
import { removeWorktree } from './worktrees';

/*
 * Reconciliation of the store with herdr when the daemon starts, from one snapshot. Every action is
 * logged by the daemon as `recover.*`. Open asks are never changed and never raised twice, so a
 * second reconcile changes nothing. A working agent is nudged by an engine's first reconcile, in case
 * its `drover done` failed while the daemon was down; a second daemon restart nudges it again, by design.
 *
 * A ticket that has no open ask may have been cut short inside an operation; what it was doing is
 * read from the store and the log alone (`settle`), and finished as that operation would have.
 *
 * Whether the answer to one of the daemon's own asks was carried out is never inferred: carrying it
 * out logs `ask.apply`, and recovery carries out exactly the answers without one (`unapplied` in
 * asks.ts), each once. Missing worktrees are in worktree-recovery.ts.
 */

const NUDGE = 'The drover daemon was restarted. If you had already finished, run drover done again; otherwise carry on.';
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

/** What reconciliation knows: the snapshot's panes (pane id -> workspace id) and workspaces, and whether this is the engine's first reconcile. */
interface Seen { panes: Map<string, string>; workspaces: Set<string>; first: boolean }

export const hasOpenAsk = (repo: Repo, key: string): boolean => repo.openAsks().some(a => a.ticket === key);

const log = (core: Core, key: string, action: string, reason: string): void =>
  core.deps.repo.log({ ticket: key, actor: 'daemon', action, reason });

export async function reconcile(core: Core): Promise<void> {
  const { repo, herdr } = core.deps;
  let snapshot: PaneInfo[];
  try {
    snapshot = await herdr.snapshot();
  } catch (e) {
    // Nothing is guessed: what herdr has is unknown, so nothing changes, and the engine tries again.
    if (!reconciled.get(core)) reconciled.set(core, false);
    repo.log({ ticket: null, actor: 'daemon', action: 'recover.error', reason: `snapshot: ${message(e)}` });
    return;
  }
  const seen: Seen = {
    panes: new Map(snapshot.map(p => [p.paneId, p.workspaceId])), workspaces: new Set(snapshot.map(p => p.workspaceId)),
    first: !reconciled.get(core),
  };
  reconciled.set(core, true);
  for (const { key } of repo.listTickets()) {
    try {
      await reconcileTicket(core, key, seen);
    } catch (e) {
      repo.log({ ticket: key, actor: 'daemon', action: 'recover.error', reason: message(e) });
    }
  }
}

async function reconcileTicket(core: Core, key: string, seen: Seen): Promise<void> {
  const { repo } = core.deps;
  // A ticket without runs may be part way through creating its worktrees: only one with runs is checked.
  const missing = !repo.runsFor(key).length ? []
    : repo.worktreesFor(key).filter(w => !seen.panes.has(w.rootPaneId) && !seen.workspaces.has(w.workspaceId));
  if (await carryOutWord(core, key, missing)) return; // cancelled just now, the cancel cleaned up
  const ticket = core.ticket(key);
  if (ticket.state === 'done' || ticket.state === 'cancelled') return tidyEnded(core, ticket, seen.panes);
  // A failed ticket is checked for missing worktrees only: it may have failed because one vanished.
  if (!CHECKED.includes(ticket.state) && ticket.state !== 'failed') return;
  if (missing.length) await handleMissing(core, ticket, missing);
  else if (ticket.state !== 'paused' && ticket.state !== 'failed' && !hasOpenAsk(repo, key)) await settle(core, ticket, seen);
}

/**
 * The human's recorded word comes first. An answer to one of the daemon's own asks that was recorded
 * and not carried out (`unapplied`) can only be on a missing-worktree ask or on the last ask of the
 * ticket's latest run, since nothing starts on a ticket between an answer and the reconcile after it.
 * A missing worktree's `reject` and a stop's `cancel` cancel the ticket and `take over` pauses it,
 * each logged `recover.apply`. Carrying out is idempotent: on a ticket that is already there (the
 * daemon died between the state write and its `ask.apply`, or the store is older than `ask.apply`)
 * only `ask.apply` is logged. The same goes for a worktree `approve` whose worktree is there and for
 * a gate's or human stage's answer whose run has ended; while those two are still due they are
 * `handleMissing`'s and `settleGate`'s. Returns whether the ticket was cancelled here.
 */
async function carryOutWord(core: Core, key: string, missing: Worktree[]): Promise<boolean> {
  const { repo } = core.deps;
  const run = repo.runsFor(key).at(-1);
  const last = run && repo.asksFor(run.id).at(-1);
  const due: [Ask, 'cancel' | 'pause' | 'over' | null][] = worktreeAsks(repo, key).map(w =>
    [w.ask, w.ask.answer === 'reject' ? 'cancel' : missing.some(m => m.repo === w.repo) ? null : 'over']);
  if (last && isStopAsk(last)) due.push([last, last.answer === 'cancel' ? 'cancel' : last.answer === 'take over' ? 'pause' : null]);
  else if (last && gateAsk(repo, run)?.id === last.id) due.push([last, openRun(repo, key)?.id === run.id ? null : 'over']);
  let cancelled = false;
  for (const [ask, word] of due) {
    if (!word || !unapplied(repo, ask)) continue;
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
  return cancelled;
}

/**
 * A ticket that is active, waiting on the human or parked, with no open ask. By its open run:
 * - none: an active or waiting ticket goes on from its latest run (`continueTicket`); a parked one is the scheduler's;
 * - at a gate: the stored answer is applied, or the ask raised again when it was never stored (`settleGate`);
 * - live: see `settleLive`.
 * With `seen` null (no snapshot: after a worktree is recreated) a live run is left as it is.
 */
export async function settle(core: Core, ticket: Ticket, seen: Seen | null, sentence?: string): Promise<void> {
  const { repo } = core.deps;
  const run = openRun(repo, ticket.key);
  if (!run) {
    if (ticket.state === 'queued') return;
    if (ticket.state !== 'active') repo.updateTicket(ticket.key, { state: 'active' });
    return continueTicket(core, ticket, sentence);
  }
  if (run.state === 'waiting_gate') return settleGate(core, ticket, run);
  if (seen) await settleLive(core, ticket, run, seen);
}

/**
 * A live run of a ticket with no open ask. A parked ticket is left to the scheduler unless an answer
 * was neither delivered nor deferred. Otherwise: a run whose pane is gone, or that was still starting,
 * is interrupted; a stop whose ask was never stored has it raised again; an answer never delivered is
 * delivered (through the slot check when the ticket is not active); else the ticket goes back to work
 * through the slot check and a working agent is nudged once, since whether its last prompt arrived is
 * not known.
 */
async function settleLive(core: Core, ticket: Ticket, run: StageRun, { panes, first }: Seen): Promise<void> {
  const { repo } = core.deps;
  const answered = undeliveredAnswer(repo, run);
  if (ticket.state === 'queued') {
    if (!answered || undelivered(repo, run)) return; // nothing, or a deferred answer the scheduler delivers
    log(core, ticket.key, 'recover.deliver', `ask ${answered.id}`);
    return backToWork(core, ticket, run, answered);
  }
  const stop = unaskedStop(repo, run);
  // `recover.reask`, not `recover.stop`: the stop itself is already counted (see `unaskedStop`). The
  // ask copes with a gone pane: `more rounds` then starts the stage again.
  if (stop) return raiseStop(core, ticket, run, stop.cause, run.lastOutput ?? '', 'recover.reask', stop.cause);
  const present = run.paneId !== null && panes.has(run.paneId);
  if (!present || run.state === 'starting') return interrupt(core, ticket, run, present);
  if (answered) {
    log(core, ticket.key, 'recover.deliver', `ask ${answered.id}`);
    return ticket.state === 'active' ? deliver(core, ticket, run, answered) : backToWork(core, ticket, run, answered);
  }
  if (ticket.state !== 'active') {
    if (!slotFree(repo, ticket)) {
      log(core, ticket.key, 'recover.resume', `run ${run.id}: no slot, parked`);
      return park(repo, ticket.key);
    }
    repo.updateTicket(ticket.key, { state: 'active' });
    log(core, ticket.key, 'recover.resume', `run ${run.id}`);
  }
  if (run.state === 'working' && first) await nudge(core, ticket, run);
}

/**
 * A stop of this run whose stopped-stage ask was never stored: more `stage.stop` (or `recover.stop`)
 * entries since the run started than stopped-stage asks on it. The cause is the latest entry's.
 */
function unaskedStop(repo: Repo, run: StageRun): { cause: string } | null {
  const started = repo.lastLogId(run.ticket, 'stage.start', `${run.stageId} run ${run.n}`) ?? 0;
  const stops = repo.logFor(run.ticket).filter(e => e.id > started && (e.action === 'stage.stop' || e.action === 'recover.stop'));
  if (stops.length <= repo.asksFor(run.id).filter(isStopAsk).length) return null;
  const last = stops.at(-1)!;
  return { cause: last.action === 'recover.stop' ? 'interrupted' : last.reason ?? '' };
}

/** The stopped-stage ask, as `stopStage` raises it; the log entry comes first (see `unaskedStop`). */
function raiseStop(core: Core, ticket: Ticket, run: StageRun, cause: string, body: string, action: string, reason: string): void {
  const { repo } = core.deps;
  const stage = core.stage(ticket, run.stageId);
  core.dropTimers(run.id);
  repo.updateRun(run.id, { state: 'working' });
  repo.updateTicket(ticket.key, { state: 'waiting_human' });
  log(core, ticket.key, action, reason);
  insertAsk(core, {
    ticket: ticket.key, runId: run.id, type: 'choice', title: `${stage.id} stopped: ${cause}`, body, options: [...STOP_OPTIONS],
  }, 'daemon');
}

/**
 * The run's gate or human-stage ask: its last ask (nothing is raised on a run after it), of the type
 * its stage raises, and never delivered, which only an agent's own ask is.
 */
function gateAsk(repo: Repo, run: StageRun): Ask | undefined {
  const ask = repo.asksFor(run.id).at(-1);
  const gate = ask?.type === (run.persona === null ? 'task' : 'approve') && repo.lastLogId(run.ticket, 'ask.deliver', String(ask.id)) === null;
  return gate ? ask : undefined;
}

/**
 * A run held at its gate (or a human-owned stage) with no open ask: its ask was answered and the
 * answer not carried out (the daemon died doing so), so it is carried out now; or the ask was never
 * stored, so it is raised again.
 */
async function settleGate(core: Core, ticket: Ticket, run: StageRun): Promise<void> {
  const { repo } = core.deps;
  const stage = core.stage(ticket, run.stageId);
  const ask = gateAsk(repo, run);
  if (ask && unapplied(repo, ask)) {
    log(core, ticket.key, 'recover.apply', `ask ${ask.id}: ${ask.answer}`);
    return applyGateAnswer(core, ticket, run, stage, ask);
  }
  log(core, ticket.key, 'recover.gate', stage.id);
  if (run.persona === null) return startHumanStage(core, ticket, run, stage);
  return holdAtGate(core, ticket, run, stage, run.proof ?? 'reported', run.summary ?? '');
}

/**
 * A ticket with no open run, active: the daemon died between a run's end and what follows, and the
 * latest run says where. Passed on the ticket's stage: on as the pass would have gone (its pane
 * closed, the next stage or done), unless the stage's gate was never answered, which is held again.
 * Rejected to another stage: that stage, with the summary as feedback. Otherwise the ticket's stage
 * starts, with `sentence` and, after an interrupted run of it, that run's feedback (see `feedbackAfter`).
 */
async function continueTicket(core: Core, ticket: Ticket, sentence?: string): Promise<void> {
  const { repo } = core.deps;
  const stage = ticket.stageId === null ? ticket.config!.stages[0]! : core.stage(ticket, ticket.stageId);
  const last = repo.runsFor(ticket.key).at(-1);
  if (last?.stageId === stage.id && last.state === 'passed') {
    discardPendingFeedback(ticket.key); // a pass carries no feedback forward
    if (stage.gate === 'human' && last.persona !== null && repo.lastAnsweredAsk(last.id)?.type !== 'approve') {
      log(core, ticket.key, 'recover.advance', `${stage.id} passed, its gate not answered`);
      return holdAtGate(core, ticket, last, stage, last.proof ?? 'reported', last.summary ?? '');
    }
    log(core, ticket.key, 'recover.advance', `${stage.id} passed`);
    if (last.paneId) await closePane(core, ticket.key, last.paneId);
    return core.advance(ticket, stage);
  }
  if (last?.stageId === stage.id && last.state === 'rejected' && stage.onReject !== undefined && stage.onReject !== stage.id) {
    log(core, ticket.key, 'recover.advance', `${stage.id} rejected to ${stage.onReject}`);
    return startWithFeedback(core, ticket, core.stage(ticket, stage.onReject), [sentence, last.summary ?? undefined]);
  }
  const interrupted = last?.stageId === stage.id && last.state === 'interrupted' ? last : undefined;
  log(core, ticket.key, 'recover.start', stage.id);
  const parts = interrupted ? feedbackAfter(core, ticket, interrupted, sentence ?? INTERRUPTED) : [sentence];
  await startWithFeedback(core, ticket, stage, parts);
}

/**
 * The feedback a stage restarted after interrupting `run` is given: `sentence`, then the feedback
 * `run` was started with, then an answer it was given but never delivered (now logged as delivered).
 */
function feedbackAfter(core: Core, ticket: Ticket, run: StageRun, sentence: string): (string | undefined)[] {
  const file = join(runDir(ticket.key, run.n, run.stageId), 'feedback.md');
  const given = existsSync(file) ? readFileSync(file, 'utf8').trimEnd() : undefined;
  const ask = undeliveredAnswer(core.deps.repo, run);
  if (ask) log(core, ticket.key, 'ask.deliver', String(ask.id));
  return [sentence, given, ask ? deliveryText(core, ticket, run, ask) : undefined];
}

/**
 * Starts `stage` (or restarts `restart`'s) with the parts joined by blank lines, after any pending
 * feedback written for this stage; pending feedback for another stage is dropped. The engine drops
 * the pending file as it records the new run; when the stage parks instead, it holds the joined text.
 */
async function startWithFeedback(
  core: Core, ticket: Ticket, stage: Stage, parts: (string | undefined)[], restart?: { run: StageRun; why: string },
): Promise<void> {
  const { repo } = core.deps;
  const all = [...parts, pendingFeedback(ticket.key, stage.id)].filter((p): p is string => !!p);
  const feedback = all.length ? all.join('\n\n') : undefined;
  if (restart) await restartStage(core, ticket, restart.run, restart.why, feedback);
  else await core.startStage(ticket, stage, feedback);
}

async function nudge(core: Core, ticket: Ticket, run: StageRun): Promise<void> {
  try {
    await promptRun(core, ticket, run, NUDGE);
  } catch (e) {
    return core.failRun(ticket, run, e);
  }
  log(core, ticket.key, 'recover.nudge', `run ${run.id}`);
}

/**
 * A live run that will not finish: its pane is gone, or its launch never completed (a pane that is
 * there is closed, since what runs in it is unknown). The stage starts again on a fresh run, with
 * the feedback of `feedbackAfter`; with no rounds left the human chooses instead, through the
 * stopped-stage ask, its run kept `working` as that ask needs (see asks.ts).
 */
async function interrupt(core: Core, ticket: Ticket, run: StageRun, present: boolean): Promise<void> {
  const stage = core.stage(ticket, run.stageId);
  const why = run.paneId === null ? `run ${run.id} was starting and has no pane`
    : present ? `run ${run.id} was still starting` : `the pane of run ${run.id} is gone`;
  if (present) await closePane(core, ticket.key, run.paneId!);
  if (run.round >= stage.maxAttempts) {
    const body = `The drover daemon was restarted and ${why}. The stage has no rounds left.`;
    return raiseStop(core, ticket, run, 'interrupted', body, 'recover.stop', why);
  }
  log(core, ticket.key, 'recover.interrupt', why);
  log(core, ticket.key, 'recover.restart', stage.id);
  await startWithFeedback(core, ticket, stage, feedbackAfter(core, ticket, run, INTERRUPTED), { run, why: `${why} at daemon restart` });
}

/**
 * A finished ticket keeps nothing open in herdr: panes of its runs that are still there are closed,
 * and a cancelled ticket's worktrees are removed again, except those kept because they were dirty.
 * A pane is closed only when the snapshot shows it in one of the ticket's own workspaces: after a
 * herdr restart a pane id may belong to someone else.
 */
async function tidyEnded(core: Core, ticket: Ticket, panes: Map<string, string>): Promise<void> {
  const { repo } = core.deps;
  const own = new Set(repo.worktreesFor(ticket.key).map(w => w.workspaceId));
  const ours = (pane: string) => own.has(panes.get(pane) ?? '');
  for (const pane of await closeLeftPanes(core, ticket.key, ours)) log(core, ticket.key, 'recover.close', pane);
  if (ticket.state !== 'cancelled') return;
  const kept = (wt: Worktree) => repo.logFor(ticket.key).some(e => e.action === 'worktree.keep' && e.reason?.startsWith(`${wt.repo}:`));
  for (const wt of repo.worktreesFor(ticket.key)) {
    if (kept(wt)) continue;
    log(core, ticket.key, 'recover.remove', wt.repo);
    await removeWorktree(core.deps, wt, 'ticket cancelled');
  }
}
