import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ticketDir } from '../../src/paths';
import { atStage, liveRun, runDirOf, setup, started, teardown } from './helpers';

afterEach(teardown);

test('add does not start anything', async () => {
  const { engine, herdr, repo } = await setup();
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  expect(herdr.calls.length).toBe(0);
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'new', stageId: null, config: null });
  expect(readFileSync(join(ticketDir('SHOP-1'), 'ticket.md'), 'utf8')).toContain('B');
});

test.each(['../x', 'a/b'])('bad key %p', async k => {
  const { engine } = await setup();
  await expect(engine.addTicket({ project: 'shop', key: k, title: '', body: '' })).rejects.toMatchObject({ code: 'invalid_key' });
});

test('unknown project and duplicate ticket are refused', async () => {
  const { engine } = await setup();
  await expect(engine.addTicket({ project: 'nope', key: 'SHOP-1', title: '', body: '' })).rejects.toMatchObject({ code: 'unknown_project' });
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: '', body: '' });
  await expect(engine.addTicket({ project: 'shop', key: 'SHOP-1', title: '', body: '' })).rejects.toMatchObject({ code: 'duplicate_ticket' });
});

test('a failed operation does not stop the queue', async () => {
  const { engine, repo } = await setup();
  const bad = engine.addTicket({ project: 'shop', key: '../x', title: '', body: '' });
  const good = engine.addTicket({ project: 'shop', key: 'SHOP-1', title: '', body: '' });
  await expect(bad).rejects.toMatchObject({ code: 'invalid_key' });
  await good;
  await engine.idle();
  expect(repo.getTicket('SHOP-1')!.state).toBe('new');
});

test('start refuses unknown tickets and tickets not in new', async () => {
  const { engine } = await started('SHOP-1');
  await expect(engine.startTicket('SHOP-2')).rejects.toMatchObject({ code: 'unknown_ticket' });
  await expect(engine.startTicket('SHOP-1')).rejects.toMatchObject({ code: 'bad_state' });
});

test('start creates one worktree per repo and starts intake', async () => {
  const { engine, herdr, repo } = await started('SHOP-1');
  expect(herdr.calls.filter(c => c.method === 'createWorktree').length).toBe(2);
  expect(herdr.calls.find(c => c.method === 'createWorktree')!.args[1]).toBe('feat/SHOP-1-ticket-shop-1');
  expect(repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['api', 'web']);
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', stageId: 'intake' });
  expect(repo.liveRuns()[0]).toMatchObject({ stageId: 'intake', n: 1, round: 1, state: 'working' });
});

test('a fake persona runs the fake agent in a pane split from the first worktree', async () => {
  const { herdr, repo } = await started('SHOP-1');
  const run = liveRun(repo);
  const api = repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!;
  expect(herdr.calls).toContainEqual({ method: 'splitPane', args: [api.rootPaneId] });
  expect(run.persona).toBe('planner');
  expect(run.paneId).toBeString();
  expect(herdr.commands(run.paneId!)).toEqual([`fake --run ${run.id}`]);
  expect(herdr.calls.some(c => c.method === 'startAgent' || c.method === 'prompt')).toBe(false);
  expect(existsSync(runDirOf(run))).toBe(true);
});

test('a claude persona is started and prompted', async () => {
  const { engine, herdr, repo, projectRoot } = await setup();
  writeFileSync(`${projectRoot}/personas/planner.md`, '---\nagent: claude\ncan: [read_code]\n---\nYou plan carefully.\n');
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  await engine.startTicket('SHOP-1');
  const run = liveRun(repo);
  expect(herdr.calls).toContainEqual({ method: 'startAgent', args: [run.paneId, 'claude', []] });
  const [text] = herdr.prompts(run.paneId!);
  expect(text).toContain('You plan carefully.');
  expect(text).toContain('Stage prompt for intake.');
  expect(text).toContain('drover done');
  expect(herdr.commands(run.paneId!)).toEqual([]);
});

test('config is snapshotted at start', async () => {
  const { repo, projectRoot } = await started('SHOP-1');
  writeFileSync(`${projectRoot}/prompts/build.md`, 'CHANGED');
  expect(repo.getTicket('SHOP-1')!.config!.prompts['prompts/build.md']).not.toContain('CHANGED');
});

test('pass closes the pane and moves on', async () => {
  const { engine, herdr, repo } = await started('SHOP-1');
  const run = repo.liveRuns()[0]!;
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'ok' });
  expect(herdr.calls.some(c => c.method === 'closePane' && c.args[0] === run.paneId)).toBe(true);
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('spec');
  expect(repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'reported' });
  expect(JSON.parse(readFileSync(join(runDirOf(run), 'result.json'), 'utf8'))).toEqual({ status: 'pass', summary: 'ok', proof: 'reported', rounds: 1 });
  expect(liveRun(repo)).toMatchObject({ stageId: 'spec', n: 2, state: 'working' });
});

test('done by pane id', async () => {
  const { engine, repo } = await started('SHOP-1');
  const run = liveRun(repo);
  await engine.agentDone({ paneId: run.paneId! }, { status: 'pass', summary: 'ok' });
  expect(repo.getRun(run.id)!.state).toBe('passed');
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('spec');
});

test('done twice, or from a pane with no run, changes nothing', async () => {
  const { engine, repo } = await started('SHOP-1');
  const run = repo.liveRuns()[0]!;
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'ok' });
  await expect(engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'again' })).rejects.toMatchObject({ code: 'no_active_run' });
  await expect(engine.agentDone({ paneId: 'w9:p9' }, { status: 'pass', summary: '' })).rejects.toMatchObject({ code: 'no_active_run' });
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('spec');
});

test('reject goes to on_reject with feedback and keeps the pane', async () => {
  const { engine, herdr, repo } = await atStage('SHOP-1', 'review');
  const run = repo.liveRuns()[0]!;
  await engine.agentDone({ runId: run.id }, { status: 'reject', summary: 'null check missing' });
  expect(herdr.calls.some(c => c.method === 'closePane' && c.args[0] === run.paneId)).toBe(false);
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('build');
  expect(repo.runsFor('SHOP-1').filter(r => r.stageId === 'build').length).toBe(2);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'rejected', summary: 'null check missing' });
  const rebuild = liveRun(repo);
  expect(readFileSync(join(runDirOf(rebuild), 'feedback.md'), 'utf8')).toContain('null check missing');
  expect(JSON.parse(readFileSync(join(runDirOf(run), 'result.json'), 'utf8'))).toMatchObject({ status: 'reject', proof: null });
});

test('reject without on_reject repeats the same stage', async () => {
  const { engine, repo } = await started('SHOP-1');
  const run = liveRun(repo);
  await engine.agentDone({ runId: run.id }, { status: 'reject', summary: 'unclear' });
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('intake');
  expect(liveRun(repo)).toMatchObject({ stageId: 'intake', n: 2, round: 1 });
});

test('run directories follow run order', async () => {
  const { engine, repo } = await atStage('SHOP-1', 'review');
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'reject', summary: 'no' });
  for (const d of ['01-intake', '02-spec', '03-build', '04-review', '05-build']) {
    expect(existsSync(join(ticketDir('SHOP-1'), d))).toBe(true);
  }
});

test('intake result prunes worktrees', async () => {
  const { engine, herdr, repo } = await started('SHOP-1');
  const run = repo.liveRuns()[0]!;
  writeFileSync(`${runDirOf(run)}/repos.json`, '["api"]');
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: '' });
  expect(repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['api']);
  expect(herdr.calls.filter(c => c.method === 'removeWorktree').length).toBe(1);
});

test('the next stage splits the first remaining worktree', async () => {
  const { engine, herdr, repo } = await started('SHOP-1');
  const run = liveRun(repo);
  writeFileSync(`${runDirOf(run)}/repos.json`, '["web", "nope"]');
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: '' });
  const [web] = repo.worktreesFor('SHOP-1');
  expect(web!.repo).toBe('web');
  expect(herdr.calls.filter(c => c.method === 'splitPane').at(-1)!.args).toEqual([web!.rootPaneId]);
});

test('an empty or unknown repo list keeps every worktree', async () => {
  const { engine, herdr, repo } = await started('SHOP-1');
  const run = liveRun(repo);
  writeFileSync(`${runDirOf(run)}/repos.json`, '["nope"]');
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: '' });
  expect(repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['api', 'web']);
  expect(herdr.calls.some(c => c.method === 'removeWorktree')).toBe(false);
});

test('a dirty worktree is kept and logged', async () => {
  const { engine, herdr, repo } = await started('SHOP-1');
  const web = repo.worktreesFor('SHOP-1').find(w => w.repo === 'web')!;
  herdr.markDirty(web.workspaceId);
  const run = liveRun(repo);
  writeFileSync(`${runDirOf(run)}/repos.json`, '["api"]');
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: '' });
  expect(repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['api', 'web']);
  expect(repo.logFor('SHOP-1').find(e => e.action === 'worktree.keep')).toMatchObject({ reason: expect.stringContaining('web') });
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('spec');
});

test('a flow with owners is refused at start', async () => {
  const { engine, herdr, repo } = await setup({
    stages: [
      { id: 'intake', owner: 'planner', prompt: 'prompts/intake.md' },
      { id: 'review', owners: ['skeptic', 'minimalist'], prompt: 'prompts/review.md' },
    ],
  });
  await engine.addTicket({ project: 'shop', key: 'SHOP-1', title: 'T', body: 'B' });
  const err = await engine.startTicket('SHOP-1').catch(e => e);
  expect(err).toMatchObject({ code: 'unsupported_flow' });
  expect(err.message).toContain('stage review: owners');
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'new', config: null });
  expect(herdr.calls.length).toBe(0);
});

test('last stage passing ends the ticket', async () => {
  const { engine, repo } = await atStage('SHOP-1', 'pr');
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ok' });
  expect(repo.getTicket('SHOP-1')!.state).toBe('done');
  expect(repo.liveRuns()).toEqual([]);
  expect(repo.runsFor('SHOP-1').map(r => r.stageId)).toEqual(['intake', 'spec', 'build', 'review', 'test', 'pr']);
  expect(repo.runsFor('SHOP-1').find(r => r.stageId === 'test')).toMatchObject({ state: 'passed', proof: 'reported', paneId: null, persona: null });
});

test('every transition is in the decision log', async () => {
  const { engine, repo } = await started('SHOP-1');
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ok' });
  const log = repo.logFor('SHOP-1');
  const actions = log.map(e => e.action);
  const at = (a: string) => actions.indexOf(a);
  expect(at('ticket.add')).toBe(0);
  expect(at('ticket.start')).toBeGreaterThan(at('ticket.add'));
  expect(actions.filter(a => a === 'worktree.create').length).toBe(2);
  expect(at('stage.start')).toBeGreaterThan(at('ticket.start'));
  expect(at('stage.pass')).toBeGreaterThan(at('stage.start'));
  expect(log.find(e => e.action === 'ticket.add')!.actor).toBe('human');
  expect(log.find(e => e.action === 'ticket.start')!.actor).toBe('human');
  expect(log.find(e => e.action === 'stage.pass')!.actor).toBe('persona:planner');
});

test('the done ticket is logged', async () => {
  const { engine, repo } = await atStage('SHOP-1', 'pr');
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ok' });
  expect(repo.logFor('SHOP-1').at(-1)).toMatchObject({ action: 'ticket.done', actor: 'daemon' });
});
