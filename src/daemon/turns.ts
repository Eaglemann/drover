import { join } from 'node:path';
import { turnDir } from '../agents/channel';
import { fakeRun } from '../engine/control';
import type { Engine } from '../engine/engine';
import { supervisorOver } from '../engine/budget';
import { EngineError, message } from '../engine/errors';
import { askFile } from '../engine/folder';
import { propose, supervisorPause, supervisorRestart } from '../engine/proposals';
import { endTurn, turnCommands } from '../engine/supervisor';
import { ticketDir } from '../paths';
import { supervisorPolicy } from '../policy/run-policy';
import type { Repo } from '../store/repo';
import type { SupervisorRun } from '../types';
import { type Decision, FOREIGN_DENIED, foreignRecord, type HookDeps, judgeCall, keepTranscript, screen, UNJUDGED, UNREADABLE } from './agents';
import type { Judge } from './judge';
import { bad, optStr, type Params, str } from './server';

/** Carries out one request of a supervisor turn: the turn is the one whose directory the request was written in. */
export type TurnHandler = (turn: SupervisorRun, params: Params) => unknown | Promise<unknown>;

const ENDED = 'this supervisor run has ended';
const SPENT = 'the supervisor\'s token budget for this project is spent; the action is denied. Stop here.';
/** A turn's agent whose working directory is not its own directory, the only one its sandbox may write: it started elsewhere. */
export const ASTRAY = 'the agent did not start in its supervisor directory: check your shell start files for a cd';
const UNWIRED = 'no tool call of this supervisor run has reached drover\'s check yet, so nothing is taken from it. Run the same command again.';

/**
 * The decision on one hook call of a supervisor turn: the checks `decide` makes before judging
 * (agents.ts: the request, the agent kind, its home, its permission mode, a working directory in the
 * turn's own directory, where it was started and may alone write), then
 * the call judged under the turn's policy (`supervisorPolicy`: read, and its own command). Only `allow`
 * lets it run; any denial says what a supervisor may do, and nothing a human could lift is recorded:
 * no grant, no ask. A turn not at work is denied, and so is every call once its project's supervisor
 * is at its token cap. An agent that is not what drover started ends its
 * turn `failed` (its pane is closed). The session record the call names is stored on the turn once, as
 * for a stage run (its tokens count for the project's supervisor: budget.ts).
 */
export async function decideTurn(deps: HookDeps, called: SupervisorRun, params: Params): Promise<Decision> {
  const { repo } = deps;
  const live = () => {
    const turn = repo.getTurn(called.id);
    const ticket = turn?.state === 'working' ? repo.getTicket(turn.ticket) : null;
    return turn && ticket?.config ? { turn, ticket } : null;
  };
  const denied = (text: string, reason: string, source: string): Decision => {
    repo.log({ ticket: called.ticket, actor: 'supervisor', action: 'hook.deny', reason: reason.slice(0, 300), source });
    return { decision: 'deny', message: `drover: ${text}` };
  };
  const label = `supervisor run ${called.id}`;
  const at = live();
  if (!at) return denied(ENDED, label, 'state');
  // The stored tokens only (budget.ts): the turn is ended by the next `supervise`, its ask left open; meanwhile nothing of it runs.
  if (supervisorOver(repo, at.turn.project)) return denied(SPENT, label, 'budget');
  const s = screen(at.ticket.config!.personas[at.turn.persona]!.agent, [turnDir(at.ticket.key, at.turn.id)], params, ASTRAY);
  if ('unreadable' in s) return denied(UNREADABLE, label, 'request');
  if ('misfit' in s) {
    void deps.engine.op(core => {
      const turn = repo.getTurn(called.id)!;
      return turn.state === 'ended' ? false : endTurn(core, turn, 'failed', s.misfit);
    }).catch(e => console.error(`drover: ending ${label} failed: ${message(e)}`));
    return denied(`${s.misfit}. The action is denied.`, label, s.source);
  }
  const policy = supervisorPolicy(repo, at.ticket, at.turn);
  // Turn ids and run ids may be the same number: the judge keeps its workers per caller, so a turn's is negative.
  const judged = await judgeCall(deps, -at.turn.id, s, policy, at.ticket, at.turn.transcript);
  const now = live();
  if (!now) return denied(ENDED, label, 'state');
  if ('failed' in judged) return denied(UNJUDGED[judged.failed], s.tool, judged.failed);
  const foreign = foreignRecord(s, now.turn.transcript, judged.transcript); // as a run's first judged call (agents.ts)
  if (foreign !== null) {
    void deps.engine.op(core => {
      const turn = repo.getTurn(called.id)!;
      return turn.state === 'ended' ? false : endTurn(core, turn, 'failed', foreign);
    }).catch(e => console.error(`drover: ending ${label} failed: ${message(e)}`));
    return denied(FOREIGN_DENIED, `${label}: ${foreign}`, 'extension');
  }
  keepTranscript(repo, { key: `t${called.id}`, label, ticket: called.ticket }, s, judged.transcript, now.turn.transcript, path => repo.updateTurn(called.id, { transcript: path }));
  const v = judged.verdict;
  if (v.decision === 'allow') return { decision: 'allow' };
  const why = v.reason === 'hard' ? v.message : v.reason === 'ask_first' ? `${v.category}: ${v.path}` : v.title;
  const ask = repo.getAsk(now.turn.askId)!;
  const own = turnCommands(now.ticket.config!.personas[now.turn.persona]!, ask, ask.runId === null ? null : repo.getRun(ask.runId)).map(c => `${policy.cli} ${c}`);
  const may = own.length > 1 ? `${own.slice(0, -1).join(', ')} or ${own.at(-1)}` : own[0];
  return denied(`the supervisor may only read files and run ${may}; ${why}`, v.reason === 'hard' ? s.tool : v.key, v.reason);
}

/**
 * What the daemon does for a supervisor turn's `propose`, `pause`, `restart`, `context` and `hook`
 * (agents.ts takes their requests as it takes a stage run's). Nothing in `params` names a turn, a
 * ticket or a pane; `askId` is checked against the turn's own ask (proposals.ts). As for a stage run's
 * `done` (agents.ts), a Claude Code or Codex turn's own commands are taken only once a hook call of it
 * was judged: each passes the hook first (config/project.ts allows no other real kind as supervisor).
 * Without a judge no hook call is decided and nothing waits for one.
 */
export function turnHandlers(engine: Engine, repo: Repo, judge?: Judge): Partial<Record<'propose' | 'pause' | 'restart' | 'context' | 'hook', TurnHandler>> {
  const judged = new Set<number>(); // turns with a hook call decided by this daemon
  const wired = (turn: SupervisorRun): void => {
    const now = repo.getTurn(turn.id) ?? turn;
    const ticket = repo.getTicket(turn.ticket);
    if (!judge || !ticket || fakeRun(ticket, turn.persona) || judged.has(turn.id) || now.transcript !== null) return;
    throw new EngineError('hook_missing', UNWIRED);
  };
  return {
    ...(judge ? { hook: (turn: SupervisorRun, p: Params) => decideTurn({ repo, engine, judge }, turn, p).finally(() => judged.add(turn.id)) } : {}),
    propose: (turn, p) => {
      const askId = Number.isInteger(p.askId) ? p.askId as number : bad('askId', 'an integer');
      const none = p.none === undefined ? undefined : p.none === true ? true : bad('none', 'true');
      wired(turn);
      return engine.op(core => propose(core, turn.id, { askId, answer: optStr(p, 'answer'), source: optStr(p, 'source'), none }));
    },
    pause: async (turn, p) => {
      const reason = str(p, 'reason');
      wired(turn);
      await engine.op(core => supervisorPause(core, turn.id, reason));
      return { ok: true };
    },
    restart: async turn => {
      wired(turn);
      await engine.op(core => supervisorRestart(core, turn.id));
      return { ok: true };
    },
    context: turn => ({
      askId: turn.askId, ticket: turn.ticket, askFile: askFile(turn.ticket, turn.askId), ticketDir: ticketDir(turn.ticket),
      worktreesFile: join(ticketDir(turn.ticket), 'worktrees.txt'),
    }),
  };
}
