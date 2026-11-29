/**
 * The board's keys (spec section 11 "Board and inbox pane"): pure, from the UI state, a key and the
 * daemon's board view to the next UI state and at most one request. Nothing here reaches the
 * terminal; render.ts cleans what it shows.
 *
 * The view's shape is declared here, not imported from engine/views.ts: the CLI loads this module,
 * and the CLI an agent runs loads no engine code (a type test holds the two shapes together).
 */
import { plain, RULE_LASTS } from '../cli/format';

export type Mark = '*' | '^' | '~' | '=' | '!' | 'z' | ' ';
/** `prs`: the links of the ticket's open pull requests; `seats`: its reviewers and judges that have not ended; `held`: the limit hold a queued ticket waits for, else null. */
export interface BoardTicket { key: string; title: string; stageId: string; mark: Mark; takenOver: boolean; auto: boolean | null; prs: string[]; seats: number; held: string | null; vaultFailed: boolean }
/** A review of someone else's pull request, in the row under the columns; `url`: the pull request's link, '' when none is stored. */
export interface BoardReview { key: string; title: string; stageId: string; mark: Mark; takenOver: boolean; auto: boolean | null; url: string }
export interface BoardAsk {
  id: number; ticket: string; type: 'approve' | 'question' | 'task' | 'choice'; title: string; body: string; options: string[]; kind: string;
  mark: '^' | '!'; proposal: { id: number; answer: string; source: string; sourceOk: boolean } | null;
  /** Who it is for: its tag (cli/format.ts `audienceTag`) stands before its title in its row and its detail. */
  audience: 'product' | 'design' | 'engineering';
  /** What the ask is about, where it has one: on a `vault` ask, the revert its approval would undo. */
  subject?: string | null;
  /** Approving it may also make a standing rule of its one shell command (engine/grants.ts `rememberable`): the reason line offers `REMEMBER`. */
  rememberable?: boolean;
}
export interface BoardProject {
  name: string; active: number; maxActive: number; agents: number; maxAgents: number; auto: boolean;
  supervisor: { persona: string | null; working: boolean; over: boolean; tokens: number | null; cap: number };
  /** `flows`: the tickets of every flow but the project's default one, a row each under the columns. */
  columns: string[]; tickets: BoardTicket[]; flows: { name: string; tickets: BoardTicket[] }[]; reviews: BoardReview[]; inbox: BoardAsk[];
  /** The limit holds and near-limit warnings the header shows, as texts. */
  limits: string[];
}
export interface BoardView { projects: BoardProject[] }

export interface Ui {
  project: number; focus: 'board' | 'inbox'; row: number;
  /** `seen`, on a reason line: it was opened from the ask's detail, with the whole command on screen (app.ts holds that): only such a line takes `REMEMBER`. */
  mode: 'list' | 'detail' | { input: Line; text: string; seen?: true } | { confirm: Confirm }; status: string | null;
  /** In the detail, the first line shown. */
  scroll?: number;
  /**
   * In the detail of an ask, the id of the proposal it showed when it opened (null: none); `enter` accepts only that one. In the
   * confirm of a proposed cancel, the proposal it is for.
   */
  shown?: number | null;
  /**
   * Why the open input or detail can no longer be acted on (its ask or ticket went, its proposal was
   * replaced, or the daemon was away): it is kept on screen, sends nothing, and `esc` closes it. It is
   * not closed for the human, since keys typed into a line that vanished would run as board commands.
   */
  stale?: string;
  /** A dropped paste's rest is being thrown away (app.ts): the status line says so, whatever the mode, until esc. */
  held?: true;
  /** The herdr pane this board runs in (app.ts sets it once at start; none outside herdr): `v` opens a pull request beside it, `n` an editor. */
  pane?: string;
  /**
   * The selected item went away and the selection now rests on the one that took its row (`follow`),
   * said as `the selection moved to …`: the next key that would act on it is not acted on, so a key
   * meant for the item that went is never taken for its neighbour. A move clears it.
   */
  moved?: string;
}
export type Request = { method: string; params: Record<string, unknown> };
/** The line inputs. `why`: the human's reason for an approval, sent with `approve`. */
export type Line = 'answer' | 'edit' | 'note' | 'move' | 'why';
/** The kinds of approve ask whose approval needs a reason: the engine's `WHY_KINDS` (engine/why.ts), kept here since this module loads no engine code (a test holds the two equal). */
export const BOARD_WHY_KINDS = ['grant', 'diff', 'budget'];
/** Whether approving `ask` needs a reason (engine/why.ts `needsWhy`): one of those kinds, or a `vault` ask that restores a reverted write. */
export const whyAsked = (ask: BoardAsk): boolean => ask.type === 'approve' && (BOARD_WHY_KINDS.includes(ask.kind) || (ask.kind === 'vault' && ask.subject != null));
export const WHY_HINT = 'type your reason, then enter; esc leaves the ask open';
/** The longest reason the daemon keeps: the engine's `MAX_WHY` (a test holds the two equal). */
export const BOARD_MAX_WHY = 300;
export const WHY_LONG = `a reason is at most ${BOARD_MAX_WHY} characters; shorten it, then enter`;
/** What the board says when the daemon refuses an approval for its missing reason (`why_required`), in the board's own keys. */
export const WHY_NEEDED = 'this approval needs your reason: enter or w opens a line for it';
/** The length of a typed reason as the daemon will count it (engine/why.ts `cleanWhy`): characters, runs of white space once, the ends trimmed. */
export const whyLength = (text: string): number => [...text.replace(/\s+/g, ' ').trim()].length;
/**
 * The word that, typed at the very start of the reason line of a rememberable ask, also makes a standing rule (`--remember`): never a key
 * of its own, so that no key held down or pressed by mistake keeps a rule. On any other ask it is part of the reason.
 */
export const REMEMBER = 'remember:';
export const REMEMBER_HINT = `type your reason, then enter; start it with ${REMEMBER} to keep a standing rule; esc leaves the ask open. ${RULE_LASTS}`;
/** What a reason line that cannot take the word says once it is typed there: it sends nothing. Whole at 80 columns, as the hint line shows it. */
export const REMEMBER_UNSEEN = `${REMEMBER} needs the whole command on screen: esc, o, j/k, w; nothing sent`;
/** What a reason line says, and sends nothing, when it starts with the word in another case or after a space: the human meant to remember. */
export const REMEMBER_SPELLED = `write ${REMEMBER} in lower case, first on the line; nothing sent`;
/** Whether `text` on the reason line asks to remember, on an ask that may be remembered. */
const remembers = (ask: BoardAsk | undefined, text: string): boolean => ask?.rememberable === true && text.startsWith(REMEMBER);
/** Whether `text` starts with the word, but not as it is written (`REMEMBER_SPELLED`), on an ask that may be remembered. */
const misspelled = (ask: BoardAsk | undefined, text: string): boolean => ask?.rememberable === true && !text.startsWith(REMEMBER) && /^\s*remember:/i.test(text);
/** What the reason line sends for `text` on `ask`: the reason, and whether it remembers (only on a `seen` line). */
export function whyOf(ask: BoardAsk | undefined, text: string, seen = false): { why: string; remember: boolean } {
  const remember = seen && remembers(ask, text);
  return { why: remember ? text.slice(REMEMBER.length) : text, remember };
}
/**
 * The reason line's hint for `ask`: the word misspelled, how it is written; on a `seen` line of a rememberable ask, how to remember and what
 * it means; elsewhere, once the word is typed, that it is not taken there.
 */
export const whyHint = (ask: BoardAsk | undefined, text: string, seen = false): string =>
  (misspelled(ask, text) ? REMEMBER_SPELLED : ask?.rememberable && seen ? REMEMBER_HINT : remembers(ask, text) ? REMEMBER_UNSEEN : WHY_HINT);
/**
 * What waits for `y`: cancelling the ticket, accepting the supervisor's proposed `cancel` of one of the daemon's own choices,
 * or turning autonomous mode on for the project or the ticket (off is one key).
 */
export type Confirm = 'cancel' | 'accept-cancel' | 'auto-project' | 'auto-ticket';

/** The board's columns, each with its tickets in view order; a ticket at a stage that is no column is shown in the first. */
export function columnsOf(p: BoardProject): { id: string; tickets: BoardTicket[] }[] {
  const cols = (p.columns.length ? p.columns : ['']).map(id => ({ id, tickets: [] as BoardTicket[] }));
  for (const t of p.tickets) (cols.find(c => c.id === t.stageId) ?? cols[0]!).tickets.push(t);
  return cols;
}

/** A review as the keys take it: a ticket whose one pull request is the one it reviews. */
const reviewTicket = ({ url, ...r }: BoardReview): BoardTicket => ({ ...r, prs: url ? [url] : [], seats: 0, held: null, vaultFailed: false });

/** The order the board's rows run in: column by column, each top to bottom, then the row of each other flow, then the reviews. */
export const boardOrder = (p: BoardProject): BoardTicket[] => [...columnsOf(p).flatMap(c => c.tickets), ...p.flows.flatMap(f => f.tickets), ...p.reviews.map(reviewTicket)];

const clamp = (n: number, len: number) => Math.max(0, Math.min(n, len - 1));

/** What the UI points at: its project, and on the board a ticket, in the inbox an ask and the ask's ticket. */
export function selection(view: BoardView, ui: Ui): { project?: BoardProject; ticket?: BoardTicket; ask?: BoardAsk; row: number } {
  const project = view.projects[clamp(ui.project, view.projects.length)];
  if (!project) return { row: 0 };
  if (ui.focus === 'inbox') {
    const row = clamp(ui.row, project.inbox.length);
    const ask = project.inbox[row];
    return { project, ask, ticket: ask && boardOrder(project).find(t => t.key === ask.ticket), row };
  }
  const order = boardOrder(project);
  const row = clamp(ui.row, order.length);
  return { project, ticket: order[row], row };
}

const req = (method: string, params: Record<string, unknown>): Request => ({ method, params });
const MOVES = new Set(['up', 'k', 'down', 'j', 'tab', '[', ']']);

/** A key typed into a line input: one character that `plain` keeps (no control, format or separator character). */
const typed = (key: string) => [...key].length === 1 && plain(key) === key;

/** The key app.ts makes of a bracketed paste: this prefix, then what was pasted. */
export const PASTE = 'paste:';

/** Pasted text as a line input takes it: line breaks become spaces, and what `plain` would replace is dropped. */
const pasted = (text: string) => [...text.replace(/\r\n|\r|\n/g, ' ')].filter(typed).join('');

/** `ask.accept` names the proposal the human saw, so that one replaced since is refused by the daemon, not accepted unseen. */
const acceptOf = (ask: BoardAsk): Request => req('ask.accept', ask.proposal ? { id: ask.id, proposal: ask.proposal.id } : { id: ask.id });

/** The UI without what belongs to an open detail or input. */
export function closed(ui: Ui): Ui {
  const { scroll: _scroll, stale: _stale, shown: _shown, ...rest } = ui;
  return rest;
}

/**
 * The UI when what it has open can no longer be acted on, for `why`: an input or a detail goes stale
 * (Ui.stale), a confirm is closed; the status line says why.
 */
export function staled(ui: Ui, why: string): Ui {
  if (ui.mode === 'list' || ui.stale !== undefined) return { ...ui, status: why };
  if (typeof ui.mode === 'object' && 'confirm' in ui.mode) return { ...closed(ui), mode: 'list', status: why };
  return { ...ui, stale: why, status: why };
}

/** The request `enter` makes of a line input, or none when it does not apply. */
function submit(kind: Line, text: string, s: ReturnType<typeof selection>, seen = false): Request | undefined {
  const { ask, ticket } = s;
  if (kind === 'move') return ticket && text ? req('ticket.move', { key: ticket.key, stage: text }) : undefined;
  if (!ask) return undefined;
  if (kind === 'answer') return text ? req('ask.answer', { id: ask.id, answer: text }) : undefined;
  if (kind === 'why') {
    // The word on a line that cannot take it, or misspelled, sends nothing: the human meant to remember, and an approval once is not that.
    if ((!seen && remembers(ask, text)) || misspelled(ask, text)) return undefined;
    const { why, remember } = whyOf(ask, text, seen);
    return ask.type === 'approve' && why.trim() ? req('ask.answer', { id: ask.id, answer: 'approve', why, ...(remember ? { remember } : {}) }) : undefined;
  }
  // The supervisor's text unchanged goes as the proposal accepted (delivered as a note, never typed); only the human's own text is an answer.
  if (kind === 'edit') return !ask.proposal || !text ? undefined : text === ask.proposal.answer ? acceptOf(ask) : req('ask.answer', { id: ask.id, answer: text });
  const answer = ask.type === 'approve' ? 'reject' : 'fail';
  return req('ask.answer', text ? { id: ask.id, answer, note: text } : { id: ask.id, answer });
}

/**
 * The next UI state for `key`, and the request it makes. While the selection rests where `follow` moved it
 * (Ui.moved), a key that would send or open something is not acted on: the status line says to press it
 * again. A move, a quit, or a key that does nothing here goes on as usual.
 */
export function press(ui: Ui, key: string, view: BoardView): { ui: Ui; send?: Request; quit?: true } {
  if (ui.moved === undefined) return act(ui, key, view);
  const { moved, ...rest } = ui;
  const r = act(rest, key, view);
  if (MOVES.has(key) || r.quit) return r;
  if (!r.send && r.ui.mode === 'list') return { ...r, ui: { ...r.ui, moved } };
  return { ui: { ...rest, status: `${moved}; press the key again` } };
}

function act(ui: Ui, key: string, view: BoardView): { ui: Ui; send?: Request; quit?: true } {
  const s = selection(view, ui);
  const { project, ticket, ask } = s;
  const list: Ui = { ...closed(ui), mode: 'list' };
  const mode = ui.mode;
  if (ui.stale !== undefined) return key === 'esc' ? { ui: list } : key === 'q' && mode === 'detail' ? { ui, quit: true } : { ui };
  if (typeof mode === 'object' && 'confirm' in mode) {
    if (key !== 'y') return { ui: list };
    if (mode.confirm === 'auto-project') return project ? { ui: list, send: req('auto.set', { project: project.name, on: true }) } : { ui: list };
    if (mode.confirm === 'accept-cancel') return ask?.proposal ? { ui: list, send: acceptOf(ask) } : { ui: list };
    if (!ticket) return { ui: list };
    return { ui: list, send: mode.confirm === 'cancel' ? req('ticket.cancel', { key: ticket.key }) : req('auto.set', { ticket: ticket.key, on: true }) };
  }
  if (typeof mode === 'object') {
    if (key === 'esc') return { ui: list };
    if (key === 'backspace') return { ui: { ...ui, mode: { ...mode, text: [...mode.text].slice(0, -1).join('') } } };
    if (key === 'enter') {
      // The supervisor's `cancel` sent unchanged from the edit line is the proposal accepted: it waits for `y` too.
      const p = ask?.proposal;
      if (mode.input === 'edit' && p && mode.text === p.answer && p.answer === 'cancel' && ask!.kind !== 'agent') {
        return { ui: { ...list, mode: { confirm: 'accept-cancel' }, shown: p.id } };
      }
      const seen = mode.seen === true;
      const send = submit(mode.input, mode.text, s, seen);
      // A reason too long would be refused by the daemon with the line already closed: it stays as typed.
      if (mode.input === 'why' && whyLength(whyOf(ask, mode.text, seen).why) > BOARD_MAX_WHY) return { ui: { ...ui, status: WHY_LONG } };
      return send ? { ui: list, send } : { ui: mode.input === 'why' ? { ...ui, status: whyHint(ask, mode.text, seen) } : ui };
    }
    const text = key.startsWith(PASTE) ? pasted(key.slice(PASTE.length)) : typed(key) ? key : '';
    return text ? { ui: { ...ui, mode: { ...mode, text: mode.text + text } } } : { ui };
  }
  if (key === 'q') return { ui, quit: true };
  if (mode === 'detail') {
    if (key === 'esc') return { ui: list };
    if (key === 'enter' && ask && (ask.proposal?.id ?? null) !== ui.shown) return { ui: staled(ui, `the proposal for ask ${ask.id} changed`) };
    // The detail scrolls (app.ts keeps it within what there is to show); it stays on its selection.
    if (key === 'up' || key === 'k') return { ui: { ...ui, scroll: Math.max(0, (ui.scroll ?? 0) - 1) } };
    if (key === 'down' || key === 'j') return { ui: { ...ui, scroll: (ui.scroll ?? 0) + 1 } };
    if (MOVES.has(key) || key === 'o') return { ui };
  }
  const len = !project ? 0 : ui.focus === 'inbox' ? project.inbox.length : boardOrder(project).length;
  const input = (kind: Line, text = '') => ({ ui: { ...ui, mode: { input: kind, text } } });
  const send = (method: string, params: Record<string, unknown>) => ({ ui, send: req(method, params) });
  switch (key) {
    case 'up': case 'k': return { ui: { ...ui, row: clamp(s.row - 1, len) } };
    case 'down': case 'j': return { ui: { ...ui, row: clamp(s.row + 1, len) } };
    case 'tab': return { ui: { ...ui, focus: ui.focus === 'board' ? 'inbox' : 'board', row: 0 } };
    case '[': case ']': return { ui: { ...ui, project: clamp(ui.project + (key === ']' ? 1 : -1), view.projects.length), row: 0 } };
  }
  // Autonomous mode applies proposals with no human: turning it on waits for `y`, turning it off does not.
  if (project && key === 'A') return project.auto ? send('auto.set', { project: project.name, on: false }) : { ui: { ...ui, mode: { confirm: 'auto-project' } } };
  if (ask) {
    // A proposed cancel of a stopped stage, a stage stopped for its rejects or a failed ticket waits for `y`, as `x` does.
    if (key === 'enter' && ask.proposal?.answer === 'cancel' && ask.kind !== 'agent') return { ui: { ...ui, mode: { confirm: 'accept-cancel' }, shown: ask.proposal.id } };
    // Approving a grant, a diff finding, a budget or the restore of a reverted vault write needs the human's reason: `enter` opens its line and sends nothing; the `enter` that sends is another key, typed in the line.
    // From the ask's detail the line may remember (`seen`); app.ts takes that back when the whole command is not on screen.
    if (ask.type === 'approve' && ((key === 'enter' && whyAsked(ask)) || key === 'w')) return mode === 'detail' ? { ui: { ...ui, mode: { input: 'why' as const, text: '', seen: true as const } } } : input('why');
    if (key === 'enter' && (ask.type === 'approve' || ask.type === 'task' || ask.proposal)) return { ui, send: acceptOf(ask) };
    if (key === 'a') return input('answer');
    if (key === 'e' && ask.proposal) return input('edit', ask.proposal.answer);
    if (key === 'r' && (ask.type === 'approve' || ask.type === 'task')) return input('note');
    // The daemon opens an editor on the notes file of a gate or a human stage; a reject of that ask then takes what was saved there.
    if (key === 'n' && (ask.kind === 'gate' || ask.kind === 'human_stage')) {
      return { ui: { ...ui, status: `an editor opens on the notes for ask ${ask.id} in a new pane in herdr; save, then reject with r` }, send: req('ask.notes', ui.pane === undefined ? { id: ask.id } : { id: ask.id, pane: ui.pane }) };
    }
  }
  if (ask && key === 'o') return { ui: { ...ui, mode: 'detail', scroll: 0, shown: ask.proposal?.id ?? null } };
  if (ui.focus === 'board' && ticket && key === 'o') return { ui: { ...ui, mode: 'detail', scroll: 0 } };
  if (!ticket) return { ui };
  const k = { key: ticket.key };
  switch (key) {
    case 'g': return ticket.mark === ' ' || ticket.mark === '!' || ticket.mark === '~' ? { ui } : send('ticket.focus', k); // no agent pane to go to
    case 't': return ticket.takenOver ? send('ticket.handback', k) : ticket.mark === '*' || ticket.mark === '^' || ticket.mark === 'z' ? send('ticket.takeover', k) : { ui };
    case 'p': return send(ticket.mark === '=' ? 'ticket.resume' : 'ticket.pause', k);
    case 'x': return { ui: { ...ui, mode: { confirm: 'cancel' } } };
    case 'm': return input('move');
    case 'd': return { ui: { ...ui, status: `the diff of ${ticket.key} opens in a new pane of its workspace in herdr` }, send: req('ticket.diff', k) };
    case 'D': return { ui: { ...ui, status: `the last two kept rounds of ${ticket.key} open as a diff in a new pane of its workspace in herdr` }, send: req('ticket.diff', { ...k, rounds: true }) };
    // The daemon opens the first link it stored for the ticket, checked there; the key only says which ticket and beside which pane.
    case 'v': return ticket.prs.length === 0 ? { ui }
      : { ui: { ...ui, status: `the pull request of ${ticket.key} opens in a new pane in herdr` }, send: req('ticket.pr', ui.pane === undefined ? k : { ...k, pane: ui.pane }) };
    case 'T': return (ticket.auto ?? project!.auto) ? send('auto.set', { ticket: ticket.key, on: false }) : { ui: { ...ui, mode: { confirm: 'auto-ticket' } } };
  }
  return { ui };
}

/**
 * The UI after a poll brought `after`: the selection stays on the same project and the same ask or
 * ticket as rows come and go. When that ask or ticket is gone the status line says so, and what is
 * open on it can no longer send (`staled`); so does an edit, or the detail of an ask, whose proposal
 * was replaced (or, for a detail, appeared). An input or detail already stale still follows its item;
 * only its mode stays as it is. Nothing is
 * sent for what the human did not see. `before` is the last view the human saw, however long ago
 * (app.ts keeps it across a daemon outage).
 */
export function follow(ui: Ui, before: BoardView, after: BoardView): Ui {
  const was = selection(before, ui);
  if (!was.project) return ui;
  const project = after.projects.findIndex(p => p.name === was.project!.name);
  const p = after.projects[project];
  const row = !p ? -1 : ui.focus === 'inbox' ? p.inbox.findIndex(a => a.id === was.ask?.id) : boardOrder(p).findIndex(t => t.key === was.ticket?.key);
  const at: Ui = { ...ui, project: project < 0 ? ui.project : project, row: row < 0 ? ui.row : row };
  // Turning the project's autonomous mode on does not hang on a selected row: it waits for y while the project is there.
  if (typeof ui.mode === 'object' && 'confirm' in ui.mode && ui.mode.confirm === 'auto-project') {
    return p ? at : staled(at, `project ${was.project.name} is no longer on the board`);
  }
  const what = ui.focus === 'inbox' ? (was.ask ? `ask ${was.ask.id} is no longer open` : null) : (was.ticket ? `${was.ticket.key} is no longer on the board` : null);
  if (row < 0 && what === null) return ui.mode === 'list' || ui.stale !== undefined ? at : { ...closed(at), mode: 'list' };
  const confirm = typeof ui.mode === 'object' && 'confirm' in ui.mode;
  if (row < 0 && ui.mode !== 'list' && !confirm) return staled(at, what!);
  if (row < 0) {
    // The selection now rests on the item that took the row (a confirm on the gone item is closed): the next key that would act on it is held back (`press`).
    const next = selection(after, at);
    const to = ui.focus === 'inbox' ? next.ask && `ask ${next.ask.id}` : next.ticket?.key;
    return to ? { ...staled(at, what!), moved: `the selection moved to ${to}` } : staled(at, what!);
  }
  if (ui.focus !== 'inbox' || ui.stale !== undefined) return at;
  const now = p!.inbox[row]!.proposal?.id ?? null;
  const edit = typeof ui.mode === 'object' && 'input' in ui.mode && ui.mode.input === 'edit';
  const confirmed = typeof ui.mode === 'object' && 'confirm' in ui.mode && ui.mode.confirm === 'accept-cancel';
  if ((edit && now !== (was.ask!.proposal?.id ?? null)) || ((ui.mode === 'detail' || confirmed) && now !== ui.shown)) return staled(at, `the proposal for ask ${was.ask!.id} changed`);
  return at;
}
