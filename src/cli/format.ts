import { SUMMARY_HEADING } from '../engine/heading';
import type { Ask, Audience, LogEntry, PrRow, Seat, StageRun, Ticket, Worktree } from '../types';

/** `otherFlow`: the daemon's word that the ticket's flow is another than its project's default one. */
export type TicketRow = Omit<Ticket, 'config'> & { runCount?: number; otherFlow?: boolean };

/**
 * Text from tickets, agents and logs is data: no control character may reach a plain-output line or
 * the terminal, and neither may an invisible format character (bidi overrides, zero-width marks) or a
 * Unicode line or paragraph separator.
 */
export const plain = (text: string): string => String(text).replace(/[\x00-\x1f\x7f-\x9f\p{Cf}\p{Zl}\p{Zp}]/gu, '?');

/**
 * What remembering an approval means, said wherever it is offered or confirmed (the board's reason line and an ask's detail, `drover answer`'s
 * usage and what it prints after `--remember`).
 */
export const RULE_LASTS = 'A standing rule outlasts this ticket: in every later ticket of the project it lets this persona, lacking run_tests or read_code, run this exact command from this repo and folder with no ask for that power; never-auto commands, important changes, the scope fence and the stage\'s diff check still ask, and it runs whatever the files hold then. drover rules remove <id> --why <text> drops it.';

const stateLabel = (t: TicketRow): string => (t.state === 'queued' && t.runCount ? 'queued (slot)' : t.state);

/** A ticket's key, state and stage; its kind too when it is a one-off loop or a review, and its flow when that is another than its project's default one. */
export const ticketLine = (t: TicketRow): string =>
  plain(`${t.key}  ${stateLabel(t)}  ${t.stageId ?? '-'}${t.kind === 'ticket' ? '' : `  ${t.kind}`}${t.otherFlow ? `  flow ${t.flow}` : ''}`);

/**
 * Who an ask is for, as the inbox, `ticket show` and the board put it before its title: none for engineering (so a project that never
 * names an audience reads as it always did), `[product] ` or `[design] `. A label only: drover sends nothing to anyone.
 */
export const audienceTag = (a: Audience): string => (a === 'engineering' ? '' : `[${a}] `);

export const askLine = (a: Ask): string => plain(`#${a.id}  ${a.ticket}  ${a.type}  ${audienceTag(a.audience)}${a.title}`);

const PROPOSAL_CAP = 60;

/** What an inbox line shows of a row (engine/views.ts `InboxRow`; the CLI an agent runs loads no engine code). */
export type InboxLineRow = Pick<Ask, 'id' | 'ticket' | 'type' | 'title' | 'audience'> & { mark: string; proposal: { id: number; answer: string; sourceOk: boolean } | null };

/**
 * An inbox row: its mark, the ask (its audience's tag before the title), and the supervisor's open proposal with its id (what `drover accept`
 * takes) cut to PROPOSAL_CAP characters, said when its source was not found.
 */
export function inboxLine(r: InboxLineRow): string {
  const p = r.proposal;
  const answer = p === null ? '' : [...p.answer].length > PROPOSAL_CAP ? `${[...p.answer].slice(0, PROPOSAL_CAP - 1).join('')}…` : p.answer;
  return plain(`${r.mark} #${r.id}  ${r.ticket}  ${r.type}  ${audienceTag(r.audience)}${r.title}${p === null ? '' : `  proposed #${p.id}${p.sourceOk ? '' : ' (no source)'}: ${answer}`}`);
}

export interface FailedRow { key: string; stageId: string | null; reason: string }

/** A failed ticket in the inbox with no open `failed` ask, so this line is how the human hears of it. */
export const failedLine = (f: FailedRow): string => plain(`!  ${f.key}  failed  ${f.reason}`);

export interface CloseRow { repo: string; path: string; outcome: 'removed' | 'gone' | 'dirty' | 'failed' | 'unread' }

const CLOSE_TEXT: Record<CloseRow['outcome'], (path: string) => string> = {
  removed: () => 'removed',
  gone: path => `its workspace is gone from herdr; nothing was removed (${path})`,
  dirty: path => `kept: it has uncommitted changes (${path})`,
  failed: path => `kept: herdr could not remove it; see the ticket's log (${path})`,
  unread: path => `kept: herdr could not be read (${path})`,
};

/** What `ticket close` did, one line per worktree the ticket still had. */
export const closeText = (key: string, rows: CloseRow[]): string =>
  [`${key} closed`, ...(rows.length ? rows.map(r => plain(`  ${r.repo}  ${CLOSE_TEXT[r.outcome](r.path)}`)) : ['  no worktrees left'])].join('\n');

export const logLine = (e: LogEntry): string => plain(`${new Date(e.ts).toISOString()}  ${e.actor}  ${e.action}  ${e.reason ?? ''}`);

export const projectLine = (p: { name: string; path: string }): string => plain(`${p.name}  ${p.path}`);

export const runLine = (r: StageRun): string =>
  plain(`  ${String(r.n).padStart(2, '0')} ${r.stageId}  ${r.state}  ${r.proof ?? '-'}  round ${r.round}`);

/** A pull request of a ticket: its repo, where drover is with it, and its link once there is one. The link is text here, shown cleaned. */
export const prLine = (p: Pick<PrRow, 'repo' | 'state' | 'url'>): string => plain(`  ${p.repo}  ${p.state}  ${p.url ?? '-'}`);

/** A reviewer or a judge of a ticket: its role and persona, its state (its outcome once it ended) and which try it is. */
export const seatLine = (s: Pick<Seat, 'role' | 'persona' | 'state' | 'outcome' | 'try'>): string => plain(`  ${s.role} ${s.persona}  ${s.outcome ?? s.state}  try ${s.try}`);

const BODY_CAP = 40;

/**
 * An ask's body, indented four spaces, each line cleaned on its own, capped at BODY_CAP lines. In a
 * gate ask, drover's own text above the agent's summary (the scope a human approves) is never cut:
 * the cap counts from SUMMARY_HEADING on. A block ask is shown whole: its screen's last lines and the
 * answer hint are what the human answers from (its screen is capped in bytes when it is raised).
 * A grant ask's lines that say what an approval grants are never cut either.
 */
export function bodyLines(ask: Pick<Ask, 'body' | 'kind'>): string[] {
  const all = ask.body.split(/\r\n|\r|\n/);
  while (all.length && all[all.length - 1] === '') all.pop();
  // A grant ask's own lines (what is approved) end at its first empty line, or with the body.
  const grant = ask.kind === 'grant' ? (all.includes('') ? all.indexOf('') : all.length) : 0;
  const head = ask.kind === 'gate' ? all.indexOf(SUMMARY_HEADING) + 1 : ask.kind === 'block' ? all.length : grant;
  const rest = all.length - head;
  const out = all.slice(0, head + BODY_CAP).map(l => plain(`    ${l}`));
  if (rest > BODY_CAP) out.push(`    … (${rest - BODY_CAP} more lines; use --json)`);
  return out;
}

/** Token counts as the CLI and the budget asks show them: `1,204,331`. */
export const tokenCount = (x: number): string => x.toLocaleString('en-US');

/** A duration as `1h 02m`. */
const duration = (ms: number): string => `${Math.floor(ms / 3_600_000)}h ${String(Math.floor(ms / 60_000) % 60).padStart(2, '0')}m`;

/** What `drover stats` shows (engine/views.ts `stats`). */
export interface StatsData {
  personas: { persona: string; stage: string; runs: number; passes: number; rejects: number; attempts: number; tokens: number | null; ms: number }[];
  supervisors: { project: string; turns: number; proposals: number; applied: number; tokens: number | null }[];
}

const STAT_HEAD = ['persona', 'stage', 'runs', 'passes', 'rejects', 'attempts', 'tokens', 'time'];

/** `drover stats`: a table of the persona and stage rows (none: no table), then one line per project's supervisor. */
export function statsText(s: StatsData): string {
  const known = (n: number | null) => (n === null ? 'unknown' : tokenCount(n));
  const cells = [STAT_HEAD, ...s.personas.map(r => [r.persona, r.stage, ...[r.runs, r.passes, r.rejects, r.attempts].map(String), known(r.tokens), duration(r.ms)])];
  const widths = STAT_HEAD.map((_, i) => Math.max(...cells.map(c => c[i]!.length)));
  const table = s.personas.length ? cells.map(c => c.map((x, i) => (i === c.length - 1 ? x : x.padEnd(widths[i]!))).join('  ')) : [];
  const sup = s.supervisors.map(x => `supervisor ${x.project}: ${x.turns} turns, ${x.proposals} proposals, ${x.applied} applied, ${known(x.tokens)} tokens`);
  return [...table, ...sup].map(plain).join('\n');
}

/** The ticket's tokens against its budget (cache reads shown, not counted), or that they are not known. */
export const tokensLine = (b: { tokens: number | null; cacheTokens: number | null; budget: number | null }): string =>
  (b.tokens === null ? 'tokens unknown' : `tokens ${tokenCount(b.tokens)} of ${tokenCount(b.budget ?? 0)} (cache ${tokenCount(b.cacheTokens ?? 0)})`);

export function showText(s: {
  ticket: TicketRow; runs: StageRun[]; asks: Ask[]; worktrees: Worktree[]; tokens: number | null; cacheTokens: number | null; budget: number | null; prs?: PrRow[]; seats?: Seat[];
}): string {
  const lines = [ticketLine({ ...s.ticket, runCount: s.runs.length }), tokensLine(s)];
  if (s.prs?.length) lines.push('pull requests:', ...s.prs.map(prLine));
  if (s.runs.length) lines.push('runs:', ...s.runs.map(runLine));
  if (s.seats?.length) lines.push('reviewers and judges:', ...s.seats.map(seatLine));
  if (s.asks.length) lines.push('asks:', ...s.asks.flatMap(a => [`  ${askLine(a)}`, ...(a.state === 'open' ? bodyLines(a) : [])]));
  if (s.worktrees.length) lines.push('worktrees:', ...s.worktrees.map(w => plain(`  ${w.repo}  ${w.path}`)));
  return lines.join('\n');
}

/** What `drover limits` and `drover daemon status` show (engine/limits.ts `limitsView`): texts of drover's own, shown cleaned all the same. */
export interface LimitsData { holds: { kind: string; text: string }[]; limited: { ticket: string; runId: number; kind: string }[]; warnings: string[] }

/** The holds and the near-limit warnings, as the board's header says them. */
export const limitTexts = (l: LimitsData): string[] => [...l.holds.map(h => h.text), ...l.warnings].map(plain);

/** `drover limits`: each hold and warning, then each limited run. */
export const limitsText = (l: LimitsData): string =>
  [...limitTexts(l), ...l.limited.map(r => plain(`limited: ${r.ticket} (run ${r.runId}, ${r.kind})`))].join('\n') || 'no limit is in effect';
