import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { audienceTag, plain } from '../cli/format';
import { readRegular } from '../engine/folder';
import type { Audience } from '../types';

/**
 * The optional Telegram ping: a short notice, `<ticket key>: <ask title>`, when an ask is raised, the title after its audience's tag. Never a body or ticket text.
 *
 * `EngineDeps.onAsk` is called from `insertAsk`, which several callers run inside `repo.atomically`, so a ping can go out for an
 * ask whose transaction then rolls back. The ping carries only the key and the title and is a hint.
 *
 * The bot token is a secret: read from `DROVER_TELEGRAM_TOKEN` or the file `telegram-token`, and in no log line, error message or
 * request other than the URL of the one request that needs it. A failure logs the HTTP status or the error's name only.
 */
export interface Pinger { ping(ticket: string, title: string, audience?: Audience): void; idle(): Promise<void> }

const MAX_QUEUED = 50;
const TITLE_CODE_POINTS = 200;
const TIMEOUT_MS = 10_000;
const DEFAULT_ENDPOINT = 'https://api.telegram.org';

function readConfig(dir: string): { chatId: string; endpoint: string } | null | 'invalid' {
  const file = join(dir, 'telegram.json');
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st === undefined) return null;
  if (!st.isFile()) return 'invalid';
  const text = readRegular(file, 4096);
  if (text === null) return 'invalid';
  try {
    const c: unknown = JSON.parse(text);
    if (typeof c !== 'object' || c === null) return 'invalid';
    const { chat_id: chatId, endpoint } = c as { chat_id?: unknown; endpoint?: unknown };
    if (typeof chatId !== 'string' || chatId === '') return 'invalid';
    if (endpoint === undefined) return { chatId, endpoint: DEFAULT_ENDPOINT };
    if (typeof endpoint !== 'string') return 'invalid';
    const url = new URL(endpoint);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'invalid';
    return { chatId, endpoint: endpoint.replace(/\/+$/, '') };
  } catch {
    return 'invalid';
  }
}

/** The token from the variable, else from the file when only its owner can read it; undefined when there is none, 'refused' when the file is not safe. */
function readToken(dir: string, env: Record<string, string | undefined>): string | undefined | 'refused' {
  const fromEnv = env.DROVER_TELEGRAM_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const file = join(dir, 'telegram-token');
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st === undefined) return undefined;
  if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0) return 'refused';
  const first = readRegular(file, 4096)?.split('\n')[0]?.trim();
  return first ? first : 'refused';
}

/** Never throws: a file that cannot be examined (EACCES, ENOTDIR, ...) turns the ping off with one line that names only the directory. */
export function telegramPinger(
  dir: string, env: Record<string, string | undefined>, fetchFn: typeof fetch = fetch, log: (line: string) => void = () => {},
): Pinger | null {
  try {
    return pingerFor(dir, env, fetchFn, log);
  } catch {
    log(`drover: ${dir} could not be read for Telegram settings; no Telegram pings are sent`);
    return null;
  }
}

function pingerFor(dir: string, env: Record<string, string | undefined>, fetchFn: typeof fetch, log: (line: string) => void): Pinger | null {
  const config = readConfig(dir);
  if (config === null) return null;
  if (config === 'invalid') {
    log(`drover: ${dir}/telegram.json is not valid; no Telegram pings are sent`);
    return null;
  }
  const token = readToken(dir, env);
  if (token === undefined) return null;
  if (token === 'refused') {
    log(`drover: ${dir}/telegram-token must be a file only you can read (chmod 600); no Telegram pings are sent`);
    return null;
  }
  const { chatId } = config;
  const url = `${config.endpoint}/bot${token}/sendMessage`;
  const queue: string[] = []; // the texts waiting, the one in flight included until it ends
  let draining: Promise<void> = Promise.resolve();
  let warned = false;

  async function send(text: string): Promise<void> {
    try {
      const res = await fetchFn(url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
        // No link preview, under both of the Bot API's names: Telegram's servers would fetch a link in an agent's title, carrying what it holds.
        body: JSON.stringify({ chat_id: chatId, text, link_preview_options: { is_disabled: true }, disable_web_page_preview: true }),
      });
      await res.body?.cancel();
      if (res.status < 200 || res.status >= 300) log(`drover: a Telegram ping failed (${res.status})`);
    } catch (e) {
      log(`drover: a Telegram ping failed (${plain(e instanceof Error ? e.name : 'error')})`);
    }
  }

  async function drain(): Promise<void> {
    while (queue.length > 0) {
      await send(queue[0]!);
      queue.shift();
    }
    warned = false;
  }

  return {
    ping(ticket, title, audience = 'engineering') {
      if (queue.length >= MAX_QUEUED) {
        if (!warned) log('drover: Telegram pings are falling behind; some were dropped');
        warned = true;
        return;
      }
      queue.push(`${plain(ticket)}: ${audienceTag(audience)}${[...plain(title)].slice(0, TITLE_CODE_POINTS).join('')}`);
      if (queue.length === 1) draining = drain();
    },
    idle: () => draining,
  };
}
