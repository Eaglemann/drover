import type { Ask, LogEntry, StageRun, Ticket, Worktree } from '../types';

export type TicketRow = Omit<Ticket, 'config'> & { runCount?: number };

/** Text from tickets, agents and logs is data: no control character may reach a plain-output line or the terminal. */
export const plain = (text: string): string => String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, '?');

const stateLabel = (t: TicketRow): string => (t.state === 'queued' && t.runCount ? 'queued (slot)' : t.state);

export const ticketLine = (t: TicketRow): string => plain(`${t.key}  ${stateLabel(t)}  ${t.stageId ?? '-'}`);

export const askLine = (a: Ask): string => plain(`#${a.id}  ${a.ticket}  ${a.type}  ${a.title}`);

export const logLine = (e: LogEntry): string => plain(`${new Date(e.ts).toISOString()}  ${e.actor}  ${e.action}  ${e.reason ?? ''}`);

export const projectLine = (p: { name: string; path: string }): string => plain(`${p.name}  ${p.path}`);

export const runLine = (r: StageRun): string =>
  plain(`  ${String(r.n).padStart(2, '0')} ${r.stageId}  ${r.state}  ${r.proof ?? '-'}  round ${r.round}`);

export function showText(s: { ticket: TicketRow; runs: StageRun[]; asks: Ask[]; worktrees: Worktree[] }): string {
  const lines = [ticketLine({ ...s.ticket, runCount: s.runs.length })];
  if (s.runs.length) lines.push('runs:', ...s.runs.map(runLine));
  if (s.asks.length) lines.push('asks:', ...s.asks.map(a => `  ${askLine(a)}`));
  if (s.worktrees.length) lines.push('worktrees:', ...s.worktrees.map(w => plain(`  ${w.repo}  ${w.path}`)));
  return lines.join('\n');
}
