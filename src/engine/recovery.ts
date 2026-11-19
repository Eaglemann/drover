import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HerdrError, type PaneInfo } from '../herdr/driver';
import { LIVE_RUN_STATES, type Repo } from '../store/repo';
import type { Ask, Stage, StageRun, Ticket, TicketState, Worktree } from '../types';
import {
  applyGateAnswer, backToWork, deliver, deliveryText, holdAtGate, insertAsk, isStopAsk, STOP_OPTIONS, startHumanStage, undeliveredAnswer,
} from './asks';
import { cancel, closeLeftPanes, closePane, type Core, endRun, openRun, promptRun, restartStage } from './control';
import { EngineError, message } from './errors';
import { runDir } from './folder';
import { discardPendingFeedback, park, pendingFeedback, slotFree, undelivered } from './schedule';
import { removeWorktree } from './worktrees';

/*
 * Reconciliation of the store with herdr when the daemon starts, from one snapshot. Every action is
 * logged by the daemon as `recover.*`. Open asks are never changed and never raised twice, so a
 * second reconcile changes nothing. A working agent is nudged by an engine's first reconcile, in case
 * its `drover done` failed while the daemon was down; a second daemon restart nudges it again, by design.
 *
 * A ticket that has no open ask may have been cut short inside an operation; what it was doing is
 * read from the store and the log alone (`settle`), and finished as that operation would have.
 */

const NUDGE = 'The drover daemon was restarted. If you had already finished, run drover done again; otherwise carry on.';
const INTERRUPTED = 'The previous attempt was interrupted.';
const CHECKED: TicketState[] = ['active', 'waiting_human', 'paused', 'queued'];

/**
 * Engines (by their core) that have reconciled once. Nudges are sent only by an engine's first
 * reconcile: later, every run has been prompted, held or started by this engine itself.
 */
const reconciledOnce = new WeakSet<Core>();

/** What reconciliation knows: the snapshot's panes, and whether this is the engine's first reconcile. */
interface Seen { panes: Set<string>; first: boolean }

const liveRun = (repo: Repo, key: string): StageRun | undefined =>
  repo.runsFor(key).filter(r => LIVE_RUN_STATES.includes(r.state)).at(-1);

const hasOpenAsk = (repo: Repo, key: string): boolean => repo.openAsks().some(a => a.ticket === key);

const log = (core: Core, key: string, action: string, reason: string): void =>
  core.deps.repo.log({ ticket: key, actor: 'daemon', action, reason });

export async function reconcile(core: Core): Promise<void> {
  const { repo, herdr } = core.deps;
  let snapshot: PaneInfo[];
  try {
    snapshot = await herdr.snapshot();
  } catch (e) {
    // Nothing is guessed: what herdr has is unknown, so nothing changes.
    repo.log({ ticket: null, actor: 'daemon', action: 'recover.error', reason: `snapshot: ${message(e)}` });
    return;
  }
  const workspaces = new Set(snapshot.map(p => p.workspaceId));
  const seen: Seen = { panes: new Set(snapshot.map(p => p.paneId)), first: !reconciledOnce.has(core) };
  reconciledOnce.add(core);
  for (const ticket of repo.listTickets()) {
    try {
      if (ticket.state === 'done' || ticket.state === 'cancelled') {
        await tidyEnded(core, ticket, seen.panes);
        continue;
      }
      if (!CHECKED.includes(ticket.state)) continue;
      // A ticket without runs may be part way through creating its worktrees: only one with runs is checked.
      const missing = !repo.runsFor(ticket.key).length ? []
        : repo.worktreesFor(ticket.key).filter(w => !seen.panes.has(w.rootPaneId) && !workspaces.has(w.workspaceId));
      if (missing.length) askForWorktrees(core, ticket, missing);
      else if (ticket.state !== 'paused' && !hasOpenAsk(repo, ticket.key)) await settle(core, ticket, seen);
    } catch (e) {
      repo.log({ ticket: ticket.key, actor: 'daemon', action: 'recover.error', reason: message(e) });
    }
  }
}

/**
 * A ticket that is active, waiting on the human or parked, with no open ask. By its open run:
 * - none: an active or waiting ticket goes on from its latest run (`continueTicket`); a parked one is the scheduler's;
 * - at a gate: the stored answer is applied, or the ask raised again when it was never stored (`settleGate`);
 * - live: see `settleLive`.
 * With `seen` null (no snapshot: after a worktree is recreated) a live run is left as it is.
 */
async function settle(core: Core, ticket: Ticket, seen: Seen | null, sentence?: string): Promise<void> {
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
  const present = run.paneId !== null && panes.has(run.paneId);
  if (!present || run.state === 'starting') return interrupt(core, ticket, run, present);
  const stop = unaskedStop(repo, run);
  // `recover.reask`, not `recover.stop`: the stop itself is already counted (see `unaskedStop`).
  if (stop) return raiseStop(core, ticket, run, stop.cause, run.lastOutput ?? '', 'recover.reask', stop.cause);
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
 * A run held at its gate (or a human-owned stage) with no open ask: its ask was answered and the
 * answer not applied (the daemon died applying it), so it is applied now; or the ask was never
 * stored, so it is raised again. The ask is the run's latest of the kind its stage raises.
 */
async function settleGate(core: Core, ticket: Ticket, run: StageRun): Promise<void> {
  const { repo } = core.deps;
  const stage = core.stage(ticket, run.stageId);
  const human = run.persona === null;
  const ask = repo.asksFor(run.id).filter(a => a.type === (human ? 'task' : 'approve')).at(-1);
  const applicable = human ? ['pass', 'fail'] : ['approve', 'reject'];
  if (ask?.state === 'answered' && applicable.includes(ask.answer!) && repo.lastLogId(run.ticket, 'ask.deliver', String(ask.id)) === null) {
    log(core, ticket.key, 'recover.apply', `ask ${ask.id}: ${ask.answer}`);
    return applyGateAnswer(core, ticket, run, stage, ask);
  }
  log(core, ticket.key, 'recover.gate', stage.id);
  if (human) return startHumanStage(core, ticket, run, stage);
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
 * feedback written for this stage; pending feedback for another stage is dropped. The pending file
 * is consumed once the new run is recorded (when the stage parks instead, it holds the joined text).
 */
async function startWithFeedback(
  core: Core, ticket: Ticket, stage: Stage, parts: (string | undefined)[], restart?: { run: StageRun; why: string },
): Promise<void> {
  const { repo } = core.deps;
  const all = [...parts, pendingFeedback(ticket.key, stage.id)].filter((p): p is string => !!p);
  const feedback = all.length ? all.join('\n\n') : undefined;
  const before = repo.runsFor(ticket.key).length;
  if (restart) await restartStage(core, ticket, restart.run, restart.why, feedback);
  else await core.startStage(ticket, stage, feedback);
  if (repo.runsFor(ticket.key).length > before) discardPendingFeedback(ticket.key);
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
 */
async function tidyEnded(core: Core, ticket: Ticket, panes: Set<string>): Promise<void> {
  const { repo } = core.deps;
  for (const pane of await closeLeftPanes(core, ticket.key, panes)) log(core, ticket.key, 'recover.close', pane);
  if (ticket.state !== 'cancelled') return;
  const kept = (wt: Worktree) => repo.logFor(ticket.key).some(e => e.action === 'worktree.keep' && e.reason?.startsWith(`${wt.repo}:`));
  for (const wt of repo.worktreesFor(ticket.key)) {
    if (kept(wt)) continue;
    log(core, ticket.key, 'recover.remove', wt.repo);
    await removeWorktree(core.deps, wt, 'ticket cancelled');
  }
}

/**
 * Worktrees whose workspace is gone from herdr: a live agent run of the ticket ends (a run at a gate
 * keeps its ask) and the human is asked, once per repo, whether to recreate each. A paused ticket
 * stays paused; any other waits on the human. The `recover.ask` entry, `<askId>:<repo>`, is how such
 * an ask is recognised later (see `missingWorktreeRepo`).
 */
function askForWorktrees(core: Core, ticket: Ticket, missing: Worktree[]): void {
  const { repo } = core.deps;
  const asked = new Set(repo.openAsks().filter(a => a.ticket === ticket.key).map(a => missingWorktreeRepo(repo, a)));
  const fresh = missing.filter(wt => !asked.has(wt.repo));
  if (!fresh.length) return;
  const run = liveRun(repo, ticket.key);
  if (run) {
    endRun(core, run, 'a worktree is missing');
    log(core, ticket.key, 'recover.interrupt', `run ${run.id}: a worktree is missing`);
  }
  if (ticket.state !== 'paused') repo.updateTicket(ticket.key, { state: 'waiting_human' });
  for (const wt of fresh) {
    const ask = insertAsk(core, {
      ticket: ticket.key, runId: null, type: 'approve', title: `worktree for ${wt.repo} is missing`,
      body: `The worktree at ${wt.path}, on branch ${wt.branch}, is gone from herdr. Approve to recreate it on that branch and go on; reject to cancel the ticket.`,
      options: [],
    }, 'daemon');
    log(core, ticket.key, 'recover.ask', `${ask.id}:${wt.repo}`);
  }
}

/** The repo a missing-worktree ask is about, or null when the ask is of another kind. */
export function missingWorktreeRepo(repo: Repo, ask: Ask): string | null {
  if (ask.type !== 'approve' || ask.runId !== null) return null;
  const prefix = `${ask.id}:`;
  const entry = repo.logFor(ask.ticket).find(e => e.action === 'recover.ask' && e.reason?.startsWith(prefix));
  return entry ? entry.reason!.slice(prefix.length) : null;
}

/**
 * Reject cancels the ticket. Approve recreates the worktree on its recorded branch; once no other
 * worktree of the ticket is still asked about, the ticket goes on: a paused one stays paused, one
 * with an open ask (a gate) waits on it, and any other goes on from its runs as `settle` decides,
 * a restarted stage told the worktree was recreated. A herdr failure here fails the ticket and the
 * answer, since the human's answer caused it.
 */
export async function answerMissingWorktree(core: Core, ticket: Ticket, ask: Ask): Promise<void> {
  const { repo, herdr } = core.deps;
  if (ask.answer === 'reject') return cancel(core, ticket);
  const name = missingWorktreeRepo(repo, ask)!;
  const wt = repo.worktreesFor(ticket.key).find(w => w.repo === name)!;
  let created: Awaited<ReturnType<typeof herdr.createWorktree>>;
  try {
    created = await herdr.createWorktree(ticket.config!.repos[name]!, wt.branch);
  } catch (e) {
    repo.updateTicket(ticket.key, { state: 'failed' });
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'ticket.fail', reason: message(e) });
    if (!(e instanceof HerdrError)) throw e;
    throw new EngineError('herdr_failed', `cannot recreate the worktree for ${name} of ticket ${ticket.key}: ${message(e)}`);
  }
  repo.upsertWorktree({ ...wt, ...created, setupDone: false });
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'worktree.create', reason: `${name} at ${created.path} on ${wt.branch}` });
  if (ticket.state === 'paused' || hasOpenAsk(repo, ticket.key)) return;
  await settle(core, ticket, null, `The worktree for ${name} was recreated.`);
}
