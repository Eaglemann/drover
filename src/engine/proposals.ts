/**
 * A supervisor turn's proposal (spec section 11, "Supervisor"): `drover propose`, through the agent
 * channel. The answer is model output read from ticket text: it is checked as an answer to the ask and
 * stored beside it, never typed into a pane and never applied here. Its source is only looked up
 * (`checkSource`): the daemon checks that it exists, not that it supports the answer.
 */
import { lstatSync } from 'node:fs';
import { turnDir } from '../agents/channel';
import { ticketDir } from '../paths';
import type { Proposal, SupervisorRun, Ticket, Worktree } from '../types';
import type { Core } from './core';
import { EngineError } from './errors';
import { realInside } from './folder';
import { endTurn } from './supervisor';

const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const LINE_BREAK = /[\n\r\p{Zl}\p{Zp}]/u;
const MAX_ANSWER = 2000;
const MAX_SOURCE = 1024;
const length = (s: string): number => [...s].length;

/**
 * Records the turn's proposal for its ask, or with `none` that it has none; either ends the turn
 * (`proposed`, `declined`). Refused before anything is written: no turn at work, another ask, an ask
 * no longer open (the turn then ends `superseded`), `none` with an answer or a source or neither,
 * an answer that is not one line of 1 to 2000 characters free of control, format and separator
 * characters, or for a choice not one of its options, a source that is not one line of 1 to 1024.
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
  if (length(source) < 1 || length(source) > MAX_SOURCE || LINE_BREAK.test(source)) throw new EngineError('bad_proposal', '--source must name a file');
  const ticket = core.ticket(turn.ticket);
  const sourceOk = checkSource(ticket, repo.worktreesFor(ticket.key), turn, source) !== null;
  const proposal = repo.insertProposal({ askId: ask.id, turnId: turn.id, answer, source, sourceOk, state: 'open' });
  repo.log({ ticket: turn.ticket, actor: 'supervisor', action: 'propose', reason: `${ask.id}: ${[...answer].slice(0, 80).join('')}`, source });
  await endTurn(core, turn, 'proposed', `ask ${ask.id}`);
  return proposal;
}

/**
 * The real path of the proposal's source when it is a regular file inside the ticket folder, one of
 * the ticket's worktrees or the project folder, and not inside the turn's own directory (a file it
 * wrote itself proves nothing); else null. A relative source is taken from the ticket folder.
 */
export function checkSource(ticket: Ticket, worktrees: Worktree[], turn: SupervisorRun, source: string): string | null {
  const dir = ticketDir(ticket.key);
  const real = realInside(source, dir, [dir, ...worktrees.map(w => w.path), ticket.config!.root]);
  if (real === null || realInside(real, dir, [turnDir(ticket.key, turn.id)]) !== null) return null;
  try {
    return lstatSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}
