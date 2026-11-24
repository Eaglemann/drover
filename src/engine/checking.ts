import { cliPath } from '../agents/channel';
import type { AgentStatus } from '../herdr/driver';
import type { Stage, StageRun, Ticket } from '../types';
import { rootGone } from './commands';
import type { Core } from './core';
import { type CheckOutcome, checkSteps } from './loop';
import { judging, conditionMet } from './judging';
import { failedRound } from './rounds';
import { checkedTrees, forgetClose, forgetStale } from './stage-diff';
import { forgetPanel, paneled } from './stage-panel';
import { runTo } from './transitions';
import { pointerChanged } from './worktrees';

export const CHECK_WAIT_MS = 60_000;

const waits = new WeakMap<Core, Map<number, number>>(); // per engine: run id -> when it began waiting for its agent to stop working
const waitsOf = (core: Core): Map<number, number> => waits.get(core) ?? waits.set(core, new Map()).get(core)!;

/** The run's check wait is over, or the run is dropped (`Core.dropTimers`). */
export const forgetCheckWait = (core: Core, runId: number): void => void waits.get(core)?.delete(runId);

/**
 * The agent reported pass: the run is `checking` until it passes, waits at its gate or goes back to
 * work. Without a check the report stands and the stage's diff is checked. With one the run waits
 * for its check (see `considerCheck`).
 */
export async function afterReportedPass(core: Core, ticket: Ticket, run: StageRun, stage: Stage, summary: string): Promise<void> {
  const { repo, clock } = core.deps;
  forgetClose(core, run.id); // a pane meant to go for an earlier pass's commit is not meant to go for this one
  forgetStale(ticket, run); // nor is a stale re-check of an earlier pass counted towards this one's stop
  forgetPanel(ticket, run); // nor the panel of an earlier report, and the changes around it (stage-panel.ts)
  runTo(repo, run.id, 'checking', { summary, proof: null, limited: 0 });
  if (!stage.check) return conditionMet(core, ticket, run, stage, 'reported', summary);
  waitsOf(core).set(run.id, clock.now());
  const panes = await core.snapshot();
  await considerCheck(core, ticket, repo.getRun(run.id)!, stage, panes ? core.runPane(ticket, run, panes)?.status : 'working');
}

/**
 * Starts the check of a `checking` run once herdr no longer shows its agent as working (status
 * 'working' also stands for herdr being unreadable), or after CHECK_WAIT_MS regardless, since
 * herdr's state is only a hint. One check per run at a time; the commands run outside the queue.
 * A check whose repos were all pruned has nothing to run: the stage's condition holds as reported.
 * A run that has its proof is past its check (or has none): its diff is checked (stage-diff.ts).
 * While the stage's own panel reads (stage-panel.ts) nothing is evaluated: the run has no proof then, and its check is not run again for that.
 */
export async function considerCheck(core: Core, ticket: Ticket, run: StageRun, stage: Stage, status: AgentStatus | undefined): Promise<void> {
  const { repo, clock } = core.deps;
  if (core.hasCheck(run.id) || judging(core, run) || paneled(core, run, stage)) return;
  const moved = await pointerChanged(core.deps, ticket); // an agent-made `.git` in a worktree: nothing more runs (worktrees.ts)
  if (moved !== null) return core.failRun(ticket, run, new Error(moved));
  if (!stage.check || run.proof) return conditionMet(core, ticket, run, stage, run.proof ?? 'reported', run.summary ?? '');
  const steps = checkSteps(repo, ticket, stage);
  if (!steps.length) {
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'check.skip', reason: 'no worktree for any checked repo' });
    forgetCheckWait(core, run.id);
    return conditionMet(core, ticket, run, stage, 'reported', run.summary ?? '');
  }
  const since = waitsOf(core).get(run.id) ?? clock.now();
  waitsOf(core).set(run.id, since);
  if (status === 'working') {
    if (clock.now() - since < CHECK_WAIT_MS) return;
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'check.forced', reason: `agent still shown working after ${CHECK_WAIT_MS / 1000} s` });
  }
  core.startCheck(run.id, steps, stage.timeoutMin * 60_000, outcome => applyCheck(core, run.id, run.round, outcome), checkedTrees(core, ticket, run));
}

/**
 * A finished check of `round`, applied inside the queue; it frees the run's check slot either way.
 * Discarded when it was killed (`outcome` null: what it reports is the kill, not the code), or the
 * run is no longer `checking` in that round, or the ticket no longer active; the next review
 * starts a fresh check if one is still wanted. If applying throws, the run fails.
 */
async function applyCheck(core: Core, runId: number, round: number, outcome: CheckOutcome | null): Promise<void> {
  const { repo } = core.deps;
  forgetCheckWait(core, runId);
  const run = repo.getRun(runId)!;
  const ticket = core.ticket(run.ticket);
  if (!outcome || run.state !== 'checking' || run.round !== round || ticket.state !== 'active') {
    const reason = `check of run ${run.id} round ${round}${outcome ? '' : ' (killed)'}: run is ${run.state} in round ${run.round}, ticket is ${ticket.state}`;
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'check.discard', reason });
    return;
  }
  try {
    await checkOutcome(core, ticket, run, outcome);
  } catch (e) {
    core.failRun(ticket, run, e);
  }
}

/**
 * All pass: the stage's condition holds as verified and its diff is checked (stage-diff.ts). A
 * failure sends the agent back for another round, or stops the stage (`failedRound` in rounds.ts).
 */
async function checkOutcome(core: Core, ticket: Ticket, run: StageRun, outcome: CheckOutcome): Promise<void> {
  const { repo } = core.deps;
  const stage = core.stage(ticket, run.stageId);
  if (outcome.gone !== undefined) return rootGone(core, ticket, run, outcome.gone);
  for (const wt of repo.worktreesFor(ticket.key)) if (outcome.setUp.includes(wt.repo)) repo.upsertWorktree({ ...wt, setupDone: true });
  for (const name of outcome.passed) repo.log({ ticket: ticket.key, actor: 'daemon', action: 'check.pass', reason: name });
  const { failure } = outcome;
  if (!failure) return conditionMet(core, ticket, run, stage, 'verified', run.summary ?? '', outcome.trees);
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'check.fail', reason: failure.repo });
  return failedRound(core, ticket, run, stage, {
    key: failure.repo, output: failure.output, name: 'check-output', cause: 'check', trees: outcome.trees,
    text: file => `The check failed in ${failure.repo}. Its output is in ${file}. Fix it, then run ${cliPath(run.id)} done again.`,
  });
}
