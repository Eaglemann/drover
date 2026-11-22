import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckRunner } from '../../src/engine/check';
import { openTicket } from '../../src/engine/commands';
import type { Engine } from '../../src/engine/engine';
import { LOOP_PROMPT, LOOP_ROUNDS, loopConfig, type LoopInput, MAX_LOOP_ROUNDS, startLoop } from '../../src/engine/oneoff';
import { ticketDir } from '../../src/paths';
import { readApproved } from '../../src/policy/scope';
import { answer, checks, lastPrompt, liveRun, openAsk, setup, teardown, tempProject } from './helpers';

afterEach(teardown);

// drover loop (oneoff.ts): a one-off bounded loop as a ticket of kind `loop` with one stage. Review Focus 5, the loop half.
// D1: these tests report a pass by hand. Self-audit (Task A2) is not built yet, so `selfAudit: true` on the stage changes nothing here;
// Task A2 moves the passes below to its `passAudited` helper.

/** `goal` on `api` by the fake `minimalist`; neither `until` nor `judge`, which each test adds. */
const base: LoopInput = { goal: 'make it green', persona: 'minimalist', repo: 'api' };
const withUntil: LoopInput = { ...base, until: 'true' };
const loop = (engine: Engine, i: LoopInput) => engine.op(c => startLoop(c, i));

/** A `done --status pass` of the loop's live run, and what follows it (the check runs outside the queue). */
async function reportPass(env: { engine: Engine; repo: Awaited<ReturnType<typeof setup>>['repo'] }): Promise<void> {
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'ok' });
  await env.engine.idle();
}

const OPENCODE_READER = '---\nagent: opencode\ncan: [read_code]\n---\nYou read.\n';

test.each<[Partial<LoopInput>, RegExp]>([
  [{}, /needs --until or --judge/], [{ until: '' }, /--until/], [{ until: 'a\nb' }, /--until/], [{ until: 'x'.repeat(1001) }, /--until/],
  [{ until: 'true', rounds: 0 }, /rounds/], [{ until: 'true', rounds: 1000 }, /rounds/], [{ until: 'true', rounds: 2.5 }, /rounds/], [{ until: 'true', rounds: MAX_LOOP_ROUNDS + 1 }, /rounds/],
  [{ until: 'true', goal: 'a\u001bb' }, /goal/], [{ until: 'true', goal: '' }, /goal/], [{ until: 'true', goal: 'x'.repeat(4001) }, /goal/],
  [{ until: 'true', persona: 'nobody' }, /persona/], [{ until: 'true', persona: 'human' }, /persona/], [{ until: 'true', persona: 'constructor' }, /persona/],
  [{ judge: 'minimalist' }, /read_code, comment, reject_stage/], [{ judge: 'nobody' }, /unknown judge persona nobody/], [{ judge: 'reader' }, /runs opencode/],
  [{ until: 'true', paths: ['../x'] }, /paths/], [{ until: 'true', paths: ['/etc'] }, /paths/], [{ until: 'true', paths: [] }, /paths/], [{ until: 'true', paths: ['src', 'a\u0007'] }, /paths/],
  [{ until: 'true', repo: 'nope' }, /repo/], [{ until: 'true', project: 'nope' }, /project/],
])('%j is refused and nothing is created', async (over, re) => {
  const { engine, repo, projectRoot } = await setup();
  writeFileSync(`${projectRoot}/personas/reader.md`, OPENCODE_READER);
  await expect(loop(engine, { ...base, ...over })).rejects.toMatchObject({ code: 'bad_loop', message: expect.stringMatching(re) });
  expect(repo.listTickets()).toEqual([]);
  expect(existsSync(ticketDir('LOOP-1'))).toBe(false);
  expect(repo.getMeta('loop_seq')).toBeNull(); // not even a number was used
});

test('a goal of two lines is accepted, as a stage goal is', async () => { // m16
  const { engine, repo } = await setup();
  const t = await loop(engine, { ...base, judge: 'skeptic', goal: 'make it green\nand keep it small' });
  expect(repo.getTicket(t.key)!.config!.stages[0]!.goal).toBe('make it green\nand keep it small');
  expect(t.title).toBe('make it green');
});

test('the title is the goal\'s first line, cut to 80 characters', async () => {
  const { engine } = await setup();
  expect((await loop(engine, { ...withUntil, goal: `${'x'.repeat(100)}\nmore` })).title).toBe('x'.repeat(80));
});

test('a loop is one ticket with one stage, fenced to its repo, with ten rounds', async () => {
  const { engine, repo } = await setup();
  const t = await loop(engine, { goal: 'make it green', until: 'just test', persona: 'minimalist', repo: 'api' });
  expect(t).toMatchObject({ key: 'LOOP-1', kind: 'loop', flow: null, project: 'shop', dry: false });
  const config = repo.getTicket('LOOP-1')!.config!;
  expect(config.stages).toEqual([expect.objectContaining({ id: 'loop', owner: 'minimalist', check: { api: 'just test' }, maxAttempts: 10, timeoutMin: 60, prompt: '@loop', selfAudit: true })]);
  expect(LOOP_ROUNDS).toBe(10);
  expect(Object.keys(config.repos)).toEqual(['api']);
  // Its one flow is named, so the snapshot is read as a ticket of today's (store/repo.ts reads one without `flows` as an old one, self-audit off).
  expect(config.flows).toEqual({ loop: config.stages });
  expect(config).toMatchObject({ defaultFlow: 'loop', prompts: { '@loop': LOOP_PROMPT } });
  expect(config.review).toBeUndefined();
  expect(config.stages.map(s => s.id)).not.toContain('pr'); // nothing in a loop pushes
  expect(readApproved('LOOP-1')).toMatchObject({ fence: { api: ['.'] }, important: [], widened: {}, declared: true });
  expect(repo.worktreesFor('LOOP-1').map(w => w.repo)).toEqual(['api']);
  expect(repo.logFor('LOOP-1').slice(0, 2)).toEqual([expect.objectContaining({ actor: 'human', action: 'ticket.add' }), expect.objectContaining({ actor: 'human', action: 'ticket.start' })]);
});

test('loopConfig keeps the project\'s limits, rules and personas, and a persona that edits no code does not audit itself', async () => {
  const { engine, repo } = await setup({ limits: { tokens_per_ticket: 1234 }, never_auto: ['**/secret'], supervisor: 'dispatcher' });
  const t = await loop(engine, { ...base, persona: 'planner', judge: 'skeptic', until: 'true', rounds: MAX_LOOP_ROUNDS });
  const config = repo.getTicket(t.key)!.config!;
  expect(config).toMatchObject({ name: 'shop', neverAuto: ['**/secret'], supervisor: 'dispatcher', limits: { tokensPerTicket: 1234 } });
  expect(Object.keys(config.personas)).toContain('skeptic');
  expect(config.stages[0]).toMatchObject({ owner: 'planner', selfAudit: false, maxAttempts: 50, check: { api: 'true' }, goal: 'make it green', judge: 'skeptic' });
  expect(loopConfig(config, { ...base, until: 'true' }).stages[0]).toMatchObject({ goal: undefined, judge: undefined }); // no judge: the goal is not a stage goal
});

test('a LOOP key the human already used is refused by name and the next loop gets the next number', async () => { // m17
  const { engine, repo } = await setup();
  await engine.addTicket({ project: 'shop', key: 'LOOP-1', title: 'mine', body: '' });
  await expect(loop(engine, withUntil)).rejects.toMatchObject({ code: 'duplicate_ticket', message: 'ticket LOOP-1 already exists' });
  expect(repo.getTicket('LOOP-1')).toMatchObject({ kind: 'ticket', state: 'new', title: 'mine' });
  expect((await loop(engine, withUntil)).key).toBe('LOOP-2');
  expect((await loop(engine, withUntil)).key).toBe('LOOP-3');
});

test('a repo that two projects have needs --project, and the loop runs in the one named', async () => { // m17: one counter for every project
  const { engine } = await setup();
  await engine.addProject(tempProject({ name: 'other' }));
  await expect(loop(engine, withUntil)).rejects.toMatchObject({ code: 'bad_loop', message: 'repo api is in projects other, shop: name one with --project' });
  expect(await loop(engine, { ...withUntil, project: 'other' })).toMatchObject({ key: 'LOOP-1', project: 'other' });
  expect(await loop(engine, { ...withUntil, project: 'shop' })).toMatchObject({ key: 'LOOP-2', project: 'shop' });
});

test('a repo only one project has needs no --project; a project that lacks the repo is refused', async () => {
  const { engine } = await setup();
  await engine.addProject(tempProject({ name: 'other', repos: { docs: 'repos/docs' }, stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] }));
  expect(await loop(engine, { ...withUntil, repo: 'docs' })).toMatchObject({ key: 'LOOP-1', project: 'other' });
  await expect(loop(engine, { ...withUntil, repo: 'docs', project: 'shop' })).rejects.toMatchObject({ code: 'bad_loop', message: 'project shop has no repo docs' });
});

test('--paths narrows the fence', async () => {
  const { engine } = await setup();
  await loop(engine, { ...withUntil, paths: ['src/cart', 'test'] });
  expect(readApproved('LOOP-1')!.fence).toEqual({ api: ['src/cart', 'test'] });
});

test('the goal is in ticket.md and not in the prompt typed to the agent', async () => {
  const { engine, repo, herdr, projectRoot } = await setup();
  writeFileSync(`${projectRoot}/personas/builder.md`, '---\nagent: claude\ncan: [read_code, edit_code, run_tests]\n---\nYou build.\n');
  await loop(engine, { ...withUntil, goal: 'make the cart total right', persona: 'builder' });
  await engine.tick(); // waits for the launch, which looks at the worktree outside the queue
  expect(repo.getRun(liveRun(repo).id)).toMatchObject({ ticket: 'LOOP-1', stageId: 'loop', persona: 'builder', state: 'working' });
  expect(readFileSync(join(ticketDir('LOOP-1'), 'ticket.md'), 'utf8')).toContain('make the cart total right');
  expect(lastPrompt(herdr)).toContain('Work towards the goal in the ticket');
  expect(lastPrompt(herdr)).not.toContain('cart total');
});

/** A loop of the fake `minimalist` on `api` whose `until` command is answered from `script`. */
async function looping(script: string[], over: Partial<LoopInput> = {}, overrides: Record<string, unknown> = {}) {
  const runCheck = checks(script);
  const env = await setup(overrides, runCheck as CheckRunner);
  await loop(env.engine, { ...base, until: 'just test', ...over });
  return { ...env, runCheck };
}

test('check output that differs only in timestamps ends the loop for no progress, with the choice ask', async () => {
  const env = await looping(['fail:at 10:00:01 took 12ms', 'fail:at 10:00:09 took 15ms']);
  await reportPass(env);
  await reportPass(env);
  expect(openAsk(env.repo, 'LOOP-1')).toMatchObject({ kind: 'stopped_stage', type: 'choice', options: ['more rounds', 'take over', 'cancel'], title: 'loop stopped: no progress' });
  expect(env.repo.getTicket('LOOP-1')!.state).toBe('waiting_human');
  expect(env.runCheck.calls.map(c => c.command)).toEqual(['just test', 'just test']);
});

test('--rounds 2 stops after two failing rounds', async () => {
  const env = await looping(['fail:a', 'fail:b'], { rounds: 2 });
  await reportPass(env);
  await reportPass(env);
  expect(openAsk(env.repo, 'LOOP-1')).toMatchObject({ kind: 'stopped_stage', title: 'loop stopped: rounds used up' });
  expect(env.repo.runsFor('LOOP-1')[0]!.round).toBe(2);
  expect(env.runCheck.calls).toHaveLength(2);
  expect(env.repo.getTicket('LOOP-1')!.state).toBe('waiting_human'); // it waits on the human: it has not ended, and not silently
});

test('a loop counts against max_active_tickets', async () => {
  const { engine, repo } = await setup({ limits: { max_active_tickets: 1 }, stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  await engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await engine.startTicket('S-1');
  expect(repo.getTicket('S-1')!.state).toBe('active');
  await loop(engine, withUntil);
  expect(repo.getTicket('LOOP-1')!.state).toBe('queued');
  expect(repo.runsFor('LOOP-1')).toEqual([]);
  await engine.cancelTicket('S-1');
  await engine.tick();
  expect(repo.getTicket('LOOP-1')!.state).toBe('active');
});

test('a loop that succeeds commits, ends, removes its clean worktree, leaves a note, and pushes nothing', async () => {
  const env = await looping([]);
  const { engine, repo, herdr, git, pr } = env;
  const [wt] = repo.worktreesFor('LOOP-1');
  expect(wt!.branch).toBe('feat/LOOP-1-make-it-green');
  git.edit(wt!.path, [{ path: 'src/cart.ts', status: 'M' }]);
  await reportPass(env);
  expect(git.calls.filter(c => c.startsWith('commit'))).toHaveLength(1); // the daemon's commit: `minimalist` holds `commit`
  expect(repo.getTicket('LOOP-1')!.state).toBe('done');
  expect(repo.runsFor('LOOP-1')).toEqual([expect.objectContaining({ state: 'passed', proof: 'verified' })]);
  expect(herdr.calls.filter(c => c.method === 'removeWorktree')).toHaveLength(1);
  expect(repo.worktreesFor('LOOP-1')).toEqual([]);
  const note = openAsk(repo, 'LOOP-1');
  expect(note).toMatchObject({ type: 'task', kind: 'note', runId: null, title: 'LOOP-1 finished on branch feat/LOOP-1-make-it-green', body: 'make it green\nNothing was pushed.' });
  const log = repo.logFor('LOOP-1').map(e => e.action);
  expect(log[log.indexOf('ticket.done') + 1]).toBe('ask.raise'); // the note comes with the end, before anything is waited for
  expect(pr.calls).toEqual([]);
  await answer(engine, repo, 'LOOP-1', 'pass');
  expect(repo.openAsks()).toEqual([]);
  expect(repo.getTicket('LOOP-1')!.state).toBe('done'); // answering the note applies nothing
  expect(pr.calls).toEqual([]);
});

test('a loop whose persona holds no `commit` ends with its dirty worktree kept and the same note; `fail` closes the note too', async () => {
  const env = await looping([], { persona: 'planner' }); // `planner` holds no `commit`
  const [wt] = env.repo.worktreesFor('LOOP-1');
  env.herdr.markDirty(wt!.workspaceId);
  await reportPass(env);
  expect(env.repo.getTicket('LOOP-1')!.state).toBe('done');
  expect(env.git.calls.filter(c => c.startsWith('commit'))).toEqual([]);
  expect(env.repo.worktreesFor('LOOP-1')).toEqual([expect.objectContaining({ repo: 'api', kept: true })]);
  expect(openAsk(env.repo, 'LOOP-1')).toMatchObject({ kind: 'note', title: 'LOOP-1 finished on branch feat/LOOP-1-make-it-green', body: 'make it green\nNothing was pushed.' });
  await answer(env.engine, env.repo, 'LOOP-1', 'fail');
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.getTicket('LOOP-1')!.state).toBe('done');
});

test('a ticket that is no loop ends without a note', async () => {
  const { engine, repo } = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  await engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await engine.startTicket('S-1');
  await reportPass({ engine, repo });
  expect(repo.getTicket('S-1')!.state).toBe('done');
  expect(repo.openAsks()).toEqual([]);
});

test('with --judge the stage has the goal and the judge', async () => {
  const { engine, repo } = await setup();
  await loop(engine, { goal: 'the total adds tax', judge: 'skeptic', persona: 'minimalist', repo: 'api' });
  const [stage] = repo.getTicket('LOOP-1')!.config!.stages;
  expect(stage).toMatchObject({ goal: 'the total adds tax', judge: 'skeptic' });
  expect(stage!.check).toBeUndefined();
});

test('--dry makes the ticket a dry run', async () => {
  const { engine, repo } = await setup();
  await loop(engine, { ...withUntil, dry: true });
  expect(repo.getTicket('LOOP-1')).toMatchObject({ dry: true, state: 'active' });
});

test('a loop the vet refuses is not created, and is given the loop\'s own config', async () => {
  const { engine, repo } = await setup();
  let seen: string[] = [];
  await expect(engine.op(c => startLoop(c, withUntil, async config => {
    seen = config.stages.map(s => s.id);
    throw new Error('not here');
  }))).rejects.toThrow('not here');
  expect(seen).toEqual(['loop']);
  expect(repo.listTickets()).toEqual([]);
  expect(existsSync(ticketDir('LOOP-1'))).toBe(false);
});

test('openTicket refuses a key that is invalid or exists before its vet runs, and writes nothing', async () => { // C12
  const { engine, repo } = await setup();
  const config = loopConfig((await engine.op(c => startLoop(c, withUntil))).config!, withUntil);
  let vetted = 0;
  const o = { project: 'shop', title: 'T', body: 'B', kind: 'review' as const, config, dry: false, vet: () => void vetted++ };
  await expect(engine.op(c => openTicket(c, { ...o, key: '../x' }))).rejects.toMatchObject({ code: 'invalid_key' });
  await expect(engine.op(c => openTicket(c, { ...o, key: 'LOOP-1' }))).rejects.toMatchObject({ code: 'duplicate_ticket', message: 'ticket LOOP-1 already exists' });
  expect(vetted).toBe(0);
  expect(repo.listTickets().map(t => t.key)).toEqual(['LOOP-1']);
  const t = await engine.op(c => openTicket(c, { ...o, key: 'R-1' }));
  expect(vetted).toBe(1);
  expect(t).toMatchObject({ key: 'R-1', kind: 'review', flow: null, dry: false, title: 'T' });
  expect(readFileSync(join(ticketDir('R-1'), 'ticket.md'), 'utf8')).toBe('# T\n\nB\n');
});
