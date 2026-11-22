import type { Actor, Ask, Proof, Stage, StageRun, Ticket } from '../types';
import type { Core } from './core';
import { runScript, scriptDone } from './scripts';

/**
 * After a stage's gate and commit (stage-diff.ts `pass`): the stage's script when it has one, then the
 * pass, with the proof the run had. A script that already exited 0 for the run is not run again
 * (scripts.ts); one that fails leaves the run as it is and asks the human.
 */
export async function afterCommit(core: Core, ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string, actor: Actor, answered?: Ask): Promise<void> {
  const pass = () => core.passRun(ticket, run, stage, proof, summary, actor, answered);
  if (stage.script === undefined || scriptDone(ticket, run)) return pass();
  runScript(core, ticket, run, stage, pass);
}
