import { lstatSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ticketDir } from '../paths';
import { LIVE_RUN_STATES, type Repo } from '../store/repo';
import type { Ask, StageRun, Ticket } from '../types';
import { deliverAll, undeliveredAnswers } from './asks';
import { interrupt } from './recovery'; // a cycle (recovery.ts uses this file): each uses the other's functions only when called
import type { Core } from './core';
import { message } from './errors';
import { readRegular } from './folder';
import { prunePass } from './kept';
import { held, limitsPass } from './limits';
import { isOwnerless, needsAgent, startOwnerless } from './ownerless';
import { agentsLive, panelsOwed, seatsPass } from './seats';
import { closeAwaited } from './stage-diff';
import { ticketTo } from './transitions';
import { watchPass } from './watch';
import { holdForWorktree, missingWorktreeOpen } from './worktree-recovery';
import { createWorktrees } from './worktrees';

/*
 * Per-project limits. A ticket uses a slot while it is `active`; an agent is live while its run has a
 * persona, is starting, working or checking, and its ticket is active, and so is a seat that is starting
 * or at work (`agentsLive`, seats.ts). A ticket that needs a slot
 * and cannot have one is parked in `queued`, its stageId kept. `schedule` continues parked tickets
 * first come, first served (by `queuedSeq`, set each time one is parked), from what the store alone
 * says.
 * Pausing and resuming, or moving, a parked ticket parks it again, at the back of the line, by design.
 */

const pendingFile = (key: string): string => join(ticketDir(key), 'pending-feedback.md');
const PENDING_LIMIT = 8 * 1024 * 1024; // more than a request can carry (channel.ts)

/**
 * Whether the project has room for `ticket` to be active with a live agent; its own slot and agent are not counted.
 * `agent` false: for a ticket whose stage starts no agent (a script-only stage), only the ticket slot is asked for.
 * An agent slot owed to another ticket's panel, whose reviewers all still wait, is not free (`panelsOwed`, seats.ts).
 * A review of someone else's pull request (kind `review`) neither needs a ticket slot nor uses one: only its agents count (spec section 10).
 */
export function slotFree(repo: Repo, ticket: Ticket, agent = true): boolean {
  const { maxActiveTickets, maxAgents } = ticket.config!.limits;
  const others = repo.ticketRows(ticket.project).filter(t => t.state === 'active' && t.key !== ticket.key && t.kind !== 'review').length;
  const own = repo.runsFor(ticket.key).filter(r => LIVE_RUN_STATES.includes(r.state)).at(-1)?.id;
  return (ticket.kind === 'review' || others < maxActiveTickets) && (!agent || agentsLive(repo, ticket.project, own) + panelsOwed(repo, ticket.project, ticket.key) < maxAgents);
}

/** The ticket waits for a slot, at `stageId` when given; its state and its place in line are written together. */
export function park(repo: Repo, key: string, stageId?: string): void {
  repo.atomically(() => {
    ticketTo(repo, key, 'queued');
    repo.queueTicket(key, stageId);
  });
  repo.log({ ticket: key, actor: 'daemon', action: 'ticket.queue', reason: stageId });
}

/**
 * Keeps feedback for `stageId` in the ticket folder until that stage starts. The file's first line,
 * `stage: <id>`, names the stage the feedback is for.
 */
export function keepFeedback(key: string, stageId: string, feedback: string): void {
  writeFileSync(pendingFile(key), `stage: ${stageId}\n${feedback}`);
}

/** A stage that needs an agent and has no slot: the ticket waits at it, its feedback kept (`keepFeedback`). */
export function parkAtStage(repo: Repo, ticket: Ticket, stageId: string, feedback?: string): void {
  if (feedback !== undefined) keepFeedback(ticket.key, stageId, feedback);
  park(repo, ticket.key, stageId);
}

/** An answer whose run cannot work on yet: it is delivered when the ticket gets a slot. */
export function deferAnswer(repo: Repo, ticket: Ticket, ask: Ask): void {
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'ask.defer', reason: String(ask.id) });
  repo.markAsk(ask.id, 'deferred');
  park(repo, ticket.key);
}

/** Removes the pending feedback, whatever is in its place: a directory there does not make this throw. */
export function discardPendingFeedback(key: string): void {
  rmSync(pendingFile(key), { force: true, recursive: true });
}

/**
 * The pending feedback written for `stageId`; a file written for another stage is stale and is
 * deleted, and so is anything there that is not a regular file of at most 8 MiB, which is logged
 * (`feedback.drop`).
 */
export function pendingFeedback(repo: Repo, key: string, stageId: string): string | undefined {
  const text = readRegular(pendingFile(key), PENDING_LIMIT);
  if (text === null && lstatSync(pendingFile(key), { throwIfNoEntry: false })) {
    repo.log({ ticket: key, actor: 'daemon', action: 'feedback.drop', reason: `${pendingFile(key)} is not a regular file of at most 8 MiB` });
  }
  const nl = text?.indexOf('\n') ?? -1;
  if (nl >= 0 && text!.slice(0, nl) === `stage: ${stageId}`) return text!.slice(nl + 1);
  discardPendingFeedback(key);
  return undefined;
}

/** The run's latest answered ask, when it was deferred and not delivered since. */
export function undelivered(repo: Repo, run: StageRun): Ask | null {
  const ask = repo.lastAnsweredAsk(run.id);
  return ask && ask.deferredAt !== null && ask.deliveredAt === null ? ask : null;
}

/**
 * Continues a ticket that has a slot, from the store: one never started is activated (worktrees,
 * then its stage); one without a live run starts its stage with any pending feedback, dropped only
 * once the new run is recorded (see `startStage`); one with a missing worktree waits on the human; a live run gets its undelivered answers, in order, or else just its round timer
 * back, its stage starting again when its pane is gone.
 */
export async function proceed(core: Core, ticket: Ticket): Promise<void> {
  const { repo } = core.deps;
  if (missingWorktreeOpen(repo, ticket.key)) return holdForWorktree(repo, ticket.key); // no agent while a worktree is missing
  const runs = repo.runsFor(ticket.key);
  const run = runs.filter(r => LIVE_RUN_STATES.includes(r.state)).at(-1);
  if (!run) {
    if (!runs.length) await createWorktrees(core.deps, ticket);
    ticketTo(repo, ticket.key, 'active');
    const stage = ticket.stageId === null ? ticket.config!.stages[0]! : core.stage(ticket, ticket.stageId);
    await core.startStage(ticket, stage, pendingFeedback(repo, ticket.key, stage.id)); // which drops the file with the run recorded
    return;
  }
  const answers = undeliveredAnswers(repo, run);
  if (answers.length) return deliverAll(core, ticket, run, answers); // every waiting answer, in order (an older one may be the deferred one)
  const at = core.stage(ticket, run.stageId);
  if (isOwnerless(run, at)) { // no pane to look at: it is entered again on the same run (ownerless.ts)
    ticketTo(repo, ticket.key, 'active');
    return startOwnerless(core, ticket, run, at);
  }
  const panes = await core.snapshot();
  // Its pane was closed, or is meant to go, for its commit (stage-diff.ts): the next review goes on with it.
  const committing = run.state === 'checking' && (run.paneId === null || closeAwaited(core, run.id));
  // Its pane went while it waited for a slot: the same event as a pane lost while active, so it costs the same (recovery.ts `interrupt`:
  // the limit look, the attempt, the stop in its last round). The ticket has its slot here.
  if (panes && !committing && !core.runPane(ticket, run, panes)) {
    ticketTo(repo, ticket.key, 'active');
    return interrupt(core, ticket, core.deps.repo.getRun(run.id)!, false, 'running', panes);
  }
  ticketTo(repo, ticket.key, 'active');
  core.startTimer(run.id);
}

/**
 * Continues queued tickets while their project has room, lowest `queuedSeq` first; a project
 * that is full stops taking tickets, the others go on; a review, which needs no ticket slot, is neither held back by a full project nor
 * makes one full. One that cannot be continued fails alone,
 * unless it has ended meanwhile, which keeps its state. Then the passes that start work outside the
 * queue, each on its own (`runPass`): the watch's poll (watch.ts), and the seats' (seats.ts). Then the kept refs of tickets that
 * ended are dropped (kept.ts `prunePass`). Last, the holds on agent kinds and the limited tickets are looked at (limits.ts `limitsPass`).
 */
export async function schedule(core: Core): Promise<void> {
  const { repo } = core.deps;
  // Rows only: the config snapshot of a ticket is parsed just for the ones that are queued.
  const queued = repo.ticketRows().filter(t => t.state === 'queued').sort((a, b) => (a.queuedSeq ?? 0) - (b.queuedSeq ?? 0));
  const full = new Set<string>();
  for (const t of queued) {
    if (full.has(t.project) && t.kind !== 'review') continue;
    const ticket = core.ticket(t.key);
    try {
      // A ticket at a stage that starts no agent (a script-only stage) waits for a ticket slot only.
      const stage = ticket.stageId === null ? ticket.config!.stages[0]! : core.stage(ticket, ticket.stageId);
      if (!slotFree(repo, ticket, needsAgent(stage))) {
        if (t.kind !== 'review') full.add(ticket.project);
        continue;
      }
      // Its stage's agent is of a kind whose plan limit is hit (limits.ts): it stays queued, and takes no place from the tickets behind it.
      if (held(core, ticket, stage) && !repo.runsFor(t.key).some(r => LIVE_RUN_STATES.includes(r.state))) continue;
      await proceed(core, ticket);
    } catch (e) {
      core.failTicket(ticket, message(e));
    }
  }
  await runPass(core, 'watchPass', watchPass);
  await runPass(core, 'seatsPass', seatsPass);
  await runPass(core, 'prunePass', prunePass);
  await runPass(core, 'limitsPass', limitsPass);
}

const passErrors = new WeakMap<Core, Set<string>>(); // the passes that threw the last time they ran, per engine

/** One pass at the end of `schedule`: a throw is logged once while it lasts (`schedule.error`) and never skips the passes after it. */
async function runPass(core: Core, name: string, fn: (core: Core) => Promise<void>): Promise<void> {
  const failing = passErrors.get(core) ?? passErrors.set(core, new Set()).get(core)!;
  try {
    await fn(core);
    failing.delete(name);
  } catch (e) {
    if (!failing.has(name)) core.deps.repo.log({ ticket: null, actor: 'daemon', action: 'schedule.error', reason: `${name}: ${message(e)}` });
    failing.add(name);
  }
}
