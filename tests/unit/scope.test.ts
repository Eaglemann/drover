import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCOPE_LOST } from '../../src/engine/asks';
import { EngineError } from '../../src/engine/errors';
import { feedbackFile } from '../../src/engine/folder';
import { ticketDir } from '../../src/paths';
import { evaluate } from '../../src/policy/evaluate';
import { policyFor } from '../../src/policy/run-policy';
import { type Approved, importantText, merge, parseScope, readApproved, type Scope, scopeText, widen, widenProblem } from '../../src/policy/scope';
import type { Repo } from '../../src/store/repo';
import { Engine } from '../../src/engine/engine';
import { FakePr } from '../../src/pr/fake';
import { answer, atStage, checks, type FakeGit, liveRun, openAsk, runDirOf, started, teardown, writePrText } from './helpers';

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  teardown();
});

const ASK_FIRST: Record<string, string[]> = { // drover init's defaults
  data_model: ['**/migrations/**', '**/schema.*', '**/models/**', '**/entities/**'],
  dependencies: ['**/package.json', '**/Cargo.toml', '**/go.mod', '**/pyproject.toml'],
  contracts: ['**/openapi.*', '**/*.proto', '**/contracts/**'],
  infra: ['.github/**', '**/Dockerfile*', '**/infra/**', '**/auth/**'],
  architecture: ['ARCHITECTURE.md', 'docs/decisions/**', '.dependency-cruiser.*', '.importlinter'],
};
const ctx = { worktrees: { api: '/nonexistent/api', web: '/nonexistent/web' }, askFirst: ASK_FIRST };
const HEADING = 'Summary written by the agent:';
const SCOPE = {
  fence: { api: ['src/webhooks', 'package.json'] },
  important: [{ category: 'dependencies', repo: 'api', files: ['package.json'], why: 'adds a retry library' }],
};
/** SCOPE as parsed and kept: one entry per file. */
const CHANGE = { category: 'dependencies', repo: 'api', file: 'package.json', why: 'adds a retry library' };
const PARSED = { fence: SCOPE.fence, important: [CHANGE] };
const LATER = { category: 'infra', repo: 'web', file: 'Dockerfile', why: 'approved at the build diff check', approved: 'later' as const };
const SCOPE_TEXT = 'Important changes:\n- dependencies in api: adds a retry library\n    package.json\n\nScope fence:\n- api:\n    src/webhooks\n    package.json';
const BOTH_TEXT = 'Important changes:\n- dependencies in api: adds a retry library\n    package.json\n- infra in web: approved at the build diff check\n    Dockerfile';
const SHOWN = `${SCOPE_TEXT}\n\n${HEADING}\n`;
const SECRET = 'c0ffee'.repeat(10) + 'abcd';

const scopeFile = (repo: Repo) => join(runDirOf(liveRun(repo)), 'scope.json');
const heldPath = (run: { ticket: string; n: number; stageId: string }) => join(ticketDir(run.ticket), 'scopes', `${String(run.n).padStart(2, '0')}-${run.stageId}.json`);
const approvedAs = (scope: Scope): Approved => ({ widened: {}, declared: true, ...scope });
const refused = (e: unknown): string => {
  expect(e).toBeInstanceOf(EngineError);
  expect((e as EngineError).code).toBe('bad_scope');
  return (e as EngineError).message;
};
/** Nothing of SECRET in the store: logs, asks. */
const leaks = (repo: Repo, key: string): boolean => JSON.stringify([repo.logFor(key), repo.logFor(null), repo.asksForTicket(key)]).includes(SECRET.slice(0, 12));
/** No trace of a spec pass: no kept or approved scope, no ask, the run working. */
function nothingChanged(repo: Repo, key: string, runId: number): void {
  expect(repo.getRun(runId)!.state).toBe('working');
  expect(repo.getTicket(key)!.state).toBe('active');
  expect(repo.openAsks()).toEqual([]);
  expect(readApproved(key)).toBeNull();
  expect(existsSync(join(ticketDir(key), 'scopes'))).toBe(false);
}

// ---- parseScope ----

test('a valid scope parses and drops approved', () => {
  const s = parseScope(JSON.stringify({ ...SCOPE, important: [{ ...SCOPE.important[0], approved: 'spec' }] }), ctx);
  expect(s).toEqual(PARSED);
  expect(s.important[0]!.approved).toBeUndefined();
  const several = parseScope(JSON.stringify({ fence: { api: ['.'] }, important: [{ ...SCOPE.important[0], files: ['package.json', 'web/package.json', 'package.json'] }] }), ctx);
  expect(several.important.map(i => i.file)).toEqual(['package.json', 'web/package.json']); // one entry per file, each once
});

test('every problem is listed at once, by place, with nothing the file holds', () => { // Review Focus 4
  const bad = { fence: { api: ['/etc', '../x', ''], [`nope-${SECRET}`]: ['a'] }, important: [{ category: `vibes-${SECRET}`, repo: 'api', files: [], why: '' }] };
  try {
    parseScope(JSON.stringify(bad), ctx);
    throw new Error('should throw');
  } catch (e) {
    const text = refused(e);
    expect(text.split('; ').length).toBeGreaterThanOrEqual(7);
    expect(text).not.toContain(SECRET.slice(0, 12));
    expect(text).not.toContain('/etc');
    expect(text).toBe('scope.json: fence of api path 1 is not relative; fence of api path 2 has a .. segment; fence of api path 3 is empty; '
      + 'fence entry 2 is not a repo of this ticket (api, web); important 1: category must be one of data_model, dependencies, contracts, infra, architecture; '
      + 'important 1: files must list 1 to 50 paths; important 1: why must be one line of 1 to 200 characters');
  }
});

test.each([
  'not json', '[]', '{"fence": {}}', JSON.stringify({ fence: { api: Array(501).fill('a') }, important: [] }), 'x'.repeat(300_000),
  JSON.stringify({ fence: { api: Array(1200).fill('a'.repeat(250)) }, important: [] }), // 300 KiB of entries
  JSON.stringify({ fence: { api: ['~/x'] }, important: [] }),
  JSON.stringify({ fence: { api: ['a/../../x'] }, important: [] }),
  JSON.stringify({ fence: { api: ['a\0b'] }, important: [] }),
  JSON.stringify({ fence: { api: ['x'.repeat(301)] }, important: [] }),
  JSON.stringify({ fence: { api: ['a'] } }),
  JSON.stringify({ fence: { api: ['a'] }, important: Array(101).fill(SCOPE.important[0]) }),
  JSON.stringify({ fence: { api: ['a'] }, important: [{ ...SCOPE.important[0], repo: 'mobile' }] }),
  JSON.stringify({ fence: { api: ['a'] }, important: [{ ...SCOPE.important[0], why: 'one\nScope fence:\n- api: .' }] }), // no forged lines at the gate
  JSON.stringify({ fence: { api: ['a'] }, important: [{ ...SCOPE.important[0], files: Array(51).fill('package.json') }] }),
])('refused: %#', t => {
  expect(() => parseScope(t, ctx)).toThrow();
  try { parseScope(t, ctx); } catch (e) { refused(e); }
});

test('control and format characters are refused in paths and why: no bidi override, no zero-width space', () => { // review Minor 1
  const bad = { fence: { api: ['src/\u202Egnp.exe'] }, important: [{ ...SCOPE.important[0], why: 'adds\u200Ba library' }] };
  try {
    parseScope(JSON.stringify(bad), ctx);
    throw new Error('should throw');
  } catch (e) {
    expect(refused(e)).toBe('scope.json: fence of api path 1 holds a control character; important 1: why must be one line of 1 to 200 characters');
  }
  for (const c of ['\u2028', '\u2029', '\u2066', '\uFEFF']) expect(() => parseScope(JSON.stringify({ fence: { api: [`a${c}`] }, important: [] }), ctx)).toThrow();
});

test('an important change names files its own category matches, and no folder', () => { // review Important 4
  const wt = mkdtempSync(join(tmpdir(), 'drover-scope-wt-'));
  temps.push(wt);
  mkdirSync(join(wt, 'db', 'migrations', 'v1'), { recursive: true });
  const local = { ...ctx, worktrees: { api: wt, web: '/nonexistent/web' } };
  const one = (category: string, files: string[]) => JSON.stringify({ fence: { api: ['src'] }, important: [{ category, repo: 'api', files, why: 'w' }] });
  expect(parseScope(one('data_model', ['db/migrations/v1/001.sql']), local).important[0]!.file).toBe('db/migrations/v1/001.sql');
  expect(parseScope(one('dependencies', ['package.json', 'web/package.json']), local).important).toHaveLength(2); // one entry per file
  const cases: [string, string[]][] = [
    ['dependencies', ['src']], // a folder that matches no dependencies pattern: it would approve every ask-first file under it
    ['dependencies', ['package.json', 'db/schema.sql']], // a data_model file under dependencies
    ['data_model', ['db/migrations/v1']], // matches, but is a folder
    ['data_model', ['db/migrations/new/']],
    ['data_model', ['db/migrations/./x.sql']],
  ];
  for (const [category, files] of cases) {
    try {
      parseScope(one(category, files), local);
      throw new Error(`should throw: ${files}`);
    } catch (e) {
      expect(refused(e)).toBe(`scope.json: important 1: each file must be a file, not a folder, that a ${category} pattern of ask_first matches`);
    }
  }
});

test('scopeText: important changes first, or none, then the fence per repo', () => {
  expect(scopeText(PARSED)).toBe(SCOPE_TEXT);
  expect(scopeText({ fence: { api: ['.'], web: ['src'] }, important: [] })).toBe('Important changes:\n- none\n\nScope fence:\n- api:\n    .\n- web:\n    src');
});

test('a path holding ", " or ": " stays one entry at the gate: one path per line', () => { // re-review: ambiguous gate text
  const s = parseScope(JSON.stringify({ fence: { api: ['src, lib', 'a: b'] }, important: [{ category: 'dependencies', repo: 'api', files: ['x, y/package.json'], why: 'a: b, c' }] }), ctx);
  expect(scopeText(s)).toBe('Important changes:\n- dependencies in api: a: b, c\n    x, y/package.json\n\nScope fence:\n- api:\n    src, lib\n    a: b');
  for (const p of [' src', 'src ', `x/${HEADING}`]) expect(() => parseScope(JSON.stringify({ fence: { api: [p] }, important: [] }), ctx)).toThrow();
});

// ---- the spec stage ----

test('spec pass without scope.json is refused and changes nothing', async () => {
  const { engine, repo } = await atStage('S-1', 'spec');
  rmSync(scopeFile(repo));
  await expect(engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'x' }))
    .rejects.toMatchObject({ code: 'bad_scope', message: 'the spec stage must write scope.json in its run directory' });
  nothingChanged(repo, 'S-1', liveRun(repo).id);
});

test('a hostile scope.json refuses the done with every problem listed, and nothing changes', async () => { // Review Focus 4
  const { engine, repo } = await atStage('S-1', 'spec');
  writeFileSync(scopeFile(repo), JSON.stringify({ fence: { api: ['/etc', '../x'], nope: ['a'] }, important: [{ category: 'vibes', repo: 'api', files: ['a'], why: 'w' }] }));
  const run = liveRun(repo);
  try {
    await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'x' });
    throw new Error('should throw');
  } catch (e) {
    expect(refused(e).split('; ')).toHaveLength(4);
  }
  nothingChanged(repo, 'S-1', run.id);
  expect(existsSync(join(ticketDir('S-1'), 'results'))).toBe(true); // intake's, from before
  expect(readdirSync(join(ticketDir('S-1'), 'results'))).toEqual(['01-intake.json']);
});

test('a reject from spec needs no scope', async () => {
  const { engine, repo } = await atStage('S-1', 'spec');
  rmSync(scopeFile(repo));
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, { status: 'reject', summary: 'unclear' });
  expect(repo.getRun(run.id)!.state).toBe('rejected');
});

const plant: [string, (file: string) => void][] = [
  ['a link to a file holding a secret', file => {
    const dir = mkdtempSync(join(tmpdir(), 'drover-scope-'));
    temps.push(dir);
    const secret = join(dir, 'human.key');
    writeFileSync(secret, JSON.stringify({ fence: { [SECRET]: ['a'] }, important: [] }));
    symlinkSync(secret, file);
  }],
  ['a FIFO', file => void Bun.spawnSync(['mkfifo', file])],
];

test.each(plant)('a scope.json that is %s is refused at once, with nothing of the file in the answer, and the run works on', async (_, put) => {
  const { engine, repo } = await atStage('S-1', 'spec');
  rmSync(scopeFile(repo));
  put(scopeFile(repo));
  const run = liveRun(repo);
  const before = Date.now();
  await expect(engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'x' }))
    .rejects.toMatchObject({ code: 'bad_scope', message: 'scope.json in the run directory must be a regular file of at most 256 KiB' });
  expect(Date.now() - before).toBeLessThan(1000); // a FIFO is not waited on
  nothingChanged(repo, 'S-1', run.id);
  expect(leaks(repo, 'S-1')).toBe(false);
});

test('the gate shows the scope first and approving stores it', async () => {
  const { engine, repo } = await atStage('S-1', 'spec');
  writeFileSync(scopeFile(repo), JSON.stringify(SCOPE));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'spec written' });
  expect(openAsk(repo, 'S-1')).toMatchObject({ kind: 'gate', title: 'spec ready', body: `${SHOWN}spec written` });
  expect(readApproved('S-1')).toBeNull(); // not before the human approves
  await answer(engine, repo, 'S-1', 'approve');
  expect(readApproved('S-1')).toEqual(approvedAs({ fence: SCOPE.fence, important: [{ ...CHANGE, approved: 'spec' }] }));
  expect(repo.getTicket('S-1')!.stageId).toBe('build');
});

test('a second done while the spec gate is open is refused and leaves the kept copy as it was', async () => { // review Minor 3
  const { engine, repo } = await atStage('S-1', 'spec');
  writeFileSync(scopeFile(repo), JSON.stringify(SCOPE));
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'spec written' });
  const kept = readFileSync(heldPath(run), 'utf8');
  writeFileSync(join(runDirOf(run), 'scope.json'), JSON.stringify({ fence: { api: ['.'], web: ['.'] }, important: [] }));
  await expect(engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'wider' })).rejects.toMatchObject({ code: 'no_active_run' });
  expect(readFileSync(heldPath(run), 'utf8')).toBe(kept);
  expect(openAsk(repo, 'S-1').body).toBe(`${SHOWN}spec written`);
});

test('a run directory swapped for a link to a folder holding a valid scope.json is refused', async () => { // review Important 2
  const { engine, repo } = await atStage('S-1', 'spec');
  const run = liveRun(repo);
  const elsewhere = mkdtempSync(join(tmpdir(), 'drover-scope-'));
  temps.push(elsewhere);
  writeFileSync(join(elsewhere, 'scope.json'), JSON.stringify(SCOPE));
  const dir = runDirOf(run);
  renameSync(dir, `${dir}.moved`);
  symlinkSync(elsewhere, dir);
  await expect(engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'x' }))
    .rejects.toMatchObject({ code: 'bad_scope', message: 'scope.json in the run directory must be a regular file of at most 256 KiB' });
  nothingChanged(repo, 'S-1', run.id);
});

test('a fence or important change for a repo intake did not keep is refused: no line at the gate grants nothing', async () => { // review Minor 4
  const env = await started('S-1');
  writeFileSync(join(runDirOf(liveRun(env.repo)), 'repos.json'), '["api"]');
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'ok' });
  await env.engine.idle();
  writeFileSync(scopeFile(env.repo), JSON.stringify({ fence: { api: ['src'], web: ['app'] }, important: [{ ...SCOPE.important[0], repo: 'web' }] }));
  await expect(env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'x' })).rejects.toMatchObject({
    code: 'bad_scope', message: 'scope.json: fence entry 2 is not a repo of this ticket (api); important 1: repo must be one of api',
  });
});

test('a scope edited after the gate was raised is not what gets approved', async () => {
  const { engine, repo } = await atStage('S-1', 'spec');
  writeFileSync(scopeFile(repo), JSON.stringify(SCOPE));
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'spec written' });
  writeFileSync(join(runDirOf(run), 'scope.json'), JSON.stringify({ fence: { api: ['.'], web: ['.'] }, important: [] }));
  await answer(engine, repo, 'S-1', 'approve');
  expect(readApproved('S-1')!.fence).toEqual(SCOPE.fence);
});

test('a spec rejected at its gate and passed again is approved as passed the second time', async () => {
  const { engine, repo } = await atStage('S-1', 'spec');
  writeFileSync(scopeFile(repo), JSON.stringify(SCOPE));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'one' });
  await answer(engine, repo, 'S-1', 'reject', 'narrower');
  writeFileSync(scopeFile(repo), JSON.stringify({ fence: { api: ['src/webhooks'] }, important: [] }));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'two' });
  expect(openAsk(repo, 'S-1').body).toBe(`Important changes:\n- none\n\nScope fence:\n- api:\n    src/webhooks\n\n${HEADING}\ntwo`); // nothing was approved the first time
  await answer(engine, repo, 'S-1', 'approve');
  expect(readApproved('S-1')).toEqual(approvedAs({ fence: { api: ['src/webhooks'] }, important: [] }));
});

test('without a gate the fence is written at the pass and no important change is approved', async () => {
  const stages = [
    { id: 'spec', owner: 'planner', prompt: 'prompts/spec.md' },
    { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' },
  ];
  const { engine, repo } = await started('S-1', { stages });
  writeFileSync(scopeFile(repo), JSON.stringify(SCOPE));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ok' });
  await engine.idle();
  expect(readApproved('S-1')).toEqual(approvedAs(PARSED));
  const policy = policyFor({ repo }, repo.getTicket('S-1')!, liveRun(repo), false);
  expect(policy.fence).toEqual(SCOPE.fence);
  expect(policy.approved).toEqual([]);
  expect(evaluate(policy, { kind: 'write', path: join(policy.worktrees[0]!.path, 'package.json') })).toMatchObject({ decision: 'deny', reason: 'ask_first' });
});

// ---- the policy and widening ----

test('policyFor without an approved scope fences the worktrees', async () => {
  const { repo } = await atStage('S-1', 'build');
  rmSync(join(ticketDir('S-1'), 'scope.json'));
  const run = liveRun(repo);
  const policy = policyFor({ repo }, repo.getTicket('S-1')!, run, false);
  const wts = repo.worktreesFor('S-1');
  const api = wts.find(w => w.repo === 'api')!.path;
  expect(policy).toMatchObject({
    agent: 'fake', can: ['read_code', 'edit_code', 'run_tests', 'commit'], cwd: api, fence: { api: ['.'], web: ['.'] }, approved: [], grants: [],
    ticketDir: ticketDir('S-1'), runDir: runDirOf(run), overBudget: false,
  });
  expect(policy.worktrees.map(w => w.repo)).toEqual(['api', 'web']);
});

test('policyFor takes the approved scope, one approved entry per file, and the run\'s granted grants only', async () => {
  const { engine, repo } = await atStage('S-1', 'spec');
  writeFileSync(scopeFile(repo), JSON.stringify(SCOPE));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ok' });
  await answer(engine, repo, 'S-1', 'approve');
  const run = liveRun(repo);
  for (const [key, state] of [['k-granted', 'granted'], ['k-pending', 'pending'], ['k-used', 'used']] as const) {
    repo.insertGrant({ ticket: 'S-1', runId: run.id, kind: 'once', key, detail: '', state, askId: null });
  }
  const policy = policyFor({ repo }, repo.getTicket('S-1')!, run, true);
  expect(policy).toMatchObject({ fence: SCOPE.fence, approved: [{ repo: 'api', path: 'package.json' }], grants: ['k-granted'], overBudget: true });
});

test('widen adds to the fence and records a later approval', async () => {
  const { engine, repo } = await atStage('S-1', 'spec');
  writeFileSync(scopeFile(repo), JSON.stringify(SCOPE));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ok' });
  await answer(engine, repo, 'S-1', 'approve');
  widen({ repo }, 'S-1', { repo: 'api', path: 'lib/a.ts' });
  widen({ repo }, 'S-1', { repo: 'api', path: 'lib/a.ts' }); // once is enough
  widen({ repo }, 'S-1', { repo: 'web', path: 'Dockerfile', category: 'infra', why: 'approved at the build diff check' });
  expect(readApproved('S-1')).toEqual({
    fence: { api: ['src/webhooks', 'package.json', 'lib/a.ts'], web: ['Dockerfile'] },
    important: [
      { ...CHANGE, approved: 'spec' },
      LATER,
    ],
    widened: { api: ['lib/a.ts'], web: ['Dockerfile'] }, declared: true,
  });
  expect(policyFor({ repo }, repo.getTicket('S-1')!, liveRun(repo), false).approved)
    .toEqual([{ repo: 'api', path: 'package.json' }, { repo: 'web', path: 'Dockerfile' }]);
});

test('widen on a ticket without scope.json keeps the whole repos', async () => {
  const stages = [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }];
  const { repo } = await started('S-1', { stages }); // no spec stage
  expect(readApproved('S-1')).toBeNull();
  widen({ repo }, 'S-1', { repo: 'api', path: 'newpkg' });
  expect(readApproved('S-1')).toEqual({ fence: { api: ['.', 'newpkg'], web: ['.'] }, important: [], widened: { api: ['newpkg'] }, declared: false });
  const policy = policyFor({ repo }, repo.getTicket('S-1')!, liveRun(repo), false);
  const path = (r: string) => policy.worktrees.find(w => w.repo === r)!.path;
  mkdirSync(join(path('api'), 'src')); // a folder that exists: not a new top-level one
  expect(evaluate(policy, { kind: 'write', path: join(path('api'), 'src', 'a.ts') })).toEqual({ decision: 'allow' });
  expect(evaluate(policy, { kind: 'write', path: join(path('web'), 'x.ts') })).toEqual({ decision: 'allow' });
  expect(evaluate(policy, { kind: 'write', path: join(path('api'), 'newpkg', 'index.ts') })).toEqual({ decision: 'allow' });
});

// ---- the PR gate ----

/** What the pr gate shows after the important changes: where each branch goes (the fake remote has no origin), the title, the fake agent's text. */
const PR_TEXT = 'api: no remote named origin; nothing is pushed\nweb: no remote named origin; nothing is pushed\nTitle: S-1: Ticket S-1\n| fake pull request text';

/** Passes each stage after spec as atStage does, until the ticket waits at the pr gate. */
async function toPrGate(env: Awaited<ReturnType<typeof atStage>>): Promise<void> {
  const { engine, repo } = env;
  while (!(repo.getTicket('S-1')!.stageId === 'pr' && repo.getTicket('S-1')!.state === 'waiting_human')) {
    if (repo.getTicket('S-1')!.state === 'waiting_human') await answer(engine, repo, 'S-1', openAsk(repo, 'S-1').type === 'task' ? 'pass' : 'approve');
    else {
      if (liveRun(repo).stageId === 'pr') writePrText(liveRun(repo));
      await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ready for review' });
      await engine.idle();
    }
  }
}

// The fixture's planner, who owns pr, holds edit_docs, and the fake git's trees hold neither ARCHITECTURE.md nor docs/decisions: the gate says no record is needed (records.ts).
const NO_RECORDS = (...repos: string[]): string => `Decision records: ${repos.map(r => `${r}: no ARCHITECTURE.md and no docs/decisions, so none (drover project onboard)`).join('; ')}`;

test('the pr gate lists approved important changes', async () => {
  const env = await atStage('S-1', 'spec');
  const { engine, repo } = env;
  writeFileSync(scopeFile(repo), JSON.stringify(SCOPE));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ok' });
  await answer(engine, repo, 'S-1', 'approve');
  widen({ repo }, 'S-1', { repo: 'web', path: 'Dockerfile', category: 'infra', why: 'approved at the build diff check' });
  await toPrGate(env);
  expect(openAsk(repo, 'S-1')).toMatchObject({
    kind: 'gate', title: 'pr ready',
    body: `${BOTH_TEXT}\n\n${NO_RECORDS('api', 'web')}\n\n${PR_TEXT}\n\n${HEADING}\nready for review`,
  });
});

test('the pr gate says none when nothing was approved', async () => {
  const env = await atStage('S-1', 'build'); // its spec had the default scope: no important change
  await toPrGate(env);
  expect(openAsk(env.repo, 'S-1').body).toBe(`Important changes:\n- none\n\n${PR_TEXT}\n\n${HEADING}\nready for review`);
});

// ---- a later spec keeps what was approved (review Important 5) ----

const REVIEW_BACK_TO_SPEC = {
  stages: [
    { id: 'intake', owner: 'planner', prompt: 'prompts/intake.md' },
    { id: 'spec', owner: 'planner', prompt: 'prompts/spec.md', gate: 'human' },
    { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', check: { api: 'true', web: 'true' } },
    { id: 'review', owner: 'skeptic', prompt: 'prompts/review.md', on_reject: 'spec' },
    { id: 'pr', owner: 'planner', prompt: 'prompts/pr.md', gate: 'human' },
  ],
};

test('a spec passed again keeps every approval of the ticket: shown under its own heading, approved, listed at the PR gate', async () => {
  const env = await atStage('S-1', 'spec', undefined, REVIEW_BACK_TO_SPEC);
  const { engine, repo } = env;
  writeFileSync(scopeFile(repo), JSON.stringify(SCOPE));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'one' });
  await answer(engine, repo, 'S-1', 'approve');
  widen({ repo }, 'S-1', { repo: 'api', path: 'lib/a.ts' }); // mid-build
  widen({ repo }, 'S-1', { repo: 'web', path: 'Dockerfile', category: 'infra', why: 'approved at the build diff check' });
  const approved = readApproved('S-1');
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'built' });
  await engine.idle();
  expect(liveRun(repo).stageId).toBe('review');
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'reject', summary: 'the spec is too wide' });
  await engine.idle();
  expect(liveRun(repo).stageId).toBe('spec');
  expect(readApproved('S-1')).toEqual(approved); // a reject drops nothing
  writeFileSync(scopeFile(repo), JSON.stringify({ fence: { api: ['src/webhooks'] }, important: [] })); // narrower
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'narrower' });
  expect(openAsk(repo, 'S-1').body).toBe([
    'Important changes:\n- none\n\nScope fence:\n- api:\n    src/webhooks',
    `Approved earlier, kept:\n${BOTH_TEXT}`,
    'Scope fence:\n- api:\n    src/webhooks\n    package.json\n- api, widened during the ticket:\n    lib/a.ts\n- web, widened during the ticket:\n    Dockerfile',
    `${HEADING}\nnarrower`,
  ].join('\n\n'));
  await answer(engine, repo, 'S-1', 'approve');
  expect(readApproved('S-1')).toEqual({
    fence: { api: ['src/webhooks', 'package.json', 'lib/a.ts'], web: ['Dockerfile'] },
    important: [
      { ...CHANGE, approved: 'spec' },
      LATER,
    ],
    widened: { api: ['lib/a.ts'], web: ['Dockerfile'] }, declared: true,
  });
  await toPrGate(env);
  expect(openAsk(repo, 'S-1').body).toBe(
    `${BOTH_TEXT}\n\n${NO_RECORDS('api', 'web')}\n\n${PR_TEXT}\n\n${HEADING}\nready for review`);
});

test('a spec after widening with no spec before keeps the widened paths only, not the default whole repos', async () => {
  const stages = [
    { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' },
    { id: 'spec', owner: 'planner', prompt: 'prompts/spec.md', gate: 'human' },
  ];
  const { engine, repo } = await started('S-1', { stages });
  widen({ repo }, 'S-1', { repo: 'api', path: 'lib/x.ts' });
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'built' });
  await engine.idle();
  writeFileSync(scopeFile(repo), JSON.stringify(SCOPE));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'spec' });
  expect(openAsk(repo, 'S-1').body).toBe(`${SCOPE_TEXT}\n\nApproved earlier, kept:\nImportant changes:\n- none\n\nScope fence:\n- api, widened during the ticket:\n    lib/x.ts\n\n${HEADING}\nspec`);
  await answer(engine, repo, 'S-1', 'approve');
  expect(readApproved('S-1')).toMatchObject({ fence: { api: ['src/webhooks', 'package.json', 'lib/x.ts'] }, declared: true });
});

// ---- a spec gate with no kept scope (review Important 5) ----

test('approving a spec gate whose scope was not kept runs the spec again, told why, the approve applied once', async () => {
  const { engine, repo, herdr } = await atStage('S-1', 'spec');
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'spec written' });
  rmSync(heldPath(run)); // a store from before scopes were kept, or a lost file
  const ask = openAsk(repo, 'S-1');
  await answer(engine, repo, 'S-1', 'approve'); // does not throw
  expect(repo.getRun(run.id)!.state).toBe('interrupted');
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'spec' });
  const again = liveRun(repo);
  expect(again).toMatchObject({ stageId: 'spec', n: run.n + 1, state: 'working' });
  expect(readFileSync(feedbackFile('S-1', again.n, 'spec'), 'utf8')).toBe(`${SCOPE_LOST}\n`);
  expect(repo.logFor('S-1').filter(e => e.action === 'ask.apply' && e.reason === String(ask.id))).toHaveLength(1);
  expect(repo.getAsk(ask.id)!.appliedAt).not.toBeNull();
  expect(herdr.calls).toContainEqual({ method: 'closePane', args: [run.paneId] });
  expect(readApproved('S-1')).toBeNull();
});

// ---- fix round 2 (re-review) ----

test('an approval given after the spec gate was raised survives its approve, and the PR gate lists it', async () => {
  const env = await atStage('S-1', 'spec');
  const { engine, repo } = env;
  writeFileSync(scopeFile(repo), JSON.stringify(SCOPE));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ok' });
  // As Task 12's diff check will: an approval recorded while the spec waits at its gate.
  widen({ repo }, 'S-1', { repo: 'api', path: 'docs/notes.md' });
  widen({ repo }, 'S-1', { repo: 'web', path: 'Dockerfile', category: 'infra', why: 'approved at the build diff check' });
  await answer(engine, repo, 'S-1', 'approve');
  expect(readApproved('S-1')).toEqual({
    fence: { api: ['src/webhooks', 'package.json', 'docs/notes.md'], web: ['Dockerfile'] },
    important: [{ ...CHANGE, approved: 'spec' }, LATER],
    widened: { api: ['docs/notes.md'], web: ['Dockerfile'] }, declared: true,
  });
  await toPrGate(env);
  expect(openAsk(repo, 'S-1').body).toBe(`${BOTH_TEXT}\n\n${NO_RECORDS('api', 'web')}\n\n${PR_TEXT}\n\n${HEADING}\nready for review`);
});

test('a change a later spec declares again is listed, kept and approved once', async () => {
  const env = await atStage('S-1', 'spec', undefined, REVIEW_BACK_TO_SPEC);
  const { engine, repo } = env;
  writeFileSync(scopeFile(repo), JSON.stringify(SCOPE));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'one' });
  await answer(engine, repo, 'S-1', 'approve');
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'built' });
  await engine.idle();
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'reject', summary: 'again' });
  await engine.idle();
  writeFileSync(scopeFile(repo), JSON.stringify(SCOPE)); // declares the same change again
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'two' });
  const body = openAsk(repo, 'S-1').body;
  expect(body.split('\n').filter(l => l === '    package.json')).toHaveLength(3); // the new fence, the kept change, the kept fence: not a second change
  expect(body.startsWith('Important changes:\n- none\n\nScope fence:')).toBe(true);
  await answer(engine, repo, 'S-1', 'approve');
  expect(readApproved('S-1')!.important).toEqual([{ ...CHANGE, approved: 'spec' }]);
  await toPrGate(env);
  expect(openAsk(repo, 'S-1').body).toBe(`Important changes:\n- dependencies in api: adds a retry library\n    package.json\n\n${NO_RECORDS('api')}\n\n${PR_TEXT}\n\n${HEADING}\nready for review`);
});

test('widen checks its path and why as parseScope does, and writes nothing when it refuses', async () => {
  const { repo } = await atStage('S-1', 'build');
  const before = readApproved('S-1');
  const refusedWiden = (add: { repo: string; path: string; category?: string; why?: string }) => {
    try {
      widen({ repo }, 'S-1', add);
      throw new Error('should throw');
    } catch (e) {
      expect(e).toBeInstanceOf(EngineError);
      expect((e as EngineError).code).toBe('bad_widen');
    }
  };
  for (const path of ['a\nb', '/etc/x', '../x', 'a/../../b', '~/x', 'a‮b', ` ${HEADING}`]) refusedWiden({ repo: 'api', path });
  for (const why of ['one\nScope fence:', 'adds‮a library', HEADING, `ok ${HEADING}`, '']) refusedWiden({ repo: 'api', path: 'Dockerfile', category: 'infra', why });
  expect(readApproved('S-1')).toEqual(before);
});

test('an important change naming a folder that does not exist yet approves nothing under it once it does', async () => { // round-1 concern 1
  const env = await atStage('S-1', 'spec');
  const { engine, repo } = env;
  writeFileSync(scopeFile(repo), JSON.stringify({ fence: { api: ['db'] }, important: [{ category: 'data_model', repo: 'api', files: ['db/migrations/new'], why: 'adds a table' }] }));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ok' });
  await answer(engine, repo, 'S-1', 'approve');
  const policy = policyFor({ repo }, repo.getTicket('S-1')!, liveRun(repo), false);
  const api = policy.worktrees.find(w => w.repo === 'api')!.path;
  mkdirSync(join(api, 'db', 'migrations', 'new'), { recursive: true });
  for (const f of ['001.sql', 'package.json', 'Dockerfile']) {
    expect(evaluate(policy, { kind: 'write', path: join(api, 'db', 'migrations', 'new', f) })).toMatchObject({ decision: 'deny', reason: 'ask_first' });
  }
});

// ---- scope files of earlier versions ----

/** As the first version kept an important change: one entry for several `files`; here the same change also twice. */
const OLD = { category: 'dependencies', repo: 'api', files: ['package.json', 'web/package.json'], why: 'adds a retry library' };

test('an old-shape <ticket>/scope.json reads as one entry per file, each change once', async () => {
  const { repo } = await atStage('S-1', 'build');
  writeFileSync(join(ticketDir('S-1'), 'scope.json'), JSON.stringify({
    fence: { api: ['src'] },
    important: [{ ...OLD, approved: 'spec' }, { ...OLD, files: ['package.json'] }, { ...OLD, approved: 'spec' }, { ...CHANGE, file: 'go.mod' }, { ...CHANGE, file: 'go.mod', approved: 'later' }],
  }));
  expect(readApproved('S-1')).toEqual({
    fence: { api: ['src'] }, widened: {}, declared: true,
    important: [
      { ...CHANGE, approved: 'spec' }, { ...CHANGE, file: 'web/package.json', approved: 'spec' }, // the approved copy is the one kept
      { ...CHANGE, file: 'go.mod', approved: 'later' },
    ],
  });
  expect(policyFor({ repo }, repo.getTicket('S-1')!, liveRun(repo), false).approved)
    .toEqual([{ repo: 'api', path: 'package.json' }, { repo: 'api', path: 'web/package.json' }, { repo: 'api', path: 'go.mod' }]);
  widen({ repo }, 'S-1', { repo: 'api', path: 'lib' }); // written back in the new shape
  expect(JSON.parse(readFileSync(join(ticketDir('S-1'), 'scope.json'), 'utf8')).important).toHaveLength(3);
});

test.each(['the scope alone', 'scope and kept'])('an old-shape kept scope copy (%s) is shown and approved as one entry per file, each change once', async shape => {
  const { engine, repo } = await atStage('S-1', 'spec');
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'ok' });
  const scope = { fence: { api: ['src'] }, important: [OLD, { ...OLD, files: ['package.json'] }] };
  const kept = { fence: { api: ['lib'] }, important: [{ ...OLD, files: ['go.mod', 'go.mod'], approved: 'later' }], widened: {}, declared: true };
  writeFileSync(heldPath(run), JSON.stringify(shape === 'the scope alone' ? scope : { scope, kept }));
  await answer(engine, repo, 'S-1', 'approve');
  expect(readApproved('S-1')).toEqual({
    fence: { api: shape === 'the scope alone' ? ['src'] : ['src', 'lib'] }, widened: {}, declared: true,
    important: [
      { ...CHANGE, approved: 'spec' }, { ...CHANGE, file: 'web/package.json', approved: 'spec' },
      ...(shape === 'the scope alone' ? [] : [{ ...CHANGE, file: 'go.mod', approved: 'later' as const }]),
    ],
  });
});

// Acceptance criteria (Task A2): the spec stage may list them in its scope; they are shown at the gate and kept with the approved scope.
const c = (id: string) => ({ id, text: 'the total adds tax' });

test('criteria in scope.json are parsed, shown at the spec gate and kept when approved', async () => {
  // scope.json { fence, important: [], criteria: [{ id: 'AC-1', text: 'the total adds tax' }] }
  const { engine, repo } = await atStage('S-1', 'spec');
  writeFileSync(scopeFile(repo), JSON.stringify({ fence: { api: ['.'] }, important: [], criteria: [{ id: 'AC-1', text: 'the total adds tax', more: 'dropped' }, { id: 'b_2', text: 'x'.repeat(500) }] }));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'spec written' });
  expect(openAsk(repo, 'S-1').body).toContain('Acceptance criteria:\nAC-1: the total adds tax');
  expect(openAsk(repo, 'S-1').body).toBe(`Important changes:\n- none\n\nScope fence:\n- api:\n    .\n\nAcceptance criteria:\nAC-1: the total adds tax\nb_2: ${'x'.repeat(500)}\n\n${HEADING}\nspec written`);
  await answer(engine, repo, 'S-1', 'approve'); expect(readApproved('S-1')!.criteria).toEqual([{ id: 'AC-1', text: 'the total adds tax' }, { id: 'b_2', text: 'x'.repeat(500) }]);
  widen({ repo }, 'S-1', { repo: 'api', path: 'lib' }); // a later approval keeps the list
  expect(readApproved('S-1')!.criteria).toHaveLength(2);
});

test('a scope without criteria parses as before, and the gate shows no criteria heading', () => {
  expect(parseScope(JSON.stringify(SCOPE), ctx)).toEqual(PARSED);
  expect('criteria' in parseScope(JSON.stringify(SCOPE), ctx)).toBe(false);
  expect(scopeText(PARSED)).not.toContain('Acceptance criteria');
  expect(parseScope(JSON.stringify({ ...SCOPE, criteria: [c('AC-1')] }), ctx)).toEqual({ ...PARSED, criteria: [c('AC-1')] });
  expect(scopeText({ ...PARSED, criteria: [c('AC-1'), c('AC-2')] })).toBe(`${SCOPE_TEXT}\n\nAcceptance criteria:\nAC-1: the total adds tax\nAC-2: the total adds tax`);
  expect(parseScope(JSON.stringify({ ...SCOPE, criteria: Array.from({ length: 200 }, (_, i) => c(`AC-${i}`)) }), ctx).criteria).toHaveLength(200);
});

test.each([['an id twice', [c('AC-1'), c('AC-1')]], ['a bad id', [c('a b')]], ['an empty text', [{ id: 'AC-1', text: '' }]], ['201 entries', Array.from({ length: 201 }, (_, i) => c(`AC-${i}`))],
  ['a control character', [{ id: 'AC-1', text: 'a\u001bb' }]],
  ['an id of 33 characters', [c('a'.repeat(33))]], ['an id that starts with a dash', [c('-a')]], ['a text of 501 characters', [{ id: 'AC-1', text: 'x'.repeat(501) }]], ['a line feed', [{ id: 'AC-1', text: 'a\nb' }]],
  ['a bidi override', [{ id: 'AC-1', text: 'a‮b' }]], ['the gate\'s summary heading', [{ id: 'AC-1', text: `x ${HEADING}` }]], ['no list', { id: 'AC-1', text: 'x' }], ['an entry that is no object', ['AC-1']],
  ['an id that is no string', [{ id: 1, text: 'x' }]], ['no text', [{ id: 'AC-1' }]],
])('criteria with %s are bad_scope', (_name, criteria) => {
  expect(() => parseScope(JSON.stringify({ fence: { api: ['.'] }, important: [], criteria }), ctx)).toThrow(expect.objectContaining({ code: 'bad_scope' }));
  let thrown: unknown;
  try { parseScope(JSON.stringify({ fence: { api: ['.'] }, important: [], criteria: [{ id: SECRET, text: SECRET }, { id: SECRET, text: SECRET }] }), ctx); } catch (e) { thrown = e; }
  expect(refused(thrown)).toBe('scope.json: criteria must be a list of at most 200 entries {"id", "text"}: each id 1 to 32 letters, digits, _ or -, starting with a letter or digit, and none twice; each text one line of 1 to 500 characters');
});

test('a later spec\'s list replaces the one approved before', async () => {
  const { engine, repo } = await atStage('S-1', 'spec');
  writeFileSync(scopeFile(repo), JSON.stringify({ fence: { api: ['.'] }, important: [], criteria: [c('AC-1')] }));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'one' });
  await answer(engine, repo, 'S-1', 'approve');
  await engine.moveTicket('S-1', 'spec');
  writeFileSync(scopeFile(repo), JSON.stringify({ fence: { api: ['.'] }, important: [], criteria: [c('AC-7'), c('AC-8')] }));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'two' });
  expect(readApproved('S-1')!.criteria).toEqual([c('AC-1')]); // not before the human approves
  await answer(engine, repo, 'S-1', 'approve');
  expect(readApproved('S-1')!.criteria).toEqual([c('AC-7'), c('AC-8')]);
});

// ---- the reason of an approval ----

/** S-1 at its spec gate, the spec declaring `important`; `overrides` as `atStage` takes them. */
async function atSpecGate(important: unknown[], overrides: Record<string, unknown> = {}) {
  const env = await atStage('S-1', 'spec', undefined, overrides);
  writeFileSync(join(runDirOf(liveRun(env.repo)), 'scope.json'), JSON.stringify({ fence: { api: ['.'], web: ['.'] }, important }));
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'ok' });
  await env.engine.idle();
  return { ...env, gate: openAsk(env.repo, 'S-1') };
}
const DECLARED = [{ category: 'dependencies', repo: 'api', files: ['package.json', 'sub/package.json'], why: 'adds a retry library' }];

test('an approval\'s reason is kept on the change it approved', async () => {
  const env = await atSpecGate(DECLARED);
  await env.engine.answerAsk(env.gate.id, { answer: 'approve', why: ' as\ndiscussed ' });
  await env.engine.idle();
  expect(readApproved('S-1')!.important).toEqual([
    { category: 'dependencies', repo: 'api', file: 'package.json', why: 'adds a retry library', approved: 'spec', reason: 'as discussed' },
    { category: 'dependencies', repo: 'api', file: 'sub/package.json', why: 'adds a retry library', approved: 'spec', reason: 'as discussed' },
  ]);
  // An ask-first edit the hook denied (its grant, as daemon/agents.ts records it), approved with a reason of its own.
  const run = liveRun(env.repo);
  env.repo.insertGrant({
    ticket: 'S-1', runId: run.id, kind: 'file', key: 'file:api:Dockerfile', detail: JSON.stringify({ repo: 'api', path: 'Dockerfile', category: 'infra' }), state: 'pending', askId: null,
  });
  await env.engine.raiseAsk({ runId: run.id }, { type: 'approve', title: 'infra: Dockerfile', body: 'need it' }); // the agent asks, as the hook told it to
  await env.engine.answerAsk(openAsk(env.repo, 'S-1').id, { answer: 'approve', why: 'needed for the tax lib' });
  await env.engine.idle();
  const important = readApproved('S-1')!.important;
  expect(important.find(i => i.file === 'Dockerfile')).toEqual({ category: 'infra', repo: 'api', file: 'Dockerfile', why: 'infra: Dockerfile', approved: 'later', reason: 'needed for the tax lib' });
  expect(important.find(i => i.file === 'package.json')).toMatchObject({ approved: 'spec', reason: 'as discussed' }); // the earlier approval keeps its own
  expect(importantText(important)).toContain('- infra in api (your reason: needed for the tax lib): infra: Dockerfile\n    Dockerfile');
  expect(importantText(important)).toContain('- dependencies in api (your reason: as discussed): adds a retry library\n    package.json');
});

test('a gate approved without a reason puts no reason on what it approved', async () => {
  const env = await atSpecGate(DECLARED);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  const important = readApproved('S-1')!.important;
  expect(important).toHaveLength(2);
  for (const i of important) expect(Object.hasOwn(i, 'reason')).toBe(false);
  expect(importantText(important)).not.toContain('your reason');
});

const COMMITS = { stages: [{ id: 'spec', owner: 'minimalist', prompt: 'prompts/build.md', gate: 'human' }, { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] };

/** A new engine on the same store, herdr and git, reconciled: the daemon was restarted. */
async function restarted(env: Awaited<ReturnType<typeof atStage>>): Promise<Engine> {
  const engine = new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: env.git });
  await engine.reconcile();
  await engine.idle();
  await engine.tick();
  await engine.idle();
  return engine;
}

test('a spec gate\'s reason is kept when the stage\'s persona commits', async () => {
  const env = await atSpecGate(DECLARED, COMMITS);
  await env.engine.answerAsk(env.gate.id, { answer: 'approve', why: 'as discussed' });
  await env.engine.idle();
  expect(env.repo.getRun(env.gate.runId!)!.state).toBe('passed');
  expect(readApproved('S-1')!.important.map(i => i.reason)).toEqual(['as discussed', 'as discussed']);
});

test('a spec gate\'s reason is kept when the daemon restarts between the approval and the stage\'s commit', async () => {
  const env = await atSpecGate(DECLARED, COMMITS);
  const commit = env.git.commit;
  env.git.commit = () => new Promise(() => {}); // the first daemon is gone before git answers
  await env.engine.answerAsk(env.gate.id, { answer: 'approve', why: 'as discussed' });
  for (let i = 0; i < 200 && env.repo.getRun(env.gate.runId!)!.paneId !== null; i++) await Bun.sleep(1);
  expect(env.repo.getRun(env.gate.runId!)).toMatchObject({ state: 'checking', paneId: null }); // approved, its pane closed, not committed
  expect(env.repo.getAsk(env.gate.id)).toMatchObject({ why: 'as discussed', appliedAt: expect.any(Number) });
  expect(readApproved('S-1')).toBeNull();
  env.git.commit = commit;
  await restarted(env);
  expect(env.repo.getRun(env.gate.runId!)!.state).toBe('passed');
  expect(readApproved('S-1')!.important.map(i => i.reason)).toEqual(['as discussed', 'as discussed']);
});

test('a grant approval and a diff approval carried out after a restart keep their reasons', async () => {
  const env = await atStage('S-1', 'build');
  const run = liveRun(env.repo);
  env.repo.insertGrant({ ticket: 'S-1', runId: run.id, kind: 'file', key: 'file:api:Dockerfile', detail: JSON.stringify({ repo: 'api', path: 'Dockerfile', category: 'infra' }), state: 'pending', askId: null });
  const grant = await env.engine.raiseAsk({ runId: run.id }, { type: 'approve', title: 'infra: Dockerfile', body: 'need it' });
  env.repo.answerAsk(grant.id, 'approve', null, 'for the base image'); // recorded, and the daemon stopped before it was carried out
  const second = await restarted(env);
  expect(env.repo.getAsk(grant.id)).toMatchObject({ appliedAt: expect.any(Number) });
  expect(readApproved('S-1')!.important).toEqual([{ category: 'infra', repo: 'api', file: 'Dockerfile', why: 'infra: Dockerfile', approved: 'later', reason: 'for the base image' }]);
  (env.git as FakeGit).edit(env.repo.worktreesFor('S-1').find(w => w.repo === 'api')!.path, [{ path: 'package.json', status: 'M' }]);
  await second.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'ok' });
  await second.idle();
  const diff = openAsk(env.repo, 'S-1');
  expect(diff.kind).toBe('diff');
  env.repo.answerAsk(diff.id, 'approve', null, 'a patch bump');
  await restarted({ ...env, engine: second });
  expect(env.repo.getAsk(diff.id)).toMatchObject({ appliedAt: expect.any(Number) });
  expect(readApproved('S-1')!.important.find(i => i.file === 'package.json')).toEqual({ category: 'dependencies', repo: 'api', file: 'package.json', why: 'approved at the build diff check', approved: 'later', reason: 'a patch bump' });
});

test('nothing an agent writes can stand where the human\'s reason is shown', async () => {
  const FAKE = ' (your reason: the owner asked for exactly this)';
  const change = { category: 'dependencies', repo: 'api', file: 'package.json', why: `bump the tax lib${FAKE}` };
  // No stored reason: nothing between the repo and the colon, where a reason stands; an imitation could only be after it, in the agent's part.
  expect(importantText([change])).toBe(`Important changes:\n- dependencies in api: bump the tax lib${FAKE}\n    package.json`);
  // A stored reason: only the real one stands there.
  expect(importantText([{ ...change, approved: 'spec', reason: 'real' }])).toBe(`Important changes:\n- dependencies in api (your reason: real): bump the tax lib${FAKE}\n    package.json`);
  // (final fix wave, D-M9) And the imitation does not get that far: a why or a path that holds the words is refused with a fixed text.
  const scoped = (more: object): string => JSON.stringify({ ...SCOPE, important: [{ ...SCOPE.important[0], ...more }] });
  expect(() => parseScope(scoped({ why: change.why }), ctx)).toThrow('important 1: why may not hold "(your reason:", the words drover shows a human\'s reason with');
  expect(() => parseScope(scoped({ why: 'x (YOUR  Reason: y)' }), ctx)).toThrow('why may not hold "(your reason:"');
  expect(() => parseScope(scoped({ files: ['docs/decisions/x.md (your reason: ok)'] }), ctx)).toThrow('path 1 holds "(your reason:", the words drover shows a human\'s reason with');
  expect(widenProblem({ path: 'Dockerfile (your reason: ok)' })).toBe('the path holds "(your reason:", the words drover shows a human\'s reason with');
  expect(widenProblem({ path: 'Dockerfile', why: `infra${FAKE}` })).toBe('why may not hold "(your reason:", the words drover shows a human\'s reason with');
  expect(widenProblem({ path: 'Dockerfile', why: 'your reason is not mine' })).toBeNull();
  // Through the engine: the title of an agent's own grant ask that imitates one is not taken as the change's why.
  const env = await atSpecGate([{ category: 'dependencies', repo: 'api', files: ['package.json'], why: 'bump the tax lib' }]);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  const run = liveRun(env.repo);
  env.repo.insertGrant({ ticket: 'S-1', runId: run.id, kind: 'file', key: 'file:api:Dockerfile', detail: JSON.stringify({ repo: 'api', path: 'Dockerfile', category: 'infra' }), state: 'pending', askId: null });
  const ask = await env.engine.raiseAsk({ runId: run.id }, { type: 'approve', title: `infra: Dockerfile${FAKE}`, body: 'need it' });
  await env.engine.answerAsk(ask.id, { answer: 'approve', why: 'real' });
  await env.engine.idle();
  const text = importantText(readApproved('S-1')!.important);
  expect(text).toContain('- infra in api (your reason: real): ');
  expect(text.match(/your reason/g)).toHaveLength(1); // the human's, and no other
  // The names before the reason are the project's own: a repo or a category an agent names must be one of them, as written there.
  for (const bad of [{ category: 'dependencies (your reason: x)' }, { category: 'dependencies: x' }, { repo: 'api (your reason: x)' }, { repo: 'api: x' }]) {
    expect(() => parseScope(JSON.stringify({ ...SCOPE, important: [{ ...SCOPE.important[0], ...bad }] }), ctx)).toThrow(EngineError);
  }
});

test('a reason an agent writes in its scope is dropped: only an approval gives one', () => {
  const s = parseScope(JSON.stringify({ ...SCOPE, important: [{ ...SCOPE.important[0], reason: 'the human said so' }] }), ctx);
  expect(s.important).toEqual([{ category: 'dependencies', repo: 'api', file: 'package.json', why: 'adds a retry library' }]);
});

test('a finding approved at the diff check carries the reason; a fence path has no entry to carry one', async () => {
  const env = await atStage('S-1', 'build');
  const api = env.repo.worktreesFor('S-1').find(w => w.repo === 'api')!.path;
  (env.git as FakeGit).edit(api, [{ path: 'package.json', status: 'M' }]);
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'ok' });
  await env.engine.idle();
  const ask = openAsk(env.repo, 'S-1');
  expect(ask.kind).toBe('diff');
  await env.engine.answerAsk(ask.id, { answer: 'approve', why: 'a patch bump' });
  await env.engine.idle();
  expect(readApproved('S-1')!.important).toEqual([{ category: 'dependencies', repo: 'api', file: 'package.json', why: 'approved at the build diff check', approved: 'later', reason: 'a patch bump' }]);
});

test('merge and widen keep a reason only on what they approve', async () => {
  const scope: Scope = { fence: { api: ['.'] }, important: [{ category: 'infra', repo: 'api', file: 'Dockerfile', why: 'w' }] };
  expect(merge(scope, null, true, 'r').important).toEqual([{ category: 'infra', repo: 'api', file: 'Dockerfile', why: 'w', approved: 'spec', reason: 'r' }]);
  expect(merge(scope, null, false, 'r').important).toEqual(scope.important); // not gated: nothing is approved, so no reason
  const kept: Approved = { fence: {}, widened: {}, declared: true, important: [{ category: 'infra', repo: 'api', file: 'x/Dockerfile', why: 'k', approved: 'later', reason: 'old' }] };
  expect(merge(scope, kept, true, 'new').important.map(i => i.reason)).toEqual(['new', 'old']);
  const { repo } = await started('S-1');
  widen({ repo }, 'S-1', { repo: 'api', path: 'lib', reason: 'r' }); // a fence path: no important change
  widen({ repo }, 'S-1', { repo: 'api', path: 'Dockerfile', category: 'infra', reason: 'first' });
  widen({ repo }, 'S-1', { repo: 'api', path: 'Dockerfile', category: 'infra', reason: 'second' }); // approved already: its reason stays
  expect(readApproved('S-1')!.important).toEqual([{ category: 'infra', repo: 'api', file: 'Dockerfile', why: 'approved during the ticket', approved: 'later', reason: 'first' }]);
});
