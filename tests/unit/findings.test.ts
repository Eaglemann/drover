import { afterEach, expect, spyOn, test } from 'bun:test';
import * as nodeFs from 'node:fs';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_LINED } from '../../src/engine/folder';
import { checkFindings, MAX_FINDINGS, MAX_FINDINGS_BYTES, parseFindings } from '../../src/engine/panel';
import type { Finding, Worktree } from '../../src/types';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const VALID = { severity: 'blocking', file: 'src/a.ts', line: 2, text: 'x' };
/** The JSON text of a one-entry list: `over` laid over a valid entry. */
const one = (over: object): string => JSON.stringify([{ ...VALID, ...over }]);
/** The JSON text of `n` valid entries. */
const many = (n: number): string => JSON.stringify(Array.from({ length: n }, () => VALID));

function worktree(repo = 'api'): Worktree {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'drover-findings-')));
  dirs.push(path);
  return { ticket: 'S-1', repo, path, workspaceId: 'w1', rootPaneId: 'w1:p1', branch: 'feat/x', setupDone: false, kept: false };
}

test('the limits are the ones the plan names', () => {
  expect([MAX_FINDINGS, MAX_FINDINGS_BYTES, MAX_LINED]).toEqual([200, 256 * 1024, 8 * 1024 * 1024]);
});

// Review Focus 1
test('a valid file parses', () => expect(parseFindings('[{"severity":"blocking","file":"src/a.ts","line":2,"text":"x"}]', ['api'])).toEqual([{ severity: 'blocking', repo: 'api', file: 'src/a.ts', line: 2, text: 'x' }]));

test('a parsed finding holds its five fields and nothing else the file added', () => {
  expect(parseFindings(one({ repo: 'web', severity: 'nit', extra: 'kept out', text: 'y'.repeat(2000) }), ['api', 'web'])).toEqual([{ severity: 'nit', repo: 'web', file: 'src/a.ts', line: 2, text: 'y'.repeat(2000) }]);
  expect(parseFindings('[]', ['api'])).toEqual([]);
  expect(parseFindings(one({ text: 'two\nlines' }), ['api'])[0]!.text).toBe('two\nlines'); // a line feed is no control character here
  expect(parseFindings(many(200), ['api'])).toHaveLength(200);
});

test.each([['not json', '{', ['api']], ['an object', '{}', ['api']], ['201 entries', many(201), ['api']], ['10,000 entries', many(10_000), ['api']], ['severity', one({ severity: 'fatal' }), ['api']],
  ['absolute', one({ file: '/etc/passwd' }), ['api']], ['dot dot', one({ file: '../../etc/passwd' }), ['api']], ['dot dot inside', one({ file: 'src/../../etc/passwd' }), ['api']],
  ['an empty file name', one({ file: '' }), ['api']], ['a file that is no string', one({ file: 7 }), ['api']], ['line 0', one({ line: 0 }), ['api']],
  ['line 1.5', one({ line: 1.5 }), ['api']], ['a line that is a string', one({ line: '2' }), ['api']], ['empty text', one({ text: '' }), ['api']], ['long text', one({ text: 'x'.repeat(2001) }), ['api']],
  ['an escape in the text', one({ text: 'fatal \u001b[31m' }), ['api']], ['a bidi override in the text', one({ text: 'nope \u202e' }), ['api']], ['a line feed in the file name', one({ file: 'passwd\n.ts' }), ['api']],
  ['unknown repo', one({ repo: 'nope' }), ['api']], ['two repos, none named', one({}), ['api', 'web']], ['an entry that is no object', '["fatal"]', ['api']], ['an entry that is null', '[null]', ['api']],
])('%s is bad_findings and echoes nothing', (_name, text, repos) => {
  let thrown: unknown;
  try { parseFindings(text, repos); } catch (e) { thrown = e; } // it throws; it is not a promise
  expect(thrown).toMatchObject({ code: 'bad_findings' });
  expect((thrown as Error).message).not.toMatch(/passwd|fatal|nope/);
});

test('a refusal names the entry and the field', () => {
  const said = (text: string): string => {
    try { parseFindings(text, ['api']); } catch (e) { return (e as Error).message; }
    return '';
  };
  expect(said(JSON.stringify([VALID, { ...VALID, line: 0 }]))).toBe('finding 2: line must be a positive integer');
  expect(said(one({ severity: 'fatal' }))).toBe('finding 1: severity must be blocking, raise or nit');
  expect(said('{')).toBe('the findings file must hold a JSON array of at most 200 findings');
});

test('findings that point nowhere are dropped and counted', () => {
  // worktree with src/a.ts of 3 lines and a symlink out.ts -> /etc/hosts: kept line 3; dropped line 4, missing.ts, out.ts, a directory
  const wt = worktree();
  mkdirSync(join(wt.path, 'src'));
  writeFileSync(join(wt.path, 'src/a.ts'), 'one\ntwo\nthree\n');
  symlinkSync('/etc/hosts', join(wt.path, 'out.ts'));
  const f = (file: string, line: number): Finding => ({ severity: 'blocking', repo: 'api', file, line, text: 'x' });
  const list = [f('src/a.ts', 3), f('src/a.ts', 4), f('missing.ts', 1), f('out.ts', 1), f('src', 1)];
  expect(checkFindings([wt], list)).toEqual({ kept: [list[0]!], dropped: 4 });
});

test('a last line without a line feed counts, an empty file has no line, and a repo without a worktree has no file', () => {
  const wt = worktree();
  writeFileSync(join(wt.path, 'a.txt'), 'one\ntwo');
  writeFileSync(join(wt.path, 'empty.txt'), '');
  symlinkSync('a.txt', join(wt.path, 'inside.txt')); // a link that stays in the worktree leads to a file of it
  const f = (file: string, line: number, repo = 'api'): Finding => ({ severity: 'raise', repo, file, line, text: 'x' });
  const list = [f('a.txt', 2), f('inside.txt', 1), f('a.txt', 3), f('empty.txt', 1), f('a.txt', 1, 'web'), f('a.txt', 99999)];
  expect(checkFindings([wt], list)).toEqual({ kept: [list[0]!, list[1]!], dropped: 4 });
});

test('findings on one file read it once, and files over 32 MiB together are not read: their findings are dropped', () => { // Task A2 fix round 1: one shared counter
  const wt = worktree();
  for (let i = 0; i < 5; i++) writeFileSync(join(wt.path, `f${i}.txt`), 'x\n'.repeat(7 * 1024 * 1024 / 2)); // 35 MiB in all
  const f = (file: string, line: number): Finding => ({ severity: 'nit', repo: 'api', file, line, text: 'x' });
  const opened = spyOn(nodeFs, 'openSync');
  try {
    const same = Array.from({ length: 200 }, (_, i) => f('f0.txt', i + 1));
    expect(checkFindings([wt], same)).toEqual({ kept: same, dropped: 0 });
    expect(opened.mock.calls.filter(c => String(c[0]).endsWith('f0.txt'))).toHaveLength(1);
  } finally {
    opened.mockRestore();
  }
  const list = [0, 1, 2, 3, 4].map(i => f(`f${i}.txt`, 1));
  expect(checkFindings([wt], [...list, f('f4.txt', 1), f('f0.txt', 2)])).toEqual({ kept: [...list.slice(0, 4), f('f0.txt', 2)], dropped: 2 });
});
