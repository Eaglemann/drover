import type { Actor, Ask, Proof, Stage, StageRun, Ticket } from '../types';
import type { Core } from './core';
import { isOwnerless } from './ownerless';
import { runScript, scriptDone } from './scripts';

/**
 * After a stage's gate and commit (stage-diff.ts `pass`; for a script-only stage after its gate, or from `startScript`): the stage's script when it has one, then the
 * pass, with the proof the run had. A script that already exited 0 for the run is not run again
 * (scripts.ts); one that fails leaves the run as it is and asks the human.
 */
export async function afterCommit(core: Core, ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string, actor: Actor, answered?: Ask): Promise<void> {
  // A script-only run has nothing but its script to show: its exit 0 is the proof (after its gate, when it has one).
  const pass = () => (isOwnerless(run, stage) && stage.script !== undefined
    ? core.passRun(ticket, run, stage, 'verified', `script ${stage.script} succeeded`, actor, answered)
    : core.passRun(ticket, run, stage, proof, summary, actor, answered));
  if (stage.script === undefined || scriptDone(ticket, run)) return pass();
  runScript(core, ticket, run, stage, pass);
}
