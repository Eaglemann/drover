import type { Stage, StageRun, Ticket } from '../types';
import type { Core } from './core';
import { startScript } from './scripts';

/*
 * A stage run with no persona that is no human's stage: a script-only stage, a panel (Task 7), the watch
 * (Task 5). It has no pane, so nothing about it is read from herdr: it is never interrupted or started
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
  if (stage.owners !== undefined) throw new Error('panels arrive with Task 7');
  if (stage.id === 'watch') throw new Error('watch arrives with Task 5');
  return startScript(core, ticket, run, stage);
}
