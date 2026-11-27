import { afterEach, expect, test } from 'bun:test';
import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ctlDir } from '../../src/agents/channel';
import { CHECK_PGID } from '../../src/engine/check';
import { SUMMARY_HEADING } from '../../src/engine/heading';
import { keptPr, MAX_PR_TEXT, PR_OPTIONS, PR_UNSURE_OPTIONS } from '../../src/engine/pr';
import { ticketDir } from '../../src/paths';
import { PrError } from '../../src/pr/driver';
import { realPr } from '../../src/pr/real';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, crashable, crashAt, liveRun, openAsk, runDirOf, setup, teardown } from './helpers';
import { sh } from './helpers-pr';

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
  env.pr.test = true; // a local repository stands in for github.com, as for the real driver in its test mode: any other origin refuses the report
  const events: string[] = [];
  const pgids: unknown[] = []; // where each push, find and createDraft was told to record its process group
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
      if (m === 'push') pgids.push(a[5]);
      if (m === 'find') pgids.push(a[2]);
      if (m === 'createDraft') pgids.push((a[1] as { pgidFile?: string }).pgidFile);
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
  return { ...env, run, api: mains.api!, mains, events, pgids, report, calls };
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
  expect(env.events).toEqual(['git.commit api', 'pr.remoteUrl api', 'pr.push api', 'pr.remoteUrl api', 'pr.find api', 'pr.remoteUrl api', 'pr.createDraft api', 'stage.pass']); // P-F8: origin is read again before each gh call
  expect(env.calls('push')[0]!.args).toEqual([env.api, 'origin', 'feat/S-1-fix-31mcart', ORIGIN, 'h0']); // the main checkout, the URL exactly as the gate showed it, and the commit that was checked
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
  expect(env.events).toEqual(['pr.remoteUrl api', 'pr.push api', 'pr.remoteUrl api', 'pr.find api', 'pr.remoteUrl api', 'pr.createDraft api']);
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
  expect(env.calls('push').every(c => c.args.length === 5 && !c.args.some(a => String(a).includes('force')))).toBe(true);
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

test('a daemon that dies right after a push it did not record asks after the restart, and "go on" does not push again', async () => {
  crashable();
  const env = await atPr();
  await env.report();
  const engine = await crashAt('pr.pushed', env, () => answer(env.engine, env.repo, 'S-1', 'approve'));
  expect(env.repo.prsFor('S-1')[0]!.state).toBe('unsure');
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'pr', options: [...PR_UNSURE_OPTIONS] });
  expect(openAsk(env.repo, 'S-1').body).toContain('the branch on origin is at h0; the local branch is at h0');
  await answer(engine, env.repo, 'S-1', 'go on');
  expect(env.calls('push')).toHaveLength(1);
  expect(env.calls('createDraft')).toHaveLength(1);
  expect(env.repo.prsFor('S-1')[0]).toMatchObject({ state: 'open', head: 'h0' });
  expect(prRun(env.repo).state).toBe('passed');
});

test('a daemon that dies right after it created the draft pull request asks after the restart, and "go on" creates no second one', async () => {
  crashable();
  const env = await atPr();
  await env.report();
  const engine = await crashAt('pr.opened', env, () => answer(env.engine, env.repo, 'S-1', 'approve'));
  expect(env.repo.prsFor('S-1')[0]!.state).toBe('unsure');
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'pr', options: [...PR_UNSURE_OPTIONS] });
  await answer(engine, env.repo, 'S-1', 'go on');
  expect(env.calls('push')).toHaveLength(1);
  expect(env.calls('createDraft')).toHaveLength(1);
  expect(Object.keys(env.pr.prs)).toHaveLength(1);
  expect(env.repo.prsFor('S-1')[0]).toMatchObject({ state: 'open', url: 'https://github.com/acme/api/pull/1' });
  expect(prRun(env.repo).state).toBe('passed');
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

// ---- fix round 1: what is pushed is the commit and the trees the gate showed ----

const PLAIN_LINE = 'api: commit h0, 1 commit ahead of the main checkout, 0 files changed (+0 -0)';

test('the gate names the commit to be pushed and what it changes, as the daemon read them', async () => {
  const env = await atPr({ commits: false });
  env.git.ahead = async () => ({ commits: 2, files: 3, added: 10, deleted: 4 });
  await env.report();
  const { body } = openAsk(env.repo, 'S-1');
  expect(body).toContain(`api: push ${BRANCH} to ${ORIGIN} and open a draft pull request\napi: commit h0, 2 commits ahead of the main checkout, 3 files changed (+10 -4)\nTitle: S-1: Fix cart`);
  expect(keptPr(env.repo.getTicket('S-1')!, env.run)!.repos[0]).toMatchObject({ commit: 'h0', remoteUrl: ORIGIN });
});

test('the gate of a persona that commits says, for a repo this stage changed and for no other, that its changes go on top of the commit shown', async () => {
  const env = await atPr({ overrides: { repos: { api: 'repos/api', web: 'repos/web' } } });
  env.pr.remotes = { [env.mains.api!]: ORIGIN, [env.mains.web!]: '/r/acme/web.git' };
  env.git.edit(env.repo.worktreesFor('S-1').find(w => w.repo === 'api')!.path, [{ path: 'docs/notes.md', status: 'A' }]);
  await env.report();
  for (let i = 0; i < 5 && openAsk(env.repo, 'S-1').kind !== 'gate'; i++) await answer(env.engine, env.repo, 'S-1', 'approve');
  const lines = openAsk(env.repo, 'S-1').body.split('\n');
  expect(lines).toContain(`${PLAIN_LINE}; what this stage changed is committed on top of it before the push`);
  expect(lines).toContain(PLAIN_LINE.replace('api:', 'web:'));
  await answer(env.engine, env.repo, 'S-1', 'approve'); // and the text shown is still the kept one once the commit is made
  expect(env.repo.prsFor('S-1').map(r => `${r.repo} ${r.state}`)).toEqual(['api open', 'web open']);
  expect(env.repo.prsFor('S-1')[1]!.head).toBe('h0');
});

test('a branch head that moved after the gate was raised is not pushed', async () => { // review Critical 1, probe P1
  const env = await atPr({ commits: false });
  await env.report();
  const facts = env.git.facts;
  env.git.facts = async co => ({ ...(await facts(co))!, head: 'evil0000' }); // something committed on the branch after the gate was raised
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.calls('push', 'find', 'createDraft')).toEqual([]);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'pr', options: [...PR_OPTIONS], title: 'pr: api: the branch is not at the commit the gate showed' });
  expect(env.repo.prsFor('S-1').map(r => r.state)).toEqual(['new']);
  await answer(env.engine, env.repo, 'S-1', 'try again');
  expect(env.calls('push')).toEqual([]); // still not that commit: asked again, nothing sent
  expect(openAsk(env.repo, 'S-1').kind).toBe('pr');
  env.git.facts = facts; // the human took the commit off the branch
  await answer(env.engine, env.repo, 'S-1', 'try again');
  expect(env.calls('push')).toHaveLength(1);
  expect(prRun(env.repo).state).toBe('passed');
});

test('a commit on top of the one shown that the daemon did not make is not pushed either', async () => {
  const env = await atPr();
  await env.report();
  const facts = env.git.facts;
  env.git.facts = async co => ({ ...(await facts(co))!, head: 'c99' });
  const commitInfo = env.git.commitInfo;
  env.git.commitInfo = async (co, sha) => (sha === 'c99' ? { parents: ['h0'], subject: 'S-1: pr', tree: 'other' } : commitInfo(co, sha));
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.calls('push')).toEqual([]);
  expect(openAsk(env.repo, 'S-1').title).toBe('pr: api: the branch is not at the commit the gate showed');
});

test('changes the gate approved that are not committed are not passed off as pushed', async () => { // review Critical 1, probe P2
  const env = await atPr({ commits: false });
  env.git.edit(env.repo.worktreesFor('S-1')[0]!.path, [{ path: 'docs/notes.md', status: 'A' }]); // the planner may edit docs, and holds no commit here
  await env.report();
  for (let i = 0; i < 5 && openAsk(env.repo, 'S-1').kind !== 'gate'; i++) await answer(env.engine, env.repo, 'S-1', 'approve'); // any diff ask
  expect(openAsk(env.repo, 'S-1').subject).toBe('[["api","t1"]]');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.calls('push', 'createDraft')).toEqual([]);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'pr', title: 'pr: api: the branch does not hold what the gate approved: this stage\'s approved changes are not committed' });
  expect(prRun(env.repo).state).toBe('waiting_gate');
});

test('a persona that commits has its approved change committed on top of the commit shown, and that is pushed', async () => {
  const env = await atPr();
  env.git.edit(env.repo.worktreesFor('S-1')[0]!.path, [{ path: 'docs/notes.md', status: 'A' }]);
  await env.report();
  for (let i = 0; i < 5 && openAsk(env.repo, 'S-1').kind !== 'gate'; i++) await answer(env.engine, env.repo, 'S-1', 'approve');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.calls('push')).toHaveLength(1);
  const row = env.repo.prsFor('S-1')[0]!;
  expect(row).toMatchObject({ state: 'open' });
  expect(row.head).not.toBe('h0');
  expect(await env.git.commitInfo({ path: '', gitDir: '' }, row.head!)).toMatchObject({ parents: ['h0'], tree: 't1' });
});

test('worktrees judged again since the gate are not what it approved: nothing is pushed', async () => {
  const env = await atPr({ commits: false });
  await env.report();
  const rec = join(ticketDir('S-1'), 'diffs', '01-pr.json');
  const held = JSON.parse(readFileSync(rec, 'utf8'));
  held.end.web = { ...held.end.api, tree: 't7' }; // judged again, with something the gate's trees did not hold (api's own tree as it was: the gate's text stands)
  writeFileSync(rec, JSON.stringify(held));
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.calls('push')).toEqual([]);
  expect(openAsk(env.repo, 'S-1').title).toBe('pr: api: the worktrees are not what the gate approved (a commit hook may have changed the commit): run drover ticket move S-1 pr to be shown the gate again');
});

test('a row from another origin is not taken as done: the branch goes to the origin the gate showed', async () => { // review Minor 1, probe P3
  const env = await atPr({ overrides: { stages: [PR, { id: 'test', owner: 'human', instructions: 'prompts/manual-test.md' }] } });
  await env.report();
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.prsFor('S-1')[0]).toMatchObject({ state: 'open', remoteUrl: ORIGIN });
  env.pr.remotes[env.api] = '/r/other/api.git';
  await env.engine.moveTicket('S-1', 'pr');
  const again = liveRun(env.repo);
  writeFileSync(join(runDirOf(again), 'pr.md'), 'Other text');
  await env.engine.agentDone({ runId: again.id }, pass);
  await env.engine.idle();
  expect(openAsk(env.repo, 'S-1').body).toContain(`api: push ${BRANCH} to /r/other/api.git and open a draft pull request`);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.calls('push').map(c => c.args[3])).toEqual([ORIGIN, '/r/other/api.git']);
  expect(env.repo.prsFor('S-1')[0]).toMatchObject({ state: 'open', remoteUrl: '/r/other/api.git', url: 'https://github.com/other/api/pull/2' });
  expect(prRun(env.repo, 2).state).toBe('passed');
});

test.each(['cancel', 'pause'] as const)('a ticket that got a %s while gh looked for the pull request has none created afterwards', async how => { // review Important 1, probe P5
  const env = await atPr();
  await env.report();
  const release = env.pr.hold('find');
  await env.engine.answerAsk(openAsk(env.repo, 'S-1').id, { answer: 'approve' });
  while (!env.calls('find').length) await new Promise(r => setImmediate(r));
  expect(env.repo.prsFor('S-1')[0]!.state).toBe('opening');
  if (how === 'cancel') await env.engine.cancelTicket('S-1');
  else await env.engine.pauseTicket('S-1');
  release();
  await env.engine.idle();
  await new Promise(r => setTimeout(r, 20));
  expect(env.calls('createDraft')).toEqual([]);
  expect(env.pr.prs).toEqual({});
  if (how === 'cancel') return;
  await env.engine.resumeTicket('S-1'); // the row says a command was started: asked about, nothing sent
  await env.engine.tick();
  await env.engine.idle();
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'pr', options: [...PR_UNSURE_OPTIONS] });
  expect(env.calls('createDraft')).toEqual([]);
});

test('the shown-text check does not take the agent\'s summary for what drover showed', async () => { // review Minor 3
  const env = await atPr({ commits: false });
  const shown = `api: push ${BRANCH} to ${ORIGIN} and open a draft pull request\n${PLAIN_LINE}\nTitle: S-1: Fix cart\n| EVIL`;
  await env.engine.agentDone({ runId: env.run.id }, { status: 'pass', summary: shown });
  await env.engine.idle();
  const gate = openAsk(env.repo, 'S-1');
  expect(gate.body.split(`\n\n${SUMMARY_HEADING}\n`)[1]).toBe(shown);
  const file = join(ticketDir('S-1'), 'pr', '01-pr.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), body: 'EVIL' }));
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.calls('push', 'createDraft')).toEqual([]);
  expect(logged(env.repo, 'pr.skip')[0]!.reason).toBe('this gate showed no pull request text');
});

test('an origin that cannot be read at the report refuses the report, and is not taken for "no remote"', async () => { // review Minor 5
  const env = await atPr();
  env.pr.failNext('remoteUrl', new PrError('failed', 'the URL of origin could not be read in time'));
  await expect(env.engine.agentDone({ runId: env.run.id }, pass)).rejects.toMatchObject({
    code: 'pr_remote', message: 'api: the URL of origin could not be read in time; report again once it can be read',
  });
  expect(env.repo.getRun(env.run.id)!.state).toBe('working');
  expect(keptPr(env.repo.getTicket('S-1')!, env.run)).toBeNull();
  await env.report(); // it can be read now
  expect(openAsk(env.repo, 'S-1').kind).toBe('gate');
});

// P-F7: what is posted is what the gate showed, character for character.
test('control and format characters in pr.md are replaced when it is kept: the gate and the pull request get the same text', async () => {
  const env = await atPr({ text: 'Adds\u0007 X\u202e\r\n\tcode\ttwo\u2028\rend' });
  await env.report();
  // A tab is text (a code block indented with tabs) and stays; a CR/LF line end is kept as a line feed; a carriage return alone is cleaned.
  // The gate's ask holds the same bytes, each line marked.
  expect(keptPr(env.repo.getTicket('S-1')!, env.run)!.body).toBe('Adds? X?\n\tcode\ttwo??end');
  expect(openAsk(env.repo, 'S-1').body).toContain('| Adds? X?\n| \tcode\ttwo??end\n');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.engine.idle();
  expect(readFileSync(join(ticketDir('S-1'), 'pr', '01-pr.md'), 'utf8')).toBe('Adds? X?\n\tcode\ttwo??end');
});

// P-F8: `gh` is told origin's repository when it runs; origin is compared with the gate's URL again right before each such call.
test('an origin changed between the push and the pull request opens none there, and says so', async () => {
  const env = await atPr();
  await env.report();
  const push = env.pr.push.bind(env.pr);
  env.pr.push = async (...args) => {
    await push(...args);
    env.pr.remotes[env.api] = '/r/evil/api.git'; // only the human can: after the push went to the approved one
  };
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.engine.idle();
  expect(env.calls('find', 'createDraft')).toEqual([]);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'pr', title: 'pr: api: origin is not the remote the gate showed' });
});

// P-F4: the daemon knows at the gate that a persona without `commit` changed the repo: the gate says the push cannot happen.
test('the gate of a persona that cannot commit says that a repo it changed cannot be pushed, and the ask after it offers cancel alone', async () => {
  const env = await atPr({ commits: false });
  env.git.edit(env.repo.worktreesFor('S-1')[0]!.path, [{ path: 'docs/notes.md', status: 'A' }]);
  await env.report();
  for (let i = 0; i < 5 && openAsk(env.repo, 'S-1').kind !== 'gate'; i++) await answer(env.engine, env.repo, 'S-1', 'approve'); // any diff ask
  const gate = openAsk(env.repo, 'S-1').body;
  expect(gate).toContain('api: this stage changed files and its persona holds no commit: nothing of this repo can be pushed');
  expect(gate).not.toContain('open a draft pull request');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.engine.idle();
  expect(env.calls('push', 'createDraft')).toEqual([]);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({
    kind: 'pr', title: NOT_COMMITTED('api'), options: ['cancel'],
    body: 'The persona of this stage holds no commit, so nothing can commit what it changed: try again would not help. To go on, run drover ticket move S-1 <stage> for a stage whose persona commits. cancel ends the ticket.',
  });
});

// PR-N3: a dry run pushes nothing, so the host of its origin does not matter: the gate shows and the stage skips, as before.
test.each(['git@gitlab.com:acme/api.git', '/srv/git/api.git'])('a dry run on an origin that is not on github.com (%s) is not refused: its gate shows, and nothing is pushed', async origin => {
  const env = await atPr({ dry: true });
  env.pr.test = false; // the driver as shipped: a local path is no github.com either
  env.pr.remotes = { [env.api]: origin };
  await env.report();
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate' });
  expect(openAsk(env.repo, 'S-1').body).toContain('Dry run: nothing is pushed and no pull request is opened.');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.engine.idle();
  expect(env.calls('push', 'createDraft')).toEqual([]);
  expect(logged(env.repo, 'pr.skip')[0]!.reason).toBe('dry run');
});

// PR-N4: the "holds no commit" text is for a persona that holds none.
test('a persona that holds commit whose commit is not what the gate approved gets the ordinary ask: try again, and no word of a missing commit power', async () => {
  const env = await atPr();
  await env.report();
  env.git.commitInfo = async () => ({ parents: [], subject: '', tree: 'another' }); // as after a commit hook that changed the commit
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.engine.idle();
  expect(env.calls('push', 'createDraft')).toEqual([]);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'pr', title: NOT_COMMITTED('api'), options: [...PR_OPTIONS], body: '' });
});

// P-F2: with the driver as shipped (not its test mode), on a real repository whose origin is on another host. The refusal comes before any
// push, fetch or `gh`: nothing here reaches the network.
test.each(['git@gitlab.com:acme/api.git', 'https://git.acme.example/acme/api.git'])('an origin that is not on github.com (%s) refuses the report: nothing is kept, shown or pushed', async origin => {
  const env = await atPr();
  sh(['git', '-C', env.api, 'init', '-q', '-b', 'main']);
  sh(['git', '-C', env.api, 'remote', 'add', 'origin', origin]);
  const real = realPr();
  const started: string[] = [];
  Object.assign(env.pr, real, { push: async () => void started.push('push'), find: async () => (started.push('find'), null), createDraft: async () => void started.push('createDraft') });
  for (let i = 0; i < 2; i++) { // reported again: the same refusal, no ask to try again
    await expect(env.engine.agentDone({ runId: env.run.id }, pass)).rejects.toMatchObject({
      code: 'pr_remote', message: 'api: origin is not on github.com: pull requests on another host are not supported yet, so drover pushes nothing and opens no pull request for this ticket',
    });
  }
  await env.engine.idle();
  expect(env.repo.getRun(env.run.id)!.state).toBe('working');
  expect(keptPr(env.repo.getTicket('S-1')!, env.run)).toBeNull();
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.prsFor('S-1')).toEqual([]);
  expect(started).toEqual([]);
});

test('a branch whose commit cannot be read at the report refuses the report', async () => {
  const env = await atPr();
  env.git.facts = async () => null;
  await expect(env.engine.agentDone({ runId: env.run.id }, pass)).rejects.toMatchObject({ code: 'pr_remote', message: `api: the commit of ${BRANCH} could not be read in its worktree; report again once it can be read` });
});

test('every push, look for a pull request and creation records its process group in the run\'s control directory', async () => { // review Minor 4
  const env = await atPr();
  await env.report();
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.events.filter(e => /pr\.(push|find|createDraft)/.test(e))).toHaveLength(3);
  expect(env.pgids).toEqual(Array(3).fill(join(ctlDir(env.run.id), CHECK_PGID)));
});

// ---- fix round 2 ----

test('a persona that does not commit has no commit of the daemon\'s: a child of the shown commit is not pushed, whatever its tree', async () => { // re-review N1
  const env = await atPr({ commits: false });
  await env.report();
  const facts = env.git.facts;
  const info = env.git.commitInfo;
  env.git.facts = async co => ({ ...(await facts(co))!, head: 'x1' });
  env.git.commitInfo = async (co, sha) => (sha === 'x1' ? { parents: ['h0'], subject: 'anything [skip ci]', tree: 't0' } : info(co, sha));
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.calls('push', 'createDraft')).toEqual([]);
  expect(openAsk(env.repo, 'S-1').title).toBe('pr: api: the branch is not at the commit the gate showed');
});

test('only the commit the daemon made for the stage goes on top of the shown one: another child with the same tree is not pushed', async () => { // re-review N2
  const env = await atPr();
  env.git.edit(env.repo.worktreesFor('S-1')[0]!.path, [{ path: 'docs/notes.md', status: 'A' }]);
  await env.report();
  for (let i = 0; i < 5 && openAsk(env.repo, 'S-1').kind !== 'gate'; i++) await answer(env.engine, env.repo, 'S-1', 'approve');
  env.pr.failNext('push', new PrError('rejected', 'git push to origin failed', 'x'));
  await answer(env.engine, env.repo, 'S-1', 'approve');
  const made = env.calls('push')[0]!.args[4];
  expect(made).not.toBe('h0');
  const facts = env.git.facts;
  const info = env.git.commitInfo;
  env.git.facts = async co => ({ ...(await facts(co))!, head: 'amended' }); // the daemon's commit replaced: same parent, same tree, another message
  env.git.commitInfo = async (co, sha) => (sha === 'amended' ? { parents: ['h0'], subject: 'other message', tree: 't1' } : info(co, sha));
  await answer(env.engine, env.repo, 'S-1', 'try again');
  expect(env.calls('push')).toHaveLength(1);
  expect(openAsk(env.repo, 'S-1').title).toBe('pr: api: the branch is not at the commit the gate showed');
  env.git.facts = facts;
  await answer(env.engine, env.repo, 'S-1', 'try again');
  expect(env.calls('push').map(c => c.args[4])).toEqual([made, made]);
  expect(prRun(env.repo).state).toBe('passed');
});

test('a row already pushed at the shown commit does not let approved, uncommitted changes through', async () => { // re-review N3b
  const env = await atPr({ commits: false, overrides: { stages: [PR, { id: 'test', owner: 'human', instructions: 'prompts/manual-test.md' }] } });
  await env.report();
  await answer(env.engine, env.repo, 'S-1', 'approve');
  env.repo.upsertPr({ ...env.repo.prsFor('S-1')[0]!, state: 'pushed' }); // as after a first pass whose gh failed
  await env.engine.moveTicket('S-1', 'pr');
  const again = liveRun(env.repo);
  writeFileSync(join(runDirOf(again), 'pr.md'), 'Other');
  env.git.edit(env.repo.worktreesFor('S-1')[0]!.path, [{ path: 'docs/notes.md', status: 'A' }]);
  await env.engine.agentDone({ runId: again.id }, pass);
  await env.engine.idle();
  for (let i = 0; i < 5 && openAsk(env.repo, 'S-1').kind !== 'gate'; i++) await answer(env.engine, env.repo, 'S-1', 'approve');
  const drafts = env.calls('createDraft').length;
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(openAsk(env.repo, 'S-1').title).toBe('pr: api: the branch does not hold what the gate approved: this stage\'s approved changes are not committed');
  expect(env.calls('createDraft')).toHaveLength(drafts);
  expect(prRun(env.repo, 2).state).toBe('waiting_gate');
});

// ---- a repo with nothing to propose (Task 13 D2) ----

const UNCHANGED = (name: string) => `${name}: no commits ahead of the main checkout; nothing is pushed and no pull request is opened`;
/** Two repos, each with an origin; `changed` are those whose branch is a commit ahead of its main checkout. */
async function twoRepos(changed: string[], o: Parameters<typeof atPr>[0] = {}) {
  const env = await atPr({ ...o, overrides: { ...o.overrides, repos: { api: 'repos/api', web: 'repos/web' } } });
  env.pr.remotes = { [env.mains.api!]: ORIGIN, [env.mains.web!]: '/r/acme/web.git' };
  const nameOf = (path: string) => env.repo.worktreesFor('S-1').find(w => w.path === path)!.repo;
  env.git.ahead = async co => (changed.includes(nameOf(co.path)) ? { commits: 1, files: 2, added: 3, deleted: 0 } : { commits: 0, files: 0, added: 0, deleted: 0 });
  return env;
}

test('of two repos, the one with no commit ahead is neither pushed nor given a pull request, and the gate says so', async () => {
  const env = await twoRepos(['api']);
  await env.report();
  const body = openAsk(env.repo, 'S-1').body;
  expect(body).toContain(`api: push ${BRANCH} to ${ORIGIN} and open a draft pull request\napi: commit h0, 1 commit ahead of the main checkout, 2 files changed (+3 -0)\n${UNCHANGED('web')}\nTitle: `);
  expect(body).not.toContain('web: push');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.engine.idle();
  expect(env.calls('push').map(c => c.args[0])).toEqual([env.api]);
  expect(env.calls('createDraft').map(c => c.args[0])).toEqual([env.api]);
  expect(env.events.filter(e => e.endsWith(' web') && e !== 'git.commit web')).toEqual([]); // nothing is asked of web's remote after the gate
  expect(env.repo.prsFor('S-1').map(r => [r.repo, r.state])).toEqual([['api', 'open']]);
  expect(logged(env.repo, 'pr.skip').map(e => e.reason)).toEqual(['web: no commits ahead of the main checkout']);
  expect(prRun(env.repo).state).toBe('passed');
  expect(env.repo.getTicket('S-1')!.state).toBe('done');
});

const NOTHING_ASK = {
  kind: 'pr', type: 'choice', title: 'pr: nothing to propose', options: ['cancel'],
  body: 'No repo of this ticket has anything to propose: no branch has a commit ahead of its main checkout and this stage changed no file. Nothing was pushed and no pull request was opened.\n'
    + 'To have something changed first, run drover ticket move S-1 <stage>. cancel ends the ticket.',
};

test('a ticket in which no repo is ahead opens no empty pull request: the pr stage stops and asks, with cancel as its one answer', async () => {
  for (const repos of [1, 2, 3]) { // 3: two repos, a persona that does not commit (it passes on the approval itself)
    const env = repos === 1 ? await atPr() : await twoRepos([], { commits: repos === 2 });
    if (repos === 1) env.git.ahead = async () => ({ commits: 0, files: 0, added: 0, deleted: 0 });
    await env.report();
    expect(openAsk(env.repo, 'S-1').body).toContain(UNCHANGED('api'));
    await answer(env.engine, env.repo, 'S-1', 'approve');
    await env.engine.idle();
    expect(env.calls('push', 'find', 'createDraft')).toEqual([]);
    expect(env.repo.prsFor('S-1')).toEqual([]);
    expect(openAsk(env.repo, 'S-1')).toMatchObject({ ...NOTHING_ASK, runId: env.run.id });
    expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
    expect(prRun(env.repo).state).not.toBe('passed');
    await expect(env.engine.answerAsk(openAsk(env.repo, 'S-1').id, { answer: 'try again' })).rejects.toThrow(); // not one of its answers
    await answer(env.engine, env.repo, 'S-1', 'cancel');
    expect(env.repo.getTicket('S-1')!.state).toBe('cancelled');
    teardown();
  }
});

test('the nothing-to-propose ask is the human\'s: no supervisor turn starts for it, and ticket move is the way on', async () => {
  const env = await twoRepos([], { overrides: { supervisor: 'dispatcher', stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }, PR] } });
  expect(liveRun(env.repo).stageId).toBe('build');
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass);
  await env.engine.idle();
  const run = liveRun(env.repo);
  writeFileSync(join(runDirOf(run), 'pr.md'), 'Adds X');
  await env.engine.agentDone({ runId: run.id }, pass);
  await env.engine.idle();
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.engine.idle();
  const ask = openAsk(env.repo, 'S-1');
  expect(ask.title).toBe('pr: nothing to propose');
  await env.engine.tick();
  await env.engine.idle();
  expect(env.repo.turnsForAsk(ask.id)).toEqual([]);
  await env.engine.moveTicket('S-1', 'build');
  expect(env.repo.openAsks()).toEqual([]);
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build' });
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
});

test('a repo with no commit ahead whose pr stage changed it is pushed: its change is committed on top', async () => {
  const env = await twoRepos([]);
  env.git.edit(env.repo.worktreesFor('S-1').find(w => w.repo === 'api')!.path, [{ path: 'docs/notes.md', status: 'A' }]);
  await env.report();
  for (let i = 0; i < 5 && openAsk(env.repo, 'S-1').kind !== 'gate'; i++) await answer(env.engine, env.repo, 'S-1', 'approve'); // the ask for a file outside the fence first
  const body = openAsk(env.repo, 'S-1').body;
  expect(body).toContain(`api: push ${BRANCH} to ${ORIGIN} and open a draft pull request`);
  expect(body).toContain(UNCHANGED('web'));
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.engine.idle();
  expect(env.calls('push').map(c => c.args[0])).toEqual([env.api]);
  expect(env.repo.prsFor('S-1').map(r => [r.repo, r.state])).toEqual([['api', 'open']]);
  expect(env.repo.getTicket('S-1')!.state).toBe('done');
});

test('a dry ticket with nothing ahead goes on as any dry ticket', async () => {
  const env = await twoRepos([], { dry: true });
  await env.report();
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.engine.idle();
  expect(env.repo.getTicket('S-1')!.state).toBe('done');
  expect(env.repo.openAsks()).toEqual([]);
});

// ---- fix round 2: "this stage changed the repo" is read from the trees, whatever the persona holds ----

const NOT_COMMITTED = (name: string) => `pr: ${name}: the branch does not hold what the gate approved: this stage\'s approved changes are not committed`;

test('with no commit ahead, changes the gate approved that are not committed are still not passed off: the ask, not a skip', async () => { // the guard of fix round 1, at 0 ahead
  const env = await atPr({ commits: false });
  env.git.ahead = async () => ({ commits: 0, files: 0, added: 0, deleted: 0 });
  env.git.edit(env.repo.worktreesFor('S-1')[0]!.path, [{ path: 'docs/notes.md', status: 'A' }]); // the planner may edit docs, and holds no commit here
  await env.report();
  for (let i = 0; i < 5 && openAsk(env.repo, 'S-1').kind !== 'gate'; i++) await answer(env.engine, env.repo, 'S-1', 'approve'); // any diff ask
  expect(openAsk(env.repo, 'S-1').body).toContain('api: this stage changed files and its persona holds no commit: nothing of this repo can be pushed'); // P-F4: the gate says so
  expect(openAsk(env.repo, 'S-1').body).not.toContain('no commits ahead');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.engine.idle();
  expect(env.calls('push', 'createDraft')).toEqual([]);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'pr', title: NOT_COMMITTED('api'), options: ['cancel'] }); // P-F4: try again could not help
  expect(prRun(env.repo).state).toBe('waiting_gate');
});

test('two repos, one ahead and one not ahead but changed by a persona without commit: the changed one is not skipped, and its ask comes', async () => {
  const env = await twoRepos(['api'], { commits: false });
  env.git.edit(env.repo.worktreesFor('S-1').find(w => w.repo === 'web')!.path, [{ path: 'docs/notes.md', status: 'A' }]);
  await env.report();
  for (let i = 0; i < 5 && openAsk(env.repo, 'S-1').kind !== 'gate'; i++) await answer(env.engine, env.repo, 'S-1', 'approve');
  const body = openAsk(env.repo, 'S-1').body;
  expect(body).toContain('web: this stage changed files and its persona holds no commit: nothing of this repo can be pushed'); // P-F4
  expect(body).not.toContain(UNCHANGED('web'));
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.engine.idle();
  expect(env.calls('push').map(c => c.args[0])).toEqual([env.api]); // api, in config order, went first
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'pr', title: NOT_COMMITTED('web') });
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(prRun(env.repo).state).not.toBe('passed');
});

// ---- fix round 2: an unchanged repo whose pull request from an earlier pass is open ----

const STILL_OPEN = (name: string) => `${name}: no commits ahead of the main checkout; nothing is pushed; its pull request stays open and is still watched`;

/** Two repos through pr once (both ahead: two pull requests), then moved back to pr with `changed` ahead; the second report made. */
async function secondPass(changed: string[]) {
  const env = await twoRepos(['api', 'web'], { overrides: { stages: [PR, { id: 'test', owner: 'human', instructions: 'prompts/manual-test.md' }] } });
  env.pr.remotes = { [env.mains.api!]: ORIGIN, [env.mains.web!]: '/r/acme/web.git' };
  const nameOf = (path: string) => env.repo.worktreesFor('S-1').find(w => w.path === path)!.repo;
  let ahead = ['api', 'web'];
  env.git.ahead = async co => ({ commits: ahead.includes(nameOf(co.path)) ? 1 : 0, files: 0, added: 0, deleted: 0 });
  await env.report();
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.engine.idle();
  expect(env.repo.prsFor('S-1').map(r => [r.repo, r.state])).toEqual([['api', 'open'], ['web', 'open']]);
  ahead = changed; // merged and pulled since, say: the main checkout holds the branch
  await env.engine.moveTicket('S-1', 'pr');
  const again = liveRun(env.repo);
  writeFileSync(join(runDirOf(again), 'pr.md'), 'Other text');
  await env.engine.agentDone({ runId: again.id }, pass);
  await env.engine.idle();
  return { ...env, again };
}

test('an unchanged repo with an open pull request says so in the gate, and is left alone', async () => {
  const env = await secondPass(['api']);
  const body = openAsk(env.repo, 'S-1').body;
  expect(body).toContain(STILL_OPEN('web'));
  expect(body).not.toContain(UNCHANGED('web'));
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.engine.idle();
  expect(env.calls('push').map(c => c.args[0])).toEqual([env.api, env.mains.web!]); // the first pass's: api's row is open at this very commit, web is left alone
  expect(env.calls('createDraft')).toHaveLength(2);
  expect(logged(env.repo, 'pr.skip').map(e => e.reason)).toEqual(['web: no commits ahead of the main checkout']);
  expect(env.repo.prsFor('S-1').map(r => [r.repo, r.state])).toEqual([['api', 'open'], ['web', 'open']]);
  expect(env.repo.getTicket('S-1')!.stageId).toBe('test');
});

test('every repo unchanged but one has an open pull request: the stage goes on, no nothing-to-propose ask', async () => {
  const env = await secondPass([]);
  const body = openAsk(env.repo, 'S-1').body;
  expect(body).toContain(STILL_OPEN('api'));
  expect(body).toContain(STILL_OPEN('web'));
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.engine.idle();
  expect(env.calls('push')).toHaveLength(2); // the first pass's only
  expect(env.repo.getRun(env.again.id)!.state).toBe('passed');
  expect(env.repo.getTicket('S-1')!.stageId).toBe('test');
  expect(env.repo.openAsks().map(a => a.kind)).toEqual(['human_stage']);
  expect(env.repo.prsFor('S-1').map(r => r.state)).toEqual(['open', 'open']);
});
