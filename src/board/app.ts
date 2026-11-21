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
import { type BoardView, follow, press, selection, type Ui } from './keys';
import { render, type TicketDetail } from './render';

export interface BoardIO { call<T>(method: string, params: object): Promise<T>; out(s: string): void; keys: AsyncIterable<string>; size(): { cols: number; rows: number } }

const STATUS_MS = 5000;
const NO_PROJECTS: BoardView = { projects: [] };
const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';
const CLEAR = '\x1b[2J';
const HOME = '\x1b[H';

const NAMED: Record<string, string> = { '[A': 'up', '[B': 'down', '[C': 'right', '[D': 'left', OA: 'up', OB: 'down', OC: 'right', OD: 'left' };

/** The keys in what the terminal sent: arrows, enter, tab, backspace, esc and ctrl-c by name, printable characters as themselves; any other sequence or control is dropped. */
export function keyNames(chunk: string): string[] {
  const keys: string[] = [];
  for (let i = 0; i < chunk.length;) {
    const rest = chunk.slice(i);
    const seq = /^\x1b(\[[0-9;?]*[\x20-\x2f]*[\x40-\x7e]|O[A-Z])/.exec(rest);
    if (seq) {
      if (NAMED[seq[1]!]) keys.push(NAMED[seq[1]!]!);
      i += seq[0].length;
      continue;
    }
    const c = String.fromCodePoint(rest.codePointAt(0)!);
    i += c.length;
    const named = ({ '\x1b': 'esc', '\r': 'enter', '\n': 'enter', '\t': 'tab', '\x7f': 'backspace', '\x08': 'backspace', '\x03': 'ctrl-c' } as Record<string, string>)[c];
    if (named) keys.push(named);
    else if (!/[\x00-\x1f\x7f-\x9f]/.test(c)) keys.push(c);
  }
  return keys;
}

/** The daemon is not there to answer (down, starting, restarting): the board shows the retry line. */
const unreachable = (e: unknown) => !(e instanceof RpcError) || ['daemon_unavailable', 'timeout', 'bad_response'].includes(e.code);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function runBoard(io: BoardIO, opts: { project?: string; intervalMs?: number } = {}): Promise<number> {
  let view: BoardView | null = null;
  let detail: TicketDetail | undefined;
  let ui: Ui = { project: 0, focus: 'board', row: 0, mode: 'list', status: null };
  let statusUntil = 0;
  let done = false;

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
    // Each line is the pane's full width, so nothing of an earlier frame is left on it; below the last, the screen is cleared.
    io.out(HOME + lines.join('\r\n') + (lines.length < rows ? '\r\n\x1b[J' : ''));
  };

  const fetch = async () => {
    try {
      const next = await io.call<BoardView>('board', opts.project === undefined ? {} : { project: opts.project });
      if (view !== null) set(follow(ui, view, next));
      view = next;
      const ticket = ui.mode === 'detail' && ui.focus === 'board' ? selection(next, ui).ticket : undefined;
      if (ticket) {
        const show = await io.call<TicketDetail['show']>('ticket.show', { key: ticket.key });
        detail = { show, log: await io.call<LogEntry[]>('log', { ticket: ticket.key }) };
      }
    } catch (e) {
      if (unreachable(e)) view = null;
      else say(e);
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
  const send = async (method: string, params: object) => {
    try {
      await io.call(method, params);
    } catch (e) {
      say(e);
      draw();
    }
    await poll();
  };

  io.out(CLEAR + HIDE_CURSOR);
  draw();
  void poll();
  const timer = setInterval(() => void poll(), opts.intervalMs ?? 1000);
  try {
    for await (const key of io.keys) {
      if (key === 'ctrl-c') break;
      if (key === 'resize') io.out(CLEAR);
      const opened = ui.mode !== 'detail';
      const r = press(ui, key, view ?? NO_PROJECTS);
      set(r.ui);
      draw();
      if (r.quit) break;
      if (r.send) void send(r.send.method, r.send.params);
      else if (opened && ui.mode === 'detail') void poll();
    }
  } finally {
    done = true;
    clearInterval(timer);
    io.out(CLEAR + HOME + SHOW_CURSOR);
  }
  return 0;
}

/**
 * `drover board`: the loop on this process's terminal, stdin in raw mode. The terminal is given back
 * (raw mode off, cursor shown, screen cleared) when the loop ends, on SIGINT, SIGTERM or SIGHUP, and on
 * an uncaught error.
 */
export async function boardOnTerminal(project?: string): Promise<number> {
  const { stdin, stdout } = process;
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
  const onData = (s: string) => keyNames(s).forEach(push);
  const onEnd = () => push(null);
  const onResize = () => push('resize');
  const restore = () => {
    if (stdin.isTTY) stdin.setRawMode(false);
    stdout.write(CLEAR + HOME + SHOW_CURSOR);
  };
  const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
  const onSignal = (sig: NodeJS.Signals) => {
    restore();
    process.exit(signals[sig as keyof typeof signals]);
  };
  const onCrash = (e: unknown) => {
    restore();
    console.error(e instanceof Error ? e.stack : e);
    process.exit(1);
  };
  for (const sig of Object.keys(signals)) process.on(sig, onSignal);
  process.on('uncaughtException', onCrash);
  process.on('unhandledRejection', onCrash);
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.on('data', onData);
  stdin.on('end', onEnd);
  stdout.on('resize', onResize);
  try {
    return await runBoard({
      call: (method, params) => call(method, params),
      out: s => void stdout.write(s),
      keys,
      size: () => ({ cols: stdout.columns || 80, rows: stdout.rows || 24 }),
    }, { project });
  } finally {
    if (stdin.isTTY) stdin.setRawMode(false);
    stdin.off('data', onData);
    stdin.off('end', onEnd);
    stdin.pause();
    stdout.off('resize', onResize);
    for (const sig of Object.keys(signals)) process.off(sig, onSignal);
    process.off('uncaughtException', onCrash);
    process.off('unhandledRejection', onCrash);
  }
}
