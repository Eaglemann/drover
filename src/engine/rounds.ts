import type { Stage, StageRun, Ticket } from '../types';
import { insertAsk, STOP_OPTIONS } from './asks';
import { normalise } from './check';
import { PaneGone } from './control';
import type { Core } from './core';
import { note } from './folder';
import { DIFF_SENTENCE, editsCode, type KeepCause, keepRound, roundDiff } from './kept';
import { sendPrompt } from './pending';
import { interrupt } from './recovery';
import { runTo, ticketTo } from './transitions';

/**
 * The run stays open with its pane (one that was past its agent's report is `working` again, a
 * `starting` one stays `starting`); the human chooses what follows (see asks.ts). The stop is counted,
 * with its cause, in the same transaction as the state change and before the ask is stored, so
 * recovery can tell a stop whose ask was never stored.
 */
export function stopStage(core: Core, ticket: Ticket, run: StageRun, stage: Stage, cause: string, body: string): void {
  const { repo } = core.deps;
  core.dropTimers(run.id);
  repo.atomically(() => {
    repo.countStop(run.id, cause);
    if (run.state === 'checking') runTo(repo, run.id, 'working', { proof: null }); // a `starting` run stays so until its launch prompt is sent
    ticketTo(repo, ticket.key, 'waiting_human');
  });
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'stage.stop', reason: cause });
  insertAsk(core, {
    ticket: ticket.key, runId: run.id, type: 'choice', title: `${stage.id} stopped: ${cause}`, body, options: [...STOP_OPTIONS],
    kind: 'stopped_stage', subject: null,
  }, 'daemon');
}

/**
 * A round of a run past its agent's report (`checking`) that did not hold: its check failed, or its
 * judge found the goal not met (`cause`; `trees`: those a failed check ran on). The round is kept first (kept.ts). The same `key` and output
 * as the last failed round stops for no progress, and so do, for a run whose persona edits code, the
 * same trees as the round kept before it, whatever the output; at `maxAttempts` it stops for rounds;
 * otherwise the output goes to a note, `text` names it to the same pane, with the note of what changed
 * since the round kept before (`roundDiff`), and a new round starts. A pane gone by then interrupts the run, as `review` would,
 * in the round it was in: the new one never started. A prompt herdr refuses because the agent is
 * blocked waits, and is sent once the pane is no longer shown `blocked` (pending.ts).
 */
export async function failedRound(
  core: Core, ticket: Ticket, run: StageRun, stage: Stage, f: { key: string; output: string; name: string; cause: KeepCause; trees?: string | null; text(file: string): string },
): Promise<void> {
  const { repo } = core.deps;
  const output = `${f.key}\n${normalise(f.output)}`;
  repo.updateRun(run.id, { lastOutput: output });
  const kept = await keepRound(core, ticket, run, f.cause, f.trees);
  if (output === run.lastOutput || (kept?.same && editsCode(ticket, run))) return stopStage(core, ticket, run, stage, 'no progress', f.output);
  if (run.round >= stage.maxAttempts) return stopStage(core, ticket, run, stage, 'rounds used up', f.output);
  const diff = kept ? await roundDiff(core, ticket, run) : null; // a round that was not kept has no diff of its own
  runTo(repo, run.id, 'working', { round: run.round + 1, proof: null });
  core.startTimer(run.id, f.output);
  try {
    await sendPrompt(core, ticket, run, { kind: 'check', text: `${f.text(note(ticket.key, run.n, f.name, f.output))}${diff === null ? '' : DIFF_SENTENCE(diff)}` });
  } catch (e) {
    if (e instanceof PaneGone) {
      repo.updateRun(run.id, { round: run.round }); // the new round never reached an agent
      return interrupt(core, ticket, repo.getRun(run.id)!, false, 'running');
    }
    core.failRun(ticket, run, e);
  }
}
