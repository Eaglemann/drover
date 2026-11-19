import type { Ask, LogEntry, StageRun, Ticket, Worktree } from '../types';

export type TicketRow = Omit<Ticket, 'config'> & { runCount?: number };

const stateLabel = (t: TicketRow): string => (t.state === 'queued' && t.runCount ? 'queued (slot)' : t.state);

export const ticketLine = (t: TicketRow): string => `${t.key}  ${stateLabel(t)}  ${t.stageId ?? '-'}`;

export const askLine = (a: Ask): string => `#${a.id}  ${a.ticket}  ${a.type}  ${a.title}`;

export const logLine = (e: LogEntry): string => `${new Date(e.ts).toISOString()}  ${e.actor}  ${e.action}  ${e.reason ?? ''}`;

export const runLine = (r: StageRun): string =>
  `  ${String(r.n).padStart(2, '0')} ${r.stageId}  ${r.state}  ${r.proof ?? '-'}  round ${r.round}`;

export function showText(s: { ticket: TicketRow; runs: StageRun[]; asks: Ask[]; worktrees: Worktree[] }): string {
  const lines = [ticketLine({ ...s.ticket, runCount: s.runs.length })];
  if (s.runs.length) lines.push('runs:', ...s.runs.map(runLine));
  if (s.asks.length) lines.push('asks:', ...s.asks.map(a => `  ${askLine(a)}`));
  if (s.worktrees.length) lines.push('worktrees:', ...s.worktrees.map(w => `  ${w.repo}  ${w.path}`));
  return lines.join('\n');
}
