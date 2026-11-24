import type { Stage, StageRun, Ticket } from '../types';
import type { Core } from './core';
import { startPanel } from './panel';
import { startRemember } from './remember';
import { startScript } from './scripts';
import { startWatch } from './watch';

/*
 * A stage run with no persona that is no human's stage: a script-only stage, a panel (panel.ts), the watch
 * (watch.ts), the vault's keeping (remember.ts). It has no pane, so nothing about it is read from herdr: it is never interrupted or started
 * again for lack of one (recovery.ts, control.ts `resume`).
 */

/** Whether the run has no persona and is no human's stage: a script's, a panel's, the watch's. */
export const isOwnerless = (run: StageRun, stage: Stage): boolean => run.persona === null && stage.owner !== 'human';

/** Whether the stage starts agents: a persona owner, or a panel (`owners`), which waits for a ticket slot as an agent stage does (its seats then queue for agent slots). */
export const needsAgent = (stage: Stage): boolean => stage.owners !== undefined || (stage.owner !== undefined && stage.owner !== 'human');

/**
 * Starts the run of a stage without an owner. Also how an open one is entered again (a restarted daemon,
 * a resume): called for a run that exists, each kind goes on from what the store and the ticket folder
 * say, on the same run.
 */
export async function startOwnerless(core: Core, ticket: Ticket, run: StageRun, stage: Stage): Promise<void> {
  if (stage.owners !== undefined) return startPanel(core, ticket, run, stage);
  if (stage.id === 'watch') return startWatch(core, ticket, run, stage);
  if (stage.keeper !== undefined) return startRemember(core, ticket, run, stage);
  return startScript(core, ticket, run, stage);
}
