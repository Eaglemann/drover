/**
 * The board's keys (spec section 11 "Board and inbox pane"): pure, from the UI state, a key and the
 * daemon's board view to the next UI state and at most one request. Nothing here reaches the
 * terminal; render.ts cleans what it shows.
 *
 * The view's shape is declared here, not imported from engine/views.ts: the CLI loads this module,
 * and the CLI an agent runs loads no engine code (a type test holds the two shapes together).
 */
import { plain } from '../cli/format';

export type Mark = '*' | '^' | '=' | '!' | ' ';
export interface BoardTicket { key: string; title: string; stageId: string; mark: Mark; takenOver: boolean; auto: boolean | null }
export interface BoardAsk {
  id: number; ticket: string; type: 'approve' | 'question' | 'task' | 'choice'; title: string; body: string; options: string[]; kind: string;
  mark: '^' | '!'; proposal: { id: number; answer: string; source: string; sourceOk: boolean } | null;
}
export interface BoardProject {
  name: string; active: number; maxActive: number; agents: number; maxAgents: number; auto: boolean;
  supervisor: { persona: string | null; working: boolean; over: boolean; tokens: number | null; cap: number };
  columns: string[]; tickets: BoardTicket[]; inbox: BoardAsk[];
}
export interface BoardView { projects: BoardProject[] }

export interface Ui {
  project: number; focus: 'board' | 'inbox'; row: number;
  mode: 'list' | 'detail' | { input: 'answer' | 'edit' | 'note' | 'move'; text: string } | { confirm: 'cancel' }; status: string | null;
}
export type Request = { method: string; params: Record<string, unknown> };

/** The board's columns, each with its tickets in view order; a ticket at a stage that is no column is shown in the first. */
export function columnsOf(p: BoardProject): { id: string; tickets: BoardTicket[] }[] {
  const cols = (p.columns.length ? p.columns : ['']).map(id => ({ id, tickets: [] as BoardTicket[] }));
  for (const t of p.tickets) (cols.find(c => c.id === t.stageId) ?? cols[0]!).tickets.push(t);
  return cols;
}

/** The order the board's rows run in: column by column, each top to bottom. */
export const boardOrder = (p: BoardProject): BoardTicket[] => columnsOf(p).flatMap(c => c.tickets);

const clamp = (n: number, len: number) => Math.max(0, Math.min(n, len - 1));

/** What the UI points at: its project, and on the board a ticket, in the inbox an ask and the ask's ticket. */
export function selection(view: BoardView, ui: Ui): { project?: BoardProject; ticket?: BoardTicket; ask?: BoardAsk; row: number } {
  const project = view.projects[clamp(ui.project, view.projects.length)];
  if (!project) return { row: 0 };
  if (ui.focus === 'inbox') {
    const row = clamp(ui.row, project.inbox.length);
    const ask = project.inbox[row];
    return { project, ask, ticket: ask && project.tickets.find(t => t.key === ask.ticket), row };
  }
  const order = boardOrder(project);
  const row = clamp(ui.row, order.length);
  return { project, ticket: order[row], row };
}

const req = (method: string, params: Record<string, unknown>): Request => ({ method, params });
const MOVES = new Set(['up', 'k', 'down', 'j', 'tab', '[', ']']);

/** A key typed into a line input: one character that `plain` keeps (no control, format or separator character). */
const typed = (key: string) => [...key].length === 1 && plain(key) === key;

/** The request `enter` makes of a line input, or none when it does not apply. */
function submit(kind: 'answer' | 'edit' | 'note' | 'move', text: string, s: ReturnType<typeof selection>): Request | undefined {
  const { ask, ticket } = s;
  if (kind === 'move') return ticket && text ? req('ticket.move', { key: ticket.key, stage: text }) : undefined;
  if (!ask) return undefined;
  if (kind === 'answer') return text ? req('ask.answer', { id: ask.id, answer: text }) : undefined;
  // The supervisor's text unchanged goes as the proposal accepted (delivered as a note, never typed); only the human's own text is an answer.
  if (kind === 'edit') return !ask.proposal || !text ? undefined : text === ask.proposal.answer ? req('ask.accept', { id: ask.id }) : req('ask.answer', { id: ask.id, answer: text });
  const answer = ask.type === 'approve' ? 'reject' : 'fail';
  return req('ask.answer', text ? { id: ask.id, answer, note: text } : { id: ask.id, answer });
}

export function press(ui: Ui, key: string, view: BoardView): { ui: Ui; send?: Request; quit?: true } {
  const s = selection(view, ui);
  const { project, ticket, ask } = s;
  const list: Ui = { ...ui, mode: 'list' };
  const mode = ui.mode;
  if (typeof mode === 'object' && 'confirm' in mode) return key === 'y' && ticket ? { ui: list, send: req('ticket.cancel', { key: ticket.key }) } : { ui: list };
  if (typeof mode === 'object') {
    if (key === 'esc') return { ui: list };
    if (key === 'backspace') return { ui: { ...ui, mode: { ...mode, text: [...mode.text].slice(0, -1).join('') } } };
    if (key === 'enter') {
      const send = submit(mode.input, mode.text, s);
      return send ? { ui: list, send } : { ui };
    }
    return typed(key) ? { ui: { ...ui, mode: { ...mode, text: mode.text + key } } } : { ui };
  }
  if (key === 'q') return { ui, quit: true };
  if (mode === 'detail' && key === 'esc') return { ui: list };
  if (mode === 'detail' && (MOVES.has(key) || key === 'o')) return { ui };
  const len = !project ? 0 : ui.focus === 'inbox' ? project.inbox.length : project.tickets.length;
  const input = (kind: 'answer' | 'edit' | 'note' | 'move', text = '') => ({ ui: { ...ui, mode: { input: kind, text } } });
  const send = (method: string, params: Record<string, unknown>) => ({ ui, send: req(method, params) });
  switch (key) {
    case 'up': case 'k': return { ui: { ...ui, row: clamp(s.row - 1, len) } };
    case 'down': case 'j': return { ui: { ...ui, row: clamp(s.row + 1, len) } };
    case 'tab': return { ui: { ...ui, focus: ui.focus === 'board' ? 'inbox' : 'board', row: 0 } };
    case '[': case ']': return { ui: { ...ui, project: clamp(ui.project + (key === ']' ? 1 : -1), view.projects.length), row: 0 } };
  }
  if (project && key === 'A') return send('auto.set', { project: project.name, on: !project.auto });
  if (ask) {
    if (key === 'enter' && (ask.type === 'approve' || ask.type === 'task' || ask.proposal)) return send('ask.accept', { id: ask.id });
    if (key === 'a') return input('answer');
    if (key === 'e' && ask.proposal) return input('edit', ask.proposal.answer);
    if (key === 'r' && (ask.type === 'approve' || ask.type === 'task')) return input('note');
  }
  if ((ask || (ui.focus === 'board' && ticket)) && key === 'o') return { ui: { ...ui, mode: 'detail' } };
  if (!ticket) return { ui };
  const k = { key: ticket.key };
  switch (key) {
    case 'g': return ticket.mark === ' ' || ticket.mark === '!' ? { ui } : send('ticket.focus', k); // no agent pane to go to
    case 't': return ticket.takenOver ? send('ticket.handback', k) : ticket.mark === '*' || ticket.mark === '^' ? send('ticket.takeover', k) : { ui };
    case 'p': return send(ticket.mark === '=' ? 'ticket.resume' : 'ticket.pause', k);
    case 'x': return { ui: { ...ui, mode: { confirm: 'cancel' } } };
    case 'm': return input('move');
    case 'd': return send('ticket.diff', k);
    case 'T': return send('auto.set', { ticket: ticket.key, on: !(ticket.auto ?? project!.auto) });
  }
  return { ui };
}

/**
 * The UI after a poll brought `after`: the selection stays on the same project and the same ask or
 * ticket as rows come and go. An input, a confirm or a detail whose ask or ticket is gone, or an edit
 * whose proposal changed, is dropped with a word on the status line, so nothing is sent for what the
 * human did not see.
 */
export function follow(ui: Ui, before: BoardView, after: BoardView): Ui {
  const was = selection(before, ui);
  if (!was.project) return ui;
  const project = after.projects.findIndex(p => p.name === was.project!.name);
  const p = after.projects[project];
  const row = !p ? -1 : ui.focus === 'inbox' ? p.inbox.findIndex(a => a.id === was.ask?.id) : boardOrder(p).findIndex(t => t.key === was.ticket?.key);
  const at: Ui = { ...ui, project: project < 0 ? ui.project : project, row: row < 0 ? ui.row : row };
  if (ui.mode === 'list') return at;
  const what = ui.focus === 'inbox' ? (was.ask ? `ask ${was.ask.id} is no longer open` : null) : (was.ticket ? `${was.ticket.key} is no longer on the board` : null);
  if (row < 0) return what === null ? { ...at, mode: 'list' } : { ...at, mode: 'list', status: what };
  const edit = typeof ui.mode === 'object' && 'input' in ui.mode && ui.mode.input === 'edit';
  if (edit && p!.inbox[row]!.proposal?.answer !== was.ask!.proposal?.answer) return { ...at, mode: 'list', status: `the proposal for ask ${was.ask!.id} changed` };
  return at;
}
