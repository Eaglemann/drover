import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse, stringify } from 'yaml';
import { seatHandlers } from '../../src/daemon/seats';
import { loadProject } from '../../src/config/project';
import { type CheckRunner, runCheck as realRunCheck } from '../../src/engine/check';
import { openReview, prepareReview } from '../../src/engine/prreview';
import { LINTERS, NOT_REGULAR, RULES_LIMIT_MS, RULES_MOVED, ruleCommand, rulesFile, rulesHold, rulesLine } from '../../src/engine/rules';
import { judged } from '../../src/engine/stage-diff';
import { seatDir, ticketDir } from '../../src/paths';
import type { StageRun, Ticket } from '../../src/types';
import { answer, checks, edited, lastPrompt, openAsk, runDirOf, type ScriptedChecks, setup, teardown, writeDefaultScope } from './helpers';

// Machine rules (rules.ts; spec 12 layer 3; plan 5 P1 to P3, P20, P22; Review Focus 3): the daemon runs a repo's dependency linter after
// a stage that edits code. Every linter here is a stand-in script the test writes into the temp worktree: nothing is installed or fetched.

const scratch: string[] = [];
afterEach(() => {
  teardown();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Env = Awaited<ReturnType<typeof begin>>;

/** One stage, build: the fake `minimalist` (it holds `edit_code` and `commit`), gated, without a `check`: every command run is a linter's. */
const BUILD = { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', gate: 'human', max_attempts: 3 };
const RULE_FILE = '.dependency-cruiser.cjs';
const DEPCRUISE = 'node_modules/.bin/depcruise';

/** S-1 started on the fixture's `api` repo alone; `fakeGit.holds` answers from the worktree's folder. `api`: its worktree. */
async function begin(o: { script?: string[]; stages?: object[]; overrides?: Record<string, unknown>; runCheck?: ScriptedChecks } = {}) {
  const runCheck = o.runCheck ?? checks(o.script);
  const env = await setup({ stages: o.stages ?? [BUILD], repos: { api: 'repos/api' }, ...o.overrides }, runCheck);
  env.git.holds = async (co, _tree, paths) => paths.filter(p => lstatSync(join(co.path, p), { throwIfNoEntry: false }) !== undefined);
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'Ticket S-1', body: 'Body' });
  await env.engine.startTicket('S-1');
  return { ...env, runCheck, api: env.repo.worktreesFor('S-1')[0]!.path };
}

/** Writes a rule file at the top of `dir`. */
const ruleFile = (dir: string, name = RULE_FILE): void => writeFileSync(join(dir, name), 'module.exports = {};\n');
/** Writes a stand-in linter, an executable script, at `rel` in `dir`. */
function linter(dir: string, rel = DEPCRUISE, script = '#!/bin/sh\nexit 0\n'): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), script);
  chmodSync(join(dir, rel), 0o755);
}
/** The runner's calls whose command names a linter. */
const linterCalls = (r: ScriptedChecks) => r.calls.filter(c => /depcruise|lint-imports/.test(c.command));
const runOf = (env: Env, stageId = 'build', key = 'S-1'): StageRun => env.repo.runsFor(key).findLast(r => r.stageId === stageId)!;
const ticketOf = (env: Env, key = 'S-1'): Ticket => env.repo.getTicket(key)!;
const logged = (env: Env, action: string, key = 'S-1') => env.repo.logFor(key).filter(e => e.action === action);
/** The live run's agent reports a pass, and what follows (its diff, its linters, its gate) is waited for. */
async function done(env: Env, key = 'S-1'): Promise<void> {
  await env.engine.agentDone({ runId: env.repo.liveRuns().find(r => r.ticket === key)!.id }, { status: 'pass', summary: 'built' });
  await env.engine.idle();
}
/** The ticket's note of that name, the latest. */
function noteOf(name: string, key = 'S-1'): string {
  const dir = join(ticketDir(key), 'notes');
  return join(dir, readdirSync(dir).filter(f => f.endsWith(`-${name}.txt`)).sort().at(-1)!);
}
/** The agent changes the rule file: the tree is a new one and the change is in the stage's diff. */
const editRules = (env: Env): void => env.git.edit(env.api, [{ path: RULE_FILE, status: 'M', sha: 'r1' }]);

test('after an accepted diff the linter runs with its fixed command, and its pass is recorded and shown at the gate', async () => {
  const env = await begin();
  const { repo, runCheck, api } = env;
  ruleFile(api);
  linter(api);
  const run = runOf(env);
  await done(env);
  const call = runCheck.calls.at(-1)!;
  expect(call.command).toBe(`'${api}/node_modules/.bin/depcruise' '--config' '.dependency-cruiser.cjs' '--output-type' 'err' '.'`);
  expect(call.cwd).toBe(api);
  expect(runCheck.calls).toHaveLength(1);
  const ticket = ticketOf(env);
  expect(rulesFile(ticket, run)).toBe(join(ticketDir('S-1'), 'rules', '01-build.json'));
  const kept = JSON.parse(readFileSync(rulesFile(ticket, run), 'utf8'));
  expect(kept.results).toEqual([{ repo: 'api', linter: 'dependency-cruiser', file: '.dependency-cruiser.cjs', outcome: 'passed' }]);
  expect(kept.trees).toBe(judged(ticket, run)!);
  expect(openAsk(repo, 'S-1')).toMatchObject({ kind: 'gate' }); // build has gate: human in this fixture
  expect(openAsk(repo, 'S-1').body).toContain('Architecture rules: api: dependency-cruiser passed');
  expect(rulesLine(ticket, run)).toBe('Architecture rules: api: dependency-cruiser passed');
  expect(repo.getRun(run.id)!.proof).toBe('reported'); // the linter changes no proof level
  expect(logged(env, 'rules.pass').map(e => e.reason)).toEqual(['api: dependency-cruiser']);
});

test('a repo without a rule file runs nothing, keeps no record and says nothing at the gate', async () => {
  const env = await begin();
  linter(env.api); // the binary alone is no reason to run it
  await done(env);
  expect(env.runCheck.calls).toEqual([]);
  expect(existsSync(rulesFile(ticketOf(env), runOf(env)))).toBe(false);
  expect(rulesLine(ticketOf(env), runOf(env))).toBeNull();
  expect(openAsk(env.repo, 'S-1').body).not.toContain('Architecture rules');
});

test('src is the target when the tree has it', async () => {
  const env = await begin();
  ruleFile(env.api);
  linter(env.api);
  mkdirSync(join(env.api, 'src'));
  await done(env);
  expect(env.runCheck.calls.at(-1)!.command).toBe(`'${env.api}/node_modules/.bin/depcruise' '--config' '.dependency-cruiser.cjs' '--output-type' 'err' 'src'`);
});

test('the first rule file of the list is the one used, and dependency-cruiser comes before import-linter', async () => {
  const env = await begin();
  for (const name of ['.dependency-cruiser.json', '.dependency-cruiser.js', '.importlinter']) ruleFile(env.api, name);
  linter(env.api);
  linter(env.api, '.venv/bin/lint-imports');
  await done(env);
  expect(linterCalls(env.runCheck).map(c => c.command)).toEqual([`'${env.api}/node_modules/.bin/depcruise' '--config' '.dependency-cruiser.js' '--output-type' 'err' '.'`]);
});

test('a failing linter is a failed round with a fixed sentence and the output in a note', async () => {
  const env = await begin({ script: ['fail:src/a.ts -> src/db.ts is not allowed'] });
  const { repo, herdr } = env;
  ruleFile(env.api);
  linter(env.api);
  const run = runOf(env);
  await done(env);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 2 });
  expect(lastPrompt(herdr)).toMatch(/^The architecture rules failed in api \(dependency-cruiser\)\. The linter's output is in .*rules-output/);
  expect(lastPrompt(herdr)).toContain('A change to the rule file or to ARCHITECTURE.md needs a human\'s approval first: raise it with ');
  expect(lastPrompt(herdr)).not.toContain('not allowed'); // the output is named by path, never typed
  expect(readFileSync(noteOf('rules-output'), 'utf8')).toBe('src/a.ts -> src/db.ts is not allowed');
  expect(repo.logFor('S-1').some(e => e.action === 'rules.fail')).toBe(true);
  expect(JSON.parse(readFileSync(rulesFile(ticketOf(env), run), 'utf8')).results).toEqual([{ repo: 'api', linter: 'dependency-cruiser', file: RULE_FILE, outcome: 'failed' }]);
  expect(rulesLine(ticketOf(env), run)).toBe('Architecture rules: api: dependency-cruiser failed');
  expect(repo.getRun(run.id)!.proof).toBeNull();
  // The agent fixes the code and reports again: the linter runs again, passes, and the stage comes to its gate.
  edited(env, 'S-1');
  await done(env);
  expect(linterCalls(env.runCheck)).toHaveLength(2);
  expect(openAsk(repo, 'S-1').body).toContain('Architecture rules: api: dependency-cruiser passed');
});

test('the same failure twice stops the stage for no progress', async () => {
  const env = await begin({ script: ['fail:x', 'fail:x'] });
  ruleFile(env.api);
  linter(env.api);
  await done(env);
  edited(env, 'S-1'); // an edit between the rounds: the trees differ, the linter's output does not
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: no progress' });
  expect(linterCalls(env.runCheck)).toHaveLength(2);
});

test('a linter that fails in the last round stops the stage for rounds used up', async () => {
  const env = await begin({ script: ['fail:a', 'fail:b'], stages: [{ ...BUILD, max_attempts: 2 }] });
  ruleFile(env.api);
  linter(env.api);
  await done(env);
  edited(env, 'S-1');
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: 'build stopped: rounds used up' });
});

test.each([['times out', 'timeout'], ['exits 2 with no output', 'fail:']])('a linter that %s is a failed round', async (_n, script) => {
  const env = await begin({ script: [script] });
  ruleFile(env.api);
  linter(env.api);
  const run = runOf(env);
  await done(env);
  expect(env.repo.getRun(run.id)).toMatchObject({ state: 'working', round: 2 });
  expect(logged(env, 'rules.fail').map(e => e.reason)).toEqual(['api: dependency-cruiser']);
});

test('a rule file with no linter installed is not run, said at the gate, and no failure', async () => {
  const env = await begin();
  ruleFile(env.api); // no node_modules/.bin/depcruise
  const run = runOf(env);
  await done(env);
  expect(linterCalls(env.runCheck)).toEqual([]);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate' });
  expect(openAsk(env.repo, 'S-1').body).toContain('Architecture rules: api: dependency-cruiser is not installed in the worktree (not run)');
  expect(env.repo.logFor('S-1').some(e => e.action === 'rules.skip')).toBe(true);
  expect(logged(env, 'rules.skip').map(e => e.reason)).toEqual(['api: dependency-cruiser is not installed in the worktree']);
  expect(env.repo.getRun(run.id)).toMatchObject({ state: 'waiting_gate', round: 1 });
});

test('a linter file that is not executable, or is a folder, counts as not installed', async () => {
  const env = await begin();
  ruleFile(env.api);
  linter(env.api);
  chmodSync(join(env.api, DEPCRUISE), 0o644);
  ruleFile(env.api, '.importlinter'); // not looked at: dependency-cruiser's file comes first
  mkdirSync(join(env.api, '.venv/bin/lint-imports'), { recursive: true });
  await done(env);
  expect(env.runCheck.calls).toEqual([]);
  expect(openAsk(env.repo, 'S-1').body).toContain('api: dependency-cruiser is not installed in the worktree (not run)');
});

test('a rule file that is a symlink fails without running anything', async () => {
  const env = await begin();
  symlinkSync('/etc/hosts', join(env.api, RULE_FILE)); // in the tree as a link
  linter(env.api);
  const run = runOf(env);
  await done(env);
  expect(linterCalls(env.runCheck)).toEqual([]);
  expect(readFileSync(noteOf('rules-output'), 'utf8')).toContain(NOT_REGULAR);
  expect(env.repo.getRun(run.id)).toMatchObject({ state: 'working', round: 2 });
  expect(rulesLine(ticketOf(env), run)).toBe('Architecture rules: api: dependency-cruiser failed');
});

test('no linter starts while a change to the rule file waits for the human', async () => {
  const env = await begin();
  const { repo, engine, runCheck } = env;
  ruleFile(env.api);
  linter(env.api);
  editRules(env); // through the shell: the hook never saw it; the diff check raises its ask (ask_first, architecture)
  await done(env);
  expect(openAsk(repo, 'S-1').kind).toBe('diff');
  expect(openAsk(repo, 'S-1').body).toBe('ask_first: api:.dependency-cruiser.cjs: architecture');
  expect(linterCalls(runCheck)).toEqual([]);
  await engine.answerAsk(openAsk(repo, 'S-1').id, { answer: 'approve', why: 'the new layer is in the spec' });
  await engine.idle();
  expect(linterCalls(runCheck)).toHaveLength(1); // only now
  expect(openAsk(repo, 'S-1').body).toContain('Architecture rules: api: dependency-cruiser passed');
});

test('a rule file changed with no approval is not run for that stage, and the gate says so', async () => {
  // A project whose ask_first has no architecture patterns: the diff check asks nothing about the rule file.
  const env = await begin({ overrides: { ask_first: { dependencies: ['**/package.json'] } } });
  const { repo, runCheck } = env;
  ruleFile(env.api);
  linter(env.api);
  editRules(env);
  await done(env);
  expect(linterCalls(runCheck)).toEqual([]);
  expect(openAsk(repo, 'S-1')).toMatchObject({ kind: 'gate' });
  expect(openAsk(repo, 'S-1').body).toContain('Architecture rules: api: .dependency-cruiser.cjs found, not run: it was changed in this ticket and that change is not approved');
  expect(logged(env, 'rules.skip').map(e => e.reason)).toEqual(['api: .dependency-cruiser.cjs was changed in this ticket and that change is not approved']);
});

test('a rule file an earlier stage of the ticket changed with no approval is not run in a later stage either', async () => {
  const env = await begin({ overrides: { ask_first: { dependencies: ['**/package.json'] } }, stages: [{ ...BUILD, gate: undefined }, { ...BUILD, id: 'polish' }] });
  ruleFile(env.api);
  linter(env.api);
  editRules(env);
  await done(env); // build passes, ungated; polish starts from the changed rule file
  expect(ticketOf(env).stageId).toBe('polish');
  edited(env, 'S-1');
  await done(env);
  expect(linterCalls(env.runCheck)).toEqual([]); // compared with where the ticket's work started, not with the stage's own base
  expect(openAsk(env.repo, 'S-1').body).toContain('api: .dependency-cruiser.cjs found, not run: it was changed in this ticket and that change is not approved');
});

test('a change to the rule file that an approved spec declared is run', async () => {
  const SPEC = { id: 'spec', owner: 'planner', prompt: 'prompts/spec.md', gate: 'human' };
  const env = await begin({ stages: [SPEC, BUILD] });
  const { repo, runCheck } = env;
  writeFileSync(join(runDirOf(runOf(env, 'spec')), 'scope.json'), JSON.stringify({
    fence: { api: ['.'] }, important: [{ category: 'architecture', repo: 'api', files: [RULE_FILE], why: 'a new layer' }],
  }));
  await done(env);
  await answer(env.engine, repo, 'S-1', 'approve');
  expect(ticketOf(env).stageId).toBe('build');
  ruleFile(env.api);
  linter(env.api);
  editRules(env);
  await done(env);
  expect(linterCalls(runCheck)).toHaveLength(1);
  expect(openAsk(repo, 'S-1')).toMatchObject({ kind: 'gate' });
  expect(openAsk(repo, 'S-1').body).toContain('Architecture rules: api: dependency-cruiser passed');
});

test('drift.linters: false runs no linter and the gate says the project switched it off', async () => {
  const env = await begin({ overrides: { drift: { linters: false } } });
  const { repo, runCheck } = env;
  ruleFile(env.api);
  linter(env.api);
  env.git.pointerIntact = async () => { throw new Error('nothing is looked at for a linter that is switched off'); };
  await done(env);
  expect(linterCalls(runCheck)).toEqual([]);
  expect(openAsk(repo, 'S-1').body).toContain('Architecture rules: api: .dependency-cruiser.cjs found, not run: drift.linters is false in drover.yaml');
  expect(logged(env, 'rules.skip').map(e => e.reason)).toEqual(['api: drift.linters is false']);
  // Kept in the snapshot: turning it on in drover.yaml later does not change this ticket.
  expect(repo.getTicket('S-1')!.config!.drift).toEqual({ linters: false });
  const file = join(env.projectRoot, 'drover.yaml');
  writeFileSync(file, stringify({ ...parse(readFileSync(file, 'utf8')), drift: { linters: true } }));
  expect(loadProject(env.projectRoot).drift).toEqual({ linters: true });
  expect(repo.getTicket('S-1')!.config!.drift).toEqual({ linters: false });
});

test('a rewritten .git pointer fails the run before any linter starts', async () => {
  const env = await begin();
  const { repo, runCheck } = env;
  ruleFile(env.api);
  linter(env.api);
  const run = runOf(env);
  env.git.pointerIntact = async () => judged(ticketOf(env), run) === null; // false for api once the diff was accepted
  await done(env);
  expect(linterCalls(runCheck)).toEqual([]);
  expect(repo.getRun(run.id)!.state).toBe('failed');
  expect(repo.logFor('S-1').findLast(e => e.action === 'stage.fail')!.reason).toContain('the .git file of its worktree');
  expect(repo.getTicket('S-1')!.state).toBe('failed');
});

test('a repo whose git config stopped being safe since the ticket started is not linted', async () => {
  const env = await begin();
  const { repo, runCheck } = env;
  ruleFile(env.api);
  linter(env.api);
  const programs = env.git.programs;
  const asked: string[] = [];
  env.git.programs = async co => { // a relative core.hooksPath for api's worktree from now on
    asked.push(co.path);
    return co.path === env.api ? { ...(await programs(co))!, hooksPath: '.husky/_' } : programs(co);
  };
  await done(env);
  expect(asked).toEqual([env.api]); // read anew, in the worktree
  expect(linterCalls(runCheck)).toEqual([]);
  expect(openAsk(repo, 'S-1')).toMatchObject({ kind: 'gate' });
  expect(openAsk(repo, 'S-1').body).toContain('Architecture rules: api: .dependency-cruiser.cjs found, not run: the repo\'s git config is not safe');
  expect(logged(env, 'rules.skip').map(e => e.reason)).toEqual([expect.stringMatching(/^api: its git config sets core\.hooksPath to a hooks folder drover does not know as safe/)]);
});

test('rules that passed for the judged trees are not run again after the gate', async () => {
  const env = await begin();
  ruleFile(env.api);
  linter(env.api);
  edited(env, 'S-1'); // something to commit
  await done(env);
  await answer(env.engine, env.repo, 'S-1', 'approve'); // the commit and the pass go on
  expect(env.repo.getTicket('S-1')!.state).toBe('done');
  expect(env.git.calls.filter(c => c.startsWith('commit '))).toHaveLength(1);
  expect(linterCalls(env.runCheck)).toHaveLength(1);
});

test('a daemon that looks again at a run whose rules passed for its trees does not run them again', async () => {
  const env = await begin({ stages: [{ ...BUILD, gate: undefined }, { id: 'test', owner: 'human' }] });
  ruleFile(env.api);
  linter(env.api);
  const run = runOf(env);
  await done(env);
  expect(linterCalls(env.runCheck)).toHaveLength(1);
  const stage = ticketOf(env).config!.stages[0]!;
  expect(await env.engine.op(core => rulesHold(core, ticketOf(env), run, stage))).toBe(false);
  expect(linterCalls(env.runCheck)).toHaveLength(1);
});

test('trees that keep changing under the linter stop the stage', async () => {
  const env = await begin();
  ruleFile(env.api);
  linter(env.api);
  const snapshot = env.git.snapshot;
  let n = 0;
  env.git.snapshot = (co, ...rest) => { // a new tree at each snapshot
    env.git.edit(co.path, [{ path: 'src/moving.ts', status: 'M', sha: `m${++n}` }]);
    return snapshot(co, ...rest);
  };
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: `build stopped: ${RULES_MOVED}` });
  expect(RULES_MOVED).toBe('the worktree changed while its architecture rules ran');
  expect(linterCalls(env.runCheck)).toHaveLength(2); // after the second run in one round
});

test('trees that changed once under the linter are judged again and the linter runs on them once more', async () => {
  const env = await begin();
  ruleFile(env.api);
  linter(env.api);
  const snapshot = env.git.snapshot;
  let n = 0;
  env.git.snapshot = (co, ...rest) => { // the second look, the linter's own, finds another tree; then the worktree stays as it is
    if (++n === 2) env.git.edit(co.path, [{ path: 'src/late.ts', status: 'M', sha: 'late' }]);
    return snapshot(co, ...rest);
  };
  const run = runOf(env);
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate' });
  expect(linterCalls(env.runCheck)).toHaveLength(1); // it ran on the trees that were then judged: not again
  expect(JSON.parse(readFileSync(rulesFile(ticketOf(env), run), 'utf8')).trees).toBe(judged(ticketOf(env), run)!);
});

test('a finished linter run is discarded when its run has moved on', async () => {
  let release!: () => void;
  const held = new Promise<void>(r => (release = r));
  const calls: { command: string; cwd: string }[] = [];
  const runner: CheckRunner = (command, cwd) => {
    calls.push({ command, cwd });
    return { result: held.then(() => ({ code: 0, output: '', timedOut: false })), kill() {} };
  };
  const env = await begin({ runCheck: Object.assign(runner, { calls }) });
  ruleFile(env.api);
  linter(env.api);
  const run = runOf(env);
  const reported = env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'built' }); // the helpers wait for what follows: the linter, held here
  for (let i = 0; i < 200 && calls.length === 0; i++) await new Promise(r => setImmediate(r));
  expect(calls).toHaveLength(1);
  await env.engine.pauseTicket('S-1');
  release();
  await reported;
  await env.engine.idle();
  expect(logged(env, 'rules.discard')).toHaveLength(1);
  expect(existsSync(rulesFile(ticketOf(env), run))).toBe(false);
});

test('the linter\'s time limit is 10 minutes, or the stage\'s timeout when that is less', async () => {
  expect(RULES_LIMIT_MS).toBe(600_000);
  for (const [timeout, limit] of [[undefined, 600_000], [5, 300_000]] as const) {
    const limits: number[] = [];
    const scripted = checks();
    const runner: CheckRunner = (command, cwd, ms, pgid) => (limits.push(ms), scripted(command, cwd, ms, pgid));
    const env = await begin({ runCheck: Object.assign(runner, { calls: scripted.calls }), stages: [{ ...BUILD, timeout }] });
    ruleFile(env.api);
    linter(env.api);
    await done(env);
    expect(limits).toEqual([limit]);
    teardown();
  }
});

test.each([['a stage whose persona does not hold edit_code', 'spec'], ['a panel', 'review']])('%s runs no linter', async (_n, stageId) => {
  const stages = stageId === 'spec' ? [{ id: 'spec', owner: 'planner', prompt: 'prompts/spec.md' }, BUILD]
    : [{ ...BUILD, gate: undefined }, { id: 'review', owners: ['skeptic'], on_reject: 'build' }, { id: 'test', owner: 'human' }];
  const env = await begin({ stages });
  ruleFile(env.api);
  linter(env.api);
  if (stageId === 'spec') writeDefaultScope(runOf(env, 'spec'));
  else await done(env); // build, which edits code: its own linter run
  const before = linterCalls(env.runCheck).length;
  expect(before).toBe(stageId === 'spec' ? 0 : 1);
  if (stageId === 'spec') await done(env);
  else {
    writeFileSync(join(env.api, 'a.txt'), 'one\ntwo\n');
    const seat = env.repo.seatsForTicket('S-1').find(s => s.role === 'reviewer' && s.state === 'working')!;
    writeFileSync(join(seatDir('S-1', seat.id), 'findings.skeptic.json'), '[]');
    await seatHandlers(env.engine, env.repo).done!(seat, { summary: 'reviewed' });
    await env.engine.idle();
  }
  // The ticket reaches the stage after it; no linter was run for it.
  expect(ticketOf(env).stageId).toBe(stageId === 'spec' ? 'build' : 'test');
  expect(runOf(env, stageId).state).toBe('passed');
  expect(linterCalls(env.runCheck)).toHaveLength(before);
  expect(existsSync(rulesFile(ticketOf(env), runOf(env, stageId)))).toBe(false);
});

test.each(['review', 'drift'] as const)('a ticket of kind %s runs no linter, whatever its persona holds', async kind => {
  const env = await begin({ stages: [{ ...BUILD, gate: undefined }, { id: 'test', owner: 'human' }] });
  ruleFile(env.api);
  linter(env.api);
  const run = runOf(env);
  await done(env);
  expect(linterCalls(env.runCheck)).toHaveLength(1); // as a ticket
  rmSync(rulesFile(ticketOf(env), run));
  const stage = ticketOf(env).config!.stages[0]!;
  expect(await env.engine.op(core => rulesHold(core, { ...ticketOf(env), kind }, run, stage))).toBe(false);
  await env.engine.idle();
  expect(linterCalls(env.runCheck)).toHaveLength(1);
  expect(existsSync(rulesFile(ticketOf(env), run))).toBe(false);
});

test('a review of someone else\'s pull request never runs the repo\'s linter', async () => {
  const URL = 'https://github.com/acme/api/pull/17';
  const KEY = 'api-pr-17';
  const runCheck = checks();
  const env = await setup({ review: { owners: ['skeptic'], prompt: 'prompts/review.md', brief: 'planner', brief_prompt: 'prompts/pr.md' } }, runCheck);
  env.git.holds = async (co, _tree, paths) => paths.filter(p => lstatSync(join(co.path, p), { throwIfNoEntry: false }) !== undefined);
  const apiMain = loadProject(env.projectRoot).repos.api!;
  env.pr.remotes[apiMain] = 'git@github.com:acme/api.git';
  env.pr.prs[URL] = {
    url: URL, number: 17, state: 'open', draft: false, title: 'Add cart', body: 'Adds a cart.', head: 'H1', headRef: 'feat/cart', baseRef: 'main',
    checks: 'none', failing: [], comments: [], additions: 10, deletions: 2, files: ['src/cart.ts'],
  };
  const changes = env.git.changes;
  env.git.changes = async (co, from, to) => (co.path === apiMain ? [{ path: 'src/cart.ts', status: 'M' }] : changes(co, from, to));
  const prepared = await prepareReview({ repo: env.repo, pr: env.pr, git: env.git }, URL);
  await env.engine.op(core => openReview(core, prepared));
  await env.engine.idle();
  const wt = env.repo.worktreesFor(KEY)[0]!.path; // the pull request's files: its rule file and its linter are its author's
  ruleFile(wt);
  linter(wt);
  writeFileSync(join(wt, 'a.txt'), 'one\ntwo\n');
  const seat = env.repo.seatsForTicket(KEY).find(s => s.persona === 'skeptic' && s.state === 'working')!;
  writeFileSync(join(seatDir(KEY, seat.id), 'findings.skeptic.json'), '[]');
  await seatHandlers(env.engine, env.repo).done!(seat, { summary: 'fake done' });
  await env.engine.idle();
  const brief = env.repo.runsFor(KEY).findLast(r => r.stageId === 'brief')!;
  writeFileSync(join(runDirOf(brief), 'brief.md'), 'Looks fine.');
  await env.engine.agentDone({ runId: brief.id }, { status: 'pass', summary: 'x' });
  await env.engine.idle();
  expect(openAsk(env.repo, KEY)).toMatchObject({ kind: 'human_stage' }); // run to its brief
  expect(runCheck.calls).toEqual([]);
  expect(existsSync(join(ticketDir(KEY), 'rules'))).toBe(false);
});

test('import-linter is found in .venv and run with its config', async () => {
  const env = await begin();
  ruleFile(env.api, '.importlinter');
  linter(env.api, '.venv/bin/lint-imports');
  mkdirSync(join(env.api, 'src')); // import-linter takes no target
  await done(env);
  expect(env.runCheck.calls.at(-1)!.command).toBe(`'${env.api}/.venv/bin/lint-imports' '--config' '.importlinter'`);
  expect(openAsk(env.repo, 'S-1').body).toContain('Architecture rules: api: import-linter passed');
});

test('import-linter in venv is used when .venv has none', async () => {
  const env = await begin();
  ruleFile(env.api, '.importlinter');
  linter(env.api, 'venv/bin/lint-imports');
  await done(env);
  expect(env.runCheck.calls.at(-1)!.command).toBe(`'${env.api}/venv/bin/lint-imports' '--config' '.importlinter'`);
});

test('each repo has its own linter run, in config order, and the gate names each', async () => {
  const env = await begin({ overrides: { repos: { api: 'repos/api', web: 'repos/web' } } });
  const web = env.repo.worktreesFor('S-1').find(w => w.repo === 'web')!.path;
  ruleFile(env.api);
  linter(env.api);
  ruleFile(web, '.importlinter'); // no lint-imports there
  await done(env);
  expect(linterCalls(env.runCheck).map(c => c.cwd)).toEqual([env.api]);
  expect(openAsk(env.repo, 'S-1').body).toContain('Architecture rules: api: dependency-cruiser passed; web: import-linter is not installed in the worktree (not run)');
});

test('the first linter that fails ends the run of them: the repos before it passed, those after it were not run', async () => {
  const env = await begin({ overrides: { repos: { api: 'repos/api', web: 'repos/web' } }, script: ['pass', 'fail:app.db imports app.ui'] });
  const web = env.repo.worktreesFor('S-1').find(w => w.repo === 'web')!.path;
  for (const dir of [env.api, web]) {
    ruleFile(dir, '.importlinter');
    linter(dir, '.venv/bin/lint-imports');
  }
  const run = runOf(env);
  await done(env);
  expect(linterCalls(env.runCheck).map(c => c.cwd)).toEqual([env.api, web]);
  expect(JSON.parse(readFileSync(rulesFile(ticketOf(env), run), 'utf8')).results.map((r: { repo: string; outcome: string }) => [r.repo, r.outcome])).toEqual([['api', 'passed'], ['web', 'failed']]);
  expect(lastPrompt(env.herdr)).toStartWith('The architecture rules failed in web (import-linter). ');
  expect(logged(env, 'rules.pass')).toEqual([]); // said only when every linter passed
  expect(logged(env, 'rules.fail').map(e => e.reason)).toEqual(['web: import-linter']);
});

test('a worktree that is no longer a folder of its own when its linter is due ends the run, and nothing is run there', async () => {
  const env = await begin({ overrides: { repos: { api: 'repos/api', web: 'repos/web' } } });
  const web = env.repo.worktreesFor('S-1').find(w => w.repo === 'web')!.path;
  for (const dir of [env.api, web]) {
    ruleFile(dir);
    linter(dir);
  }
  const programs = env.git.programs;
  env.git.programs = async co => { // while the second repo is looked at, the first worktree is swapped for a link
    if (co.path === web && !lstatSync(env.api).isSymbolicLink()) {
      renameSync(env.api, `${env.api}.real`);
      symlinkSync(`${env.api}.real`, env.api);
      scratch.push(`${env.api}.real`);
    }
    return programs(co);
  };
  const run = runOf(env);
  await done(env);
  expect(env.runCheck.calls).toEqual([]);
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(env.repo.getRun(run.id)!.state).not.toBe('checking');
  expect(env.repo.logFor('S-1').findLast(e => e.action === 'ticket.fail')!.reason).toContain('the worktree for api at ');
});

test('a dry run runs the linter, as it runs check', async () => {
  const runCheck = checks();
  const env = await setup({ stages: [BUILD], repos: { api: 'repos/api' } }, runCheck);
  env.git.holds = async (co, _tree, paths) => paths.filter(p => lstatSync(join(co.path, p), { throwIfNoEntry: false }) !== undefined);
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'Ticket S-1', body: 'Body' });
  await env.engine.startTicket('S-1', { dry: true });
  const api = env.repo.worktreesFor('S-1')[0]!.path;
  ruleFile(api);
  linter(api);
  await env.engine.agentDone({ runId: env.repo.liveRuns()[0]!.id }, { status: 'pass', summary: 'built' });
  await env.engine.idle();
  expect(linterCalls(runCheck)).toHaveLength(1);
});

test('the linters, their rule files, binaries and arguments are the fixed ones', () => {
  expect(LINTERS.map(l => [l.name, l.files, l.bins])).toEqual([
    ['dependency-cruiser', ['.dependency-cruiser.js', '.dependency-cruiser.cjs', '.dependency-cruiser.mjs', '.dependency-cruiser.json'], ['node_modules/.bin/depcruise']],
    ['import-linter', ['.importlinter'], ['.venv/bin/lint-imports', 'venv/bin/lint-imports']],
  ]);
  expect(LINTERS[0]!.args('.dependency-cruiser.js', 'src')).toEqual(['--config', '.dependency-cruiser.js', '--output-type', 'err', 'src']);
  expect(LINTERS[1]!.args('.importlinter', 'src')).toEqual(['--config', '.importlinter']);
});

// The command is a string for `sh -c`, as a check's is. Every part of it is quoted by construction (`quote`), so nothing in a worktree's
// path or a file's name is read by the shell: proven with the real runner and a stand-in linter that prints its arguments.
test('the command reaches the linter as the exact arguments, whatever the path and the file name hold', async () => {
  const hostile = 'it\'s a "dir" $(touch pwned) `touch pwned2` ; touch pwned3 #';
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), 'drover-rules-'))), hostile);
  scratch.push(dirname(dir));
  mkdirSync(dir);
  linter(dir, DEPCRUISE, '#!/bin/sh\nprintf \'%s\\n\' "$0" "$@"\n');
  const file = 'a b\'c"$(touch pwned4)`touch pwned5`;x.cjs';
  const command = ruleCommand(join(dir, DEPCRUISE), LINTERS[0]!.args(file, 'src'));
  const r = await realRunCheck(command, dir, 10_000).result;
  expect(r).toMatchObject({ code: 0, timedOut: false });
  expect(r.output).toBe([join(dir, DEPCRUISE), '--config', file, '--output-type', 'err', 'src', ''].join('\n'));
  expect(readdirSync(dir)).toEqual(['node_modules']); // nothing was touched
  expect(readdirSync(dirname(dir))).toEqual([hostile]);
});
