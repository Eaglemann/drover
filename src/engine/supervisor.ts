/**
 * Supervisor turns (spec section 11, "Supervisor"). Each eligible ask gets a turn: a fresh agent of
 * the ticket config's `supervisor` persona, bound to that ask's ticket, in a pane split from the
 * ticket's first worktree, which ends with a proposal or without one (proposals.ts). One turn per
 * project at a time, asks in id order. A turn counts against no slot (spec section 8). It never
 * changes its ask: the human answers it, with or without the proposal.
 *
 * Every live turn is looked at after each queued operation (`supervise`), from the store and one
 * snapshot: it ends when its ask is no longer open, its ticket is taken over, cancelled or done, it
 * ran for `TURN_TIMEOUT_MS`, or its pane is gone (closed, no longer the ticket's own, or on another
 * terminal). A daemon restart ends every live turn (`reconcileTurns`). An ended turn's pane is closed
 * then, or, when herdr could not be read or refused, by a later `supervise` or the ticket's end. An
 * ask gets a second turn only after an interrupted first, so a turn that declined, timed out or
 * failed costs no second agent.
 */
import { prepareTurn, turnCtl, turnDir } from '../agents/channel';
import type { PaneInfo } from '../herdr/driver';
import type { Repo } from '../store/repo';
import type { Ask, AskKind, SupervisorRun, Ticket, TurnOutcome } from '../types';
import { closePane, fakeRun } from './control';
import type { Core } from './core';
import { message } from './errors';
import { writeAskFile } from './folder';
import { ours, present } from './ownership';
import { turnTo } from './transitions';
import { orderedWorktrees, rootPane } from './worktrees';

export const TURN_TIMEOUT_MS = 10 * 60_000;
export const MAX_TURNS_PER_ASK = 2;
export const SUPERVISED_KINDS: AskKind[] = ['agent', 'stopped_stage', 'reject_limit', 'failed'];

/**
 * Whether the ask gets a turn now: an open question or choice of a supervised kind, on a ticket whose
 * config names a supervisor and that is not taken over, with no proposal yet, and no turn yet or one
 * that was interrupted (at most `MAX_TURNS_PER_ASK`). The project's supervisor budget comes with Task 5.
 */
export function eligible(repo: Repo, ask: Ask): boolean {
  if (ask.state !== 'open' || (ask.type !== 'question' && ask.type !== 'choice') || !SUPERVISED_KINDS.includes(ask.kind)) return false;
  const ticket = repo.getTicket(ask.ticket);
  if (!ticket?.config?.supervisor || ticket.takenOver || repo.proposalFor(ask.id)) return false;
  const turns = repo.turnsForAsk(ask.id);
  return turns.length < MAX_TURNS_PER_ASK && turns.every(t => t.outcome === 'interrupted');
}

/** The turn's pane as `panes` shows it, while it is the ticket's own and on the terminal recorded at its start; undefined when gone. */
function turnPane(core: Core, turn: SupervisorRun, panes: PaneInfo[]): PaneInfo | undefined {
  const pane = ours(core.deps.repo, core.foreign, turn.ticket, turn.paneId, panes);
  return pane && (turn.terminalId === null || pane.terminalId === undefined || pane.terminalId === turn.terminalId) ? pane : undefined;
}

/** Why the live turn must end now, or null. Without a snapshot nothing is concluded about its pane. */
function endsWhy(core: Core, turn: SupervisorRun, panes: PaneInfo[] | null): [TurnOutcome, string] | null {
  const { repo, clock } = core.deps;
  const ticket = repo.getTicket(turn.ticket)!;
  if (repo.getAsk(turn.askId)!.state !== 'open') return ['superseded', `ask ${turn.askId} is no longer open`];
  if (ticket.takenOver) return ['superseded', `ticket ${ticket.key} is taken over`];
  if (ticket.state === 'cancelled' || ticket.state === 'done') return ['superseded', `ticket ${ticket.key} is ${ticket.state}`];
  if (clock.now() - turn.startedAt >= TURN_TIMEOUT_MS) return ['timed_out', `no proposal after ${TURN_TIMEOUT_MS / 60_000} minutes`];
  if (panes && !turnPane(core, turn, panes)) return ['interrupted', 'its pane is gone'];
  return null;
}

/**
 * After every queued operation (engine.ts): ends the live turns that must end, then starts, in each
 * project without a live turn, the turn of its eligible ask with the lowest id. Reads the store, never
 * the log; takes a snapshot only when there is a live turn to look at.
 */
export async function supervise(core: Core): Promise<void> {
  const { repo } = core.deps;
  const live = repo.liveTurns();
  const left = repo.turnsWithPane();
  const panes = live.length || left.length ? await core.snapshot() : null;
  for (const turn of left) await closeTurnPane(core, turn, panes);
  for (const turn of live) {
    const why = endsWhy(core, turn, panes);
    if (why) await endTurn(core, turn, ...why, panes);
  }
  const busy = new Set(repo.liveTurns().map(t => t.project));
  for (const ask of repo.openAsks()) {
    const ticket = repo.getTicket(ask.ticket)!;
    if (busy.has(ticket.project) || !eligible(repo, ask)) continue;
    busy.add(ticket.project);
    await startTurn(core, ticket, ask);
  }
}

/**
 * Starts the ask's turn: recorded `starting`, the ask written for it to read (`writeAskFile`), its
 * directories made (`prepareTurn`), and its agent in a pane split from the root pane of the ticket's
 * first worktree, whose terminal is recorded from a snapshot. Nothing else of a stage's launch: no
 * setup, no base record. While herdr cannot be read nothing is recorded (the next operation tries
 * again); any other failure ends the turn `failed` and leaves the ask to the human.
 */
export async function startTurn(core: Core, ticket: Ticket, ask: Ask): Promise<void> {
  const { repo, herdr, clock } = core.deps;
  const panes = await core.snapshot();
  if (!panes) return;
  const persona = ticket.config!.supervisor!;
  const turn = repo.insertTurn({
    project: ticket.project, ticket: ticket.key, askId: ask.id, persona, paneId: null, terminalId: null, state: 'starting',
    outcome: null, transcript: null, tokens: null, cacheTokens: null, startedAt: clock.now(), endedAt: null,
  });
  try {
    if (!fakeRun(ticket, persona)) throw new Error('real supervisor agents arrive with Task 5');
    const first = orderedWorktrees(repo, ticket)[0];
    if (!first || !present(first, panes)) throw new Error(`ticket ${ticket.key} has no worktree to start the supervisor in`);
    writeAskFile(ticket.key, ask);
    const dir = turnDir(ticket.key, turn.id);
    prepareTurn(turn.id, dir);
    const paneId = await herdr.splitPane(rootPane(core, ticket, panes));
    const split = await core.snapshot();
    repo.updateTurn(turn.id, { paneId, terminalId: split?.find(p => p.paneId === paneId)?.terminalId ?? null });
    await herdr.runInPane(paneId, core.deps.fakeAgentCommand(dir, turnCtl(turn.id)));
    turnTo(repo, turn.id, 'working');
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'supervisor.start', reason: `ask ${ask.id}` });
  } catch (e) {
    await endTurn(core, repo.getTurn(turn.id)!, 'failed', message(e));
  }
}

/**
 * Ends the turn with `outcome`, logged with `why`, and closes its pane (`closeTurnPane`, with `panes`,
 * a snapshot the caller has, else one is taken). Its ask is left as it is.
 */
export async function endTurn(core: Core, turn: SupervisorRun, outcome: TurnOutcome, why: string, panes?: PaneInfo[] | null): Promise<void> {
  const { repo, clock } = core.deps;
  turnTo(repo, turn.id, 'ended', { outcome, endedAt: clock.now() });
  repo.log({ ticket: turn.ticket, actor: 'daemon', action: 'supervisor.end', reason: `${outcome}: ${why}` });
  if (turn.paneId === null) return;
  await closeTurnPane(core, turn, panes === undefined ? await core.snapshot() : panes);
}

/**
 * Closes an ended turn's pane while `panes` shows it as the ticket's own on its recorded terminal; then,
 * or when it is gone, the turn names no pane any more. Without a snapshot, or when herdr refused the
 * close, the pane stays recorded and the next `supervise` (or the ticket's end, control.ts) tries again.
 * Returns whether it closed the pane.
 */
export async function closeTurnPane(core: Core, turn: SupervisorRun, panes: PaneInfo[] | null): Promise<boolean> {
  if (turn.paneId === null || !panes) return false;
  const mine = turnPane(core, turn, panes) !== undefined;
  if (mine && !(await closePane(core, turn.ticket, turn.paneId, panes))) return false;
  core.deps.repo.updateTurn(turn.id, { paneId: null });
  return mine;
}

/**
 * At the daemon's start (recovery.ts): no turn survives a daemon restart; each ends `interrupted`. After a
 * herdr reconnect a turn goes on, unless `supervise` finds its pane gone (herdr restarted: another terminal).
 */
export async function reconcileTurns(core: Core, panes: PaneInfo[]): Promise<void> {
  for (const turn of core.deps.repo.liveTurns()) await endTurn(core, turn, 'interrupted', 'the daemon restarted', panes);
}
