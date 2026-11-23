import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkTrace, MAX_CRITERIA, MAX_EVIDENCE, MAX_TRACE, MAX_TRACE_NOTE, parseTrace, type Trace } from '../../src/engine/audit';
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
