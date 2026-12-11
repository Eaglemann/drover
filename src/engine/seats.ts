/**
 * Seats: the read-only agents bound to a stage run, a panel's reviewers and a judged stage's judge. Each
 * has its own row, pane, directory (`seatDir`, the one place it may write) and daemon-only control
 * directory (`seatCtl`), as a supervisor turn has (supervisor.ts), so a ticket still has one open run.
 * A seat answers nothing, approves nothing and is granted nothing: it writes a file in its own directory
 * and reports `done`. That file is agent text: the role's vetter reads it once, at the `done`, and what
 * it returns is kept in the control directory (`keptOf`); everything later reads that copy.
 *
 * `openSeats` records them `queued`. `seatsPass`, after every queued operation (schedule.ts), reads the
 * store and one snapshot: it closes what ended seats left open, ends the seats that must end, starts the
 * queued ones that have a slot, and then has the role's settler look at each run whose seats of the
 * present round have all ended. A seat that timed out, was interrupted or failed gets one successor
 * (`MAX_TRIES`). A seat runs drover's fake agent or a real one (seat-launch.ts).
 */
import { join } from 'node:path';
import { prepareSeat } from '../agents/channel';
import type { PaneInfo } from '../herdr/driver';
import { seatCtl, seatDir } from '../paths';
import type { Repo } from '../store/repo';
import type { Seat, SeatOutcome, SeatRole, StageRun, Ticket } from '../types';
import { overBudget, raiseBudget } from './budget';
import { closePane, fakeRun, openRun } from './control';
import type { Core } from './core';
import { crashPoint } from './crashpoint';
import { EngineError, message } from './errors';
import { keepFile, readKept } from './folder';
import { heldFor, seatLimited, seatMarked } from './limits'; // a cycle: used only when called
import { quietly, seatLabel } from './names';
import { ours, present } from './ownership';
import { settlers, vetters } from './seat-roles';
import { hasOpenAsk } from './recovery';
import { afterKeeper, beforeKeeper, keeperBusy, refuseKeeper } from './remember'; // a cycle: used only when called
import { startRealSeat } from './seat-launch'; // a cycle: it ends and splits seats through this module
import { treesNow } from './stage-diff';
import { seatTo } from './transitions';
import { orderedWorktrees, rootPane, writeWorktreeList } from './worktrees';

export const JUDGE_TIMEOUT_MS = 10 * 60_000;
export const MAX_TRIES = 2;
/** How long an ended keeper seat's vault work waits for its pane to be closed. */
export const KEEPER_CLOSE_MS = 60_000;

// Per role, registered by the role's module when it loads; kept in a leaf module so that no load order finds them unset (seat-roles.ts).
export { type Settler, settlers, type Vetter, vetters } from './seat-roles';

const RETRIED: SeatOutcome[] = ['timed_out', 'interrupted', 'failed'];
const ROLES: SeatRole[] = ['reviewer', 'judge']; // seated again at a resume, and moved with a run's rounds. Not `keeper`: a resumed ticket gets no second Keeper
const refusedClose = new WeakMap<Core, Set<number>>(); // per engine: seats whose pane close herdr refused, said once

const keptFile = (seatId: number): string => join(seatCtl(seatId), 'kept.json');

/** The text the seat's vetter returned at its `done`, from the daemon's own copy; undefined when nothing was kept. Settlers read this, never the seat's file. */
export const keptOf = (seat: Seat): string | undefined => readKept(keptFile(seat.id));

/**
 * The trees of the ticket's worktrees as they were when the judge seat was started, from the daemon's own copy; undefined when none were
 * kept, empty when they could not be taken. A judge's verdict is about these trees and no others (judging.ts).
 */
export const seatedOn = (seat: Seat): string | undefined => readKept(join(seatCtl(seat.id), 'trees.json'));

/** The project's live agents: the persona runs of its active tickets (but run `but`) and its seats that are starting or at work. */
export function agentsLive(repo: Repo, project: string, but?: number): number {
  const rows = repo.ticketRows(project);
  const all = new Set(rows.map(t => t.key));
  const active = new Set(rows.filter(t => t.state === 'active').map(t => t.key));
  return repo.liveRuns().filter(r => r.persona !== null && r.id !== but && active.has(r.ticket)).length
    + repo.liveSeats().filter(s => s.state !== 'queued' && all.has(s.ticket)).length;
}

/**
 * The panels of the project's active tickets (but ticket `but`'s) whose reviewers all still wait for an
 * agent slot. Each is owed one: no stage's agent takes it meanwhile (`slotFree`, schedule.ts), so a
 * panel has a reviewer at work, or the next slot that frees, however many agents other tickets start.
 * (A judge needs none kept: it takes the slot of the run it judges.)
 */
export function panelsOwed(repo: Repo, project: string, but: string): number {
  const active = new Set(repo.ticketRows(project).filter(t => t.state === 'active' && t.key !== but).map(t => t.key));
  // Not the reviewers of a stage's own panel: they sit on a persona's run, which `agentsLive` counts already, and take its slot.
  const seats = repo.liveSeats().filter(s => s.role === 'reviewer' && active.has(s.ticket) && repo.getRun(s.runId)?.persona === null);
  const started = new Set(seats.filter(s => s.state !== 'queued').map(s => s.runId));
  return new Set(seats.filter(s => !started.has(s.runId)).map(s => s.runId)).size;
}

/** The latest seat of each persona (of `persona` alone, when given) in `role` for the run's present round. */
export function current(repo: Repo, run: StageRun, role: SeatRole, persona?: string): Seat[] {
  const latest = new Map<string, Seat>();
  for (const s of repo.seatsForRun(run.id)) {
    if (s.role === role && s.round === run.round && (persona === undefined || s.persona === persona)) latest.set(s.persona, s);
  }
  return [...latest.values()];
}

function queue(core: Core, of: Pick<Seat, 'ticket' | 'runId' | 'role' | 'round'>, persona: string, n: number): Seat {
  return core.deps.repo.insertSeat({
    ticket: of.ticket, runId: of.runId, role: of.role, persona, try: n, round: of.round, paneId: null, terminalId: null, state: 'queued', outcome: null,
    transcript: null, tokens: null, cacheTokens: null, startedAt: null, endedAt: null,
  });
}

/** A seat of `role` for each persona on the run, in its present round, `queued`: the next pass starts those that have a slot. */
export function openSeats(core: Core, ticket: Ticket, run: StageRun, role: SeatRole, personas: string[]): Seat[] {
  return personas.map(persona => queue(core, { ticket: ticket.key, runId: run.id, role, round: run.round }, persona, 1));
}

/** The seat's pane as `panes` shows it, while it is the ticket's own and on the terminal recorded at its start; undefined when gone. */
export function seatPane(core: Core, seat: Seat, panes: PaneInfo[]): PaneInfo | undefined {
  const pane = ours(core.deps.repo, core.foreign, seat.ticket, seat.paneId, panes);
  return pane && (seat.terminalId === null || pane.terminalId === undefined || pane.terminalId === seat.terminalId) ? pane : undefined;
}

/** Why the seat must end now, or null. Without a snapshot nothing is concluded about its pane. */
function endsWhy(core: Core, seat: Seat, panes: PaneInfo[] | null): [SeatOutcome, string] | null {
  const { repo, clock } = core.deps;
  const ticket = core.ticket(seat.ticket);
  if (ticket.state === 'cancelled' || ticket.state === 'done' || ticket.state === 'failed') return ['cancelled', `ticket ${ticket.key} is ${ticket.state}`];
  const run = openRun(repo, ticket.key);
  if (run?.id !== seat.runId) return ['cancelled', `run ${seat.runId} is no longer open`];
  if (seat.state === 'queued') return null;
  const limit = seat.role === 'judge' ? JUDGE_TIMEOUT_MS : core.stage(ticket, run.stageId).timeoutMin * 60_000;
  if (clock.now() - seat.startedAt! >= limit) return ['timed_out', `no done after ${limit / 60_000} minutes`];
  if (seat.state === 'working' && panes && !seatPane(core, seat, panes)) return ['interrupted', 'its pane is gone'];
  return null;
}

/**
 * A real seat whose pane is still its own but shows no agent and runs nothing but its shell: its agent
 * exited. While herdr cannot tell, nothing is concluded. (The fake agent is a plain program herdr shows
 * no status for, and may not have started yet when the next pass looks: it is not asked about.) Only a
 * `working` seat is asked about: a real one is `working` once its agent's input box was seen
 * (seat-launch.ts), so a pane whose agent is still coming up is never taken for one whose agent left.
 */
async function agentGone(core: Core, seat: Seat, panes: PaneInfo[] | null): Promise<[SeatOutcome, string] | null> {
  const pane = seat.state === 'working' && panes ? seatPane(core, seat, panes) : undefined;
  if (!pane || pane.status !== 'none' || fakeRun(core.ticket(seat.ticket), seat.persona)) return null;
  try {
    return (await core.deps.herdr.paneIdle(pane.paneId)) ? ['interrupted', 'its agent exited'] : null;
  } catch {
    return null;
  }
}

/**
 * The store's part of a seat's end: its outcome, the log line, and its one successor when it did not finish (`RETRIED`, below
 * `MAX_TRIES`), unless `successor` is false. A keeper seat's end, however it ended, starts the vault's work after it (remember.ts): at
 * once for a seat that names no pane, else when its pane was closed, so that its agent writes nothing between the daemon's listing of
 * the vault and its commit.
 */
function finish(core: Core, seat: Seat, outcome: SeatOutcome, why: string, successor = true): void {
  const { repo, clock } = core.deps;
  const who = `${seat.role} ${seat.persona}`;
  seatTo(repo, seat.id, 'ended', { outcome, endedAt: clock.now() });
  repo.log({ ticket: seat.ticket, actor: 'daemon', action: outcome === 'done' ? 'seat.done' : 'seat.end', reason: outcome === 'done' ? `${who}: ${why}`.slice(0, 300) : `${who}: ${outcome}: ${why}` });
  if (seat.role === 'keeper' && seat.paneId === null) afterKeeper(core, seat); // one with a pane: once that is closed (`closeSeatPane`)
  if (!successor || !RETRIED.includes(outcome) || seat.try >= MAX_TRIES) return;
  queue(core, seat, seat.persona, seat.try + 1);
  repo.log({ ticket: seat.ticket, actor: 'daemon', action: 'seat.retry', reason: `${who} try ${seat.try + 1}` });
}

/**
 * Ends the seat with `outcome`, logged with `why`, queues its successor when it is retried, and closes
 * its pane (`closeSeatPane`, with `panes`, a snapshot the caller has, else one is taken).
 */
export async function endSeat(core: Core, seat: Seat, outcome: SeatOutcome, why: string, panes?: PaneInfo[] | null, successor = true): Promise<void> {
  finish(core, seat, outcome, why, successor);
  if (seat.paneId !== null) await closeSeatPane(core, seat, panes === undefined ? await core.snapshot() : panes);
}

/**
 * Ends the ticket's seats that have not ended as `cancelled`, in the store only, for a pause, a take over
 * or a cancel (control.ts), which change state with nothing awaited: their panes are closed by the pass
 * that follows, or by the ticket's end (`closeLeftPanes`).
 */
export function cancelSeats(core: Core, key: string, why: string): void {
  for (const seat of core.deps.repo.liveSeats()) if (seat.ticket === key) finish(core, seat, 'cancelled', why);
}

/**
 * At a resume (control.ts): a fresh seat, first try, for each persona of the run's present round whose
 * current seat the pause (or the take over) ended: `cancelled`. One that did not finish in its own tries
 * gets none here: what follows that is its role's to decide (a panel asks the human, panel.ts), and a
 * resume gives no reviewer a third try beside that ask.
 */
export function reseat(core: Core, run: StageRun): void {
  const { repo } = core.deps;
  for (const s of ROLES.flatMap(role => current(repo, run, role))) {
    if (s.outcome === 'cancelled') queue(core, s, s.persona, 1);
  }
}

/**
 * Before the run's rounds start again at 1 (a resume, `more rounds` on a stopped stage; `run` as it is
 * before that): round numbers are used again, so every seat of the run is moved. The present round's
 * current seats that finished (`done`, `waived`) or have not ended go to round 1: what they found still
 * counts. Every other seat goes to round 0, which no run is ever in: it is never current again.
 */
export function restamp(repo: Repo, run: StageRun): void {
  const kept = new Set(ROLES.flatMap(role => current(repo, run, role)).filter(s => s.state !== 'ended' || s.outcome === 'done' || s.outcome === 'waived').map(s => s.id));
  for (const s of repo.seatsForRun(run.id)) repo.updateSeat(s.id, { round: kept.has(s.id) ? 1 : 0 });
}

/**
 * Closes an ended seat's pane while `panes` shows it as the ticket's own on its recorded terminal; then,
 * or when it is gone, the seat names no pane any more. A pane still there that is not the ticket's own
 * is left open and its id logged (`seat.pane`). Without a snapshot, or when herdr refused the close
 * (logged once per seat), the pane stays recorded and the next pass tries again. Returns whether it closed the pane.
 */
export async function closeSeatPane(core: Core, seat: Seat, panes: PaneInfo[] | null): Promise<boolean> {
  if (seat.paneId === null || !panes) return false;
  const { repo } = core.deps;
  const mine = seatPane(core, seat, panes) !== undefined;
  const refused = refusedClose.get(core) ?? refusedClose.set(core, new Set()).get(core)!;
  if (mine && !(await closePane(core, seat.ticket, seat.paneId, panes, refused.has(seat.id)))) {
    refused.add(seat.id);
    return false;
  }
  if (!mine && panes.some(p => p.paneId === seat.paneId)) {
    repo.log({ ticket: seat.ticket, actor: 'daemon', action: 'seat.pane', reason: `seat ${seat.id}: pane ${seat.paneId} is not the ticket's own any more; left open` });
  }
  refused.delete(seat.id);
  repo.updateSeat(seat.id, { paneId: null });
  if (seat.role === 'keeper') afterKeeper(core, seat); // its agent is gone: what it left in the vault is looked at now
  return mine;
}

/** A pane split from `root` for the seat, recorded on it with its terminal, from a snapshot. */
export async function splitSeat(core: Core, seat: Seat, root: string, label: string, opts?: { cwd: string; env: Record<string, string> }): Promise<string> {
  const paneId = await core.deps.herdr.splitPane(root, opts);
  crashPoint('pane.split');
  const seen = await core.snapshot();
  core.deps.repo.updateSeat(seat.id, { paneId, terminalId: seen?.find(p => p.paneId === paneId)?.terminalId ?? null });
  await quietly(core, seat.ticket, 'pane.rename', () => core.deps.herdr.renamePane(paneId, label));
  return paneId;
}

/**
 * Starts a queued seat: recorded `starting`, its directories made (`prepareSeat`), and its agent in a pane
 * split from the root pane of the ticket's first worktree (`splitSeat`). A judge's seat first has the
 * worktrees' trees taken and kept (`seatedOn`): inside the queue, since they must be on disk before any
 * agent of the seat exists, and a real seat's launch reads the worktrees in the queue anyway (its
 * agent-file look, seat-launch.ts). drover's fake agent is typed its command line, and the seat is
 * `working`. A real agent is launched by `startRealSeat`, and the seat stays `starting` until its
 * input box shows. Any failure ends the seat `failed`, its pane closed.
 */
async function startSeat(core: Core, ticket: Ticket, seat: Seat, panes: PaneInfo[]): Promise<void> {
  const { repo, herdr, clock } = core.deps;
  seatTo(repo, seat.id, 'starting', { startedAt: clock.now() });
  try {
    const first = orderedWorktrees(repo, ticket)[0];
    if (!first || !present(first, panes)) throw new Error(`ticket ${ticket.key} has no worktree to start the ${seat.role} in`);
    const dir = seatDir(ticket.key, seat.id);
    prepareSeat(seat.id, dir);
    writeWorktreeList(repo, ticket); // what its `context` names
    if (seat.role === 'judge') { // what it judges; without it no agent is started
      const trees = await treesNow(core, ticket, repo.getRun(seat.runId)!);
      keepFile(join(seatCtl(seat.id), 'trees.json'), trees ?? '');
      if (trees === null) throw new Error('the worktrees could not be read to seat the judge on');
    }
    if (seat.role === 'keeper') { // the vault is looked at now, not when the ticket started; one that is not ready ends the seat for good
      const why = await beforeKeeper(core, repo.getSeat(seat.id)!);
      if (why !== null) return await endSeat(core, repo.getSeat(seat.id)!, 'failed', why, panes, false);
    }
    const root = rootPane(core, ticket, panes);
    if (!fakeRun(ticket, seat.persona)) return await startRealSeat(core, ticket, repo.getRun(seat.runId)!, repo.getSeat(seat.id)!, root);
    await herdr.runInPane(await splitSeat(core, seat, root, seatLabel(ticket.key, repo.getRun(seat.runId)!.stageId, seat.role, seat.persona)), core.deps.fakeAgentCommand(dir, seatCtl(seat.id)));
    seatTo(repo, seat.id, 'working');
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'seat.start', reason: `${seat.role} ${seat.persona} try ${seat.try}` });
  } catch (e) {
    await endSeat(core, repo.getSeat(seat.id)!, 'failed', message(e));
  }
}

/**
 * The seat's `done` (daemon/seats.ts). Only a `working` seat has one. Its role's vetter reads what it
 * wrote first and may refuse, which changes nothing; what the vetter returns is kept where no agent can
 * write (`keptOf`). Then the seat ends `done` and its pane is closed. A role without a vetter has no
 * `done`: nothing a seat wrote is taken unchecked.
 */
export async function seatDone(core: Core, seatId: number, summary: string): Promise<void> {
  const seat = core.deps.repo.getSeat(seatId);
  if (seat?.state !== 'working') throw new EngineError('no_active_seat', 'no working seat matches this done');
  const vet = vetters[seat.role];
  if (!vet) throw new EngineError('no_vetter', `drover cannot check what a ${seat.role} seat wrote, so its done is not taken`);
  keepFile(keptFile(seat.id), vet(core, core.ticket(seat.ticket), seat));
  await endSeat(core, seat, 'done', summary);
}

/**
 * After every queued operation (schedule.ts), from the store and one snapshot, never the log:
 * - the panes ended seats still name are closed;
 * - a seat that has not ended ends `cancelled` when its ticket is cancelled, done or failed or its run
 *   is no longer open; one that started ends `timed_out` after its time (a reviewer the stage's
 *   `timeout`, a judge `JUDGE_TIMEOUT_MS`), or `interrupted` when its pane is gone or its agent exited, or, when its agent
 *   stopped on its plan's limit, `limited` (`seatLimited`, limits.ts: no retry is used, and its ticket waits);
 * - queued seats start, lowest id first, each while its ticket is active and under its token budget and
 *   its project has an agent slot (`agentsLive`; a judge does not count the run it judges, which is
 *   `checking` while its judge is wanted: it takes that run's slot, and so does a reviewer of a stage's own panel, stage-panel.ts), and its agent's kind is not held for a plan limit (limits.ts). A ticket at its budget with no
 *   open ask raises the budget ask (`raiseBudget`): its approval lets the next pass start them. A
 *   successor queued by a failed start waits for the next pass;
 * - each live run without proof, of an active ticket, whose seats of its present round have all ended
 *   is handed to the settler of each role among them. A settler that throws fails the run, and so
 *   does a role without a settler: its seats are never passed over.
 * A seat or run that cannot be looked at (a throw) stops none of the others; the first such error is
 * thrown once the pass is through, which `schedule` logs once while it lasts.
 */
export async function seatsPass(core: Core): Promise<void> {
  const { repo } = core.deps;
  const errors: unknown[] = [];
  const each = async <T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> => {
    for (const item of items) await fn(item).catch(e => void errors.push(e));
  };
  const live = repo.liveSeats();
  const left = repo.seatsWithPane();
  if (live.length || left.length) {
    let panes = await core.snapshot();
    await each(left, async seat => {
      if (await closeSeatPane(core, seat, panes)) panes = await core.snapshot();
      // A pane that cannot be closed (herdr refuses, or cannot be read) does not hold the vault's work for good.
      else if (seat.role === 'keeper' && repo.getSeat(seat.id)!.paneId !== null && core.deps.clock.now() - (seat.endedAt ?? 0) >= KEEPER_CLOSE_MS && afterKeeper(core, seat)) {
        repo.log({ ticket: seat.ticket, actor: 'daemon', action: 'vault.pane_open', reason: `seat ${seat.id}: pane ${seat.paneId} could not be closed; the vault's work goes on` });
      }
    });
    await each(live, async seat => {
      const why = endsWhy(core, seat, panes) ?? (await agentGone(core, seat, panes));
      // Its record says its agent stopped on a limit: it ends `limited` now, not when its time is up (an agent stays at its box after a limit).
      if (!why && seat.state === 'working' && seatMarked(core, seat) && (await seatLimited(core, seat)) && seat.paneId !== null) panes = await core.snapshot();
      if (!why) return;
      // A seat about to end for its time or its pane may be one whose agent stopped on its plan's limit: that ends it `limited` instead (limits.ts).
      if ((why[0] !== 'timed_out' && why[0] !== 'interrupted') || !(await seatLimited(core, seat))) await endSeat(core, seat, ...why, panes);
      if (seat.paneId !== null) panes = await core.snapshot(); // what is left decides whether the next one is a workspace's last pane
    });
    await each(repo.liveSeats().filter(s => s.state === 'queued'), async seat => {
      const ticket = core.ticket(seat.ticket);
      if (ticket.state !== 'active') return;
      if (seat.role === 'keeper') { // it never raises the budget ask and never waits on a held kind: either would hold its ticket
        const why = refuseKeeper(core, seat);
        if (why !== null) return endSeat(core, seat, 'failed', why, panes, false);
        if (keeperBusy(core, seat)) return; // one Keeper in a vault at a time
      }
      if (overBudget(repo, ticket)) {
        if (!hasOpenAsk(repo, ticket.key)) await raiseBudget(core, ticket.key);
        return;
      }
      // A judge, and a reviewer of a stage's own panel, sit on a persona's run that is `checking` while they are wanted: they take its slot.
      const own = seat.role === 'judge' || (seat.role === 'reviewer' && ticket.config!.stages.find(s => s.id === repo.getRun(seat.runId)?.stageId)?.panel !== undefined);
      if (!panes || heldFor(core, ticket, seat.persona) !== null || agentsLive(repo, ticket.project, own ? seat.runId : undefined) >= ticket.config!.limits.maxAgents) return;
      await startSeat(core, ticket, seat, panes);
    });
  }
  await each(repo.liveRuns(), async run => {
    if (run.proof !== null) return;
    const seats = repo.seatsForRun(run.id).filter(s => s.round === run.round);
    if (!seats.length || seats.some(s => s.state !== 'ended')) return;
    for (const role of new Set(seats.map(s => s.role))) {
      const ticket = core.ticket(run.ticket);
      const now = repo.getRun(run.id)!;
      if (ticket.state !== 'active' || now.proof !== null) return;
      try {
        const settler = settlers[role];
        if (!settler) throw new Error(`no settler is registered for ${role} seats: their stage cannot go on`);
        await settler(core, now);
      } catch (e) {
        core.failRun(ticket, now, e);
      }
    }
  });
  if (errors.length) throw errors[0];
}

/** At the daemon's start (recovery.ts): no seat at work survives a daemon restart; each ends `interrupted`, which queues its retry. Queued ones stay. */
export async function reconcileSeats(core: Core, panes: PaneInfo[]): Promise<void> {
  for (const seat of core.deps.repo.liveSeats()) if (seat.state !== 'queued') await endSeat(core, seat, 'interrupted', 'the daemon restarted', panes);
}
