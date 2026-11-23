import { afterAll, expect, spyOn, test } from 'bun:test';
import * as nodeFs from 'node:fs';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkTrace, MAX_CRITERIA, MAX_EVIDENCE, MAX_TRACE, MAX_TRACE_EVIDENCE, MAX_TRACE_NOTE, MAX_TRACE_PATH, MAX_TRACE_REPO, parseTrace, type Trace } from '../../src/engine/audit';
import { MAX_LINED, MAX_LINED_TOTAL } from '../../src/engine/folder';
import type { Criterion, Worktree } from '../../src/types';

// The trace an agent writes for its self-audit (audit.ts): agent text, checked for shape and for evidence that exists. Review Focus 6.

type Evidence = Trace['criteria'][number]['evidence'][number];
const ev: Evidence = { kind: 'file', repo: 'api', path: 'a.txt', line: 1, note: 'adds tax' };
const VALID = { criteria: [{ id: 'AC-1', evidence: [ev] }] };
/** The JSON text of `VALID` with `over` laid over its first criterion. */
const t = (over: object): string => JSON.stringify({ criteria: [{ ...VALID.criteria[0], ...over }] });
const manyCriteria = (n: number): string => JSON.stringify({ criteria: Array.from({ length: n }, (_, i) => ({ id: `AC-${i}`, evidence: [ev] })) });
const twice = (id: string): string => JSON.stringify({ criteria: [{ id, evidence: [ev] }, { id, evidence: [ev] }] });

test('the limits are the addendum\'s', () => expect([MAX_TRACE, MAX_CRITERIA, MAX_EVIDENCE, MAX_TRACE_NOTE]).toEqual([256 * 1024, 200, 20, 500]));

test('a valid trace parses', () => expect(parseTrace(t({}))).toEqual({ criteria: [{ id: 'AC-1', evidence: [{ kind: 'file', repo: 'api', path: 'a.txt', line: 1, note: 'adds tax' }] }] }));

test('what the shape does not name is not kept', () => {
  const text = JSON.stringify({ criteria: [{ id: 'AC-1', said: 'IGNORE', evidence: [{ kind: 'output', path: 'saved.txt', more: 'IGNORE' }] }], also: 'IGNORE' });
  expect(parseTrace(text)).toEqual({ criteria: [{ id: 'AC-1', evidence: [{ kind: 'output', path: 'saved.txt' }] }] });
  expect(parseTrace(manyCriteria(200)).criteria).toHaveLength(200);
  expect(parseTrace(t({ evidence: Array(20).fill(ev) })).criteria[0]!.evidence).toHaveLength(20);
  expect(parseTrace(t({ evidence: [{ ...ev, note: 'x'.repeat(500) }] })).criteria[0]!.evidence[0]!.note).toHaveLength(500);
});

test.each([['not json', '{'], ['a list', '[]'], ['no criteria', '{"criteria":[]}'], ['201 criteria', manyCriteria(201)], ['an id twice', twice('AC-1')], ['a bad id', t({ id: '../x' })],
  ['no evidence', t({ evidence: [] })], ['21 evidence entries', t({ evidence: Array(21).fill(ev) })], ['kind', t({ evidence: [{ ...ev, kind: 'vibes' }] })],
  ['absolute path', t({ evidence: [{ ...ev, path: '/etc/passwd' }] })], ['dot dot', t({ evidence: [{ ...ev, path: '../../etc/passwd' }] })], ['line 0', t({ evidence: [{ ...ev, line: 0 }] })],
  ['a note of 501 characters', t({ evidence: [{ ...ev, note: 'x'.repeat(501) }] })],
  ['null', 'null'], ['criteria that are no list', '{"criteria":{"id":"AC-1"}}'], ['a criterion that is no object', '{"criteria":["AC-1"]}'], ['an id that is no string', t({ id: 7 })],
  ['evidence that is no list', t({ evidence: 'passwd' })], ['an evidence entry that is no object', t({ evidence: ['passwd'] })], ['an empty path', t({ evidence: [{ ...ev, path: '' }] })],
  ['a path that is no string', t({ evidence: [{ ...ev, path: 7 }] })], ['a dot dot inside', t({ evidence: [{ ...ev, path: 'src/../../passwd' }] })], ['line 1.5', t({ evidence: [{ ...ev, line: 1.5 }] })],
  ['a line that is text', t({ evidence: [{ ...ev, line: 'passwd' }] })], ['an empty note', t({ evidence: [{ ...ev, note: '' }] })], ['a repo that is no string', t({ evidence: [{ ...ev, repo: ['vibes'] }] })],
])('%s is bad_trace and echoes nothing', (_name, text) => {
  let thrown: unknown;
  try { parseTrace(text); } catch (e) { thrown = e; }
  expect(thrown).toMatchObject({ code: 'bad_trace' }); expect((thrown as Error).message).not.toMatch(/passwd|vibes|\.\.\/x/);
  expect((thrown as Error).message).toMatch(/^trace\.json in the run directory must be a regular file of at most 256 KiB: /);
});

test('a refusal names the place by number and field', () => {
  const at = (text: string): string => {
    try { parseTrace(text); } catch (e) { return (e as Error).message.split('has.')[1]!; }
    return 'parsed';
  };
  expect(at('{')).toBe('');
  expect(at(twice('AC-1'))).toBe(' (criterion 2: id)');
  expect(at(JSON.stringify({ criteria: [VALID.criteria[0], { id: 'AC-2', evidence: [ev, { ...ev, line: -3 }] }] }))).toBe(' (criterion 2, evidence 2: line)');
  expect(at(t({ evidence: [{ ...ev, kind: 'vibes' }] }))).toBe(' (criterion 1, evidence 1: kind)');
  expect(at(t({ evidence: [] }))).toBe(' (criterion 1: evidence)');
});

const root = realpathSync(mkdtempSync(join(tmpdir(), 'drover-trace-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('checkTrace wants every approved id once and evidence that exists', () => {
  // worktree api with a.txt of 3 lines and a symlink out.txt -> /etc/hosts; run directory with saved.txt; approved [AC-1, AC-2]
  const api = join(root, 'api'), dir = join(root, 'run');
  for (const d of [api, dir, join(root, 'web')]) mkdirSync(d);
  writeFileSync(join(api, 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(api, 'empty.txt'), '');
  symlinkSync('/etc/hosts', join(api, 'out.txt'));
  mkdirSync(join(api, 'src'));
  writeFileSync(join(dir, 'saved.txt'), 'ok');
  symlinkSync(join(api, 'a.txt'), join(dir, 'link.txt'));
  writeFileSync(join(root, 'web', 'w.txt'), 'w\n');
  const run = { dir };
  const wts: Worktree[] = [{ ticket: 'S-1', repo: 'api', path: api, branch: 'b', workspaceId: 'w', setupDone: true } as Worktree];
  const approved: Criterion[] = [{ id: 'AC-1', text: 'one' }, { id: 'AC-2', text: 'two' }];
  const trace = (ids: string[]): Trace => ({ criteria: ids.map(id => ({ id, evidence: [{ kind: 'file', repo: 'api', path: 'a.txt', line: 3 }] })) });
  const withEvidence = (e: Evidence): Trace => ({ criteria: [{ id: 'AC-1', evidence: [e] }] });
  expect(checkTrace(run, wts, trace(['AC-1', 'AC-2']), approved)).toBeNull();
  expect(checkTrace(run, wts, trace(['AC-2', 'AC-1']), approved)).toBeNull();
  expect(checkTrace(run, wts, trace(['AC-1']), approved)).toBe(' (criteria: an approved id is missing)');
  expect(checkTrace(run, wts, trace(['AC-1', 'AC-2', 'AC-9']), approved)).toBe(' (criterion 3: id)');
  expect(checkTrace(run, wts, trace(['ANY']), null)).toBeNull(); // no approved list: the agent names its criteria
  expect(checkTrace(run, wts, withEvidence({ kind: 'file', repo: 'api', path: 'a.txt', line: 4 }), null)).toBe(' (criterion 1, evidence 1: line)');
  expect(checkTrace(run, wts, withEvidence({ kind: 'test', path: 'a.txt', line: 3 }), null)).toBeNull(); // one worktree: the repo may be left out
  expect(checkTrace(run, wts, withEvidence({ kind: 'file', repo: 'api', path: 'a.txt' }), null)).toBeNull();
  expect(checkTrace(run, wts, withEvidence({ kind: 'file', repo: 'api', path: 'empty.txt' }), null)).toBeNull();
  expect(checkTrace(run, wts, withEvidence({ kind: 'file', repo: 'api', path: 'empty.txt', line: 1 }), null)).toBe(' (criterion 1, evidence 1: line)');
  expect(checkTrace(run, wts, withEvidence({ kind: 'file', repo: 'api', path: 'out.txt' }), null)).toBe(' (criterion 1, evidence 1: path)');
  expect(checkTrace(run, wts, withEvidence({ kind: 'file', repo: 'api', path: 'src' }), null)).toBe(' (criterion 1, evidence 1: path)'); // a folder
  expect(checkTrace(run, wts, withEvidence({ kind: 'file', repo: 'api', path: 'missing.txt', line: 1 }), null)).toBe(' (criterion 1, evidence 1: path)');
  expect(checkTrace(run, wts, withEvidence({ kind: 'file', repo: 'web', path: 'w.txt' }), null)).toBe(' (criterion 1, evidence 1: repo)'); // no worktree of the ticket
  expect(checkTrace(run, wts, withEvidence({ kind: 'output', path: 'saved.txt' }), null)).toBeNull();
  expect(checkTrace(run, wts, withEvidence({ kind: 'output', path: 'missing.txt' }), null)).toBe(' (criterion 1, evidence 1: path)');
  expect(checkTrace(run, wts, withEvidence({ kind: 'output', path: 'link.txt' }), null)).toBe(' (criterion 1, evidence 1: path)'); // a link out of the run directory
  expect(checkTrace(run, wts, withEvidence({ kind: 'file', repo: 'api', path: 'saved.txt' }), null)).toBe(' (criterion 1, evidence 1: path)'); // the run directory is no worktree
  // two worktrees: the repo must be named
  const two = [...wts, { ...wts[0]!, repo: 'web', path: join(root, 'web') }];
  expect(checkTrace(run, two, withEvidence({ kind: 'file', path: 'a.txt' }), null)).toBe(' (criterion 1, evidence 1: repo)');
  expect(checkTrace(run, two, withEvidence({ kind: 'file', repo: 'web', path: 'w.txt', line: 1 }), null)).toBeNull();
  expect(checkTrace(run, wts, { criteria: [trace(['AC-1']).criteria[0]!, { id: 'AC-2', evidence: [{ kind: 'output', path: 'saved.txt' }, { kind: 'test', repo: 'api', path: 'a.txt', line: 9 }] }] }, approved))
    .toBe(' (criterion 2, evidence 2: line)');
});

// Fix round 1: every string of a trace is bounded and clean, as a finding's is, so the kept copy is; and what a check reads is bounded.

test('the bounds on evidence and on what a check reads', () => expect([MAX_TRACE_EVIDENCE, MAX_TRACE_PATH, MAX_TRACE_REPO, MAX_LINED, MAX_LINED_TOTAL]).toEqual([400, 1024, 100, 8 * 1024 * 1024, 32 * 1024 * 1024]));

const HOSTILE: [string, string][] = [['ESC', '\u001b'], ['BEL', '\u0007'], ['U+202E', '‮'], ['U+2028', ' '], ['U+009B', '\u009b']];
test.each(HOSTILE)('%s in a note, a path or a repo is bad_trace by field, for every kind of evidence', (_name, ch) => {
  const at = (e: object): string => {
    try { parseTrace(t({ evidence: [e] })); } catch (err) { expect(err).toMatchObject({ code: 'bad_trace' }); expect((err as Error).message).not.toContain(ch); return (err as Error).message.split('has.')[1]!; }
    return 'parsed';
  };
  for (const kind of ['file', 'test', 'output']) {
    expect(at({ ...ev, kind, note: `a${ch}b` })).toBe(' (criterion 1, evidence 1: note)');
    expect(at({ ...ev, kind, path: `a${ch}b.txt` })).toBe(' (criterion 1, evidence 1: path)');
    expect(at({ ...ev, kind, repo: `a${ch}b` })).toBe(' (criterion 1, evidence 1: repo)');
  }
});

test('a line feed is taken in a note and nowhere else; every string is bounded, a repo on output evidence too', () => {
  const at = (e: object): string => {
    try { parseTrace(t({ evidence: [e] })); } catch (err) { return (err as Error).message.split('has.')[1]!; }
    return 'parsed';
  };
  expect(at({ ...ev, note: 'one\ntwo' })).toBe('parsed');
  expect(at({ ...ev, path: 'a\nb.txt' })).toBe(' (criterion 1, evidence 1: path)');
  expect(at({ ...ev, repo: 'a\nb' })).toBe(' (criterion 1, evidence 1: repo)');
  expect(at({ kind: 'output', path: 'saved.txt', repo: 'x'.repeat(100_000) })).toBe(' (criterion 1, evidence 1: repo)');
  expect(at({ kind: 'output', path: 'saved.txt', repo: 'x'.repeat(101) })).toBe(' (criterion 1, evidence 1: repo)');
  expect(at({ kind: 'output', path: 'saved.txt', repo: 'x'.repeat(100) })).toBe('parsed');
  expect(at({ kind: 'output', path: 'saved.txt', repo: '' })).toBe(' (criterion 1, evidence 1: repo)');
  expect(at({ ...ev, path: 'x'.repeat(1025) })).toBe(' (criterion 1, evidence 1: path)');
  expect(at({ ...ev, path: 'x'.repeat(1024) })).toBe('parsed');
});

test('a trace holds at most 400 evidence entries in all', () => {
  const of = (criteria: number, each: number): string => JSON.stringify({ criteria: Array.from({ length: criteria }, (_, i) => ({ id: `AC-${i}`, evidence: Array(each).fill(ev) })) });
  expect(parseTrace(of(20, 20)).criteria).toHaveLength(20);
  expect(parseTrace(of(200, 2)).criteria).toHaveLength(200);
  let thrown: unknown;
  try { parseTrace(of(21, 20)); } catch (e) { thrown = e; }
  expect(thrown).toMatchObject({ code: 'bad_trace' });
  expect((thrown as Error).message.split('has.')[1]).toBe(' (evidence: over 400 entries in all)');
});

test('a maximal trace that cites one 8 MiB file reads it once', () => {
  const api = join(root, 'big-api'), dir = join(root, 'big-run');
  for (const d of [api, dir]) mkdirSync(d);
  const big = join(api, 'big.txt');
  writeFileSync(big, 'x\n'.repeat(MAX_LINED / 2));
  const wts = [{ ticket: 'S-1', repo: 'api', path: api } as Worktree];
  const trace: Trace = { criteria: Array.from({ length: 200 }, (_, i) => ({ id: `AC-${i}`, evidence: [1, 2].map(k => ({ kind: 'file' as const, repo: 'api', path: 'big.txt', line: i * 2 + k })) })) };
  const opened = spyOn(nodeFs, 'openSync');
  try {
    expect(checkTrace({ dir }, wts, trace, null)).toBeNull();
    expect(opened.mock.calls.filter(c => c[0] === big)).toHaveLength(1);
    opened.mockClear();
    trace.criteria[199]!.evidence[1]!.line = MAX_LINED / 2 + 1; // the last entry cites a line past the end: found without another read per entry
    expect(checkTrace({ dir }, wts, trace, null)).toBe(' (criterion 200, evidence 2: line)');
    expect(opened.mock.calls.filter(c => c[0] === big)).toHaveLength(1);
  } finally {
    opened.mockRestore();
  }
});

test('a trace whose cited files are over 32 MiB together is refused, by a fixed text', () => {
  const api = join(root, 'many-api'), dir = join(root, 'many-run');
  for (const d of [api, dir]) mkdirSync(d);
  for (let i = 0; i < 5; i++) writeFileSync(join(api, `f${i}.txt`), 'x\n'.repeat(7 * 1024 * 1024 / 2)); // 35 MiB in all
  const wts = [{ ticket: 'S-1', repo: 'api', path: api } as Worktree];
  const citing = (n: number): Trace => ({ criteria: [{ id: 'AC-1', evidence: Array.from({ length: n }, (_, i) => ({ kind: 'file' as const, repo: 'api', path: `f${i}.txt`, line: 1 })) }] });
  expect(checkTrace({ dir }, wts, citing(4), null)).toBeNull();
  expect(checkTrace({ dir }, wts, citing(5), null)).toBe(' (criterion 1, evidence 5: the cited files are over 32 MiB together)');
  // without a line nothing is read, so nothing counts
  expect(checkTrace({ dir }, wts, { criteria: [{ id: 'AC-1', evidence: Array.from({ length: 5 }, (_, i) => ({ kind: 'file' as const, repo: 'api', path: `f${i}.txt` })) }] }, null)).toBeNull();
});
