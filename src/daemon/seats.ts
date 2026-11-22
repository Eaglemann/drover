import { join } from 'node:path';
import type { Engine } from '../engine/engine';
import { seatDone } from '../engine/seats';
import { seatDir, ticketDir } from '../paths';
import type { Repo } from '../store/repo';
import type { Seat } from '../types';
import type { Judge } from './judge';
import { type Params, str } from './server';

/** Carries out one request of a seat: the seat is the one whose directory the request was written in. */
export type SeatHandler = (seat: Seat, params: Params) => unknown | Promise<unknown>;

/**
 * What the daemon does for a seat's `done` and `context` (agents.ts takes their requests as it takes a
 * stage run's). Nothing in `params` names a seat, a ticket or a pane. A seat has no other method: it
 * raises no ask and proposes nothing, so `ask`, `propose` and the rest are `unknown_method`. Only
 * drover's fake agent runs in a seat so far; `hook`, and with it `repo` and `judge`, arrive with real seats (Task 9).
 */
export function seatHandlers(engine: Engine, _repo: Repo, _judge?: Judge): Partial<Record<'done' | 'context' | 'hook', SeatHandler>> {
  return {
    done: async (seat, p) => {
      const summary = str(p, 'summary');
      await engine.op(core => seatDone(core, seat.id, summary));
      return { ok: true };
    },
    context: seat => ({
      ticket: seat.ticket, role: seat.role, persona: seat.persona, seatDir: seatDir(seat.ticket, seat.id), ticketDir: ticketDir(seat.ticket),
      worktreesFile: join(ticketDir(seat.ticket), 'worktrees.txt'),
    }),
  };
}
