/**
 * The board and inbox pane drawn (spec section 11 "Board and inbox pane"): pure, from the board view
 * and the UI state to at most `rows` lines of exactly `cols` cells. Titles, bodies, proposals and
 * stage ids are agent-influenced: every piece of text goes through `fit`, which cleans it (`plain`)
 * and cuts it to its cell, so the only escape sequences printed are the reverse video of the
 * selection and its reset.
 */
import { audienceTag, logLine, plain, prLine, RULE_LASTS, runLine, seatLine, type TicketRow, tokensLine } from '../cli/format';
import type { LogEntry, PrRow, Seat, StageRun } from '../types';
import { BOARD_MAX_WHY, type BoardAsk, type BoardProject, type BoardView, columnsOf, REMEMBER, selection, type Ui, WHY_LONG, whyAsked, whyHint, whyLength, whyOf } from './keys';

/** What `ticket.show` and the end of `log` give for the detail of a ticket. */
export interface TicketDetail {
  show: { ticket: TicketRow; runs: (StageRun & { artifact: string | null })[]; tokens: number | null; cacheTokens: number | null; budget: number | null; prs: PrRow[]; seats: Seat[] };
  log: LogEntry[];
}

/** The status line while a dropped paste's rest is thrown away (Ui.held). */
export const PASTE_HELD = 'paste dropped: press esc to go on';
export const NO_DAEMON = 'drover daemon is not running; retrying (start it: drover daemon ensure)';
const LEGEND = '  * agent working  ^ waiting on you  ~ watching  = paused  ! failed  z limited';
const REVERSE = '\x1b[7m';
const RESET = '\x1b[0m';
const LOG_LINES = 20;
const graphemes = new Intl.Segmenter();

/** `text` cleaned and made exactly `width` cells: cut between whole characters, a cut ending in `…`, or padded with spaces. */
export function fit(text: string, width: number): string {
  if (width <= 0) return '';
  const kept: [string, number][] = [];
  let used = 0;
  let cut = false;
  for (const { segment } of graphemes.segment(plain(text))) {
    const w = Bun.stringWidth(segment);
    if (used + w > width) {
      cut = true;
      break;
    }
    kept.push([segment, w]);
    used += w;
  }
  if (cut) {
    while (used > width - 1) used -= kept.pop()![1];
    kept.push(['…', 1]);
    used++;
  }
  return kept.map(k => k[0]).join('') + ' '.repeat(width - used);
}

/** The end of `text` in `width` cells, a cut starting with `…`: an input line shows what is being typed. */
function tail(text: string, width: number): string {
  if (Bun.stringWidth(plain(text)) <= width) return fit(text, width);
  const all = [...graphemes.segment(plain(text))].map(g => g.segment);
  let used = 0;
  let from = all.length;
  while (from > 0 && used + Bun.stringWidth(all[from - 1]!) <= width - 1) used += Bun.stringWidth(all[--from]!);
  return from === 0 ? fit(text, width) : `…${all.slice(from).join('')}${' '.repeat(width - 1 - used)}`;
}

/** `text` cleaned and cut into lines of at most `width` cells, between whole characters; an empty text is one empty line. */
function wrap(text: string, width: number): string[] {
  const lines = [''];
  let used = 0;
  for (const { segment } of graphemes.segment(plain(text))) {
    const w = Bun.stringWidth(segment);
    if (used + w > width && used > 0) {
      lines.push('');
      used = 0;
    }
    lines[lines.length - 1] += segment;
    used += w;
  }
  return lines;
}

/** `left`, a run of `-`, then `right`, in `cols` cells; when they do not fit, both cut together. */
function rule(left: string, right: string, cols: number): string {
  const l = plain(left), r = plain(right);
  const fill = cols - Bun.stringWidth(l) - Bun.stringWidth(r);
  return fill < 1 ? fit(l + r, cols) : l + '-'.repeat(fill) + r;
}

const boxed = (text: string, cols: number, selected = false) => {
  const inner = fit(` ${text}`, cols - 2);
  return `|${selected ? REVERSE + inner + RESET : inner}|`;
};

/** The first row to show so that `row` is among `shown` rows. */
const scroll = (row: number, shown: number) => Math.max(0, row - shown + 1);

function header(p: BoardProject, cols: number): string {
  const counts = `${p.active}/${p.maxActive} active, ${p.agents}/${p.maxAgents} agents${p.auto ? ', auto' : ''}${p.supervisor.over ? ', supervisor over budget' : ''}`;
  return rule(`+ BOARD - ${p.name} `, ` ${[...p.limits, counts].join(', ')} +`, cols); // a limit hold or a near-limit warning comes first (engine/limits.ts)
}

/** Whether the ask's inbox line shows its proposal whole at this width; `enter` on a row that does not opens its detail instead. */
export const proposalFits = (a: BoardAsk, cols: number): boolean => Bun.stringWidth(plain(` ${inboxText(a)}`)) <= cols - 2;

const editLabel = (id: number | undefined): string => `edit the proposal for ask ${id}: `;
/** Whether the edit line, as `statusLine` draws it, shows all of `text` with room for the cursor: `e` puts a proposal there only then. */
export const editFits = (id: number, text: string, cols: number): boolean => Bun.stringWidth(plain(editLabel(id) + text)) < cols;
/** What the status line says when `e` would put a proposal there that it cannot show whole. */
export const EDIT_TOO_LONG = 'this proposal is longer than the line: o, then enter, accepts it from its detail; a answers in your own words';

function inboxText(a: BoardAsk): string {
  const p = a.proposal;
  return `${a.mark} ${a.ticket} ${a.type.padEnd(8)} ${audienceTag(a.audience)}${a.title}${p ? `  proposed${p.sourceOk ? '' : ' (no source)'}: ${p.answer}` : ''}`;
}

/** The board's column header and `depth` lines of tickets, scrolled to the selected ticket. */
function boardLines(p: BoardProject, ui: Ui, ticketKey: string | undefined, cols: number, depth: number): string[] {
  const columns = columnsOf(p);
  const w = Math.floor((cols - 2) / columns.length);
  const rest = ' '.repeat(cols - 2 - w * columns.length);
  const at = columns.map(c => c.tickets.findIndex(t => t.key === ticketKey)).find(i => i >= 0) ?? 0;
  const from = ui.focus === 'board' ? scroll(at, depth) : 0;
  const lines = [`|${columns.map(c => fit(` ${c.id}`, w)).join('')}${rest}|`];
  for (let i = from; i < from + depth; i++) {
    lines.push(`|${columns.map(c => {
      const t = c.tickets[i];
      const cell = fit(t ? ` ${t.key}${t.vaultFailed ? ' v!' : ''} ${t.mark}` : '', w); // `v!`: its latest remember run failed (the vault was not written)
      return ui.focus === 'board' && t !== undefined && t.key === ticketKey ? REVERSE + cell + RESET : cell;
    }).join('')}${rest}|`);
  }
  return lines;
}

/** `vault: <reason>` when the ticket's latest `remember` run failed: its fixed reason, the run's summary. */
function vaultLine(runs: { stageId: string; state: string; summary: string | null }[]): string[] {
  const last = runs.findLast(r => r.stageId === 'remember');
  return last?.state === 'failed' ? [`vault: ${plain(last.summary ?? '')}`] : [];
}

/**
 * A row under the columns, of the tickets of a flow that is not the default one or of the reviews: its name, then each of `items` as
 * `<key> <mark> (<stage>)`, the selected one in reverse video. When the items up to the selected one do not fit, the row starts at the selected one.
 */
function rowLine(name: string, items: { key: string; mark: string; stageId: string; vaultFailed?: boolean }[], ui: Ui, ticketKey: string | undefined, cols: number): string {
  const label = plain(` ${name}  `);
  const cells = items.map(r => plain(`${r.key}${r.vaultFailed ? ' v!' : ''} ${r.mark} (${r.stageId})`));
  const at = ui.focus === 'board' ? items.findIndex(r => r.key === ticketKey) : -1;
  const room = cols - 2 - Bun.stringWidth(label);
  const lead = (from: number) => cells.slice(from, Math.max(at, 0)).map(c => `${c}  `).join('');
  const from = at > 0 && Bun.stringWidth(lead(0) + cells[at]!) > room ? at : 0;
  const before = label + lead(from);
  const rest = cells.slice(at < 0 ? from : at + 1).join('  ');
  if (at < 0) return `|${fit(before + rest, cols - 2)}|`;
  const used = Bun.stringWidth(before) + Bun.stringWidth(cells[at]!);
  // A pane too narrow for the selected one whole: the row is cut as one, all of it marked.
  if (used > cols - 2) return `|${REVERSE}${fit(before + cells[at]!, cols - 2)}${RESET}|`;
  return `|${before}${REVERSE}${cells[at]!}${RESET}${fit(rest && `  ${rest}`, cols - 2 - used)}|`;
}

const FLOW_ROWS = 4;

/**
 * The rows of the flows that are not the default one: at most FLOW_ROWS of them and at most `room` lines in all, the rest named in one
 * line, `+N more flows: <names>`. The rows shown are the first ones, or those that end at the flow of the selected ticket. A name is
 * cut to a quarter of the pane, so that a row shows its tickets.
 */
function flowLines(p: BoardProject, ui: Ui, ticketKey: string | undefined, cols: number, room: number): string[] {
  const all = p.flows.length <= Math.min(FLOW_ROWS, room);
  const shown = all ? p.flows.length : Math.max(0, Math.min(FLOW_ROWS, room - 1));
  const at = ui.focus === 'board' ? p.flows.findIndex(f => f.tickets.some(t => t.key === ticketKey)) : -1;
  const from = Math.max(0, at - shown + 1);
  const rest = [...p.flows.slice(0, from), ...p.flows.slice(from + shown)];
  return [
    ...p.flows.slice(from, from + shown).map(f => rowLine(fit(f.name, Math.max(1, Math.floor((cols - 2) / 4))).trimEnd(), f.tickets, ui, ticketKey, cols)),
    ...(all || room < 1 ? [] : [boxed(`+${rest.length} more flows: ${rest.map(f => f.name).join(', ')}`, cols)]),
  ];
}

function keyHint(view: BoardView, ui: Ui): string {
  if (ui.held) return '  esc go on';
  if (ui.stale !== undefined) return '  esc close   nothing here can be sent';
  if (typeof ui.mode === 'object' && 'input' in ui.mode && ui.mode.input === 'why') {
    const { ask } = selection(view, ui);
    const seen = ui.mode.seen === true;
    return `  ${whyLength(whyOf(ask, ui.mode.text, seen).why) > BOARD_MAX_WHY ? WHY_LONG : whyHint(ask, ui.mode.text, seen)}`;
  }
  if (typeof ui.mode === 'object') return 'input' in ui.mode ? '  enter send   esc drop' : '  y yes   any other key no';
  if (ui.mode === 'detail') return ui.focus === 'inbox' ? '  j/k scroll  esc back  enter accept  a answer  w reason  e edit proposal  r reject/fail  q quit' : '  j/k scroll  esc back  g go to its pane  q quit';
  return ui.focus === 'board'
    ? '  j/k move  tab inbox  [ ] project  o open  g go to  t take over/hand back  p pause/resume  x cancel  m move  D kept rounds  d diff  v pull request  A auto project  T auto ticket  q quit'
    : '  j/k move  tab board  enter accept  a answer  w reason  e edit proposal  r reject/fail  n notes  o open  g go to  q quit';
}

function statusLine(view: BoardView, ui: Ui, cols: number): string {
  const { project, ask, ticket } = selection(view, ui);
  const mode = ui.mode;
  if (ui.held) return fit(PASTE_HELD, cols);
  if (typeof mode === 'object' && 'confirm' in mode) {
    return fit({
      cancel: `cancel ${ticket?.key}? y to cancel it, any other key to keep it`,
      'accept-cancel': `accept the proposal to cancel ${ticket?.key ?? ask?.ticket}? y to cancel it, any other key to keep it`,
      'auto-project': `turn autonomous mode on for project ${project?.name}? y to turn it on, any other key to leave it off`,
      'auto-ticket': `turn autonomous mode on for ${ticket?.key}? y to turn it on, any other key to leave it off`,
    }[mode.confirm], cols);
  }
  if (typeof mode !== 'object') return fit(ui.status ?? '', cols);
  if (ui.stale !== undefined) return fit(`${ui.stale}: nothing was sent; esc drops what you typed`, cols);
  const label = {
    answer: `answer ask ${ask?.id}: `,
    edit: editLabel(ask?.id),
    note: `${ask?.type === 'approve' ? 'reject' : 'fail'} ask ${ask?.id}, note: `,
    why: 'reason: ',
    move: `move ${ticket?.key} to stage: `,
  }[mode.input];
  const w = Bun.stringWidth(plain(label));
  return w >= cols ? fit(label + mode.text, cols) : plain(label) + tail(mode.text, cols - w);
}

function detailOf(view: BoardView, ui: Ui, detail: TicketDetail | undefined): { title: string; lines: string[] } {
  if (ui.stale !== undefined) return { title: '+ DETAIL ', lines: [`${ui.stale}: esc goes back`] };
  const { ask, ticket } = selection(view, ui);
  if (ui.focus === 'inbox' && ask) {
    const p = ask.proposal;
    return {
      title: `+ ASK ${ask.id} - ${ask.ticket} `,
      lines: [
        `${ask.mark} ${ask.ticket} ${ask.type}  ${audienceTag(ask.audience)}${ask.title}`, // the tag inside the line: `proposalOnScreen` counts lines
        ...(ask.options.length ? [`options: ${ask.options.join(' | ')}`] : []),
        ...(p ? [`proposed: ${p.answer} (source${p.sourceOk ? '' : ' not found'}: ${p.source})`] : []),
        ...(whyAsked(ask) ? ['enter: approve with a reason'] : []),
        '',
        ...ask.body.split(/\r\n|\r|\n/),
        // Below the body: what it means never pushes the command off a short pane (`commandOnScreen`).
        ...(ask.rememberable ? ['', `to keep a standing rule: start the reason with ${REMEMBER}. ${RULE_LASTS}`] : []),
      ],
    };
  }
  const key = ticket?.key ?? '';
  const d = detail?.show.ticket.key === key ? detail : undefined;
  if (!d) return { title: `+ TICKET ${key} `, lines: ['loading…'] };
  const t = d.show.ticket;
  return {
    title: `+ TICKET ${key} `,
    lines: [
      `${t.key}  ${t.title}`,
      `${t.state}  ${t.stageId ?? '-'}${t.takenOver ? '  taken over' : ''}${t.kind === 'ticket' ? '' : `  ${t.kind}`}`,
      ...(ticket?.held ? [`waits: ${ticket.held}`] : []),
      ...vaultLine(d.show.runs),
      tokensLine(d.show),
      ...(d.show.prs.length ? ['pull requests:', ...d.show.prs.map(prLine)] : []),
      'runs:',
      ...d.show.runs.flatMap(r => [runLine(r), ...(r.artifact === null ? [] : [`     artifact: ${r.artifact}`])]),
      ...(d.show.seats.length ? ['reviewers and judges:', ...d.show.seats.map(seatLine)] : []),
      'log:',
      ...d.log.slice(-LOG_LINES).map(e => `  ${logLine(e)}`),
    ],
  };
}

/** The last first line the detail can scroll to: its lines, wrapped to the pane, less the rows it has. */
export function detailMax(view: BoardView, ui: Ui, cols: number, rows: number, detail?: unknown): number {
  const lines = detailOf(view, ui, detail as TicketDetail | undefined).lines.flatMap(l => wrap(l, cols - 3)).length;
  return Math.max(0, lines - Math.max(0, rows - 5));
}

/** Whether the detail of an ask shows all of its proposal's line now, as `render` draws it: `enter` there accepts only then. */
export function proposalOnScreen(view: BoardView, ui: Ui, cols: number, rows: number): boolean {
  const { ask } = selection(view, ui);
  if (!ask?.proposal || ui.mode !== 'detail' || ui.focus !== 'inbox' || ui.stale !== undefined) return false;
  const wrapped = detailOf(view, ui, undefined).lines.map(l => wrap(l, cols - 3).length);
  const at = ask.options.length ? 2 : 1; // the ask's line, its options, then its proposal (detailOf)
  const start = wrapped.slice(0, at).reduce((a, b) => a + b, 0);
  const room = Math.max(0, rows - 5);
  const from = Math.min(ui.scroll ?? 0, Math.max(0, wrapped.reduce((a, b) => a + b, 0) - room));
  return from <= start && start + wrapped[at]! <= from + room;
}

/**
 * Whether the detail of a grant ask shows all of its command now, as `render` draws it: its `shell:` line and the `in` line that ends it,
 * wrapped to the pane, all within the rows shown. A command is shown whole in the detail, wrapped and scrolled (j/k); only while all of it
 * is on screen does the reason line opened there take `remember:` (app.ts). A rule is never kept for one of more than 300 characters, or holding a character that does not print as itself.
 */
export function commandOnScreen(view: BoardView, ui: Ui, cols: number, rows: number): boolean {
  const { ask } = selection(view, ui);
  if (!ask || ui.mode !== 'detail' || ui.focus !== 'inbox' || ui.stale !== undefined) return false;
  const lines = detailOf(view, ui, undefined).lines;
  const first = lines.findIndex(l => l.startsWith('| shell:'));
  // The last `in` line is the daemon's (actions.ts `actionKey`): one before it is the agent's text, split where the shown key breaks lines.
  const last = lines.findLastIndex(l => l.startsWith('| in "'));
  if (first < 0 || last <= first) return false;
  const wrapped = lines.map(l => wrap(l, cols - 3).length);
  const start = wrapped.slice(0, first).reduce((a, b) => a + b, 0);
  const end = start + wrapped.slice(first, last + 1).reduce((a, b) => a + b, 0);
  const room = Math.max(0, rows - 5);
  const from = Math.min(ui.scroll ?? 0, Math.max(0, wrapped.reduce((a, b) => a + b, 0) - room));
  return from <= start && end <= from + room;
}

export function render(view: BoardView | null, ui: Ui, cols: number, rows: number, detail?: unknown): string[] {
  if (rows <= 0 || cols <= 0) return [];
  // No view: the daemon is away, unless an error of the board's own came before any view (app.ts clears the status while the daemon is away).
  if (view === null) return [fit(ui.status ?? NO_DAEMON, cols)];
  if (cols < 4) return [fit('', cols)];
  const bottom = `+${'-'.repeat(cols - 2)}+`;
  const footer = [bottom, fit(LEGEND, cols), fit(keyHint(view, ui), cols), statusLine(view, ui, cols)];
  const { project, ticket, ask, row } = selection(view, ui);
  if (!project) return [rule('+ BOARD ', '+', cols), boxed('no project yet: drover project add <path>', cols), ...footer].slice(0, rows);
  if (ui.mode === 'detail') {
    const d = detailOf(view, ui, detail as TicketDetail | undefined);
    const lines = d.lines.flatMap(l => wrap(l, cols - 3));
    const room = Math.max(0, rows - 5);
    const from = Math.min(ui.scroll ?? 0, Math.max(0, lines.length - room));
    return [rule(d.title, '+', cols), ...lines.slice(from, from + room).map(l => boxed(l, cols)), ...footer].slice(0, rows);
  }
  // Seven lines are fixed: the header, the column ids, the inbox's title and the footer; and the row of reviews when there are any. The
  // rows of the other flows take what is left after a line of the columns' tickets and a line of the inbox, when there are such. The rest
  // goes to the board, then the inbox, each at least half when both want more.
  const deepest = Math.max(0, ...columnsOf(project).map(c => c.tickets.length));
  const review = project.reviews.length ? [rowLine('Reviews', project.reviews, ui, ticket?.key, cols)] : [];
  const reviews = [...flowLines(project, ui, ticket?.key, cols, rows - 7 - review.length - Math.min(1, deepest) - Math.min(1, project.inbox.length)), ...review];
  const room = Math.max(0, rows - 7 - reviews.length);
  const depth = Math.min(deepest, Math.max(Math.floor(room / 2), room - project.inbox.length));
  const shown = Math.min(project.inbox.length, room - depth);
  const from = ui.focus === 'inbox' ? scroll(row, shown) : 0;
  const inbox = project.inbox.slice(from, from + shown).map(a => boxed(inboxText(a), cols, ui.focus === 'inbox' && a.id === ask?.id));
  return [
    header(project, cols), ...boardLines(project, ui, ticket?.key, cols, depth), ...reviews,
    rule(`+ INBOX (${project.inbox.length}) `, '+', cols), ...inbox, ...footer,
  ].slice(0, rows);
}
