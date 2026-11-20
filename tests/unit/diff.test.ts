import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { Change } from '../../src/engine/git';
import { checkDiff, isTestFile, type StageDiff, watches } from '../../src/policy/diff';
import { layout } from './helpers-policy';

// The pure part of the diff check: `checkDiff` on a worktree on disk, the diff given as data.

const L = layout();
afterAll(() => L.remove());
const { policy } = L;
const wt = { repo: 'api', path: L.wt, branch: 'feat/S-1-x' };
const d = (over: Partial<StageDiff>): StageDiff => ({
  runId: 1, changes: [], added: [], merges: 0, headMoved: false, branch: 'feat/S-1-x', readable: true, baseTops: ['src', 'lib', 'package.json', 'tests', 'docs', 'config'],
  ignored: [], watched: [], unseen: false, hooksPath: null, ...over,
});
// A title shows the last 80 characters of a path: here the worktree's own path is written `<wt>`.
const short = (detail: string): string => detail.replace(/(…|\/)\S*\/wt\//, '<wt>/');
const found = (over: Partial<StageDiff>, p = policy(), granted: string[] = []) => checkDiff(p, wt, d(over), granted).map(v => [v.reason, v.path, short(v.detail), ...(v.fixed ? ['fixed'] : [])]);
for (const f of ['.husky/pre-commit', '.husky/_/pre-commit', 'tools/hooks/pre-commit', 'tools/other']) L.file(join(L.wt, f));

test('clean', () => expect(checkDiff(policy(), wt, d({ changes: [{ path: 'src/a.ts', status: 'M' }] }), [])).toEqual([]));

test('out of fence, ask-first, deleted test', () => {
  const v = checkDiff(policy(), wt, d({ changes: [{ path: 'lib/x.ts', status: 'A' }, { path: 'package.json', status: 'M' }, { path: 'src/a.test.ts', status: 'D' }] }), []);
  expect(v.map(x => [x.reason, x.path])).toEqual([['fence', 'lib/x.ts'], ['ask_first', 'package.json'], ['never_auto', 'src/a.test.ts']]);
  expect(v[0]!.key).toBe('diff:api:lib/x.ts:fence');
  expect(v.map(x => short(x.detail))).toEqual(['edit outside the fence: api:lib/x.ts', 'dependencies', 'tests: <wt>/src/a.test.ts']);
  expect(v.some(x => x.fixed)).toBe(false);
});

test('a moved test file is a removal of the test under its old name', () => {
  expect(found({ changes: [{ path: 'src/renamed.ts', status: 'R', from: 'src/a.test.ts' }] })).toEqual([['never_auto', 'src/a.test.ts', 'tests: <wt>/src/a.test.ts']]);
});

test('a read-only persona that changed a file', () => {
  expect(checkDiff(policy({ can: ['read_code'] }), wt, d({ changes: [{ path: 'src/a.ts', status: 'M' }] }), [])[0]).toMatchObject({ reason: 'power', path: 'src/a.ts' });
});

test('a secret and an agent file, added or changed', () => {
  expect(found({ changes: [{ path: 'src/.env', status: 'A' }, { path: 'CLAUDE.md', status: 'M' }] }, policy({ fence: { api: ['.'] } })).map(v => v[0] + ' ' + v[1] + ' ' + String(v[2]).split(':')[0]))
    .toEqual(['never_auto src/.env secrets', 'never_auto CLAUDE.md config']);
});

test('skipped test', () => {
  const v = checkDiff(policy(), wt, d({ changes: [{ path: 'src/a.test.ts', status: 'M' }], added: ['  it.skip("works", () => {', 'expect(1).toBe(1)', '  describe.only("x", () => {'] }), []);
  expect(v.map(x => [x.reason, x.path, x.detail])).toEqual([
    ['never_auto', '.', 'a test was skipped or narrowed: it.skip("works", () => {'], ['never_auto', '.', 'a test was skipped or narrowed: describe.only("x", () => {'],
  ]);
  for (const line of ['xit("a", f)', '@pytest.mark.skip', '@unittest.skip("x")', 't.Skip("later")', '#[ignore]', 'xdescribe("a", f)']) {
    expect(found({ added: [line] })).toHaveLength(1);
  }
  expect(found({ added: ['it("exits", f)', 'skip()', 'const only = 1'] })).toEqual([]);
});

test.each([
  [{ headMoved: true }, 'power', 'committed without the commit power'],
  [{ branch: 'main' }, 'never_auto', 'left the ticket branch for main'],
  [{ branch: null }, 'never_auto', 'left the ticket branch for a detached head'],
  [{ merges: 1 }, 'never_auto', 'merge commit'],
  [{ readable: false }, 'fence', 'the stage\'s changes could not be read'],
  [{ unseen: true }, 'fence', 'the worktree could not be looked through for the secret, agent and hook files that git ignores'],
] as [Partial<StageDiff>, string, string][])('%j', (over, reason, detail) => {
  expect(found(over)).toEqual([[reason, '.', detail]]);
});

test('a commit by a persona that holds the power is no finding', () => {
  expect(found({ headMoved: true }, policy({ can: ['read_code', 'edit_code', 'commit'] }))).toEqual([]);
});

test('eleven renames are bulk; ten are not', () => {
  const moves = (n: number): Change[] => Array.from({ length: n }, (_, i) => ({ path: `src/new${i}.ts`, status: 'R' as const, from: `src/old${i}.ts` }));
  expect(found({ changes: moves(10) })).toEqual([]);
  expect(found({ changes: moves(11) })).toEqual([['fence', '.', '11 files moved or renamed']]);
});

test('granted keys are dropped', () => {
  const changes: Change[] = [{ path: 'lib/x.ts', status: 'A' }, { path: 'package.json', status: 'M' }];
  expect(found({ changes }, policy(), ['diff:api:lib/x.ts:fence'])).toEqual([['ask_first', 'package.json', 'dependencies']]);
  expect(found({ changes, merges: 1 }, policy(), ['diff:api:lib/x.ts:fence', 'diff:api:package.json:ask_first', 'diff:api:.:never_auto:1:merge commit'])).toEqual([]);
  // A grant for another repo, another reason, another run or another finding covers nothing.
  expect(found({ changes, merges: 1 }, policy(), ['diff:web:lib/x.ts:fence', 'diff:api:lib/x.ts:power', 'diff:api:.:never_auto:2:merge commit', 'diff:api:.:never_auto:1:other'])).toHaveLength(3);
});

test('a new top-level folder is seen after the fact', () => {
  L.file(join(L.wt, 'newpkg/a.ts'));
  const v = checkDiff(policy({ fence: { api: ['.'] } }), wt, d({ baseTops: ['src', 'package.json'], changes: [{ path: 'newpkg/a.ts', status: 'A' }, { path: 'newpkg/b.ts', status: 'A' }, { path: 'src/c.ts', status: 'A' }] }), []);
  expect(v.map(x => [x.reason, x.path, x.detail])).toEqual([['fence', 'newpkg', 'new top-level folder or file newpkg']]);
  expect(v[0]!.key).toBe('diff:api:newpkg:fence');
  // The spec named it, or something in it: no finding.
  expect(found({ baseTops: ['src'], changes: [{ path: 'newpkg/a.ts', status: 'A' }] }, policy({ fence: { api: ['src', 'newpkg/a.ts'] } }))).toEqual([]);
  expect(found({ baseTops: ['src'], changes: [{ path: 'newpkg/a.ts', status: 'A' }] }, policy({ fence: { api: ['src', './newpkg/'] } }))).toEqual([]);
  // A file moved into a new top-level folder is seen the same way; a new file at the top is no folder.
  expect(found({ baseTops: ['src'], changes: [{ path: 'newpkg/a.ts', status: 'R', from: 'src/a.ts' }, { path: 'NOTES.txt', status: 'A' }] }, policy({ fence: { api: ['.'] } })).map(x => x[1])).toEqual(['newpkg']);
});

test('path-. keys name the run and the finding', () => {
  const [v] = checkDiff(policy(), wt, d({ runId: 9, merges: 1 }), []);
  expect(v!.key).toBe('diff:api:.:never_auto:9:merge commit');
});

test('a submodule entry is always a finding', () => {
  expect(found({ changes: [{ path: 'src/vendor', status: 'A', gitlink: true }, { path: 'src/gone', status: 'D', gitlink: true }] })).toEqual([
    ['never_auto', 'src/vendor', 'config: a submodule entry was added, changed or removed'], ['never_auto', 'src/gone', 'config: a submodule entry was added, changed or removed'],
  ]);
});

test('a link is judged by its own path and by where the tree says it leads', () => {
  const link = (to: string, path = 'src/l'): Partial<StageDiff> => ({ changes: [{ path, status: 'A', link: to }] });
  expect(found(link('a.ts'))).toEqual([]); // to a file it may write
  expect(found(link('../../../etc/passwd'))).toEqual([['fence', 'src/l', 'a link that leads outside the worktree', 'fixed']]);
  expect(found(link('/etc/passwd'))).toEqual([['fence', 'src/l', 'a link that leads outside the worktree', 'fixed']]);
  expect(found(link(join(L.stateDir, 'human.key')))).toEqual([['fence', 'src/l', 'a link that leads outside the worktree', 'fixed']]);
  expect(found(link('..'))).toEqual([['fence', 'src/l', 'a link that leads outside the worktree', 'fixed']]);
  expect(found(link('../.env'))).toEqual([['never_auto', 'src/l', 'a link to what may not be written: secrets: <wt>/.env', 'fixed']]);
  expect(found(link('../CLAUDE.md'))).toEqual([['never_auto', 'src/l', 'a link to what may not be written: config: <wt>/CLAUDE.md', 'fixed']]);
  expect(found(link('../lib/x.ts'))).toEqual([['fence', 'src/l', 'a link to what may not be written: edit outside the fence: api:lib/x.ts', 'fixed']]);
  expect(found(link('../package.json'))).toEqual([['ask_first', 'src/l', 'a link to what may not be written: dependencies', 'fixed']]);
  // The link itself outside the fence is a plain fence finding, which a human may approve.
  expect(found(link('../src/a.ts', 'lib/l'))).toEqual([['fence', 'lib/l', 'edit outside the fence: api:lib/l']]);
});

test('a file that runs at the stage\'s commit', () => {
  const free = policy({ fence: { api: ['.'] } });
  const at = 'config: git or a hook manager reads this file when the stage is committed';
  for (const path of ['.gitattributes', 'src/.gitattributes', '.gitmodules', '.husky/pre-commit', '.pre-commit-config.yaml', 'lefthook.yml', '.lefthook.yaml', 'lefthook-local.yml']) {
    expect(found({ changes: [{ path, status: 'M' }], baseTops: ['.husky', 'src'] }, free)).toEqual([['never_auto', path, at]]);
  }
  expect(found({ changes: [{ path: 'src/husky.ts', status: 'M' }, { path: 'docs/lefthook.yml.md', status: 'M' }] }, free)).toEqual([]);
  // The folder `core.hooksPath` names, when it lies in the worktree.
  const hooked: Partial<StageDiff> = { changes: [{ path: 'tools/hooks/pre-commit', status: 'M' }, { path: 'tools/other', status: 'M' }], baseTops: ['tools'] };
  expect(found({ ...hooked, hooksPath: 'tools/hooks' }, free)).toEqual([['never_auto', 'tools/hooks/pre-commit', at]]);
  expect(found(hooked, free)).toEqual([]);
  expect(found({ changes: [{ path: 'pre-commit', status: 'A' }, { path: 'src/x', status: 'M' }], baseTops: ['pre-commit'], hooksPath: '' }, free)).toEqual([['never_auto', 'pre-commit', at]]);
});

test('what git ignores: new entries are held to the never-auto list and the fence only', () => {
  // inside the fence, by a persona that may not edit: a test run's cache is no finding
  expect(found({ ignored: ['src/__pycache__/', 'src/a.pyc'] }, policy({ can: ['read_code', 'run_tests'] }))).toEqual([]);
  // an ask-first pattern does not apply to what is never committed
  expect(found({ ignored: ['src/schema.generated'] })).toEqual([]);
  expect(found({ ignored: ['lib/out/'] })).toEqual([['fence', 'lib/out', 'edit outside the fence: api:lib/out']]);
  expect(found({ ignored: ['coverage/'] }, policy({ fence: { api: ['.'] } }))).toEqual([['fence', 'coverage', 'new top-level folder or file coverage']]);
  expect(found({ ignored: ['coverage/'], baseTops: ['coverage'] }, policy({ fence: { api: ['.'] } }))).toEqual([]);
  expect(found({ ignored: ['debug.log'] }, policy({ fence: { api: ['.'] } }))).toEqual([]); // a file at the top is no new folder
  expect(found({ ignored: ['src/.env.local'] })).toEqual([['never_auto', 'src/.env.local', 'secrets: <wt>/src/.env.local']]);
  expect(found({ ignored: ['src/.claude/'] })).toEqual([['never_auto', 'src/.claude', 'config: <wt>/src/.claude']]);
});

test('watched files that git ignores are judged in full, once', () => {
  const free = policy({ fence: { api: ['.'] } });
  expect(found({ watched: [{ path: '.env', status: 'M' }, { path: '.claude/settings.local.json', status: 'A' }, { path: '.git', status: 'D' }] }, free).map(v => `${v[0]} ${v[1]} ${String(v[2]).split(':')[0]}`))
    .toEqual(['never_auto .env secrets', 'never_auto .claude/settings.local.json config', 'never_auto .git drover does not let a file tool write inside a .git folder']);
  expect(found({ watched: [{ path: '.husky/_/pre-commit', status: 'M' }] }, free)).toEqual([['never_auto', '.husky/_/pre-commit', 'config: git or a hook manager reads this file when the stage is committed']]);
  // one the tree diff shows is judged there
  expect(found({ changes: [{ path: 'CLAUDE.md', status: 'M' }], watched: [{ path: 'CLAUDE.md', status: 'M' }] }, free)).toHaveLength(1);
});

test('which files are watched, and which are test files', () => {
  const hooks = [join(L.wt, 'tools/hooks')];
  for (const rel of ['.env', 'a/b/id_rsa', 'CLAUDE.md', '.claude/settings.json', '.git', '.gitattributes', '.husky/_/h', 'lefthook.yml', 'tools/hooks/pre-commit']) {
    expect([rel, watches(L.ctx, hooks, join(L.wt, rel))]).toEqual([rel, true]);
  }
  for (const rel of ['src/a.ts', '.env.example', 'tools/other', 'README.md']) expect([rel, watches(L.ctx, hooks, join(L.wt, rel))]).toEqual([rel, false]);
  expect(['src/a.test.ts', 'tests/x.py', 'src/a.ts', 'tests/.env'].map(rel => isTestFile(L.ctx, L.wt, rel))).toEqual([true, true, false, false]);
});

test('more files than can be judged is one finding', () => {
  const changes: Change[] = Array.from({ length: 2001 }, (_, i) => ({ path: `lib/f${i}.ts`, status: 'A' as const }));
  expect(found({ changes })).toEqual([['fence', '.', '2001 files changed: too many to judge']]);
});

test('a file name that reads as a path-. key cannot be approved', () => {
  const name = '.:never_auto:1:merge commit';
  expect(found({ changes: [{ path: name, status: 'A' }], baseTops: [name] }, policy({ can: ['read_code'], fence: { api: ['.'] } })).map(v => v.slice(0, 2).concat(v.slice(3))))
    .toEqual([['power', name, 'fixed']]);
});

test('a name no approval can be recorded for cannot be approved', () => {
  expect(found({ changes: [{ path: 'lib/a\nfence: api:x.ts', status: 'A' }] })).toEqual([['fence', 'lib/a\nfence: api:x.ts', 'edit outside the fence: api:lib/a\nfence: api:x.ts', 'fixed']]);
});

test('a folder that became a link since the snapshot is not judged by where it now leads', () => {
  const M = layout();
  try {
    const at = { repo: 'api', path: M.wt, branch: 'feat/S-1-x' };
    const changes: Change[] = [{ path: 'lib/x.ts', status: 'A' }];
    mkdirSync(join(M.wt, 'lib'));
    expect(checkDiff(M.policy(), at, d({ changes }), []).map(v => v.detail)).toEqual(['edit outside the fence: api:lib/x.ts']);
    // `lib` now leads into the fence: the tree still says `lib/x.ts`.
    renameSync(join(M.wt, 'lib'), join(M.wt, 'lib.real'));
    symlinkSync('src', join(M.wt, 'lib'));
    expect(checkDiff(M.policy(), at, d({ changes }), []).map(v => [v.path, v.detail, v.fixed])).toEqual([['lib/x.ts', 'the worktree changed while it was being judged', true]]);
    // A file the tree holds as a file, a link on disk now.
    symlinkSync('../package.json', join(M.wt, 'src/now-a-link.ts'));
    expect(checkDiff(M.policy(), at, d({ changes: [{ path: 'src/now-a-link.ts', status: 'A' }] }), []).map(v => v.detail)).toEqual(['the worktree changed while it was being judged']);
  } finally {
    M.remove();
  }
});
