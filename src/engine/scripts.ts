import { rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { BUN_OPTIONS, ctlDir, quote } from '../agents/channel';
import { ticketDir } from '../paths';
import type { Ask, Stage, StageRun, Ticket, TicketKind } from '../types';
import { afterCommit } from './after';
import { applyGateAnswer, holdAtGate, insertAsk, logApplied, unappliedGate } from './asks';
import { CHECK_PGID } from './check';
import { cancel } from './control';
import type { Core } from './core';
import { keepFile, note, readKept, runPath } from './folder';
import { type CheckOutcome, type CheckStep, runCheckSteps } from './loop';
import { isOwnerless } from './ownerless';
import { park, slotFree } from './schedule';
import { finishStage } from './stage-diff';
import { runTo, ticketTo } from './transitions';
import { orderedWorktrees } from './worktrees';

/*
 * A stage's `script`: a file of the project, run by the daemon as a `check` is (check.ts: `sh -c`, the
 * KEEP_ENV variables only, its own process group, the stage's timeout, outside every sandbox). What
 * runs is the copy taken when the ticket started, written to `<ticket>/scripts/`, which no agent can
 * write. It is given the path of a context file (`ScriptContext`) and judged by its exit code alone.
 *
 * `<ticket>/scripts/<NN-stage>.state` holds `started` from right before the command and `ok` once it
 * exited 0. A script found `started` with nothing in flight (the daemon stopped, or the ticket was
 * paused, while it ran) may or may not have finished: it is never run again without the human.
 */

export interface ScriptContext {
  ticket: { key: string; title: string; kind: TicketKind }; stage: string; ticketDir: string;
  worktrees: { repo: string; path: string; branch: string }[]; prs: { repo: string; url: string; number: number; state: string }[];
}

export const SCRIPT_OPTIONS = ['run again', 'cancel'] as const;
export const SCRIPT_UNSURE_OPTIONS = ['run again', 'it finished', 'cancel'] as const;

const STARTED = 'started';
const OK = 'ok';
const file = (ticket: Ticket, run: StageRun, ext: string): string =>
  join(ticketDir(ticket.key), 'scripts', `${basename(runPath(ticket.key, run.n, run.stageId))}.${ext}`);

/** Whether the run's script already exited 0: it is not run again. */
export const scriptDone = (ticket: Ticket, run: StageRun): boolean => readKept(file(ticket, run, 'state')) === OK;

/** Writes the run's copy of the script and its context file, and returns the command that runs it: in the first worktree, else in the ticket folder. */
export function scriptStep(core: Core, ticket: Ticket, run: StageRun, stage: Stage): CheckStep {
  const { repo } = core.deps;
  const worktrees = orderedWorktrees(repo, ticket);
  const context: ScriptContext = {
    ticket: { key: ticket.key, title: ticket.title, kind: ticket.kind }, stage: stage.id, ticketDir: ticketDir(ticket.key),
    worktrees: worktrees.map(w => ({ repo: w.repo, path: w.path, branch: w.branch })),
    prs: repo.prsFor(ticket.key).flatMap(p => (p.url === null || p.number === null ? [] : [{ repo: p.repo, url: p.url, number: p.number, state: p.state }])),
  };
  const [copy, ctx] = [file(ticket, run, 'ts'), file(ticket, run, 'context.json')];
  keepFile(copy, ticket.config!.prompts[stage.script!]!);
  keepFile(ctx, `${JSON.stringify(context, null, 2)}\n`);
  // `--no-install`: an import that is not there is an error, never fetched from the network.
  const command = `${quote(process.execPath)} ${BUN_OPTIONS} --no-install ${quote(copy)} ${quote(ctx)}`;
  return { repo: '@script', cwd: worktrees[0]?.path ?? ticketDir(ticket.key), command, setup: null };
}

/**
 * A script-only run: no pane and no agent. A new run goes `starting`, `working`, `checking` in one
 * step. With `gate: human` it is held at its gate first, and the script runs only once the human
 * approved (the approval comes to `afterCommit`); without one the script runs now, and its exit 0
 * passes the run as verified. Also how such a run is entered again (ownerless.ts): the state file
 * decides. Whatever throws fails the run.
 */
export async function startScript(core: Core, ticket: Ticket, run: StageRun, stage: Stage): Promise<void> {
  const { repo } = core.deps;
  try {
    if (run.state === 'starting') {
      repo.atomically(() => {
        runTo(repo, run.id, 'working');
        runTo(repo, run.id, 'checking');
      });
    }
    if (stage.gate === 'human') return holdAtGate(core, ticket, run, stage, 'reported', `${stage.script} has not run yet: it runs once you approve.`);
    await afterCommit(core, ticket, run, stage, 'verified', '', 'daemon');
  } catch (e) {
    core.failRun(ticket, run, e);
  }
}

/**
 * Runs the stage's script for the run, outside the queue, then `then` (the pass). Nothing starts while
 * one is in flight, nor when one was started and never seen to end (`scriptUnsure`). `then` runs where
 * a thrown error would only be printed (commands.ts `startJob`): it fails the run instead.
 */
export function runScript(core: Core, ticket: Ticket, run: StageRun, stage: Stage, then: () => Promise<void>): void {
  if (core.hasCheck(run.id) || scriptUnsure(core, ticket, run)) return;
  const step = scriptStep(core, ticket, run, stage);
  keepFile(file(ticket, run, 'state'), STARTED);
  core.deps.repo.log({ ticket: ticket.key, actor: 'daemon', action: 'script.start', reason: `${stage.id}: ${stage.script}` });
  const running = runCheckSteps(core.deps.runCheck, [step], stage.timeoutMin * 60_000, join(ctlDir(run.id), CHECK_PGID));
  core.startJob(run.id, running, outcome => applyScript(core, run.id, stage, outcome, then));
}

/**
 * A finished script, applied inside the queue. Discarded when it was killed, or its run ended, or its
 * ticket is no longer active: its state file still says `started`, and the next entry asks. Exit 0:
 * `ok` is kept and the stage goes on. Any other exit, a timeout, or a worktree that is no longer a
 * folder of its own (nothing was run): the ticket waits on the human with one ask; the output is in a note.
 */
async function applyScript(core: Core, runId: number, stage: Stage, outcome: CheckOutcome | null, then: () => Promise<void>): Promise<void> {
  const { repo } = core.deps;
  const run = repo.getRun(runId)!;
  const ticket = core.ticket(run.ticket);
  if (!outcome || (run.state !== 'checking' && run.state !== 'waiting_gate') || ticket.state !== 'active') {
    return repo.log({ ticket: ticket.key, actor: 'daemon', action: 'script.discard', reason: `script of run ${run.id}${outcome ? '' : ' (killed)'}: run is ${run.state}, ticket is ${ticket.state}` });
  }
  try {
    const output = outcome.gone !== undefined ? 'the folder the script runs in is no longer a folder of its own (it is a link, a file, or gone): the script was not run'
      : outcome.failure ? outcome.failure.output : null;
    if (output === null) {
      keepFile(file(ticket, run, 'state'), OK);
      repo.log({ ticket: ticket.key, actor: 'daemon', action: 'script.pass', reason: `${stage.id}: ${stage.script}` });
      return await then();
    }
    const how = output.endsWith('[check timed out]') ? 'timed out' : 'failed'; // the runner's last line at its time limit (check.ts)
    const body = `${how}; its output is in ${note(ticket.key, run.n, 'script-output', output)}`;
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'script.fail', reason: `${stage.id}: ${how}` });
    ask(core, ticket, run, `${stage.id}: script failed`, body, SCRIPT_OPTIONS);
  } catch (e) {
    core.failRun(ticket, run, e);
    const gate = unappliedGate(repo, run); // a gate's answer is over all the same, recorded once (as `pass` in stage-diff.ts)
    if (gate) logApplied(repo, gate);
  }
}

function ask(core: Core, ticket: Ticket, run: StageRun, title: string, body: string, options: readonly string[]): void {
  const { repo } = core.deps;
  repo.atomically(() => {
    ticketTo(repo, ticket.key, 'waiting_human');
    insertAsk(core, { ticket: ticket.key, runId: run.id, type: 'choice', title, body, options: [...options], kind: 'script', subject: null }, 'daemon');
  });
}

/**
 * Whether the run's script was started and never seen to end, with nothing of the run in flight in this
 * engine: the human is asked, once, and the script is not run again. From recovery (`settle`) and from
 * every entry of the script (`runScript`); the caller has made sure the ticket has no open ask.
 */
export function scriptUnsure(core: Core, ticket: Ticket, run: StageRun): boolean {
  if (core.hasCheck(run.id) || readKept(file(ticket, run, 'state')) !== STARTED) return false;
  const stage = core.stage(ticket, run.stageId);
  const body = `${stage.script} was started and then stopped being watched (the daemon stopped, or the ticket was paused or had to wait). "run again" runs it from the start, "it finished" goes on as after exit 0.`;
  ask(core, ticket, run, `${stage.id}: its script was started and not seen to end`, body, SCRIPT_UNSURE_OPTIONS);
  return true;
}

/**
 * The answer to a script ask, from `answer` or from recovery: `cancel` cancels; `run again` forgets the
 * state file and `it finished` writes `ok` there, and the stage is entered again where it was: through
 * the gate's answer it was carrying out, else a script-only run through `startScript` (once its ticket
 * has a slot: it waits queued for one, and the scheduler enters it), any other through `finishStage`,
 * which commits nothing twice and comes back to the script. The ask is marked applied with the first
 * state write.
 */
export async function answerScript(core: Core, ticket: Ticket, run: StageRun, stage: Stage, answered: Ask): Promise<void> {
  if (answered.answer === 'cancel') return cancel(core, ticket, answered);
  const { repo } = core.deps;
  if (answered.answer === 'it finished') keepFile(file(ticket, run, 'state'), OK);
  else rmSync(file(ticket, run, 'state'), { force: true });
  const gate = unappliedGate(repo, run);
  const alone = !gate && isOwnerless(run, stage);
  if (alone && !slotFree(repo, ticket, false)) {
    logApplied(repo, answered);
    return park(repo, ticket.key);
  }
  repo.atomically(() => {
    ticketTo(repo, ticket.key, 'active');
    logApplied(repo, answered);
  });
  if (gate) return applyGateAnswer(core, ticket, run, stage, gate);
  if (alone) return startScript(core, ticket, run, stage);
  return finishStage(core, ticket, run, stage, run.proof ?? 'reported', run.summary ?? '', stage.gate === 'human' ? 'human' : `persona:${run.persona}`);
}
