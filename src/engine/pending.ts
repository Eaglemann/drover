import { cliPath } from '../agents/channel';
import { HerdrError, type PaneInfo } from '../herdr/driver';
import type { StageRun, Ticket } from '../types';
import { budgetGate } from './budget';
import { promptRun } from './control';
import type { Core } from './core';
import { crashPoint } from './crashpoint';
import { notReady } from './launching';
import { runTo } from './transitions';

/*
 * Prompts herdr refused because the agent was blocked (`agent_blocked`: refused before any input was
 * sent, so nothing reached the pane). They wait, in memory, one list per run, and are sent on a
 * later pass of `review` when the snapshot no longer shows the pane `blocked` (`sendWaiting`). A
 * retry does only the send. Lost with the engine: a restarted daemon nudges a working agent and
 * restarts a `starting` one (recovery.ts), and an answer's own record (`deliveredAt` unset) is
 * delivered again by recovery.
 */

/**
 * A prompt that waits: the launch prompt (the run stays `starting` until it is sent), an answer
 * (`askId`: its `deliveredAt` is set just before each send and cleared when herdr refuses it), the
 * check failure of a new round, or a nudge. `sent`: a launch prompt's, called once it went out (launching.ts).
 */
export interface Waiting { kind: 'launch' | 'answer' | 'check' | 'nudge'; text: string; askId?: number; sent?: () => void }

/**
 * Each run's waiting prompts, sent in the order they were refused or queued. A nudge says nothing
 * the others do not: a new prompt of any kind replaces a waiting nudge, and a nudge is dropped while
 * anything else waits. An answer already waiting is not queued twice.
 */
export class PendingPrompts {
  private runs = new Map<number, Waiting[]>();

  has(runId: number): boolean {
    return this.runs.has(runId);
  }

  first(runId: number): Waiting | undefined {
    return this.runs.get(runId)?.[0];
  }

  shift(runId: number): void {
    const list = this.runs.get(runId)!;
    list.shift();
    if (!list.length) this.runs.delete(runId);
  }

  /** Queues `w` after the run's waiting prompts; returns whether it now waits. */
  add(runId: number, w: Waiting): boolean {
    const list = (this.runs.get(runId) ?? []).filter(x => x.kind !== 'nudge');
    if ((w.kind === 'nudge' && list.length) || (w.askId !== undefined && list.some(x => x.askId === w.askId))) return false;
    this.runs.set(runId, [...list, w]);
    return true;
  }

  /** Forgets the runs that are no longer live. */
  keep(live: number[]): void {
    for (const id of this.runs.keys()) if (!live.includes(id)) this.runs.delete(id);
  }
}

const isBlockedRefusal = (e: unknown): boolean => e instanceof HerdrError && e.code === 'agent_blocked';

function wait(core: Core, ticket: Ticket, run: StageRun, w: Waiting): void {
  if (!core.prompts.add(run.id, w)) return;
  core.deps.repo.log({ ticket: ticket.key, actor: 'daemon', action: 'prompt.blocked', reason: `run ${run.id}: ${w.kind} waits, the agent is blocked` });
}

/** One send of `w` to the run's pane (`promptRun`); false when herdr refused it because the agent is blocked. */
async function send(core: Core, ticket: Ticket, run: StageRun, w: Waiting, panes?: PaneInfo[]): Promise<boolean> {
  const { repo } = core.deps;
  if (w.askId !== undefined) repo.markAsk(w.askId, 'delivered'); // before the send: delivered at most once
  const sent = await promptRun(core, ticket, run, w.text, panes);
  if (w.askId === undefined) return sent;
  if (sent) repo.log({ ticket: ticket.key, actor: 'daemon', action: 'ask.deliver', reason: String(w.askId) });
  else repo.markAsk(w.askId, 'delivered', null);
  return sent;
}

/**
 * Sends `w` to the run's pane, or makes it wait: behind the run's waiting prompts, so the agent
 * reads them in order, or because herdr refused it (`prompt.blocked`, once per refused prompt), or
 * because the ticket is at its token budget (`budgetGate`). Returns whether it was sent now. Errors other than the refusal are thrown, as `promptRun` throws them.
 */
export async function sendPrompt(core: Core, ticket: Ticket, run: StageRun, w: Waiting, panes?: PaneInfo[]): Promise<boolean> {
  if (budgetGate(core, ticket, run, w)) return false; // at the ticket's token budget nothing is typed: it waits (budget.ts)
  if (core.prompts.has(run.id)) {
    core.prompts.add(run.id, w); // behind the others, never refused itself: not logged
    return false;
  }
  if (await send(core, ticket, run, w, panes)) return true;
  wait(core, ticket, run, w);
  return false;
}

/**
 * The launch prompt, typed just after the agent started in its new pane. An agent that opened on a
 * dialog (herdr refuses as `agent_blocked`) has not failed: the prompt waits and the run stays
 * `starting`, so the block ask shows the dialog; the run becomes `working` when the prompt goes out
 * (`sendWaiting`). Returns whether it was sent now. `sent` is called once it went out, now or later.
 */
export async function sendLaunch(core: Core, ticket: Ticket, run: StageRun, text: string, sent?: () => void): Promise<boolean> {
  try {
    await core.deps.herdr.prompt(run.paneId!, text);
    crashPoint('prompt.typed');
    sent?.();
    return true;
  } catch (e) {
    if (!isBlockedRefusal(e)) throw e;
    wait(core, ticket, run, { kind: 'launch', text, sent });
    return false;
  }
}

/**
 * Sends the run's waiting prompts in order while herdr takes them; the caller has a snapshot that
 * shows the run's pane, not `blocked`. Only the send is done (a sent launch prompt also makes the
 * run `working`): no ticket state, timer or round changes, so the round timer still bounds the wait.
 * A launch prompt goes only while the agent's input box is on screen (`notReady`, read once): else it
 * goes on waiting, as behind a dialog herdr does not call blocked.
 */
export async function sendWaiting(core: Core, ticket: Ticket, run: StageRun, panes: PaneInfo[]): Promise<void> {
  const { repo } = core.deps;
  if (core.prompts.has(run.id) && budgetGate(core, ticket, run)) return; // at the ticket's token budget nothing goes out (budget.ts)
  for (let w = core.prompts.first(run.id); w; w = core.prompts.first(run.id)) {
    if (w.kind === 'launch' && await notReady(core, run.paneId!, ticket.config!.personas[run.persona!]!.agent)) return;
    if (!(await send(core, ticket, run, w, panes))) return;
    core.prompts.shift(run.id);
    if (w.kind === 'launch') runTo(repo, run.id, 'working');
    w.sent?.();
    if (w.kind === 'nudge') repo.log({ ticket: ticket.key, actor: 'daemon', action: 'stage.nudge', reason: 'sent once the agent was no longer blocked' });
  }
}

/** The round or quiet timer's nudge, `minutes` into the round; one that waits is logged when it goes out (`sendWaiting`). */
export async function nudge(core: Core, ticket: Ticket, run: StageRun, minutes: number, panes: PaneInfo[]): Promise<void> {
  const cli = cliPath(run.id);
  const text = `You have been working for ${minutes} minutes. If you are finished, run ${cli} done. If you are stuck, run ${cli} ask.`;
  try {
    if (!(await sendPrompt(core, ticket, run, { kind: 'nudge', text }, panes))) return;
  } catch (e) {
    return core.failRun(ticket, run, e);
  }
  core.deps.repo.log({ ticket: ticket.key, actor: 'daemon', action: 'stage.nudge', reason: `${minutes} minutes into round ${run.round}` });
}
