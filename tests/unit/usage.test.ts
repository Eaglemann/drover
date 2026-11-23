import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, closeSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UsageReader } from '../../src/agents/usage';

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function place(): string {
  const dir = mkdtempSync(join(tmpdir(), 'drover-usage-'));
  temps.push(dir);
  return join(dir, 'session.jsonl');
}
const write = (f: string, lines: string[]) => writeFileSync(f, lines.map(l => `${l}\n`).join(''));
const append = (f: string, lines: string[]) => appendFileSync(f, lines.map(l => `${l}\n`).join(''));
const asst = (id: string, input: number, creation: number, read: number, output: number) => JSON.stringify({
  type: 'assistant', message: { id, usage: { input_tokens: input, cache_creation_input_tokens: creation, cache_read_input_tokens: read, output_tokens: output } },
});
const tc = (input: number, cached: number, output: number) => JSON.stringify({
  type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output } } },
});

test('claude: one message on three lines is counted once', () => { // Review Focus 5
  const f = place();
  write(f, [asst('m1', 10, 100, 5000, 20), asst('m1', 10, 100, 5000, 20), asst('m1', 10, 100, 5000, 20), asst('m2', 1, 0, 6000, 2), '{"type":"user"}']);
  expect(new UsageReader().read('claude', f)).toMatchObject({ tokens: 133, cache: 11000 });
});

test('claude: a message seen again on a later read is not counted twice; its latest usage counts', () => {
  const f = place();
  const reader = new UsageReader();
  write(f, [asst('m1', 10, 0, 0, 5)]);
  expect(reader.read('claude', f)).toMatchObject({ tokens: 15, cache: 0 });
  append(f, [asst('m1', 10, 0, 0, 5), asst('m1', 10, 0, 0, 9)]);
  expect(reader.read('claude', f)).toMatchObject({ tokens: 19, cache: 0 });
  expect(reader.read('claude', f)).toMatchObject({ tokens: 19, cache: 0 });
});

test('only appended bytes are parsed', () => {
  const f = place();
  const reader = new UsageReader();
  write(f, [asst('m1', 10, 0, 0, 10), asst('m2', 5, 0, 0, 5)]);
  expect(reader.read('claude', f)).toMatchObject({ tokens: 30, cache: 0 });
  // The bytes already read are overwritten in place (same file, same size): were they read again, m1 would be gone.
  const fd = openSync(f, 'r+');
  writeSync(fd, Buffer.from('x'.repeat(asst('m1', 10, 0, 0, 10).length)), 0, asst('m1', 10, 0, 0, 10).length, 0);
  closeSync(fd);
  append(f, [asst('m3', 100, 0, 0, 0)]);
  expect(reader.read('claude', f)).toMatchObject({ tokens: 130, cache: 0 });
});

test('a line cut in the middle is left for the next read', () => {
  const f = place();
  const reader = new UsageReader();
  write(f, [asst('m1', 1, 0, 0, 1)]);
  const line = asst('m2', 40, 0, 7, 2);
  appendFileSync(f, line.slice(0, 30));
  expect(reader.read('claude', f)).toMatchObject({ tokens: 2, cache: 0 });
  appendFileSync(f, `${line.slice(30)}\n`);
  expect(reader.read('claude', f)).toMatchObject({ tokens: 44, cache: 7 });
  expect(reader.read('claude', f)).toMatchObject({ tokens: 44, cache: 7 });
});

test('codex: the last token_count wins and cached input is not counted', () => {
  const f = place();
  write(f, [tc(1000, 400, 50), tc(3000, 2500, 120)]);
  expect(new UsageReader().read('codex', f)).toMatchObject({ tokens: 620, cache: 2500 });
  // A token_count without its totals (Codex writes `info: null` before the first turn) changes nothing.
  append(f, [JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: null } })]);
  expect(new UsageReader().read('codex', f)).toMatchObject({ tokens: 620, cache: 2500 });
});

test.each(['missing file', 'empty file', 'binary garbage', 'hostile values', 'a 50 MB file of valid lines'])('%s does not throw', which => {
  const f = place();
  if (which === 'missing file') {
    expect(new UsageReader().read('claude', f)).toBeNull();
    expect(new UsageReader().read('codex', f)).toBeNull();
    return;
  }
  if (which === 'empty file') writeFileSync(f, '');
  if (which === 'binary garbage') writeFileSync(f, Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7919) % 256)));
  if (which === 'hostile values') {
    write(f, ['{"type":"assistant","message":{"id":"m","usage":{"input_tokens":"9","output_tokens":-5,"cache_read_input_tokens":1e400}}}',
      '{"type":"assistant","message":{"id":{"x":1},"usage":{"input_tokens":5}}}', '"assistant"', 'null', '[]', '{"type":"assistant","message":null}',
      '{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":5,"cached_input_tokens":50,"output_tokens":1}}}}']);
  }
  if (which === 'a 50 MB file of valid lines') {
    const lines = Array.from({ length: 1000 }, (_, i) => asst(`m${i}`, 1, 0, 0, 1));
    const block = lines.map(l => `${l}\n`).join('');
    const fd = openSync(f, 'w');
    for (let written = 0; written < 50 * 1024 * 1024; written += block.length) writeSync(fd, block); // the same 1000 messages, again and again
    closeSync(fd);
  }
  for (const agent of ['claude', 'codex'] as const) {
    const reader = new UsageReader();
    let u = reader.read(agent, f);
    for (let i = 0; i < 20; i++) u = reader.read(agent, f); // a bounded chunk per read: a large file takes several
    expect(u).not.toBeNull();
    if (which === 'a 50 MB file of valid lines' && agent === 'claude') expect(u).toMatchObject({ tokens: 2000, cache: 0 });
    if (which === 'hostile values') expect(u).toMatchObject(agent === 'claude' ? { tokens: 0, cache: 0 } : { tokens: 1, cache: 50 });
  }
});

test('a FIFO or a symlink is not opened', () => {
  const f = place();
  Bun.spawnSync(['mkfifo', f]);
  const reader = new UsageReader();
  expect(reader.read('claude', f)).toBeNull(); // the test would hang if it were opened for a read
  const real = `${f}.real`;
  write(real, [asst('m1', 1, 0, 0, 1)]);
  const link = `${f}.link`;
  symlinkSync(real, link);
  expect(reader.read('claude', link)).toBeNull();
  expect(reader.read('claude', '/dev/zero')).toBeNull();
  expect(reader.read('claude', join(f, '..'))).toBeNull(); // a directory
});

test('a file that shrank is read again from the start', () => {
  const f = place();
  const reader = new UsageReader();
  write(f, [asst('m1', 100, 0, 0, 0), asst('m2', 100, 0, 0, 0)]);
  expect(reader.read('claude', f)).toMatchObject({ tokens: 200, cache: 0 });
  write(f, [asst('m9', 3, 0, 0, 0)]);
  expect(reader.read('claude', f)).toMatchObject({ tokens: 3, cache: 0 });
});

test('a file replaced by another one is read from its start', () => {
  const f = place();
  const reader = new UsageReader();
  write(f, [asst('m1', 100, 0, 0, 0)]);
  expect(reader.read('claude', f)).toMatchObject({ tokens: 100, cache: 0 });
  rmSync(f);
  write(`${f}.new`, [asst('m7', 1, 0, 0, 0), asst('m8', 1, 0, 0, 0), asst('m9', 1, 0, 0, 0)]);
  Bun.spawnSync(['mv', `${f}.new`, f]); // a longer file in its place
  expect(reader.read('claude', f)).toMatchObject({ tokens: 3, cache: 0 });
});

test('a line longer than a read is left out, and the lines after it are counted', () => {
  const f = place();
  const reader = new UsageReader();
  write(f, [asst('m1', 1, 0, 0, 0), JSON.stringify({ type: 'assistant', message: { id: 'big', usage: { input_tokens: 1000 } }, pad: 'x'.repeat(9 * 1024 * 1024) }), asst('m2', 2, 0, 0, 0)]);
  for (let i = 0; i < 5; i++) reader.read('claude', f);
  expect(reader.read('claude', f)).toMatchObject({ tokens: 3, cache: 0 });
});

test('a reader says it is behind until it has read to the end', () => {
  const f = place();
  const line = asst('m', 1, 0, 0, 0);
  const lines = Array.from({ length: Math.ceil((5 * 1024 * 1024) / line.length) }, (_, i) => asst(`m${i}`, 1, 0, 0, 0));
  write(f, lines);
  const reader = new UsageReader();
  const first = reader.read('claude', f)!;
  expect(first.behind).toBe(true);
  expect(first.tokens).toBeLessThan(lines.length);
  expect(reader.read('claude', f)).toEqual({ tokens: lines.length, cache: 0, behind: false });
  appendFileSync(f, asst('cut', 1, 0, 0, 0).slice(0, 20)); // a line cut short is not being behind
  expect(reader.read('claude', f)).toEqual({ tokens: lines.length, cache: 0, behind: false });
});

test('a record with no limit line gives no limit and no window', () => {
  const f = place();
  write(f, [asst('m1', 10, 0, 0, 5)]);
  const read = new UsageReader().read('claude', f)!;
  expect(read).toMatchObject({ tokens: 15, limit: undefined, window: undefined });
  expect('limit' in read && 'window' in read).toBe(true); // the fields are there, and empty
  write(f, [tc(100, 40, 7)]);
  expect(new UsageReader().read('codex', f)).toMatchObject({ tokens: 67, limit: undefined, window: undefined });
});
