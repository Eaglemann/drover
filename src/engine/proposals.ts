/**
 * A supervisor turn's proposal (spec section 11, "Supervisor"): `drover propose`, through the agent
 * channel. The answer is model output read from ticket text: it is checked as an answer to the ask and
 * stored beside it, never typed into a pane and never applied here. Its source is only looked up
 * (`checkSource`): the daemon checks that it exists, not that it supports the answer.
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { turnCli, turnDir } from '../agents/channel';
import { stateDir, ticketDir } from '../paths';
import { evaluate, type RunPolicy } from '../policy/evaluate';
import type { Proposal, SupervisorRun, Ticket, Worktree } from '../types';
import type { Core } from './core';
import { EngineError } from './errors';
import { realInside, runPath } from './folder';
import { endTurn } from './supervisor';

const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/**
 * Folders of the ticket that hold what agents and the asker said, as the daemon wrote it down (the asks,
 * the stage results, the rejecters' feedback): no evidence for an answer. The folders kept from agents
 * altogether (`scopes/`, `diffs/`) the policy refuses (`readable`).
 */
const SAID = ['asks', 'results', 'feedback'];
const MAX_ANSWER = 2000;
const MAX_SOURCE = 1024;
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
  if (length(answer) < 1 || length(answer) > MAX_ANSWER || UNPRINTABLE.test(answer)) {
    throw new EngineError('bad_proposal', 'the answer must be one line of 1 to 2000 characters, with no control characters');
  }
  if (ask.type === 'choice' && !ask.options.includes(answer)) {
    throw new EngineError('bad_proposal', `the answer must be one of the ask's options: ${ask.options.join(', ')}`);
  }
  if (length(source) < 1 || length(source) > MAX_SOURCE || UNPRINTABLE.test(source)) throw new EngineError('bad_proposal', '--source must name a file');
  const ticket = core.ticket(turn.ticket);
  const asking = ask.runId === null ? null : repo.getRun(ask.runId);
  const asker = asking && runPath(ticket.key, asking.n, asking.stageId);
  const sourceOk = checkSource(ticket, repo.worktreesFor(ticket.key), turn, source, asker) !== null;
  const proposal = repo.insertProposal({ askId: ask.id, turnId: turn.id, answer, source, sourceOk, state: 'open' });
  repo.log({ ticket: turn.ticket, actor: 'supervisor', action: 'propose', reason: `${ask.id}: ${[...answer].slice(0, 80).join('')}`, source });
  await endTurn(core, turn, 'proposed', `ask ${ask.id}`);
  return proposal;
}

/**
 * The real path of the proposal's source when it is a regular file inside the ticket folder, one of
 * the ticket's worktrees or the project folder, that the supervisor may read by the policy (no secret,
 * nothing drover keeps from agents), and that holds no one's own word on the ask: not inside the
 * turn's own directory (a file it wrote itself proves nothing), the asking run's directory (`asker`,
 * null for an ask of no run) or the folders the daemon writes what was said in (`SAID`). Else null.
 * A relative source is taken from the ticket folder.
 */
export function checkSource(ticket: Ticket, worktrees: Worktree[], turn: SupervisorRun, source: string, asker: string | null): string | null {
  const dir = ticketDir(ticket.key);
  const real = realInside(source, dir, [dir, ...worktrees.map(w => w.path), ticket.config!.root]);
  const said = [turnDir(ticket.key, turn.id), ...(asker === null ? [] : [asker]), ...SAID.map(f => join(dir, f))];
  if (real === null || realInside(real, dir, said) !== null || !readable(ticket, worktrees, turn, real)) return null;
  try {
    return lstatSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

/** Whether the policy lets the turn's persona read `path`: the read judgement of a stage run, with the turn's directory as its own and nothing to write. */
function readable(ticket: Ticket, worktrees: Worktree[], turn: SupervisorRun, path: string): boolean {
  const config = ticket.config!;
  const persona = config.personas[turn.persona]!;
  const trees = worktrees.map(w => ({ repo: w.repo, path: w.path }));
  const policy: RunPolicy = {
    agent: persona.agent, can: persona.can, cli: turnCli(turn.id), cwd: trees[0]?.path ?? ticketDir(ticket.key),
    stateDir: stateDir(), ticketDir: ticketDir(ticket.key), runDir: turnDir(ticket.key, turn.id), projectRoot: config.root, worktrees: trees,
    fence: {}, askFirst: config.askFirst, approved: [], neverAutoExtra: config.neverAuto, grants: [], overBudget: false,
  };
  return evaluate(policy, { kind: 'read', path }).decision === 'allow';
}
