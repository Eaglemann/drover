/**
 * A supervisor turn's proposal (spec section 11, "Supervisor"): `drover propose`, through the agent
 * channel. The answer is model output read from ticket text: it is checked as an answer to the ask and
 * stored beside it, and never typed into a pane. Its source is only looked up (`checkSource`): the
 * daemon checks that it exists, not that it supports the answer. It is applied when the human accepts
 * it (`accept`), or at once in autonomous mode (`applyAlone`) where that may; an applied answer
 * reaches the waiting agent as a note file (asks.ts `deliveryText`). Also the turn's own powers:
 * pausing its ticket (`supervisorPause`) and restarting a stage whose agent timed out (`supervisorRestart`).
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { turnDir } from '../agents/channel';
import { ticketDir } from '../paths';
import { evaluate } from '../policy/evaluate';
import { supervisorPolicy } from '../policy/run-policy';
import type { Repo } from '../store/repo';
import type { Ask, Power, Proposal, SupervisorRun, Ticket } from '../types';
import { answer } from './asks';
import { closePane, endRun, pause } from './control';
import type { Core } from './core';
import { EngineError } from './errors';
import { realInside, runPath } from './folder';
import { endTurn, timedOutStop } from './supervisor';
import { ticketTo } from './transitions';

const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/**
 * Folders of the ticket that hold what agents and the asker said, as the daemon wrote it down (the asks,
 * the stage results, the rejecters' feedback, and the notes, which hold earlier answers, the supervisor's
 * applied proposals among them): no evidence for an answer. The folders kept from agents
 * altogether (`scopes/`, `diffs/`) the turn's policy refuses (`supervisorPolicy`).
 */
const SAID = ['asks', 'results', 'feedback', 'notes'];
const MAX_ANSWER = 2000;
const MAX_SOURCE = 1024;
const MAX_REASON = 200;
/** What a stage started again by the supervisor (`supervisorRestart`) is told, as its feedback. */
export const RESTARTED = 'The previous agent stopped responding; drover\'s supervisor restarted the stage.';
const NOT_WAITING = 'the ticket is not waiting on this ask';
const length = (s: string): number => [...s].length;

/**
 * Records the turn's proposal for its ask, or with `none` that it has none; either ends the turn
 * (`proposed`, `declined`). Refused before anything is written: no turn at work, another ask, an ask
 * no longer open (the turn then ends `superseded`), `none` with an answer or a source or neither,
 * an answer that is not one line of 1 to 2000 characters free of control, format and separator
 * characters, or for a choice not one of its options, a source that is not 1 to 1024 characters
 * free of the same characters.
 */
export async function propose(core: Core, turnId: number, p: { askId: number; answer?: string; source?: string; none?: boolean }): Promise<Proposal | null> {
  const { repo } = core.deps;
  const turn = repo.getTurn(turnId);
  if (turn?.state !== 'working') throw new EngineError('no_active_turn', 'this supervisor run is not at work');
  if (p.askId !== turn.askId) throw new EngineError('wrong_ask', `this supervisor run is for ask ${turn.askId}`);
  const ask = repo.getAsk(turn.askId)!;
  if (ask.state !== 'open') {
    await endTurn(core, turn, 'superseded', `ask ${ask.id} is no longer open`);
    throw new EngineError('ask_closed', `ask ${ask.id} is no longer open`);
  }
  const none = p.none === true;
  if (none ? p.answer !== undefined || p.source !== undefined : p.answer === undefined && p.source === undefined) {
    throw new EngineError('bad_params', 'give an answer and its source, or none');
  }
  if (none) {
    repo.log({ ticket: turn.ticket, actor: 'supervisor', action: 'propose.none', reason: `ask ${ask.id}` });
    await endTurn(core, turn, 'declined', `no proposal for ask ${ask.id}`);
    return null;
  }
  const { answer = '', source = '' } = p;
  if (answer.trim() === '' || length(answer) > MAX_ANSWER || UNPRINTABLE.test(answer)) {
    throw new EngineError('bad_proposal', 'the answer must be one line of 1 to 2000 characters, with no control characters');
  }
  if (ask.type === 'choice' && !ask.options.includes(answer)) {
    throw new EngineError('bad_proposal', `the answer must be one of the ask's options: ${ask.options.join(', ')}`);
  }
  if (length(source) < 1 || length(source) > MAX_SOURCE || UNPRINTABLE.test(source)) throw new EngineError('bad_proposal', '--source must name a file');
  const ticket = core.ticket(turn.ticket);
  const asking = ask.runId === null ? null : repo.getRun(ask.runId);
  const asker = asking && runPath(ticket.key, asking.n, asking.stageId);
  const sourceOk = checkSource(ticket, repo, turn, source, asker) !== null;
  const proposal = repo.insertProposal({ askId: ask.id, turnId: turn.id, answer, source, sourceOk, state: 'open' });
  repo.log({ ticket: turn.ticket, actor: 'supervisor', action: 'propose', reason: `${ask.id}: ${[...answer].slice(0, 80).join('')}`, source });
  await endTurn(core, turn, 'proposed', `ask ${ask.id}`);
  await applyAlone(core, proposal, ask);
  return repo.proposalFor(ask.id);
}

/** Whether autonomous mode is on for the ticket: its own setting, else its project's. */
export function autoOn(repo: Repo, ticket: Ticket): boolean {
  return ticket.auto ?? repo.getProject(ticket.project)?.auto ?? false;
}

/**
 * Turns autonomous mode on or off for a project, or for one ticket (over its project's). Proposals
 * already open stay open: only one stored from now on can be applied alone.
 */
export function setAuto(core: Core, target: { project: string } | { ticket: string }, on: boolean): void {
  const { repo } = core.deps;
  if ('project' in target) {
    if (!repo.getProject(target.project)) throw new EngineError('unknown_project', `unknown project: ${target.project}`);
    repo.setProjectAuto(target.project, on);
  } else repo.updateTicket(core.ticket(target.ticket).key, { auto: on });
  const [ticket, reason] = 'project' in target ? [null, `project ${target.project}`] : [target.ticket, `ticket ${target.ticket}`];
  repo.log({ ticket, actor: 'human', action: on ? 'auto.on' : 'auto.off', reason });
}

/** Why autonomous mode leaves the proposal to the human, or null when it may apply it. */
function holdWhy(core: Core, proposal: Proposal, ask: Ask): string | null {
  const ticket = core.ticket(ask.ticket);
  if (!autoOn(core.deps.repo, ticket)) return 'autonomous mode is off';
  // A daemon's own choice (`more rounds` alone would make a stop unbounded: spec section 10) is the human's.
  if (ask.kind !== 'agent') return 'asked by the daemon: a human decides';
  if (ask.audience !== 'engineering') return 'a product or design question: a human decides';
  if (!proposal.sourceOk) return 'its source is not a file drover can find in the ticket, its worktrees or the project';
  if (ticket.state !== 'waiting_human' || ticket.takenOver) return NOT_WAITING;
  return null;
}

/**
 * Autonomous mode, in the operation that stored the proposal: one on an agent's own ask, whose source
 * was found (`checkSource`), while its ticket waits on the human and is not taken over, is applied at
 * once as the supervisor's answer. Any other is held for the human (`proposal.hold`, with why), and
 * so is one whose ticket `answer` finds in no state to take it (`bad_state`: it changes nothing then).
 */
async function applyAlone(core: Core, proposal: Proposal, ask: Ask): Promise<void> {
  let why = holdWhy(core, proposal, ask);
  if (why === null) {
    try {
      return await answer(core, ask.id, { answer: proposal.answer }, proposal, 'supervisor');
    } catch (e) {
      if (!(e instanceof EngineError && e.code === 'bad_state')) throw e; // refused before anything was written
      why = NOT_WAITING;
    }
  }
  core.deps.repo.log({ ticket: ask.ticket, actor: 'daemon', action: 'proposal.hold', reason: why });
}

/**
 * The human's one key on an ask: `approve` on an approve ask, `pass` on a task ask, and on a question
 * or choice its open proposal, applied as the human's answer (the log names the proposal as its
 * source). A question or choice with no open proposal is refused. `seen`, the proposal the human was
 * shown, must be the open one: a proposal replaced since is never accepted unseen.
 */
export async function accept(core: Core, askId: number, seen?: number): Promise<void> {
  const { repo } = core.deps;
  const ask = repo.getAsk(askId);
  if (!ask) throw new EngineError('unknown_ask', `unknown ask: ${askId}`);
  if (ask.type === 'approve' || ask.type === 'task') return answer(core, askId, { answer: ask.type === 'approve' ? 'approve' : 'pass' });
  const proposal = repo.proposalFor(askId);
  if (seen !== undefined && (proposal?.state !== 'open' || proposal.id !== seen)) {
    throw new EngineError('bad_state', `the proposal for ask ${askId} is not the one you were shown; look at it again`);
  }
  if (proposal?.state !== 'open') throw new EngineError('bad_ask', `ask ${askId} has no proposal to accept`);
  return answer(core, askId, { answer: proposal.answer }, proposal);
}

/**
 * The turn at work on an open ask, with its ticket, when its persona holds `power`; else refused
 * (`no_active_turn`, `ask_closed` with the turn ended `superseded`, `not_permitted`).
 */
async function empowered(core: Core, turnId: number, power: Power, what: string): Promise<{ turn: SupervisorRun; ask: Ask; ticket: Ticket }> {
  const turn = core.deps.repo.getTurn(turnId);
  if (turn?.state !== 'working') throw new EngineError('no_active_turn', 'this supervisor run is not at work');
  const ask = core.deps.repo.getAsk(turn.askId)!;
  if (ask.state !== 'open') {
    await endTurn(core, turn, 'superseded', `ask ${ask.id} is no longer open`);
    throw new EngineError('ask_closed', `ask ${ask.id} is no longer open`);
  }
  const ticket = core.ticket(turn.ticket);
  if (!ticket.config!.personas[turn.persona]?.can.includes(power)) throw new EngineError('not_permitted', `persona ${turn.persona} may not ${what}`);
  return { turn, ask, ticket };
}

/**
 * `drover pause --reason` from a turn whose persona holds `pause_ticket`: its ticket is paused as the
 * supervisor, with the reason (one line of 1 to 200 characters) logged; its ask stays open for the
 * human, and the turn ends `paused`.
 */
export async function supervisorPause(core: Core, turnId: number, reason: string): Promise<void> {
  const { turn, ticket } = await empowered(core, turnId, 'pause_ticket', 'pause a ticket');
  if (length(reason) < 1 || length(reason) > MAX_REASON || UNPRINTABLE.test(reason)) {
    throw new EngineError('bad_params', 'the reason must be one line of 1 to 200 characters, with no control characters');
  }
  pause(core, ticket, undefined, 'supervisor', reason);
  await endTurn(core, turn, 'paused', `ticket ${ticket.key} paused`);
}

/**
 * `drover restart` from a turn whose persona holds `restart_agent`, on the stop of a stage whose agent
 * timed out, once per ticket and stage (a second time the human decides): the stopped agent's pane is
 * closed and its run ended (its stop ask superseded), the turn ends `restarted`, and the stage starts
 * again with a fresh agent, told why (`RESTARTED`). While herdr cannot be read, or the pane is there
 * and its close fails, it is refused with nothing written: the turn goes on and the stop stays open.
 */
export async function supervisorRestart(core: Core, turnId: number): Promise<void> {
  const { repo } = core.deps;
  const { turn, ask, ticket } = await empowered(core, turnId, 'restart_agent', 'restart an agent');
  const run = ask.runId === null ? null : repo.getRun(ask.runId);
  if (!run || !timedOutStop(ask, run)) throw new EngineError('not_permitted', `ask ${ask.id} is not the stop of an agent that timed out`);
  const stageOf = (t: SupervisorRun) => repo.getRun(repo.getAsk(t.askId)!.runId ?? 0)?.stageId;
  if (repo.turnsForProject(turn.project).some(t => t.ticket === ticket.key && t.outcome === 'restarted' && stageOf(t) === run.stageId)) {
    throw new EngineError('not_permitted', `drover's supervisor restarted ${run.stageId} of ticket ${ticket.key} once already; the human decides`);
  }
  if (ticket.state !== 'waiting_human' || ticket.takenOver) throw new EngineError('bad_state', `ticket ${ticket.key} is ${ticket.state}, not waiting_human`);
  // No second agent while the first may still be alive in the worktree: its pane, while it is there, must close first.
  const panes = run.paneId === null ? [] : await core.snapshot();
  if (!panes || (core.runPane(ticket, run, panes) && !(await closePane(core, ticket.key, run.paneId!, panes)))) {
    throw new EngineError('herdr_failed', 'drover could not close the stopped agent\'s pane, so no fresh agent is started; the stop waits for the human');
  }
  endRun(core, run, 'restarted by the supervisor');
  ticketTo(repo, ticket.key, 'active');
  repo.log({ ticket: ticket.key, actor: 'supervisor', action: 'supervisor.restart', reason: `${run.stageId}: ask ${ask.id}` });
  await endTurn(core, turn, 'restarted', `ask ${ask.id}`);
  await core.startStage(ticket, core.stage(ticket, run.stageId), RESTARTED);
}

/**
 * The real path of the proposal's source when it is a regular file inside the ticket folder, one of
 * the ticket's worktrees or the project folder, that the supervisor may read by the policy (no secret,
 * nothing drover keeps from agents), and that holds no one's own word on the ask: not inside the
 * turn's own directory (a file it wrote itself proves nothing), the asking run's directory (`asker`,
 * null for an ask of no run) or the folders the daemon writes what was said in (`SAID`). Else null.
 * A relative source is taken from the ticket folder.
 */
export function checkSource(ticket: Ticket, repo: Repo, turn: SupervisorRun, source: string, asker: string | null): string | null {
  const dir = ticketDir(ticket.key);
  const real = realInside(source, dir, [dir, ...repo.worktreesFor(ticket.key).map(w => w.path), ticket.config!.root]);
  const said = [turnDir(ticket.key, turn.id), ...(asker === null ? [] : [asker]), ...SAID.map(f => join(dir, f))];
  if (real === null || realInside(real, dir, said) !== null) return null;
  if (evaluate(supervisorPolicy(repo, ticket, turn), { kind: 'read', path: real }).decision !== 'allow') return null;
  try {
    return lstatSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}
