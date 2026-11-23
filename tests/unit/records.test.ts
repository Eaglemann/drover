import { afterEach, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse, stringify } from 'yaml';
import { cliPath } from '../../src/agents/channel';
import { decide, type Decision } from '../../src/daemon/agents';
import { type Judge, startJudge } from '../../src/daemon/judge';
import { MAX_RECORD, MAX_RECORDS_READ, RECORD_MISSING, RECORDS_UNREAD, recordRepos, recordsLine } from '../../src/engine/records';
import { PR_HOLDS_REASON } from '../../src/engine/pr';
import { stateDir, ticketDir } from '../../src/paths';
import type { RunPolicy } from '../../src/policy/evaluate';
import { policyFor } from '../../src/policy/run-policy';
import { type Important, writeApproved } from '../../src/policy/scope';
import type { StageRun } from '../../src/types';
import { answer, lastPrompt, liveRun, openAsk, runDirOf, setup, teardown } from './helpers';

// Decision records (records.ts; spec 12 layer 4; plan 5 P4, P5, P17): the pr stage's persona writes one for every repo with an important
// change a human approved, and the daemon checks its shape before the pr gate: the path, the ticket key, each stored reason word for word.

const judges: Judge[] = [];
afterEach(() => {
  for (const j of judges.splice(0)) j.stop();
  teardown();
});

type Env = Awaited<ReturnType<typeof atPr>>;

const REASON = 'needed for the tax lib';
const RECORD = 'docs/decisions/2026-11-24-S-1.md';
const GOOD = 'S-1. Adds the tax library. The human\'s reason: "needed for the tax lib".';
const PR = { id: 'pr', owner: 'scribe', prompt: 'prompts/pr.md', gate: 'human', max_attempts: 3 };
const BUILD = { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', self_audit: false };
/** An approved important change; `reason` null: approved with no stored reason. */
const change = (repo = 'api', reason: string | null = REASON, file = 'package.json'): Important =>
  ({ category: 'dependencies', repo, file, why: 'adds the tax library', approved: 'later', ...(reason === null ? {} : { reason }) });

/**
 * S-1 at its pr stage, run by `scribe` (a fake agent holding `can`), `pr.md` written. The ticket's approved scope holds `important`
 * (by default one approved change in api, with REASON). api has an `ARCHITECTURE.md` unless `arch` is false; web has none.
 * `fakeGit.holds` answers from the worktree's folder.
 */
async function atPr(o: { can?: string; agent?: string; important?: Important[]; arch?: boolean; repos?: string[]; stages?: object[]; prText?: string } = {}) {
  const repos = o.repos ?? ['api'];
  const env = await setup({ repos: Object.fromEntries(repos.map(r => [r, `repos/${r}`])), stages: [BUILD] });
  writeFileSync(join(env.projectRoot, 'personas', 'scribe.md'), `---\nagent: ${o.agent ?? 'fake'}\ncan: [${o.can ?? 'read_code, edit_docs, commit'}]\n---\nYou write.\n`);
  const file = join(env.projectRoot, 'drover.yaml'); // read again when the ticket starts: the persona is there by now
  writeFileSync(file, stringify({ ...parse(readFileSync(file, 'utf8')), stages: o.stages ?? [PR] }));
  env.git.holds = async (co, _tree, paths) => paths.filter(p => lstatSync(join(co.path, p), { throwIfNoEntry: false }) !== undefined);
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'Add tax', body: 'B' });
  await env.engine.startTicket('S-1');
  const paths = Object.fromEntries(env.repo.worktreesFor('S-1').map(w => [w.repo, w.path]));
  const api = paths.api!;
  if (o.arch !== false) writeFileSync(join(api, 'ARCHITECTURE.md'), '# Layers\n');
  writeApproved('S-1', { fence: Object.fromEntries(repos.map(r => [r, ['.']])), important: o.important ?? [change()], widened: {}, declared: true });
  const run = liveRun(env.repo);
  if (run.stageId === 'pr') writeFileSync(join(runDirOf(run), 'pr.md'), o.prText ?? 'Adds the tax library.');
  return { ...env, api, paths, run };
}

/** The agent writes `rel` in a worktree (api's unless `dir` is given): the file is there and the stage's diff holds it. */
function wrote(env: Env, rel: string, text: string, dir = env.api): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
  env.git.edit(dir, [{ path: rel, status: 'A', sha: `r${text.length}` }]);
}
/** The live run's agent reports a pass, and what follows is waited for. */
async function done(env: Env): Promise<void> {
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'written' });
  await env.engine.idle();
}
/** The ticket's notes of that name, oldest first. */
const notes = (name: string): string[] => {
  const dir = join(ticketDir('S-1'), 'notes');
  return existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith(`-${name}.txt`)).sort().map(f => readFileSync(join(dir, f), 'utf8')) : [];
};
const sentBack = (env: Env, output: string, round = 2): void => {
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'working', round });
  expect(notes('records-output').at(-1)).toBe(output);
  expect(lastPrompt(env.herdr)).toBe(RECORD_MISSING('api', 'S-1', cliPath(env.run.id)));
};

test('the fixed text names the repo, the file to write and the command, and nothing else', () => {
  expect(RECORD_MISSING('api', 'S-1', '/s/runs/1/drover')).toBe('An important change was approved in api, and its decision record is missing or incomplete. '
    + 'In that repo write docs/decisions/<today\'s date>-S-1.md: what changed, why, and the ticket key S-1. scope.json in the ticket folder lists the approved changes; '
    + 'where one has a "reason", quote it word for word. Then run /s/runs/1/drover done again.');
  expect([MAX_RECORD, MAX_RECORDS_READ]).toEqual([64 * 1024, 50]);
});

test('recordRepos: the repos with an approved important change, in config order, for a pr run whose persona holds edit_docs; else none', async () => {
  const env = await atPr({ repos: ['api', 'web'], stages: [BUILD, PR], important: [change('web'), change('api'), change('api', REASON, 'go.mod'), { ...change('api'), approved: undefined }] });
  const ticket = () => env.repo.getTicket('S-1')!;
  const build = env.run;
  expect(build.stageId).toBe('build');
  expect(recordRepos(ticket(), build)).toEqual([]); // a builder, in build
  expect(policyFor(env, ticket(), build, false).records).toBeUndefined();
  await done(env);
  const pr = liveRun(env.repo);
  expect(pr.stageId).toBe('pr');
  expect(recordRepos(ticket(), pr)).toEqual(['api', 'web']);
  expect(policyFor(env, ticket(), pr, false).records).toEqual({ key: 'S-1', repos: ['api', 'web'] });
  writeApproved('S-1', { fence: { api: ['.'], web: ['.'] }, important: [{ ...change('web'), approved: undefined }, change('api')], widened: {}, declared: true });
  expect(recordRepos(ticket(), pr)).toEqual(['api']); // declared and not approved: no record
  writeApproved('S-1', { fence: { api: ['.'], web: ['.', 'lib'] }, important: [], widened: { web: ['lib'] }, declared: true });
  expect(recordRepos(ticket(), pr)).toEqual([]); // a widened fence alone is no important change
  expect(policyFor(env, ticket(), pr, false).records).toBeUndefined();
});

test('a pr persona without edit_docs has no exemption', async () => {
  const env = await atPr({ can: 'read_code, commit' });
  expect(recordRepos(env.repo.getTicket('S-1')!, env.run)).toEqual([]);
  expect(policyFor(env, env.repo.getTicket('S-1')!, env.run, false).records).toBeUndefined();
});

test('at the hook: the pr persona writes its ticket\'s record with no ask, and nothing else that way', async () => {
  const env = await atPr({ agent: 'claude', can: 'read_code, edit_docs', repos: ['api', 'web'] });
  const judge = startJudge(env.git);
  judges.push(judge);
  const record = { transcript_path: join(stateDir(), 'claude-home/projects/none/none.jsonl'), session_id: 'none', permission_mode: 'dontAsk' };
  const real = (path: string): string => path.replace(env.paths.api!, realpathSync(env.paths.api!)).replace(env.paths.web!, realpathSync(env.paths.web!));
  const write = async (at: string): Promise<Decision> => {
    const path = real(at);
    const d = await decide({ repo: env.repo, engine: env.engine, judge }, liveRun(env.repo), { agent: 'claude', payload: { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path, content: 'x' }, cwd: real(env.api), ...record } });
    await env.engine.idle();
    return d;
  };
  expect(await write(join(env.api, RECORD))).toEqual({ decision: 'allow' });
  expect(await write(join(env.api, 'docs/decisions/S-1-tax.md'))).toEqual({ decision: 'allow' });
  expect(env.repo.asksForTicket('S-1')).toEqual([]);
  expect(env.repo.grantsForTicket('S-1')).toEqual([]);
  for (const path of [join(env.paths.web!, RECORD), join(env.api, 'docs/decisions/2026-11-24-other.md'), join(env.api, 'docs/decisions/S-10.md'), join(env.api, 'ARCHITECTURE.md'), join(env.api, 'src/S-1.md')]) {
    expect((await write(path)).decision).toBe('deny');
  }
});

test('a pr pass without the record is a failed round with the fixed text', async () => {
  const env = await atPr();
  const { repo, herdr, run } = env;
  await done(env);
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 2 });
  expect(lastPrompt(herdr)).toStartWith('An important change was approved in api, and its decision record is missing or incomplete.');
  sentBack(env, 'no record');
  expect(repo.openAsks()).toEqual([]);
});

test.each([['holds the key but not the reason', 'S-1: adds the tax library'], ['paraphrases the reason', 'S-1: it was needed for tax'],
  ['breaks the reason over two lines', 'S-1: needed for the\ntax lib'], ['changes the reason\'s case', 'S-1: Needed For The Tax Lib']])('a record that %s is incomplete', async (_n, text) => {
  const env = await atPr();
  wrote(env, RECORD, text);
  await done(env);
  sentBack(env, 'a reason');
  expect(notes('records-output').join('\n')).not.toContain('tax'); // nothing of the record's text
  expect(lastPrompt(env.herdr)).not.toContain('adds');
});

test('a record without the ticket key is incomplete, whatever its name', async () => {
  const env = await atPr();
  wrote(env, RECORD, `Adds the tax library: ${REASON}. Ticket S 1, s-1.`);
  await done(env);
  sentBack(env, 'the ticket key');
});

test('a record with the key and the reason word for word goes on to the gate, which names it', async () => {
  const env = await atPr();
  wrote(env, RECORD, GOOD);
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate' });
  expect(openAsk(env.repo, 'S-1').body).toContain('Decision records: api: docs/decisions/2026-11-24-S-1.md');
  expect(recordsLine(env.repo.getTicket('S-1')!, env.repo.getRun(env.run.id)!)).toBe('Decision records: api: docs/decisions/2026-11-24-S-1.md');
  expect(openAsk(env.repo, 'S-1').body).not.toContain('Adds the tax library. The human'); // the record's text is in the diff, not in the gate
  expect(notes('records-output')).toEqual([]);
  // the line stands after the important changes and before the pull request's text
  const body = openAsk(env.repo, 'S-1').body;
  expect(body.indexOf('Important changes:')).toBeLessThan(body.indexOf('Decision records:'));
  expect(body.indexOf('Decision records:')).toBeLessThan(body.indexOf('Title: S-1: Add tax'));
});

test('sent back once, the persona writes the record and the stage comes to its gate; the daemon commits it with the stage', async () => {
  const env = await atPr();
  await done(env);
  sentBack(env, 'no record');
  wrote(env, RECORD, GOOD);
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate' });
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.git.calls.filter(c => c.startsWith('commit '))).toHaveLength(1);
  expect(env.repo.getRun(env.run.id)!.state).toBe('passed');
});

test('every reason of the repo\'s approved changes is needed, over all its records together; a change without a stored reason needs none', async () => {
  const env = await atPr({ important: [change(), change('api', 'the old one is unmaintained', 'go.mod'), change('api', null, 'Cargo.toml')] });
  wrote(env, RECORD, GOOD);
  await done(env);
  sentBack(env, 'a reason');
  wrote(env, 'docs/decisions/S-1-go.md', 'Why go.mod changed: the old one is unmaintained');
  await done(env);
  const line = 'Decision records: api: docs/decisions/2026-11-24-S-1.md, docs/decisions/S-1-go.md (reason not recorded for 1 approved change)';
  expect(openAsk(env.repo, 'S-1').body).toContain(`${line}\n`);
});

test('an approval kept by an older daemon has no reason: the record needs the key alone, and the gate says the reason was not recorded', async () => {
  const env = await atPr({ important: [change('api', null)] });
  wrote(env, RECORD, 'S-1: adds the tax library.');
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate' });
  expect(openAsk(env.repo, 'S-1').body).toContain('Decision records: api: docs/decisions/2026-11-24-S-1.md (reason not recorded for 1 approved change)\n');
});

test('a repo without ARCHITECTURE.md and docs/decisions needs no record, and the gate says so', async () => {
  const env = await atPr({ arch: false });
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate' });
  expect(openAsk(env.repo, 'S-1').body).toContain('no ARCHITECTURE.md and no docs/decisions, so none (drover project onboard)');
});

test('per repo: one with its record, one where the human declined; a repo with docs/decisions alone needs one too', async () => {
  const env = await atPr({ repos: ['api', 'web'], important: [change('api'), change('web', 'web needs it too')] });
  wrote(env, RECORD, GOOD);
  await done(env);
  expect(openAsk(env.repo, 'S-1').body).toContain('Decision records: api: docs/decisions/2026-11-24-S-1.md; web: no ARCHITECTURE.md and no docs/decisions, so none (drover project onboard)\n');
  const two = await atPr({ arch: false });
  mkdirSync(join(two.api, 'docs/decisions'), { recursive: true });
  writeFileSync(join(two.api, 'docs/decisions/0001-layers.md'), `An older record. S-1 ${REASON}`); // not this ticket's by its name
  await done(two);
  sentBack(two, 'no record');
});

test('a pr persona without edit_docs is not looped: the gate says no record is written', async () => {
  const env = await atPr({ can: 'read_code, commit' });
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate' });
  expect(openAsk(env.repo, 'S-1').body).toContain('Decision records: none: scribe does not hold edit_docs\n');
});

test('a ticket with no approved important change needs no record and gets no line', async () => {
  const env = await atPr({ important: [{ ...change(), approved: undefined }] });
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate' });
  expect(openAsk(env.repo, 'S-1').body).not.toContain('Decision records');
  expect(recordsLine(env.repo.getTicket('S-1')!, env.repo.getRun(env.run.id)!)).toBeNull();
});

test('a record of 65 KiB or one that is a symlink is not read', async () => {
  const big = await atPr();
  wrote(big, RECORD, `${GOOD}\n${'x'.repeat(65 * 1024)}`);
  await done(big);
  sentBack(big, 'no record');
  const link = await atPr();
  writeFileSync(join(link.api, 'elsewhere.md'), GOOD);
  mkdirSync(join(link.api, 'docs/decisions'), { recursive: true });
  symlinkSync('../../elsewhere.md', join(link.api, RECORD));
  await done(link);
  sentBack(link, 'no record');
  // beside a good record too: every record of the ticket is a regular file of at most 64 KiB
  wrote(link, 'docs/decisions/S-1-good.md', GOOD);
  await done(link);
  expect(link.repo.getRun(link.run.id)).toMatchObject({ state: 'working' });
  expect(link.repo.openAsks().map(a => a.kind)).toEqual(['stopped_stage']); // the same answer twice: no progress
});

test.each(['docs', 'docs/decisions'])('a record behind a symlinked %s is not read', async linked => {
  const env = await atPr();
  mkdirSync(join(env.api, 'real', 'decisions'), { recursive: true });
  writeFileSync(join(env.api, 'real', 'decisions', '2026-11-24-S-1.md'), GOOD);
  writeFileSync(join(env.api, 'real', '2026-11-24-S-1.md'), GOOD);
  if (linked === 'docs') symlinkSync('real', join(env.api, 'docs'));
  else {
    mkdirSync(join(env.api, 'docs'));
    symlinkSync('../real', join(env.api, 'docs/decisions'));
  }
  expect(readFileSync(join(env.api, linked === 'docs' ? RECORD : 'docs/decisions/2026-11-24-S-1.md'), 'utf8')).toBe(GOOD); // it reads through the link
  await done(env);
  sentBack(env, 'no record');
});

test('more names than are looked at, and more records than are read, are no record', async () => {
  const env = await atPr();
  mkdirSync(join(env.api, 'docs/decisions'), { recursive: true });
  for (let i = 0; i <= MAX_RECORDS_READ; i++) writeFileSync(join(env.api, `docs/decisions/S-1-${String(i).padStart(3, '0')}.md`), GOOD);
  await done(env);
  sentBack(env, 'no record');
  rmSync(join(env.api, 'docs/decisions/S-1-000.md'));
  env.git.edit(env.api, [{ path: 'docs/decisions/S-1-001.md', status: 'A' }]);
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate' }); // fifty are read
  const many = await atPr();
  mkdirSync(join(many.api, 'docs/decisions'), { recursive: true });
  writeFileSync(join(many.api, RECORD), GOOD);
  for (let i = 0; i < 1000; i++) writeFileSync(join(many.api, `docs/decisions/${String(i).padStart(4, '0')}.md`), '');
  await done(many);
  sentBack(many, 'no record');
});

test('the same incomplete record twice stops the stage, and so does the last round: no free loop', async () => {
  const env = await atPr();
  wrote(env, RECORD, 'S-1: adds the tax library');
  await done(env);
  wrote(env, RECORD, 'S-1: it adds the tax library, really');
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: 'pr stopped: no progress', body: 'a reason' });
  const last = await atPr({ stages: [{ ...PR, max_attempts: 2 }] });
  await done(last);
  wrote(last, RECORD, 'S-1: adds the tax library');
  await done(last);
  expect(openAsk(last.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: 'pr stopped: rounds used up', body: 'a reason' });
});

test('when git cannot say what the tree holds, the stage stops for the human', async () => {
  const env = await atPr();
  env.git.holds = async () => null;
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'stopped_stage', title: `pr stopped: ${RECORDS_UNREAD}`, body: 'api: git could not say whether its tree holds ARCHITECTURE.md or docs/decisions.' });
});

// P17: a reason reaches a pull request only inside a decision record, a file of the diff the human approves at the pr gate.
test('a pr.md that holds a stored reason of the ticket is refused with a fixed text', async () => {
  const env = await atPr({ prText: `Adds the tax library.\n\nWhy: needed   for the\ntax lib.` });
  wrote(env, RECORD, GOOD);
  const report = () => env.engine.agentDone({ runId: env.run.id }, { status: 'pass', summary: 'written' });
  await expect(report()).rejects.toMatchObject({ code: 'pr_reason', message: PR_HOLDS_REASON });
  expect(PR_HOLDS_REASON).toBe('pr.md holds a human\'s reason for an approval. A reason is quoted in a decision record only: remove it from pr.md, then run done again.');
  expect(PR_HOLDS_REASON).not.toContain('tax');
  expect(env.repo.getRun(env.run.id)).toMatchObject({ state: 'working', round: 1 }); // refused before anything changed
  expect(existsSync(join(ticketDir('S-1'), 'pr'))).toBe(false); // nothing was kept for a gate
  writeFileSync(join(runDirOf(env.run), 'pr.md'), 'Adds the tax library. See the decision record for why.');
  await report();
  await env.engine.idle();
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate' });
});

test('a reason that is part of a longer word in pr.md is not taken for the reason', async () => {
  const env = await atPr({ important: [change('api', 'test')], prText: 'Adds the tax library. It was tested by hand; the latest run passed.' });
  wrote(env, RECORD, 'S-1: test');
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate' });
});

test('the policy a pr run is judged by after its stage is the one its hook had', async () => {
  const env = await atPr();
  wrote(env, RECORD, GOOD);
  wrote(env, 'docs/notes.md', 'x');
  await done(env);
  const ask = openAsk(env.repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'diff' });
  expect(ask.body).toContain('power: api:docs/notes.md: outside powers (edit_code)');
  expect(ask.body).not.toContain(RECORD);
  const p: RunPolicy = policyFor(env, env.repo.getTicket('S-1')!, env.run as StageRun, false);
  expect(p.records).toEqual({ key: 'S-1', repos: ['api'] });
});
