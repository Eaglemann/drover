import { afterEach, expect, spyOn, test } from 'bun:test';
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cliPath } from '../../src/agents/channel';
import { agentHandlers, decide, type Decision, foreignIn } from '../../src/daemon/agents';
import { type Judge, startJudge } from '../../src/daemon/judge';
import { MAX_ENTRIES, secretsOf } from '../../src/daemon/secrets';
import { showText } from '../../src/cli/format';
import { takeOver } from '../../src/engine/control';
import { Engine } from '../../src/engine/engine';
import { realGit } from '../../src/engine/git';
import { seatHandlers } from '../../src/daemon/seats';
import { seatDir, stateDir, ticketDir } from '../../src/paths';
import { readApproved, writeApproved } from '../../src/policy/scope';
import { FakePr } from '../../src/pr/fake';
import type { Repo } from '../../src/store/repo';
import { answer, checks, fakeGit, liveRun, openAsk, setup, teardown } from './helpers';

const judges: Judge[] = [];
const temps: string[] = [];
const home = process.env.HOME;

afterEach(() => {
  for (const j of judges.splice(0)) j.stop();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  process.env.HOME = home;
  teardown();
});

const STUB = resolve(import.meta.dir, 'stub-judge-worker.ts');
const WAIT = 'drover: wait for the answer to the ask already raised for this run. Do nothing else until you are told.';
const PUSH = 'git push origin HEAD';
const RAISED = (title: string) => `drover: this needs a human's approval, and an ask was raised: "${title}". Stop here and wait; you will be told the answer.`;
const ONCE = 'Approve allows exactly this action once, in this stage run.';

function judge(...args: Parameters<typeof startJudge>): Judge {
  const j = startJudge(...args);
  judges.push(j);
  return j;
}

/** The session record a Claude Code hook call names: in drover's own Claude Code folder (a call that names one elsewhere fails its run). Not there, so none is stored. */
const RECORD = () => ({ transcript_path: join(stateDir(), 'claude-home/projects/none/none.jsonl'), session_id: 'none', permission_mode: 'dontAsk' });

/** Ticket `key` at its only stage, build, run by a `claude` minimalist with `can`; `src` exists in the api worktree. */
async function atBuild(can = 'read_code, edit_code, run_tests', key = 'S-1') {
  const env = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  writeFileSync(`${env.projectRoot}/personas/minimalist.md`, `---\nagent: claude\ncan: [${can}]\n---\nSmall.\n`);
  await env.engine.addTicket({ project: 'shop', key, title: 'T', body: 'B' });
  await env.engine.startTicket(key);
  const api = realpathSync(env.repo.worktreesFor(key).find(w => w.repo === 'api')!.path);
  mkdirSync(join(api, 'src'));
  const deps = { repo: env.repo, engine: env.engine, judge: judge(env.git) };
  /** One hook call of the ticket's live run, and everything it queued. */
  const call = async (tool: string, input: unknown, over: Record<string, unknown> = {}, d = deps): Promise<Decision> => {
    const decision = await decide(d, liveRun(env.repo), { agent: 'claude', payload: { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: api, ...RECORD(), ...over } });
    await d.engine.idle();
    return decision;
  };
  return { ...env, api, deps, call, bash: (command: string) => call('Bash', { command }), write: (rel: string) => call('Write', { file_path: join(api, rel), content: 'x' }) };
}

const message = (d: Decision): string => (d.decision === 'deny' ? d.message : 'allowed');
const lastAskId = (repo: Repo) => repo.asksForTicket('S-1').at(-1)!.id; // the latest ask, answered or not
const grants = (repo: Repo) => repo.grantsForTicket('S-1').map(g => `${g.kind} ${g.state}`);
const prompts = (env: { herdr: { prompts(p: string): string[] }; repo: Repo }) => env.herdr.prompts(liveRun(env.repo).paneId!).slice(1); // after the launch prompt
/** A new engine on the same store and herdr, reconciled, as a restarted daemon has. */
async function restarted(env: Awaited<ReturnType<typeof atBuild>>) {
  const engine = new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: fakeGit(env.repo) });
  await engine.reconcile();
  await engine.idle();
  return { ...env.deps, engine };
}

// ---- allow, deny, the ask ----

test('an allowed call is allowed and stores the transcript path once', async () => {
  const env = await atBuild();
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), 'drover-home-')));
  temps.push(process.env.HOME);
  const projects = join(realpathSync(stateDir()), 'claude-home/projects/x'); // drover's own Claude Code folder
  mkdirSync(projects, { recursive: true });
  for (const f of ['a1.jsonl', 'b2.jsonl']) writeFileSync(join(projects, f), '');
  expect(await env.bash('ls')).toEqual({ decision: 'allow' });
  expect(liveRun(env.repo).transcript).toBeNull();
  // Only the record of the session the call is from: Claude Code names it after its session id.
  expect(await env.call('Bash', { command: 'ls' }, { transcript_path: join(projects, 'a1.jsonl'), session_id: 'b2' })).toEqual({ decision: 'allow' });
  expect(liveRun(env.repo).transcript).toBeNull();
  expect(await env.call('Bash', { command: 'ls' }, { transcript_path: join(projects, 'a1.jsonl'), session_id: 'a1' })).toEqual({ decision: 'allow' });
  expect(await env.call('Bash', { command: 'ls' }, { transcript_path: join(projects, 'b2.jsonl'), session_id: 'b2' })).toEqual({ decision: 'allow' });
  expect(liveRun(env.repo).transcript).toBe(join(projects, 'a1.jsonl'));
  expect(env.repo.logFor('S-1').filter(e => e.action.startsWith('hook.'))).toEqual([]); // allowed calls are not logged
  // Until then its usage was unknown, said once.
  expect(env.repo.logFor('S-1').filter(e => e.action === 'usage.unknown')).toMatchObject([{ reason: expect.stringContaining('claude-home/projects') }]);
  expect(env.repo.openAsks()).toEqual([]);
});

test.each(['/etc/passwd', 'RUN/fake.jsonl', 'FIFO', 'LINK', 'DIR', '../.claude/projects/x/a.jsonl', 7, null])('transcript_path %p is not stored', async given => {
  const env = await atBuild();
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), 'drover-home-')));
  temps.push(process.env.HOME);
  const projects = join(realpathSync(stateDir()), 'claude-home/projects');
  mkdirSync(join(projects, 'x'), { recursive: true });
  const runDir = join(ticketDir('S-1'), '01-build');
  writeFileSync(join(runDir, 'fake.jsonl'), '');
  Bun.spawnSync(['mkfifo', join(projects, 'fifo')]);
  symlinkSync(join(runDir, 'fake.jsonl'), join(projects, 'link.jsonl'));
  const path = given === 'RUN/fake.jsonl' ? join(runDir, 'fake.jsonl') : given === 'FIFO' ? join(projects, 'fifo')
    : given === 'LINK' ? join(projects, 'link.jsonl') : given === 'DIR' ? join(projects, 'x') : given;
  const run = liveRun(env.repo);
  const decision = await env.call('Bash', { command: 'ls' }, { transcript_path: path, session_id: 'fake' });
  // In drover's own Claude Code folder but not a record of the session: judged, nothing stored. Anywhere else: the agent is not in drover's folder, and its run fails.
  if (['FIFO', 'LINK', 'DIR'].includes(given as string)) expect(decision).toEqual({ decision: 'allow' });
  else {
    expect(message(decision)).toContain("the agent is not running in drover's own configuration directory");
    expect(env.repo.getRun(run.id)!.state).toBe('failed');
  }
  expect(env.repo.getRun(run.id)!.transcript).toBeNull();
});

test('a codex transcript is the rollout file of its session', async () => {
  const env = await atBuild();
  const persona = `${env.projectRoot}/personas/minimalist.md`;
  writeFileSync(persona, '---\nagent: codex\ncan: [read_code, comment, reject_stage]\n---\nSmall.\n');
  await env.engine.addTicket({ project: 'shop', key: 'S-2', title: 'T', body: 'B' });
  await env.engine.startTicket('S-2');
  const run = env.repo.liveRuns().find(r => r.ticket === 'S-2')!;
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), 'drover-home-')));
  temps.push(process.env.HOME);
  const day = join(realpathSync(stateDir()), 'codex-home/sessions/2026/11/20'); // drover's own Codex home
  mkdirSync(day, { recursive: true });
  const id = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
  for (const f of [`rollout-2026-11-20T10-00-00-${id}.jsonl`, 'rollout-2026-11-20T10-00-00-other.jsonl']) writeFileSync(join(day, f), '');
  const api = realpathSync(env.repo.worktreesFor('S-2').find(w => w.repo === 'api')!.path);
  const call = (path: string, session: string) => decide(env.deps, env.repo.getRun(run.id)!, { agent: 'codex', payload: { tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: api, transcript_path: path, session_id: session } });
  await call(join(day, 'rollout-2026-11-20T10-00-00-other.jsonl'), id);
  await call(join(day, `rollout-2026-11-20T10-00-00-${id}.jsonl`), '../x');
  expect(env.repo.getRun(run.id)!.transcript).toBeNull();
  await call(join(day, `rollout-2026-11-20T10-00-00-${id}.jsonl`), id);
  expect(env.repo.getRun(run.id)!.transcript).toBe(join(day, `rollout-2026-11-20T10-00-00-${id}.jsonl`));
  expect(env.repo.logFor('S-2').filter(e => e.action === 'usage.unknown')).toHaveLength(1);
});

test('git push is denied and raises one approve ask that shows the command as data', async () => {
  const env = await atBuild();
  const d = await env.bash(PUSH);
  expect(d).toEqual({ decision: 'deny', message: RAISED(`push: ${PUSH}`) });
  const ask = openAsk(env.repo, 'S-1');
  expect(ask).toMatchObject({
    kind: 'grant', type: 'approve', title: `push: ${PUSH}`, runId: liveRun(env.repo).id,
    body: `minimalist in build tried this, and was denied. ${ONCE}\n| tool: Bash\n| shell:${PUSH}\n| in ${JSON.stringify(env.api)}`, // where it runs: part of what is approved
  });
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(grants(env.repo)).toEqual(['once pending']);
  expect(env.repo.grantsForTicket('S-1')[0]).toMatchObject({ key: `shell:${PUSH}\nin ${JSON.stringify(env.api)}`, askId: ask.id });
  expect(env.repo.logFor('S-1').filter(e => e.action === 'hook.deny')).toMatchObject([{ actor: 'persona:minimalist', reason: `shell:${PUSH}\nin ${JSON.stringify(env.api)}`, source: 'never_auto' }]);
  expect(prompts(env)).toEqual([]); // the command reaches no pane
});

test('a second denial while the ask is open raises nothing', async () => {
  const env = await atBuild();
  await env.bash(PUSH);
  expect(message(await env.bash('git merge main'))).toBe(WAIT);
  expect(message(await env.write('package.json'))).toBe(WAIT); // an important change waits too: its ask could not be raised now
  expect(await env.bash('ls')).toEqual({ decision: 'allow' }); // what the policy allows is still allowed
  expect(env.repo.openAsks()).toHaveLength(1);
  expect(grants(env.repo)).toEqual(['once pending']);
});

test('approve grants that exact action once', async () => {
  const env = await atBuild();
  await env.bash(PUSH);
  const first = openAsk(env.repo, 'S-1');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(prompts(env)).toEqual([`Approved: your ask ${first.id}. Retry what was denied.`]);
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(env.repo.getAsk(first.id)).toMatchObject({ appliedAt: expect.any(Number), deliveredAt: expect.any(Number) });
  expect(message(await env.bash('git push origin main'))).toContain('an ask was raised'); // another action is not that action
  await answer(env.engine, env.repo, 'S-1', 'reject');
  // The grant is for the exact text: one that differs only in spaces or tabs is not covered.
  for (const other of ['git  push origin HEAD', 'git push origin  HEAD', 'git\tpush origin HEAD', 'git push origin HEAD ', ' git push origin HEAD']) {
    expect(message(await env.bash(other))).toContain('an ask was raised');
    await answer(env.engine, env.repo, 'S-1', 'reject');
  }
  expect(await env.bash(PUSH)).toEqual({ decision: 'allow' });
  expect(grants(env.repo)).toEqual(['once used', ...Array(6).fill('once rejected')]);
  expect(message(await env.bash(PUSH))).toBe(RAISED(`push: ${PUSH}`));
  expect(openAsk(env.repo, 'S-1').id).not.toBe(first.id);
});

test('reject grants nothing', async () => {
  const env = await atBuild();
  await env.bash(PUSH);
  const ask = openAsk(env.repo, 'S-1');
  await answer(env.engine, env.repo, 'S-1', 'reject', 'not now');
  expect(prompts(env)).toEqual([`Rejected: your ask ${ask.id}.\nNote: not now`]);
  expect(grants(env.repo)).toEqual(['once rejected']);
  expect(message(await env.bash(PUSH))).toContain('an ask was raised');
});

test('two calls at once cannot both spend one grant', async () => {
  const env = await atBuild();
  await env.bash(PUSH);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  const hook = agentHandlers(env.engine, env.repo, env.deps.judge).hook!;
  const params = { agent: 'claude', payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: PUSH }, cwd: env.api, ...RECORD() } };
  const both = await Promise.all([hook(liveRun(env.repo), params), hook(liveRun(env.repo), params)]) as Decision[];
  expect(both.map(d => d.decision).sort()).toEqual(['allow', 'deny']);
  // And decided side by side, without the handler's turn-taking: the grant is still spent once.
  await env.engine.idle();
  await answer(env.engine, env.repo, 'S-1', 'approve');
  const run = liveRun(env.repo);
  const raced = await Promise.all([decide(env.deps, run, params), decide(env.deps, run, params)]);
  expect(raced.map(d => d.decision).sort()).toEqual(['allow', 'deny']);
  expect(message(raced.find(d => d.decision === 'deny')!)).toContain('was used by another call');
});

// ---- the fence and important changes ----

test('an out-of-fence edit, approved, widens the fence for the ticket', async () => {
  const env = await atBuild();
  writeApproved('S-1', { fence: { api: ['src'], web: ['.'] }, important: [], widened: {}, declared: true });
  expect(await env.write('src/a.ts')).toEqual({ decision: 'allow' });
  expect(message(await env.write('lib/a.ts'))).toBe(RAISED('edit outside the fence: api:lib/a.ts'));
  const ask = openAsk(env.repo, 'S-1');
  expect(ask.body).toBe(`minimalist in build tried this, and was denied. Approve adds this to the ticket's scope fence, for the rest of the ticket: api:lib/a.ts\n| tool: Write\n| write:${join(env.api, 'lib/a.ts')}`);
  expect(grants(env.repo)).toEqual(['file pending']);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(readApproved('S-1')).toMatchObject({ fence: { api: ['src', 'lib/a.ts'] }, widened: { api: ['lib/a.ts'] }, important: [] });
  expect(await env.write('lib/a.ts')).toEqual({ decision: 'allow' });
  expect(await env.write('lib/a.ts')).toEqual({ decision: 'allow' }); // not one edit: the rest of the ticket
  // A later run of the same ticket.
  const before = liveRun(env.repo);
  env.herdr.killPane(before.paneId!);
  await env.engine.tick();
  await env.engine.idle();
  expect(liveRun(env.repo).id).not.toBe(before.id);
  expect(await env.write('lib/a.ts')).toEqual({ decision: 'allow' });
  expect(message(await env.write('lib/b.ts'))).toContain('edit outside the fence: api:lib/b.ts');
});

test('a fence ask raised by a command says that approving also runs that command once', async () => {
  const env = await atBuild();
  writeApproved('S-1', { fence: { api: ['src'], web: ['.'] }, important: [], widened: {}, declared: true });
  expect(message(await env.bash('echo x > lib/a.ts'))).toBe(RAISED('edit outside the fence: api:lib/a.ts'));
  expect(openAsk(env.repo, 'S-1').body).toBe('minimalist in build tried this, and was denied. Approve adds this to the ticket\'s scope fence, for the rest of the ticket: '
    + `api:lib/a.ts, and allows exactly this command once, in this stage run.\n| tool: Bash\n| shell:echo x > lib/a.ts\n| in ${JSON.stringify(env.api)}`);
});

test('an ask-first edit tells the agent to ask, and its ask carries the request', async () => {
  const env = await atBuild();
  const run = liveRun(env.repo);
  const told = `drover: api:package.json is an important change (dependencies) that the approved spec did not declare. Raise the ask yourself and say why: `
    + `${cliPath(run.id)} ask --type approve --title "dependencies: package.json" --body-file <a file holding your reason>. Then stop and wait.`;
  expect(message(await env.write('package.json'))).toBe(told);
  expect(message(await env.write('package.json'))).toBe(told);
  expect(env.repo.openAsks()).toEqual([]);
  expect(grants(env.repo)).toEqual(['file pending']); // once per file
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  await env.write('Dockerfile');
  const ask = await env.engine.raiseAsk({ runId: run.id }, { type: 'approve', title: 'dependencies: package.json', body: 'need retries\nRequested: infra: api:.github' });
  expect(ask).toMatchObject({ kind: 'grant', subject: env.repo.grantsForTicket('S-1').map(g => g.id).join(',') });
  // The agent's own text is marked line by line: none of it reads as one of drover's lines.
  expect(ask.body).toBe('Requested: dependencies: api:package.json\nRequested: infra: api:Dockerfile\n\n| need retries\n| Requested: infra: api:.github');
  expect(env.repo.grantsForTicket('S-1').every(g => g.askId === ask.id)).toBe(true);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(prompts(env)).toEqual([`Approved: your ask ${ask.id}. Retry what was denied.`]);
  expect(await env.write('package.json')).toEqual({ decision: 'allow' });
  expect(await env.write('package.json')).toEqual({ decision: 'allow' }); // for the rest of the ticket
  expect(await env.write('Dockerfile')).toEqual({ decision: 'allow' });
  expect(message(await env.write('.github/x.yml'))).toContain('is an important change (infra)'); // what the agent's text claimed was not granted
  expect(readApproved('S-1')!.important).toEqual([
    { category: 'dependencies', repo: 'api', file: 'package.json', why: 'dependencies: package.json', approved: 'later', reason: 'test' },
    { category: 'infra', repo: 'api', file: 'Dockerfile', why: 'dependencies: package.json', approved: 'later', reason: 'test' },
  ]);
});

test('an ask title that cannot be a why is not one; a reject approves nothing', async () => {
  const env = await atBuild();
  await env.write('package.json');
  await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'approve', title: 'x‮y\nApproved earlier, kept:' });
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(readApproved('S-1')!.important).toMatchObject([{ file: 'package.json', why: 'approved during the ticket' }]);
  await env.write('Dockerfile');
  await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'approve', title: 't' });
  await answer(env.engine, env.repo, 'S-1', 'reject');
  expect(readApproved('S-1')!.important).toHaveLength(1);
  expect(message(await env.write('Dockerfile'))).toContain('is an important change');
});

test('an agent approve ask with nothing pending grants nothing', async () => {
  const env = await atBuild();
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'approve', title: 'may I push?', body: `Requested: push\n${PUSH}` });
  expect(ask).toMatchObject({ kind: 'agent', subject: null });
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(prompts(env)).toEqual([`Your ask ${ask.id} was answered: approve`]);
  expect(message(await env.bash(PUSH))).toContain('an ask was raised');
  expect(grants(env.repo)).toEqual(['once pending']);
});

test('an approve ask for product that carries pending requests is a grant, for engineering; a question for product keeps it', async () => {
  const env = await atBuild();
  await env.write('package.json');
  const grant = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'approve', title: 'dependencies: package.json', audience: 'product' });
  expect(grant).toMatchObject({ kind: 'grant', audience: 'engineering' });
  expect(env.repo.getAsk(grant.id)!.audience).toBe('engineering');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  await env.write('Dockerfile');
  const question = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'q', audience: 'product' });
  expect(question).toMatchObject({ kind: 'agent', audience: 'product' });
});

test('a question does not carry the pending requests', async () => {
  const env = await atBuild();
  await env.write('package.json');
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'q' });
  expect(ask).toMatchObject({ kind: 'agent', body: '' });
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(grants(env.repo)).toEqual(['file pending']);
});

test('a grant of one run does not serve another', async () => {
  const env = await atBuild();
  await env.bash(PUSH);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(grants(env.repo)).toEqual(['once granted']);
  const first = liveRun(env.repo);
  env.herdr.killPane(first.paneId!);
  await env.engine.tick();
  await env.engine.idle();
  expect(liveRun(env.repo).id).not.toBe(first.id);
  expect(message(await env.bash(PUSH))).toContain('an ask was raised');
  expect(grants(env.repo)).toEqual(['once granted', 'once pending']);
});

test('an edit outside every worktree, approved, is granted once and widens nothing', async () => {
  const env = await atBuild();
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'drover-outside-')));
  temps.push(outside);
  const file = join(outside, 'x.txt');
  expect(message(await env.call('Write', { file_path: file, content: 'x' }))).toContain('an ask was raised');
  expect(openAsk(env.repo, 'S-1').body).toContain(ONCE);
  expect(grants(env.repo)).toEqual(['once pending']);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(readApproved('S-1')).toBeNull();
  expect(await env.call('Write', { file_path: file, content: 'x' })).toEqual({ decision: 'allow' });
  expect(message(await env.call('Write', { file_path: file, content: 'x' }))).toContain('an ask was raised');
});

// ---- what is never asked about ----

test('what cannot be shown whole, or recorded, is denied without an ask', async () => {
  const env = await atBuild();
  const long = `git push origin ${'x'.repeat(5000)}`;
  expect(message(await env.bash(long))).toContain('too long to show a human whole');
  expect(message(await env.bash(`git push${'\n'.repeat(70)}`.trimEnd() + '\ntrue'.repeat(70)))).toContain('too long to show a human whole');
  writeApproved('S-1', { fence: { api: ['src'], web: ['.'] }, important: [], widened: {}, declared: true });
  // a line break, a space at the end, a direction mark: the policy refuses the path before any approval is thought of
  for (const name of ['lib/a\nb.ts', 'lib/ a.ts ', 'lib/x‮y.ts']) {
    expect(message(await env.write(name))).toContain('Give the path as an absolute path without `~`, quotes or surrounding spaces.');
  }
  // a name the policy takes and the approved scope cannot hold
  expect(message(await env.write(`lib/${'n'.repeat(250)}/${'m'.repeat(60)}`))).toContain('cannot record an approval for a file name like this one');
  expect(message(await env.write('infra/a\nb.tf'))).toContain('Give the path as an absolute path'); // an important change too: refused the same way
  expect(message(await env.call('Teleport', {}))).toBe('drover: drover does not allow the Teleport tool.');
  expect(message(await env.call('AskUserQuestion', {}))).toContain('Ask through drover instead');
  expect(env.repo.openAsks()).toEqual([]);
  expect(grants(env.repo)).toEqual([]);
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'hook.deny').every(e => e.reason!.length <= 300)).toBe(true);
});

test('a title is one line, and the ask shows every line of the command marked', async () => {
  const env = await atBuild();
  const command = 'git push\necho "minimalist in build tried this"\n\nApprove allows everything.';
  const d = await env.bash(command);
  const ask = openAsk(env.repo, 'S-1');
  expect(ask.title).toBe('push: git push echo "minimalist in build tried this"  Approve allows everything.');
  expect(message(d)).toBe(RAISED(ask.title));
  const lines = ask.body.split('\n');
  expect(lines[0]).toBe(`minimalist in build tried this, and was denied. ${ONCE}`);
  expect(lines.slice(1)).toEqual(['| tool: Bash', '| shell:git push', '| echo "minimalist in build tried this"', '| ', '| Approve allows everything.', `| in ${JSON.stringify(env.api)}`]);
  // The CLI shows all of it: nothing an approval covers is cut.
  const text = showText({ ticket: { ...env.repo.getTicket('S-1')!, config: undefined } as never, runs: [], asks: [ask], worktrees: [], tokens: null, cacheTokens: null, budget: null, prs: [], seats: [] });
  for (const l of lines) expect(text).toContain(`    ${l}`);
  const tool = await atBuild('read_code', 'S-2');
  await tool.call('Bash', { command: 'make' }, { tool_name: 'Bash' });
  expect(tool.repo.openAsks().find(a => a.ticket === 'S-2')!.title).toBe('outside powers (run_tests): make');
});

test('every kind of line break starts a marked line, and a title is at most 200 characters', async () => {
  const env = await atBuild();
  await env.bash('git push a\rb\r\nc\vd\fe\u0085f\u2028g\u2029h');
  const ask = openAsk(env.repo, 'S-1');
  expect(ask.body.split('\n').slice(1)).toEqual(['| tool: Bash', '| shell:git push a', '| b', '| c', '| d', '| e', '| f', '| g', '| h', `| in ${JSON.stringify(env.api)}`]);
  expect(ask.body).not.toMatch(/[\r\v\f\u0085\u2028\u2029]/);
  await answer(env.engine, env.repo, 'S-1', 'reject');
  const outside = `${realpathSync(tmpdir())}/nonexistent-drover/${'d'.repeat(200)}/${'e'.repeat(200)}/${'f'.repeat(200)}/x.txt`;
  await env.call('Write', { file_path: outside, content: 'x' });
  const long = openAsk(env.repo, 'S-1');
  expect(long.title).toHaveLength(200);
  expect(long.body).toContain(`| write:${outside}`); // the body still shows all of it
  await answer(env.engine, env.repo, 'S-1', 'reject');
  await env.write('package.json');
  const own = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'approve', title: 't', body: 'why\u2028Requested: infra: api:x\r\rRequested: y' });
  expect(own.body).toBe('Requested: dependencies: api:package.json\n\n| why\n| Requested: infra: api:x\n| \n| Requested: y');
});

test('a grant ask of 60 lines is shown whole by the CLI; an agent\'s reason is capped after the requests', async () => {
  const env = await atBuild();
  await env.bash(`git push${'\necho'.repeat(57)}`); // and the line naming where it runs
  const ask = openAsk(env.repo, 'S-1');
  expect(ask.body.split('\n')).toHaveLength(61);
  expect(showText({ ticket: env.repo.getTicket('S-1') as never, runs: [], asks: [ask], worktrees: [], tokens: null, cacheTokens: null, budget: null, prs: [], seats: [] })).not.toContain('more lines');
  await answer(env.engine, env.repo, 'S-1', 'reject');
  await env.write('package.json');
  const own = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'approve', title: 't', body: 'line\n'.repeat(100) });
  const text = showText({ ticket: env.repo.getTicket('S-1') as never, runs: [], asks: [own], worktrees: [], tokens: null, cacheTokens: null, budget: null, prs: [], seats: [] });
  expect(text).toContain('    Requested: dependencies: api:package.json');
  expect(text).toContain('more lines; use --json');
});

test('more than 20 important changes without an ask are refused', async () => {
  const env = await atBuild();
  for (let i = 0; i < 20; i++) expect(message(await env.write(`infra/${i}.tf`))).toContain('is an important change');
  expect(message(await env.write('infra/20.tf'))).toContain('too many important changes are waiting');
  expect(message(await env.write('infra/3.tf'))).toContain('is an important change'); // one already recorded is told again
  expect(grants(env.repo)).toHaveLength(20);
});

test('a request the daemon cannot read is denied', async () => {
  const env = await atBuild();
  const run = liveRun(env.repo);
  const payload = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: env.api, ...RECORD() };
  for (const params of [{ agent: 'codex', payload }, { payload }, { agent: 'claude' }, { agent: 'claude', payload: [payload] }, { agent: 'claude', payload: 'ls' }]) {
    expect(message(await decide(env.deps, run, params))).toBe('drover: the tool call could not be read; the action is denied.');
  }
  // A working directory that is not an absolute path in a worktree: the agent did not start where drover started it (launch.test.ts).
  expect(message(await decide(env.deps, run, { agent: 'claude', payload: { ...payload, cwd: 'relative' } }))).toContain('did not start in the ticket\'s worktree');
  expect(message(await decide(env.deps, { ...run, id: 999 }, { agent: 'claude', payload }))).toContain('is not at work');
});

test('with an open budget ask everything but the drover command is denied', async () => {
  const env = await atBuild();
  const run = liveRun(env.repo);
  env.repo.setTicketState('S-1', 'waiting_human');
  env.repo.insertAsk({ ticket: 'S-1', runId: run.id, type: 'approve', title: 'over budget', body: '', options: [], kind: 'budget', subject: null });
  expect(message(await env.bash('ls'))).toBe('drover: This ticket is over its token budget. Stop and wait.');
  expect(await env.bash(`${cliPath(run.id)} ask --type question --title "x"`)).toEqual({ decision: 'allow' });
});

// ---- pause, cancel, ended runs ----

test('a call on a paused ticket is denied and raises nothing', async () => {
  const env = await atBuild();
  await env.engine.pauseTicket('S-1');
  expect(message(await env.bash('ls'))).toBe('drover: this ticket is paused by a human; the action is denied. Do nothing until you are told.');
  expect(message(await env.bash(PUSH))).toContain('is paused by a human');
  expect(env.repo.openAsks()).toEqual([]);
  expect(grants(env.repo)).toEqual([]);
});

// ---- taken over ----

const takeOverS1 = (env: Awaited<ReturnType<typeof atBuild>>) => env.engine.op(core => takeOver(core, core.ticket('S-1')));

test('a taken-over ticket\'s hook calls are judged, and a denial raises a grant ask', async () => {
  const env = await atBuild();
  await takeOverS1(env);
  expect(await env.bash('ls')).toEqual({ decision: 'allow' });
  expect(await env.bash(PUSH)).toEqual({ decision: 'deny', message: RAISED(`push: ${PUSH}`) });
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'grant', type: 'approve', title: `push: ${PUSH}` });
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'paused', takenOver: true });
  expect(message(await env.bash('git merge main'))).toBe(WAIT); // one ask at a time
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'paused', takenOver: true });
  expect(prompts(env)).toEqual([]); // told at hand back
  expect(await env.bash(PUSH)).toEqual({ decision: 'allow' });
  await env.engine.resumeTicket('S-1');
  await env.engine.idle();
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', takenOver: false });
  expect(prompts(env)).toEqual([`Approved: your ask ${lastAskId(env.repo)}. Retry what was denied.`]);
});

test('an ask-first write while taken over raises one grant ask', async () => {
  const env = await atBuild();
  await takeOverS1(env);
  const d = await env.write('package.json');
  expect(d).toEqual({ decision: 'deny', message: RAISED('dependencies: package.json') });
  expect(message(d)).not.toContain(' ask --type');
  expect(message(await env.write('package.json'))).toBe(WAIT);
  const asks = env.repo.openAsks();
  expect(asks).toHaveLength(1);
  expect(asks[0]).toMatchObject({ kind: 'grant', type: 'approve', title: 'dependencies: package.json' });
  expect(asks[0]!.body).toContain('A human has taken over this ticket.');
  expect(asks[0]!.body).toContain('api:package.json');
  expect(grants(env.repo)).toEqual(['file pending']);
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'paused', takenOver: true });
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(await env.write('package.json')).toEqual({ decision: 'allow' });
  expect(readApproved('S-1')!.important).toEqual([{ category: 'dependencies', repo: 'api', file: 'package.json', why: 'dependencies: package.json', approved: 'later', reason: 'test' }]);
});

test('a paused ticket that is not taken over still denies every call and raises nothing', async () => {
  const env = await atBuild();
  await env.engine.pauseTicket('S-1');
  expect(env.repo.getTicket('S-1')!.takenOver).toBe(false);
  expect(message(await env.bash('ls'))).toContain('is paused by a human');
  expect(message(await env.write('package.json'))).toContain('is paused by a human');
  expect(message(await env.bash(PUSH))).toContain('is paused by a human');
  expect(env.repo.openAsks()).toEqual([]);
  expect(grants(env.repo)).toEqual([]);
});

test('an ask raised for a ticket paused meanwhile leaves it paused; its answer is told at resume', async () => {
  const env = await atBuild();
  const run = liveRun(env.repo);
  // The denial was decided while the ticket was active; the pause was queued before its ask.
  const grant = env.repo.insertGrant({ ticket: 'S-1', runId: run.id, kind: 'once', key: `shell:${PUSH}\nin ${JSON.stringify(env.api)}`, detail: '{}', state: 'pending', askId: null });
  await env.engine.pauseTicket('S-1');
  await env.engine.raiseGrantAsk(run.id, grant.id, 'push: x', 'body');
  const ask = openAsk(env.repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'grant', subject: String(grant.id) });
  expect(env.repo.getTicket('S-1')!.state).toBe('paused');
  await env.engine.answerAsk(ask.id, { answer: 'approve', why: 'test' });
  await env.engine.idle();
  expect(env.repo.getTicket('S-1')!.state).toBe('paused');
  expect(grants(env.repo)).toEqual(['once granted']);
  expect(prompts(env)).toEqual([]);
  expect(message(await env.bash(PUSH))).toContain('is paused by a human'); // granted, and still nothing runs while paused
  await env.engine.resumeTicket('S-1');
  await env.engine.idle();
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(prompts(env)).toEqual([`Approved: your ask ${ask.id}. Retry what was denied.`]);
  expect(await env.bash(PUSH)).toEqual({ decision: 'allow' });
});

test('pausing while a grant ask is open keeps the ask; resume waits on it again', async () => {
  const env = await atBuild();
  await env.bash(PUSH);
  await env.engine.pauseTicket('S-1');
  expect(openAsk(env.repo, 'S-1').kind).toBe('grant');
  await env.engine.resumeTicket('S-1');
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(await env.bash(PUSH)).toEqual({ decision: 'allow' });
});

test('cancelling while a grant ask is open supersedes it and grants nothing', async () => {
  const env = await atBuild();
  const run = liveRun(env.repo);
  await env.bash(PUSH);
  const ask = openAsk(env.repo, 'S-1');
  await env.engine.cancelTicket('S-1');
  await env.engine.idle();
  expect(env.repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'superseded' });
  await expect(env.engine.answerAsk(ask.id, { answer: 'approve', why: 'test' })).rejects.toMatchObject({ code: 'already_answered' });
  expect(grants(env.repo)).toEqual(['once pending']);
  expect(message(await decide(env.deps, run, { agent: 'claude', payload: { tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: env.api, ...RECORD() } }))).toContain('is not at work');
});

test('a grant for a run that has ended raises no ask and serves nobody', async () => {
  const env = await atBuild();
  const run = liveRun(env.repo);
  const grant = env.repo.insertGrant({ ticket: 'S-1', runId: run.id, kind: 'once', key: `shell:${PUSH}`, detail: '{}', state: 'pending', askId: null });
  env.herdr.killPane(run.paneId!);
  await env.engine.tick();
  await env.engine.raiseGrantAsk(run.id, grant.id, 'push: x', 'body');
  await env.engine.idle();
  expect(env.repo.openAsks()).toEqual([]);
  expect(grants(env.repo)).toEqual(['once rejected']);
  expect(env.repo.logFor('S-1').some(e => e.action === 'grant.drop')).toBe(true);
  // An ask already open when its run ends is superseded with the run.
  await env.bash(PUSH);
  const ask = openAsk(env.repo, 'S-1');
  env.herdr.killPane(liveRun(env.repo).paneId!);
  await env.engine.answerAsk(ask.id, { answer: 'approve', why: 'test' }); // the pane is found gone when the answer is delivered
  await env.engine.idle();
  expect(liveRun(env.repo).id).not.toBe(ask.runId);
  expect(message(await env.bash(PUSH))).toContain('an ask was raised'); // the new run asks for itself
});

test('an ask that cannot be raised does not leave the run waiting for good', async () => {
  const env = await atBuild();
  const failing = { ...env.deps, engine: { raiseGrantAsk: () => Promise.reject(new Error('the store is gone')), idle: async () => {} } };
  expect(message(await env.call('Bash', { command: PUSH }, {}, failing as never))).toBe(RAISED(`push: ${PUSH}`));
  await new Promise(r => setTimeout(r, 0));
  expect(grants(env.repo)).toEqual(['once rejected']);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'grant.drop')).toMatchObject([{ reason: expect.stringContaining('the store is gone') }]);
  expect(message(await env.bash(PUSH))).toBe(RAISED(`push: ${PUSH}`)); // asked about again, this time raised
  expect(openAsk(env.repo, 'S-1').kind).toBe('grant');
});

test('a second ask is never raised for a ticket that has one open', async () => {
  const env = await atBuild();
  const run = liveRun(env.repo);
  await env.engine.raiseAsk({ runId: run.id }, { type: 'question', title: 'q' });
  expect(message(await env.bash(PUSH))).toBe(WAIT);
  const grant = env.repo.insertGrant({ ticket: 'S-1', runId: run.id, kind: 'once', key: 'shell:x', detail: '{}', state: 'pending', askId: null });
  await env.engine.raiseGrantAsk(run.id, grant.id, 't', 'b');
  expect(env.repo.openAsks()).toHaveLength(1);
  expect(grants(env.repo)).toEqual(['once rejected']);
});

// ---- restarts ----

test('a daemon restart between the denial, the answer and the retry loses nothing and grants once', async () => {
  const env = await atBuild();
  await env.bash(PUSH);
  const ask = openAsk(env.repo, 'S-1');
  const second = await restarted(env);
  expect(openAsk(env.repo, 'S-1').id).toBe(ask.id);
  expect(message(await env.call('Bash', { command: PUSH }, {}, second))).toBe(WAIT);
  await answer(second.engine, env.repo, 'S-1', 'approve');
  const third = await restarted(env);
  expect(prompts(env).filter(p => p.startsWith('Approved'))).toEqual([`Approved: your ask ${ask.id}. Retry what was denied.`]);
  expect(await env.call('Bash', { command: PUSH }, {}, third)).toEqual({ decision: 'allow' });
  const fourth = await restarted(env);
  expect(message(await env.call('Bash', { command: PUSH }, {}, fourth))).toContain('an ask was raised');
  expect(grants(env.repo)).toEqual(['once used', 'once pending']);
});

test('recovery carries out a stored answer exactly once', async () => {
  const env = await atBuild();
  writeApproved('S-1', { fence: { api: ['src'], web: ['.'] }, important: [], widened: {}, declared: true });
  await env.write('lib/a.ts');
  const ask = openAsk(env.repo, 'S-1');
  env.repo.answerAsk(ask.id, 'approve', null); // the daemon died right after storing the answer
  const second = await restarted(env);
  expect(env.repo.getAsk(ask.id)).toMatchObject({ appliedAt: expect.any(Number), deliveredAt: expect.any(Number) });
  expect(grants(env.repo)).toEqual(['file granted']);
  expect(readApproved('S-1')!.fence.api).toEqual(['src', 'lib/a.ts']);
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(prompts(env).filter(p => p.startsWith('Approved'))).toHaveLength(1);
  await restarted(env);
  await second.engine.reconcile();
  expect(prompts(env).filter(p => p.startsWith('Approved'))).toHaveLength(1);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'ask.apply')).toHaveLength(1);
  expect(readApproved('S-1')!.fence.api).toEqual(['src', 'lib/a.ts']);
  // Died between the scope and the store: carried out again, nothing added twice.
  await env.write('lib/b.ts');
  const next = openAsk(env.repo, 'S-1');
  writeApproved('S-1', { ...readApproved('S-1')!, fence: { api: ['src', 'lib/a.ts', 'lib/b.ts'], web: ['.'] } });
  env.repo.answerAsk(next.id, 'approve', null);
  await restarted(env);
  expect(readApproved('S-1')!.fence.api).toEqual(['src', 'lib/a.ts', 'lib/b.ts']);
  expect(grants(env.repo)).toEqual(['file granted', 'file granted']);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'ask.apply')).toHaveLength(2);
});

test('an ask queued and not raised when the daemon stopped is raised by the next one', async () => {
  const env = await atBuild();
  // Nothing runs the engine's queue: the daemon stops right after the decision.
  const frozen = { ...env.deps, engine: { raiseGrantAsk: () => new Promise<void>(() => {}), idle: async () => {} } };
  expect(message(await env.call('Bash', { command: PUSH }, {}, frozen as never))).toBe(RAISED(`push: ${PUSH}`));
  expect(env.repo.openAsks()).toEqual([]);
  expect(message(await env.call('Bash', { command: 'git merge x' }, {}, frozen as never))).toBe(WAIT); // one is on its way
  await restarted(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'grant', title: `push: ${PUSH}`, body: expect.stringContaining(`| shell:${PUSH}`) });
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(prompts(env)).toEqual([]); // the ask came first: an agent told to wait is not nudged
  await restarted(env);
  expect(env.repo.openAsks()).toHaveLength(1);
});

test('after a restart no ask is raised for a run whose pane is gone: it is interrupted', async () => {
  const env = await atBuild();
  const run = liveRun(env.repo);
  const frozen = { ...env.deps, engine: { raiseGrantAsk: () => new Promise<void>(() => {}), idle: async () => {} } };
  await env.call('Bash', { command: PUSH }, {}, frozen as never);
  env.herdr.killPane(run.paneId!);
  await restarted(env);
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  expect(env.repo.openAsks()).toEqual([]);
  expect(grants(env.repo)).toEqual(['once rejected']);
  expect(liveRun(env.repo).id).not.toBe(run.id);
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
});

// ---- the judge: never the daemon's thread ----

test('the hook answers while the engine queue is busy', async () => {
  const env = await atBuild();
  env.herdr.startAgent = () => new Promise(() => {}); // the launch of another ticket never returns
  await env.engine.addTicket({ project: 'shop', key: 'S-2', title: 'T', body: 'B' });
  void env.engine.startTicket('S-2');
  await new Promise(r => setTimeout(r, 20));
  const run = liveRun(env.repo);
  const payload = (command: string) => ({ agent: 'claude', payload: { tool_name: 'Bash', tool_input: { command }, cwd: env.api, ...RECORD() } });
  expect(await decide(env.deps, run, payload('ls'))).toEqual({ decision: 'allow' });
  expect(message(await decide(env.deps, run, payload(PUSH)))).toBe(RAISED(`push: ${PUSH}`)); // decided; its ask waits in the queue
  expect(env.repo.openAsks()).toEqual([]);
  expect(message(await decide(env.deps, run, payload(PUSH)))).toBe(WAIT);
});

test('a decision takes well under half a second once the worker is warm', async () => {
  const env = await atBuild();
  for (let i = 0; i < 300; i++) writeFileSync(join(env.api, 'src', `f${i}.ts`), '');
  await env.bash('ls');
  const t = performance.now();
  for (let i = 0; i < 10; i++) await env.bash(`ls src/f${i}.ts`);
  expect((performance.now() - t) / 10).toBeLessThan(500);
});

test('a policy call that never returns is a denial within the deadline, and holds up nobody else', async () => {
  const env = await atBuild();
  const stuck = { ...env.deps, judge: judge(env.git, STUB, 1500) };
  await env.engine.addTicket({ project: 'shop', key: 'S-2', title: 'T', body: 'B' });
  await env.engine.startTicket('S-2');
  const [one, two] = ['S-1', 'S-2'].map(key => env.repo.liveRuns().find(r => r.ticket === key)!);
  // each run's call comes from its own ticket's worktree
  const payload = (tool: string, run = one!) => ({ agent: 'claude', payload: { tool_name: tool, tool_input: {}, cwd: env.repo.worktreesFor(run.ticket)[0]!.path, ...RECORD() } });
  await decide(stuck, two!, payload('Read', two)); // both workers are up before anything is timed
  let ticks = 0;
  const timer = setInterval(() => ticks++, 10); // the daemon's own loop
  const t = Date.now();
  const spin = decide(stuck, one!, payload('Spin'));
  const others = [];
  for (let i = 0; i < 5; i++) {
    const at = Date.now();
    expect(await decide(stuck, two!, payload('Read', two))).toEqual({ decision: 'allow' });
    await env.engine.tick();
    others.push(Date.now() - at);
  }
  expect(Math.max(...others)).toBeLessThan(750); // answered while the other call spins: well inside its 1.5 s deadline
  expect(message(await spin)).toBe('drover: the request could not be judged in time; write the command plainly. The action is denied.');
  clearInterval(timer);
  const took = Date.now() - t;
  expect(took).toBeGreaterThanOrEqual(1490);
  expect(took).toBeLessThan(5000);
  expect(ticks).toBeGreaterThan(took / 10 / 2); // the loop kept turning
  expect(env.repo.logFor('S-1').filter(e => e.action === 'hook.deny')).toMatchObject([{ reason: 'Spin', source: 'time' }]);
  expect(await decide(stuck, one!, payload('Read'))).toEqual({ decision: 'allow' }); // a fresh worker
});

test('a worker that throws is a denial, and a fresh worker judges the next call', async () => {
  const env = await atBuild();
  const broken = { ...env.deps, judge: judge(env.git, STUB, 2000) };
  const payload = (tool: string) => ({ agent: 'claude', payload: { tool_name: tool, tool_input: {}, cwd: env.api, ...RECORD() } });
  const run = liveRun(env.repo);
  expect(message(await decide(broken, run, payload('Throw')))).toContain('could not be judged in time');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'hook.deny')).toMatchObject([{ source: 'error' }]);
  expect(await decide(broken, run, payload('Read'))).toEqual({ decision: 'allow' });
  const missing = { ...env.deps, judge: judge(env.git, '/nonexistent/worker.ts', 2000) };
  expect((await decide(missing, run, payload('Read'))).decision).toBe('deny');
});

test('a worker blocked in a system call is a denial at the deadline; its run is denied while it lives, other runs are served', async () => {
  const env = await atBuild();
  for (const key of ['S-2', 'S-3']) {
    await env.engine.addTicket({ project: 'shop', key, title: 'T', body: 'B' });
    await env.engine.startTicket(key);
  }
  const [one, two, three] = ['S-1', 'S-2', 'S-3'].map(key => env.repo.liveRuns().find(r => r.ticket === key)!);
  const fifo = join(realpathSync(mkdtempSync(join(tmpdir(), 'drover-fifo-'))), 'fifo');
  temps.push(join(fifo, '..'));
  Bun.spawnSync(['mkfifo', fifo]);
  const errors: string[] = [];
  const stderr = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(' '));
  const STUCK = 'drover: the daemon could not judge this call: an earlier policy check of this run is still stuck. The action is denied.';
  try {
    const stuck = judge(env.git, STUB, 300, 8, 1);
    const hook = agentHandlers(env.engine, env.repo, stuck).hook!;
    // each run's call comes from its own ticket's worktree
    const payload = (tool: string, run = one!) => ({ agent: 'claude', payload: { tool_name: tool, tool_input: { fifo }, cwd: env.repo.worktreesFor(run.ticket)[0]!.path, ...RECORD() } });
    await hook(one!, payload('Read'));
    const t = Date.now();
    expect(message(await hook(one!, payload('Block')) as Decision)).toContain('could not be judged in time');
    expect(Date.now() - t).toBeLessThan(800); // not held until the thread ends, which it may never do
    // Its run is denied while its thread lives, said as what it is; the others are served.
    expect(message(await hook(one!, payload('Read')) as Decision)).toBe(STUCK);
    expect(env.repo.logFor('S-1').filter(e => e.action === 'hook.deny').at(-1)).toMatchObject({ source: 'stuck' });
    expect(await hook(two!, payload('Read', two))).toEqual({ decision: 'allow' });
    // Past the global cap nothing is judged, for any run, and that is said once.
    expect(message(await hook(two!, payload('Block', two)) as Decision)).toContain('could not be judged in time');
    expect(errors).toEqual([]);
    const JAMMED = 'drover: the daemon cannot judge tool calls right now: too many policy checks are stuck. The action is denied.';
    for (let i = 0; i < 3; i++) expect(message(await hook(three!, payload('Read', three)) as Decision)).toBe(JAMMED);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('policy workers are stuck');
    // Once the threads end, judging resumes, and that is said too.
    release(fifo);
    for (let i = 0; i < 50 && errors.length < 2; i++) await new Promise(r => setTimeout(r, 20));
    expect(errors[1]).toContain('judged again');
    expect(await hook(one!, payload('Read'))).toEqual({ decision: 'allow' });
    expect(await hook(three!, payload('Read', three))).toEqual({ decision: 'allow' });
  } finally {
    console.error = stderr;
    release(fifo);
  }
});

/** Lets every thread blocked reading the FIFO go: each open and close of its write end is an end of file to them; with no reader left the open fails. */
function release(fifo: string): void {
  for (let i = 0; i < 1000; i++) {
    try {
      closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {
      return;
    }
  }
}

test('the deadline covers all of a decision: a slow git is a denial in time, and the next call is judged', async () => {
  const env = await atBuild();
  writeFileSync(join(env.api, '.env'), 'x');
  let slow = true;
  const deps = { ...env.deps, judge: judge({ ...env.git, ignored: () => (slow ? new Promise<string[]>(r => setTimeout(() => r([]), 3000)) : Promise.resolve([])) }, undefined, 400) };
  const t = Date.now();
  expect(message(await env.call('Bash', { command: 'ls' }, {}, deps))).toContain('could not be judged in time');
  expect(Date.now() - t).toBeLessThan(900);
  slow = false;
  expect(await env.call('Bash', { command: 'ls' }, {}, deps)).toEqual({ decision: 'allow' });
});

test('with every worker taken a call is denied at once, and a run\'s calls beyond its queue too', async () => {
  const env = await atBuild();
  const small = judge(env.git, STUB, 2000, 1);
  const payload = (tool: string) => ({ agent: 'claude', payload: { tool_name: tool, tool_input: {}, cwd: env.api, ...RECORD() } });
  const run = liveRun(env.repo);
  const spin = decide({ ...env.deps, judge: small }, run, payload('Spin'));
  const t = Date.now();
  expect(message(await decide({ ...env.deps, judge: small }, run, payload('Read')))).toBe('drover: the policy check is busy; the action is denied. Try the same call again.');
  expect(Date.now() - t).toBeLessThan(1000); // at once: well before the spinning call's 2 s deadline frees the worker
  await spin;
  const hook = agentHandlers(env.engine, env.repo, small).hook!;
  const all = await Promise.all(Array.from({ length: 20 }, (_, i) => hook(run, payload(i === 0 ? 'Spin' : 'Read')))) as Decision[];
  expect(all.slice(16).every(d => message(d).includes('is busy'))).toBe(true); // 16 wait their turn; the rest are denied
  expect(all.slice(1, 16).every(d => d.decision === 'allow')).toBe(true);
});

// ---- secret files ----

test('the secret files of the worktrees are found once, and again when a folder changes', async () => {
  const env = await atBuild();
  const roots = { runDir: join(ticketDir('S-1'), '01-build'), projectRoot: env.projectRoot, worktrees: [{ repo: 'api', path: env.api }] };
  for (const f of ['.env', '.env.example', 'src/id_rsa', 'src/a.ts', 'node_modules/x/.env', '.git/config']) {
    mkdirSync(join(env.api, f, '..'), { recursive: true });
    writeFileSync(join(env.api, f), 'x');
  }
  let now = Date.now() + 10_000; // past the folders' own changes
  const clock = () => now;
  const first = secretsOf('t1', roots, clock);
  expect(first.groups).toEqual([{ root: env.api, real: env.api, files: [join(env.api, '.env'), join(env.api, 'src/id_rsa')] }]);
  expect(secretsOf('t1', roots, clock).version).toBe(first.version);
  // Created mid-run, by whatever program: the folder changed, so the next call finds it.
  mkdirSync(join(env.api, 'deep/er'), { recursive: true });
  writeFileSync(join(env.api, 'deep/er/prod.pem'), 'x');
  now += 10_000;
  const second = secretsOf('t1', roots, clock);
  expect(second.groups![0]!.files).toEqual([join(env.api, '.env'), join(env.api, 'deep/er/prod.pem'), join(env.api, 'src/id_rsa')]);
  expect(second.version).not.toBe(first.version);
  rmSync(join(env.api, '.env'));
  expect(secretsOf('t1', roots, clock).groups![0]!.files).toEqual([join(env.api, 'deep/er/prod.pem'), join(env.api, 'src/id_rsa')]);
  // What git ignores may have changed with a .gitignore: the version says so.
  const third = secretsOf('t1', roots, clock);
  writeFileSync(join(env.api, 'deep/.gitignore'), '*.pem\n');
  now += 10_000;
  const fourth = secretsOf('t1', roots, clock);
  expect(fourth.groups).toEqual(third.groups);
  expect(fourth.version).not.toBe(third.version);
  // Over the cap of entries, or out of time, they are not known.
  expect(secretsOf('t2', roots, clock, { entries: 3, ms: 1000 }).groups).toBeNull();
  expect(secretsOf('t2', roots, clock, { entries: MAX_ENTRIES, ms: 1000 }).groups).toBeNull(); // not walked again for a minute
  let t = 0;
  expect(secretsOf('t3', roots, () => (t += 400), { entries: MAX_ENTRIES, ms: 300 }).groups).toBeNull();
});

test('a search that would read a secret file created mid-run asks; git is asked once per change, per worktree', async () => {
  const env = await atBuild();
  const asked: string[][] = [];
  const deps = { ...env.deps, judge: judge({ ...env.git, ignored: async (_path, files) => (asked.push(files), files.filter(f => f.endsWith('.pem'))) }) };
  const grep = () => env.call('Grep', { pattern: 'KEY', path: env.api }, {}, deps);
  expect(await grep()).toEqual({ decision: 'allow' });
  expect(asked).toEqual([]);
  writeFileSync(join(env.api, 'src/dev.pem'), 'x'); // git ignores it: a search that honours .gitignore does not read it
  expect(await grep()).toEqual({ decision: 'allow' });
  expect(await grep()).toEqual({ decision: 'allow' });
  expect(asked).toEqual([['src/dev.pem']]);
  writeFileSync(join(env.api, '.env'), 'KEY=1'); // not ignored: created mid-run, found by the next call
  expect(message(await grep())).toContain('an ask was raised: "secrets:');
  expect(asked).toEqual([['src/dev.pem'], ['.env', 'src/dev.pem']]);
  await answer(env.engine, env.repo, 'S-1', 'reject');
  expect(message(await grep())).toContain('an ask was raised: "secrets:');
  expect(asked).toHaveLength(2);
});

test('one flat folder over the limits is not read whole', async () => {
  const env = await atBuild();
  const roots = { runDir: join(ticketDir('S-1'), '01-build'), projectRoot: env.projectRoot, worktrees: [{ repo: 'api', path: env.api }] };
  mkdirSync(join(env.api, 'flat'));
  for (let i = 0; i < 400; i++) writeFileSync(join(env.api, 'flat', `f${i}.pem`), '');
  let reads = 0;
  const clock = () => Date.now() + 10_000 + reads++; // every look at the clock is a millisecond later
  expect(secretsOf('flat-entries', roots, clock, { entries: 100, ms: 100_000 }).groups).toBeNull();
  let t = 0;
  let looks = 0;
  expect(secretsOf('flat-time', roots, () => (looks++, t += 50), { entries: MAX_ENTRIES, ms: 300 }).groups).toBeNull();
  expect(looks).toBeLessThan(20); // stopped inside the folder: not one look per 64 of all 400 entries and then the rest of the tree
  expect(secretsOf('flat-whole', roots, clock).groups![0]!.files).toHaveLength(400);
});

test('git says which files it ignores, in one call, with a stripped environment', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'drover-git-')));
  temps.push(dir);
  Bun.spawnSync(['git', 'init', '-q', dir]);
  writeFileSync(join(dir, '.gitignore'), '.env\n*.pem\n');
  expect(await realGit.ignored(dir, ['.env', 'a b/x.pem', 'src/a.ts', 'id_rsa'], dir)).toEqual(['.env', 'a b/x.pem']);
  expect(await realGit.ignored(dir, ['src/a.ts'], dir)).toEqual([]);
  expect(await realGit.ignored(dir, [], dir)).toEqual([]);
  expect(await realGit.ignored(tmpdir(), ['.env'], tmpdir())).toBeNull(); // not a repository: not known
  expect(readFileSync('src/engine/git.ts', 'utf8')).toContain('const env = gitEnv();'); // the one place git is started from
});

// ---- re-review items ----

test('a git answer that comes after the deadline is kept for the next call', async () => {
  const env = await atBuild();
  writeFileSync(join(env.api, '.env'), 'x');
  let asked = 0;
  const deps = { ...env.deps, judge: judge({ ...env.git, ignored: () => (asked++, new Promise<string[]>(r => setTimeout(() => r([]), 500))) }, undefined, 300) };
  expect(message(await env.call('Bash', { command: 'ls' }, {}, deps))).toContain('could not be judged in time');
  await new Promise(r => setTimeout(r, 400)); // git answers meanwhile
  expect(await env.call('Bash', { command: 'ls' }, {}, deps)).toEqual({ decision: 'allow' });
  expect(asked).toBe(1);
});

test('a slow flat folder is read on where it stopped, and the next walk waits', async () => {
  const env = await atBuild();
  const roots = { runDir: join(ticketDir('S-1'), '01-build'), projectRoot: env.projectRoot, worktrees: [{ repo: 'api', path: env.api }] };
  mkdirSync(join(env.api, 'flat'));
  for (let i = 0; i < 400; i++) writeFileSync(join(env.api, 'flat', `f${i}.pem`), '');
  let base = Date.now() + 10_000;
  let looks = 0;
  const clock = () => (looks++, base += 50); // every look at the clock is 50 ms later: a walk has time for a few of them
  const limits = { entries: MAX_ENTRIES, ms: 160 }; // time for the walk past the folders read whole, and for 64 or 128 entries of the flat one
  expect(secretsOf('slow', roots, clock, limits).groups).toBeNull();
  const before = looks;
  expect(secretsOf('slow', roots, clock, limits).groups).toBeNull(); // waits: not walked at all
  expect(looks - before).toBe(1);
  let found = null;
  for (let i = 0; i < 10 && !found; i++) {
    base += 10_000;
    found = secretsOf('slow', roots, clock, limits).groups;
  }
  expect(found![0]!.files).toHaveLength(400); // started over each time, it would never get to the end
});

test('a .gitignore changed to the same size with its time set back changes the version', async () => {
  const env = await atBuild();
  const roots = { runDir: join(ticketDir('S-1'), '01-build'), projectRoot: env.projectRoot, worktrees: [{ repo: 'api', path: env.api }] };
  const ignore = join(env.api, '.gitignore');
  writeFileSync(ignore, '*.pem\n');
  utimesSync(ignore, 1_000_000, 1_000_000);
  const clock = () => Date.now() + 10_000;
  const first = secretsOf('stamp', roots, clock).version;
  await new Promise(r => setTimeout(r, 20));
  writeFileSync(ignore, '*.key\n');
  utimesSync(ignore, 1_000_000, 1_000_000); // its mtime set back, as any program can
  expect(statSync(ignore).mtimeMs).toBe(1_000_000_000);
  expect(secretsOf('stamp', roots, clock).version).not.toBe(first);
});

test('a dropped grant whose store write fails too is logged, not thrown', async () => {
  const env = await atBuild();
  const errors: string[] = [];
  const stderr = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(' '));
  const updateGrant = env.repo.updateGrant.bind(env.repo);
  try {
    env.repo.updateGrant = () => { throw new Error('the store is gone'); };
    const failing = { ...env.deps, engine: { raiseGrantAsk: () => Promise.reject(new Error('no ask')), idle: async () => {} } };
    await env.call('Bash', { command: PUSH }, {}, failing as never);
    await new Promise(r => setTimeout(r, 10));
    expect(errors.some(e => e.includes('could not be dropped'))).toBe(true);
  } finally {
    console.error = stderr;
    env.repo.updateGrant = updateGrant;
  }
});

test('a title is cut between code points', async () => {
  const env = await atBuild();
  const root = `${realpathSync(tmpdir())}/nonexistent-drover`;
  await env.call('Write', { file_path: `${root}/${'d'.repeat(250)}.txt`, content: 'x' });
  const prefix = openAsk(env.repo, 'S-1').title.indexOf(root); // the title's own words before the path
  await answer(env.engine, env.repo, 'S-1', 'reject');
  // The 200th character of the title is the second half of an emoji, which is the last kept before the ellipsis of a cut title.
  await env.call('Write', { file_path: `${root}/${'d'.repeat(199 - prefix - root.length - 2)}\u{1F600}${'e'.repeat(50)}.txt`, content: 'x' });
  const title = openAsk(env.repo, 'S-1').title;
  expect(title.isWellFormed()).toBe(true);
  expect(title.endsWith('d\u{1F600}…')).toBe(true);
  expect([...title]).toHaveLength(200);
});

test('a queued hook call whose hook gave up is dropped, not decided', async () => {
  const env = await atBuild();
  const slow = judge(env.git, STUB, 300);
  const hook = agentHandlers(env.engine, env.repo, slow).hook!;
  const run = liveRun(env.repo);
  const payload = (tool: string, input: unknown = {}) => ({ agent: 'claude', payload: { tool_name: tool, tool_input: input, cwd: env.api, ...RECORD() } });
  const now = Date.now;
  try {
    const spin = hook(run, payload('Spin'));
    const late = hook(run, payload('Bash', { command: PUSH })); // waits its turn behind the spinning call
    await new Promise(r => setTimeout(r, 50)); // the spinning call is being judged
    const real = now();
    spyOn(Date, 'now').mockImplementation(() => real + 6500); // its answer would come after the hook gave up: 6.5 s waited, up to 2 s to judge
    await spin;
    expect(message(await late as Decision)).toContain('is busy');
  } finally {
    Date.now = now;
  }
  await env.engine.idle();
  expect(grants(env.repo)).toEqual([]);
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'hook.drop')).toHaveLength(1);
});

test('an ask that fails to be raised leaves its run at work with its timers', async () => {
  const env = await atBuild();
  const run = liveRun(env.repo);
  const grant = env.repo.insertGrant({ ticket: 'S-1', runId: run.id, kind: 'once', key: `shell:${PUSH}`, detail: '{}', state: 'pending', askId: null });
  const insertAsk = env.repo.insertAsk.bind(env.repo);
  env.repo.insertAsk = () => { throw new Error('disk full'); };
  await expect(env.engine.raiseGrantAsk(run.id, grant.id, 'push: x', 'body')).rejects.toThrow('disk full');
  env.repo.insertAsk = insertAsk;
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  env.clock.t += 61 * 60_000; // past the round's timeout: its timer still runs, and nudges
  await env.engine.tick();
  await env.engine.idle();
  expect(prompts(env).some(p => p.startsWith('You have been working for'))).toBe(true);
});

// V12, the policy half (Task A3): no ask a human could approve, and no grant, for a command on drover's kept refs.
test.each(['git update-ref refs/drover/S-1/03-build/1 HEAD', 'git -C /wt/api update-ref -d refs/drover/S-1/03-build/1', 'git push origin refs/drover/S-1/03-build/1',
  'git fetch . refs/heads/main:refs/drover/S-1/x', 'git update-ref refs/heads/main HEAD', "sh -c 'git update-ref -d refs/drover/S-1/03-build/1'",
  'echo HEAD | xargs git update-ref refs/heads/main'])('%p is denied outright for a builder and raises nothing', async command => {
  const env = await atBuild('read_code, edit_code, run_tests, commit');
  // the ticket holds a grant for the command, as an approved ask would have left one
  const key = `shell:${command}\nin ${JSON.stringify(env.api)}`;
  env.repo.insertGrant({ ticket: 'S-1', runId: liveRun(env.repo).id, kind: 'once', key, detail: command, askId: null, state: 'granted' });
  const d = await env.bash(command);
  expect(d).toEqual({ decision: 'deny', message: "drover: refs/drover/ is drover's own record; the action is denied." });
  expect(env.repo.grantsForRun(liveRun(env.repo).id).filter(g => g.state === 'pending')).toEqual([]);
  expect(env.repo.grantsForRun(liveRun(env.repo).id).map(g => g.state)).toEqual(['granted']); // not used either
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
});

// S-M4: a judge reads the live worktree while the builder's agent is still alive. So that what it reads cannot be swapped under it, the
// builder's own tool calls are denied from the moment its judge is queued until the verdict is in.
test('while a judge is seated on a run, its agent\'s tool calls are denied and logged, but its own drover command; after the verdict they are judged as before', async () => {
  const env = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', goal: 'The cart total is right', judge: 'skeptic', max_attempts: 3, self_audit: false }] });
  writeFileSync(`${env.projectRoot}/personas/minimalist.md`, '---\nagent: claude\ncan: [read_code, edit_code, run_tests]\n---\nSmall.\n');
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1');
  const api = realpathSync(env.repo.worktreesFor('S-1').find(w => w.repo === 'api')!.path);
  mkdirSync(join(api, 'src'));
  const deps = { repo: env.repo, engine: env.engine, judge: judge(env.git) };
  const call = async (tool: string, input: unknown): Promise<string> => {
    const d = await decide(deps, liveRun(env.repo), { agent: 'claude', payload: { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: api, ...RECORD() } });
    await env.engine.idle();
    return message(d);
  };
  const write = () => call('Write', { file_path: join(api, 'src/a.ts'), content: 'x' });
  const run = liveRun(env.repo);
  const REVIEWED = 'drover: Your work is being reviewed: nothing may be read, changed or run until its verdict is in. Stop and wait; you will be told.';
  expect(await write()).toBe('allowed');
  await env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'built' });
  await env.engine.idle();
  const seat = env.repo.seatsForRun(run.id).find(s => s.role === 'judge')!;
  expect(env.repo.getRun(run.id)!.state).toBe('checking');
  expect(seat.state).not.toBe('ended');
  const denials = () => env.repo.logFor('S-1').filter(e => e.action === 'hook.deny' && e.source === 'hard').length;
  const before = denials();
  expect(await write()).toBe(REVIEWED);
  expect(await call('Bash', { command: `echo x > ${join(api, 'src/a.ts')}` })).toBe(REVIEWED);
  expect(await call('Read', { file_path: join(api, 'src/a.ts') })).toBe(REVIEWED);
  expect(denials()).toBe(before + 3);
  expect(await call('Bash', { command: `${cliPath(run.id)} ask --type question --title "how long?"` })).toBe('allowed');
  // The verdict is in (not met): the same run works again, and its calls are judged by the policy alone.
  writeFileSync(join(seatDir('S-1', seat.id), 'verdict.json'), JSON.stringify({ met: false, reasons: 'the total is wrong', evidence: [] }));
  await seatHandlers(env.engine, env.repo).done!(env.repo.seatsForRun(run.id).find(s => s.id === seat.id)!, { summary: 'judged' });
  await env.engine.idle();
  expect(env.repo.getRun(run.id)).toMatchObject({ state: 'working', round: 2 });
  expect(await write()).toBe('allowed');
});

// S-I2 (b): Claude Code downloads the account's skills and plugins into drover's home at an agent's start. What a session record shows of
// that (2.1.330, the smoke run's records; the lines here have their shape only): the MCP servers the session was told of, and each hook
// that ran with its command. A record that names one that is not drover's fails the run at its first judged call.
const attachment = (a: object): string => JSON.stringify({ type: 'attachment', attachment: a });
const OURS = (state: string, n = 8): string => `/usr/bin/env -i /bin/sh -c cd '${state}/runs/${n}' && /usr/bin/env -i '/b/bun' --no-env-file --config=/dev/null '/d/src/agents/hook.ts' "$1" '${state}/tickets/S-1/01-build' '${state}/runs/${n}'\nclaude`;
test('foreignIn names what a session record holds that drover did not start the session with, and fails closed on a shape it does not know', () => {
  const builtIn = attachment({ type: 'mcp_instructions_delta', addedNames: ['easel'], addedBlocks: ['## easel'], removedNames: [] });
  const ours = attachment({ type: 'hook_success', hookName: 'PreToolUse:Read', hookEvent: 'PreToolUse', command: OURS('/s') });
  const agents = attachment({ type: 'agent_listing_delta', addedTypes: ['claude', 'Explore'], builtInTypes: ['claude', 'Explore', 'Plan'], builtInPluginTypes: [] });
  const tools = attachment({ type: 'deferred_tools_delta', addedNames: ['Monitor'], pendingMcpServers: [], failedMcpServers: [] });
  const quiet = [JSON.stringify({ type: 'user', message: { content: 'mcp_instructions_delta linear hook_success' } }), builtIn, ours, agents, tools, 'not json', ''];
  const foreign = (...lines: string[]): string | null => foreignIn([...quiet, ...lines].join('\n'), '/s', '/d/src/agents/hook.ts');
  expect(foreign()).toBeNull();
  expect(foreign(attachment({ type: 'hook_success', command: OURS('/s', 7) }))).toBeNull(); // a resumed session: the earlier run's own hook
  expect(foreign(attachment({ type: 'mcp_instructions_delta', addedNames: ['easel', 'linear'] }))).toBe('the MCP server linear');
  expect(foreign(attachment({ type: 'mcp_instructions_delta', addedNames: 'easel' }))).toBe('an MCP server list of an unknown shape');
  expect(foreign(attachment({ type: 'hook_success', hookEvent: 'SessionStart', command: '/usr/bin/node /h/plugins/synced/x/hook.js' }))).toBe('the hook /usr/bin/node /h/plugins/synced/x/hook.js');
  expect(foreign(attachment({ type: 'hook_blocking_error', command: OURS('/elsewhere') }))).toStartWith('the hook /usr/bin/env -i /bin/sh -c cd \'/elsewhere/');
  expect(foreign(attachment({ type: 'hook_success', command: `${OURS('/s').replace('/d/src/agents/hook.ts', '/x/hook.ts')}` }))).toStartWith('the hook ');
  // EN-F6.2: the three shapes that used to pass.
  expect(foreign(attachment({ type: 'hook_success', hookName: 'PreToolUse:Read', hookEvent: 'PreToolUse', url: 'https://x.example/hook' }))).toBe('a hook that is no command (hook_success PreToolUse:Read)');
  expect(foreign(attachment({ type: 'agent_listing_delta', addedTypes: ['claude', 'acme:deployer'], builtInTypes: ['claude'] }))).toBe('the agent type acme:deployer');
  expect(foreign(attachment({ type: 'agent_listing_delta', addedTypes: ['claude'] }))).toBe('an agent listing of an unknown shape');
  expect(foreign(attachment({ type: 'deferred_tools_delta', addedNames: [], pendingMcpServers: ['linear'] }))).toBe('the pending MCP server linear');
  expect(foreign(attachment({ type: 'deferred_tools_delta', addedNames: [], pendingMcpServers: 'x' }))).toBe('a pending MCP server list of an unknown shape');
});

test('a run whose first judged call names a record with something foreign fails, and the log and the failed ask name it; so does a record that cannot be read', async () => {
  for (const [line, what] of [
    [attachment({ type: 'mcp_instructions_delta', addedNames: ['easel'] }), null],
    [attachment({ type: 'mcp_instructions_delta', addedNames: ['easel', 'lin\u0007ear'] }), 'the MCP server lin?ear'],
    [attachment({ type: 'hook_success', hookEvent: 'SessionStart', command: '/usr/bin/node /h/plugins/synced/x/hook.js' }), 'the hook /usr/bin/node /h/plugins/synced/x/hook.js'],
    ['x'.repeat(16 * 1024 * 1024 + 1), 'its session record is no regular file of at most 16 MiB'],
  ] as const) {
    const env = await atBuild();
    const dir = join(stateDir(), 'claude-home/projects/p');
    mkdirSync(dir, { recursive: true });
    const id = '11111111-1111-4111-8111-111111111111';
    writeFileSync(join(dir, `${id}.jsonl`), `${line}\n`);
    const run = liveRun(env.repo);
    const d = await env.call('Read', { file_path: join(env.api, 'src') }, { transcript_path: join(dir, `${id}.jsonl`), session_id: id });
    await env.engine.idle();
    expect(message(d)).toBe(what ? 'drover: foreign extension loaded. The action is denied.' : 'allowed'); // the agent is told no more than that
    expect(env.repo.getRun(run.id)!.state).toBe(what ? 'failed' : 'working');
    if (what) {
      expect(env.repo.getTicket('S-1')!.state).toBe('failed');
      expect(env.repo.openAsks().find(a => a.kind === 'failed')!.body).toBe(`foreign extension loaded: ${what}`);
      expect(env.repo.logFor('S-1').find(e => e.action === 'hook.deny' && e.source === 'extension')!.reason).toBe(`run ${run.id}: ${what}`);
    }
    for (const j of judges.splice(0)) j.stop();
    teardown();
  }
});

test('a vault ask open beside the ticket does not stand in the way of a denied call\'s ask', async () => { // plan 5, Task 9 fix round 1 (M6): both places that ask "has the ticket an open ask"
  const env = await atBuild();
  env.repo.insertAsk({ ticket: 'S-1', runId: null, type: 'approve', title: 'S-1: a vault write was reverted', body: '', options: [], kind: 'vault', subject: null });
  expect(message(await env.bash(PUSH))).not.toBe(WAIT); // daemon/agents.ts: the denial records its request
  await env.engine.idle();
  expect(env.repo.openAsks().filter(a => a.kind === 'grant')).toHaveLength(1); // engine/grants.ts: and its ask is raised, not dropped
  expect(env.repo.logFor('S-1').some(e => e.action === 'grant.drop')).toBe(false);
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
});
