import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PaneInfo } from '../herdr/driver';
import type { Repo } from '../store/repo';
import type { StageRun, Ticket, Worktree } from '../types';
import type { Core } from './core';

/*
 * What in herdr is a ticket's own. herdr hands ids out again after a restart (see src/herdr/real.ts),
 * so a recorded pane or workspace id proves nothing by itself: a pane is the ticket's only while the
 * snapshot shows it in a workspace recorded for one of the ticket's worktrees, and that workspace is
 * open for the recorded checkout. Anything else is treated as gone: never closed, never prompted,
 * never split, never removed.
 */

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** Whether two spellings name the same place on disk (herdr does not spell a path one way). */
export const samePath = (a: string, b: string): boolean => a === b || real(a) === real(b);

/** Whether the pane sits in the worktree's workspace, open for its checkout (when the driver can tell which). */
const inWorktree = (pane: PaneInfo, wt: Worktree): boolean =>
  pane.workspaceId === wt.workspaceId && (pane.workspacePath === undefined || samePath(pane.workspacePath, wt.path));

/** A worktree is present only while herdr has a pane in its workspace and that workspace is open for its path. */
export const present = (wt: Worktree, panes: PaneInfo[]): boolean => panes.some(p => inWorktree(p, wt));

/** The panes of the worktree's workspace, as the snapshot shows them. */
export const panesOf = (wt: Worktree, panes: PaneInfo[]): PaneInfo[] => panes.filter(p => inWorktree(p, wt));

/**
 * The pane, when the snapshot shows it as the ticket's own; undefined when it is gone, or when its id
 * now names a pane somewhere else, which is logged once per pane while the engine runs (`pane.foreign`;
 * `said` is the engine's record of `<ticket> <paneId>` already logged).
 */
export function ours(repo: Repo, said: Set<string>, ticketKey: string, paneId: string | null, panes: PaneInfo[]): PaneInfo | undefined {
  const pane = paneId === null ? undefined : panes.find(p => p.paneId === paneId);
  if (!pane) return undefined;
  if (repo.worktreesFor(ticketKey).some(wt => inWorktree(pane, wt))) return pane;
  const key = `${ticketKey} ${pane.paneId}`;
  if (!said.has(key)) {
    said.add(key);
    repo.log({ ticket: ticketKey, actor: 'daemon', action: 'pane.foreign', reason: pane.paneId });
  }
  return undefined;
}

/**
 * The run's pane as `panes` shows it, while it is the ticket's own and on the terminal first seen for
 * the run, stored as its `terminalId`: herdr brings panes back under their ids after a restart, on new
 * terminals, with whatever ran in them gone, also while the daemon is down. Undefined when the pane is
 * gone in that sense.
 */
export function runPaneOf(core: Core, ticket: Ticket, run: StageRun, panes: PaneInfo[]): PaneInfo | undefined {
  const { repo } = core.deps;
  const pane = ours(repo, core.foreign, ticket.key, run.paneId, panes);
  if (!pane || pane.terminalId === undefined) return pane;
  const first = repo.getRun(run.id)!.terminalId; // the caller's copy of the run may predate the first sighting
  if (first === null) repo.updateRun(run.id, { terminalId: pane.terminalId });
  return first === null || first === pane.terminalId ? pane : undefined;
}
