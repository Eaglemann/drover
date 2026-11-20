import { SUMMARY_HEADING } from '../engine/heading';
import type { Ask, LogEntry, StageRun, Ticket, Worktree } from '../types';

export type TicketRow = Omit<Ticket, 'config'> & { runCount?: number };

/**
 * Text from tickets, agents and logs is data: no control character may reach a plain-output line or
 * the terminal, and neither may an invisible format character (bidi overrides, zero-width marks) or a
 * Unicode line or paragraph separator.
 */
export const plain = (text: string): string => String(text).replace(/[\x00-\x1f\x7f-\x9f\p{Cf}\p{Zl}\p{Zp}]/gu, '?');

const stateLabel = (t: TicketRow): string => (t.state === 'queued' && t.runCount ? 'queued (slot)' : t.state);

export const ticketLine = (t: TicketRow): string => plain(`${t.key}  ${stateLabel(t)}  ${t.stageId ?? '-'}`);

export const askLine = (a: Ask): string => plain(`#${a.id}  ${a.ticket}  ${a.type}  ${a.title}`);

export interface FailedRow { key: string; stageId: string | null; reason: string }

/** A failed ticket in the inbox: it raised no ask, so this line is how the human hears of it. */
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

const BODY_CAP = 40;

/**
 * An ask's body, indented four spaces, each line cleaned on its own, capped at BODY_CAP lines. In a
 * gate ask, drover's own text above the agent's summary (the scope a human approves) is never cut:
 * the cap counts from SUMMARY_HEADING on. A block ask is shown whole: its screen's last lines and the
 * answer hint are what the human answers from (its screen is capped in bytes when it is raised).
 * A grant ask's lines that say what an approval grants are never cut either.
 */
function bodyLines(ask: Ask): string[] {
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

/** The ticket's tokens against its budget (cache reads shown, not counted), or that they are not known. */
export const tokensLine = (b: { tokens: number | null; cacheTokens: number | null; budget: number | null }): string =>
  (b.tokens === null ? 'tokens unknown' : `tokens ${tokenCount(b.tokens)} of ${tokenCount(b.budget ?? 0)} (cache ${tokenCount(b.cacheTokens ?? 0)})`);

export function showText(s: { ticket: TicketRow; runs: StageRun[]; asks: Ask[]; worktrees: Worktree[]; tokens: number | null; cacheTokens: number | null; budget: number | null }): string {
  const lines = [ticketLine({ ...s.ticket, runCount: s.runs.length }), tokensLine(s)];
  if (s.runs.length) lines.push('runs:', ...s.runs.map(runLine));
  if (s.asks.length) lines.push('asks:', ...s.asks.flatMap(a => [`  ${askLine(a)}`, ...(a.state === 'open' ? bodyLines(a) : [])]));
  if (s.worktrees.length) lines.push('worktrees:', ...s.worktrees.map(w => plain(`  ${w.repo}  ${w.path}`)));
  return lines.join('\n');
}
