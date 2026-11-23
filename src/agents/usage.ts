/**
 * Token usage, read from an agent's own session record (spec section 12 "Budget"): Claude Code's
 * transcript, Codex's rollout file. The file is the agent's and lies under the user's home, so it is
 * data read with care: opened only as a regular file (no link followed, never a FIFO or device, which
 * could block a read: the open does not wait and `fstat` decides), and only the bytes appended since
 * the last read, at most CHUNK of them per call. A line is counted once it is complete: a cut last
 * line waits for the next call. A file that became shorter, or is another file now, is read again
 * from the start. Nothing here throws: what cannot be read gives null.
 *
 * What is read is kept in memory only: a new reader (a restarted daemon) or one that forgot the file
 * reads it again from the start, CHUNK at a time, and says it is `behind` until it has reached the
 * end, so the caller knows its number is the count of only a first part of the file.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

/** A limit stop as the record holds it: when it was written and when the limit resets, each null when the record does not say. */
export interface LimitSignal { at: number | null; resetsAt: number | null }
/** A plan window's figures: the used share in percent (0 to 100), its length in minutes and when it resets. */
export interface Window { used: number; minutes: number | null; resetsAt: number | null }
/** `limit`: the record's latest limit stop, while no answer of the model follows it; `window`: its latest window figures. */
export interface Usage { tokens: number; cache: number; limit?: LimitSignal; window?: Window }

/** How far ahead of its own line a reset time in a session record is believed. */
export const RESET_HORIZON_MS = 8 * 24 * 3600_000;

/** Bytes read per call and file at most. A line longer than this is left out. */
const CHUNK = 4 * 1024 * 1024;
/** Files remembered; the one read longest ago is forgotten first (and read from the start if asked again). */
const MAX_FILES = 64;
const NL = 0x0a;

interface Kept {
  dev: number; ino: number; offset: number; // the file, and the end of the last complete line read
  skip: boolean; // the bytes up to the next newline belong to a line longer than CHUNK
  messages: Map<string, Usage>; // claude: the latest usage of each message id
  total: Usage; // claude: their sum; codex: the last token count
  limit?: LimitSignal; window?: Window; // the latest of each (see `Usage`)
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const obj = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null);

/**
 * The limit stop one parsed line of a session record tells of, or null. Claude Code writes a rate or usage limit that stopped it as a
 * synthetic assistant message: `isApiErrorMessage`, `error: "rate_limit"`, and for a usage limit the reset time in epoch seconds in
 * `quotaLimits.resetsAt` (also `apiErrorParams.rate_limit_info.resetsAt`); its shape is in tests/fixtures/limits. The reset time is
 * used only when it lies after the line's own time and at most `RESET_HORIZON_MS` after it. Nothing of the line is kept as text.
 * Codex: no sample of a real limit stop exists, so none is told (null).
 */
export function limitOf(agent: 'claude' | 'codex', record: Record<string, unknown>): LimitSignal | null {
  if (agent !== 'claude' || record.type !== 'assistant' || record.isApiErrorMessage !== true || record.error !== 'rate_limit') return null;
  const at = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
  const secs = [obj(record.quotaLimits)?.resetsAt, obj(obj(record.apiErrorParams)?.rate_limit_info)?.resetsAt].find(v => typeof v === 'number' && Number.isFinite(v)) as number | undefined;
  const resetsAt = secs === undefined ? NaN : secs * 1000;
  return { at: Number.isFinite(at) ? at : null, resetsAt: resetsAt > at && resetsAt <= at + RESET_HORIZON_MS ? resetsAt : null };
}

/**
 * The window figures one parsed line tells of, or null. Neither agent's session record was found to hold any (a used share): Claude
 * Code's limit record says when a window resets, not how much of it is used, and no Codex sample exists. So this is null for both.
 */
export function windowOf(_agent: 'claude' | 'codex', _record: Record<string, unknown>): Window | null {
  return null;
}

/** Counts one complete line into `k`. Claude writes one message on several lines with the same usage: the latest per id counts, once. */
function count(agent: 'claude' | 'codex', k: Kept, line: string): void {
  if (!line.includes(agent === 'claude' ? '"assistant"' : '"token_count"')) return; // most lines are neither: not parsed
  let v: Record<string, unknown> | null;
  try {
    v = obj(JSON.parse(line));
  } catch {
    return;
  }
  if (v) k.window = windowOf(agent, v) ?? k.window;
  const limit = v && limitOf(agent, v);
  if (limit) return void (k.limit = limit);
  if (agent === 'claude') {
    const message = obj(v?.message);
    const usage = obj(message?.usage);
    if (v?.type !== 'assistant' || typeof message?.id !== 'string' || !usage) return;
    if (v.isApiErrorMessage !== true) k.limit = undefined; // the model answered after the limit line: the agent works on
    const now = { tokens: num(usage.input_tokens) + num(usage.cache_creation_input_tokens) + num(usage.output_tokens), cache: num(usage.cache_read_input_tokens) };
    const before = k.messages.get(message.id) ?? { tokens: 0, cache: 0 };
    k.messages.set(message.id, now);
    k.total = { tokens: k.total.tokens - before.tokens + now.tokens, cache: k.total.cache - before.cache + now.cache };
    return;
  }
  const payload = obj(v?.payload);
  const total = obj(obj(payload?.info)?.total_token_usage);
  if (v?.type !== 'event_msg' || payload?.type !== 'token_count' || !total) return;
  const cached = num(total.cached_input_tokens);
  k.total = { tokens: Math.max(0, num(total.input_tokens) - cached) + num(total.output_tokens), cache: cached }; // input includes the cached part
}

export class UsageReader {
  private files = new Map<string, Kept>();

  /**
   * What `file` says so far, as far as read; null when it is missing or not a regular file. `behind`:
   * this call stopped before the end of the file (the bytes left are more than a line cut short), so
   * the count is of a first part of it. Informational: the budget stores the larger of this count and
   * the stored one whether or not the reader is behind (budget.ts), and the tests check it.
   */
  read(agent: 'claude' | 'codex', file: string): (Usage & { behind: boolean }) | null {
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      return null; // missing, or a link
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) return null;
      let k = this.files.get(file);
      if (!k || k.dev !== st.dev || k.ino !== st.ino || st.size < k.offset) {
        k = { dev: st.dev, ino: st.ino, offset: 0, skip: false, messages: new Map(), total: { tokens: 0, cache: 0 } };
      }
      this.files.delete(file);
      this.files.set(file, k); // the latest read is last
      if (this.files.size > MAX_FILES) this.files.delete(this.files.keys().next().value!);
      const want = Math.min(CHUNK, st.size - k.offset);
      const behind = st.size - k.offset > CHUNK;
      if (want > 0) {
        const bytes = Buffer.allocUnsafe(want);
        const got = readSync(fd, bytes, 0, want, k.offset);
        let start = 0;
        if (k.skip) {
          const nl = bytes.subarray(0, got).indexOf(NL);
          if (nl < 0) k.offset += got;
          else {
            start = nl + 1;
            k.skip = false;
          }
        }
        if (!k.skip) {
          const end = bytes.subarray(0, got).lastIndexOf(NL);
          if (end >= start) {
            for (const line of bytes.subarray(start, end).toString('utf8').split('\n')) count(agent, k, line);
            k.offset += end + 1;
          } else if (start === 0 && got === CHUNK) {
            k.offset += got; // one line longer than a whole chunk: left out
            k.skip = true;
          } else k.offset += start; // the line skipped ends here; the next one is read whole next time
        }
      }
      return { ...k.total, limit: k.limit, window: k.window, behind };
    } catch {
      return null;
    } finally {
      closeSync(fd);
    }
  }
}
