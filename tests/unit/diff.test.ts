import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { Change } from '../../src/engine/git';
import { checkDiff, isTestFile, type StageDiff, watches } from '../../src/policy/diff';
import { evaluate } from '../../src/policy/evaluate';
import { layout } from './helpers-policy';

// The pure part of the diff check: `checkDiff` on a worktree on disk, the diff given as data.

const L = layout();
afterAll(() => L.remove());
const { policy } = L;
const wt = { repo: 'api', path: L.wt, branch: 'feat/S-1-x' };
const d = (over: Partial<StageDiff>): StageDiff => ({
  runId: 1, changes: [], added: [], merges: 0, headMoved: false, branch: 'feat/S-1-x', readable: true, baseTops: ['src', 'lib', 'package.json', 'tests', 'docs', 'config'],
  ignored: [], watched: [], unseen: null, blocked: [], hooksPath: null, ...over,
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
  [{ merges: 1 }, 'never_auto', 'merge commit'],
] as [Partial<StageDiff>, string, string][])('%j', (over, reason, detail) => {
  expect(found(over)).toEqual([[reason, '.', detail]]);
});

// An unchecked diff does not pass, and drover commits on the ticket branch only: no approval, and no earlier grant, covers these.
test.each([
  [{ branch: 'main' }, 'never_auto', 'left the ticket branch for main: switch back to feat/S-1-x'],
  [{ branch: null }, 'never_auto', 'left the ticket branch for a detached head: switch back to feat/S-1-x'],
  [{ readable: false }, 'fence', 'the stage\'s changes could not be read'],
  [{ readable: false, unreadable: 'more than 200 changed links' }, 'fence', 'the stage\'s changes could not be read: more than 200 changed links'],
  [{ unseen: '250000 files and folders outside dependency and build folders, and at most 200000 are looked through' }, 'fence',
    'the worktree could not be looked through for the secret, agent and hook files that git ignores: 250000 files and folders outside dependency and build folders, and at most 200000 are looked through'],
] as [Partial<StageDiff>, string, string][])('%j cannot be approved', (over, reason, detail) => {
  expect(found(over)).toEqual([[reason, '.', detail, 'fixed']]);
  const [v] = checkDiff(policy(), wt, d(over), []);
  expect(checkDiff(policy(), wt, d(over), [v!.key])).toHaveLength(1); // a grant under its key removes nothing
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
  expect(v.map(x => [x.reason, x.path, x.detail])).toEqual([['fence', 'newpkg', 'new top-level folder newpkg']]);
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

const REPOSITORY = 'config: a repository appeared or changed inside the worktree; git would run what its config names, so no approval covers it: remove it';

test('a submodule entry is always a finding; one added or changed is a repository in the worktree, which nothing approves', () => {
  expect(found({ changes: [{ path: 'src/vendor', status: 'A', gitlink: true }, { path: 'src/moved', status: 'M', gitlink: true }, { path: 'src/gone', status: 'D', gitlink: true }] })).toEqual([
    ['never_auto', 'src/vendor', REPOSITORY, 'fixed'], ['never_auto', 'src/moved', REPOSITORY, 'fixed'], ['never_auto', 'src/gone', 'config: a submodule entry was removed'],
  ]);
});

test('a .git entry that is new or changed, anywhere below the top, cannot be approved', () => {
  const watched: Change[] = [{ path: 'sub/.git', status: 'M', sha: 'dir:x' }, { path: 'src/deep/.git', status: 'A', sha: 'file:y' }, { path: '.git', status: 'M', sha: 'dir:' }, { path: 'gone/.git', status: 'D' }];
  const v = checkDiff(policy(), wt, d({ watched }), watched.map(c => `diff:api:${c.path}:never_auto`));
  expect(v.map(x => [x.path, x.detail, x.fixed])).toEqual(watched.map(c => [c.path, REPOSITORY, true]));
});

test('what cannot be approved is not hidden behind an approvable finding with its key, nor removed by a grant', () => {
  // A link outside the fence that leads out of the worktree: both findings have the key of the path's fence finding.
  const out: Partial<StageDiff> = { changes: [{ path: 'lib/l', status: 'A', link: '/etc/passwd' }] };
  const both = 'a link that leads outside the worktree; edit outside the fence: api:lib/l'; // one finding for the file and the rule, saying both
  expect(found(out)).toEqual([['fence', 'lib/l', both, 'fixed']]);
  expect(found(out, policy(), ['diff:api:lib/l:fence'])).toEqual([['fence', 'lib/l', both, 'fixed']]);
  // A plain file approved earlier, turned into such a link.
  expect(found({ changes: [{ path: 'lib/x.ts', status: 'A' }] }, policy(), ['diff:api:lib/x.ts:fence'])).toEqual([]);
  expect(found({ changes: [{ path: 'lib/x.ts', status: 'M', link: '/etc/passwd' }] }, policy(), ['diff:api:lib/x.ts:fence']))
    .toEqual([['fence', 'lib/x.ts', 'a link that leads outside the worktree; edit outside the fence: api:lib/x.ts', 'fixed']]);
  // The same for a link to what may not be written, and for a path that moved under the judgement.
  expect(found({ changes: [{ path: 'lib/x.ts', status: 'M', link: '../.env' }] }, policy(), ['diff:api:lib/x.ts:fence', 'diff:api:lib/x.ts:never_auto']).map(x => x.slice(0, 2).concat(x.slice(3))))
    .toEqual([['never_auto', 'lib/x.ts', 'fixed']]);
});

test('a path longer than an ask shows cannot be approved', () => {
  const long = `lib/${'a'.repeat(300)}.ts`;
  expect(found({ changes: [{ path: long, status: 'A' }] }).map(x => x.slice(3))).toEqual([['fixed']]);
  expect(found({ changes: [{ path: `lib/${'a'.repeat(200)}.ts`, status: 'A' }] }).map(x => x.slice(3))).toEqual([[]]);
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

test('a file read at the stage\'s commit: approved for what it holds, in this run', () => {
  const free = policy({ fence: { api: ['.'] } });
  for (const path of ['.gitattributes', 'src/.gitattributes', '.gitmodules', '.husky/pre-commit', '.pre-commit-config.yaml', 'lefthook.yml', '.lefthook.yaml', 'lefthook-local.yml']) {
    const v = checkDiff(free, wt, d({ runId: 7, changes: [{ path, status: 'M', sha: 'b10b' }], baseTops: ['.husky', 'src'] }), []);
    expect(v.map(x => [x.reason, x.path, short(x.detail), x.key])).toEqual([['never_auto', path, `config: <wt>/${path}`, `diff:api:${path}:never_auto:7:b10b`]]);
  }
  expect(found({ changes: [{ path: 'src/husky.ts', status: 'M' }, { path: 'docs/lefthook.yml.md', status: 'M' }] }, free)).toEqual([]);
  // Approved once: the same content passes in that run; other content, another run, or its removal asks again.
  const hook = (sha: string | undefined, runId = 7): StageDiff => d({ runId, changes: [{ path: '.husky/pre-commit', status: sha ? 'M' : 'D', ...(sha ? { sha } : {}) }], baseTops: ['.husky'] });
  const granted = ['diff:api:.husky/pre-commit:never_auto:7:b10b', 'diff:api:.husky/pre-commit:never_auto'];
  expect(checkDiff(free, wt, hook('b10b'), granted)).toEqual([]);
  expect(checkDiff(free, wt, hook('0ther'), granted).map(x => x.key)).toEqual(['diff:api:.husky/pre-commit:never_auto:7:0ther']);
  expect(checkDiff(free, wt, hook('b10b', 8), granted).map(x => x.key)).toEqual(['diff:api:.husky/pre-commit:never_auto:8:b10b']);
  expect(checkDiff(free, wt, hook(undefined), granted).map(x => x.key)).toEqual(['diff:api:.husky/pre-commit:never_auto:7:gone']);
  // The folder `core.hooksPath` names, when it lies in the worktree: the repository's config says so, not the policy's list. Case is the volume's.
  const at = 'config: git runs the hooks in this folder when the stage is committed';
  const hooked: Partial<StageDiff> = { changes: [{ path: 'tools/hooks/pre-commit', status: 'M', sha: 'aa' }, { path: 'tools/other', status: 'M' }], baseTops: ['tools'] };
  expect(found({ ...hooked, hooksPath: 'tools/hooks' }, free)).toEqual([['never_auto', 'tools/hooks/pre-commit', at]]);
  expect(found({ ...hooked, hooksPath: 'Tools/Hooks' }, free)).toEqual([['never_auto', 'tools/hooks/pre-commit', at]]);
  expect(checkDiff(free, wt, d({ ...hooked, hooksPath: 'tools/hooks' }), [])[0]!.key).toBe('diff:api:tools/hooks/pre-commit:never_auto:1:aa');
  expect(found(hooked, free)).toEqual([]);
  expect(found({ changes: [{ path: 'pre-commit', status: 'A' }, { path: 'src/x', status: 'M' }], baseTops: ['pre-commit'], hooksPath: '' }, free)).toEqual([['never_auto', 'pre-commit', at]]);
});

test('what git ignores: new entries are held to the never-auto list and the fence only', () => {
  // inside the fence, by a persona that may not edit: a test run's cache is no finding
  expect(found({ ignored: ['src/__pycache__/', 'src/a.pyc'] }, policy({ can: ['read_code', 'run_tests'] }))).toEqual([]);
  // an ask-first pattern does not apply to what is never committed
  expect(found({ ignored: ['src/schema.generated'] })).toEqual([]);
  expect(found({ ignored: ['lib/out/'] })).toEqual([['fence', 'lib/out', 'edit outside the fence: api:lib/out']]);
  expect(found({ ignored: ['coverage/'] }, policy({ fence: { api: ['.'] } }))).toEqual([['fence', 'coverage', 'new top-level folder coverage']]);
  expect(found({ ignored: ['coverage/'], baseTops: ['coverage'] }, policy({ fence: { api: ['.'] } }))).toEqual([]);
  expect(found({ ignored: ['debug.log'] }, policy({ fence: { api: ['.'] } }))).toEqual([]); // a file at the top is no new folder
  expect(found({ ignored: ['src/.env.local'] })).toEqual([['never_auto', 'src/.env.local', 'secrets: <wt>/src/.env.local']]);
  expect(found({ ignored: ['src/.claude/'] })).toEqual([['never_auto', 'src/.claude', 'config: <wt>/src/.claude']]);
});

test('watched files that git ignores are judged in full, once', () => {
  const free = policy({ fence: { api: ['.'] } });
  expect(found({ watched: [{ path: '.env', status: 'M' }, { path: '.claude/settings.local.json', status: 'A' }, { path: '.git', status: 'D' }] }, free).map(v => `${v[0]} ${v[1]} ${String(v[2]).split(':')[0]}`))
    .toEqual(['never_auto .git config', 'never_auto .env secrets', 'never_auto .claude/settings.local.json config']);
  expect(found({ watched: [{ path: '.husky/_/pre-commit', status: 'M', sha: 'f1' }] }, free)).toEqual([['never_auto', '.husky/_/pre-commit', 'config: <wt>/.husky/_/pre-commit']]);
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
  expect(found({ changes })).toEqual([['fence', '.', '2001 files changed, more than the 2000 that are judged at once', 'fixed']]);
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

test('the hook asks about a write to a file read at a commit, as the diff check does: one rule', () => {
  const free = policy({ fence: { api: ['.'] } });
  for (const rel of ['.husky/pre-commit', '.gitattributes', '.gitmodules', '.pre-commit-config.yaml', 'lefthook.yml', 'tools/.lefthook.yaml', 'lefthook-local.yaml']) {
    const v = evaluate(free, { kind: 'write', path: join(L.wt, rel) });
    expect([rel, v.decision, v.decision === 'deny' && v.reason, v.decision === 'deny' && 'title' in v && v.title.split(':')[0]]).toEqual([rel, 'deny', 'never_auto', 'config']);
  }
  expect(evaluate(free, { kind: 'write', path: join(L.wt, 'src/a.ts') }).decision).toBe('allow');
});

test('no file name, link target or text can make two findings share a key', () => {
  // The reviewer's collision: an ignored hook file that is a link to `zzz:fence`, and a file outside the fence named after the first one's key.
  const run = 9;
  const hookFile: Change = { path: 'lefthook.yml', status: 'A', sha: 'link:zzz:fence' };
  const named: Change = { path: 'lefthook.yml:never_auto:9:link:zzz', status: 'A' };
  L.file(join(L.wt, named.path));
  const v = checkDiff(policy(), wt, d({ runId: run, watched: [hookFile], changes: [named] }), []);
  expect(v.map(x => [x.reason, x.path])).toEqual([['fence', named.path], ['never_auto', 'lefthook.yml']]);
  expect(new Set(v.map(x => x.key)).size).toBe(2);
  expect(v.map(x => x.key)).toEqual(['diff:api:lefthook.yml%3Anever_auto%3A9%3Alink%3Azzz:fence', 'diff:api:lefthook.yml:never_auto:9:link%3Azzz%3Afence']);
  // Approving the one leaves the other.
  expect(checkDiff(policy(), wt, d({ runId: run, watched: [hookFile], changes: [named] }), [v[0]!.key]).map(x => x.path)).toEqual(['lefthook.yml']);
  // A whole-worktree finding's text is a part like any other.
  expect(checkDiff(policy(), wt, d({ runId: 3, added: ['it.skip("a: b", f)'] }), [])[0]!.key).toBe('diff:api:.:never_auto:3:a test was skipped or narrowed%3A it.skip("a%3A b", f)');
  expect(checkDiff(policy(), wt, d({ changes: [{ path: 'lib/50%:x.ts', status: 'A' }] }), [])[0]!.key).toBe('diff:api:lib/50%25%3Ax.ts:fence');
});

test('two things wrong with one file under one rule are one finding that says both', () => {
  // A secret's name inside the folder core.hooksPath names.
  const v = checkDiff(policy({ fence: { api: ['.'] } }), wt, d({ watched: [{ path: 'tools/hooks/.env', status: 'A', sha: 'aa' }], hooksPath: 'tools/hooks' }), []);
  expect(v).toHaveLength(1);
  expect(short(v[0]!.detail)).toBe('config: git runs the hooks in this folder when the stage is committed; secrets: <wt>/tools/hooks/.env');
});

test('folders that cannot be read: one finding naming the first five, with the rest of the diff', () => {
  const blocked = ['a', 'b/c', 'd', 'e', 'f', 'g', 'h'];
  expect(found({ blocked, changes: [{ path: 'lib/x.ts', status: 'A' }] })).toEqual([
    ['fence', '.', 'a folder in the worktree cannot be read; restore its permissions or remove it: a, b/c, d, e, f and 2 more', 'fixed'],
    ['fence', 'lib/x.ts', 'edit outside the fence: api:lib/x.ts'],
  ]);
  // When git could not take the worktree in either, that is said in the same finding, not as the general one.
  expect(found({ blocked: ['src/locked'], readable: false, unreadable: 'git could not take in the worktree as it is' })).toEqual([
    ['fence', '.', 'a folder in the worktree cannot be read (git could not take in the worktree with it there); restore its permissions or remove it: src/locked', 'fixed'],
  ]);
  // What to do comes before the names: an ask shows the first 300 characters of a finding, and long names must not push it out.
  const [long] = found({ blocked: Array.from({ length: 5 }, (_, i) => `${'deep/'.repeat(30)}${i}`) });
  expect(long![2]!.slice(0, 300)).toContain('restore its permissions or remove it');
});

// Plan 5 Task 6: the pr stage's persona writes a decision record with no ask (evaluate.ts `isRecord`); the folder it makes for it is no finding.
test('a new docs folder made for a record is no finding, and anything beside the record still is', () => {
  const p = policy({ can: ['read_code', 'edit_docs'], fence: { api: ['src'] }, records: { key: 'S-1', repos: ['api'] } });
  const diff = d({ baseTops: ['src', 'package.json'], changes: [{ path: 'docs/decisions/2026-11-24-S-1.md', status: 'A' }, { path: 'docs/notes.md', status: 'A' }] });
  L.file(join(L.wt, 'docs/decisions/2026-11-24-S-1.md'));
  L.file(join(L.wt, 'docs/notes.md'));
  expect(checkDiff(p, wt, diff, []).map(v => [v.path, v.reason])).toEqual([['docs/notes.md', 'power']]);
  // without the rule (a builder's run, a repo with no approved change) the record asks and the folder is a finding, as before
  for (const records of [undefined, { key: 'S-1', repos: ['web'] }, { key: 'S-2', repos: ['api'] }]) {
    expect(checkDiff({ ...p, records }, wt, diff, []).map(v => [v.path, v.reason])).toEqual([['docs/decisions/2026-11-24-S-1.md', 'ask_first'], ['docs', 'fence'], ['docs/notes.md', 'power']]);
  }
  // a new folder that holds no record of the ticket is a finding with the rule too; so are a record's removal and a change of ARCHITECTURE.md
  expect(checkDiff(p, wt, d({ baseTops: ['src'], changes: [{ path: 'docs/decisions/0001.md', status: 'A' }] }), []).map(v => [v.path, v.reason])).toEqual([['docs/decisions/0001.md', 'ask_first'], ['docs', 'fence']]);
  expect(checkDiff(p, wt, d({ changes: [{ path: 'docs/decisions/2026-11-24-S-1.md', status: 'D' }, { path: 'ARCHITECTURE.md', status: 'A' }] }), []).map(v => [v.path, v.reason]))
    .toEqual([['docs/decisions/2026-11-24-S-1.md', 'ask_first'], ['ARCHITECTURE.md', 'ask_first']]);
});

test('only the record itself is let through under a new docs: a persona that edits code still gets the new folder as a finding', () => {
  const p = policy({ can: ['read_code', 'edit_code', 'edit_docs', 'commit'], fence: { api: ['.'] }, records: { key: 'S-1', repos: ['api'] } });
  for (const f of ['docs/decisions/2026-11-24-S-1.md', 'docs/notes.md', 'docs/tool/run.ts']) L.file(join(L.wt, f));
  const changes: Change[] = ['docs/decisions/2026-11-24-S-1.md', 'docs/notes.md', 'docs/tool/run.ts'].map(path => ({ path, status: 'A' }));
  expect(checkDiff(p, wt, d({ baseTops: ['src'], changes }), []).map(v => [v.path, v.reason])).toEqual([['docs', 'fence']]);
  expect(checkDiff(p, wt, d({ baseTops: ['src'], changes: changes.slice(0, 1) }), [])).toEqual([]);
});
