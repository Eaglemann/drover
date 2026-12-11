import { plain } from '../cli/format';
import type { Ask, Ticket } from '../types';
import type { Core } from './core';
import type { Repo } from '../store/repo';

const graphemes = new Intl.Segmenter();

/** `text` cleaned (`plain`) and cut to `cells` between whole characters, a cut ending in `…`; a text that fits is returned as is, not padded. */
export function cut(text: string, cells: number): string {
  const clean = plain(text);
  if (Bun.stringWidth(clean) <= cells) return clean;
  const kept: [string, number][] = [];
  let used = 0;
  for (const { segment } of graphemes.segment(clean)) {
    const w = Bun.stringWidth(segment);
    if (used + w > cells - 1) break;
    kept.push([segment, w]);
    used += w;
  }
  return kept.map(k => k[0]).join('') + '…';
}

const LABEL_CELLS = 60;

export const workspaceLabel = (key: string, repo: string): string => cut(`${key} ${repo}`, LABEL_CELLS);
export const runLabel = (key: string, stage: string, persona: string): string => cut(`${key} ${stage} ${persona}`, LABEL_CELLS);
export const seatLabel = (key: string, stage: string, role: string, persona: string): string => cut(`${key} ${stage} ${role} ${persona}`, LABEL_CELLS);
export const turnLabel = (key: string): string => cut(`${key} supervisor`, LABEL_CELLS);

/** Awaits a herdr call that only names or announces; when herdr refuses it, the refusal is logged (`herdr.error`) and nothing is thrown. */
export async function quietly(core: { deps: { repo: Repo } }, ticket: string | null, what: string, call: () => Promise<void>): Promise<void> {
  try {
    await call();
  } catch {
    core.deps.repo.log({ ticket, actor: 'daemon', action: 'herdr.error', reason: what });
  }
}

/** Whether herdr is told when this ticket needs the human or is done: on unless the project says `notifications: false`; a snapshot from before reads as on. */
export const notifies = (ticket: Ticket): boolean => ticket.config?.notifications !== false;

const PING_CELLS = 80;

/** Tells herdr the ticket of `ask` needs the human: its type and title, never its body. Returns at once; herdr's answer is not waited for. */
export function askPing(core: Core, ask: Ask): void {
  const ticket = core.deps.repo.getTicket(ask.ticket);
  if (!ticket || !notifies(ticket)) return;
  void quietly(core, ask.ticket, 'notify', () => core.deps.herdr.notify(plain(`${ask.ticket} needs you`), cut(`${ask.type}: ${ask.title}`, PING_CELLS), 'request'));
}

/** Tells herdr the ticket is done. Returns at once; herdr's answer is not waited for. */
export function donePing(core: Core, key: string): void {
  const ticket = core.deps.repo.getTicket(key);
  if (!ticket || !notifies(ticket)) return;
  void quietly(core, key, 'notify', () => core.deps.herdr.notify(plain(`${key} done`), null, 'done'));
}
