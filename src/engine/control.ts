import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ctlDir } from '../agents/channel';
import { HerdrError, type PaneInfo } from '../herdr/driver';
import type { Repo } from '../store/repo';
import type { Actor, Ask, ProjectConfig, Proof, RunState, StageRun, Ticket, TicketState } from '../types';
import { answersAsFeedback, applyGateAnswer, FAILED_OPTIONS, insertAsk, logApplied, unappliedGate, undeliveredAnswers } from './asks';
import type { Core } from './core';
import { EngineError, message } from './errors';
import { writeEvidence } from './evidence';
import { branchName, realInside, resultFile, runPath, writeResult } from './folder';
import { markPrune } from './kept';
import { isOwnerless, startOwnerless } from './ownerless';
import { ours } from './ownership';
import { keepDrift } from './drift'; // a cycle (drift.ts reaches this file through commands.ts): used only when called
import { keepBrief } from './prreview'; // a cycle (prreview.ts reaches this file through commands.ts): used only when called
import { missingWorktreeOpen } from './worktree-recovery';
import { discardPendingFeedback, park, proceed, slotFree, undelivered } from './schedule';
import { cancelSeats, closeSeatPane, reseat, restamp } from './seats'; // a cycle, as with supervisor.ts below
import { closeAwaited, forgetCarried } from './stage-diff';
import { closeTurnPane, endTurn } from './supervisor'; // a cycle (supervisor.ts imports this file): both use the other's functions only when called, never at load
import { RUN_TRANSITIONS, runTo, ticketTo } from './transitions';
import { closeMainWorkspaces, createWorktrees, forgetMaking, type Removal, removeWorktree } from './worktrees';

const OPEN_RUN: RunState[] = ['starting', 'working', 'checking', 'waiting_gate'];

/** A prompt was refused because the run's pane is gone, or its id now names something else (`promptRun`). */
export class PaneGone extends HerdrError {
  constructor(message: string) {
    super('failed', message);
  }
}

export function findRun(repo: Repo, ref: { runId: number }): StageRun | null {
  return repo.getRun(ref.runId);
}

const artifactFile = (runId: number): string => join(ctlDir(runId), 'artifact');

/** The artifact the run's last `done` named, as the real path checked then; kept where no agent can write. */
export function artifactOf(runId: number): string | undefined {
  try {
    return readFileSync(artifactFile(runId), 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Writes the run's result (`resultFile`, in the ticket folder, not in the run directory), with the
 * artifact its last `done` named. A result that cannot be written is logged (`result.error`) and
 * stops neither a pass nor a human's answer.
 */
export function recordResult(core: Core, ticket: Ticket, run: StageRun, r: { status: 'pass' | 'reject'; summary: string; proof: Proof | null }): void {
  try {
    writeResult(resultFile(ticket.key, run.n, run.stageId), { ...r, rounds: run.round, artifact: artifactOf(run.id) });
  } catch (e) {
    core.deps.repo.log({ ticket: ticket.key, actor: 'daemon', action: 'result.error', reason: message(e) });
  }
}

/**
 * Refuses a `done` the run's persona may not send, before anything changes: a reject without
 * `reject_stage`, or an artifact whose real path is not inside the run directory or one of the
 * ticket's worktrees (a relative path is taken from the run directory). The artifact is then kept
 * for its result, in place of the one an earlier `done` of the run named. A pass of a review's `brief`
 * stage is refused without its `brief.md`, whose text is kept as read here (prreview.ts `keepBrief`); so is a pass of a drift
 * ticket's `drift` stage without its `drift.md` (drift.ts `keepDrift`).
 */
export function vetReport(core: Core, ticket: Ticket, run: StageRun, r: { status: 'pass' | 'reject'; artifact?: string }): void {
  if (r.status === 'reject' && !ticket.config!.personas[run.persona!]?.can.includes('reject_stage')) {
    throw new EngineError('not_permitted', `persona ${run.persona} may not reject a stage; pass, or ask a human`);
  }
  if (ticket.kind === 'review' && run.stageId === 'brief' && r.status === 'pass') keepBrief(ticket, run);
  if (ticket.kind === 'drift' && run.stageId === 'drift' && r.status === 'pass') keepDrift(ticket, run);
  const dir = runPath(ticket.key, run.n, run.stageId);
  const roots = [dir, ...core.deps.repo.worktreesFor(ticket.key).map(w => w.path)];
  const artifact = r.artifact === undefined ? undefined : realInside(r.artifact, dir, roots);
  if (artifact === null) throw new EngineError('bad_artifact', 'the artifact is not inside the run directory or one of the ticket\'s worktrees');
  if (artifact === undefined) return rmSync(artifactFile(run.id), { force: true });
  mkdirSync(ctlDir(run.id), { recursive: true, mode: 0o700 });
  writeFileSync(artifactFile(run.id), artifact);
}

/** The ticket's run that has not ended, waiting at a gate included; a ticket has at most one. */
export const openRun = (repo: Repo, key: string): StageRun | undefined =>
  repo.runsFor(key).filter(r => OPEN_RUN.includes(r.state)).at(-1);

function requireState(ticket: Ticket, allowed: TicketState[], what: string): void {
  if (!allowed.includes(ticket.state)) throw new EngineError('bad_state', `cannot ${what} ticket ${ticket.key}: it is ${ticket.state}`);
}

/** An agent's `done` and `ask` need its ticket active; while a human has taken it over (`takeOver`) they are refused as such. */
export function requireAtWork(ticket: Ticket, repo: Repo): void {
  if (ticket.takenOver) throw new EngineError('bad_state', `a human has taken over ticket ${ticket.key}; wait until it is handed back`);
  // A limited ticket's agent that reports is not limited: its report is taken while the project has a slot for it (limits.ts `agentReported`).
  if (ticket.state !== 'active' && !(ticket.state === 'limited' && slotFree(repo, ticket))) throw new EngineError('bad_state', `ticket ${ticket.key} is ${ticket.state}, not active`);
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
 * read; both throw, the first as `PaneGone`. drover's fake agent is a plain program, so it gets the
 * driver's fixed continue line (`fake: true`) instead of the text; a real agent gets the text.
 * Returns false when herdr refused the prompt because the agent is blocked: nothing was typed,
 * and that is not a failure of the run (the caller makes it wait: `sendPrompt` in pending.ts).
 */
export async function promptRun(core: Core, ticket: Ticket, run: StageRun, text: string, panes?: PaneInfo[]): Promise<boolean> {
  const seen = panes ?? await core.snapshot();
  if (!seen) throw new HerdrError('failed', `cannot prompt run ${run.id}: herdr cannot be read`);
  if (!core.runPane(ticket, run, seen)) throw new PaneGone(`cannot prompt run ${run.id}: its pane ${run.paneId} is gone`);
  try {
    await core.deps.herdr.prompt(run.paneId!, text, fakeRun(ticket, run.persona!) ? { fake: true } : undefined);
  } catch (e) {
    if (!(e instanceof HerdrError && e.code === 'agent_blocked')) throw e;
    return false;
  }
  return true;
}

/**
 * Closes a pane recorded for the ticket, if `panes` (a snapshot the caller has, else one is taken)
 * shows it as the ticket's own. A pane that is gone, or whose id now names something else, is left
 * alone, and so is every pane while herdr cannot be read. Returns whether it was closed: false also
 * when herdr failed to split or close (logged, unless `quiet`: the caller said it already), so a later
 * pass tries again.
 *
 * herdr closes a workspace with its last pane. When the pane is the last one of its worktree's
 * workspace (the root pane was closed by hand), a fresh pane is split off first and recorded as the
 * root, so the worktree stays open for the next stage, or for its removal.
 */
export async function closePane(core: Core, ticketKey: string, paneId: string, panes?: PaneInfo[] | null, quiet = false): Promise<boolean> {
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
    if (!quiet) repo.log({ ticket: ticketKey, actor: 'daemon', action: 'herdr.error', reason: `close pane ${paneId}: ${message(e)}` });
    return false;
  }
  return true;
}

/**
 * A ticket that ends (cancelled or done) closes every pane still recorded on its runs: a pass closes
 * its own pane, but rejected, failed and interrupted runs may have left theirs open for inspection;
 * so does every pane an ended supervisor turn or seat still names (its close failed, supervisor.ts; or it was ended with the ticket, seats.ts).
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
  for (const turn of core.deps.repo.turnsWithPane().filter(t => t.ticket === ticketKey)) {
    if (!(await closeTurnPane(core, turn, seen))) continue;
    closed.push(turn.paneId!);
    seen = await core.snapshot();
  }
  for (const seat of core.deps.repo.seatsWithPane().filter(s => s.ticket === ticketKey)) {
    if (!(await closeSeatPane(core, seat, seen))) continue;
    closed.push(seat.paneId!);
    seen = await core.snapshot();
  }
  return closed;
}

/** Open asks nobody can act on any more are answered `superseded`. */
export function supersede(core: Core, ticketKey: string, which: (ask: Ask) => boolean, why: string): void {
  const { repo } = core.deps;
  for (const ask of repo.openAsks()) {
    if (ask.ticket !== ticketKey || !which(ask)) continue;
    repo.answerAsk(ask.id, 'superseded', why);
    repo.log({ ticket: ticketKey, actor: 'daemon', action: 'ask.supersede', reason: `ask ${ask.id}: ${why}` });
  }
}

/**
 * Ends a run that will not finish as `interrupted`; its open asks are superseded, since nobody can act on them. Its `session` is
 * cleared, so the stage's next run starts a fresh agent, unless `keepSession`: its pane went by itself (resume.ts).
 */
export function endRun(core: Core, run: StageRun, why: string, keepSession = false): void {
  const { repo, clock } = core.deps;
  core.dropTimers(run.id);
  runTo(repo, run.id, 'interrupted', { endedAt: clock.now(), ...(keepSession ? {} : { session: null }) });
  supersede(core, run.ticket, ask => ask.runId === run.id, why);
}

/**
 * Every move to `failed` comes here. The run, when given, fails while it is still open: one that
 * already ended (its pass or reject was recorded, or `interrupt` ended it, before what followed
 * threw) is kept as recorded. The ticket fails unless it has ended, and the human is asked what to
 * do with it (`FAILED_OPTIONS`, see asks.ts), once while that ask is open. The failed run's open asks are superseded. Logged as `action`:
 * `stage.fail` with a run or for a stage that could not start, else `ticket.fail`.
 */
export function failTicket(core: Core, ticket: Ticket, reason: string, run?: StageRun, action: 'stage.fail' | 'ticket.fail' = run ? 'stage.fail' : 'ticket.fail'): void {
  const { repo, clock } = core.deps;
  repo.atomically(() => { // one step: a daemon that dies in it leaves the ticket as it was, or failed with its ask
    if (run && RUN_TRANSITIONS[repo.getRun(run.id)!.state].includes('failed')) runTo(repo, run.id, 'failed', { endedAt: clock.now() });
    const now = repo.getTicket(ticket.key)!.state;
    const ended = now === 'done' || now === 'cancelled';
    if (!ended) ticketTo(repo, ticket.key, 'failed');
    repo.log({ ticket: ticket.key, actor: 'daemon', action, reason });
    if (run && repo.getRun(run.id)!.state === 'failed') supersede(core, ticket.key, a => a.runId === run.id, reason); // nothing can act on their answers any more
    if (ended || repo.openAsks().some(a => a.ticket === ticket.key && a.kind === 'failed')) return;
    insertAsk(core, {
      ticket: ticket.key, runId: null, type: 'choice', title: `${ticket.key} failed`, body: reason, options: [...FAILED_OPTIONS],
      kind: 'failed', subject: null,
    }, 'daemon');
  });
  writeEvidence(core, ticket.key);
}

/** The run's pane is gone: the run ends and its stage starts again on a fresh run. `keepSession`: as `endRun`'s. */
export async function restartStage(core: Core, ticket: Ticket, run: StageRun, why: string, feedback?: string, keepSession = false): Promise<void> {
  const { repo } = core.deps;
  endRun(core, run, why, keepSession);
  ticketTo(repo, ticket.key, 'active');
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'stage.restart', reason: why });
  await core.startStage(ticket, core.stage(ticket, run.stageId), feedback);
}

/**
 * Stops the ticket's timers; panes and open asks stay as they are. `answered` is the ask whose
 * answer this carries out (a reject-limit `take over`, a budget reject; see `logApplied`). `reason`
 * is logged: the supervisor's, when it paused the ticket (proposals.ts). A ticket watching its pull
 * requests is not paused: nothing of it runs (watch.ts); it is cancelled or moved. A limited one (limits.ts) is paused as any other: resumed, it is
 * active, and the next look parks it again if its limit still shows. Its seats end
 * `cancelled` (their panes are closed by the pass that follows): `resume` seats the unfinished again.
 */
export function pause(core: Core, ticket: Ticket, answered?: Ask, actor: Actor = 'human', reason?: string): void {
  const { repo } = core.deps;
  if (ticket.state === 'watching') throw new EngineError('bad_state', `ticket ${ticket.key} is watching its pull requests: nothing runs; cancel or move it instead`);
  requireState(ticket, ['queued', 'active', 'waiting_human', 'limited'], 'pause');
  const run = openRun(repo, ticket.key);
  if (run) core.dropTimers(run.id);
  unparked(repo, ticket, run);
  ticketTo(repo, ticket.key, 'paused');
  cancelSeats(core, ticket.key, `ticket ${ticket.key} paused`);
  repo.log({ ticket: ticket.key, actor, action: 'ticket.pause', reason });
  if (answered) logApplied(repo, answered);
}

/**
 * A limited ticket leaves `limited` with no try made (a pause, a take over): its run's `limitUntil`, which was the time it may be tried
 * while it was limited, is cleared, since outside `limited` that column is the time of the run's last try (limits.ts). So its record's
 * limit line parks it again at the next look after a resume, when the limit still shows.
 */
function unparked(repo: Repo, ticket: Ticket, run: StageRun | undefined): void {
  if (ticket.state === 'limited' && run) repo.updateRun(run.id, { limitUntil: null });
}

/** A stage the human starts over gets a fresh agent: the ticket's latest run, ended with its session kept while its restart waited, keeps none (resume.ts). */
function forgetSession(repo: Repo, key: string): void {
  const last = repo.runsFor(key).at(-1);
  if (last?.session) repo.updateRun(last.id, { session: null });
}

const noPane = (ticket: Ticket) => new EngineError('bad_state', `ticket ${ticket.key} has no agent pane to take over`);

/**
 * The open run a human can take over, as the store has it: the ticket is active, waiting on the
 * human or limited (limits.ts), and its open run has a pane and is not waiting at its gate (its agent is done: the gate's
 * answer is what it waits for).
 */
function runToTake(repo: Repo, ticket: Ticket): StageRun {
  const run = openRun(repo, ticket.key);
  if ((ticket.state !== 'active' && ticket.state !== 'waiting_human' && ticket.state !== 'limited') || !run?.paneId) throw noPane(ticket);
  if (run.state === 'waiting_gate') throw new EngineError('bad_state', `cannot take over ticket ${ticket.key}: its ${run.stageId} stage waits at its gate; answer the gate ask instead`);
  return run;
}

/** `runToTake`, with the run's pane its own in a snapshot (ownership.ts). Refused before anything changes. */
export async function paneToTake(core: Core, ticket: Ticket): Promise<StageRun> {
  const run = runToTake(core.deps.repo, ticket);
  const panes = await core.snapshot();
  if (!panes) throw new HerdrError('failed', `cannot take over ${ticket.key}: herdr cannot be read; try again`);
  if (!core.runPane(ticket, run, panes)) throw noPane(ticket);
  return run;
}

/**
 * The human takes over the agent's pane (spec section 11, "Taking over"): as `pause`, and the ticket
 * is marked `takenOver`. While it is, the agent's tool calls are still judged by the policy and its
 * denials asked about (daemon/agents.ts), its `done` and `ask` are refused (`requireAtWork`), and no
 * supervisor turn runs for it, and its seats end `cancelled` as at a pause. `resume` (hand back) ends it, as does any move out of `paused`
 * (transitions.ts). `answered` is the stopped-stage ask whose `take over` this carries out: its
 * caller looked at the pane (`paneToTake`) before recording the answer, so only the store is checked
 * here, with nothing awaited between the answer and the state write (see `logApplied`).
 */
export async function takeOver(core: Core, ticket: Ticket, answered?: Ask): Promise<void> {
  const { repo } = core.deps;
  const run = answered ? runToTake(repo, ticket) : await paneToTake(core, ticket);
  core.dropTimers(run.id);
  unparked(repo, ticket, run);
  ticketTo(repo, ticket.key, 'paused', { takenOver: true });
  cancelSeats(core, ticket.key, `ticket ${ticket.key} taken over`);
  repo.log({ ticket: ticket.key, actor: 'human', action: 'ticket.takeover' });
  if (answered) logApplied(repo, answered);
}

/**
 * Back to the open run; also the hand back of a ticket taken over (`takeOver`). A run with an open
 * ask, or waiting at a gate, waits on the human again, and so does a ticket stopped for its rejects
 * (its open reject-limit ask is on an ended run); the answer copes with a pane that is gone.
 * Otherwise the agent works on in its pane with a fresh round count (and any answer it was not given
 * yet) once there is a slot, or, when the pane is gone or the run never got its launch prompt
 * (paused during its setup, or while its prompt waited), the stage starts again, with the answers it was never given as feedback and its pane closed. A run whose pane
 * the daemon closed, or meant to close, for its commit goes on with the commit. A run with no persona that is no human's stage is
 * never restarted for lack of a pane: it is entered again on the same run (`startOwnerless`). A ticket paused without an open run was
 * waiting for a slot and waits again.
 * A run with seats gets a fresh one for each persona the pause left unfinished (`reseat`, seats.ts); when its rounds start again, its seats are moved with it (`restamp`).
 * An answer not delivered yet goes as it is: delivery copes with a gone pane by passing it on.
 * When the pane must be looked at and herdr cannot be read, the resume is refused and nothing changes.
 */
export async function resume(core: Core, ticket: Ticket): Promise<void> {
  const { repo } = core.deps;
  requireState(ticket, ['paused'], 'resume');
  // No agent starts while a worktree is missing (worktree-recovery.ts).
  if (missingWorktreeOpen(repo, ticket.key)) throw new EngineError('bad_state', `answer the missing worktree ask for ${ticket.key} first`);
  const run = openRun(repo, ticket.key);
  // A run with no persona that is no human's stage (a script, a panel) has no pane to look at: it is entered again as it is (ownerless.ts).
  const stage = run && core.stage(ticket, run.stageId);
  const ownerless = run !== undefined && isOwnerless(run, stage!);
  const committing = run?.state === 'checking' && (run.paneId === null || closeAwaited(core, run.id));
  // Whether the agent works on in its pane (the last case below): that pane is looked at before anything changes.
  const inPane = run !== undefined && !ownerless && run.state !== 'waiting_gate' && !repo.openAsks().some(a => a.runId === run.id)
    && !(run.state === 'starting' && !undelivered(repo, run)) && !undeliveredAnswers(repo, run).length && !committing;
  const panes = inPane ? await core.snapshot() : null;
  if (inPane && !panes) throw new HerdrError('failed', `cannot resume ${ticket.key}: herdr cannot be read; try again`);
  repo.log({ ticket: ticket.key, actor: 'human', action: 'ticket.resume' });
  if (!run) forgetSession(repo, ticket.key); // it waited for a slot with no run open: the stage it starts is the human's start-over
  if (!run && repo.openAsks().some(a => a.ticket === ticket.key && a.kind === 'reject_limit')) {
    ticketTo(repo, ticket.key, 'waiting_human');
    return;
  }
  if (!run) return park(repo, ticket.key);
  reseat(core, run);
  // A gate's answer that was recorded and never carried out (the daemon stopped in between, and the ticket was paused before a
  // reconcile could carry it out): it is carried out now.
  // (Not always the run's last ask: a script ask can follow the approval, and an open one is answered first.)
  const asked = repo.openAsks().some(a => a.runId === run.id);
  const gate = run.state === 'waiting_gate' && !asked ? unappliedGate(repo, run) : undefined;
  if (gate) return applyGateAnswer(core, ticket, run, stage!, gate);
  if (run.state === 'waiting_gate' || asked) {
    ticketTo(repo, ticket.key, 'waiting_human');
    return;
  }
  if (ownerless) {
    if (!slotFree(repo, ticket, false)) return park(repo, ticket.key); // it starts no agent: a ticket slot is all it waits for
    ticketTo(repo, ticket.key, 'active');
    return startOwnerless(core, ticket, run, stage!);
  }
  if (!undelivered(repo, run) && run.state === 'starting') {
    // Its agent never had its instructions: its waiting answers go with the restart, and its pane is closed.
    const feedback = answersAsFeedback(core, ticket, run);
    if (run.paneId) await closePane(core, ticket.key, run.paneId);
    return restartStage(core, ticket, run, 'paused before its agent started', feedback);
  }
  // Any answer still waiting (deferred for a slot, or held at the token budget) is delivered by `proceed`, which copes with a gone pane.
  // A `checking` run without a pane had it closed by the daemon for its commit, and one whose pane is meant to go for it (stage-diff.ts):
  // nothing is gone and nothing starts again; the next review goes on with the commit.
  if (inPane && !core.runPane(ticket, run, panes!)) return restartStage(core, ticket, run, 'pane gone at resume', answersAsFeedback(core, ticket, run));
  // The agent goes on with its run, also when an answer waits for it (a grant approved while taken over, say): a fresh round count.
  // (A pane gone by then restarts the stage on a fresh run as the answer is delivered.)
  if (!committing) {
    restamp(repo, run); // round numbers are used again: its seats go with it (seats.ts)
    repo.updateRun(run.id, { round: 1, lastOutput: null, lastTrees: null });
  }
  if (slotFree(repo, ticket)) await proceed(core, ticket);
  else park(repo, ticket.key);
}

/**
 * State first, cleanup after: the open run ends, open asks are superseded and the ticket is cancelled
 * (its seats with it, in the store) with nothing awaited in between; only then are its live supervisor turn ended, its panes closed and
 * the worktrees herdr reports clean removed, best-effort. A daemon that dies during the cleanup leaves
 * a cancelled ticket, whose leftovers recovery tidies (recovery.ts). `answered` is the ask whose answer this carries out (a
 * stop's `cancel`, a missing worktree's `reject`; see `logApplied`).
 */
export async function cancel(core: Core, ticket: Ticket, answered?: Ask): Promise<void> {
  const { repo } = core.deps;
  requireState(ticket, ['new', 'queued', 'active', 'waiting_human', 'paused', 'failed', 'watching', 'limited'], 'cancel');
  const run = openRun(repo, ticket.key);
  if (run) endRun(core, run, 'ticket cancelled');
  supersede(core, ticket.key, a => a.kind !== 'vault', 'ticket cancelled'); // a vault ask is about the vault, which the cancel changes nothing in
  discardPendingFeedback(ticket.key);
  ticketTo(repo, ticket.key, 'cancelled');
  markPrune(ticket.key);
  forgetMaking(repo, ticket);
  cancelSeats(core, ticket.key, 'ticket cancelled');
  repo.log({ ticket: ticket.key, actor: 'human', action: 'ticket.cancel' });
  if (answered) logApplied(repo, answered);
  writeEvidence(core, ticket.key);
  for (const turn of repo.liveTurns().filter(t => t.ticket === ticket.key)) await endTurn(core, turn, 'superseded', 'ticket cancelled');
  await closeLeftPanes(core, ticket.key);
  const panes = await core.snapshot(); // after the panes were closed: a workspace may have closed with its last pane
  for (const wt of repo.worktreesFor(ticket.key)) await removeWorktree(core.deps, wt, 'ticket cancelled', panes);
  if (panes) await closeMainWorkspaces(core, panes);
}

/** Whether the ticket's worktrees go when it is done: a one-off loop, a review, and a ticket that ended from its `watch` stage. */
export const cleansAtEnd = (repo: Repo, ticket: Ticket): boolean => ticket.kind !== 'ticket' || repo.runsFor(ticket.key).findLast(r => !(r.stageId === 'remember' && r.persona === null))?.stageId === 'watch'; // (the vault's keeping after it is not where it ended)

/**
 * A ticket that is done: the panes its runs left are closed (`closeLeftPanes`). One that ended from
 * its `watch` stage, a one-off loop and a review have nothing left to look at in their worktrees: each
 * is removed through herdr, which keeps a dirty one (logged `worktree.keep`, marked kept), and the
 * main-checkout workspaces drover had opened are closed. Any other ticket keeps its worktrees until
 * `close`. Best-effort, as after `cancel`: without a snapshot nothing is removed, which the ticket's
 * log says (`worktree.unread`); a daemon that starts tries again (recovery.ts `tidyEnded`).
 * A one-off loop first gets its note: a `task` ask naming the branch, which answers to nothing (asks.ts).
 */
export async function finishTicket(core: Core, key: string): Promise<void> {
  const { repo } = core.deps;
  const ticket = core.ticket(key);
  markPrune(key); // the refs of its kept rounds go with the pass that follows (kept.ts)
  forgetMaking(repo, ticket);
  // A one-off loop leaves a note for the inbox, raised in the step that ended it, before anything is waited for: it never ends silently.
  if (ticket.kind === 'loop') {
    const { owner } = ticket.config!.stages[0]!;
    const wt = repo.worktreesFor(key)[0]; // none when its record is gone (its workspace was gone from herdr, or it was removed before)
    const branch = wt?.branch ?? branchName(ticket.config!.branch, key, ticket.title);
    const committed = ticket.config!.personas[owner!]!.can.includes('commit'); // the daemon commits a passing stage for a persona that holds it
    insertAsk(core, {
      ticket: key, runId: null, type: 'task', options: [], kind: 'note', subject: null,
      title: committed ? `${key} finished on branch ${branch}` : `${key} finished: its changes are not committed`,
      body: [ticket.title, committed ? 'What it changed is committed on that branch.'
        : wt ? `${owner} holds no commit: what it changed is uncommitted in ${wt.path} (branch ${branch}), which is kept while it has uncommitted changes.`
          : `${owner} holds no commit: what it changed was never committed on branch ${branch}, and drover has no record of its worktree any more.`,
      'Nothing was pushed.'].join('\n'),
    }, 'daemon');
  }
  writeEvidence(core, key);
  await closeLeftPanes(core, key);
  if (!cleansAtEnd(repo, ticket)) return;
  const panes = await core.snapshot(); // after the panes were closed: a workspace may have closed with its last pane
  if (!panes && repo.worktreesFor(key).length) {
    repo.log({ ticket: key, actor: 'daemon', action: 'worktree.unread', reason: `herdr could not be read: the ticket's worktrees were not removed; the daemon tries again when it starts, or run drover ticket close ${key}` });
  }
  for (const wt of repo.worktreesFor(key)) await removeWorktree(core.deps, wt, 'ticket done', panes);
  if (panes) await closeMainWorkspaces(core, panes);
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
  await closeMainWorkspaces(core, panes);
  return { worktrees };
}

/**
 * Ends the open run, closes its pane and starts `stageId`; also the way out of `failed`. A ticket
 * that never got a run first gets the worktrees its failed activation did not create. An open
 * failed or reject-limit ask is superseded, and so is any budget ask (of a held stage, or of a run that failed) and any ask of a run that ended. `answered` is the failed ask whose `retry` this carries
 * out (see `logApplied`); when the worktrees cannot be created that answer is over too.
 */
export async function move(core: Core, ticket: Ticket, stageId: string, answered?: Ask): Promise<void> {
  const { repo } = core.deps;
  requireState(ticket, ['queued', 'active', 'waiting_human', 'paused', 'failed', 'watching', 'limited'], 'move');
  // No agent starts while a worktree is missing (worktree-recovery.ts); only cancel supersedes that ask.
  if (missingWorktreeOpen(repo, ticket.key)) throw new EngineError('bad_state', `answer the missing worktree ask for ${ticket.key} first`);
  const stage = core.stage(ticket, stageId);
  discardPendingFeedback(ticket.key); // first: should it throw, nothing has changed
  // A ticket without runs failed while its worktrees were being created; one with runs may have been pruned at intake.
  if (!repo.runsFor(ticket.key).length) {
    try {
      await createWorktrees(core.deps, ticket);
    } catch (e) {
      core.failTicket(ticket, message(e));
      if (answered) logApplied(repo, answered);
      if (!(e instanceof HerdrError)) throw e;
      throw new EngineError('herdr_failed', `cannot create the worktrees of ticket ${ticket.key}: ${message(e)}`);
    }
  }
  const run = openRun(repo, ticket.key);
  unparked(repo, ticket, run); // a limited ticket: its run is no longer one that waits for its limit
  if (run?.paneId) await closePane(core, ticket.key, run.paneId);
  if (run) endRun(core, run, `ticket moved to ${stageId}`);
  // A budget ask is over with its hold or its run (a run that failed had its asks superseded then: `failTicket`); a target still held asks again (`holdForBudget`).
  // Any ask of a run that has ended (it failed) is over too: nothing can act on its answer.
  const over = (a: Ask) => a.kind === 'failed' || a.kind === 'reject_limit' || a.kind === 'budget'
    || (a.runId !== null && !OPEN_RUN.includes(repo.getRun(a.runId)!.state));
  supersede(core, ticket.key, over, `ticket moved to ${stageId}`);
  ticketTo(repo, ticket.key, 'active');
  repo.log({ ticket: ticket.key, actor: 'human', action: 'ticket.move', reason: `${ticket.stageId} -> ${stageId}` });
  if (answered) logApplied(repo, answered);
  forgetSession(repo, ticket.key);
  forgetCarried(repo, ticket.key); // the stage starts anew, in its first round, also when a run sent back from its commit waited for it
  await core.startStage(ticket, stage);
}
