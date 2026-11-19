import type { Repo } from '../store/repo';
import type { Actor, Ask, AskType, Proof, Stage, StageRun, Ticket } from '../types';
import { cancel, closePane, type Core, findRun, pause, promptRun, restartStage } from './control';
import { EngineError } from './errors';
import { answerMissingWorktree, missingWorktreeOpen, missingWorktreeRepo } from './worktree-recovery';
import { notReconciled } from './recovery';
import { deferAnswer, slotFree, undelivered } from './schedule';

export const STOP_OPTIONS = ['more rounds', 'take over', 'cancel'] as const;

type AskKind = 'gate' | 'human_stage' | 'stopped_stage' | 'missing_worktree' | 'agent';

/**
 * Which of the daemon's asks this is, or an agent's own, told apart by how each is created rather
 * than by anything stored: a gate is the only `approve` raised on a run already `waiting_gate`; a
 * human-owned stage is the only `task` on a `waiting_gate` run without a persona; a stopped stage
 * leaves its run `working` and offers exactly STOP_OPTIONS; a missing worktree is the only ask
 * without a run, an `approve` with its `recover.ask` log entry (see worktree-recovery.ts). Agents raise asks
 * only on `working` or `checking` runs and may not offer any of STOP_OPTIONS (see `raise`), so none
 * is taken for these.
 */
function kindOf(repo: Repo, ask: Ask, run: StageRun | null): AskKind {
  if (ask.type === 'approve' && run === null && missingWorktreeRepo(repo, ask) !== null) return 'missing_worktree';
  if (run?.state === 'waiting_gate' && ask.type === 'approve') return 'gate';
  if (run?.state === 'waiting_gate' && ask.type === 'task' && run.persona === null) return 'human_stage';
  if (isStopAsk(ask) && run?.state === 'working') return 'stopped_stage';
  return 'agent';
}

/** A stopped-stage ask: a choice offering exactly STOP_OPTIONS, which agents may not offer (see `raise`). */
export const isStopAsk = (ask: Ask): boolean =>
  ask.type === 'choice' && ask.options.length === STOP_OPTIONS.length && ask.options.every((o, i) => o === STOP_OPTIONS[i]);

/**
 * Records that the answer to one of the daemon's own asks (a gate, a human-owned stage, a stopped
 * stage, a missing worktree) has been carried out. It is written in the same synchronous step as the
 * store write that carries the answer out, and nothing else tells recovery so (see `unapplied`).
 */
export function logApplied(repo: Repo, ask: Ask): void {
  repo.log({ ticket: ask.ticket, actor: 'daemon', action: 'ask.apply', reason: String(ask.id) });
}

/**
 * Whether one of the daemon's own asks has an answer that was recorded and not carried out: it is
 * answered, not `superseded`, and has no `ask.apply`. (`more rounds` on a stopped stage is for the
 * agent, and its record is `ask.deliver`: see `undeliveredAnswer`.)
 */
export function unapplied(repo: Repo, ask: Ask): boolean {
  return ask.state === 'answered' && ask.answer !== 'superseded' && repo.lastLogId(ask.ticket, 'ask.apply', String(ask.id)) === null;
}

function validAnswer(ask: Ask, answer: string): boolean {
  switch (ask.type) {
    case 'approve': return answer === 'approve' || answer === 'reject';
    case 'task': return answer === 'pass' || answer === 'fail';
    case 'choice': return ask.options.includes(answer);
    case 'question': return answer.trim() !== '';
  }
}

/** Stores an open ask and logs who raised it. */
export function insertAsk(core: Core, a: Omit<Ask, 'id' | 'state' | 'answer' | 'note' | 'appliedAt' | 'deliveredAt' | 'deferredAt'>, actor: Actor): Ask {
  const ask = core.deps.repo.insertAsk(a);
  core.deps.repo.log({ ticket: a.ticket, actor, action: 'ask.raise', reason: `${a.type}: ${a.title}` });
  return ask;
}

/** An agent's ask: stored at once, the ticket waits on the human and the run's timers stop. */
export function raise(
  core: Core, ref: { runId?: number; paneId?: string }, a: { type: AskType; title: string; body?: string; options?: string[] },
): Ask {
  const { repo } = core.deps;
  const run = findRun(repo, ref);
  if (run?.state !== 'working' && run?.state !== 'checking') throw new EngineError('no_active_run', 'no working stage run matches this ask');
  const ticket = core.ticket(run.ticket);
  if (ticket.state !== 'active') throw new EngineError('bad_state', `ticket ${ticket.key} is ${ticket.state}, not active`);
  // The stop options are the daemon's: an agent offering them would have its ask taken for a stopped stage.
  if (a.options?.some(o => (STOP_OPTIONS as readonly string[]).includes(o.trim().toLowerCase()))) {
    throw new EngineError('bad_ask', `options ${STOP_OPTIONS.join(', ')} are reserved for stopped stages`);
  }
  const options = a.type === 'choice' ? a.options ?? [] : [];
  if (a.type === 'choice' && (options.length < 2 || options.length > 4)) throw new EngineError('bad_ask', 'a choice needs 2 to 4 options');
  core.dropTimers(run.id);
  repo.updateTicket(ticket.key, { state: 'waiting_human' });
  return insertAsk(core, { ticket: ticket.key, runId: run.id, type: a.type, title: a.title, body: a.body ?? '', options, kind: 'agent', subject: null }, `persona:${run.persona}`);
}

/** A stage that passed its check (or its report, without one) and has `gate: human`: the human approves. */
export function holdAtGate(core: Core, ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string): void {
  const { repo } = core.deps;
  core.dropTimers(run.id);
  repo.updateRun(run.id, { state: 'waiting_gate', proof, summary });
  repo.updateTicket(ticket.key, { state: 'waiting_human' });
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'gate.wait', reason: stage.id });
  insertAsk(core, { ticket: ticket.key, runId: run.id, type: 'approve', title: `${stage.id} ready`, body: summary, options: [], kind: 'gate', subject: null }, 'daemon');
}

/** An `owner: human` stage: no pane, a task ask with the stage's instructions; its gate, if any, is moot. */
export function startHumanStage(core: Core, ticket: Ticket, run: StageRun, stage: Stage): void {
  const { repo } = core.deps;
  const body = stage.instructions === undefined ? '' : ticket.config!.prompts[stage.instructions]!;
  repo.updateRun(run.id, { state: 'waiting_gate' });
  repo.updateTicket(ticket.key, { state: 'waiting_human' });
  insertAsk(core, { ticket: ticket.key, runId: run.id, type: 'task', title: `${stage.id} to do`, body, options: [], kind: 'human_stage', subject: null }, 'daemon');
}

/**
 * Records the human's answer, then acts on it according to the kind of ask. The ask is classified,
 * and refused if it cannot be handled, before anything is written. While the ticket has an open
 * missing-worktree ask, that one is answered first; it can be answered in any state but an ended one.
 */
export async function answer(core: Core, askId: number, a: { answer: string; note?: string }): Promise<void> {
  const { repo } = core.deps;
  const ask = repo.getAsk(askId);
  if (!ask) throw new EngineError('unknown_ask', `unknown ask: ${askId}`);
  if (ask.state === 'answered') throw new EngineError('already_answered', `ask ${askId} is already answered`);
  if (!validAnswer(ask, a.answer)) throw new EngineError('bad_answer', `not an answer to this ${ask.type} ask: ${a.answer}`);
  const ticket = core.ticket(ask.ticket);
  const run = ask.runId === null ? null : repo.getRun(ask.runId)!;
  const kind = kindOf(repo, ask, run);
  // A missing-worktree ask must never become unanswerable: any state but the ended ones will do.
  const allowed = kind === 'missing_worktree' ? ['waiting_human', 'paused', 'queued', 'active', 'failed'] : ['waiting_human'];
  if (!allowed.includes(ticket.state)) throw new EngineError('bad_state', `ticket ${ticket.key} is ${ticket.state}, not waiting_human`);
  if (kind !== 'missing_worktree' && !run) throw new EngineError('bad_ask', `ask ${ask.id} has no run and cannot be answered`);
  if (kind !== 'missing_worktree' && missingWorktreeOpen(repo, ticket.key)) {
    throw new EngineError('bad_state', `answer the missing worktree ask for ${ticket.key} first`);
  }
  const stage = run && core.stage(ticket, run.stageId);
  const note = a.note ?? null;
  repo.answerAsk(ask.id, a.answer, note);
  repo.log({ ticket: ticket.key, actor: 'human', action: 'ask.answer', reason: a.answer, source: note ?? undefined });
  const answered = repo.getAsk(ask.id)!;
  if (!run || !stage) return answerMissingWorktree(core, ticket, answered);

  switch (kind) {
    case 'gate':
    case 'human_stage':
      return applyGateAnswer(core, ticket, run, stage, answered);
    case 'stopped_stage':
      if (a.answer === 'take over') return pause(core, ticket, answered);
      if (a.answer === 'cancel') return cancel(core, ticket, answered);
      return backToWork(core, ticket, run, answered);
    case 'agent':
      return backToWork(core, ticket, run, answered);
  }
}

/**
 * The answered ask of a gate (`approve`) or of a human-owned stage (`task`) on its `waiting_gate`
 * run: the ticket is active again and the run passes, or is rejected with the note as feedback.
 * `ask.apply` is logged with the run's new state (see `logApplied`).
 */
export async function applyGateAnswer(core: Core, ticket: Ticket, run: StageRun, stage: Stage, ask: Ask): Promise<void> {
  core.deps.repo.updateTicket(ticket.key, { state: 'active' });
  const reason = ask.note ?? ask.answer!;
  if (ask.type === 'task') {
    if (ask.answer === 'pass') return passByHuman(core, ticket, run, stage, 'verified', reason, ask);
    return core.rejectRun(ticket, run, stage, reason, 'human', ask);
  }
  if (ask.answer === 'approve') return passByHuman(core, ticket, run, stage, run.proof ?? 'reported', run.summary ?? '', ask);
  if (run.paneId) await closePane(core, ticket.key, run.paneId);
  return core.rejectRun(ticket, run, stage, reason, 'human', ask);
}

/**
 * passRun can refuse before it changes anything (a bad intake repos.json); the ticket then fails rather
 * than stay active without a run, and the answer is over all the same.
 */
async function passByHuman(core: Core, ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string, ask: Ask): Promise<void> {
  try {
    await core.passRun(ticket, run, stage, proof, summary, 'human', ask);
  } catch (e) {
    core.failRun(ticket, run, e);
    logApplied(core.deps.repo, ask);
  }
}

/** The same run works on once the ticket has a slot; until then the answer waits undelivered (see schedule.ts). */
export async function backToWork(core: Core, ticket: Ticket, run: StageRun, ask: Ask): Promise<void> {
  if (slotFree(core.deps.repo, ticket)) return deliver(core, ticket, run, ask);
  deferAnswer(core.deps.repo, ticket, ask);
}

/** What delivering an answered ask types to the run's agent (see `deliver`). */
export function deliveryText(core: Core, ticket: Ticket, run: StageRun, ask: Ask): string {
  const last = ask.body === '' ? '' : `\nThe last output was:\n${ask.body}`;
  return isStopAsk(ask)
    ? `You have ${core.stage(ticket, run.stageId).maxAttempts} more rounds.${last}\nWhen you are finished, run drover done.`
    : `Answer to "${ask.title}": ${ask.answer}${ask.note === null ? '' : `\nNote: ${ask.note}`}`;
}

/**
 * The run's latest answered ask when its answer is for the agent (its own ask, or `more rounds` on a
 * stopped stage) and was never delivered: no `ask.deliver` entry, not superseded. Else null.
 */
export function undeliveredAnswer(repo: Repo, run: StageRun): Ask | null {
  const ask = repo.lastAnsweredAsk(run.id);
  if (!ask || (isStopAsk(ask) && ask.answer !== 'more rounds')) return null;
  if (repo.lastLogId(run.ticket, 'ask.deliver', String(ask.id)) !== null) return null;
  return repo.logFor(run.ticket).some(e => e.action === 'ask.supersede' && e.reason?.startsWith(`ask ${ask.id}:`)) ? null : ask;
}

/**
 * Delivers an answered ask (an agent's own, or `more rounds` on a stopped stage, which also resets
 * its rounds) to the run's pane: the ticket is active and the round timer starts now. When the pane
 * is gone the stage starts again with the text as feedback. The caller has made sure of a slot.
 * `ask.deliver` is logged just before the text goes out, so an answer is delivered at most once.
 *
 * While herdr cannot be read, or was never read by this engine, nothing is known about the pane and
 * nothing is typed: the answer is deferred (`ask.defer`), not spent, and the scheduler delivers it
 * once herdr is read.
 */
export async function deliver(core: Core, ticket: Ticket, run: StageRun, ask: Ask): Promise<void> {
  const { repo } = core.deps;
  const stopped = isStopAsk(ask);
  const text = deliveryText(core, ticket, run, ask);
  const delivered = () => repo.log({ ticket: ticket.key, actor: 'daemon', action: 'ask.deliver', reason: String(ask.id) });
  const panes = notReconciled(core) ? null : await core.snapshot();
  if (!panes) {
    // Deferred once: the scheduler comes back here on every pass while herdr stays unreadable.
    const waiting = core.ticket(ticket.key).state === 'queued' && undelivered(repo, run)?.id === ask.id;
    if (!waiting) deferAnswer(repo, ticket, ask);
    return;
  }
  if (!core.runPane(ticket, run, panes)) {
    delivered();
    return restartStage(core, ticket, run, 'pane gone when the answer came', text);
  }
  if (stopped) repo.updateRun(run.id, { round: 1, lastOutput: null });
  repo.updateTicket(ticket.key, { state: 'active' });
  core.startTimer(run.id, stopped ? ask.body : null);
  delivered();
  try {
    await promptRun(core, ticket, run, text, panes);
  } catch (e) {
    core.failRun(ticket, run, e);
  }
}
