import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { type BoardIO, boardOnTerminal, keyReader, RESTORE, runBoard, type Terminal } from '../../src/board/app';
import type { BoardView } from '../../src/board/keys';
import { RpcError } from '../../src/daemon/protocol';
import { sketch } from './helpers-board';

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
  expect(read('\x1b[A\x1b[Bjk\t\x7f\x1b[D\x1bOC')).toEqual(['up', 'down', 'j', 'k', 'tab', 'backspace', 'left', 'right']);
  expect(read('\x1bOA\x1bOB\x08\n')).toEqual(['up', 'down', 'backspace', 'enter']);
  expect(read('\x1b[1;5C\x1b[<0;10;5M\x1b[>1u\x1b[=5h\x00é漢')).toEqual(['é', '漢']); // other sequences, private ones too, and controls dropped
  expect(read('\x03')).toEqual(['ctrl-c']);
});

test('nothing after an enter in one read is a key', () => {
  expect(read('looks fine\rxy\r')).toEqual([...'looks fine', 'enter']);
  expect(read('a\r', 'x')).toEqual(['a', 'enter', 'x']); // the next read is
});

test('a bracketed paste is one key, whatever reads it spans; a sequence cut by a read waits for the rest', () => {
  expect(read('\x1b[200~looks fine\rxy\r\x1b[201~j')).toEqual(['paste:looks fine\rxy\r', 'j']);
  expect(read('\x1b[20', '0~ab\x1b[2', '01~')).toEqual(['paste:ab']);
  expect(read('\x1b', '[A')).toEqual(['up']);
  expect(read('\x1b[', '1;5', 'C', 'x')).toEqual(['x']);
  const r = keyReader();
  expect(r.feed('\x1b')).toEqual([]);
  expect(r.waiting()).toBe(true);
  expect(r.flush()).toEqual(['esc']); // nothing came after it: the esc key
  expect(r.feed('\x1b[1;')).toEqual([]);
  expect(r.flush()).toEqual([]); // an unfinished sequence is dropped, never read as `[` and the rest
  expect(r.feed('\x1bx')).toEqual(['esc', 'x']);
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
      ticket: { key: (params as { key: string }).key, project: 'shop', title: 'Fix', state: 'active', stageId: 'build', dry: false, queuedSeq: 1, budgetGrants: 0, auto: null, takenOver: false },
      runs: [], tokens: null, cacheTokens: null, budget: null,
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
  expect(r.screen).toContain('SHOP-142 is no longer on the board');
});

test('the selection follows its ask across an outage', async () => {
  const after = sketch();
  after.projects[0]!.inbox.shift();
  const r = await acrossOutage(after, ['tab', 'down', 'down'], ['enter']);
  expect(r.sent).toEqual([['ask.accept', { id: 3, proposal: 9 }]]); // ask 3, not ask 2 now in row 2... nor the approve in its old row
});

test('a multi-line paste into an answer is text; with no bracketed paste only its first line is sent', async () => {
  for (const [chunk, want] of [
    ['\x1b[200~looks fine\rxy\r\x1b[201~', []],
    ['looks fine\rxy\r', [['ask.answer', { id: 1, answer: 'looks fine' }]]],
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
  const answer = (method: string) => (method === 'board' ? sketch() : method === 'log' ? [] : {
    ticket: { key: 'SHOP-142', project: 'shop', title: 'Fix', state: 'active', stageId: 'build', dry: false, queuedSeq: 1, budgetGrants: 0, auto: null, takenOver: false },
    runs: [], tokens: null, cacheTokens: null, budget: null,
  });
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, raw: false, setRawMode(on: boolean) { this.raw = on; return this; }, setEncoding() { return this; }, pause() { return this; } });
  const stdout = Object.assign(new EventEmitter(), { written: '', columns: 80, rows: 24, write(s: string) { this.written += s; return true; } });
  const proc = Object.assign(new EventEmitter(), { exits: [] as number[], exit(code: number) { this.exits.push(code); } });
  const term = { stdin, stdout, process: proc, call: async <T>(method: string) => answer(method) as T } as unknown as Terminal;
  return { term, stdin, stdout, proc };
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

test('a bracketed paste whose end never comes is dropped after 2 s, with a word, and keys are read again', async () => {
  const t = fakeTerminal();
  const done = boardOnTerminal(undefined, t.term);
  await until(() => t.stdout.written.includes('+ BOARD'), 'a frame');
  const at = Date.now();
  t.stdin.emit('data', '\x1b[200~half a paste\rx');
  t.stdin.emit('data', 'y and more');
  await until(() => t.stdout.written.includes('a paste did not end within 2 s; it was dropped'), 'the word on the status line');
  expect(Date.now() - at).toBeGreaterThanOrEqual(1900);
  t.stdin.emit('data', 'o'); // read as a key again: the selected ticket opens
  await until(() => t.stdout.written.includes('+ TICKET SHOP-150 -'), 'the detail');
  t.stdin.emit('data', 'q');
  expect(await done).toBe(0);
});

test('the reader drops a paste on request and reads keys again', () => {
  const r = keyReader();
  expect(r.feed('\x1b[200~abc')).toEqual([]);
  expect(r.pasting()).toBe(true);
  r.dropPaste();
  expect(r.pasting()).toBe(false);
  expect(r.feed('j')).toEqual(['j']);
});
