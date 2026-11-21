import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { type BoardIO, keyNames, runBoard } from '../../src/board/app';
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
    lines() { return this.screen().slice(3).replace(/\r\n\x1b\[J$/, '').split('\r\n'); },
  };
  return io;
}

test('the terminal\'s bytes become key names', () => {
  expect(keyNames('\x1b[A\x1b[Bjk\r\t\x7f\x1b')).toEqual(['up', 'down', 'j', 'k', 'enter', 'tab', 'backspace', 'esc']);
  expect(keyNames('\x1bOA\x1bOB\n\x08')).toEqual(['up', 'down', 'enter', 'backspace']);
  expect(keyNames('\x1b[1;5C\x1b[200~ab\x1b[201~\x00é漢')).toEqual(['a', 'b', 'é', '漢']); // other sequences and controls dropped
  expect(keyNames('\x03')).toEqual(['ctrl-c']);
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
  expect(io.calls.find(c => c[0] === 'ask.accept')![1]).toEqual({ id: 3 });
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
  expect(io.written).toContain('\x1b[?25l'); // the cursor is hidden while the board runs
  io.press('q');
  expect(await done).toBe(0);
  expect(io.written.endsWith('\x1b[2J\x1b[H\x1b[?25h')).toBe(true);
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
    expect(io.written.endsWith('\x1b[?25h')).toBe(true);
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
