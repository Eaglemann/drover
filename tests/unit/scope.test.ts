import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineError } from '../../src/engine/errors';
import { ticketDir } from '../../src/paths';
import { evaluate } from '../../src/policy/evaluate';
import { policyFor } from '../../src/policy/run-policy';
import { parseScope, readApproved, scopeText, widen } from '../../src/policy/scope';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, liveRun, openAsk, runDirOf, started, teardown } from './helpers';

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  teardown();
});

const ctx = { repos: ['api', 'web'], categories: ['data_model', 'dependencies', 'contracts', 'infra', 'architecture'] };
const SCOPE = {
  fence: { api: ['src/webhooks', 'package.json'] },
  important: [{ category: 'dependencies', repo: 'api', files: ['package.json'], why: 'adds a retry library' }],
};
const SHOWN = 'Important changes:\n- dependencies: api: package.json: adds a retry library\n\nScope fence:\n- api: src/webhooks, package.json\n\n';
const SECRET = 'c0ffee'.repeat(10) + 'abcd';

const scopeFile = (repo: Repo) => join(runDirOf(liveRun(repo)), 'scope.json');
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
  expect(s).toEqual(SCOPE);
  expect(s.important[0]!.approved).toBeUndefined();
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
      + 'fence entry 2 is not a repo of the project (api, web); important 1: category must be one of data_model, dependencies, contracts, infra, architecture; '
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
  JSON.stringify({ fence: { api: ['a'] }, important: [{ ...SCOPE.important[0], files: Array(51).fill('a') }] }),
])('refused: %#', t => {
  expect(() => parseScope(t, ctx)).toThrow();
  try { parseScope(t, ctx); } catch (e) { refused(e); }
});

test('scopeText: important changes first, or none, then the fence per repo', () => {
  expect(scopeText(SCOPE)).toBe(SHOWN.trimEnd());
  expect(scopeText({ fence: { api: ['.'], web: ['src'] }, important: [] })).toBe('Important changes:\n- none\n\nScope fence:\n- api: .\n- web: src');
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
  expect(readApproved('S-1')).toEqual({ fence: SCOPE.fence, important: [{ ...SCOPE.important[0], approved: 'spec' }] });
  expect(repo.getTicket('S-1')!.stageId).toBe('build');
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
  expect(openAsk(repo, 'S-1').body).toBe('Important changes:\n- none\n\nScope fence:\n- api: src/webhooks\n\ntwo');
  await answer(engine, repo, 'S-1', 'approve');
  expect(readApproved('S-1')).toEqual({ fence: { api: ['src/webhooks'] }, important: [] });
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
  expect(readApproved('S-1')).toEqual(SCOPE);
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
      { ...SCOPE.important[0], approved: 'spec' },
      { category: 'infra', repo: 'web', files: ['Dockerfile'], why: 'approved at the build diff check', approved: 'later' },
    ],
  });
  expect(policyFor({ repo }, repo.getTicket('S-1')!, liveRun(repo), false).approved)
    .toEqual([{ repo: 'api', path: 'package.json' }, { repo: 'web', path: 'Dockerfile' }]);
});

test('widen on a ticket without scope.json keeps the whole repos', async () => {
  const stages = [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }];
  const { repo } = await started('S-1', { stages }); // no spec stage
  expect(readApproved('S-1')).toBeNull();
  widen({ repo }, 'S-1', { repo: 'api', path: 'newpkg' });
  expect(readApproved('S-1')).toEqual({ fence: { api: ['.', 'newpkg'], web: ['.'] }, important: [] });
  const policy = policyFor({ repo }, repo.getTicket('S-1')!, liveRun(repo), false);
  const path = (r: string) => policy.worktrees.find(w => w.repo === r)!.path;
  mkdirSync(join(path('api'), 'src')); // a folder that exists: not a new top-level one
  expect(evaluate(policy, { kind: 'write', path: join(path('api'), 'src', 'a.ts') })).toEqual({ decision: 'allow' });
  expect(evaluate(policy, { kind: 'write', path: join(path('web'), 'x.ts') })).toEqual({ decision: 'allow' });
  expect(evaluate(policy, { kind: 'write', path: join(path('api'), 'newpkg', 'index.ts') })).toEqual({ decision: 'allow' });
});

// ---- the PR gate ----

/** Passes each stage after spec as atStage does, until the ticket waits at the pr gate. */
async function toPrGate(env: Awaited<ReturnType<typeof atStage>>): Promise<void> {
  const { engine, repo } = env;
  while (!(repo.getTicket('S-1')!.stageId === 'pr' && repo.getTicket('S-1')!.state === 'waiting_human')) {
    if (repo.getTicket('S-1')!.state === 'waiting_human') await answer(engine, repo, 'S-1', openAsk(repo, 'S-1').type === 'task' ? 'pass' : 'approve');
    else {
      await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ready for review' });
      await engine.idle();
    }
  }
}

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
    body: 'Important changes:\n- dependencies: api: package.json: adds a retry library\n- infra: web: Dockerfile: approved at the build diff check\n\nready for review',
  });
});

test('the pr gate says none when nothing was approved', async () => {
  const env = await atStage('S-1', 'build'); // its spec had the default scope: no important change
  await toPrGate(env);
  expect(openAsk(env.repo, 'S-1').body).toBe('Important changes:\n- none\n\nready for review');
});
