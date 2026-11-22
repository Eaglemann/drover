/**
 * What each seat role (a panel's reviewer, a judge) does with what its seats wrote: one vetter and one
 * settler per role, registered by the role's module when it loads (panel.ts, judging.ts). A leaf module:
 * its imports are types only, so it is evaluated before the body of any module that imports it, whichever
 * end of the engine's import cycles is entered first. seats.ts hands the same tables out.
 */
import type { Seat, SeatRole, StageRun, Ticket } from '../types';
import type { Core } from './core';

/**
 * What a role does once every seat of a run's present round has ended (a panel's verdict, a judge's):
 * called on each pass while the run's ticket is active and the run has no proof. One that goes on to
 * `diffCheck` first moves a `working` run to `checking`: `applyDiff` discards the diff of a `working` run.
 */
export type Settler = (core: Core, run: StageRun) => Promise<void>;
/** Reads and checks what the seat wrote, at its `done`: returns the text to keep, or throws an `EngineError` to refuse the `done`. */
export type Vetter = (core: Core, ticket: Ticket, seat: Seat) => string;

export const settlers: Partial<Record<SeatRole, Settler>> = {};
export const vetters: Partial<Record<SeatRole, Vetter>> = {};
