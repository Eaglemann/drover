import { join } from 'node:path';
import { fakeRun } from '../engine/control';
import type { Engine } from '../engine/engine';
import { EngineError, message } from '../engine/errors';
import { endSeat, seatDone } from '../engine/seats';
import { seatDir, ticketDir } from '../paths';
import { vaultAt } from '../engine/vault';
import { keeperPolicy, seatPolicy } from '../policy/run-policy';
import type { Repo } from '../store/repo';
import type { Seat } from '../types';
import { type Decision, FOREIGN_DENIED, foreignRecord, type HookDeps, judgeCall, keepTranscript, screen, UNJUDGED, UNREADABLE } from './agents';
import type { Judge } from './judge';
import { type Params, str } from './server';

/** Carries out one request of a seat: the seat is the one whose directory the request was written in. */
export type SeatHandler = (seat: Seat, params: Params) => unknown | Promise<unknown>;

const ENDED = 'this run has ended';
/** A seat's agent whose working directory is not its own directory, the only one its sandbox may write: it started elsewhere. */
const ASTRAY = 'the agent did not start in its seat directory: check your shell start files for a cd';
const UNWIRED = 'no tool call of this seat has reached drover\'s check yet, so nothing is taken from it. Run the same command again.';

/**
 * The decision on one hook call of a reviewer's or a judge's seat, as `decideTurn` makes a supervisor
 * turn's (turns.ts): the checks before judging (the request, the agent kind, its home, its permission
 * mode, a working directory in the seat's own directory, where it was started and may alone write),
 * then the call judged under the seat's policy (`seatPolicy`: read, write in its own directory, and its
 * own command; at the ticket's token budget only that command). Only `allow` lets it run. A denial says
 * what a seat may do and records nothing a human could lift: no grant, no ask. A seat that is not
 * `working` is denied (ended, or its agent not yet at its input box: nothing was typed to it). An
 * agent that is not what drover started ends its seat `failed` (its pane is closed). The session
 * record the call names is stored on the seat once; its tokens count for the ticket (budget.ts).
 */
export async function decideSeat(deps: HookDeps, called: Seat, params: Params): Promise<Decision> {
  const { repo } = deps;
  const live = () => {
    const seat = repo.getSeat(called.id);
    const ticket = seat?.state === 'working' ? repo.getTicket(seat.ticket) : null;
    return seat && ticket?.config ? { seat, ticket } : null;
  };
  const denied = (text: string, reason: string, source: string): Decision => {
    repo.log({ ticket: called.ticket, actor: `persona:${called.persona}`, action: 'hook.deny', reason: reason.slice(0, 300), source });
    return { decision: 'deny', message: `drover: ${text}` };
  };
  const label = `seat ${called.id}`;
  const at = live();
  if (!at) return denied(ENDED, label, 'state');
  const s = screen(at.ticket.config!.personas[at.seat.persona]!.agent, [seatDir(at.ticket.key, at.seat.id)], params, ASTRAY);
  if ('unreadable' in s) return denied(UNREADABLE, label, 'request');
  if ('misfit' in s) {
    void deps.engine.op(async core => {
      const seat = repo.getSeat(called.id)!;
      if (seat.state !== 'ended') await endSeat(core, seat, 'failed', s.misfit);
    }).catch(e => console.error(`drover: ending ${label} failed: ${message(e)}`));
    return denied(`${s.misfit}. The action is denied.`, label, s.source);
  }
  // By the seat's role, never by what its persona's file says: only a keeper seat is given the vault (`keeperPolicy`).
  const policy = at.seat.role === 'keeper' ? keeperPolicy(repo, at.ticket, at.seat) : seatPolicy(repo, at.ticket, at.seat);
  // The judge keeps its workers per caller, by a number: a run's is its id, a turn's its id negated, a seat's its id and a half.
  const judged = await judgeCall(deps, at.seat.id + 0.5, s, policy, at.ticket, at.seat.transcript);
  const now = live();
  if (!now) return denied(ENDED, label, 'state');
  if ('failed' in judged) return denied(UNJUDGED[judged.failed], s.tool, judged.failed);
  const foreign = foreignRecord(s, now.seat.transcript, judged.transcript); // as a run's first judged call (agents.ts): its verdict would be nobody's
  if (foreign !== null) {
    void deps.engine.op(async core => {
      const seat = repo.getSeat(called.id)!;
      if (seat.state !== 'ended') await endSeat(core, seat, 'failed', foreign);
    }).catch(e => console.error(`drover: ending ${label} failed: ${message(e)}`));
    return denied(FOREIGN_DENIED, `${label}: ${foreign}`, 'extension');
  }
  keepTranscript(repo, { key: `s${called.id}`, label, ticket: called.ticket }, s, judged.transcript, now.seat.transcript, path => repo.updateSeat(called.id, { transcript: path }));
  const v = judged.verdict;
  if (v.decision === 'allow') return { decision: 'allow' };
  const why = v.reason === 'hard' ? v.message : v.reason === 'ask_first' ? `${v.category}: ${v.path}` : v.title;
  return denied(`a ${called.role} may only read files${called.role === 'keeper' ? ', write notes in the vault' : ''} and run ${policy.cli} done; ${why}`, v.reason === 'hard' ? s.tool : v.key, v.reason);
}

/**
 * What the daemon does for a seat's `done`, `context` and `hook` (agents.ts takes their requests as it
 * takes a stage run's). Nothing in `params` names a seat, a ticket or a pane. A seat has no other
 * method: it raises no ask and proposes nothing, so `ask`, `propose` and the rest are `unknown_method`.
 * As for a stage run's `done` (agents.ts), a Claude Code or Codex seat's `done` is taken only once a
 * hook call of it was judged, by this daemon or, as its stored session record shows, an earlier one:
 * its own command passes the hook first (config/project.ts allows no other real kind in a seat).
 * Without a judge no hook call is decided and nothing waits for one.
 */
export function seatHandlers(engine: Engine, repo: Repo, judge?: Judge): Partial<Record<'done' | 'context' | 'hook', SeatHandler>> {
  const judged = new Set<number>(); // seats with a hook call decided by this daemon
  const wired = (seat: Seat): void => {
    const now = repo.getSeat(seat.id) ?? seat;
    const ticket = repo.getTicket(seat.ticket);
    if (!judge || !ticket || fakeRun(ticket, seat.persona) || judged.has(seat.id) || now.transcript !== null) return;
    throw new EngineError('hook_missing', UNWIRED);
  };
  return {
    ...(judge ? { hook: (seat: Seat, p: Params) => decideSeat({ repo, engine, judge }, seat, p).finally(() => judged.add(seat.id)) } : {}),
    done: async (seat, p) => {
      const summary = str(p, 'summary');
      wired(seat);
      await engine.op(core => seatDone(core, seat.id, summary));
      return { ok: true };
    },
    context: seat => ({
      ticket: seat.ticket, role: seat.role, persona: seat.persona, seatDir: seatDir(seat.ticket, seat.id), ticketDir: ticketDir(seat.ticket),
      worktreesFile: join(ticketDir(seat.ticket), 'worktrees.txt'), ...(seat.role === 'keeper' ? { vault: vaultAt(seat.id)?.path } : {}),
    }),
  };
}
