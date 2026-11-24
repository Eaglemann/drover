/**
 * The token budget of a ticket (spec section 12 "Budget"). A run's tokens are read from its agent's
 * own session record (`UsageReader`) by `budgetReader`, outside the engine's queue and away from hook
 * decisions, and stored on the run; everything else reads the stored numbers. A run without a
 * transcript (drover's fake agent, `opencode`, `cursor`, an agent that named none) has unknown usage,
 * and a ticket whose runs all do has no cap. The budget counts input and output tokens; cache reads
 * are shown, not counted. The tokens of the ticket's seats (seats.ts) count as its runs' do.
 *
 * A run's stored total never goes down: a reader that starts again from the beginning of a file (a
 * restarted daemon, a file it forgot) counts only a first part of it until it is no longer `behind`,
 * and a smaller number then is never stored. The reader's position is not kept across restarts: it
 * catches up, at most CHUNK per run and tick, while the stored total stands.
 *
 * At its cap a working ticket is stopped once (`raiseBudget`, in the queue): it waits on the human (a
 * paused one stays paused), its run's timers stop, `esc` goes once to the run's pane and an approve
 * ask of kind `budget` is raised. A run that reported its stage done (`checking`, its check and diff
 * check under way) is left to finish; no real agent's stage starts while the ticket is at its cap
 * (`holdForBudget`, from `startStage`): the ticket waits on the same ask, raised without a run, and
 * the stage starts once it is approved. Meanwhile the hook denies every call but the run's own
 * drover command (`overBudget`). Approving grants one more `tokens_per_ticket` (`budgetGrants`), never
 * an unlimited budget; rejecting pauses the ticket. The answer is carried out once (`applyBudget`,
 * with its `appliedAt`), from `answer` or from recovery; a run's agent is told by delivery (asks.ts).
 */
import { type Usage, UsageReader } from '../agents/usage';
import { tokenCount } from '../cli/format';
import { LIVE_RUN_STATES, type Repo } from '../store/repo';
import type { Ask, Stage, StageRun, Ticket } from '../types';
import { insertAsk, logApplied } from './asks';
import { fakeRun, openRun, pause } from './control';
import type { Waiting } from './pending';
import { keepFeedback, park, pendingFeedback, slotFree } from './schedule';
import type { Core } from './core';
import type { Engine } from './engine';
import { message } from './errors';
import { noteUsage } from './limits';
import { hasOpenAsk } from './recovery';
import { ticketTo } from './transitions';

/** The ticket's tokens, summed over its runs and seats with a number; null when none has one (unknown usage). */
export function ticketUsage(repo: Repo, key: string): Usage | null {
  const runs = [...repo.runsFor(key), ...repo.seatsForTicket(key)].filter(r => r.tokens !== null);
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

/** The project's supervisor tokens, summed over its turns with a number; null when no turn has one (unknown usage: no cap applies). */
export function supervisorUsage(repo: Repo, project: string): Usage | null {
  const turns = repo.turnsForProject(project).filter(t => t.tokens !== null);
  if (!turns.length) return null;
  return { tokens: turns.reduce((n, t) => n + t.tokens!, 0), cache: turns.reduce((n, t) => n + (t.cacheTokens ?? 0), 0) };
}

/** What the project's supervisor may spend: `limits.supervisor_tokens` as stored at `project add`. */
export const supervisorCap = (repo: Repo, project: string): number => repo.getProject(project)?.supervisorTokens ?? 2_000_000;

/** Whether the project's known supervisor tokens reached its cap. */
export function supervisorOver(repo: Repo, project: string): boolean {
  const usage = supervisorUsage(repo, project);
  return usage !== null && usage.tokens >= supervisorCap(repo, project);
}

/** `ticket.show` and `ticket.list`: the tokens, the cache-read tokens and the cap; all null while usage is unknown. */
export function budgetView(repo: Repo, ticket: Ticket): { tokens: number | null; cacheTokens: number | null; budget: number | null } {
  const usage = ticketUsage(repo, ticket.key);
  return usage === null || ticket.config === null ? { tokens: null, cacheTokens: null, budget: null }
    : { tokens: usage.tokens, cacheTokens: usage.cache, budget: cap(ticket) };
}

/**
 * Reads the session records of live runs, supervisor turns and seats, and once more those that ended since the
 * last pass (again on every pass while the reader is still behind in one: a large record is read a part
 * at a time), and stores what they say on the run or the turn (never less than what is stored: see
 * above); then has the engine look at every such ticket that is over its cap with no open ask
 * (`checkBudget`). A turn's tokens count for its project's supervisor (`supervisorUsage`), never for its
 * ticket; ending a turn over that cap is `supervise`'s. A seat's count for its ticket. A record's limit line and window figures are handed to the
 * engine (`noteUsage`, limits.ts). Called on every daemon tick. It does not throw:
 * a failure is logged once while it lasts, and the next tick tries again.
 */
export function budgetReader(repo: Repo, engine: Pick<Engine, 'checkBudget' | 'op'>, reader = new UsageReader()): { refresh(): Promise<void> } {
  let last: string[] = []; // `r<id>` of a run, `t<id>` of a turn, `s<id>` of a seat
  const behind = new Set<string>(); // records last read only in part
  let failing = false;
  let notes: Promise<void>[] = []; // this refresh's readings on their way to the engine
  const unread = new Set<string>(); // records whose read failed, said once
  const noted = new Set<string>(); // records whose last reading held a limit line: the next reading is handed on too, so one without takes the mark off
  const fail = (what: string, e: unknown) => console.error(`drover: ${what} failed: ${message(e)}`);
  /** Reads one record of `agent` and stores its numbers with `store` when they grew. */
  const take = (key: string, agent: string | undefined, had: { transcript: string | null; tokens: number | null; cacheTokens: number | null },
    store: (n: { tokens: number; cacheTokens: number }) => void): void => {
    if (!had.transcript || (agent !== 'claude' && agent !== 'codex')) return;
    const usage = reader.read(agent, had.transcript);
    unread.delete(key);
    if (usage?.behind) behind.add(key);
    else behind.delete(key);
    if (!usage) return;
    // A limit line or window figures go to the engine, which only marks the run and warns (limits.ts `noteUsage`); never read while behind: the line may be an old one.
    if (!usage.behind && (usage.limit || usage.window || noted.has(key))) {
      const id = Number(key.slice(1));
      notes.push(engine.op(core => noteUsage(core, key.startsWith('t') ? { turnId: id } : key.startsWith('s') ? { seatId: id } : { runId: id }, agent, usage)).catch(e => fail(`noting the limit of ${key}`, e)));
      if (usage.limit) noted.add(key);
      else noted.delete(key);
    }
    // Behind, the number counts a first part of the file only; caught up, a smaller one (a file shrunk or replaced) is not stored either.
    const tokens = Math.max(usage.tokens, had.tokens ?? 0);
    const cacheTokens = Math.max(usage.cache, had.cacheTokens ?? 0);
    if (tokens !== had.tokens || cacheTokens !== had.cacheTokens) store({ tokens, cacheTokens });
  };
  return {
    async refresh() {
      try {
        const live = [...repo.liveRuns().map(r => `r${r.id}`), ...repo.liveTurns().map(t => `t${t.id}`), ...repo.liveSeats().map(s => `s${s.id}`)];
        const tickets = new Set<string>();
        for (const key of new Set([...live, ...last])) {
          const id = Number(key.slice(1));
          try {
            if (key.startsWith('t')) {
              const turn = repo.getTurn(id);
              if (turn) take(key, repo.getTicket(turn.ticket)?.config?.personas[turn.persona]?.agent, turn, n => repo.updateTurn(id, n));
              continue;
            }
            if (key.startsWith('s')) {
              const seat = repo.getSeat(id);
              if (!seat) continue;
              tickets.add(seat.ticket);
              take(key, repo.getTicket(seat.ticket)?.config?.personas[seat.persona]?.agent, seat, n => repo.updateSeat(id, n));
              continue;
            }
            const run = repo.getRun(id);
            if (!run?.persona) continue;
            tickets.add(run.ticket); // a new run's ticket may be over its cap from earlier runs
            take(key, repo.getTicket(run.ticket)?.config?.personas[run.persona]?.agent, run, n => repo.updateRun(id, n));
          } catch (e) {
            if (!unread.has(key)) fail(`reading the token usage of ${key.startsWith('t') ? 'supervisor run' : key.startsWith('s') ? 'seat' : 'run'} ${id}`, e);
            unread.add(key);
          }
        }
        last = [...new Set([...live, ...behind])];
        for (const key of noted) if (!last.includes(key)) noted.delete(key); // its run ended
        const checks: Promise<void>[] = notes;
        notes = [];
        for (const key of tickets) {
          const ticket = repo.getTicket(key);
          if (ticket && (ticket.state === 'active' || ticket.state === 'paused') && !hasOpenAsk(repo, key) && overBudget(repo, ticket)) {
            checks.push(engine.checkBudget(key).catch(e => fail(`the budget check of ${key}`, e)));
          }
        }
        await Promise.all(checks);
        failing = false;
      } catch (e) {
        if (!failing) fail('reading token usage', e);
        failing = true;
      }
    },
  };
}

/** The approve ask of a ticket at its cap: on its live run, or with no run when a stage is held before it starts. */
function insertBudgetAsk(core: Core, ticket: Ticket, runId: number | null): void {
  const usage = ticketUsage(core.deps.repo, ticket.key)!;
  insertAsk(core, {
    ticket: ticket.key, runId, type: 'approve', title: `${ticket.key} is over its token budget`,
    body: `${tokenCount(usage.tokens)} of ${tokenCount(cap(ticket))} tokens (input and output; ${tokenCount(usage.cache)} cache-read tokens are not counted).`,
    options: [], kind: 'budget', subject: null,
  }, 'daemon');
}

/**
 * In the queue: a ticket at its cap, with a working run and no open ask, is stopped (see above). A
 * ticket with an open ask, or whose run is `checking` (it reported done: its check and diff check
 * finish first, and the next stage is held by `holdForBudget`), is looked at again on a later pass.
 * `esc` goes only to a run past its launch, of a real agent, whose pane the snapshot shows as its
 * own; a failed send is logged.
 *
 * A ticket with a queued seat held at the cap (`seatsPass`, seats.ts) is asked about whatever its run's
 * state, or the seat would wait for ever; and so is one whose real judge is starting or at work, which the
 * hook denies everything but its `done` at the cap (daemon/seats.ts): it would sit out its time first. For such a `checking` run, and for a run without a persona (a
 * panel's: it has no agent), the ask is raised without a run and nothing of the run is stopped: there is
 * no agent to tell the answer, and the approval lets the ticket go on as it is (`startHeld`).
 */
export async function raiseBudget(core: Core, key: string): Promise<void> {
  const { repo, herdr } = core.deps;
  const ticket = core.ticket(key);
  const run = repo.runsFor(key).filter(r => LIVE_RUN_STATES.includes(r.state)).at(-1);
  const held = repo.liveSeats().some(s => s.ticket === key && (s.state === 'queued' || (s.role === 'judge' && !fakeRun(ticket, s.persona))));
  // A `remember` run is never asked about and never held (remember.ts): its Keeper is denied all but its `done` at the cap, the run
  // settles, and the next stage that starts an agent is what waits for the budget.
  if (run?.stageId === 'remember' && run.persona === null) return; // drover's own: an agent stage of that name in an old snapshot is asked about as any other
  if (!run || (run.state === 'checking' && !held) || !overBudget(repo, ticket) || hasOpenAsk(repo, key) || (ticket.state !== 'active' && ticket.state !== 'paused')) return;
  const untold = run.state === 'checking' || run.persona === null;
  repo.atomically(() => {
    if (ticket.state === 'active') ticketTo(repo, key, 'waiting_human');
    insertBudgetAsk(core, ticket, untold ? null : run.id);
  });
  if (untold) return;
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
 * Whether a real agent's `stage` must not start because the ticket is at its cap; if so the ticket
 * waits on the human at `stage`, its feedback kept (`keepFeedback`), with the budget ask raised
 * without a run (unless one is open). Its approval starts the stage (`applyBudget`'s caller).
 */
export function holdForBudget(core: Core, ticket: Ticket, stage: Stage, feedback?: string): boolean {
  const { repo } = core.deps;
  if (stage.owner === undefined || stage.owner === 'human' || fakeRun(ticket, stage.owner) || !overBudget(repo, ticket)) return false;
  if (feedback !== undefined) keepFeedback(ticket.key, stage.id, feedback);
  repo.atomically(() => {
    ticketTo(repo, ticket.key, 'waiting_human', { stageId: stage.id });
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'budget.hold', reason: stage.id });
    if (!repo.openAsks().some(a => a.ticket === ticket.key && a.kind === 'budget')) insertBudgetAsk(core, ticket, null);
  });
  return true;
}

/**
 * The one gate before anything is typed or pressed in a run's pane after its launch (`sendPrompt`,
 * `sendWaiting` in pending.ts; a block's keys in `deliver`): while the ticket is at its cap nothing
 * goes out. A prompt `w` waits in the run's queue instead (a nudge is dropped: it says nothing a
 * later prompt does not), an answer keeps its `deliveredAt` unset, and unless a budget ask is open or
 * the run is `checking` (it reported done: its check finishes first) the ticket waits on the human
 * with the budget ask raised on the run and its timers stopped. Approving the ask sends what waits,
 * in order (asks.ts); rejecting it pauses the ticket, and what waits stays so (an answer becomes the
 * feedback of a stage started again in the run's place). drover's fake agent is never held.
 * Returns whether it held.
 */
export function budgetGate(core: Core, ticket: Ticket, run: StageRun, w?: Waiting): boolean {
  const { repo } = core.deps;
  const now = core.ticket(ticket.key);
  if (fakeRun(now, run.persona!) || !overBudget(repo, now)) return false;
  if (w && w.kind !== 'nudge') core.prompts.add(run.id, w);
  const open = repo.openAsks().some(a => a.ticket === ticket.key && a.kind === 'budget');
  if (open || repo.getRun(run.id)!.state === 'checking') return true;
  repo.atomically(() => {
    ticketTo(repo, ticket.key, 'waiting_human');
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'budget.hold', reason: `run ${run.id}: nothing is typed to its agent at the cap` });
    insertBudgetAsk(core, now, run.id);
  });
  core.dropTimers(run.id);
  return true;
}

/**
 * Carries out the answer to a budget ask, from `answer` or from recovery, once. `approve`: one more
 * `tokens_per_ticket`, with the ask's `appliedAt`, in one transaction; on a paused ticket the answer is
 * marked deferred (told at resume), and a queued one keeps its place in line (told once it has a slot). `reject`: the ticket is paused (already paused or ended: only
 * marked applied). Telling the agent, or starting a held stage, is the caller's.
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

/**
 * The answer to the budget ask of a stage held before it started (`holdForBudget`), from `answer`:
 * carried out (`applyBudget`); an approval starts the stage, with its kept feedback, only while the
 * ticket still waits at it: waiting on the human, with no open run and no other open ask. A paused
 * or queued ticket is started by the scheduler once it has a slot; any other ticket has moved on, and
 * the approval only adds to its budget. (After a restart, recovery carries the answer out and
 * `settle` starts the stage.) An ask raised without a run on a ticket that has an open one was for its
 * held seats (`raiseBudget`): its approval makes the ticket active again once it has a slot, the run
 * as it was, and the next pass starts the seats.
 */
export async function startHeld(core: Core, ask: Ask): Promise<void> {
  applyBudget(core, ask);
  const ticket = core.ticket(ask.ticket);
  const run = openRun(core.deps.repo, ticket.key);
  if (ask.answer !== 'approve' || ticket.state !== 'waiting_human' || hasOpenAsk(core.deps.repo, ticket.key)) return;
  if (run) {
    if (ask.runId !== null) return;
    if (slotFree(core.deps.repo, ticket, run.persona !== null)) ticketTo(core.deps.repo, ticket.key, 'active');
    else park(core.deps.repo, ticket.key);
    return;
  }
  const stage = core.stage(ticket, ticket.stageId!);
  const feedback = pendingFeedback(core.deps.repo, ticket.key, stage.id);
  ticketTo(core.deps.repo, ticket.key, 'active');
  await core.startStage(ticket, stage, feedback);
}
