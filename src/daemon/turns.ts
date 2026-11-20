import { join } from 'node:path';
import type { Engine } from '../engine/engine';
import { askFile } from '../engine/folder';
import { propose } from '../engine/proposals';
import { ticketDir } from '../paths';
import type { Repo } from '../store/repo';
import type { SupervisorRun } from '../types';
import { bad, optStr, type Params } from './server';

/** Carries out one request of a supervisor turn: the turn is the one whose directory the request was written in. */
export type TurnHandler = (turn: SupervisorRun, params: Params) => unknown | Promise<unknown>;

/**
 * What the daemon does for a supervisor turn's `propose` and `context` (agents.ts takes their
 * requests as it takes a stage run's). Nothing in `params` names a turn, a ticket or a pane; `askId`
 * is checked against the turn's own ask (proposals.ts).
 */
export function turnHandlers(engine: Engine, _repo: Repo): Record<'propose' | 'context', TurnHandler> {
  return {
    propose: (turn, p) => {
      const askId = Number.isInteger(p.askId) ? p.askId as number : bad('askId', 'an integer');
      const none = p.none === undefined ? undefined : p.none === true ? true : bad('none', 'true');
      return engine.op(core => propose(core, turn.id, { askId, answer: optStr(p, 'answer'), source: optStr(p, 'source'), none }));
    },
    context: turn => ({
      askId: turn.askId, ticket: turn.ticket, askFile: askFile(turn.ticket, turn.askId), ticketDir: ticketDir(turn.ticket),
      worktreesFile: join(ticketDir(turn.ticket), 'worktrees.txt'),
    }),
  };
}
