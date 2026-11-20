import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliPath } from '../../src/agents/channel';
import { decide, type Decision } from '../../src/daemon/agents';
import { type Judge, startJudge } from '../../src/daemon/judge';
import { budgetReader, ticketUsage } from '../../src/engine/budget';
import { Engine } from '../../src/engine/engine';
import type { Repo } from '../../src/store/repo';
import type { StageRun } from '../../src/types';
import { call } from '../../src/daemon/client';
import { main } from '../../src/cli/main';
import { serve, stopServers } from './helpers-server';
import { answer, checks, fakeGit, liveRun, openAsk, setup, teardown } from './helpers';

const judges: Judge[] = [];
const temps: string[] = [];
const home = process.env.HOME;
afterEach(async () => {
  for (const j of judges.splice(0)) j.stop();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  process.env.HOME = home;
  await stopServers();
  teardown();
});

const CLAUDE = (can = 'read_code, edit_code, run_tests') => `---\nagent: claude\ncan: [${can}]\n---\nSmall.\n`;
const OVER = 'drover: This ticket is over its token budget. Stop and wait.';
const asst = (id: string, tokens: number, cacheRead = 0) =>
  `${JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: tokens, cache_creation_input_tokens: 0, cache_read_input_tokens: cacheRead, output_tokens: 0 } } })}\n`;
const BODY = (total: string, cap: string, cache = '0') => `${total} of ${cap} tokens (input and output; ${cache} cache-read tokens are not counted).`;

/** A session record of the run, as the hook stored its path; written by the "agent" with `say`. */
function transcript(repo: Repo, run: StageRun): (line: string) => void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'drover-session-')));
  temps.push(dir);
  const file = join(dir, `${run.id}.jsonl`);
  writeFileSync(file, '');
  repo.updateRun(run.id, { transcript: file });
  return line => appendFileSync(file, line);
}

/** Ticket `key` at its only stage, build, run by a `claude` minimalist, with `tokens_per_ticket` 1000; a budget reader on its store. */
async function atBuild(key = 'S-1', overrides: Record<string, unknown> = {}) {
  const env = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }], limits: { tokens_per_ticket: 1000 }, ...overrides });
  writeFileSync(`${env.projectRoot}/personas/minimalist.md`, CLAUDE());
  await env.engine.addTicket({ project: 'shop', key, title: 'T', body: 'B' });
  await env.engine.startTicket(key);
  const run = liveRun(env.repo);
  const budget = budgetReader(env.repo, env.engine);
  /** One daemon tick of the budget reader, and what it queued. */
  const tick = async () => {
    await budget.refresh();
    await env.engine.idle();
  };
  return { ...env, run, say: transcript(env.repo, run), tick, budget };
}

const sentKeys = (env: { herdr: { calls: { method: string; args: unknown[] }[] } }) => env.herdr.calls.filter(c => c.method === 'sendKeys');
const promptsTo = (env: { herdr: { prompts(p: string): string[] } }, run: StageRun) => env.herdr.prompts(run.paneId!).slice(1); // after the launch prompt

function judge(env: { git: Parameters<typeof startJudge>[0] }): Judge {
  const j = startJudge(env.git);
  judges.push(j);
  return j;
}
const bash = async (env: Awaited<ReturnType<typeof atBuild>>, command: string, extra: Record<string, unknown> = {}): Promise<Decision> => {
  const api = realpathSync(env.repo.worktreesFor('S-1').find(w => w.repo === 'api')!.path);
  const d = await decide({ repo: env.repo, engine: env.engine, judge: judge(env) }, liveRun(env.repo),
    { agent: 'claude', payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: api, ...extra } });
  await env.engine.idle();
  return d;
};
const message = (d: Decision) => (d.decision === 'deny' ? d.message : 'allowed');

test('reaching the cap pauses the ticket and asks once', async () => {
  const env = await atBuild();
  env.say(asst('m1', 400));
  await env.tick();
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.getRun(env.run.id)).toMatchObject({ tokens: 400, cacheTokens: 0 });
  env.say(asst('m2', 600));
  await env.tick();
  expect(openAsk(env.repo, 'S-1')).toMatchObject({
    kind: 'budget', type: 'approve', runId: env.run.id, title: 'S-1 is over its token budget', body: BODY('1,000', '1,000'),
  });
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(sentKeys(env)).toEqual([{ method: 'sendKeys', args: [env.run.paneId, ['esc']] }]);
  await env.tick();
  env.say(asst('m3', 50));
  await env.tick();
  expect(env.repo.openAsks()).toHaveLength(1);
  expect(sentKeys(env)).toHaveLength(1);
  // Its timers stopped: no nudge and no stop, however long the human takes.
  env.clock.t += 400 * 60_000;
  await env.engine.tick();
  await env.engine.idle();
  expect(promptsTo(env, env.run)).toEqual([]);
  expect(env.repo.openAsks()).toHaveLength(1);
});

test('cache reads are shown, not counted', async () => {
  const env = await atBuild();
  env.say(asst('m1', 999, 50_000));
  await env.tick();
  expect(env.repo.openAsks()).toEqual([]);
  env.say(asst('m2', 1, 70_000));
  await env.tick();
  expect(openAsk(env.repo, 'S-1').body).toBe(BODY('1,000', '1,000', '120,000'));
});

test('over budget, the hook denies everything but the drover command', async () => {
  const env = await atBuild();
  env.repo.updateRun(env.run.id, { tokens: 1000, cacheTokens: 0 }); // the total as the reader stores it; no ask yet
  expect(env.repo.openAsks()).toEqual([]);
  expect(message(await bash(env, 'ls'))).toBe(OVER);
  expect(message(await bash(env, 'git push'))).toBe(OVER); // and no grant ask is raised for it
  expect(await bash(env, `${cliPath(env.run.id)} ask --type question --title "x"`)).toEqual({ decision: 'allow' });
  expect(env.repo.grantsForTicket('S-1')).toEqual([]);
  env.say(asst('m1', 1000));
  await env.tick();
  expect(openAsk(env.repo, 'S-1').kind).toBe('budget');
  expect(message(await bash(env, 'ls'))).toBe(OVER);
});

test('the transcript the hook stored is what is read', async () => {
  const env = await atBuild();
  env.repo.updateRun(env.run.id, { transcript: null });
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), 'drover-home-')));
  temps.push(process.env.HOME);
  const file = join(process.env.HOME, '.claude/projects/x/s.jsonl');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, asst('m1', 1200));
  expect(await bash(env, 'ls', { transcript_path: file })).toEqual({ decision: 'allow' });
  await env.tick();
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'budget', body: BODY('1,200', '1,000') });
});

test('approve grants one more budget, not no budget', async () => {
  const env = await atBuild();
  env.say(asst('m1', 1000));
  await env.tick();
  const first = openAsk(env.repo, 'S-1');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', budgetGrants: 1 });
  expect(env.repo.getAsk(first.id)).toMatchObject({ appliedAt: expect.any(Number), deliveredAt: expect.any(Number) });
  expect(promptsTo(env, env.run)).toEqual(['The token budget was extended. Carry on.']);
  expect(await bash(env, 'ls')).toEqual({ decision: 'allow' });
  env.say(asst('m2', 999));
  await env.tick();
  expect(env.repo.openAsks()).toEqual([]);
  env.say(asst('m3', 1));
  await env.tick();
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'budget', body: BODY('2,000', '2,000') });
  expect(sentKeys(env)).toHaveLength(2);
});

test('reject pauses the ticket; resumed while still over its cap, it is asked about again', async () => {
  const env = await atBuild();
  env.say(asst('m1', 1000));
  await env.tick();
  await answer(env.engine, env.repo, 'S-1', 'reject');
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'paused', budgetGrants: 0 });
  expect(promptsTo(env, env.run)).toEqual([]);
  expect(message(await bash(env, 'ls'))).toContain('is paused by a human');
  await env.engine.resumeTicket('S-1');
  await env.engine.idle();
  expect(message(await bash(env, 'ls'))).toBe(OVER);
  await env.tick();
  expect(openAsk(env.repo, 'S-1').kind).toBe('budget');
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
});

test('a paused ticket stays paused when its ask is raised; an approval is told at resume', async () => {
  const env = await atBuild();
  await env.engine.pauseTicket('S-1');
  env.say(asst('m1', 1000));
  await env.tick();
  expect(openAsk(env.repo, 'S-1').kind).toBe('budget');
  expect(env.repo.getTicket('S-1')!.state).toBe('paused');
  expect(sentKeys(env)).toHaveLength(1); // a paused agent may still be at work
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'paused', budgetGrants: 1 });
  expect(promptsTo(env, env.run)).toEqual([]);
  await env.engine.resumeTicket('S-1');
  await env.engine.idle();
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(promptsTo(env, env.run)).toEqual(['The token budget was extended. Carry on.']);
});

test('esc goes only to the run\'s own pane', async () => {
  const env = await atBuild();
  env.herdr.killPane(env.run.paneId!);
  env.say(asst('m1', 1000));
  await env.budget.refresh(); // the ask is raised before any review saw the pane go
  await env.engine.idle();
  expect(sentKeys(env)).toEqual([]);
});

test('a ticket of fake agents has unknown usage and no cap', async () => {
  const env = await serve({ limits: { tokens_per_ticket: 1000 } });
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1');
  const budget = budgetReader(env.repo, env.engine);
  for (let i = 0; i < 3; i++) await budget.refresh();
  await env.engine.idle();
  expect(env.repo.openAsks()).toEqual([]);
  expect(ticketUsage(env.repo, 'S-1')).toBeNull();
  const shown = await call<Record<string, unknown>>('ticket.show', { key: 'S-1' });
  expect(shown).toMatchObject({ tokens: null, cacheTokens: null, budget: null });
  expect((await call<Record<string, unknown>[]>('ticket.list', {}))[0]).toMatchObject({ key: 'S-1', tokens: null, cacheTokens: null, budget: null });
  const out: string[] = [];
  await main(['ticket', 'show', 'S-1'], { out: t => void out.push(t), err: () => {} });
  expect(out.join('').split('\n')[1]).toBe('tokens unknown');
});

test('ticket show and list carry the tokens, the cache reads and the budget', async () => {
  const env = await serve({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  writeFileSync(`${env.projectRoot}/personas/minimalist.md`, CLAUDE());
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1');
  env.repo.updateRun(liveRun(env.repo).id, { tokens: 1_204_331, cacheTokens: 9_880_112 });
  expect(await call('ticket.show', { key: 'S-1' })).toMatchObject({ tokens: 1_204_331, cacheTokens: 9_880_112, budget: 2_000_000 });
  expect((await call<Record<string, unknown>[]>('ticket.list', {}))[0]).toMatchObject({ tokens: 1_204_331, cacheTokens: 9_880_112, budget: 2_000_000 });
  const out: string[] = [];
  await main(['ticket', 'show', 'S-1'], { out: t => void out.push(t), err: () => {} });
  expect(out.join('').split('\n')[1]).toBe('tokens 1,204,331 of 2,000,000 (cache 9,880,112)');
});

test('tokens of ended runs still count, read once more after the run ended', async () => {
  const env = await atBuild('S-1', { stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }, { id: 'review', owner: 'minimalist', prompt: 'prompts/review.md' }] });
  env.say(asst('m1', 500));
  await env.tick();
  env.say(asst('m2', 100)); // written just before it passed: not read while it was live
  await env.engine.agentDone({ runId: env.run.id }, { status: 'pass', summary: 'ok' });
  await env.engine.idle();
  const second = liveRun(env.repo);
  expect(second.stageId).toBe('review');
  const say = transcript(env.repo, second);
  say(asst('n1', 300));
  await env.tick();
  expect(env.repo.getRun(env.run.id)!.tokens).toBe(600);
  expect(env.repo.openAsks()).toEqual([]);
  say(asst('n2', 100));
  await env.tick();
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ runId: second.id, body: BODY('1,000', '1,000') });
});

test('a daemon restart after a budget answer carries it out once', async () => {
  for (const word of ['approve', 'reject']) {
    const env = await atBuild();
    env.say(asst('m1', 1000));
    await env.tick();
    const ask = openAsk(env.repo, 'S-1');
    env.repo.answerAsk(ask.id, word, null); // the daemon died right after storing the answer
    const restart = async () => {
      const engine = new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, git: fakeGit(env.repo) });
      await engine.reconcile();
      await engine.idle();
    };
    await restart();
    await restart();
    expect(env.repo.getAsk(ask.id)!.appliedAt).not.toBeNull();
    expect(env.repo.logFor('S-1').filter(e => e.action === 'ask.apply')).toHaveLength(1);
    if (word === 'approve') {
      expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', budgetGrants: 1 });
      expect(promptsTo(env, env.run).filter(p => p.startsWith('The token budget'))).toHaveLength(1);
    } else {
      expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'paused', budgetGrants: 0 });
    }
    teardown();
  }
});

test('project add warns about agents with unknown usage', async () => {
  const env = await serve();
  writeFileSync(`${env.projectRoot}/personas/skeptic.md`, '---\nagent: opencode\ncan: [read_code, comment, reject_stage]\n---\nBugs.\n');
  writeFileSync(`${env.projectRoot}/personas/planner.md`, '---\nagent: cursor\ncan: [read_code]\n---\nPlans.\n');
  writeFileSync(`${env.projectRoot}/personas/minimalist.md`, CLAUDE());
  const warn = (name: string, agent: string) =>
    `persona ${name} (${agent}): token usage is unknown, so the token budget does not apply to its stages; its model and effort settings are not passed on`;
  const added = await call<{ warnings: string[] }>('project.add', { path: env.projectRoot });
  expect(added.warnings.sort()).toEqual([warn('planner', 'cursor'), warn('skeptic', 'opencode')]);
  const out: string[] = [];
  await main(['project', 'add', env.projectRoot], { out: t => void out.push(t), err: () => {} });
  expect(out.join('').trimEnd().split('\n').slice(1).sort()).toEqual([warn('planner', 'cursor'), warn('skeptic', 'opencode')]);
});

test('a claude persona run counts against max_agents', async () => {
  const env = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }], limits: { max_agents: 1 } });
  writeFileSync(`${env.projectRoot}/personas/minimalist.md`, CLAUDE());
  for (const key of ['A', 'B']) {
    await env.engine.addTicket({ project: 'shop', key, title: 'T', body: 'B' });
    await env.engine.startTicket(key);
  }
  expect(env.herdr.calls.filter(c => c.method === 'startAgent')).toHaveLength(1);
  expect(env.repo.getTicket('A')!.state).toBe('active');
  expect(env.repo.getTicket('B')!.state).toBe('queued');
});
