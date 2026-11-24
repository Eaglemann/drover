import { afterEach, expect, spyOn, test } from 'bun:test';
import * as nodeFs from 'node:fs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';
import { join } from 'node:path';
import type { CheckRunner } from '../../src/engine/check';
import { openTicket } from '../../src/engine/commands';
import type { Engine } from '../../src/engine/engine';
import { LOOP_KEY, LOOP_PROMPT, LOOP_ROUNDS, loopConfig, type LoopInput, MAX_LOOP_ROUNDS, startLoop } from '../../src/engine/oneoff';
import { ticketDir } from '../../src/paths';
import { evaluate } from '../../src/policy/evaluate';
import { policyFor } from '../../src/policy/run-policy';
import { readApproved } from '../../src/policy/scope';
import { answer, checks, edited, lastPrompt, liveRun, openAsk, passAudited, setup, teardown, tempProject } from './helpers';

afterEach(teardown);

// drover loop (oneoff.ts): a one-off bounded loop as a ticket of kind `loop` with one stage. Review Focus 5, the loop half.
// D1: these tests report a pass by hand, and a loop's editing persona audits itself (`loopConfig`): they report through `passAudited`.

/** `goal` on `api` by the fake `minimalist`; neither `until` nor `judge`, which each test adds. */
const base: LoopInput = { goal: 'make it green', persona: 'minimalist', repo: 'api' };
const withUntil: LoopInput = { ...base, until: 'true' };
const loop = (engine: Engine, i: LoopInput) => engine.op(c => startLoop(c, i));

const OPENCODE_READER = '---\nagent: opencode\ncan: [read_code]\n---\nYou read.\n';

test.each<[Partial<LoopInput>, RegExp]>([
  [{}, /needs --until or --judge/], [{ until: '' }, /--until/], [{ until: 'a\nb' }, /--until/], [{ until: 'x'.repeat(1001) }, /--until/],
  [{ until: 'true', rounds: 0 }, /rounds/], [{ until: 'true', rounds: 1000 }, /rounds/], [{ until: 'true', rounds: 2.5 }, /rounds/], [{ until: 'true', rounds: MAX_LOOP_ROUNDS + 1 }, /rounds/],
  [{ until: 'true', goal: 'a\u001bb' }, /goal/], [{ until: 'true', goal: '' }, /goal/], [{ until: 'true', goal: ' \n\n ' }, /^the goal must be 1 to 4000 characters/], [{ until: 'true', goal: 'x'.repeat(4001) }, /goal/],
  [{ until: 'true', persona: 'nobody' }, /persona/], [{ until: 'true', persona: 'human' }, /persona/], [{ until: 'true', persona: 'constructor' }, /persona/],
  [{ judge: 'minimalist' }, /read_code, comment, reject_stage/], [{ judge: 'nobody' }, /unknown judge persona nobody/], [{ judge: 'reader' }, /runs opencode/],
  [{ until: 'true', paths: ['../x'] }, /paths/], [{ until: 'true', paths: ['/etc'] }, /paths/], [{ until: 'true', paths: [] }, /paths/], [{ until: 'true', paths: ['src', 'a\u0007'] }, /paths/],
  [{ until: 'true', repo: 'nope' }, /repo/], [{ until: 'true', project: 'nope' }, /project/],
  [{ until: 'true', persona: 'keeper' }, /persona keeper holds write_vault, which only a remember stage's owner may hold/], [{ judge: 'keeper' }, /read_code, comment, reject_stage/], // plan 5, Task 9: no loop runs the vault's keeper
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

test('the title is the goal\'s first line that is not blank', async () => {
  const { engine, repo } = await setup();
  const t = await loop(engine, { ...withUntil, goal: '\n   \n  fix the cart \nand more' });
  expect(t.title).toBe('fix the cart');
  expect(readFileSync(join(ticketDir(t.key), 'ticket.md'), 'utf8')).toBe('# fix the cart\n\n\n   \n  fix the cart \nand more\n'); // the goal as given
  expect(repo.worktreesFor(t.key)[0]!.branch).toBe('feat/LOOP-1-fix-the-cart');
});

test('a loop is not started while drover has not read herdr: nothing is created and no number is used', async () => {
  const { engine, repo, herdr } = await setup();
  herdr.failNext('snapshot');
  await engine.reconcile(); // could not read herdr: the engine has not finished starting
  await expect(loop(engine, withUntil)).rejects.toMatchObject({ code: 'bad_state', message: 'drover has not finished starting; herdr could not be read yet' });
  expect(repo.listTickets()).toEqual([]);
  expect(existsSync(ticketDir('LOOP-1'))).toBe(false);
  expect(repo.getMeta('loop_seq')).toBeNull();
  await engine.tick(); // herdr is read
  expect(await loop(engine, withUntil)).toMatchObject({ key: 'LOOP-1' });
});

test('a loop is stored under the name its project is registered by, whatever its drover.yaml says now', async () => {
  const { engine, repo, projectRoot } = await setup({ limits: { max_active_tickets: 1 }, stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  await engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await engine.startTicket('S-1');
  const file = join(projectRoot, 'drover.yaml');
  writeFileSync(file, stringify({ ...parse(readFileSync(file, 'utf8')), name: 'renamed' }));
  expect(await loop(engine, withUntil)).toMatchObject({ key: 'LOOP-1', project: 'shop', state: 'queued' }); // and so it counts against shop's slots
  expect(await loop(engine, { ...withUntil, project: 'shop' })).toMatchObject({ key: 'LOOP-2', project: 'shop' });
  await expect(loop(engine, { ...withUntil, project: 'renamed' })).rejects.toMatchObject({ code: 'bad_loop', message: 'unknown project: renamed' });
});

test('a project file named as the loop\'s prompt key would be is left alone', async () => {
  const { engine, repo, projectRoot } = await setup();
  writeFileSync(join(projectRoot, '@loop'), 'echo set up\n');
  const file = join(projectRoot, 'drover.yaml');
  writeFileSync(file, stringify({ ...parse(readFileSync(file, 'utf8')), setup: '@loop' }));
  const t = await loop(engine, withUntil);
  const config = repo.getTicket(t.key)!.config!;
  expect(config.prompts['@loop']).toBe('echo set up\n'); // still the setup script
  expect(config.prompts[LOOP_KEY]).toBe(LOOP_PROMPT);
  expect(LOOP_KEY.startsWith('/')).toBe(true); // no file of a project is kept under an absolute path (config/project.ts refuses one outside the project)
});

test('another project whose drover.yaml cannot be read is named, with the way round it; --project leaves it out', async () => {
  const { engine } = await setup();
  const other = tempProject({ name: 'other' });
  await engine.addProject(other);
  writeFileSync(join(other, 'drover.yaml'), 'name: other\nrepos: {}\n');
  const err = await loop(engine, withUntil).catch((e: Error) => e) as Error;
  expect(err).toMatchObject({ code: 'bad_loop' });
  expect(err.message).toStartWith('project other could not be read while looking for the repo api; name the loop\'s project with --project to leave it out: invalid project config:');
  expect(await loop(engine, { ...withUntil, project: 'shop' })).toMatchObject({ key: 'LOOP-1', project: 'shop' });
  await expect(loop(engine, { ...withUntil, project: 'other' })).rejects.toThrow('invalid project config'); // the loop's own project: its error as it is
});

test('a loop is one ticket with one stage, fenced to its repo, with ten rounds', async () => {
  const { engine, repo } = await setup();
  const t = await loop(engine, { goal: 'make it green', until: 'just test', persona: 'minimalist', repo: 'api' });
  expect(t).toMatchObject({ key: 'LOOP-1', kind: 'loop', flow: null, project: 'shop', dry: false });
  const config = repo.getTicket('LOOP-1')!.config!;
  expect(config.stages).toEqual([expect.objectContaining({ id: 'loop', owner: 'minimalist', check: { api: 'just test' }, maxAttempts: 10, timeoutMin: 60, prompt: LOOP_KEY, selfAudit: true })]);
  expect(LOOP_ROUNDS).toBe(10);
  expect(Object.keys(config.repos)).toEqual(['api']);
  // Its one flow is named, so the snapshot is read as a ticket of today's (store/repo.ts reads one without `flows` as an old one, self-audit off).
  expect(config.flows).toEqual({ loop: config.stages });
  expect(config).toMatchObject({ defaultFlow: 'loop', prompts: { [LOOP_KEY]: LOOP_PROMPT } });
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

test('a write outside --paths is denied on the loop\'s run, one inside is allowed', async () => {
  const { engine, repo } = await setup();
  await loop(engine, { ...withUntil, paths: ['src/cart', 'test'] });
  const [wt] = repo.worktreesFor('LOOP-1');
  const policy = policyFor({ repo }, repo.getTicket('LOOP-1')!, liveRun(repo), false);
  expect(policy.fence).toEqual({ api: ['src/cart', 'test'] });
  expect(evaluate(policy, { kind: 'write', path: join(wt!.path, 'src/cart/total.ts') }).decision).toBe('allow');
  expect(evaluate(policy, { kind: 'write', path: join(wt!.path, 'src/user/name.ts') }).decision).toBe('deny');
  expect(evaluate(policy, { kind: 'write', path: join(wt!.path, 'README.md') }).decision).toBe('deny');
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
  await passAudited(env);
  await passAudited(env);
  expect(openAsk(env.repo, 'LOOP-1')).toMatchObject({ kind: 'stopped_stage', type: 'choice', options: ['more rounds', 'take over', 'cancel'], title: 'loop stopped: no progress' });
  expect(env.repo.getTicket('LOOP-1')!.state).toBe('waiting_human');
  expect(env.runCheck.calls.map(c => c.command)).toEqual(['just test', 'just test']);
});

test('--rounds 2 stops after two failing rounds', async () => {
  const env = await looping(['fail:a', 'fail:b'], { rounds: 2 });
  await passAudited(env);
  edited(env, 'LOOP-1');
  await passAudited(env);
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
  await passAudited(env);
  expect(git.calls.filter(c => c.startsWith('commit'))).toHaveLength(1); // the daemon's commit: `minimalist` holds `commit`
  expect(repo.getTicket('LOOP-1')!.state).toBe('done');
  expect(repo.runsFor('LOOP-1')).toEqual([expect.objectContaining({ state: 'passed', proof: 'verified' })]);
  expect(herdr.calls.filter(c => c.method === 'removeWorktree')).toHaveLength(1);
  expect(repo.worktreesFor('LOOP-1')).toEqual([]);
  const note = openAsk(repo, 'LOOP-1');
  expect(note).toMatchObject({ type: 'task', kind: 'note', runId: null, title: 'LOOP-1 finished on branch feat/LOOP-1-make-it-green', body: 'make it green\nWhat it changed is committed on that branch.\nNothing was pushed.' });
  const log = repo.logFor('LOOP-1').map(e => e.action);
  expect(log[log.indexOf('ticket.done') + 1]).toBe('ask.raise'); // the note comes with the end, before anything is waited for
  expect(pr.calls).toEqual([]);
  await answer(engine, repo, 'LOOP-1', 'pass');
  expect(repo.openAsks()).toEqual([]);
  expect(repo.getTicket('LOOP-1')!.state).toBe('done'); // answering the note applies nothing
  expect(pr.calls).toEqual([]);
});

test('a loop whose persona holds no `commit` ends with a note that says its changes are uncommitted and where; `fail` closes the note too', async () => {
  const env = await looping([], { persona: 'planner' }); // `planner` holds no `commit`
  const [wt] = env.repo.worktreesFor('LOOP-1');
  env.herdr.markDirty(wt!.workspaceId);
  await passAudited(env);
  expect(env.repo.getTicket('LOOP-1')!.state).toBe('done');
  expect(env.git.calls.filter(c => c.startsWith('commit'))).toEqual([]);
  expect(env.repo.worktreesFor('LOOP-1')).toEqual([expect.objectContaining({ repo: 'api', kept: true })]);
  expect(openAsk(env.repo, 'LOOP-1')).toMatchObject({
    kind: 'note', type: 'task', title: 'LOOP-1 finished: its changes are not committed',
    body: `make it green\nplanner holds no commit: what it changed is uncommitted in ${wt!.path} (branch feat/LOOP-1-make-it-green), which is kept while it has uncommitted changes.\nNothing was pushed.`,
  });
  await answer(env.engine, env.repo, 'LOOP-1', 'fail');
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.getTicket('LOOP-1')!.state).toBe('done');
});

test('a ticket that is no loop ends without a note', async () => {
  const { engine, repo } = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  await engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await engine.startTicket('S-1');
  await passAudited({ engine, repo });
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

test('openTicket refuses while drover has not read herdr, as starting a ticket is', async () => { // C12
  const { engine, repo, herdr } = await setup();
  const { config } = await loop(engine, withUntil);
  const o = { key: 'R-1', project: 'shop', title: 'T', body: 'B', kind: 'review' as const, config: config!, dry: false };
  herdr.failNext('snapshot');
  await engine.reconcile();
  await expect(engine.op(c => openTicket(c, o))).rejects.toMatchObject({ code: 'bad_state', message: 'drover has not finished starting; herdr could not be read yet' });
  expect(repo.getTicket('R-1')).toBeNull();
  expect(existsSync(ticketDir('R-1'))).toBe(false);
  await engine.tick(); // herdr is read
  expect((await engine.op(c => openTicket(c, o))).key).toBe('R-1');
});

test('what a ticket\'s folder is given is written before the ticket exists: a failure there leaves no ticket, no folder and no number used', async () => { // C12
  const { engine, repo } = await setup();
  const { config } = await loop(engine, withUntil);
  const o = { key: 'R-1', project: 'shop', title: 'T', body: 'B', kind: 'review' as const, config: config!, dry: false };
  let seen = '';
  await expect(engine.op(c => openTicket(c, { ...o, fill: key => {
    seen = `${existsSync(ticketDir(key))} ${repo.getTicket(key) === null}`;
    throw new Error('disk full');
  } }))).rejects.toThrow('disk full');
  expect(seen).toBe('true true'); // the folder was there to write in, the ticket was not
  expect(repo.getTicket('R-1')).toBeNull();
  expect(existsSync(ticketDir('R-1'))).toBe(false);
  // A loop's scope is written that way: when it cannot be, there is no loop and the next one has the number.
  const rename = spyOn(nodeFs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });
  await expect(loop(engine, { ...withUntil, paths: ['src'] })).rejects.toThrow('disk full');
  rename.mockRestore();
  expect(repo.getTicket('LOOP-2')).toBeNull();
  expect(existsSync(ticketDir('LOOP-2'))).toBe(false);
  expect(repo.getMeta('loop_seq')).toBe('1');
  const t = await loop(engine, { ...withUntil, paths: ['src'] });
  expect(t.key).toBe('LOOP-2');
  expect(readApproved('LOOP-2')!.fence).toEqual({ api: ['src'] });
  expect(repo.logFor('LOOP-2').map(e => e.action).slice(0, 3)).toEqual(['ticket.add', 'ticket.start', 'ticket.queue']);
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

test('a loop whose persona edits code is audited before its condition is checked, and a reader\'s loop is not', async () => { // Task A2
  const editor = await looping([]);
  const run = liveRun(editor.repo);
  await expect(editor.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'ok' })).rejects.toMatchObject({ code: 'audit_required' });
  expect(editor.runCheck.calls).toEqual([]); // refused before the check
  expect(editor.repo.getRun(run.id)).toMatchObject({ state: 'working', round: 1, audit: { trace: 'none' } });
  await passAudited(editor);
  expect(editor.repo.getTicket('LOOP-1')!.state).toBe('done');
  expect(editor.repo.logFor('LOOP-1').filter(e => e.action.startsWith('audit.')).map(e => `${e.action} ${e.reason}`)).toEqual(['audit.required loop round 1', 'audit.pass loop round 1']);
  teardown();
  const reader = await looping([], { persona: 'planner' });
  const read = liveRun(reader.repo);
  await reader.engine.agentDone({ runId: read.id }, { status: 'pass', summary: 'ok' });
  await reader.engine.idle();
  expect(reader.repo.getTicket('LOOP-1')!.state).toBe('done');
  expect(reader.repo.getRun(read.id)!.audit).toBeNull();
  expect(reader.repo.logFor('LOOP-1').filter(e => e.action.startsWith('audit.'))).toEqual([]);
});

// ---- The final fix wave of plan 5 (D-M6): a key that differs from a ticket's only by case is one folder on a volume that folds case

test('openTicket refuses a key that differs from a ticket\'s only by case, by name, and touches nothing of that ticket', async () => {
  const { engine, repo } = await setup();
  await engine.addTicket({ project: 'shop', key: 's-1', title: 'The human\'s', body: 'Body' });
  const before = readFileSync(join(ticketDir('s-1'), 'ticket.md'), 'utf8');
  const { config } = await loop(engine, withUntil);
  let vetted = 0;
  await expect(engine.op(core => openTicket(core, { key: 'S-1', project: 'shop', title: 'T', body: 'B', kind: 'review', config: config!, dry: false, vet: () => void vetted++ })))
    .rejects.toMatchObject({ code: 'duplicate_ticket', message: 'a ticket whose key differs only by case exists: s-1' });
  expect(vetted).toBe(0);
  expect(readFileSync(join(ticketDir('s-1'), 'ticket.md'), 'utf8')).toBe(before);
  expect(repo.listTickets().map(t => t.key).sort()).toEqual(['LOOP-1', 's-1']);
});

test('a loop skips the number a ticket of the human\'s holds in another case', async () => {
  const { engine, repo } = await setup();
  await engine.addTicket({ project: 'shop', key: 'loop-1', title: 'The human\'s', body: 'Body' });
  expect(await loop(engine, withUntil)).toMatchObject({ key: 'LOOP-2' });
  expect(repo.getMeta('loop_seq')).toBe('2');
  expect(readFileSync(join(ticketDir('loop-1'), 'ticket.md'), 'utf8')).toContain('The human\'s');
  expect(await loop(engine, withUntil)).toMatchObject({ key: 'LOOP-3' });
});
