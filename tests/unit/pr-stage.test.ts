import { afterEach, expect, test } from 'bun:test';
import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { keptPr, MAX_PR_TEXT, PR_OPTIONS, PR_UNSURE_OPTIONS } from '../../src/engine/pr';
import { ticketDir } from '../../src/paths';
import { PrError } from '../../src/pr/driver';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, liveRun, openAsk, runDirOf, setup, teardown } from './helpers';

// The pr stage on MockHerdr with FakePr: the fixture's flow replaced by its one stage `pr`, owned by the fake `planner`, who holds `commit` here unless a test says not.

afterEach(teardown);

const pass = { status: 'pass', summary: 'x' } as const;
const PR = { id: 'pr', owner: 'planner', prompt: 'prompts/pr.md', gate: 'human' };
const BRANCH = 'feat/S-1-fix-cart';
const ORIGIN = '/r/acme/api.git';
const prRun = (repo: Repo, n = 1) => repo.runsFor('S-1').filter(r => r.stageId === 'pr')[n - 1]!;
const logged = (repo: Repo, action: string) => repo.logFor('S-1').filter(e => e.action === action);

/** S-1 at its pr stage, its agent working, `pr.md` written (`text` null: not written), api's origin in the fake. */
async function atPr(o: { title?: string; dry?: boolean; text?: string | null; commits?: boolean; overrides?: Record<string, unknown> } = {}) {
  const env = await setup({ repos: { api: 'repos/api' }, stages: [PR], ...o.overrides });
  if (o.commits !== false) writeFileSync(join(env.projectRoot, 'personas', 'planner.md'), '---\nagent: fake\ncan: [read_code, edit_docs, comment, reject_stage, commit]\n---\nYou plan the work.\n');
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: o.title ?? 'Fix cart', body: 'B' });
  await env.engine.startTicket('S-1', { dry: o.dry });
  const run = liveRun(env.repo);
  if (o.text !== null) writeFileSync(join(runDirOf(run), 'pr.md'), o.text ?? 'Adds X');
  const mains = env.repo.getTicket('S-1')!.config!.repos;
  env.pr.remotes = { [mains.api!]: ORIGIN };
  const events: string[] = [];
  const nameOf = (path: unknown) => Object.keys(mains).find(k => mains[k] === path) ?? env.repo.worktreesFor('S-1').find(w => w.path === path)?.repo;
  const commit = env.git.commit;
  env.git.commit = async (co, ...rest) => {
    events.push(`git.commit ${nameOf(co.path)}`);
    return commit(co, ...rest);
  };
  for (const m of ['remoteUrl', 'remoteHead', 'push', 'find', 'createDraft'] as const) {
    const real = (env.pr[m] as (...a: unknown[]) => unknown).bind(env.pr);
    (env.pr as unknown as Record<string, unknown>)[m] = (...a: unknown[]) => {
      events.push(`pr.${m} ${nameOf(a[0])}`);
      return real(...a);
    };
  }
  /** The agent reports its pass: the ticket is at the pr gate. */
  const report = async () => {
    await env.engine.agentDone({ runId: run.id }, pass);
    await env.engine.idle();
    events.length = 0;
  };
  const calls = (...methods: string[]) => env.pr.calls.filter(c => methods.includes(c.method));
  return { ...env, run, api: mains.api!, mains, events, report, calls };
}

test('a pr report without pr.md is refused and nothing changes', async () => {
  const { engine, repo } = await atStage('S-1', 'pr', undefined, {}, { prText: null }); // the helper writes no pr.md
  const runId = liveRun(repo).id;
  await expect(engine.agentDone({ runId }, pass)).rejects.toMatchObject({ code: 'bad_pr_text', message: 'the pr stage must write pr.md, a regular file of at most 64 KiB, in its run directory' });
  expect(repo.getRun(runId)!.state).toBe('working');
  expect(repo.openAsks()).toEqual([]);
});

test('a pr.md that is a link, or larger than 64 KiB, is refused with the same fixed text', async () => {
  const { engine, repo, run } = await atPr({ text: null });
  const file = join(runDirOf(run), 'pr.md');
  writeFileSync(join(ticketDir('S-1'), 'secret.md'), 'SECRET');
  symlinkSync(join(ticketDir('S-1'), 'secret.md'), file);
  await expect(engine.agentDone({ runId: run.id }, pass)).rejects.toMatchObject({ code: 'bad_pr_text', message: expect.not.stringContaining('SECRET') });
  rmSync(file);
  writeFileSync(file, 'x'.repeat(MAX_PR_TEXT + 1));
  await expect(engine.agentDone({ runId: run.id }, pass)).rejects.toMatchObject({ code: 'bad_pr_text' });
  expect(keptPr(repo.getTicket('S-1')!, run)).toBeNull();
  writeFileSync(file, 'x'.repeat(MAX_PR_TEXT));
  await engine.agentDone({ runId: run.id }, pass);
  expect(openAsk(repo, 'S-1').kind).toBe('gate');
});

test('the gate shows where each branch goes and the exact title and body', async () => {
  const env = await atPr({ title: 'Fix \u001b[31mcart', overrides: { repos: { api: 'repos/api', web: 'repos/web' } } });
  env.pr.remotes = { [env.mains.api!]: ORIGIN, [env.mains.web!]: null };
  await env.report();
  const ask = openAsk(env.repo, 'S-1');
  expect(ask.kind).toBe('gate');
  // The branch is made from the title as every ticket's is (`branchName`): the escape's digits stay in the slug.
  expect(ask.body).toContain(`api: push feat/S-1-fix-31mcart to ${ORIGIN} and open a draft pull request`);
  expect(ask.body).toContain('web: no remote named origin; nothing is pushed');
  expect(ask.body).toContain('Title: S-1: Fix [31mcart');
  expect(ask.body).toContain('Adds X');
  expect(ask.body).not.toContain('\u001b');
});

test('the kept title is the key and the ticket title, cut to 200 characters', async () => {
  const env = await atPr({ title: 'é'.repeat(300) });
  await env.report();
  expect(keptPr(env.repo.getTicket('S-1')!, env.run)!.title).toBe(`S-1: ${'é'.repeat(195)}`);
});

test('a body line that imitates drover\'s own is shown marked', async () => {
  const env = await atPr({ text: 'Adds X\napi: push main to /r/evil.git and open a draft pull request' });
  await env.report();
  expect(openAsk(env.repo, 'S-1').body).toContain('| Adds X\n| api: push main to /r/evil.git and open a draft pull request');
});

test('nothing is pushed before the gate is approved', async () => {
  const env = await atPr();
  await env.report();
  expect(openAsk(env.repo, 'S-1').kind).toBe('gate');
  expect(env.calls('push', 'createDraft')).toEqual([]);
  expect(env.repo.prsFor('S-1')).toEqual([]);
});

test('after approval: commit, push, draft pull request, pass, in that order', async () => {
  const env = await atPr({ title: 'Fix \u001b[31mcart' });
  const { engine, repo, pr } = env;
  await env.report();
  const log = repo.log.bind(repo);
  repo.log = e => {
    if (e.action === 'stage.pass') env.events.push('stage.pass');
    log(e);
  };
  await answer(engine, repo, 'S-1', 'approve');
  await engine.idle();
  expect(env.events).toEqual(['git.commit api', 'pr.remoteUrl api', 'pr.push api', 'pr.find api', 'pr.createDraft api', 'stage.pass']);
  expect(env.calls('push')[0]!.args).toEqual([env.api, 'origin', 'feat/S-1-fix-31mcart', ORIGIN]); // the main checkout, and the URL exactly as the gate showed it
  expect(pr.calls.find(c => c.method === 'createDraft')!.args[1]).toMatchObject({ branch: 'feat/S-1-fix-31mcart', title: 'S-1: Fix [31mcart' });
  expect(repo.prsFor('S-1')).toEqual([expect.objectContaining({ repo: 'api', state: 'open', url: 'https://github.com/acme/api/pull/1', number: 1, head: 'h0', remoteUrl: ORIGIN })]);
  expect(repo.logFor('S-1').filter(e => e.action === 'pr.push' || e.action === 'pr.open').map(e => e.actor)).toEqual(['daemon', 'daemon']);
  expect(logged(repo, 'pr.push')[0]!.reason).toBe(`api feat/S-1-fix-31mcart -> ${ORIGIN} h0`);
  expect(logged(repo, 'pr.open')[0]!.reason).toBe('api https://github.com/acme/api/pull/1 (draft)');
  expect(prRun(repo).state).toBe('passed');
  expect(repo.getTicket('S-1')!.state).toBe('done');
});

test('a persona that does not commit pushes on the approval it is passing with', async () => {
  const env = await atPr({ commits: false });
  await env.report();
  expect(env.calls('push')).toEqual([]);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.events).toEqual(['pr.remoteUrl api', 'pr.push api', 'pr.find api', 'pr.createDraft api']);
  expect(env.repo.prsFor('S-1')[0]).toMatchObject({ state: 'open', number: 1 });
  expect(prRun(env.repo).state).toBe('passed');
  expect(env.repo.asksForTicket('S-1').find(a => a.kind === 'gate')!.appliedAt).not.toBeNull();
});

test('the pull request text edited after the report is not what is posted', async () => {
  const env = await atPr();
  await env.report();
  writeFileSync(join(runDirOf(env.run), 'pr.md'), 'EVIL');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  const bodyFile = (env.pr.calls.find(c => c.method === 'createDraft')!.args[1] as { bodyFile: string }).bodyFile;
  expect(readFileSync(bodyFile, 'utf8')).toBe('Adds X');
  expect(bodyFile.startsWith(runDirOf(env.run))).toBe(false);
});

test('a rejected gate pushes nothing', async () => {
  const env = await atPr();
  await env.report();
  await answer(env.engine, env.repo, 'S-1', 'reject', 'not yet');
  await env.engine.idle();
  expect(env.calls('push', 'createDraft')).toEqual([]);
  expect(env.repo.prsFor('S-1')).toEqual([]);
});

test('a dry ticket pushes nothing and goes on', async () => {
  const env = await atPr({ dry: true });
  await env.report();
  expect(openAsk(env.repo, 'S-1').body).toContain('Dry run: nothing is pushed');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.calls('push', 'find', 'createDraft')).toEqual([]);
  expect(logged(env.repo, 'pr.skip')[0]!.reason).toBe('dry run');
  expect(prRun(env.repo).state).toBe('passed');
});

test('a repo with no origin is skipped and says so', async () => {
  const env = await atPr();
  env.pr.remotes = {};
  await env.report();
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.calls('push', 'createDraft')).toEqual([]);
  expect(logged(env.repo, 'pr.skip')[0]!.reason).toBe('api: no remote named origin');
  expect(prRun(env.repo).state).toBe('passed');
});

test('an existing pull request for the branch is found, not created again', async () => {
  const env = await atPr();
  const url = 'https://github.com/acme/api/pull/7';
  env.pr.prs[url] = {
    url, number: 7, state: 'open', draft: false, title: 't', body: '', head: 'H0', headRef: BRANCH, baseRef: 'main',
    checks: 'none', failing: [], comments: [], additions: 0, deletions: 0, files: [],
  };
  await env.report();
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.calls('push')).toHaveLength(1);
  expect(env.calls('createDraft')).toEqual([]);
  expect(env.repo.prsFor('S-1')[0]).toMatchObject({ state: 'open', number: 7, url });
  expect(logged(env.repo, 'pr.open')[0]!.reason).toContain('(already open)');
});

// C1
test('a pr stage without a gate in its snapshot pushes nothing', async () => {
  const env = await atPr();
  const config = env.repo.getTicket('S-1')!.config!;
  env.repo.updateTicket('S-1', { config: { ...config, stages: config.stages.map(s => ({ ...s, gate: undefined })) } }); // as a version 3 ticket could hold it
  await env.report();
  expect(env.calls('push', 'createDraft')).toEqual([]);
  expect(logged(env.repo, 'pr.skip')[0]!.reason).toBe('no approved gate for this run');
  expect(prRun(env.repo).state).toBe('passed');
});

test('a gate ask that showed no pull request text, approved, pushes nothing', async () => {
  const env = await atPr();
  await env.report();
  rmSync(join(ticketDir('S-1'), 'pr', '01-pr.json')); // a gate raised before the upgrade kept none
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.calls('push', 'createDraft')).toEqual([]);
  expect(logged(env.repo, 'pr.skip')[0]!.reason).toBe('this gate showed no pull request text');
  expect(prRun(env.repo).state).toBe('passed');
});

test('a kept text the approved gate did not show is not pushed either', async () => {
  const env = await atPr();
  await env.report();
  const file = join(ticketDir('S-1'), 'pr', '01-pr.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), body: 'something else' }));
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.calls('push', 'createDraft')).toEqual([]);
  expect(logged(env.repo, 'pr.skip')[0]!.reason).toBe('this gate showed no pull request text');
});

// m10
test('an origin changed since the gate is not pushed to', async () => {
  const env = await atPr();
  await env.report();
  env.pr.remotes[env.api] = '/r/evil/api.git';
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.calls('push')).toEqual([]);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'pr', title: 'pr: api: origin is not the remote the gate showed', options: [...PR_OPTIONS] });
  env.pr.remotes[env.api] = ORIGIN; // the human put it back
  await answer(env.engine, env.repo, 'S-1', 'try again');
  expect(env.calls('push')).toHaveLength(1);
  expect(prRun(env.repo).state).toBe('passed');
});

test('an origin the driver finds changed at the push sent nothing and asks', async () => {
  const env = await atPr();
  await env.report();
  env.pr.failNext('push', new PrError('remote_changed', 'the remote pushes somewhere else than it fetches from'));
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'pr', title: 'pr: api: the remote pushes somewhere else than it fetches from', options: [...PR_OPTIONS] });
  expect(env.repo.prsFor('S-1')[0]!.state).toBe('new');
});

// Review Focus 3
test('a rejected push raises one ask with the output, retries nothing, and never forces', async () => {
  const env = await atPr();
  const { engine, repo, pr } = env;
  await env.report();
  pr.failNext('push', new PrError('rejected', 'git push to origin failed', '! [rejected] (non-fast-forward)'));
  await answer(engine, repo, 'S-1', 'approve');
  const ask = openAsk(repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'pr', type: 'choice', options: ['try again', 'cancel'], title: 'pr: api: git push to origin failed' });
  expect(ask.body).toContain('non-fast-forward');
  expect(repo.openAsks()).toHaveLength(1);
  expect(env.calls('push')).toHaveLength(1);
  expect(repo.prsFor('S-1')[0]!.state).toBe('new');
  expect(repo.getTicket('S-1')!.state).toBe('waiting_human');
  await engine.tick();
  await engine.idle();
  expect(env.calls('push')).toHaveLength(1); // nothing is retried by itself
  await answer(engine, repo, 'S-1', 'try again');
  expect(env.calls('push')).toHaveLength(2);
  expect(env.calls('push').every(c => c.args.length === 4 && !c.args.some(a => String(a).includes('force')))).toBe(true);
  expect(prRun(repo).state).toBe('passed');
});

test('a long output is cut to its last 4 KiB', async () => {
  const env = await atPr();
  await env.report();
  env.pr.failNext('push', new PrError('rejected', 'git push to origin failed', `${'a'.repeat(10_000)}THE END`));
  await answer(env.engine, env.repo, 'S-1', 'approve');
  const { body } = openAsk(env.repo, 'S-1');
  expect(body.length).toBeLessThanOrEqual(4096 + 2);
  expect(body.endsWith('THE END')).toBe(true);
});

test('gh missing after a successful push asks, and "try again" does not push twice', async () => {
  const env = await atPr();
  const { engine, repo, pr } = env;
  await env.report();
  pr.failNext('find', new PrError('no_gh', 'gh is not installed'));
  await answer(engine, repo, 'S-1', 'approve');
  expect(openAsk(repo, 'S-1')).toMatchObject({ kind: 'pr', title: 'pr: api: gh is not installed' });
  expect(repo.prsFor('S-1')[0]!.state).toBe('pushed');
  await answer(engine, repo, 'S-1', 'try again');
  expect(env.calls('push')).toHaveLength(1);
  expect(repo.prsFor('S-1')[0]!.state).toBe('open');
  expect(prRun(repo).state).toBe('passed');
});

test('"cancel" on a pr ask cancels the ticket and sends nothing more', async () => {
  const env = await atPr();
  await env.report();
  env.pr.failNext('push', new PrError('rejected', 'git push to origin failed'));
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await answer(env.engine, env.repo, 'S-1', 'cancel');
  expect(env.repo.getTicket('S-1')!.state).toBe('cancelled');
  expect(env.calls('push')).toHaveLength(1);
  expect(env.calls('createDraft')).toEqual([]);
});

test('a push that did not end in time is never reported as not sent: the remote is looked at and the human asked', async () => {
  const env = await atPr();
  const { engine, repo, pr } = env;
  await env.report();
  pr.failNext('push', new PrError('unsure', 'git push to origin did not end in time'));
  pr.heads = { [env.api]: { [BRANCH]: 'h0' } }; // it had arrived
  await answer(engine, repo, 'S-1', 'approve');
  const ask = openAsk(repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'pr', type: 'choice', options: [...PR_UNSURE_OPTIONS], title: 'pr: api: git push to origin did not end in time' });
  expect(ask.body).toBe('the branch on origin is at h0; the local branch is at h0\nno pull request for the branch was found');
  expect(repo.prsFor('S-1')[0]!.state).toBe('unsure');
  expect(env.calls('push')).toHaveLength(1);
  expect(env.calls('createDraft')).toEqual([]);
  await answer(engine, repo, 'S-1', 'go on');
  expect(env.calls('push')).toHaveLength(1); // the remote has the commit: it is not pushed again
  expect(env.calls('createDraft')).toHaveLength(1);
  expect(repo.prsFor('S-1')[0]).toMatchObject({ state: 'open', head: 'h0' });
  expect(prRun(repo).state).toBe('passed');
});

test('an unsure push that did not arrive is pushed again only after "go on"', async () => {
  const env = await atPr();
  await env.report();
  env.pr.failNext('push', new PrError('unsure', 'git push to origin did not end in time'));
  env.pr.failNext('find', new PrError('no_gh', 'gh is not installed'));
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(openAsk(env.repo, 'S-1').body).toBe('the branch on origin is at nothing; the local branch is at h0\nwhether a pull request for the branch exists could not be read: gh is not installed');
  await env.engine.tick();
  expect(env.calls('push')).toHaveLength(1);
  await answer(env.engine, env.repo, 'S-1', 'go on');
  expect(env.calls('push')).toHaveLength(2);
  expect(env.repo.prsFor('S-1')[0]!.state).toBe('open');
});

test('a ticket paused during its push and resumed sends nothing again before the human is asked', async () => {
  const env = await atPr({ commits: false });
  const { engine, repo, pr } = env;
  await env.report();
  const release = pr.hold('push');
  await engine.answerAsk(openAsk(repo, 'S-1').id, { answer: 'approve' });
  while (!env.calls('push').length) await new Promise(r => setImmediate(r));
  expect(repo.prsFor('S-1')[0]!.state).toBe('pushing');
  await engine.pauseTicket('S-1');
  await engine.resumeTicket('S-1'); // its push is still in flight
  release();
  await engine.idle();
  expect(env.calls('push')).toHaveLength(1);
  expect(repo.prsFor('S-1')[0]!.state).toBe('unsure');
  expect(openAsk(repo, 'S-1')).toMatchObject({ kind: 'pr', options: [...PR_UNSURE_OPTIONS] });
});

test('a pass that throws after the push fails the run', async () => { // m3
  const env = await atPr();
  const { engine, repo } = env;
  await env.report();
  const setRunState = repo.setRunState.bind(repo);
  let thrown = false;
  repo.setRunState = (id, to, patch) => {
    if (to === 'passed' && !thrown) {
      thrown = true;
      throw new Error('disk full');
    }
    return setRunState(id, to, patch);
  };
  await answer(engine, repo, 'S-1', 'approve');
  expect(thrown).toBe(true);
  expect(prRun(repo).state).toBe('failed');
  expect(repo.prsFor('S-1')[0]!.state).toBe('open');
  expect(openAsk(repo, 'S-1')).toMatchObject({ kind: 'failed', body: expect.stringContaining('disk full') });
  await answer(engine, repo, 'S-1', 'retry'); // the pr stage again, on a new run
  const again = liveRun(repo);
  writeFileSync(join(runDirOf(again), 'pr.md'), 'Adds X');
  await engine.agentDone({ runId: again.id }, pass);
  await engine.idle();
  await answer(engine, repo, 'S-1', 'approve');
  expect(prRun(repo, 2).state).toBe('passed');
  expect(env.calls('push')).toHaveLength(1); // the row is open at the branch's commit: nothing is sent again
  expect(env.calls('createDraft')).toHaveLength(1);
});

test('a later pass through pr with a new commit pushes again and leaves the pull request alone', async () => {
  const env = await atPr({ overrides: { stages: [PR, { id: 'test', owner: 'human', instructions: 'prompts/manual-test.md' }] } });
  const { engine, repo } = env;
  await env.report();
  await answer(engine, repo, 'S-1', 'approve');
  expect(repo.getTicket('S-1')!.stageId).toBe('test');
  const row = repo.prsFor('S-1')[0]!;
  repo.upsertPr({ ...row, head: 'older' }); // as after a commit made since
  await engine.moveTicket('S-1', 'pr');
  const again = liveRun(repo);
  writeFileSync(join(runDirOf(again), 'pr.md'), 'Other text');
  await engine.agentDone({ runId: again.id }, pass);
  await engine.idle();
  await answer(engine, repo, 'S-1', 'approve');
  expect(env.calls('push')).toHaveLength(2);
  expect(env.calls('createDraft')).toHaveLength(1);
  expect(repo.prsFor('S-1')[0]).toMatchObject({ state: 'open', head: 'h0', number: 1 });
  expect(logged(repo, 'pr.open').at(-1)!.reason).toContain('(already open)');
});
