import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { limitOf, RESET_HORIZON_MS, UsageReader, windowOf } from '../../src/agents/usage';
import { BANNER_LINES, bannerOf, HOLD_ASK_MS, LIMIT_BANNERS } from '../../src/engine/limits';

// Review Focus 9, the reading half: what is taken for a limit signal, and what is not.

const RECORD = 'tests/fixtures/limits/claude-limit.jsonl';
const SCREEN = 'tests/fixtures/limits/claude-banner.txt';
const now = Date.parse('2026-11-22T10:00:00Z');
const lines = (): Record<string, unknown>[] => readFileSync(RECORD, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

test('the claude limit record of the fixture is read as a limit signal', () => {
  const r = new UsageReader().read('claude', RECORD)!;
  expect(r.limit).toEqual({ at: Date.parse('2026-01-01T10:05:00.000Z'), resetsAt: Date.parse('2026-01-01T15:00:00Z') }); // V1: the reset time is in the record
  expect(r.tokens).toBe(130); // counting is unchanged by the new fields: the limit line counts nothing
  expect(r.window).toBeUndefined(); // V3: the record holds no window figure
});

test('only the limit line is a limit signal, and a reset time is used up to 8 days after the line', () => {
  const [message, limit] = lines();
  expect(limitOf('claude', message!)).toBeNull();
  const at = Date.parse('2026-01-01T10:05:00.000Z');
  const with_ = (secs: unknown) => limitOf('claude', { ...limit, quotaLimits: { resetsAt: secs }, apiErrorParams: undefined });
  expect(with_((at + 3 * 24 * 3600_000) / 1000)).toEqual({ at, resetsAt: at + 3 * 24 * 3600_000 }); // 3 days ahead: used
  expect(with_((at + RESET_HORIZON_MS) / 1000 + 1)).toEqual({ at, resetsAt: null }); // past the horizon
  expect(with_((at - 1000) / 1000)).toEqual({ at, resetsAt: null }); // in the past
  expect(with_('soon')).toEqual({ at, resetsAt: null }); // no number
  expect(limitOf('claude', { ...limit, timestamp: 'never' })).toEqual({ at: null, resetsAt: null }); // no time of its own: no reset is believed
  expect(limitOf('claude', { ...limit, error: 'server_error' })).toBeNull();
  expect(limitOf('claude', { ...limit, isApiErrorMessage: false })).toBeNull(); // an agent's own text is no error record
  // A rate limit that is no usage limit: the same error, no reset.
  expect(limitOf('claude', { type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', timestamp: '2026-01-01T10:05:00.000Z' })).toEqual({ at, resetsAt: null });
});

test('a limit line the model answered after is no limit any more', () => {
  const [message, limit] = lines();
  const dir = mkdtempSync(join(tmpdir(), 'drover-limit-'));
  try {
    writeFileSync(join(dir, 's.jsonl'), `${[limit, message].map(l => JSON.stringify(l)).join('\n')}\n`);
    expect(new UsageReader().read('claude', join(dir, 's.jsonl'))).toMatchObject({ limit: undefined, tokens: 130 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the claude banner of the fixture matches and nothing else of the screen does', () => {
  const screen = readFileSync(SCREEN, 'utf8');
  expect(bannerOf('claude', screen, now)).toEqual({ resetsAt: null }); // a Claude Code screen gives no reset time: the record does
  expect(bannerOf('claude', screen.split('\n').filter(l => !l.startsWith('You')).join('\n'), now)).toBeNull(); // the fixture's own notes are no banner
  expect(bannerOf('claude', 'I will now print: usage limit reached soon maybe', now)).toBeNull(); // a phrase inside other text is no banner: whole lines only
  expect(bannerOf('claude', 'I saw: You\'ve hit your session limit · resets 3pm (Placeholder/Zone)', now)).toBeNull();
  expect(bannerOf('claude', '', now)).toBeNull();
  for (const text of [
    'You\'ve hit your weekly limit · resets Jan 1 at 3pm (Placeholder/Zone)',
    'You\'ve hit your Placeholder 1 limit · resets 3pm (Placeholder/Zone). /model to switch models.',
    'You\'ve reached your Placeholder limit. Run /usage-credits to continue or switch models with /model.',
  ]) expect(bannerOf('claude', `earlier\n${text}\nlater`, now)).toEqual({ resetsAt: null });
});

test('a Codex agent\'s limit stop is an ordinary stop', () => { // D13: detection is off
  const screen = readFileSync(SCREEN, 'utf8');
  const record = lines().at(-1)!;
  expect(LIMIT_BANNERS.codex).toEqual([]);
  expect(bannerOf('codex', screen, now)).toBeNull();
  expect(limitOf('codex', record)).toBeNull();
  expect(windowOf('codex', record)).toBeNull();
  expect(windowOf('claude', record)).toBeNull();
  expect(new UsageReader().read('codex', RECORD)).toMatchObject({ limit: undefined, window: undefined });
});

test('a reset time is taken only by the strict pattern and only within 5 hours', () => { // D12: a screen alone
  const at = (iso: string) => bannerOf('fake', `drover fake agent: usage limit reached, resets at ${iso}`, now);
  expect(at('2026-11-22T14:10:00Z')).toEqual({ resetsAt: Date.parse('2026-11-22T14:10:00Z') });
  expect(at('2026-11-22T09:00:00Z')).toEqual({ resetsAt: null }); // in the past
  expect(at('2026-12-25T00:00:00Z')).toEqual({ resetsAt: null }); // 33 days ahead
  expect(at('2026-11-22T16:30:00Z')).toEqual({ resetsAt: null }); // 6.5 hours ahead: a screen alone is not trusted that far
  expect(bannerOf('fake', 'drover fake agent: usage limit reached, resets at 2026-11-22T15:00:00Z', now)).toEqual({ resetsAt: now + HOLD_ASK_MS }); // the bound itself
  expect(at('2026-13-45T99:99:99Z')).toEqual({ resetsAt: null }); // no time at all
  expect(bannerOf('fake', 'drover fake agent: usage limit reached, resets at soon', 0)).toBeNull(); // not the phrase
  expect(bannerOf('fake', 'drover fake agent: usage limit reached', 0)).toEqual({ resetsAt: null });
  expect(bannerOf('fake', 'x drover fake agent: usage limit reached', 0)).toBeNull();
  expect(BANNER_LINES).toBe(15);
});
