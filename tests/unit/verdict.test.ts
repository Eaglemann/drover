import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkEvidence, parseVerdict } from '../../src/engine/judging';
import { ticketDir } from '../../src/paths';
import type { Ticket, Worktree } from '../../src/types';

// Review Focus 5, the judge half: a verdict file is agent text.

const NO_FILE = (n: number): string => `evidence ${n}: no such file in the worktrees or the ticket's notes`;
const saved = process.env.DROVER_STATE_DIR;
let root: string;
let wts: Worktree[];
const t = { key: 'S-1' } as Ticket;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'drover-verdict-'));
  process.env.DROVER_STATE_DIR = join(root, 'state');
  wts = ['api', 'web'].map(repo => ({ repo, path: join(root, repo) }) as Worktree);
  for (const wt of wts) mkdirSync(wt.path);
  mkdirSync(join(ticketDir('S-1'), 'notes'), { recursive: true });
  writeFileSync(join(wts[0]!.path, 'a.txt'), 'one\ntwo\n');
  writeFileSync(join(wts[1]!.path, 'w.txt'), 'one\n');
  writeFileSync(join(ticketDir('S-1'), 'notes', '01-01-check-output.txt'), 'ok\n');
  writeFileSync(join(ticketDir('S-1'), 'secret.txt'), 'not a note\n');
  writeFileSync(join(root, 'outside.txt'), 'outside\n');
  symlinkSync(join(root, 'outside.txt'), join(wts[0]!.path, 'link.txt'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  if (saved === undefined) delete process.env.DROVER_STATE_DIR;
  else process.env.DROVER_STATE_DIR = saved;
});

/** The JSON text of a valid verdict with `over` laid over it. */
const v = (over: object): string => JSON.stringify({ met: true, reasons: 'ok', evidence: [{ output: 'x' }], ...over });

test.each([
  ['not json', '{'],
  ['an array', '[]'],
  ['null', 'null'],
  ['met missing', '{"reasons":"x","evidence":[]}'],
  ['met a string', v({ met: 'yes' })],
  ['met 1', v({ met: 1 })],
  ['no reasons', v({ reasons: '' })],
  ['reasons a number', v({ reasons: 7 })],
  ['reasons of 4001 characters', v({ reasons: 'x'.repeat(4001) })],
  ['reasons holding an escape', v({ reasons: 'a\u001b[2Jb' })],
  ['reasons holding a tab', v({ reasons: 'a\tb' })],
  ['reasons holding a right-to-left override', v({ reasons: 'a‮b' })],
  ['evidence missing', '{"met":false,"reasons":"x"}'],
  ['evidence an object', v({ evidence: {} })],
  ['21 entries', v({ evidence: Array(21).fill({ output: 'x' }) })],
  ['an entry that is a string', v({ evidence: ['a.txt'] })],
  ['an entry that is null', v({ evidence: [null] })],
  ['both shapes', v({ evidence: [{ file: 'a', output: 'b' }] })],
  ['neither shape', v({ evidence: [{ line: 3 }] })],
  ['an empty output', v({ evidence: [{ output: '' }] })],
  ['an output of 2001 characters', v({ evidence: [{ output: 'x'.repeat(2001) }] })],
  ['an output holding an escape', v({ evidence: [{ output: 'a\u001bb' }] })],
  ['an empty file', v({ evidence: [{ file: '' }] })],
  ['a file holding a line feed', v({ evidence: [{ file: 'a\nb' }] })],
  ['a file of 4097 characters', v({ evidence: [{ file: 'x'.repeat(4097) }] })],
  ['a repo that is a number', v({ evidence: [{ file: 'a.txt', repo: 3 }] })],
  ['line 0', v({ evidence: [{ file: 'a.txt', line: 0 }] })],
  ['line 1.5', v({ evidence: [{ file: 'a.txt', line: 1.5 }] })],
  ['line a string', v({ evidence: [{ file: 'a.txt', line: '1' }] })],
])('%s is bad_verdict', (_name, text) => {
  expect(() => parseVerdict(text)).toThrow(expect.objectContaining({ code: 'bad_verdict' }));
});

test('a valid verdict parses', () => expect(parseVerdict(v({}))).toEqual({ met: true, reasons: 'ok', evidence: [{ output: 'x' }] }));

test('a verdict keeps its known fields only, a line feed in its reasons and output, and 20 entries', () => {
  const evidence = [{ file: 'a.txt', repo: 'api', line: 2, more: 'x' }, { file: 'w.txt' }, ...Array(18).fill({ output: 'a\nb' })];
  expect(parseVerdict(JSON.stringify({ met: false, reasons: 'one\ntwo', evidence, extra: true }))).toEqual({
    met: false, reasons: 'one\ntwo', evidence: [{ file: 'a.txt', repo: 'api', line: 2 }, { file: 'w.txt' }, ...Array(18).fill({ output: 'a\nb' })],
  });
});

test('a refusal says which field, and nothing the file holds', () => {
  const said = (text: string): string => {
    try {
      parseVerdict(text);
    } catch (e) {
      return (e as Error).message;
    }
    return '';
  };
  expect(said('{ SECRET')).toBe('verdict.json must hold a JSON object with met, reasons and evidence');
  expect(said(v({ met: 'SECRET' }))).toBe('met must be true or false');
  expect(said(v({ reasons: 'SECRET\u0007' }))).toBe('reasons must be 1 to 4000 characters with no control character other than a line feed');
  expect(said(v({ evidence: Array(21).fill({ output: 'SECRET' }) }))).toBe('evidence must be an array of at most 20 entries');
  expect(said(v({ evidence: [{ output: 'x' }, { file: 'SECRET', output: 'SECRET' }] }))).toBe('evidence 2 must have either file or output');
  expect(said(v({ evidence: [{ output: 'SECRET\u0000' }] }))).toBe('evidence 1: output must be 1 to 2000 characters with no control character other than a line feed');
  expect(said(v({ evidence: [{ file: 'SECRET\u0000' }] }))).toBe('evidence 1: file must be 1 to 4096 characters with no control character');
  expect(said(v({ evidence: [{ file: 'a.txt', repo: '' }] }))).toBe('evidence 1: repo must be 1 to 200 characters with no control character');
  expect(said(v({ evidence: [{ file: 'a.txt', line: -1 }] }))).toBe('evidence 1: line must be a positive integer');
});

test('met with no evidence is refused', () => expect(checkEvidence(t, wts, { met: true, reasons: 'ok', evidence: [] })).toBe('a verdict of met needs at least one piece of evidence'));

test('met citing a file that does not exist, or one outside the worktrees, is refused', () => {
  expect(checkEvidence(t, wts, { met: true, reasons: 'ok', evidence: [{ output: 'x' }, { file: '../../etc/passwd' }] })).toBe(NO_FILE(2));
  for (const file of ['nope.txt', '/etc/passwd', '../outside.txt', join(root, 'outside.txt'), 'link.txt', '.', '../secret.txt']) {
    expect(checkEvidence(t, wts, { met: true, reasons: 'ok', evidence: [{ file }] })).toBe(NO_FILE(1));
  }
});

test('a file is looked for in its repo\'s worktree, in any worktree when it names none, and in the ticket\'s notes', () => {
  const ok = (e: { file: string; repo?: string; line?: number }): string | null => checkEvidence(t, wts, { met: true, reasons: 'ok', evidence: [e] });
  expect(ok({ file: 'a.txt', repo: 'api', line: 2 })).toBeNull();
  expect(ok({ file: 'a.txt' })).toBeNull();
  expect(ok({ file: 'w.txt' })).toBeNull();
  expect(ok({ file: '01-01-check-output.txt' })).toBeNull(); // a note
  expect(ok({ file: 'a.txt', repo: 'web' })).toBe(NO_FILE(1));
  expect(ok({ file: 'a.txt', repo: 'none' })).toBe(NO_FILE(1));
  expect(ok({ file: '01-01-check-output.txt', repo: 'api' })).toBe(NO_FILE(1)); // a repo's file is no note
  expect(ok({ file: 'a.txt', line: 3 })).toBe(NO_FILE(1)); // a line past its end
});

test('not met needs no evidence, and what it cites is not looked for', () => {
  expect(checkEvidence(t, wts, { met: false, reasons: 'no', evidence: [] })).toBeNull();
  expect(checkEvidence(t, wts, { met: false, reasons: 'no', evidence: [{ file: 'nope.txt' }] })).toBeNull();
});

test('one verdict reads each cited file once and at most 32 MiB in all, across its entries', () => { // Task A2's review, carried: one line counter per verdict
  const big = (n: number): string => `big-${n}.txt`;
  for (let n = 1; n <= 5; n++) writeFileSync(join(wts[0]!.path, big(n)), 'x\n'.repeat(7 * 1024 * 1024 / 2)); // 7 MiB each
  try {
    // the same file cited by every entry is one read: well within the bound
    expect(checkEvidence(t, wts, { met: true, reasons: 'ok', evidence: Array.from({ length: 20 }, () => ({ file: big(1), repo: 'api', line: 2 })) })).toBeNull();
    // five files of 7 MiB are 35 MiB: the fifth is not read, and so is no evidence
    expect(checkEvidence(t, wts, { met: true, reasons: 'ok', evidence: [1, 2, 3, 4, 5].map(n => ({ file: big(n), repo: 'api' })) })).toBe(NO_FILE(5));
    expect(checkEvidence(t, wts, { met: true, reasons: 'ok', evidence: [1, 2, 3, 4].map(n => ({ file: big(n) })) })).toBeNull(); // looked for in every worktree and the notes, still one read each
  } finally {
    for (let n = 1; n <= 5; n++) rmSync(join(wts[0]!.path, big(n)));
  }
});
