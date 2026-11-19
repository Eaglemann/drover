import type { Repo } from '../store/repo';
import type { Actor, Ask, AskType, Proof, Stage, StageRun, Ticket } from '../types';
import { cancel, closePane, type Core, findRun, pause, promptRun, restartStage } from './control';
import { EngineError } from './errors';
import { answerMissingWorktree, missingWorktreeRepo } from './recovery';
import { deferAnswer, slotFree } from './schedule';

export const STOP_OPTIONS = ['more rounds', 'take over', 'cancel'] as const;

type AskKind = 'gate' | 'human_stage' | 'stopped_stage' | 'missing_worktree' | 'agent';

/**
 * Which of the daemon's asks this is, or an agent's own, told apart by how each is created rather
 * than by anything stored: a gate is the only `approve` raised on a run already `waiting_gate`; a
 * human-owned stage is the only `task` on a `waiting_gate` run without a persona; a stopped stage
 * leaves its run `working` and offers exactly STOP_OPTIONS; a missing worktree is the only ask
 * without a run, an `approve` with its `recover.ask` log entry (see recovery.ts). Agents raise asks
 * only on `working` or `checking` runs and may not offer any of STOP_OPTIONS (see `raise`), so none
 * is taken for these.
 */
function kindOf(repo: Repo, ask: Ask, run: StageRun | null): AskKind {
  if (ask.type === 'approve' && run === null && missingWorktreeRepo(repo, ask) !== null) return 'missing_worktree';
  if (run?.state === 'waiting_gate' && ask.type === 'approve') return 'gate';
  if (run?.state === 'waiting_gate' && ask.type === 'task' && run.persona === null) return 'human_stage';
  const stopOptions = ask.options.length === STOP_OPTIONS.length && ask.options.every((o, i) => o === STOP_OPTIONS[i]);
  if (ask.type === 'choice' && run?.state === 'working' && stopOptions) return 'stopped_stage';
  return 'agent';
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
export function insertAsk(core: Core, a: Omit<Ask, 'id' | 'state' | 'answer' | 'note'>, actor: Actor): Ask {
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
  return insertAsk(core, { ticket: ticket.key, runId: run.id, type: a.type, title: a.title, body: a.body ?? '', options }, `persona:${run.persona}`);
}

/** A stage that passed its check (or its report, without one) and has `gate: human`: the human approves. */
export function holdAtGate(core: Core, ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string): void {
  const { repo } = core.deps;
  core.dropTimers(run.id);
  repo.updateRun(run.id, { state: 'waiting_gate', proof, summary });
  repo.updateTicket(ticket.key, { state: 'waiting_human' });
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'gate.wait', reason: stage.id });
  insertAsk(core, { ticket: ticket.key, runId: run.id, type: 'approve', title: `${stage.id} ready`, body: summary, options: [] }, 'daemon');
}

/** An `owner: human` stage: no pane, a task ask with the stage's instructions; its gate, if any, is moot. */
export function startHumanStage(core: Core, ticket: Ticket, run: StageRun, stage: Stage): void {
  const { repo } = core.deps;
  const body = stage.instructions === undefined ? '' : ticket.config!.prompts[stage.instructions]!;
  repo.updateRun(run.id, { state: 'waiting_gate' });
  repo.updateTicket(ticket.key, { state: 'waiting_human' });
  insertAsk(core, { ticket: ticket.key, runId: run.id, type: 'task', title: `${stage.id} to do`, body, options: [] }, 'daemon');
}

/** Records the human's answer, then acts on it according to the kind of ask. */
export async function answer(core: Core, askId: number, a: { answer: string; note?: string }): Promise<void> {
  const { repo } = core.deps;
  const ask = repo.getAsk(askId);
  if (!ask) throw new EngineError('unknown_ask', `unknown ask: ${askId}`);
  if (ask.state === 'answered') throw new EngineError('already_answered', `ask ${askId} is already answered`);
  if (!validAnswer(ask, a.answer)) throw new EngineError('bad_answer', `not an answer to this ${ask.type} ask: ${a.answer}`);
  const ticket = core.ticket(ask.ticket);
  if (ticket.state !== 'waiting_human') throw new EngineError('bad_state', `ticket ${ticket.key} is ${ticket.state}, not waiting_human`);
  const run = ask.runId === null ? null : repo.getRun(ask.runId)!;
  const kind = kindOf(repo, ask, run);
  const stage = run && core.stage(ticket, run.stageId);
  const note = a.note ?? null;
  repo.answerAsk(ask.id, a.answer, note);
  repo.log({ ticket: ticket.key, actor: 'human', action: 'ask.answer', reason: a.answer, source: note ?? undefined });
  if (kind === 'missing_worktree') return answerMissingWorktree(core, ticket, ask, a.answer);
  if (!run || !stage) throw new Error(`ask ${ask.id} has no run`); // only a missing-worktree ask has none

  switch (kind) {
    case 'gate':
      repo.updateTicket(ticket.key, { state: 'active' });
      if (a.answer === 'approve') return passByHuman(core, ticket, run, stage, run.proof ?? 'reported', run.summary ?? '');
      await closePane(core, ticket.key, run.paneId!);
      return core.rejectRun(ticket, run, stage, note ?? a.answer, 'human');
    case 'human_stage':
      repo.updateTicket(ticket.key, { state: 'active' });
      if (a.answer === 'pass') return passByHuman(core, ticket, run, stage, 'verified', note ?? a.answer);
      return core.rejectRun(ticket, run, stage, note ?? a.answer, 'human');
    case 'stopped_stage':
      if (a.answer === 'take over') return pause(core, ticket);
      if (a.answer === 'cancel') return cancel(core, ticket);
      return backToWork(core, ticket, run, repo.getAsk(ask.id)!);
    case 'agent':
      return backToWork(core, ticket, run, repo.getAsk(ask.id)!);
  }
}

/** passRun can refuse before it changes anything (a bad intake repos.json); the ticket then fails rather than stay active without a run. */
async function passByHuman(core: Core, ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string): Promise<void> {
  try {
    await core.passRun(ticket, run, stage, proof, summary, 'human');
  } catch (e) {
    core.failRun(ticket, run, e);
  }
}

/** The same run works on once the ticket has a slot; until then the answer waits undelivered (see schedule.ts). */
async function backToWork(core: Core, ticket: Ticket, run: StageRun, ask: Ask): Promise<void> {
  if (slotFree(core.deps.repo, ticket)) return deliver(core, ticket, run, ask);
  deferAnswer(core.deps.repo, ticket, ask);
}

/**
 * Delivers an answered ask (an agent's own, or `more rounds` on a stopped stage, which also resets
 * its rounds) to the run's pane: the ticket is active and the round timer starts now. When the pane
 * is gone the stage starts again with the text as feedback. The caller has made sure of a slot.
 */
export async function deliver(core: Core, ticket: Ticket, run: StageRun, ask: Ask): Promise<void> {
  const { repo } = core.deps;
  const stopped = kindOf(repo, ask, run) === 'stopped_stage';
  const last = ask.body === '' ? '' : `\nThe last output was:\n${ask.body}`;
  const text = stopped
    ? `You have ${core.stage(ticket, run.stageId).maxAttempts} more rounds.${last}\nWhen you are finished, run drover done.`
    : `Answer to "${ask.title}": ${ask.answer}${ask.note === null ? '' : `\nNote: ${ask.note}`}`;
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'ask.deliver', reason: String(ask.id) });
  const panes = await core.panes(ticket.key);
  if (panes && !panes.has(run.paneId!)) return restartStage(core, ticket, run, 'pane gone when the answer came', text);
  if (stopped) repo.updateRun(run.id, { round: 1, lastOutput: null });
  repo.updateTicket(ticket.key, { state: 'active' });
  core.startTimer(run.id, stopped ? ask.body : null);
  try {
    await promptRun(core, ticket, run, text);
  } catch (e) {
    core.failRun(ticket, run, e);
  }
}
