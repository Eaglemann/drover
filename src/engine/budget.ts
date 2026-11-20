/**
 * The token budget of a ticket (spec section 12 "Budget"). A run's tokens are read from its agent's
 * own session record (`UsageReader`) by `budgetReader`, outside the engine's queue and away from hook
 * decisions, and stored on the run; everything else reads the stored numbers. A run without a
 * transcript (drover's fake agent, `opencode`, `cursor`, an agent that named none) has unknown usage,
 * and a ticket whose runs all do has no cap. The budget counts input and output tokens; cache reads
 * are shown, not counted.
 *
 * At its cap a ticket is stopped once (`raiseBudget`, in the queue): it waits on the human (a paused
 * one stays paused), its run's timers stop, `esc` goes once to the run's pane and an approve ask of
 * kind `budget` is raised. Meanwhile the hook denies every call but the run's own drover command
 * (`overBudget`). Approving grants one more `tokens_per_ticket` (`budgetGrants`), never an unlimited
 * budget; rejecting pauses the ticket. The answer is carried out once (`applyBudget`, with its
 * `appliedAt`), from `answer` or from recovery, and the agent is told by delivery (asks.ts).
 */
import { type Usage, UsageReader } from '../agents/usage';
import { LIVE_RUN_STATES, type Repo } from '../store/repo';
import type { Ask, Ticket } from '../types';
import { insertAsk, logApplied } from './asks';
import { fakeRun, pause } from './control';
import type { Core } from './core';
import type { Engine } from './engine';
import { message } from './errors';
import { hasOpenAsk } from './recovery';
import { ticketTo } from './transitions';

/** The ticket's tokens, summed over its runs with a number; null when no run has one (unknown usage). */
export function ticketUsage(repo: Repo, key: string): Usage | null {
  const runs = repo.runsFor(key).filter(r => r.tokens !== null);
  if (!runs.length) return null;
  return { tokens: runs.reduce((n, r) => n + r.tokens!, 0), cache: runs.reduce((n, r) => n + (r.cacheTokens ?? 0), 0) };
}

/** What the ticket may spend: `tokens_per_ticket`, once more for each approved over-budget ask. */
export const cap = (ticket: Ticket): number => ticket.config!.limits.tokensPerTicket * (1 + ticket.budgetGrants);

/** Whether the ticket's known tokens reached its cap. */
export function overBudget(repo: Repo, ticket: Ticket): boolean {
  const usage = ticketUsage(repo, ticket.key);
  return usage !== null && ticket.config !== null && usage.tokens >= cap(ticket);
}

/** `ticket.show` and `ticket.list`: the tokens, the cache-read tokens and the cap; all null while usage is unknown. */
export function budgetView(repo: Repo, ticket: Ticket): { tokens: number | null; cacheTokens: number | null; budget: number | null } {
  const usage = ticketUsage(repo, ticket.key);
  return usage === null || ticket.config === null ? { tokens: null, cacheTokens: null, budget: null }
    : { tokens: usage.tokens, cacheTokens: usage.cache, budget: cap(ticket) };
}

const n = (x: number): string => x.toLocaleString('en-US');

/**
 * Reads the session records of live runs, and once more those of runs that ended since the last pass, and
 * stores what they say; then has the engine look at every such ticket that is over its cap with no
 * open ask (`checkBudget`). Called on every daemon tick. Never throws: a run that cannot be read keeps
 * what it had.
 */
export function budgetReader(repo: Repo, engine: Pick<Engine, 'checkBudget'>, reader = new UsageReader()): { refresh(): Promise<void> } {
  let last: number[] = [];
  return {
    refresh() {
      const live = repo.liveRuns().map(r => r.id);
      const tickets = new Set<string>();
      for (const id of new Set([...live, ...last])) {
        try {
          const run = repo.getRun(id);
          if (!run?.persona) continue;
          tickets.add(run.ticket); // a new run's ticket may be over its cap from earlier runs
          const agent = repo.getTicket(run.ticket)?.config?.personas[run.persona]?.agent;
          if (!run.transcript || (agent !== 'claude' && agent !== 'codex')) continue;
          const usage = reader.read(agent, run.transcript);
          if (usage && (usage.tokens !== run.tokens || usage.cache !== run.cacheTokens)) repo.updateRun(run.id, { tokens: usage.tokens, cacheTokens: usage.cache });
        } catch (e) {
          console.error(`drover: reading the token usage of run ${id} failed: ${message(e)}`);
        }
      }
      last = live;
      const checks: Promise<void>[] = [];
      for (const key of tickets) {
        const ticket = repo.getTicket(key);
        if (ticket && (ticket.state === 'active' || ticket.state === 'paused') && !hasOpenAsk(repo, key) && overBudget(repo, ticket)) {
          checks.push(engine.checkBudget(key).catch(e => console.error(`drover: the budget check of ${key} failed: ${message(e)}`)));
        }
      }
      return Promise.all(checks).then(() => {});
    },
  };
}

/**
 * In the queue: a ticket at its cap, with a live run and no open ask, is stopped (see above). A
 * ticket with an open ask is looked at again on a later pass. `esc` goes only to a run past its
 * launch, of a real agent, whose pane the snapshot shows as its own; a failed send is logged.
 */
export async function raiseBudget(core: Core, key: string): Promise<void> {
  const { repo, herdr } = core.deps;
  const ticket = core.ticket(key);
  const run = repo.runsFor(key).filter(r => LIVE_RUN_STATES.includes(r.state)).at(-1);
  const usage = ticketUsage(repo, key);
  if (!run || !usage || !overBudget(repo, ticket) || hasOpenAsk(repo, key) || (ticket.state !== 'active' && ticket.state !== 'paused')) return;
  repo.atomically(() => {
    if (ticket.state === 'active') ticketTo(repo, key, 'waiting_human');
    insertAsk(core, {
      ticket: key, runId: run.id, type: 'approve', title: `${key} is over its token budget`,
      body: `${n(usage.tokens)} of ${n(cap(ticket))} tokens (input and output; ${n(usage.cache)} cache-read tokens are not counted).`,
      options: [], kind: 'budget', subject: null,
    }, 'daemon');
  });
  core.dropTimers(run.id);
  if (run.state === 'starting' || fakeRun(ticket, run.persona!)) return;
  const panes = await core.snapshot();
  if (!panes || !core.runPane(ticket, run, panes)) return; // gone: the answer finds it so
  try {
    await herdr.sendKeys(run.paneId!, ['esc']);
    repo.log({ ticket: key, actor: 'daemon', action: 'budget.esc', reason: `run ${run.id}` });
  } catch (e) {
    repo.log({ ticket: key, actor: 'daemon', action: 'herdr.error', reason: `esc to ${run.paneId}: ${message(e)}` });
  }
}

/**
 * Carries out the answer to a budget ask, from `answer` or from recovery, once. `approve`: one more
 * `tokens_per_ticket`, with the ask's `appliedAt`, in one transaction; on a paused ticket the answer is
 * marked deferred (told at resume). `reject`: the ticket is paused (already paused or ended: only
 * marked applied). Telling the agent is the caller's.
 */
export function applyBudget(core: Core, ask: Ask): void {
  const { repo } = core.deps;
  const ticket = core.ticket(ask.ticket);
  if (ask.answer !== 'approve') {
    if (ticket.state === 'waiting_human' || ticket.state === 'active' || ticket.state === 'queued') return pause(core, ticket, ask);
    return logApplied(repo, ask);
  }
  repo.atomically(() => {
    repo.updateTicket(ticket.key, { budgetGrants: ticket.budgetGrants + 1 });
    if (ticket.state === 'paused') repo.markAsk(ask.id, 'deferred');
    logApplied(repo, ask);
  });
}
