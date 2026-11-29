/**
 * The board's loop (`drover board`): polls the daemon's `board` view, draws it, turns keys into the
 * requests keys.ts makes and sends them over the socket like any human command. It never starts herdr
 * or opens herdr's socket. A daemon that is down or restarting is shown and polled again; nothing the
 * daemon says ends the loop.
 *
 * Drawn with cursor home and full-width lines, no alternate screen, so `herdr pane read` shows the
 * board (plan 3 Decisions, "Terminal UI").
 */
import { call } from '../daemon/client';
import { RpcError } from '../daemon/protocol';
import type { LogEntry } from '../types';
import { type BoardView, follow, PASTE, press, selection, staled, type Ui, WHY_NEEDED } from './keys';
import { commandOnScreen, detailMax, EDIT_TOO_LONG, editFits, proposalFits, proposalOnScreen, render, type TicketDetail } from './render';

/**
 * A reason line opened from an ask's detail takes `remember:` (keys.ts `seen`) only when the detail showed the whole command as it was left
 * (`commandOnScreen`): else the line is an ordinary one, which refuses the word. A line that had it keeps it while it stays open (each key
 * typed in it, a paste): `follow` stales the line when its ask goes.
 */
export function seenOnly(next: Ui, before: Ui, view: BoardView | null, cols: number, rows: number): Ui {
  const mode = next.mode;
  const kept = typeof before.mode === 'object' && 'input' in before.mode && before.mode.seen === true;
  if (typeof mode !== 'object' || !('input' in mode) || mode.seen !== true || kept || (view && commandOnScreen(view, before, cols, rows))) return next;
  const { seen: _seen, ...line } = mode;
  return { ...next, mode: line };
}

export interface BoardIO { call<T>(method: string, params: object): Promise<T>; out(s: string): void; keys: AsyncIterable<string>; size(): { cols: number; rows: number } }

const STATUS_MS = 5000;
const ESC_MS = 100; // a lone ESC this long with nothing after it is the esc key, not the start of a sequence split across reads (vim's ttimeoutlen)
const QUIET_MS = 300; // after a paste taken outside a line, keys are thrown away until none came for this long
/** The status line when keys run together, or a paste, came outside a line. */
export const PASTE_IGNORED = 'keys that came together were not taken here; press the key again in a moment';
const PASTE_MS = 2000; // a bracketed paste that gets no data for this long before its end is dropped
/** The key boardOnTerminal makes of a paste that did not end. */
export const PASTE_DROPPED = 'paste-dropped';
/** The key keyReader makes when it reads keys again after a dropped paste. */
export const PASTE_RESUMED = 'paste-resumed';
/** The status line while a dropped paste's rest is thrown away. */
export { PASTE_HELD } from './render';
const NO_PROJECTS: BoardView = { projects: [] };
const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';
const PASTE_ON = '\x1b[?2004h';
const PASTE_OFF = '\x1b[?2004l';
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const CLEAR = '\x1b[2J';
const HOME = '\x1b[H';
const CLEAR_LINE = '\x1b[K';
/** What gives the terminal back: the screen cleared, the cursor shown, bracketed paste off. */
export const RESTORE = CLEAR + HOME + SHOW_CURSOR + PASTE_OFF;

/** A line feed: no key (the Return key sends a carriage return in raw mode), only a line break of pasted text. */
const LF = 'lf';
const NAMED: Record<string, string> = { '[A': 'up', '[B': 'down', '[C': 'right', '[D': 'left', OA: 'up', OB: 'down', OC: 'right', OD: 'left' };
const CONTROLS: Record<string, string> = { '\x1b': 'esc', '\r': 'enter', '\n': LF, '\t': 'tab', '\x7f': 'backspace', '\x08': 'backspace', '\x03': 'ctrl-c' };
const SEQUENCE = /^\x1b(\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|O[\x40-\x7e])/;
const UNFINISHED = /^\x1b(\[[\x30-\x3f]*[\x20-\x2f]*|O)?$/;
const CSI_TAIL = /^[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/;
const SS3_TAIL = /^[\x40-\x7e]/;
const ESC_TAIL = /^(\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|O[\x40-\x7e])/;

/**
 * Reads the keys out of what the terminal sends, read by read: arrows, enter, tab, backspace, esc and
 * ctrl-c by name, printable characters as themselves; any other sequence or control is dropped. A
 * bracketed paste is one key, `PASTE` and its text, whatever reads it spans. A sequence cut by the end
 * of a read waits for the next (`waiting`); `flush` ends the wait, a lone ESC then being esc. One read
 * gives at most one key: a read that holds more, or a line feed, is a paste the terminal did not
 * bracket, one `PASTE` key of its text (an enter in it a line break, named keys dropped), so none of it
 * runs as a command; a human typing reaches the board one key per read. A read with a bracketed paste,
 * a dropped paste's end or ctrl-c in it gives its keys, none after an `enter`. A paste that stalls is dropped by
 * `dropPaste`: every read after it is thrown away (`discarding`), however late it comes, up to the
 * paste's end marker, or a read that is a lone ESC with nothing after it for the escape wait (the
 * human's esc; an ESC inside pasted text, an ANSI colour say, is followed by more at once), and then
 * `PASTE_RESUMED` is the next key; a read that is a lone ctrl-c quits meanwhile. What `flush` ended takes the rest of its sequence at the start
 * of the next read with it: after a dropped `ESC [` its parameters and final byte, after `ESC O` its
 * final byte, after a lone ESC (read as esc) a `[`- or `O`-sequence tail. So no half of an arrow split
 * by a slow link is read as keys (`[` switches project, `A` autonomous mode).
 */
export function keyReader(): {
  feed(chunk: string): string[]; flush(): string[]; waiting(): boolean; pasting(): boolean; dropPaste(): void; discarding(): boolean;
} {
  let pending = '';
  let paste: string | null = null;
  let discard: string | null = null; // the end of what was thrown away, enough to find an end marker split across reads
  let cut: RegExp | null = null; // the tail to strip from the next read, after `flush`
  let escWait = false; // while discarding: a lone ESC was read, and `flush` will resume unless more comes first
  const feed = (chunk: string): string[] => {
    if (discard !== null) {
      if (chunk === '\x03') return ['ctrl-c'];
      if (escWait) {
        escWait = false;
        chunk = `\x1b${chunk}`; // more came within the wait: that ESC was the paste's
      } else if (chunk === '\x1b') {
        escWait = true;
        return [];
      }
    }
    let s = pending + chunk;
    if (cut) s = s.replace(cut, '');
    pending = '';
    cut = null;
    const keys: string[] = [];
    while (s.length) {
      if (discard !== null) {
        discard += s;
        s = '';
        const end = discard.indexOf(PASTE_END);
        if (end < 0) {
          discard = discard.slice(-(PASTE_END.length - 1));
          break;
        }
        s = discard.slice(end + PASTE_END.length);
        discard = null;
        keys.push(PASTE_RESUMED);
        continue;
      }
      if (paste !== null) {
        paste += s;
        s = '';
        const end = paste.indexOf(PASTE_END);
        if (end < 0) break;
        keys.push(PASTE + paste.slice(0, end));
        s = paste.slice(end + PASTE_END.length);
        paste = null;
        continue;
      }
      const seq = SEQUENCE.exec(s);
      if (seq) {
        if (seq[0] === PASTE_START) paste = '';
        else if (NAMED[seq[1]!]) keys.push(NAMED[seq[1]!]!);
        s = s.slice(seq[0].length);
        continue;
      }
      if (UNFINISHED.test(s)) {
        pending = s;
        break;
      }
      const c = String.fromCodePoint(s.codePointAt(0)!);
      s = s.slice(c.length);
      if (CONTROLS[c]) keys.push(CONTROLS[c]!);
      else if (!/[\x00-\x1f\x7f-\x9f]/.test(c)) keys.push(c);
    }
    // A real bracketed paste, the end of a dropped one, and ctrl-c are kept; any plain key read with them is dropped.
    const kept = (k: string) => k === 'ctrl-c' || k === PASTE_RESUMED || k.startsWith(PASTE);
    if (keys.length > 1 && keys.some(kept)) return keys.filter(kept);
    if (keys.length === 1 && kept(keys[0]!)) return keys;
    // One read, at most one key: more (a paste the terminal did not bracket, or keys a slow link ran together) is pasted text, which only
    // a line input takes; so every send, `y` and `enter` is a key read on its own, whatever the terminal does with a paste.
    if (keys.length === 1 && keys[0] !== LF) return keys;
    return keys.length ? [PASTE + keys.map(k => (k === 'enter' || k === LF ? '\n' : [...k].length === 1 ? k : '')).join('')] : [];
  };
  const flush = (): string[] => {
    if (escWait) {
      escWait = false;
      discard = null;
      cut = ESC_TAIL; // were this ESC an end marker's first byte, its tail is no keys
      return [PASTE_RESUMED];
    }
    const lone = pending === '\x1b';
    cut = lone ? ESC_TAIL : pending.startsWith('\x1b[') ? CSI_TAIL : pending === '\x1bO' ? SS3_TAIL : null;
    pending = ''; // an unfinished sequence is dropped
    return lone ? ['esc'] : [];
  };
  return {
    feed, flush, waiting: () => pending !== '' || escWait, pasting: () => paste !== null, discarding: () => discard !== null,
    dropPaste: () => {
      paste = null;
      discard = '';
    },
  };
}

/** Errors that mean the daemon is not there to answer (down, starting, restarting): the board shows the retry line. */
const GONE_CODES = ['daemon_unavailable', 'timeout', 'bad_response', 'ECONNREFUSED', 'ENOENT', 'ECONNRESET', 'EPIPE'];
const unreachable = (e: unknown) => GONE_CODES.includes((e as { code?: unknown })?.code as string);
/** A daemon's refusal as it said it (a missing reason in the board's own keys: the daemon's text names the CLI); anything else is the board's own error, said as one. */
const message = (e: unknown) => (e instanceof RpcError ? (e.code === 'why_required' ? WHY_NEEDED : e.message) : `the board hit an error: ${e instanceof Error ? e.message : String(e)}`);

/** `pane`: the herdr pane this board runs in, when it runs in one (Ui.pane). */
export async function runBoard(io: BoardIO, opts: { project?: string; intervalMs?: number; pane?: string } = {}): Promise<number> {
  let view: BoardView | null = null;
  let seen: BoardView | null = null; // the last view drawn, kept while the daemon is away
  let detail: TicketDetail | undefined;
  let ui: Ui = { project: 0, focus: 'board', row: 0, mode: 'list', status: null, ...(opts.pane === undefined ? {} : { pane: opts.pane }) };
  let statusUntil = 0;
  let done = false;
  let note: string | null = null; // said once the daemon is back
  let quietUntil = 0; // keys before this are thrown away (QUIET_MS)

  const set = (next: Ui) => {
    if (next.status !== null && next.status !== ui.status) statusUntil = Date.now() + STATUS_MS;
    ui = next;
  };
  const say = (e: unknown) => {
    ui = { ...ui, status: message(e) };
    statusUntil = Date.now() + STATUS_MS;
  };
  const draw = () => {
    if (done) return;
    if (ui.status !== null && Date.now() >= statusUntil) ui = { ...ui, status: null };
    const { cols, rows } = io.size();
    const lines = render(view, ui, cols, rows, detail);
    // Each line is cleared before it is written (after it, a full-width line would lose its last cell); below the last, the screen is cleared.
    io.out(HOME + lines.map(l => CLEAR_LINE + l).join('\r\n') + (lines.length < rows ? '\r\n\x1b[J' : ''));
  };

  const fetch = async () => {
    try {
      const got = await io.call<BoardView>('board', opts.project === undefined ? {} : { project: opts.project });
      // What an answer leaves out reads as none: a daemon of another version is refused by the client (client.ts), and whatever still
      // gets here in an older shape must not end the board.
      const next: BoardView = { projects: got.projects.map(p => ({ ...p, flows: p.flows ?? [], reviews: p.reviews ?? [], limits: p.limits ?? [], tickets: p.tickets.map(t => ({ ...t, prs: t.prs ?? [], seats: t.seats ?? 0, held: t.held ?? null })) })) };
      if (seen !== null) set(follow(ui, seen, next));
      if (note !== null) {
        set({ ...ui, status: note }); // a confirm the outage closed has no stale line of its own to say so
        note = null;
      }
      view = seen = next;
      const ticket = ui.mode === 'detail' && ui.focus === 'board' ? selection(next, ui).ticket : undefined;
      if (ticket) {
        const show = await io.call<TicketDetail['show']>('ticket.show', { key: ticket.key });
        detail = { show: { ...show, prs: show.prs ?? [], seats: show.seats ?? [] }, log: await io.call<LogEntry[]>('log', { ticket: ticket.key }) };
      }
    } catch (e) {
      if (!unreachable(e)) return say(e);
      view = null;
      // Nothing typed or confirmed before the daemon went away is sent once it is back: it was for what the human saw then.
      if (typeof ui.mode === 'object' && 'confirm' in ui.mode && seen) {
        const what = ui.mode.confirm === 'cancel' || ui.mode.confirm === 'accept-cancel' ? `the cancel of ${selection(seen, ui).ticket?.key ?? selection(seen, ui).ask?.ticket}` : 'turning autonomous mode on';
        note = `the daemon was away: ${what} was dropped, nothing was sent`;
      }
      if (ui.mode !== 'list' && ui.stale === undefined) ui = staled(ui, 'the daemon was away');
      ui = { ...ui, status: null }; // the retry line says it
    }
  };
  // One poll at a time; one asked for while another runs follows it.
  let polling: Promise<void> | null = null;
  let again = false;
  const poll = (): Promise<void> => {
    if (polling) {
      again = true;
      return polling;
    }
    polling = (async () => {
      do {
        again = false;
        await fetch();
        draw();
      } while (again && !done);
      polling = null;
    })();
    return polling;
  };
  // `grant`: an approval of a grant ask, after which the status says whether a standing rule was kept (`rule`), was there already, or none was.
  const send = async (method: string, params: object, grant = false) => {
    let outcome: string | null = null;
    try {
      const r = await io.call(method, params) as { warning?: unknown; rule?: { id?: unknown; kept?: unknown } } | null;
      if (typeof r?.warning === 'string') say(new RpcError('warning', r.warning)); // a reject that could not take its notes file
      else if (grant && (params as { answer?: unknown }).answer === 'approve') {
        outcome = !r?.rule ? 'approved once: no standing rule was kept'
          : r.rule.kept === 'already' ? `standing rule ${Number(r.rule.id)} was kept already` : `standing rule ${Number(r.rule.id)} kept: drover rules lists it`;
      }
    } catch (e) {
      say(e);
      draw();
    }
    await poll();
    if (outcome === null) return;
    // Said after the poll, before what it says of the answered ask that went.
    set({ ...ui, status: ui.status ? `${outcome}; ${ui.status}` : outcome });
    draw();
  };

  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    io.out(CLEAR + HIDE_CURSOR + PASTE_ON);
    draw();
    void poll();
    timer = setInterval(() => void poll(), opts.intervalMs ?? 1000);
    for await (const typed of io.keys) {
      if (typed === 'ctrl-c') break;
      if (typed === PASTE_DROPPED || typed === PASTE_RESUMED) {
        // While held, every mode's status and hint lines say so (render.ts); the mode itself waits as it was.
        const { held: _held, ...rest } = ui;
        ui = typed === PASTE_DROPPED ? { ...ui, held: true } : rest;
        draw();
        continue;
      }
      if (typed === 'resize') io.out(CLEAR);
      // Keys after a paste taken outside a line are thrown away until the input is quiet: the rest of a burst
      // a slow link ran together must not act in a mode the dropped keys never opened.
      const lining = typeof ui.mode === 'object' && 'input' in ui.mode;
      if (typed !== 'resize' && (Date.now() < quietUntil || (typed.startsWith(PASTE) && !lining))) {
        // The paste itself is pressed for what it does outside a line (it closes a confirm, and sends nothing).
        if (Date.now() >= quietUntil) set({ ...press(ui, typed, view ?? NO_PROJECTS).ui, status: PASTE_IGNORED });
        quietUntil = Date.now() + QUIET_MS;
        statusUntil = Date.now() + STATUS_MS; // the notice stays while keys are being thrown away
        draw();
        continue;
      }
      const { cols, rows } = io.size();
      const { ask } = view ? selection(view, ui) : {};
      // `enter` accepts only a proposal the human could read: one cut off on its row is shown whole first.
      const key = typed === 'enter' && ui.mode === 'list' && ui.focus === 'inbox' && ask?.proposal && !proposalFits(ask, cols) ? 'o' : typed;
      // In an ask's detail, likewise, only a proposal whose line is all on screen is accepted.
      if (key === 'enter' && view && ui.mode === 'detail' && ui.focus === 'inbox' && ui.stale === undefined && ask?.proposal && !proposalOnScreen(view, ui, cols, rows)) {
        set(staled(ui, `the proposal for ask ${ask.id} was not all on screen; nothing was sent`));
        draw();
        continue;
      }
      // `e` puts the supervisor's proposal in the line only when the line shows all of it, and its `enter` sends it only while it still does
      // (the pane may have shrunk): what goes as the human's answer is only what the human could read.
      const mode = ui.mode;
      const editing = typeof mode === 'object' && 'input' in mode && mode.input === 'edit' ? mode.text : null;
      if (ask?.proposal && ui.stale === undefined && ui.focus === 'inbox' && !ui.moved
        && ((key === 'e' && (mode === 'list' || mode === 'detail') && !editFits(ask.id, ask.proposal.answer, cols)) || (key === 'enter' && editing !== null && !editFits(ask.id, editing, cols)))) {
        set(key === 'e' ? { ...ui, status: EDIT_TOO_LONG } : staled(ui, 'the line is longer than the pane'));
        draw();
        continue;
      }
      const opened = ui.mode !== 'detail';
      const r = press(ui, key, view ?? NO_PROJECTS);
      set(r.ui.mode === 'detail' && view ? { ...r.ui, scroll: Math.min(r.ui.scroll ?? 0, detailMax(view, r.ui, cols, rows, detail)) } : seenOnly(r.ui, ui, view, cols, rows));
      draw();
      if (r.quit) break;
      if (r.send) void send(r.send.method, r.send.params, ask?.kind === 'grant');
      else if (opened && ui.mode === 'detail') void poll();
    }
  } finally {
    done = true;
    clearInterval(timer);
    io.out(RESTORE);
  }
  return 0;
}

/** What `boardOnTerminal` uses of the process: its terminal, its signals and its exit. */
export interface Terminal {
  stdin: Pick<NodeJS.ReadStream, 'isTTY' | 'setRawMode' | 'setEncoding' | 'on' | 'off' | 'pause'>;
  stdout: Pick<NodeJS.WriteStream, 'write' | 'columns' | 'rows' | 'on' | 'off'>;
  process: Pick<NodeJS.Process, 'on' | 'off' | 'exit'>;
  call: BoardIO['call'];
  /** The herdr pane this process runs in (herdr sets HERDR_PANE_ID in its panes); none outside herdr. */
  pane?: string;
}

/** The board starts no daemon: with none running its requests fail, and it shows `NO_DAEMON` (render.ts) and tries again at its next poll. */
export const realTerminal = (): Terminal => ({
  stdin: process.stdin, stdout: process.stdout, process, call: (method, params) => call(method, params, { autoStart: false }), pane: process.env.HERDR_PANE_ID || undefined,
});

/**
 * `drover board`: the loop on this process's terminal, stdin in raw mode. The terminal is given back
 * (raw mode off, cursor shown, bracketed paste off, screen cleared) when the loop ends, on SIGINT,
 * SIGTERM or SIGHUP, and on an uncaught error.
 */
export async function boardOnTerminal(project?: string, term: Terminal = realTerminal()): Promise<number> {
  const { stdin, stdout } = term;
  const queue: (string | null)[] = [];
  let wake: (() => void) | null = null;
  const push = (k: string | null) => {
    queue.push(k);
    wake?.();
    wake = null;
  };
  const keys: AsyncIterable<string> = { async *[Symbol.asyncIterator]() {
    for (;;) {
      while (!queue.length) await new Promise<void>(r => (wake = r));
      const k = queue.shift()!;
      if (k === null) return;
      yield k;
    }
  } };
  const reader = keyReader();
  let escTimer: ReturnType<typeof setTimeout> | undefined;
  let pasteTimer: ReturnType<typeof setTimeout> | undefined;
  const onData = (s: string) => {
    clearTimeout(escTimer);
    reader.feed(s).forEach(push);
    if (reader.waiting()) escTimer = setTimeout(() => reader.flush().forEach(push), ESC_MS);
    // The wait runs from the last read: a slow paste is not cut while its data still comes.
    clearTimeout(pasteTimer);
    if (reader.pasting()) {
      pasteTimer = setTimeout(() => {
        reader.dropPaste();
        push(PASTE_DROPPED);
      }, PASTE_MS);
    }
  };
  const onEnd = () => push(null);
  const onResize = () => push('resize');
  const restore = () => {
    if (stdin.isTTY) stdin.setRawMode(false);
    stdout.write(RESTORE);
  };
  const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
  const onSignal = (sig: NodeJS.Signals) => {
    restore();
    term.process.exit(signals[sig as keyof typeof signals]);
  };
  const onCrash = (e: unknown) => {
    restore();
    console.error(e instanceof Error ? e.stack : e);
    term.process.exit(1);
  };
  for (const sig of Object.keys(signals)) term.process.on(sig, onSignal);
  term.process.on('uncaughtException', onCrash);
  term.process.on('unhandledRejection', onCrash);
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.on('data', onData);
  stdin.on('end', onEnd);
  stdout.on('resize', onResize);
  try {
    return await runBoard({ call: term.call, out: s => void stdout.write(s), keys, size: () => ({ cols: stdout.columns || 80, rows: stdout.rows || 24 }) }, { project, pane: term.pane });
  } finally {
    clearTimeout(escTimer);
    clearTimeout(pasteTimer);
    if (stdin.isTTY) stdin.setRawMode(false);
    stdout.write(PASTE_OFF + SHOW_CURSOR);
    stdin.off('data', onData);
    stdin.off('end', onEnd);
    stdin.pause();
    stdout.off('resize', onResize);
    for (const sig of Object.keys(signals)) term.process.off(sig, onSignal);
    term.process.off('uncaughtException', onCrash);
    term.process.off('unhandledRejection', onCrash);
  }
}
