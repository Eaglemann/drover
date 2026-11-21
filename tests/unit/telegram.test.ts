import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { daemonEnv } from '../../src/daemon/client';
import { telegramPinger } from '../../src/daemon/telegram';
import { ticketDir } from '../../src/paths';
import { atStage, liveRun, teardown } from './helpers';

const TOKEN = 'T0K3N';
const dirs: string[] = [];
const servers: { stop(force?: boolean): void }[] = [];
let seen: { path: string; body: unknown }[] = [];
let lines: string[] = [];
const log = (l: string) => lines.push(l);

afterEach(() => {
  teardown();
  for (const s of servers.splice(0)) s.stop(true);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  seen = [];
  lines = [];
});

/** A fake Telegram: records each request, answers `status` after `delayMs`. */
function fake(status = 200, delayMs = 0) {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      seen.push({ path: new URL(req.url).pathname, body: await req.json() });
      if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
      return new Response('{}', { status });
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

function configure(endpoint: string | null, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'drover-tg-'));
  dirs.push(dir);
  if (endpoint !== null) writeFileSync(join(dir, 'telegram.json'), JSON.stringify({ chat_id: '42', endpoint }));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, { mode: 0o600 });
  return dir;
}

test('an ask pings key and title, never the body', async () => {
  const dir = configure(fake());
  const p = telegramPinger(dir, { DROVER_TELEGRAM_TOKEN: TOKEN })!;
  p.ping('SHOP-1', 'Which queue?');
  await p.idle();
  expect(seen).toEqual([{ path: `/bot${TOKEN}/sendMessage`, body: { chat_id: '42', text: 'SHOP-1: Which queue?' } }]);
});

test('the token comes from the file when the variable is unset; its first line, trimmed', async () => {
  const dir = configure(fake(), { 'telegram-token': `  ${TOKEN}  \nsecond line\n` });
  const p = telegramPinger(dir, {})!;
  p.ping('S-1', 't');
  await p.idle();
  expect(seen[0]!.path).toBe(`/bot${TOKEN}/sendMessage`);
});

test('engine: raising an ask pings once and does not wait for the network', async () => {
  const dir = configure(fake(200, 30_000));
  const p = telegramPinger(dir, { DROVER_TELEGRAM_TOKEN: TOKEN })!; // no sink: its ping fails after the test, when the server stops
  const env = await atStage('S-1', 'build');
  (env.engine as unknown as { deps: { onAsk?: (a: { ticket: string; title: string }) => void } }).deps.onAsk = a => p.ping(a.ticket, a.title);
  const t = Date.now();
  await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?', body: 'secret body' });
  expect(Date.now() - t).toBeLessThan(200);
  await Bun.sleep(100);
  expect(seen).toEqual([{ path: `/bot${TOKEN}/sendMessage`, body: { chat_id: '42', text: 'S-1: Which queue?' } }]);
});

test.each(['500', 'connection refused', 'timeout'])('%s is logged without the token or the URL', async kind => {
  let fetchFn: typeof fetch = fetch;
  let endpoint: string;
  if (kind === '500') endpoint = fake(500);
  else if (kind === 'timeout') {
    endpoint = 'http://127.0.0.1:1';
    fetchFn = (() => Promise.reject(new DOMException('the secret url http://x/botT0K3N timed out', 'TimeoutError'))) as unknown as typeof fetch;
  } else {
    const s = Bun.serve({ port: 0, fetch: () => new Response('') });
    endpoint = `http://127.0.0.1:${s.port}`;
    s.stop(true); // nothing listens on it now
  }
  const dir = configure(endpoint);
  const p = telegramPinger(dir, { DROVER_TELEGRAM_TOKEN: TOKEN }, fetchFn, log)!;
  p.ping('S-1', 't');
  await p.idle();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('a Telegram ping failed (');
  expect(lines[0]).not.toContain(TOKEN);
  expect(lines[0]).not.toContain('bot');
  if (kind === '500') expect(lines[0]).toContain('(500)');
  if (kind === 'timeout') expect(lines[0]).toContain('(TimeoutError)');
});

test('a redirect is not followed and counts as a failure', async () => {
  const other = fake();
  const s = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 302, headers: { location: `${other}/x` } }) });
  servers.push(s);
  const p = telegramPinger(configure(`http://127.0.0.1:${s.port}`), { DROVER_TELEGRAM_TOKEN: TOKEN }, fetch, log)!;
  p.ping('S-1', 't');
  await p.idle();
  expect(seen).toEqual([]);
  expect(lines).toEqual(['drover: a Telegram ping failed (302)']);
});

test('no token or no telegram.json: no pinger, no request', () => {
  expect(telegramPinger(configure(fake()), {}, fetch, log)).toBeNull();
  expect(telegramPinger(configure(null, { 'telegram-token': TOKEN }), {}, fetch, log)).toBeNull();
  expect(telegramPinger(configure(fake()), { DROVER_TELEGRAM_TOKEN: '  ' }, fetch, log)).toBeNull();
  expect(seen).toEqual([]);
  expect(lines).toEqual([]);
});

test('a token file readable by others, or a link, is refused with its sentence', () => {
  const dir = configure(fake(), { 'telegram-token': TOKEN });
  chmodSync(join(dir, 'telegram-token'), 0o644);
  expect(telegramPinger(dir, {}, fetch, log)).toBeNull();
  const linked = configure(fake());
  writeFileSync(join(linked, 'real'), TOKEN, { mode: 0o600 });
  symlinkSync(join(linked, 'real'), join(linked, 'telegram-token'));
  expect(telegramPinger(linked, {}, fetch, log)).toBeNull();
  const empty = configure(fake(), { 'telegram-token': '\n' });
  expect(telegramPinger(empty, {}, fetch, log)).toBeNull();
  expect(lines).toEqual([dir, linked, empty].map(d => `drover: ${d}/telegram-token must be a file only you can read (chmod 600); no Telegram pings are sent`));
  expect(statSync(join(dir, 'telegram-token')).mode & 0o777).toBe(0o644);
});

test('a telegram.json that does not parse or lacks a chat id is refused with its sentence', () => {
  const bad = ['not json', '{"chat_id": ""}', '{"chat_id": 42}', '{"chat_id": "1", "endpoint": "ftp://x"}', '{"chat_id": "1", "endpoint": "nope"}', '[]'];
  for (const text of bad) {
    const dir = configure(null, { 'telegram.json': text });
    expect(telegramPinger(dir, { DROVER_TELEGRAM_TOKEN: TOKEN }, fetch, log)).toBeNull();
    expect(lines.pop()).toBe(`drover: ${dir}/telegram.json is not valid; no Telegram pings are sent`);
  }
});

test('control characters in the title are cleaned and it is cut to 200', async () => {
  const p = telegramPinger(configure(fake()), { DROVER_TELEGRAM_TOKEN: TOKEN })!;
  p.ping('S-1', `a\x1b[31mb\nc${'😀'.repeat(300)}`);
  await p.idle();
  const text = (seen[0]!.body as { text: string }).text;
  expect(text.startsWith('S-1: a?[31mb?c😀')).toBe(true);
  expect([...text.slice('S-1: '.length)]).toHaveLength(200);
});

test('more than 50 queued pings: the rest are dropped, said once', async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  let calls = 0;
  const slow = (async () => { calls++; await gate; return new Response('{}'); }) as unknown as typeof fetch;
  const p = telegramPinger(configure('http://127.0.0.1:1'), { DROVER_TELEGRAM_TOKEN: TOKEN }, slow, log)!;
  for (let i = 0; i < 60; i++) p.ping('S-1', `t${i}`);
  expect(lines).toEqual(['drover: Telegram pings are falling behind; some were dropped']);
  release();
  await p.idle();
  expect(calls).toBe(50);
  p.ping('S-1', 'again'); // the queue drained: it is sent, and a later overflow would be said again
  await p.idle();
  expect(calls).toBe(51);
});

test('the token never reaches the decision log or a ticket file', async () => {
  const dir = configure(fake(500));
  const p = telegramPinger(dir, { DROVER_TELEGRAM_TOKEN: TOKEN }, fetch, log)!;
  const env = await atStage('S-1', 'build');
  (env.engine as unknown as { deps: { onAsk?: (a: { ticket: string; title: string }) => void } }).deps.onAsk = a => p.ping(a.ticket, a.title);
  await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  await p.idle();
  expect(lines).toEqual(['drover: a Telegram ping failed (500)']);
  expect(JSON.stringify(env.repo.logFor('S-1'))).not.toContain(TOKEN);
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
  for (const f of walk(ticketDir('S-1'))) expect(readFileSync(f, 'utf8')).not.toContain(TOKEN);
});

test('every ask is stored through insertAsk', () => {
  const out = Bun.spawnSync(['grep', '-rln', 'repo.insertAsk(', 'src'], { cwd: join(import.meta.dir, '../..') });
  expect(out.stdout.toString().trim().split('\n').sort()).toEqual(['src/engine/asks.ts']);
});

test('a state directory that cannot be examined turns pings off with one line, without throwing', () => {
  const dir = configure(null, { 'not-a-dir': 'x' });
  const under = join(dir, 'not-a-dir'); // ENOTDIR on telegram.json
  expect(telegramPinger(under, { DROVER_TELEGRAM_TOKEN: TOKEN }, fetch, log)).toBeNull();
  const locked = configure(fake());
  chmodSync(locked, 0o000);
  try {
    expect(telegramPinger(locked, { DROVER_TELEGRAM_TOKEN: TOKEN }, fetch, log)).toBeNull();
  } finally {
    chmodSync(locked, 0o700);
  }
  expect(lines).toEqual([under, locked].map(d => `drover: ${d} could not be read for Telegram settings; no Telegram pings are sent`));
});

test('the auto-started daemon does not inherit Bun verbose-fetch switches', () => {
  const env = daemonEnv({ PATH: '/bin', BUN_CONFIG_VERBOSE_FETCH: 'curl', BUN_CONFIG_VERBOSE_X: '1', BUN_CONFIG_OTHER: 'k' }, '/state');
  expect(env).toEqual({ PATH: '/bin', BUN_CONFIG_OTHER: 'k', DROVER_STATE_DIR: '/state' });
});
