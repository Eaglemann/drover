/**
 * Plan limits (addendum section 5). An agent that stopped on its plan's usage limit or on a rate limit is *limited*: a stop cause of its
 * own, which costs no round, no stop and no retry. Its ticket goes `limited` (no slot, mark `z`), its pane stays open, and no ask is
 * raised. A kind billed by subscription is held: nothing of it starts, in any project that bills it so, until the limit resets, or, when
 * the reset time is not known, until a probe went through. A kind billed by API key holds nothing: only that run waits 5, then 15, then
 * 60 minutes. At the reset one fixed line (`AFTER_LIMIT`) is typed at the agent's input box, or a fresh agent starts in the same round.
 *
 * A limit signal is a match, never text. In order of trust: (1) the agent's own session record (`UsageReader`, handed over by the budget
 * reader: `noteUsage`), which only marks the run in memory; (2) a pane about to get a nudge or a stop, or gone, which only selects the
 * run for a look (`limited`, called by `review` and `interrupt`); (3) the last `BANNER_LINES` lines of the pane against the fixed phrases
 * of its kind (`LIMIT_BANNERS`). A pane shown `working` is never read and never parked. Nothing read is typed, logged or shown.
 *
 * What a pane shows is whatever its agent printed, so a banner alone is trusted little: it parks its own run, which gains waiting and
 * nothing else; a reset time on it counts only within `HOLD_ASK_MS`, and only the first time in a row for one run (after that the reset
 * is unknown and the probe applies); and the waiting is bounded: the third park in a row, or a hold of 5 hours with no reset time, asks
 * the human once (`limit`). So, between two rounds its agent completes (which `max_attempts` bounds), a line an agent prints holds its kind
 * for at most 5 hours and one probe interval before the human is asked; each hold is said (`onNotice`, the header).
 *
 * `limitsPass` decides from the store on every pass, never from the log: a run's `limitUntil` is the time it may be tried, and once it
 * was tried the time of that try (`fresh`). Only the record marks are kept in memory.
 */
import type { PaneInfo } from '../herdr/driver';
import { type LimitSignal, RESET_HORIZON_MS, type Usage } from '../agents/usage';
import type { Repo } from '../store/repo';
import type { AgentKind, Ask, LimitHold, LimitKind, ProjectConfig, Seat, Stage, StageRun, SupervisorRun, Ticket } from '../types';
import { insertAsk, logApplied } from './asks';
import { cancel, closePane, fakeRun, openRun, PaneGone, restartStage } from './control';
import type { Core } from './core';
import { notReady } from './launching';
import { ours } from './ownership';
import { sendPrompt } from './pending';
import { feedbackAfter } from './recovery';
import { LIMIT_OVER } from './stage-diff';
import { slotFree } from './schedule';
import { endSeat } from './seats';
import { endTurn } from './supervisor';
import { ticketTo } from './transitions';

export { RESET_HORIZON_MS };
export const BANNER_LINES = 15; // how much of the pane's end is looked at
export const API_WAITS_MIN = [5, 15, 60] as const;
export const MAX_LIMITED = 3;
export const HOLD_ASK_MS = 5 * 3600_000;
export const PROBE_SETTLE_MS = 120_000;
export const LIMIT_OPTIONS = ['keep waiting', 'cancel'] as const;
/** The one fixed line typed at the reset. */
export const AFTER_LIMIT = 'The usage limit that stopped you is over. Continue the stage where you stopped, and end with the done command as before.';
const LIMIT_SENTENCE = 'The previous attempt was stopped by a usage limit, which is over.';

/**
 * The limit banners of each kind, each a whole line. Claude Code's are the texts of its limit records (tests/fixtures/limits; not verified
 * as a screen); they carry no reset time drover reads: the record does. Codex has none: no sample of a real Codex limit stop exists, so a
 * Codex agent's limit stop is an ordinary stop.
 */
export const LIMIT_BANNERS: Record<LimitKind, RegExp[]> = {
  claude: [
    /^[ \t]*You've hit your [A-Za-z0-9 .-]{1,40} limit · resets [^\n]{1,80}$/m,
    /^[ \t]*You've reached your [A-Za-z0-9 .-]{1,40} limit\. Run \/usage-credits to continue or switch models with \/model\.[ \t]*$/m,
  ],
  codex: [],
  fake: [/^drover fake agent: usage limit reached(?:, resets at (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ))?$/m],
};

/**
 * Whether `screen` shows one of the kind's banners, as a match only; and the reset time of the phrase's own strict group, only when it
 * lies after `now` and at most `HOLD_ASK_MS` after it, else null: text on a screen can be anything the agent printed.
 */
export function bannerOf(kind: LimitKind, screen: string, now: number): { resetsAt: number | null } | null {
  for (const phrase of LIMIT_BANNERS[kind]) {
    const m = phrase.exec(screen);
    if (!m) continue;
    const at = m[1] === undefined ? NaN : Date.parse(m[1]);
    return { resetsAt: at > now && at <= now + HOLD_ASK_MS ? at : null };
  }
  return null;
}

/** Per engine: the latest limit line of each session record (`r<run>`, `s<seat>`, `t<turn>`); dropped once its run, seat or turn has ended (`limitsPass`). */
const marks = new WeakMap<Core, Map<string, LimitSignal>>();
const marksOf = (core: Core): Map<string, LimitSignal> => marks.get(core) ?? marks.set(core, new Map()).get(core)!;

const two = (n: number): string => String(n).padStart(2, '0');
/** A time as the texts say it: local, 24 hours. */
const clockTime = (t: number): string => `${two(new Date(t).getHours())}:${two(new Date(t).getMinutes())}`;
const resetText = (resetsAt: number | null): string => (resetsAt === null ? 'reset unknown' : `resets ${clockTime(resetsAt)}`);
const holdText = (h: Pick<LimitHold, 'kind' | 'resetsAt'>): string => `${h.kind} limit, ${resetText(h.resetsAt)}`;
const span = (minutes: number | null): string => (minutes === null ? '' : minutes < 60 ? ` ${minutes}m` : ` ${Math.round(minutes / 60)}h`);
const warnText = (kind: string, w: NonNullable<Usage['window']>): string =>
  `${kind}${span(w.minutes)} ${Math.round(w.used)}%${w.resetsAt === null ? '' : ` resets ${clockTime(w.resetsAt)}`}`;

/** The kind a persona's agent on this ticket is limited as; null for a kind drover knows no limit signal of (OpenCode, Cursor). */
export function limitKind(ticket: Ticket, persona: string): LimitKind | null {
  const kind: AgentKind | undefined = fakeRun(ticket, persona) ? 'fake' : ticket.config!.personas[persona]?.agent;
  return kind === 'claude' || kind === 'codex' || kind === 'fake' ? kind : null;
}

const billed = (config: ProjectConfig, kind: LimitKind): boolean => config.limits.billing[kind] === 'subscription';

function notice(core: Core, title: string): void {
  try { core.deps.onNotice?.(title); } catch { /* a notice never fails the engine */ }
}

/**
 * A reading of an agent's session record (budget.ts, in the queue). Its limit line only marks the run, the seat or the turn in memory:
 * the park is `limited`'s, when its pane is not shown working. A reading without one takes the mark off. Window figures at or over the
 * project's `warn_at` are kept for the header (`limit_warned_<kind>`), and said once per window (`onNotice`); nothing is held for them.
 */
export function noteUsage(core: Core, who: { runId: number } | { seatId: number } | { turnId: number }, kind: LimitKind, usage: Usage): void {
  const { repo } = core.deps;
  const key = 'runId' in who ? `r${who.runId}` : 'seatId' in who ? `s${who.seatId}` : `t${who.turnId}`;
  if (usage.limit) marksOf(core).set(key, usage.limit);
  else marksOf(core).delete(key);
  const w = usage.window;
  const of = 'runId' in who ? repo.getRun(who.runId) : 'seatId' in who ? repo.getSeat(who.seatId) : repo.getTurn(who.turnId);
  const config = of && repo.getTicket(of.ticket)?.config;
  if (!w || !config || w.used < config.limits.warnAt) return;
  const said = repo.getMeta(`limit_warned_${kind}`);
  repo.setMeta(`limit_warned_${kind}`, JSON.stringify(w));
  if (said === null || (JSON.parse(said) as { resetsAt: number | null }).resetsAt !== w.resetsAt) notice(core, warnText(kind, w));
}

/**
 * Whether a record's limit line may park: it says when it was written, and that is after `since`: a seat's or a turn's start, or a run's
 * `limitUntil`. A run's `limitUntil` is two things, kept apart by its ticket's state: while the ticket is `limited` (or waits on its limit
 * ask) the time the run may be tried; in any other state the time of its last try, null when it was not tried since it was parked (a
 * pause or a take over of a limited ticket clears it: control.ts `unparked`). `limited` only looks at an active ticket, so what it reads
 * here is always the second.
 */
const fresh = (mark: LimitSignal | undefined, since: number | null): mark is LimitSignal => mark !== undefined && mark.at !== null && mark.at > (since ?? -Infinity);

/** As `limitMarked`, for a seat: its record holds a limit line newer than its start (seats.ts asks `seatLimited` then, whatever its time says). */
export const seatMarked = (core: Core, seat: Seat): boolean => fresh(marksOf(core).get(`s${seat.id}`), seat.startedAt);

/** Whether the run's session record holds a limit line newer than its last try: `review` then asks `limited` whatever its timers say. */
export const limitMarked = (core: Core, run: StageRun): boolean => fresh(marksOf(core).get(`r${run.id}`), run.limitUntil);

/**
 * The limit signal of one agent, or null: its record's mark when it is fresh (its reset time used while it lies ahead, at most
 * `RESET_HORIZON_MS`), else, when its pane is given and not shown working, a banner on that pane's last lines. `again`: this agent's
 * run was parked before with no round completed since, so a banner's reset time is not believed a second time. A pane that cannot be
 * read gives no signal.
 */
async function sighted(core: Core, kind: LimitKind, key: string, since: number | null, pane: PaneInfo | undefined, again: boolean): Promise<{ resetsAt: number | null; from: string } | null> {
  const now = core.deps.clock.now();
  if (pane?.status === 'working') return null;
  const mark = marksOf(core).get(key);
  // A line whose own reset time has passed tells of a limit that is over: no signal.
  if (fresh(mark, since) && (mark.resetsAt === null || mark.resetsAt > now)) return { resetsAt: mark.resetsAt !== null && mark.resetsAt <= now + RESET_HORIZON_MS ? mark.resetsAt : null, from: 'its record' };
  if (!pane) return null;
  try {
    const shown = bannerOf(kind, await core.deps.herdr.read(pane.paneId, BANNER_LINES), now);
    return shown && { resetsAt: again ? null : shown.resetsAt, from: 'its screen' };
  } catch {
    return null;
  }
}

/** Sets the hold on a kind when there is none (said once: `onNotice`), or fills in a reset time it did not have. */
function holdKind(core: Core, kind: LimitKind, resetsAt: number | null, probeMin: number): void {
  const { repo, clock } = core.deps;
  const hold = repo.getHold(kind);
  if (hold && (hold.resetsAt !== null || resetsAt === null)) return;
  if (hold) return repo.setHold({ ...hold, resetsAt, probeAt: null });
  repo.setHold({ kind, since: clock.now(), resetsAt, probeAt: resetsAt === null ? clock.now() + probeMin * 60_000 : null, asked: false });
  notice(core, holdText({ kind, resetsAt }));
}

/** The one ask a limit raises: the ticket waits on the human. Its text is the daemon's own. */
function raiseLimit(core: Core, key: string, runId: number, title: string): void {
  ticketTo(core.deps.repo, key, 'waiting_human');
  insertAsk(core, {
    ticket: key, runId, type: 'choice', title, options: [...LIMIT_OPTIONS], kind: 'limit', subject: null,
    body: 'keep waiting: drover goes on trying it when the limit resets, or probes for that. cancel: the ticket is cancelled.\nSee drover limits; drover limits clear <kind> tries now.',
  }, 'daemon');
}

/**
 * Parks the run for a limit of `kind` (its own agent's, or its seat's): its timers are dropped, its round, stops and state stay, its
 * pane stays open, and its ticket goes `limited`. A subscription kind is held and the run waits for the hold; an api kind's run waits 5,
 * 15, then 60 minutes by how often it was parked in a row. The `MAX_LIMITED`th park in a row asks the human instead of waiting unasked.
 */
function parkRun(core: Core, ticket: Ticket, run: StageRun, kind: LimitKind, found: { resetsAt: number | null; from: string }): void {
  const { repo, clock } = core.deps;
  const held = billed(ticket.config!, kind);
  const limitUntil = held ? found.resetsAt : clock.now() + API_WAITS_MIN[Math.min(run.limited, 2)]! * 60_000;
  core.dropTimers(run.id);
  repo.atomically(() => {
    repo.updateRun(run.id, { limited: run.limited + 1, limitUntil });
    ticketTo(repo, ticket.key, 'limited');
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'limit.hit', reason: `${kind} run ${run.id}: ${resetText(found.resetsAt)}, from ${found.from}` });
    if (run.limited + 1 >= MAX_LIMITED) raiseLimit(core, ticket.key, run.id, `${ticket.key}: ${kind} keeps hitting its limit`);
  });
  if (held) holdKind(core, kind, found.resetsAt, ticket.config!.limits.limitProbeMin);
}

/**
 * Whether the run is parked now for its agent's limit. Asked where a nudge or a stop is about to be carried out, for a run its record
 * marked, and before a run is interrupted (`pane` left out: only its record can say). False, with nothing changed, for a ticket that is
 * not active, a pane shown working, and a pane that cannot be read.
 */
export async function limited(core: Core, ticket: Ticket, run: StageRun, pane?: PaneInfo): Promise<boolean> {
  const kind = run.persona === null ? null : limitKind(ticket, run.persona);
  if (!kind || core.ticket(ticket.key).state !== 'active') return false;
  const found = await sighted(core, kind, `r${run.id}`, run.limitUntil, pane, run.limited > 0);
  if (!found) return false;
  parkRun(core, ticket, run, kind, found);
  return true;
}

/**
 * Before a seat ends `timed_out` or `interrupted` (seats.ts): whether its agent is limited instead. Then it ends `limited`, its pane
 * closed as any ended seat's, a successor with the same `try` is queued (the one retry is not used), and its stage run is parked as a
 * limited run of the seat's kind, so its ticket has a time at which it is tried.
 */
export async function seatLimited(core: Core, seat: Seat): Promise<boolean> {
  const { repo } = core.deps;
  const ticket = core.ticket(seat.ticket);
  const kind = limitKind(ticket, seat.persona);
  const run = repo.getRun(seat.runId);
  if (!kind || !run) return false;
  const panes = await core.snapshot();
  const found = await sighted(core, kind, `s${seat.id}`, seat.startedAt, (panes && ours(repo, core.foreign, seat.ticket, seat.paneId, panes)) ?? undefined, run.limited > 0);
  if (!found) return false;
  await endSeat(core, seat, 'limited', `${kind}: ${resetText(found.resetsAt)}, from ${found.from}`, panes);
  if (seat.role === 'keeper') { // it gets no successor and parks nothing: its run fails and its ticket goes on (remember.ts)
    if (billed(ticket.config!, kind)) holdKind(core, kind, found.resetsAt, ticket.config!.limits.limitProbeMin);
    return true;
  }
  repo.insertSeat({
    ticket: seat.ticket, runId: seat.runId, role: seat.role, persona: seat.persona, try: seat.try, round: seat.round, paneId: null, terminalId: null, state: 'queued', outcome: null,
    transcript: null, tokens: null, cacheTokens: null, startedAt: null, endedAt: null,
  });
  if (core.ticket(seat.ticket).state === 'active') parkRun(core, ticket, repo.getRun(run.id)!, kind, found);
  else if (billed(ticket.config!, kind)) holdKind(core, kind, found.resetsAt, ticket.config!.limits.limitProbeMin);
  return true;
}

/** Whether a limited turn of this ticket cost no turn of its ask: its kind is one that is held (`eligible`, supervisor.ts); an api kind's counts. */
export const freeTurn = (ticket: Ticket, turn: SupervisorRun): boolean => {
  const kind = turn.outcome === 'limited' ? limitKind(ticket, turn.persona) : null;
  return kind !== null && billed(ticket.config!, kind);
};

/**
 * Before a supervisor turn ends `timed_out` or `interrupted` (supervisor.ts): whether its agent is limited instead. Then it ends `limited`,
 * its pane closed, and a subscription kind is held; it is never resumed. An ask gets at most `MAX_LIMITED` such turns (`eligible`).
 */
export async function turnLimited(core: Core, turn: SupervisorRun): Promise<boolean> {
  const { repo } = core.deps;
  const ticket = core.ticket(turn.ticket);
  const kind = limitKind(ticket, turn.persona);
  if (!kind) return false;
  const panes = await core.snapshot();
  const again = repo.turnsForAsk(turn.askId).some(t => t.outcome === 'limited');
  const found = await sighted(core, kind, `t${turn.id}`, turn.startedAt, (panes && ours(repo, core.foreign, turn.ticket, turn.paneId, panes)) ?? undefined, again);
  if (!found) return false;
  await endTurn(core, turn, 'limited', `${kind}: ${resetText(found.resetsAt)}, from ${found.from}`, panes);
  if (billed(ticket.config!, kind)) holdKind(core, kind, found.resetsAt, ticket.config!.limits.limitProbeMin);
  return true;
}

/** The text of the hold on `kind` when one is in effect and the project bills the kind by subscription; else null. */
export function heldReason(repo: Repo, config: ProjectConfig, kind: AgentKind, now: number): string | null {
  if (kind !== 'claude' && kind !== 'codex' && kind !== 'fake') return null;
  const hold = repo.getHold(kind);
  return hold && billed(config, kind) && (hold.resetsAt === null || hold.resetsAt > now) ? holdText(hold) : null;
}

/**
 * The hold's text when `persona`'s agent may not start on this ticket now; null for no persona, and for a ticket whose latest run was
 * tried during the hold (`retry`: the probe; or its agent reported): that try is what the hold waits for, so its stage or its seat starts.
 */
export function heldFor(core: Core, ticket: Ticket, persona: string | undefined): string | null {
  const { repo, clock } = core.deps;
  const kind = persona === undefined || persona === 'human' ? null : limitKind(ticket, persona);
  const text = kind === null ? null : heldReason(repo, ticket.config!, kind, clock.now());
  const tried = text === null ? null : repo.runsFor(ticket.key).at(-1)?.limitUntil ?? null;
  return tried !== null && tried > repo.getHold(kind!)!.since && tried <= clock.now() ? null : text;
}

/** Whether `stage`'s agent may not start now (`startStage`'s park condition, and `schedule`'s). */
export const held = (core: Core, ticket: Ticket, stage: Stage): boolean =>
  (stage.owners?.length ? stage.owners.every(owner => heldFor(core, ticket, owner) !== null) : heldFor(core, ticket, stage.owner) !== null); // a panel: only when no reviewer of it could start

/** What a limited ticket waits on: its open run, the kind that is limited (its queued seat's, else its run's own), and whether the run has an agent of its own to try. */
function waitsOn(repo: Repo, ticket: Ticket): { run: StageRun; kind: LimitKind; own: boolean } | null {
  const run = openRun(repo, ticket.key);
  const seat = run && repo.liveSeats().find(s => s.runId === run.id && s.state === 'queued');
  const persona = seat?.persona ?? run?.persona;
  const kind = persona ? limitKind(ticket, persona) : null;
  return run && kind ? { run, kind, own: !seat && run.persona !== null } : null;
}

/** The limited tickets with what each waits on, the one limited longest first (by its run: the store keeps no time of the park). */
function waiting(core: Core): ({ ticket: Ticket } & NonNullable<ReturnType<typeof waitsOn>>)[] {
  const { repo } = core.deps;
  return repo.ticketRows().filter(t => t.state === 'limited').flatMap(t => {
    const ticket = core.ticket(t.key);
    const on = waitsOn(repo, ticket);
    return on ? [{ ticket, ...on }] : [];
  }).sort((a, b) => a.run.id - b.run.id);
}

/** When the runs of the hold's kind that were tried during it, and are not parked again, were tried: read from their `limitUntil` (a run that was interrupted or failed since is not one that went on). */
export function triedSince(core: Core, hold: LimitHold): number[] {
  const { repo, clock } = core.deps;
  // A paused ticket did not go on. A panel's run has no persona: its kind is that of its latest seat, the one that was tried.
  return repo.ticketRows().filter(t => t.state !== 'limited' && t.state !== 'paused').flatMap(t => {
    const runs = repo.runsFor(t.key).filter(r => r.state !== 'interrupted' && r.state !== 'failed' && r.limitUntil !== null && r.limitUntil > hold.since && r.limitUntil <= clock.now())
      .map(r => ({ r, persona: r.persona ?? repo.seatsForRun(r.id).at(-1)?.persona })).filter(x => x.persona !== undefined);
    const ticket = runs.length ? core.ticket(t.key) : null;
    return runs.filter(x => limitKind(ticket!, x.persona!) === hold.kind && billed(ticket!.config!, hold.kind)).map(x => x.r.limitUntil!);
  });
}

function dropHold(core: Core, kind: LimitKind, why: string): void {
  core.deps.repo.dropHold(kind);
  core.deps.repo.log({ ticket: null, actor: 'daemon', action: 'limit.reset', reason: `${kind}: ${why}` });
}

/**
 * Tries a limited ticket, only while its project has a slot and herdr can be read (else it stays `limited` for the next pass): it goes
 * `active` and its run's `limitUntil` is the time of this try. A ticket that waits for its seat only goes active. A run whose pane is
 * its own and at its input box is typed `AFTER_LIMIT`, and its round timer starts again. Otherwise a pane that is there is closed and
 * the stage starts again, in the same round: the run it starts takes the round, the last output and the limit count of this one.
 * Returns whether a try was made.
 */
async function retry(core: Core, w: ReturnType<typeof waiting>[number], probe = false): Promise<boolean> {
  const { repo, clock } = core.deps;
  const { ticket, run } = w;
  const panes = slotFree(repo, ticket, run.persona !== null) ? await core.snapshot() : null;
  if (!panes) return false;
  repo.updateRun(run.id, { limitUntil: clock.now() });
  ticketTo(repo, ticket.key, 'active');
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'limit.retry', reason: `run ${run.id}${probe ? ', as the probe' : ''}` });
  if (!w.own) return true;
  const pane = core.runPane(ticket, run, panes);
  const ready = pane !== undefined && run.state === 'working' && await notReady(core, pane.paneId, ticket.config!.personas[run.persona!]!.agent).then(why => why === null, () => false);
  if (ready) {
    core.startTimer(run.id);
    try {
      await sendPrompt(core, ticket, repo.getRun(run.id)!, { kind: 'nudge', text: AFTER_LIMIT }, panes);
      return true;
    } catch (e) {
      if (!(e instanceof PaneGone)) return core.failRun(ticket, run, e), true;
    }
  } else if (pane) await closePane(core, ticket.key, pane.paneId, panes);
  // What the stage's next run takes from this one is marked on it, and read where that run is recorded (stage-diff.ts `carried`):
  // also when the stage parks first (the token budget, a reconcile still due) and starts later.
  repo.updateRun(run.id, { lastOutput: `${LIMIT_OVER}${run.lastOutput ?? ''}` });
  const feedback = feedbackAfter(core, ticket, run, LIMIT_SENTENCE).filter(Boolean).join('\n\n');
  // A pane that went by itself (none, or gone as it was typed to) leaves its session to be resumed (resume.ts); one closed here does not:
  // no pane is closed in order to resume it.
  await restartStage(core, ticket, run, 'the limit is over and the pane could not be continued', feedback, ready || !pane); // the run it starts, now or once it is no longer parked, is the try (`carried`)
  return true;
}

/**
 * At the end of every `schedule`, from the store:
 * - a hold whose reset time has passed is dropped;
 * - a hold with no reset time: dropped once a run tried during it has not been parked again for `PROBE_SETTLE_MS`; after `HOLD_ASK_MS`
 *   it asks once, on the ticket limited longest; at its probe time, while no probe is settling, the run limited longest that can be tried is tried
 *   as the probe and the probe time moves on by `limit_probe_min` (it stays due while none can be), or, when no run waits on it, the hold is dropped;
 * - every limited ticket whose kind is not held for its project, and whose run's `limitUntil`, if any, has passed, is tried, the one
 *   limited longest first.
 */
export async function limitsPass(core: Core): Promise<void> {
  const { repo, clock } = core.deps;
  const now = clock.now();
  const live = new Set([...repo.liveRuns().map(r => `r${r.id}`), ...repo.liveSeats().map(s => `s${s.id}`), ...repo.liveTurns().map(t => `t${t.id}`)]);
  for (const key of marksOf(core).keys()) if (!live.has(key)) marksOf(core).delete(key);
  for (const hold of repo.holds()) {
    if (hold.resetsAt !== null) {
      if (hold.resetsAt <= now) dropHold(core, hold.kind, 'its reset time passed');
      continue;
    }
    const mine = () => waiting(core).filter(w => w.kind === hold.kind && billed(w.ticket.config!, hold.kind));
    const tries = triedSince(core, hold);
    if (tries.some(at => now - at >= PROBE_SETTLE_MS)) {
      dropHold(core, hold.kind, 'a run that was tried went on');
      continue;
    }
    const longest = mine()[0];
    if (!hold.asked && now - hold.since >= HOLD_ASK_MS && longest) {
      repo.atomically(() => {
        repo.setHold({ ...hold, asked: true });
        raiseLimit(core, longest.ticket.key, longest.run.id, `${hold.kind} has been limited for 5 hours with no reset time`);
      });
    }
    if (hold.probeAt === null || hold.probeAt > now || tries.length) continue;
    const waits = mine();
    if (!waits.length) {
      dropHold(core, hold.kind, 'no run waits on it');
      continue;
    }
    // The first that can be tried is the probe; when none can (no slot, herdr unread) the probe stays due for the next pass.
    for (const next of waits) {
      if (!(await retry(core, next, true))) continue;
      repo.setHold({ ...repo.getHold(hold.kind)!, probeAt: now + next.ticket.config!.limits.limitProbeMin * 60_000 });
      break;
    }
  }
  for (const w of waiting(core)) {
    if (heldReason(repo, w.ticket.config!, w.kind, now) === null && (w.run.limitUntil === null || w.run.limitUntil <= now)) await retry(core, w);
  }
}

/** `drover limits clear <kind>`: the hold is dropped and every limited run of the kind may be tried now; the pass that follows tries them. */
export function clearHold(core: Core, kind: LimitKind): void {
  const { repo, clock } = core.deps;
  if (repo.getHold(kind)) repo.dropHold(kind);
  repo.log({ ticket: null, actor: 'human', action: 'limit.clear', reason: kind });
  for (const w of waiting(core)) if (w.kind === kind) repo.updateRun(w.run.id, { limitUntil: clock.now() });
}

/**
 * A limited ticket's agent reported, and its `done` or `ask` was found to hold (engine.ts `agentDone`, asks.ts `raise`, which let it in
 * while its project has a slot: control.ts `requireAtWork`): it is not limited, so its ticket is active before the report is carried out.
 * A report that is refused never gets here, and changes nothing.
 */
export function agentReported(core: Core, runId: number): void {
  const { repo, clock } = core.deps;
  const run = repo.getRun(runId);
  const ticket = run && repo.getTicket(run.ticket);
  if (!run || ticket?.state !== 'limited') return;
  repo.updateRun(run.id, { limitUntil: clock.now() });
  ticketTo(repo, ticket.key, 'active');
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'limit.retry', reason: 'its agent reported' });
}

/**
 * The answer to a limit ask, from `answer` or from recovery, once. `cancel` cancels the ticket. `keep waiting`: the run's count starts
 * again, the hold on its kind is as new (its age and its ask), and the ticket is `limited` again with its `limitUntil` as it was.
 */
export async function answerLimit(core: Core, ticket: Ticket, ask: Ask): Promise<void> {
  const { repo, clock } = core.deps;
  if (ask.answer === 'cancel') return cancel(core, ticket, ask);
  const on = waitsOn(repo, ticket);
  const hold = on && repo.getHold(on.kind);
  repo.atomically(() => {
    if (ask.runId !== null) repo.updateRun(ask.runId, { limited: 0 });
    if (hold) repo.setHold({ ...hold, since: clock.now(), asked: false });
    if (ticket.state === 'waiting_human') ticketTo(repo, ticket.key, 'limited');
    logApplied(repo, ask);
  });
}

/** What `drover limits`, `drover daemon status` and the board's header show: the holds, the limited runs, and the near-limit warnings of windows not over yet. */
export function limitsView(repo: Repo, now: number): { holds: (LimitHold & { text: string })[]; limited: { ticket: string; runId: number; kind: LimitKind }[]; warnings: string[] } {
  const limited = repo.listTickets().filter(t => t.state === 'limited').flatMap(t => {
    const on = waitsOn(repo, t);
    return on ? [{ ticket: t.key, runId: on.run.id, kind: on.kind }] : [];
  });
  const warnings = (['claude', 'codex', 'fake'] as const).flatMap(kind => {
    const kept = repo.getMeta(`limit_warned_${kind}`);
    const w = kept === null ? null : JSON.parse(kept) as NonNullable<Usage['window']>;
    return w && (w.resetsAt === null || w.resetsAt > now) ? [warnText(kind, w)] : [];
  });
  return { holds: repo.holds().map(h => ({ ...h, text: holdText(h) })), limited, warnings };
}
