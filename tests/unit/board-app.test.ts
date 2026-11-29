import { afterEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { type BoardIO, boardOnTerminal, keyReader, PASTE_HELD, PASTE_IGNORED, PASTE_RESUMED, RESTORE, runBoard, type Terminal } from '../../src/board/app';
import { type BoardView, press, type Ui, WHY_NEEDED } from '../../src/board/keys';
import { RpcError, WRONG_VERSION } from '../../src/daemon/protocol';
import { NO_DAEMON } from '../../src/board/render';
import { ask, project, reviewing, sketch, ticket, ui } from './helpers-board';

afterEach(() => { setSystemTime(); });

const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));
const until = async (cond: () => boolean, what: string) => {
  for (const end = Date.now() + 3000; !cond();) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await tick();
  }
};

/** A scripted terminal: keys pushed by the test, every call answered by `answer`, all output kept. */
function scripted(answer: (method: string, params: object) => unknown) {
  const queue: (string | null)[] = [];
  let wake: (() => void) | null = null;
  const calls: [string, object][] = [];
  const io: BoardIO & { written: string; calls: typeof calls; press(...ks: (string | null)[]): void; screen(): string; lines(): string[] } = {
    written: '', calls,
    call: async <T>(method: string, params: object) => {
      calls.push([method, params]);
      return await answer(method, params) as T;
    },
    out(s) { this.written += s; },
    size: () => ({ cols: 80, rows: 24 }),
    keys: { async *[Symbol.asyncIterator]() {
      for (;;) {
        while (!queue.length) await new Promise<void>(r => (wake = r));
        const k = queue.shift()!;
        if (k === null) return;
        yield k;
      }
    } },
    press(...ks) { queue.push(...ks); wake?.(); },
    /** What the last frame drew, from its cursor home on. */
    screen() { return this.written.slice(this.written.lastIndexOf('\x1b[H')); },
    /** The lines of the last frame. */
    lines() { return this.screen().slice(3).replace(/\r\n\x1b\[J$/, '').split('\r\n').map(l => l.replace(/^\x1b\[K/, '')); },
  };
  return io;
}

const read = (...chunks: string[]) => {
  const r = keyReader();
  return chunks.flatMap(c => r.feed(c));
};

test('the terminal\'s bytes become key names', () => {
  expect(read('\x1b[A', '\x1b[B', 'j', 'k', '\t', '\x7f', '\x1b[D', '\x1bOC')).toEqual(['up', 'down', 'j', 'k', 'tab', 'backspace', 'left', 'right']);
  expect(read('\x1bOA', '\x1bOB', '\x08', '\r')).toEqual(['up', 'down', 'backspace', 'enter']);
  expect(read('\x1b[1;5C\x1b[<0;10;5M\x1b[>1u\x1b[=5h\x00é', '漢')).toEqual(['é', '漢']); // other sequences, private ones too, and controls dropped
  expect(read('\x03')).toEqual(['ctrl-c']);
});

test('one read gives at most one key: a read of more, or a line feed, is pasted text', () => {
  expect(read('looks fine\rxy\r')).toEqual(['paste:looks fine\nxy\n']);
  expect(read('a\r', 'x')).toEqual(['paste:a\n', 'x']); // the next read is a key
  expect(read('\x1b[Bp\x1b[A')).toEqual(['paste:p']); // named keys dropped
  expect(read('\r', '\n', '\n\n')).toEqual(['enter', 'paste:\n', 'paste:\n\n']); // Return sends a carriage return; a line feed is a paste's
  expect(read('a\x03')).toEqual(['ctrl-c']); // ctrl-c in a read quits; the plain keys with it are dropped
  expect(read('xy\x03', '\r\x03', '\x1b[200~\x1b[201~xy', '\x1b[200~p\x1b[201~\r')).toEqual(['ctrl-c', 'ctrl-c', 'paste:', 'paste:p']);
});

/** What the board sends for these reads, one `feed` each, from `at`. */
function sends(at: Ui, ...reads: string[]): unknown[] {
  const v = sketch();
  const r = keyReader();
  let u = at;
  const sent: unknown[] = [];
  for (const k of reads.flatMap(c => r.feed(c))) {
    const out = press(u, k, v);
    u = out.ui;
    if (out.send) sent.push(out.send);
  }
  return sent;
}

test('a paste the terminal did not bracket runs no board command and sends no answer; typed one key per read, the same text does', () => {
  const onTicket = ui({ focus: 'board', row: 1 }); // SHOP-142: t takes over, p pauses, x then y cancels
  expect(sends(onTicket, 'use the proxy')).toEqual([]);
  expect(sends(onTicket, 'xy')).toEqual([]);
  expect(sends(onTicket, 'Ay')).toEqual([]); // autonomous mode stays off
  expect(sends(ui({ focus: 'inbox', row: 2 }), 'a use redis\n')).toEqual([]);
  expect(sends(ui({ focus: 'inbox', row: 1 }), '\n')).toEqual([]); // a lone line feed on the gate approves nothing
  expect(sends(ui({ focus: 'inbox', row: 1 }), '\n\n')).toEqual([]);
  expect(sends(ui({ focus: 'inbox', row: 2 }), 'a', 'use redis', '\r')).toEqual([{ method: 'ask.answer', params: { id: 3, answer: 'use redis' } }]);
  expect(sends(onTicket, 'x', 'y')).toEqual([{ method: 'ticket.cancel', params: { key: 'SHOP-142' } }]);
  expect(sends(ui({ focus: 'inbox', row: 1 }), '\r')).toEqual([{ method: 'ask.accept', params: { id: 2 } }]);
});

test('a bracketed paste is one key, whatever reads it spans; a sequence cut by a read waits for the rest', () => {
  expect(read('\x1b[200~looks fine\rxy\r\x1b[201~j')).toEqual(['paste:looks fine\rxy\r']); // a plain key read with a paste is dropped
  expect(read('\x1b[20', '0~ab\x1b[2', '01~')).toEqual(['paste:ab']);
  expect(read('\x1b', '[A')).toEqual(['up']);
  expect(read('\x1b[', '1;5', 'C', 'x')).toEqual(['x']);
  const r = keyReader();
  expect(r.feed('\x1b')).toEqual([]);
  expect(r.waiting()).toBe(true);
  expect(r.flush()).toEqual(['esc']); // nothing came after it: the esc key
  expect(r.feed('\x1b[1;')).toEqual([]);
  expect(r.flush()).toEqual([]); // an unfinished sequence is dropped, never read as `[` and the rest
  expect(r.feed('\x1bx')).toEqual(['paste:x']); // two keys in one read
});

test('polls, draws, sends a key\'s request and shows its error for 5 s', async () => {
  let view: BoardView = sketch();
  const io = scripted(method => {
    if (method === 'board') return view;
    if (method === 'ask.accept') throw new RpcError('bad_ask', 'ask 3 has no proposal to accept \x1b[2J');
    return { ok: true };
  });
  const done = runBoard(io, { intervalMs: 20 });
  expect(io.written.startsWith('\x1b[2J')).toBe(true);
  await until(() => io.screen().includes('+ BOARD - shop'), 'the first frame');
  expect(io.screen()).toContain('proposed: in-process');
  expect(io.lines()[0]).toStartWith('+ BOARD - shop -');
  expect(io.lines()).toHaveLength(12);
  expect(io.screen()).toEndWith('\r\n\x1b[J'); // below the last line is cleared

  view = { projects: [{ ...view.projects[0]!, active: 4 }] };
  await until(() => io.screen().includes(' 4/5 active'), 'the next poll');

  const polls = io.calls.filter(c => c[0] === 'board').length;
  io.press('tab', 'down', 'down', 'enter');
  await until(() => io.calls.some(c => c[0] === 'ask.accept'), 'the accept');
  expect(io.calls.find(c => c[0] === 'ask.accept')![1]).toEqual({ id: 3, proposal: 9 });
  await until(() => io.screen().includes('ask 3 has no proposal to accept ?[2J'), 'the error');
  expect(io.calls.filter(c => c[0] === 'board').length).toBeGreaterThan(polls); // polled at once after the request
  setSystemTime(new Date(Date.now() + 4000));
  await tick(60);
  expect(io.screen()).toContain('ask 3 has no proposal to accept');
  setSystemTime(new Date(Date.now() + 1100));
  await until(() => !io.screen().includes('ask 3 has no proposal'), 'the error to go');
  io.press('q');
  expect(await done).toBe(0);
});

test('q restores the terminal and returns 0', async () => {
  const io = scripted(() => sketch());
  const done = runBoard(io, { intervalMs: 20 });
  await until(() => io.screen().includes('+ BOARD'), 'a frame');
  expect(io.written).toStartWith('\x1b[2J\x1b[?25l\x1b[?2004h'); // the cursor hidden and bracketed paste on while the board runs
  expect(io.screen()).toStartWith('\x1b[H\x1b[K+ BOARD'); // each line cleared before it is written
  expect(io.screen().split('\r\n').slice(1, 12).every(l => l.startsWith('\x1b[K'))).toBe(true);
  io.press('q');
  expect(await done).toBe(0);
  expect(io.written.endsWith(RESTORE)).toBe(true);
  expect(RESTORE).toBe('\x1b[2J\x1b[H\x1b[?25h\x1b[?2004l'); // the screen cleared, the cursor shown, bracketed paste off
  const after = io.written.length;
  await tick(60);
  expect(io.written.length).toBe(after); // nothing is drawn once it has quit
});

test('the end of input or ctrl-c quits too', async () => {
  for (const last of [null, 'ctrl-c']) {
    const io = scripted(() => sketch());
    const done = runBoard(io, { intervalMs: 20 });
    io.press(last);
    expect(await done).toBe(0);
    expect(io.written.endsWith(RESTORE)).toBe(true);
  }
});

test('a daemon that is down shows the retry line, is polled again and never crashes the board', async () => {
  let up = false;
  const io = scripted(method => {
    if (!up) throw new RpcError('daemon_unavailable', 'could not start the drover daemon');
    return method === 'board' ? sketch() : { ok: true };
  });
  const done = runBoard(io, { intervalMs: 20 });
  await until(() => io.screen().includes('drover daemon is not running; retrying'), 'the retry line');
  io.press('j', 'tab', 'enter', 'x', 'y', 'resize');
  await tick(30);
  up = true;
  await until(() => io.screen().includes('+ BOARD - shop'), 'the board once it is up');
  up = false;
  await until(() => io.screen().includes('drover daemon is not running'), 'the retry line again');
  up = true;
  await until(() => io.screen().includes('+ BOARD - shop'), 'the board again');
  io.press('q');
  expect(await done).toBe(0);
});

test('a daemon error on the poll keeps the board and shows the error', async () => {
  let fail = false;
  const io = scripted(() => {
    if (fail) throw new RpcError('internal', 'internal error (see daemon.log)');
    return sketch();
  });
  const done = runBoard(io, { intervalMs: 20, project: 'shop' });
  await until(() => io.screen().includes('+ BOARD'), 'a frame');
  expect(io.calls[0]).toEqual(['board', { project: 'shop' }]);
  fail = true;
  await until(() => io.screen().includes('internal error (see daemon.log)'), 'the error');
  expect(io.screen()).toContain('+ BOARD - shop');
  io.press('q');
  expect(await done).toBe(0);
});

test('a resize clears the screen and draws at the new size', async () => {
  const io = scripted(() => sketch());
  let cols = 80;
  io.size = () => ({ cols, rows: 24 });
  const done = runBoard(io, { intervalMs: 1000 });
  await until(() => io.screen().includes('+ BOARD'), 'a frame');
  cols = 50;
  const at = io.written.length;
  io.press('resize');
  await until(() => io.written.length > at, 'the redraw');
  expect(io.written.slice(at)).toStartWith('\x1b[2J');
  expect(io.lines()[0]).toHaveLength(50);
  io.press('q');
  await done;
});

test('the detail of a ticket is fetched with its log', async () => {
  const io = scripted((method, params) => {
    if (method === 'board') return sketch();
    if (method === 'ticket.show') return {
      ticket: { key: (params as { key: string }).key, project: 'shop', title: 'Fix', state: 'active', stageId: 'build', dry: false, queuedSeq: 1, budgetGrants: 0, auto: null, takenOver: false, kind: 'ticket', flow: null },
      runs: [], tokens: null, cacheTokens: null, budget: null, prs: [], seats: [],
    };
    if (method === 'log') return [{ id: 1, ts: 0, ticket: 'SHOP-142', actor: 'human', action: 'ticket.start', reason: null, source: null }];
    return { ok: true };
  });
  const done = runBoard(io, { intervalMs: 1000 });
  await until(() => io.screen().includes('+ BOARD'), 'a frame');
  io.press('down', 'o');
  await until(() => io.screen().includes('ticket.start'), 'the detail');
  expect(io.calls).toContainEqual(['ticket.show', { key: 'SHOP-142' }]);
  expect(io.calls).toContainEqual(['log', { ticket: 'SHOP-142' }]);
  expect(io.screen()).toContain('+ TICKET SHOP-142 -');
  expect(io.screen()).toContain('tokens unknown');
  io.press('esc');
  await until(() => io.screen().includes('+ INBOX'), 'the board again');
  io.press('q');
  await done;
});

/** A board whose daemon goes away and comes back with `after`, the keys `before` pressed while it was there and `then` once it is back. */
async function acrossOutage(after: BoardView, before: string[], then: string[]) {
  let state: 'up' | 'down' | 'back' = 'up';
  const io = scripted(method => {
    if (state === 'down') throw new RpcError('daemon_unavailable', 'down');
    if (method === 'board') return state === 'up' ? sketch() : after;
    return { ok: true };
  });
  const done = runBoard(io, { intervalMs: 10 });
  await until(() => io.screen().includes('+ BOARD'), 'a frame');
  io.press(...before);
  await tick(30);
  state = 'down';
  await until(() => io.screen().includes('drover daemon is not running'), 'the outage');
  state = 'back';
  await until(() => io.screen().includes('+ BOARD'), 'the board again');
  io.press(...then);
  await tick(40);
  const sent = io.calls.filter(c => c[0] !== 'board');
  const screen = io.screen();
  io.press('ctrl-c'); // q may be text in an input
  await done;
  return { sent, screen };
}

test('an answer typed before a daemon outage is sent to no ask, not to the one in its row now', async () => {
  const after = sketch();
  after.projects[0]!.inbox.shift(); // ask 1 answered elsewhere meanwhile: ask 3 now sits in ask 2's row
  const r = await acrossOutage(after, ['tab', 'down', 'a', 'h', 'i'], ['enter', 'x', 'y']);
  expect(r.sent).toEqual([]);
  expect(r.screen).toContain('the daemon was away: nothing was sent; esc drops what you typed');
});

test('an unchanged edit of a proposal replaced during an outage is not sent', async () => {
  const after = sketch();
  after.projects[0]!.inbox[2]!.proposal = { id: 11, answer: 'Redis', source: 'x', sourceOk: true };
  expect((await acrossOutage(after, ['tab', 'down', 'down', 'e'], ['enter'])).sent).toEqual([]);
});

test('a cancel confirm open across an outage cancels nothing', async () => {
  const after = sketch();
  after.projects[0]!.tickets.splice(1, 1); // SHOP-142 gone: SHOP-147 now sits in its row
  const r = await acrossOutage(after, ['down', 'x'], ['y']);
  expect(r.sent).toEqual([]);
  expect(r.screen).toContain('the daemon was away: the cancel of SHOP-142 was dropped, nothing was sent');
});

test('the selection follows its ask across an outage', async () => {
  const after = sketch();
  after.projects[0]!.inbox.shift();
  const r = await acrossOutage(after, ['tab', 'down', 'down'], ['enter']);
  expect(r.sent).toEqual([['ask.accept', { id: 3, proposal: 9 }]]); // ask 3, not ask 2 now in row 2... nor the approve in its old row
});

test('a multi-line paste into an answer is text, bracketed or not: nothing is sent', async () => {
  for (const [chunk, want] of [
    ['\x1b[200~looks fine\rxy\r\x1b[201~', []],
    ['looks fine\rxy\r', []],
  ] as const) {
    const io = scripted(m => (m === 'board' ? sketch() : { ok: true }));
    const done = runBoard(io, { intervalMs: 1000 });
    await until(() => io.screen().includes('+ BOARD'), 'a frame');
    const r = keyReader();
    io.press('tab', 'a', ...r.feed(chunk));
    await tick(40);
    expect(io.calls.filter(c => c[0] !== 'board')).toEqual(want as unknown as [string, object][]);
    if (want.length === 0) expect(io.screen()).toContain('answer ask 1: looks fine xy');
    io.press('ctrl-c');
    await done;
  }
});

test('e puts the proposal in the line only when the line shows all of it, and enter sends an edit only while it still does', async () => {
  for (const cols of [80, 400]) {
    const v = sketch();
    v.projects[0]!.inbox[2]!.proposal!.answer = `in-process, ${'because '.repeat(36)}`; // about 300 characters
    const io = scripted(m => (m === 'board' ? v : { ok: true }));
    io.size = () => ({ cols, rows: 24 });
    const done = runBoard(io, { intervalMs: 1000 });
    await until(() => io.screen().includes('+ BOARD'), 'a frame');
    io.press('tab', 'down', 'down', 'e');
    if (cols === 80) {
      await until(() => io.screen().includes('this proposal is longer than the line: o, then enter, accepts it'), 'the status');
      expect(io.screen()).not.toContain('edit the proposal for ask 3');
    } else {
      await until(() => io.screen().includes('edit the proposal for ask 3: in-process, because'), 'the edit line');
      io.press('x');
      io.size = () => ({ cols: 120, rows: 24 }); // the pane shrank: the line no longer shows all of it
      io.press('enter');
      await until(() => io.screen().includes('the line is longer than the pane'), 'the refusal');
    }
    await tick(20);
    expect(io.calls.filter(c => c[0] !== 'board')).toEqual([]);
    io.press('ctrl-c');
    await done;
  }
});

test('enter on a row whose proposal is cut opens its detail, and accepts from there', async () => {
  const v = sketch();
  v.projects[0]!.inbox[2]!.proposal!.answer = `in-process, ${'because '.repeat(20)}`;
  const io = scripted(m => (m === 'board' ? v : { ok: true }));
  const done = runBoard(io, { intervalMs: 1000 });
  await until(() => io.screen().includes('+ BOARD'), 'a frame');
  io.press('tab', 'down', 'down', 'enter');
  await until(() => io.screen().includes('+ ASK 3 -'), 'the detail');
  expect(io.calls.filter(c => c[0] !== 'board')).toEqual([]);
  io.press('enter');
  await until(() => io.calls.some(c => c[0] === 'ask.accept'), 'the accept');
  expect(io.calls.find(c => c[0] === 'ask.accept')![1]).toEqual({ id: 3, proposal: 9 });
  io.press('q');
  await done;
});

test('a tag counts in whether a row shows its proposal whole: enter on a row cut by it opens the detail, and accepts from there', async () => { // luumo flow, Task 2
  const v = sketch();
  const a = v.projects[0]!.inbox[2]!;
  a.proposal!.answer = 'x'.repeat(78 - ' ^ SHOP-139 choice   Cache in Redis or in-process?  proposed: '.length); // whole at 80 columns without the tag
  a.audience = 'product';
  const io = scripted(m => (m === 'board' ? v : { ok: true }));
  const done = runBoard(io, { intervalMs: 1000 });
  await until(() => io.screen().includes('+ BOARD'), 'a frame');
  expect(io.screen()).toContain('choice   [product] Cache in Redis or in-process?  proposed: xxx');
  io.press('tab', 'down', 'down', 'enter');
  await until(() => io.screen().includes('+ ASK 3 -'), 'the detail');
  expect(io.screen()).toContain('^ SHOP-139 choice  [product] Cache in Redis or in-process?');
  expect(io.calls.filter(c => c[0] !== 'board')).toEqual([]);
  io.press('enter');
  await until(() => io.calls.some(c => c[0] === 'ask.accept'), 'the accept');
  expect(io.calls.find(c => c[0] === 'ask.accept')![1]).toEqual({ id: 3, proposal: 9 });
  io.press('q');
  await done;
});

// E-M11: a reject whose notes file could not be taken is the daemon's word, not an error of the board.
test('a warning the daemon answers with is shown as the daemon said it', async () => {
  const io = scripted(m => (m === 'board' ? sketch() : { warning: 'the notes file of this ask could not be read: it was rejected without notes' }));
  const done = runBoard(io, { intervalMs: 1000 });
  await until(() => io.screen().includes('+ BOARD'), 'a frame');
  io.press('tab', 'a', 'n', 'o', 'enter');
  await until(() => io.screen().includes('the notes file of this ask could not be read'), 'the warning');
  expect(io.screen()).not.toContain('the board hit an error');
  io.press('q');
  await done;
});

test('an error of the board itself is shown as one, not as a daemon that is down', async () => {
  const io = scripted(() => { throw new TypeError('x is not a function'); });
  const done = runBoard(io, { intervalMs: 20 });
  await until(() => io.screen().includes('the board hit an error: x is not a function'), 'the error line');
  expect(io.screen()).not.toContain('daemon is not running');
  io.press('q');
  await done;
  const reset = scripted(() => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); });
  const d2 = runBoard(reset, { intervalMs: 20 });
  await until(() => reset.screen().includes('drover daemon is not running'), 'the retry line');
  reset.press('q');
  await d2;
});

/** A terminal for boardOnTerminal: stdin and stdout as event emitters, its process's signals and exit recorded. */
function fakeTerminal() {
  const calls: [string, object][] = [];
  const answer = (method: string) => (method === 'board' ? sketch() : method === 'log' ? [] : {
    ticket: { key: 'SHOP-142', project: 'shop', title: 'Fix', state: 'active', stageId: 'build', dry: false, queuedSeq: 1, budgetGrants: 0, auto: null, takenOver: false, kind: 'ticket', flow: null },
    runs: [], tokens: null, cacheTokens: null, budget: null, prs: [], seats: [],
  });
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, raw: false, setRawMode(on: boolean) { this.raw = on; return this; }, setEncoding() { return this; }, pause() { return this; } });
  const stdout = Object.assign(new EventEmitter(), { written: '', columns: 80, rows: 24, write(s: string) { this.written += s; return true; } });
  const proc = Object.assign(new EventEmitter(), { exits: [] as number[], exit(code: number) { this.exits.push(code); } });
  const term = { stdin, stdout, process: proc, call: async <T>(method: string, params: object) => { calls.push([method, params]); return answer(method) as T; } } as unknown as Terminal;
  return { term, stdin, stdout, proc, calls };
}

test('boardOnTerminal gives the terminal back on quit, on a signal and on an uncaught error', async () => {
  const quit = fakeTerminal();
  const done = boardOnTerminal(undefined, quit.term);
  expect(quit.stdin.raw).toBe(true);
  expect(quit.stdout.written).toContain('\x1b[?2004h');
  await until(() => quit.stdout.written.includes('+ BOARD'), 'a frame');
  quit.stdin.emit('data', 'q');
  expect(await done).toBe(0);
  expect(quit.stdin.raw).toBe(false);
  expect(quit.stdout.written).toContain(RESTORE);
  expect(quit.stdin.listenerCount('data') + quit.stdout.listenerCount('resize') + quit.proc.listenerCount('SIGTERM') + quit.proc.listenerCount('uncaughtException')).toBe(0);

  for (const [event, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129], ['uncaughtException', 1], ['unhandledRejection', 1]] as const) {
    const t = fakeTerminal();
    const running = boardOnTerminal(undefined, t.term);
    await until(() => t.stdout.written.includes('+ BOARD'), 'a frame');
    const err = console.error;
    console.error = () => {};
    try {
      t.proc.emit(event, event === 'uncaughtException' || event === 'unhandledRejection' ? new Error('boom') : event);
    } finally {
      console.error = err;
    }
    expect(t.proc.exits).toEqual([code]);
    expect(t.stdin.raw).toBe(false);
    expect(t.stdout.written.endsWith(RESTORE)).toBe(true);
    t.stdin.emit('end');
    await running;
  }

  const thrown = fakeTerminal();
  Object.defineProperty(thrown.stdout, 'columns', { get: () => { throw new Error('the terminal is gone'); } });
  await expect(boardOnTerminal(undefined, thrown.term)).rejects.toThrow('the terminal is gone');
  expect(thrown.stdin.raw).toBe(false);
  expect(thrown.stdout.written).toContain(RESTORE);
  expect(thrown.stdout.written.endsWith('\x1b[?2004l\x1b[?25h')).toBe(true);
});

test('boardOnTerminal reads a lone ESC as esc once nothing follows it, and a split arrow as one key', async () => {
  const t = fakeTerminal();
  const done = boardOnTerminal(undefined, t.term);
  await until(() => t.stdout.written.includes('+ BOARD'), 'a frame');
  t.stdin.emit('data', '\x1b');
  t.stdin.emit('data', '[B'); // down, in two reads: not esc, `[` (a project switch) and B
  t.stdin.emit('data', 'o');
  await until(() => t.stdout.written.includes('+ TICKET SHOP-142 -'), 'the detail of the second ticket');
  t.stdin.emit('data', '\x1b');
  await until(() => t.stdout.written.lastIndexOf('+ INBOX') > t.stdout.written.lastIndexOf('+ TICKET'), 'esc back to the board');
  t.stdin.emit('data', 'q');
  await done;
});

/** What boardOnTerminal sent besides polling. */
const sentBy = (t: ReturnType<typeof fakeTerminal>) => t.calls.filter(c => !['board', 'ticket.show', 'log'].includes(c[0]));

test('a slow bracketed paste is text to the end, whatever its pace: nothing of it runs as a key', async () => {
  const t = fakeTerminal();
  const done = boardOnTerminal(undefined, t.term);
  await until(() => t.stdout.written.includes('+ BOARD'), 'a frame');
  // On the board, SHOP-150 selected: as keys, its tail would take over, pause and cancel it.
  t.stdin.emit('data', '\x1b[200~first part of a long paste ');
  await tick(1200);
  t.stdin.emit('data', 'still pasting, ');
  await tick(1200);
  t.stdin.emit('data', 'the plan is fine\r');
  t.stdin.emit('data', 'xy tp\x1b[201~');
  await tick(150);
  expect(sentBy(t)).toEqual([]);
  expect(t.stdout.written).not.toContain(PASTE_HELD);
  t.stdin.emit('data', '\x03');
  await done;
}, 10000);

/** A board on a fake terminal, focus moved by `before`, then a bracketed paste that stalls past 2 s and comes back later with `tail`. */
async function stalledPaste(before: string[], tail: string[]) {
  const t = fakeTerminal();
  const done = boardOnTerminal(undefined, t.term);
  await until(() => t.stdout.written.includes('+ BOARD'), 'a frame');
  for (const k of before) {
    t.stdin.emit('data', k);
    await tick(20);
  }
  t.stdin.emit('data', '\x1b[200~a long paste');
  await until(() => t.stdout.written.includes(PASTE_HELD), 'the paste dropped');
  await tick(600);
  for (const piece of tail) {
    t.stdin.emit('data', piece);
    await tick(700); // however late each piece comes
  }
  return { t, done };
}

test('the rest of a stalled paste is never keys, however late it comes, until esc: no cancel, no autonomy, no accept, no answer', async () => {
  for (const [before, tail] of [
    [[], [' use the proxy', ' and more']], // board: o, x and y would cancel SHOP-150
    [[], ['Aye']], // A then y would turn autonomous mode on
    [['\t', 'j'], ['ok\r']], // the approve gate of ask 2: o then enter would approve it
    [['\t'], ['a fix for it\r']], // ask 1: a would answer it
  ] as const) {
    const { t, done } = await stalledPaste([...before], [...tail]);
    expect(sentBy(t)).toEqual([]);
    expect(t.stdout.written.slice(t.stdout.written.lastIndexOf('\x1b[H'))).toContain(PASTE_HELD); // said until esc
    t.stdin.emit('data', '\x1b'); // the human's esc: keys again
    await until(() => !t.stdout.written.slice(t.stdout.written.lastIndexOf('\x1b[H')).includes(PASTE_HELD), 'the word to go');
    t.stdin.emit('data', 'p');
    await until(() => sentBy(t).length > 0, 'the key after esc');
    expect(sentBy(t).at(-1)![0]).toBe('ticket.pause');
    t.stdin.emit('data', 'q');
    await done;
  }
}, 40000);

test('the rest of a stalled paste ends at its end marker, split or not; keys after it are read', async () => {
  const { t, done } = await stalledPaste([], ['the rest: xy tp', 'more x\x1b[2', '01~']);
  expect(sentBy(t)).toEqual([]);
  t.stdin.emit('data', 'o');
  await until(() => t.stdout.written.includes('+ TICKET SHOP-150 -'), 'the detail');
  expect(t.stdout.written.slice(t.stdout.written.lastIndexOf('\x1b[H'))).not.toContain(PASTE_HELD);
  expect(sentBy(t)).toEqual([]);
  t.stdin.emit('data', 'q');
  expect(await done).toBe(0);
}, 20000);

test('the reader throws away everything after a dropped paste until its end marker or a lone ESC read', () => {
  const r = keyReader();
  expect(r.feed('\x1b[200~abc')).toEqual([]);
  expect(r.pasting()).toBe(true);
  r.dropPaste();
  expect([r.pasting(), r.discarding()]).toEqual([false, true]);
  expect(r.feed('jx\x1b[20')).toEqual([]);
  expect(r.feed('1~j')).toEqual([PASTE_RESUMED]); // a plain key read with the end is dropped
  r.dropPaste();
  expect(r.feed('xy')).toEqual([]);
  expect(r.feed('\x1bx')).toEqual([]); // an ESC inside a read is not the human's esc
  expect(r.feed('\x1b')).toEqual([]); // a lone ESC: resumed only if nothing follows within the escape wait
  expect(r.waiting()).toBe(true);
  expect(r.flush()).toEqual([PASTE_RESUMED]);
  expect(r.feed('[201~j')).toEqual(['j']); // were that ESC a split end marker's first byte, its tail is no keys
  expect(r.discarding()).toBe(false);
  r.dropPaste();
  expect(r.feed('\x1b')).toEqual([]);
  expect(r.feed('[31mred, use the proxy')).toEqual([]); // more came at once: that ESC was the paste's
  expect(r.waiting()).toBe(false);
  expect(r.discarding()).toBe(true);
  expect(r.feed('\x03')).toEqual(['ctrl-c']); // a lone ctrl-c read still quits
  expect(r.feed('q\x03')).toEqual([]);
});

test('an arrow split by a gap shorter than 100 ms is one key; after a longer gap neither half is', async () => {
  for (const [gap, want] of [[50, [['ticket.pause', { key: 'SHOP-142' }]]], [150, []]] as const) {
    for (const start of ['\x1b[', '\x1bO']) {
      const t = fakeTerminal();
      const done = boardOnTerminal(undefined, t.term);
      await until(() => t.stdout.written.includes('+ BOARD'), 'a frame');
      t.stdin.emit('data', start);
      await tick(gap);
      t.stdin.emit('data', 'B'); // down, onto SHOP-142; were the B a key alone, nothing; were `[` one, the project switch
      await tick(20);
      t.stdin.emit('data', 'p');
      await tick(60);
      // after the long gap the selection did not move: p pauses SHOP-150
      expect(sentBy(t)).toEqual(gap === 50 ? want as unknown as [string, object][] : [['ticket.pause', { key: 'SHOP-150' }]]);
      t.stdin.emit('data', 'q');
      await done;
    }
  }
  const r = keyReader();
  expect(r.feed('\x1b[')).toEqual([]);
  expect(r.flush()).toEqual([]);
  expect(r.feed('A')).toEqual([]); // the lone final byte goes with its sequence: no auto.set
  expect(r.feed('A')).toEqual(['A']);
});

/** A board on `view()` (read at every poll), the keys pressed in turn. */
async function pressing(view: () => BoardView, ...ks: string[]) {
  const io = scripted(m => (m === 'board' ? view() : m === 'log' ? [] : { ok: true }));
  const done = runBoard(io, { intervalMs: 10 });
  await until(() => io.screen().includes('+ BOARD'), 'a frame');
  for (const k of ks) {
    io.press(k);
    await tick(15);
  }
  return { io, done, sent: () => io.calls.filter(c => c[0] !== 'board') };
}

test('enter in a scrolled ask detail accepts no proposal it did not show: replaced, appeared, or scrolled off', async () => {
  const long = (proposal: BoardView['projects'][0]['inbox'][0]['proposal'], type: 'choice' | 'question' = 'choice') => {
    const v = sketch();
    const a = v.projects[0]!.inbox[2]!;
    Object.assign(a, { proposal, type, options: type === 'question' ? [] : a.options, body: Array.from({ length: 60 }, (_, i) => `body line ${i}`).join('\n') });
    return v;
  };
  // Replaced while the detail is open, scrolled 40 lines.
  let cur = long({ id: 9, answer: 'in-process', source: 'notes/cache.md', sourceOk: true });
  const a = await pressing(() => cur, 'tab', 'down', 'down', 'o', ...Array(40).fill('j'));
  cur = long({ id: 12, answer: 'Redis', source: 'x', sourceOk: true });
  await tick(40);
  a.io.press('enter');
  await tick(40);
  expect(a.sent()).toEqual([]);
  expect(a.io.screen()).toContain('the proposal for ask 3 changed');
  a.io.press('ctrl-c');
  await a.done;
  // A question with no proposal yet; one appears while it is read.
  cur = long(null, 'question');
  const b = await pressing(() => cur, 'tab', 'down', 'down', 'o', ...Array(10).fill('j'), 'enter');
  expect(b.sent()).toEqual([]);
  cur = long({ id: 12, answer: 'drop the table', source: 'x', sourceOk: true }, 'question');
  await tick(40);
  b.io.press('enter');
  await tick(40);
  expect(b.sent()).toEqual([]);
  b.io.press('ctrl-c');
  await b.done;
  // The same proposal, scrolled off the screen: the detail goes stale rather than accept it unseen.
  cur = long({ id: 9, answer: 'in-process', source: 'notes/cache.md', sourceOk: true });
  const c = await pressing(() => cur, 'tab', 'down', 'down', 'o', ...Array(10).fill('j'), 'enter');
  expect(c.sent()).toEqual([]);
  expect(c.io.screen()).toContain('the proposal for ask 3 was not all on screen; nothing was sent');
  c.io.press('ctrl-c');
  await c.done;
  // Scrolled back to it, a fresh detail accepts.
  const d = await pressing(() => cur, 'tab', 'down', 'down', 'o', 'j', 'k', 'enter');
  await until(() => d.sent().length > 0, 'the accept');
  expect(d.sent()).toEqual([['ask.accept', { id: 3, proposal: 9 }]]);
  d.io.press('q');
  await d.done;
});

test('after esc from an input made stale by an outage, the selection is still on its ask', async () => {
  let state: 'up' | 'down' | 'back' = 'up';
  const after = sketch();
  after.projects[0]!.inbox.shift(); // ask 1 answered meanwhile: ask 2 moves up a row
  const io = scripted(m => {
    if (state === 'down') throw new RpcError('daemon_unavailable', 'down');
    return m === 'board' ? (state === 'up' ? sketch() : after) : { ok: true };
  });
  const done = runBoard(io, { intervalMs: 10 });
  await until(() => io.screen().includes('+ BOARD'), 'a frame');
  io.press('tab', 'down', 'r'); // a reject note on ask 2
  await tick(30);
  state = 'down';
  await until(() => io.screen().includes('drover daemon is not running'), 'the outage');
  state = 'back';
  await until(() => io.screen().includes('+ BOARD'), 'the board again');
  io.press('esc');
  await tick(30);
  expect(io.screen().split('\r\n').find(l => l.includes('\x1b[7m'))).toContain('SHOP-150 approve  Spec ready');
  io.press('a', 'n', 'o', 'enter');
  await until(() => io.calls.some(c => c[0] === 'ask.answer'), 'the answer');
  expect(io.calls.filter(c => c[0] !== 'board')).toEqual([['ask.answer', { id: 2, answer: 'no' }]]);
  io.press('q');
  await done;
});

test('an escape sequence split anywhere by a 105 ms gap is no keys: neither esc and `[` nor its final byte act', async () => {
  for (const [first, rest] of [['\x1b', '[A'], ['\x1b', 'OA'], ['\x1b[1;', '5A'], ['\x1b[', '1;5A']] as const) {
    const t = fakeTerminal();
    const done = boardOnTerminal(undefined, t.term);
    await until(() => t.stdout.written.includes('+ BOARD'), 'a frame');
    t.stdin.emit('data', first);
    await tick(105);
    t.stdin.emit('data', rest);
    await tick(20);
    t.stdin.emit('data', 'y'); // were the A read, its confirm would take this y
    await tick(40);
    expect(sentBy(t)).toEqual([]);
    expect(t.stdout.written).not.toContain('turn autonomous mode on');
    t.stdin.emit('data', 'q');
    await done;
  }
  const r = keyReader();
  for (const [first, rest] of [['\x1b', '[A'], ['\x1b', 'OA'], ['\x1b[1;', '5A'], ['\x1b[', '1;5A'], ['\x1bO', 'A']] as const) {
    r.feed(first);
    r.flush();
    expect(r.feed(rest)).toEqual([]);
  }
  r.feed('\x1b');
  expect(r.flush()).toEqual(['esc']);
  expect(r.feed('j')).toEqual(['j']); // no sequence's tail: the key as typed
});

test('A asks before turning autonomous mode on; y sends it', async () => {
  const io = scripted(m => (m === 'board' ? sketch() : { ok: true }));
  const done = runBoard(io, { intervalMs: 1000 });
  await until(() => io.screen().includes('+ BOARD'), 'a frame');
  io.press('A');
  await until(() => io.screen().includes('turn autonomous mode on for project shop? y to turn it on'), 'the confirm');
  expect(io.calls.filter(c => c[0] !== 'board')).toEqual([]);
  io.press('y');
  await until(() => io.calls.some(c => c[0] === 'auto.set'), 'the request');
  expect(io.calls.filter(c => c[0] === 'auto.set')).toEqual([['auto.set', { project: 'shop', on: true }]]);
  io.press('q');
  await done;
});

test('a confirm to turn a project\'s autonomous mode on stays open across polls on an empty project', async () => {
  for (const focus of [[], ['tab']]) {
    const io = scripted(m => (m === 'board' ? { projects: [project()] } : { ok: true }));
    const done = runBoard(io, { intervalMs: 10 });
    await until(() => io.screen().includes('+ BOARD'), 'a frame');
    io.press(...focus, 'A');
    await tick(100); // ten polls
    expect(io.screen()).toContain('turn autonomous mode on for project shop?');
    io.press('y');
    await until(() => io.calls.some(c => c[0] === 'auto.set'), 'the request');
    expect(io.calls.filter(c => c[0] === 'auto.set')).toEqual([['auto.set', { project: 'shop', on: true }]]);
    io.press('q');
    await done;
  }
});

test('an ESC inside a stalled paste\'s rest, alone in its read, does not end the throwing away', async () => {
  const { t, done } = await stalledPaste([], []);
  t.stdin.emit('data', 'red ');
  t.stdin.emit('data', '\x1b');
  t.stdin.emit('data', '[31mred text, use the proxy'); // within the escape wait
  await tick(300);
  t.stdin.emit('data', ' and xy');
  await tick(150);
  expect(sentBy(t)).toEqual([]);
  expect(t.stdout.written.slice(t.stdout.written.lastIndexOf('\x1b[H'))).toContain(PASTE_HELD);
  t.stdin.emit('data', '\x1b');
  await until(() => !t.stdout.written.slice(t.stdout.written.lastIndexOf('\x1b[H')).includes(PASTE_HELD), 'esc');
  t.stdin.emit('data', 'q');
  await done;
}, 20000);

test('ctrl-c quits while a dropped paste is held, and gives the terminal back', async () => {
  const { t, done } = await stalledPaste([], ['more paste']);
  t.stdin.emit('data', '\x03');
  expect(await done).toBe(0);
  expect(t.stdin.raw).toBe(false);
  expect(t.stdout.written).toContain(RESTORE);
  expect(sentBy(t)).toEqual([]);
}, 20000);

test('held, an input keeps its text and mode, and says so with esc go on; after esc its own hint returns', async () => {
  const { t, done } = await stalledPaste(['\t', 'a', 'h', 'i'], ['rest']);
  const frame = () => t.stdout.written.slice(t.stdout.written.lastIndexOf('\x1b[H'));
  expect(frame()).toContain(PASTE_HELD);
  expect(frame()).toContain('  esc go on');
  t.stdin.emit('data', '\x1b');
  await until(() => frame().includes('answer ask 1: hi'), 'the input again');
  expect(frame()).toContain('  enter send   esc drop');
  t.stdin.emit('data', '\r');
  await until(() => sentBy(t).length > 0, 'the answer');
  expect(sentBy(t)).toEqual([['ask.answer', { id: 1, answer: 'hi' }]]);
  t.stdin.emit('data', 'q');
  await done;
}, 20000);

/** The board on a fake terminal, each of `reads` one read `gap` ms after the last; what it sent besides polling. */
async function reading(reads: string[], gap = 20) {
  const t = fakeTerminal();
  const done = boardOnTerminal(undefined, t.term);
  await until(() => t.stdout.written.includes('+ BOARD'), 'a frame');
  for (const r of reads) {
    t.stdin.emit('data', r);
    await tick(gap);
  }
  return { t, done };
}

test('keys run together outside a line are not taken, and the keys right after them are thrown away until 300 ms of quiet', async () => {
  for (const reads of [
    ['\t', 'j', 'j', 'an', 'o', ' ', 'u', 's', 'e', '\r'], // meant: a, then "no use": not the proposal accepted
    ['\t', 'j', 'an', 'o', '\r'], // on the gate: not approved
    ['\t', 'j', 'a ', 'r', 'e', 'd', 'o', '\r'], // on the gate: not rejected
    ['\t', 'j', 'some pasted text', '\r'], // a paste split by a read: not approved
  ]) {
    const { t, done } = await reading(reads);
    expect(sentBy(t)).toEqual([]);
    expect(t.stdout.written).toContain(PASTE_IGNORED.slice(0, 40));
    await tick(350); // quiet: keys act again
    t.stdin.emit('data', 'p');
    await until(() => sentBy(t).length > 0, 'the key after the quiet');
    expect(sentBy(t)).toEqual([['ticket.pause', { key: reads[2] === 'j' ? 'SHOP-139' : 'SHOP-150' }]]); // the selected ask's ticket
    t.stdin.emit('data', 'q');
    await done;
  }
}, 30000);

test('a read of several keys keeps only ctrl-c and pastes: its plain keys never act', async () => {
  for (const [reads, quits] of [[['xy\x03'], true], [['\t', 'j', '\r\x03'], true], [['\x1b[200~\x1b[201~xy'], false]] as const) {
    const { t, done } = await reading([...reads]);
    expect(sentBy(t)).toEqual([]);
    if (quits) expect(await done).toBe(0);
    else {
      t.stdin.emit('data', '\x03');
      await done;
    }
  }
});

test('the discard notice stays while keys keep being thrown away', async () => {
  const io = scripted(() => sketch());
  const done = runBoard(io, { intervalMs: 20 });
  await until(() => io.screen().includes('+ BOARD'), 'the first frame');
  const notice = PASTE_IGNORED.slice(0, 40);
  const t0 = Date.now();
  const at = async (ms: number) => { setSystemTime(new Date(t0 + ms)); await tick(60); }; // a poll draws in that time
  setSystemTime(new Date(t0));
  io.press('paste:some pasted text'); // outside an input
  await until(() => io.screen().includes(notice), 'the notice');
  for (let ms = 250; ms <= 6000; ms += 250) { // one key every 250 ms: each inside the 300 ms of quiet the last one renewed
    if (ms === 6000) {
      await at(5900);
      expect(io.screen()).toContain(notice);
    }
    setSystemTime(new Date(t0 + ms));
    io.press('p');
    await tick();
  }
  await at(6000 + 4900);
  expect(io.screen()).toContain(notice);
  await at(6000 + 5000); // 5 s after the last key
  expect(io.screen()).not.toContain(notice);
  expect(io.lines().at(-1)!.trim()).toBe(''); // the status is null
  expect(io.calls.filter(c => !['board', 'ticket.show', 'log'].includes(c[0]))).toEqual([]); // none of the keys acted
  io.press('q');
  expect(await done).toBe(0);
});

test('v sends the board\'s own pane, set once at its start; a ticket without a pull request sends nothing', async () => {
  const io = scripted(method => (method === 'board' ? reviewing() : { ok: true }));
  const done = runBoard(io, { intervalMs: 1000, pane: 'p7' });
  await until(() => io.screen().includes('| Reviews  api-pr-17 * (review)'), 'a frame');
  io.press('v', 'down', 'down', 'down', 'down', 'down', 'v'); // SHOP-150 has none; SHOP-120, the sixth row, has one
  await until(() => io.calls.some(c => c[0] === 'ticket.pr'), 'the request');
  expect(io.lines().at(-1)!.trim()).toBe('the pull request of SHOP-120 opens in a new pane in herdr');
  io.press('down', 'v'); // the review
  await until(() => io.calls.filter(c => c[0] === 'ticket.pr').length === 2, 'the second request');
  expect(io.calls.filter(c => c[0] === 'ticket.pr')).toEqual([['ticket.pr', { key: 'SHOP-120', pane: 'p7' }], ['ticket.pr', { key: 'api-pr-17', pane: 'p7' }]]);
  io.press('q');
  await done;
});

test('boardOnTerminal takes its pane from the terminal it runs on; outside herdr a request names none', async () => {
  for (const [pane, want] of [['p9', { key: 'SHOP-120', pane: 'p9' }], [undefined, { key: 'SHOP-120' }]] as const) {
    const t = fakeTerminal();
    const call = t.term.call;
    Object.assign(t.term, { pane, call: async (method: string, params: object) => (method === 'board' ? (t.calls.push([method, params]), reviewing()) : call(method, params)) });
    const done = boardOnTerminal(undefined, t.term);
    await until(() => t.stdout.written.includes('| Reviews'), 'a frame');
    for (const k of ['j', 'j', 'j', 'j', 'j', 'v']) {
      t.stdin.emit('data', k);
      await tick();
    }
    await until(() => t.calls.some(c => c[0] === 'ticket.pr'), 'the request');
    expect(t.calls.find(c => c[0] === 'ticket.pr')![1]).toStrictEqual(want);
    t.stdin.emit('data', 'q');
    await done;
  }
});

/** Answers shaped as a daemon from before the review row gives them: no `reviews`, tickets without `prs` and `seats`, `ticket.show` without `prs` and `seats`. */
const OLD_TICKET = { key: 'S-1', title: 'T', stageId: 'build', mark: '*', takenOver: false, auto: null };
const oldBoard = (extra: object = {}, t: object = OLD_TICKET) => ({ projects: [{
  name: 'shop', active: 1, maxActive: 5, agents: 1, maxAgents: 8, auto: false, supervisor: { persona: null, working: false, over: false, tokens: null, cap: 1 },
  columns: ['build'], tickets: [t], inbox: [], ...extra,
}] });
const OLD_SHOW = {
  ticket: { key: 'S-1', project: 'shop', title: 'T', state: 'active', stageId: 'build', dry: false, queuedSeq: 1, budgetGrants: 0, auto: null, takenOver: false, kind: 'ticket', flow: null },
  runs: [], tokens: null, cacheTokens: null, budget: null,
};

test.each([
  ['a board answer without reviews', () => oldBoard(), ['j'], ' S-1 *'],
  ['a ticket.show without prs and seats', () => oldBoard({ reviews: [] }, { ...OLD_TICKET, prs: [], seats: 0 }), ['o'], '+ TICKET S-1 -'],
  ['v on a ticket without prs', () => oldBoard({ reviews: [] }), ['v'], ' S-1 *'],
] as const)('answers shaped as an older daemon gives them do not end the board: %s', async (_, board, presses, shown) => {
  const io = scripted(method => (method === 'board' ? board() : method === 'log' ? [] : OLD_SHOW));
  let failed: unknown;
  const done = runBoard(io, { intervalMs: 20, pane: 'p1' }).catch(e => { failed = e; });
  await until(() => io.screen().includes('+ BOARD'), 'a frame');
  io.press(...presses);
  await until(() => io.screen().includes(shown), 'the frame after the key');
  const polls = io.calls.filter(c => c[0] === 'board').length;
  await until(() => io.calls.filter(c => c[0] === 'board').length > polls + 1, 'two more polls');
  expect(io.calls.filter(c => c[0] === 'ticket.pr')).toEqual([]);
  io.press('esc', 'q');
  await done;
  expect(failed).toBeUndefined();
});

test('a daemon from another version: the board says so on its status line, sends nothing and keeps polling', async () => {
  let old = true;
  const io = scripted(method => {
    if (old) throw new RpcError('wrong_version', WRONG_VERSION);
    return method === 'board' ? reviewing() : { ok: true };
  });
  const done = runBoard(io, { intervalMs: 20 });
  const line = `${WRONG_VERSION.slice(0, 79)}…`; // cut to the pane's 80 cells: what to run is still on it
  expect(line).toContain('run drover daemon stop');
  await until(() => io.screen().includes(line), 'the line');
  expect(io.lines()).toEqual([line]); // no view yet: the one line, not the daemon-is-down line
  const polls = io.calls.length;
  await until(() => io.calls.length > polls + 2, 'more polls');
  expect(io.lines()).toEqual([line]);
  old = false; // the human ran drover daemon stop and started the new one; the next poll finds it
  await until(() => io.screen().includes('| Reviews'), 'the board');
  io.press('q');
  expect(await done).toBe(0);
});

// ---- the board starts no daemon (Task 13 O1) ----

test('the board\'s own requests go out with autoStart off, so none of them starts a daemon', async () => {
  const client = await import('../../src/daemon/client');
  const { realTerminal } = await import('../../src/board/app');
  const spy = spyOn(client, 'call').mockImplementation(async () => { throw new RpcError('daemon_unavailable', 'the drover daemon is not running'); });
  try {
    await expect(realTerminal().call('board', { project: 'shop' })).rejects.toMatchObject({ code: 'daemon_unavailable' });
    expect(spy.mock.calls).toEqual([['board', { project: 'shop' }, { autoStart: false }]]);
  } finally {
    spy.mockRestore();
  }
  expect(NO_DAEMON).toBe('drover daemon is not running; retrying (start it: drover daemon ensure)');
});

test('on an ask that needs a reason, a held or pasted enter approves nothing; the reason typed and a second enter do', async () => {
  const view = (): BoardView => ({ projects: [project({ tickets: [ticket('S-1', 'build', '^')], inbox: [ask(7, 'S-1', 'approve', 'build: 1 change(s) need your approval', { kind: 'diff' })] })] });
  const PASTED = PASTE_IGNORED;
  for (const [reads, want, shows] of [
    [['\r', '\r', '\r', '\r'], [], 'reason: '], // enter held down: the first opens the line, the rest send nothing
    [['\rok\r'], [], PASTED], // a paste the terminal did not bracket, enters and all: not even the line opens
    [['\r\r'], [], PASTED],
    [['\x1b[200~\rok\r\x1b[201~'], [], PASTED],
    [['\r', '\x1b[200~because\rit is small\r\x1b[201~'], [], 'reason: because it is small '], // a paste into the line is text
    [['\r', 'because\rit is small\r'], [], 'reason: because it is small '],
    [['w', '\x1b[200~ok\r\x1b[201~'], [], 'reason: ok '],
    [['\r', 'o', 'k', '\r'], [['ask.answer', { id: 7, answer: 'approve', why: 'ok' }]], ''],
  ] as const) {
    const io = scripted(m => (m === 'board' ? view() : { ok: true }));
    const done = runBoard(io, { intervalMs: 1000 });
    await until(() => io.screen().includes('+ BOARD'), 'a frame');
    const r = keyReader();
    io.press('tab', ...reads.flatMap(c => r.feed(c)));
    await tick(40);
    expect(io.calls.filter(c => c[0] !== 'board')).toEqual(want as unknown as [string, object][]);
    expect(io.screen()).toContain(shows);
    io.press('ctrl-c');
    await done;
  }
});

test('a daemon\'s refusal for a missing reason is said in the board\'s keys, not as a CLI command', async () => {
  const view = (): BoardView => ({ projects: [project({ tickets: [ticket('S-1', 'build', '^')], inbox: [ask(7, 'S-1', 'approve', 'build: 1 change(s) need your approval', { kind: 'diff' })] })] });
  const io = scripted(m => {
    if (m === 'board') return view();
    throw new RpcError('why_required', 'This approval needs your reason: drover answer <ask-id> approve --why "<one line>". It is kept with the approval.');
  });
  const done = runBoard(io, { intervalMs: 1000 });
  await until(() => io.screen().includes('+ BOARD'), 'a frame');
  io.press('tab', 'a', ...'approve', 'enter'); // approve typed as an answer: the daemon refuses it
  await until(() => io.calls.some(c => c[0] === 'ask.answer'), 'the answer sent');
  await tick(20);
  expect(io.calls.filter(c => c[0] !== 'board')).toEqual([['ask.answer', { id: 7, answer: 'approve' }]]);
  expect(io.lines().at(-1)!.trimEnd()).toBe(WHY_NEEDED);
  expect(WHY_NEEDED).toBe('this approval needs your reason: enter or w opens a line for it');
  expect(io.screen()).not.toContain('drover answer');
  io.press('ctrl-c');
  await done;
});

// ---- remembering from the board, as a user does it (final fix wave, N1) ----

/** One grant ask that may be remembered: its body holds the command (`| shell:`) and where it ran (`| in`), after `before` lines of other text. */
const rememberView = (before = 0): BoardView => ({ projects: [project({ tickets: [ticket('S-1', 'build', '^')], inbox: [ask(7, 'S-1', 'approve', 'outside powers (run_tests): bun install', {
  kind: 'grant', rememberable: true, body: [...Array.from({ length: before }, (_, i) => `line ${i}`), '| tool: Bash', '| shell:bun install', '| in "/wt/api"'].join('\n'),
})] })] });

test('from the ask\'s detail with the whole command on screen, a reason typed with the remember word is sent with remember: true', async () => {
  const io = scripted(method => (method === 'board' ? rememberView() : { ok: true }));
  const done = runBoard(io, { intervalMs: 1000 });
  await until(() => io.screen().includes('+ INBOX (1)'), 'the first frame');
  io.press('tab', 'o');
  await until(() => io.screen().includes('| shell:bun install'), 'the detail');
  io.press('w', ...'remember: ok', 'enter');
  await until(() => io.calls.some(c => c[0] === 'ask.answer'), 'the answer');
  expect(io.calls.find(c => c[0] === 'ask.answer')![1]).toEqual({ id: 7, answer: 'approve', why: ' ok', remember: true });
  io.press('ctrl-c'); // q is text in an open line
  expect(await done).toBe(0);
});

test('from a detail that did not show the whole command, the remember word sends nothing and the line says why', async () => {
  const io = scripted(method => (method === 'board' ? rememberView(30) : { ok: true }));
  io.size = () => ({ cols: 80, rows: 16 }); // the command is below what the detail shows
  const done = runBoard(io, { intervalMs: 1000 });
  await until(() => io.screen().includes('+ INBOX (1)'), 'the first frame');
  io.press('tab', 'o');
  await until(() => io.screen().includes('line 0'), 'the detail');
  expect(io.screen()).not.toContain('| shell:bun install');
  io.press('w', ...'remember: ok', 'enter');
  await until(() => io.screen().includes('remember: needs the whole command on screen'), 'the refusal');
  await tick(60);
  expect(io.calls.some(c => c[0] === 'ask.answer')).toBe(false);
  io.press('ctrl-c'); // q is text in an open line
  expect(await done).toBe(0);
});

// ---- what the board says after remembering, and how it refuses (final fix wave, part 2: F3, F4) ----

/** The board of `rememberView` until an answer is sent, then an empty inbox (the answered ask is gone); `rule`: what the answer says it kept. */
function answering(rule?: { id: number; kept: 'new' | 'already' }) {
  let answered = false;
  return scripted((method) => {
    if (method === 'ask.answer') return (answered = true, rule ? { ok: true, rule: { ...rule, persona: 'p', repo: 'api', dir: '.', command: 'bun install', lifts: 'run_tests' } } : { ok: true });
    return method === 'board' ? (answered ? { projects: [project({ tickets: [ticket('S-1', 'build', '^')], inbox: [] })] } : rememberView()) : { ok: true };
  });
}

test.each<[string, { id: number; kept: 'new' | 'already' } | undefined, string, string]>([
  ['a rule kept', { id: 3, kept: 'new' }, 'remember: ok', 'standing rule 3 kept: drover rules lists it'],
  ['a rule there already', { id: 3, kept: 'already' }, 'remember: ok', 'standing rule 3 was kept already'],
  ['an approval once', undefined, 'ok', 'approved once: no standing rule was kept'],
])('after a grant approval the board says what became of it: %s (F3)', async (_n, rule, typed, said) => {
  const io = answering(rule);
  const done = runBoard(io, { intervalMs: 1000 });
  await until(() => io.screen().includes('+ INBOX (1)'), 'the first frame');
  io.press('tab', 'o');
  await until(() => io.screen().includes('| shell:bun install'), 'the detail');
  io.press('w', ...typed, 'enter');
  await until(() => io.screen().includes(said), 'the outcome');
  expect(io.calls.find(c => c[0] === 'ask.answer')![1]).toMatchObject({ id: 7, answer: 'approve', ...(typed.startsWith('remember:') ? { remember: true } : {}) });
  io.press('ctrl-c');
  expect(await done).toBe(0);
});

test('a reason that starts with the remember word misspelled (other case, a space before) sends nothing, and the line says how it is written (F3)', async () => {
  for (const typed of ['Remember: ok', ' remember: ok', 'REMEMBER: ok']) {
    const io = answering();
    const done = runBoard(io, { intervalMs: 1000 });
    await until(() => io.screen().includes('+ INBOX (1)'), 'the first frame');
    io.press('tab', 'o');
    await until(() => io.screen().includes('| shell:bun install'), 'the detail');
    io.press('w', ...typed, 'enter');
    await until(() => io.screen().includes('write remember: in lower case, first on the line; nothing sent'), 'the refusal');
    await tick(60);
    expect(io.calls.some(c => c[0] === 'ask.answer')).toBe(false);
    io.press('ctrl-c');
    await done;
  }
});

test('the refusal of the remember word is shown whole at 80 columns, and the standing-rule line stands below the command (F4)', async () => {
  const unseen = answering();
  unseen.size = () => ({ cols: 80, rows: 16 });
  (unseen as { call: BoardIO['call'] }).call = async <T>(method: string, params: object) => (unseen.calls.push([method, params]), (method === 'board' ? rememberView(30) : { ok: true }) as T);
  const done = runBoard(unseen, { intervalMs: 1000 });
  await until(() => unseen.screen().includes('+ INBOX (1)'), 'the first frame');
  unseen.press('tab', 'o');
  await until(() => unseen.screen().includes('line 0'), 'the detail');
  unseen.press('w', ...'remember: ok', 'enter');
  await until(() => unseen.lines().some(l => l.includes('remember: needs the whole command on screen: esc, o, j/k, w; nothing sent')), 'the whole refusal');
  unseen.press('ctrl-c');
  await done;
  // A narrow pane with a short command: the command is on screen first, and remembering is taken.
  const narrow = answering({ id: 3, kept: 'new' });
  narrow.size = () => ({ cols: 30, rows: 24 });
  const running = runBoard(narrow, { intervalMs: 1000 });
  await until(() => narrow.screen().includes('INBOX (1)'), 'the first frame');
  narrow.press('tab', 'o');
  await until(() => narrow.screen().includes('| shell:bun install'), 'the detail');
  const lines = narrow.lines();
  expect(lines.findIndex(l => l.includes('| in "/wt/api"'))).toBeLessThan(lines.findIndex(l => l.includes('to keep a standing')));
  narrow.press('w', ...'remember: ok', 'enter');
  await until(() => narrow.calls.some(c => c[0] === 'ask.answer'), 'the answer');
  expect(narrow.calls.find(c => c[0] === 'ask.answer')![1]).toEqual({ id: 7, answer: 'approve', why: ' ok', remember: true });
  narrow.press('ctrl-c');
  await running;
});
