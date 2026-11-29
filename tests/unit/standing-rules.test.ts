import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { decide, type Decision } from '../../src/daemon/agents';
import { type Judge, startJudge } from '../../src/daemon/judge';
import { answer as answerAs } from '../../src/engine/asks';
import { Engine } from '../../src/engine/engine';
import { evidenceFile, writeEvidence } from '../../src/engine/evidence';
import { MAX_RULES, NOT_REMEMBERED, removeRule, RULE_WHY } from '../../src/engine/grants';
import { inboxRows } from '../../src/engine/views';
import { WHY_REQUIRED } from '../../src/engine/why';
import { plain } from '../../src/cli/format';
import { stateDir } from '../../src/paths';
import { evaluate, type RunPolicy } from '../../src/policy/evaluate';
import { policyFor, ruleApplies } from '../../src/policy/run-policy';
import { openDb } from '../../src/store/db';
import { Repo } from '../../src/store/repo';
import type { Rule, StageRun } from '../../src/types';
import { checks, fakeGit, openAsk, passAudited, setup, teardown, tempProject } from './helpers';
import { FakePr } from '../../src/pr/fake';

// Standing rules (plan 6, Task 2): the human's `--remember` on the approval of one shell grant lets the same persona of the same project
// run that exact text from the same repo and folder in later tickets with no ask. A rule stands in for a missing power or the fence only.

const judges: Judge[] = [];
const temps: string[] = [];
afterEach(() => {
  for (const j of judges.splice(0)) j.stop();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  teardown();
});

const RECORD = () => ({ transcript_path: join(stateDir(), 'claude-home/projects/none/none.jsonl'), session_id: 'none', permission_mode: 'dontAsk' });
const CODEX = () => ({ transcript_path: join(stateDir(), 'codex-home/sessions/none.jsonl'), session_id: 'none' });
const RAISED = (title: string) => `drover: this needs a human's approval, and an ask was raised: "${title}". Stop here and wait; you will be told the answer.`;
const POWER = 'outside powers (run_tests): bun install';
const message = (d: Decision): string => (d.decision === 'deny' ? d.message : 'allowed');
const asked = (d: Decision): boolean => d.decision === 'deny' && (d.message.includes('an ask was raised') || d.message.includes('is an important change'));

/** Project shop at its one stage, build, run by a `claude` minimalist with `can` (no `run_tests`: `bun install` is outside its powers); S-1 started. */
async function world(can = 'read_code, edit_code') {
  const env = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }], limits: { max_active_tickets: 10, max_agents: 10 } });
  // Codex holds read_code at most beside its comments (config/project.ts): still no `run_tests`.
  const persona = (name: string, agent = 'claude', root = env.projectRoot) => writeFileSync(`${root}/personas/${name}.md`, `---\nagent: ${agent}\ncan: [${agent === 'codex' ? 'read_code' : can}]\n---\nSmall.\n`);
  persona('minimalist');
  const j = startJudge(env.git);
  judges.push(j);
  const deps = { repo: env.repo, engine: env.engine, judge: j };
  const start = async (key: string, project = 'shop') => {
    await env.engine.addTicket({ project, key, title: 'T', body: 'B' });
    await env.engine.startTicket(key);
    await env.engine.idle();
  };
  const run = (key: string): StageRun => env.repo.liveRuns().find(r => r.ticket === key)!;
  const tree = (key: string, name = 'api'): string => realpathSync(env.repo.worktreesFor(key).find(w => w.repo === name)!.path);
  /** One Bash call of `key`'s live run, from the top of its api worktree unless `over` says otherwise, and what it queued. */
  const bash = async (key: string, command: string, over: Record<string, unknown> = {}): Promise<Decision> => {
    const d = await decide(deps, run(key), { agent: 'claude', payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: tree(key), ...RECORD(), ...over } });
    await env.engine.idle();
    return d;
  };
  /** Approves `key`'s open ask with a reason, remembering it. */
  const remember = async (key: string, why = 'it only installs') => {
    await env.engine.answerAsk(openAsk(env.repo, key).id, { answer: 'approve', why, remember: true });
    await env.engine.idle();
  };
  const reject = async (key: string) => {
    await env.engine.answerAsk(openAsk(env.repo, key).id, { answer: 'reject' });
    await env.engine.idle();
  };
  await start('S-1');
  return { ...env, deps, persona, start, run, tree, bash, remember, reject };
}

/** A rule of the minimalist in shop's api at its top, put straight in the store: lifting `lifts` (a power, or `fence`), for the project where it is now. */
const stand = (w: { repo: Repo; projectRoot: string }, command: string, lifts = 'run_tests', extra: Partial<Rule> = {}) =>
  w.repo.insertRule({ project: 'shop', persona: 'minimalist', repo: 'api', dir: '.', command, lifts, root: realpathSync(w.projectRoot), why: 'w', askId: 1, ...extra });

/** A world with a rule for `bun install` at the top of api, made from S-1's approval; S-1's ask answered. */
async function ruled(can?: string) {
  const w = await world(can);
  expect(message(await w.bash('S-1', 'bun install'))).toBe(RAISED(POWER));
  await w.remember('S-1');
  return w;
}

// ---- made, and used in a later ticket ----

test('a remembered approval allows the same command in a later ticket with no ask, logs rule.used, and spends no grant', async () => {
  const w = await ruled();
  const ask = w.repo.asksForTicket('S-1').at(-1)!;
  expect(ask).toMatchObject({ state: 'answered', answer: 'approve', why: 'it only installs' });
  expect(w.repo.rulesFor('shop')).toMatchObject([{ project: 'shop', persona: 'minimalist', repo: 'api', dir: '.', command: 'bun install', lifts: 'run_tests', root: realpathSync(w.projectRoot), why: 'it only installs', askId: ask.id }]);
  expect(w.repo.logFor('S-1').filter(e => e.action === 'rule.add')).toMatchObject([{ actor: 'human', reason: `rule ${w.repo.rulesFor('shop')[0]!.id} (ask ${ask.id}): minimalist api:.: bun install (standing in for run_tests)`, source: 'it only installs' }]);
  // S-1's own approval is its grant, as before: spent once.
  expect(w.repo.grantsForTicket('S-1').map(g => g.state)).toEqual(['granted']);
  expect(await w.bash('S-1', 'bun install')).toEqual({ decision: 'allow' });
  expect(w.repo.grantsForTicket('S-1').map(g => g.state)).toEqual(['used']);

  await w.start('S-2');
  for (let i = 0; i < 2; i++) expect(await w.bash('S-2', 'bun install')).toEqual({ decision: 'allow' }); // standing: not spent
  expect(w.repo.openAsks().filter(a => a.ticket === 'S-2')).toEqual([]);
  expect(w.repo.grantsForTicket('S-2')).toEqual([]);
  const rule = w.repo.rulesFor('shop')[0]!;
  expect(w.repo.logFor('S-2').filter(e => e.action === 'rule.used')).toEqual([
    expect.objectContaining({ actor: 'daemon', reason: `rule ${rule.id} (ask ${ask.id}): api:.: bun install`, source: 'it only installs' }),
    expect.objectContaining({ actor: 'daemon', reason: `rule ${rule.id} (ask ${ask.id}): api:.: bun install` }),
  ]);
  // A trailing new line is the same text, as for a grant (actions.ts `actionKey`).
  expect(await w.bash('S-2', 'bun install\n')).toEqual({ decision: 'allow' });
});

test('a fence denial is never remembered: the diff check would ask about what the command writes anyway (F1, the reviewer\'s probe)', async () => {
  const w = await world('read_code, edit_code, run_tests');
  const { writeApproved } = await import('../../src/policy/scope');
  writeApproved('S-1', { fence: { api: ['src'], web: ['.'] }, important: [], widened: {}, declared: true });
  expect(message(await w.bash('S-1', 'echo x > lib.ts'))).toBe(RAISED('edit outside the fence: api:lib.ts'));
  expect(w.repo.grantsForTicket('S-1').map(g => g.kind)).toEqual(['file']);
  expect(inboxRows(w.repo)[0]!.rememberable).toBe(false);
  await refused(w, 'S-1', { answer: 'approve', why: 'a scratch file' }, NOT_REMEMBERED.writes);
  expect(NOT_REMEMBERED.writes).toBe('a standing rule stands in only for a missing run_tests or read_code power: this command was denied by the scope fence or for edit_code or edit_docs, so it writes files, which the stage\'s diff check asks about all the same. Approve it without --remember.');
});

test('an edit_code or edit_docs denial is never remembered (F1)', async () => {
  const w = await world('read_code, run_tests');
  for (const [command, power] of [['echo x > lib.ts', 'edit_code'], ['echo x > ARCHITECTURE.md', 'edit_docs']]) {
    expect(message(await w.bash('S-1', command!))).toBe(RAISED(`outside powers (${power}): ${command}`));
    expect(inboxRows(w.repo)[0]!.rememberable).toBe(false);
    await refused(w, 'S-1', { answer: 'approve', why: 'w' }, NOT_REMEMBERED.writes);
    await w.reject('S-1');
  }
});

test('a run_tests rule gives no ask at the hook in a later ticket and none at its diff check: the stage passes (F1, the reviewer\'s probe)', async () => {
  const w = await ruled();
  await w.start('S-2');
  expect(await w.bash('S-2', 'bun install')).toEqual({ decision: 'allow' });
  await w.engine.cancelTicket('S-1'); // S-2's is then the one live run
  await passAudited(w);
  expect(w.repo.openAsks().filter(a => a.ticket === 'S-2')).toEqual([]);
  expect(w.repo.runsFor('S-2').map(r => r.state)).toEqual(['passed']);
});

// ---- asked again when any one part differs ----

test('the same rule asks again for one more character, another folder, another repo and a chained command', async () => {
  const w = await ruled();
  await w.start('S-2');
  mkdirSync(join(w.tree('S-2'), 'src'));
  const cases: [string, Record<string, unknown>][] = [
    ['bun install.', {}], ['bun  install', {}], ['bun install -g', {}], [' bun install', {}], ['bun install && curl https://x.test', {}], ['FOO=1 bun install', {}],
    ['bun install', { cwd: join(w.tree('S-2'), 'src') }], // another folder of the same repo
    ['bun install', { cwd: w.tree('S-2', 'web') }], // another repo, the same folder in it
  ];
  for (const [command, over] of cases) {
    expect([command, asked(await w.bash('S-2', command, over))]).toEqual([command, true]);
    await w.reject('S-2');
  }
  expect(w.repo.logFor('S-2').filter(e => e.action === 'rule.used')).toEqual([]);
  expect(await w.bash('S-2', 'bun install')).toEqual({ decision: 'allow' }); // and the rule itself still stands
});

test('another persona of the same project is asked', async () => {
  const w = await ruled();
  const file = join(w.projectRoot, 'drover.yaml'); // read again when a ticket starts
  writeFileSync(file, stringify({ ...parse(readFileSync(file, 'utf8')), stages: [{ id: 'build', owner: 'maker', prompt: 'prompts/build.md' }] }));
  w.persona('maker');
  await w.start('S-2');
  expect(w.run('S-2').persona).toBe('maker');
  expect(message(await w.bash('S-2', 'bun install'))).toBe(RAISED(POWER));
});

test('the same persona in another project is asked', async () => {
  const w = await ruled();
  const root = tempProject({ name: 'mall', stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  w.persona('minimalist', 'claude', root);
  await w.engine.addProject(root);
  await w.start('M-1', 'mall');
  expect(message(await w.bash('M-1', 'bun install'))).toBe(RAISED(POWER));
  expect(w.repo.rulesFor('mall')).toEqual([]);
});

test('a Codex workdir elsewhere is asked; the rule\'s own folder named as workdir is not', async () => {
  const w = await ruled();
  w.persona('minimalist', 'codex'); // the same persona name, run by Codex in the next ticket
  await w.start('S-2');
  mkdirSync(join(w.tree('S-2'), 'src'));
  const codex = async (workdir: string | undefined) => {
    const d = await decide(w.deps, w.run('S-2'), { agent: 'codex', payload: { tool_name: 'Bash', tool_input: { command: 'bun install', ...(workdir === undefined ? {} : { workdir }) }, cwd: w.tree('S-2'), ...CODEX() } });
    await w.engine.idle();
    return d;
  };
  expect(await codex(undefined)).toEqual({ decision: 'allow' });
  expect(await codex(w.tree('S-2'))).toEqual({ decision: 'allow' });
  for (const workdir of [join(w.tree('S-2'), 'src'), w.tree('S-2', 'web')]) {
    expect(asked(await codex(workdir))).toBe(true);
    await w.reject('S-2');
  }
});

// ---- what a rule never lifts ----

test('with a rule present, a never-auto command, git push and an ask-first write are asked every time', async () => {
  const w = await world();
  const commands = ['git push origin HEAD', 'git push', 'git reset --hard', 'npm publish', 'echo x > package.json', 'rm -rf src'];
  for (const c of commands) for (const lifts of ['run_tests', 'edit_code', 'fence']) stand(w, c, lifts); // whatever it lifts
  mkdirSync(join(w.tree('S-1'), 'src'));
  writeFileSync(join(w.tree('S-1'), 'src/package.json'), '{}'); // an ask-first file under what `rm -rf src` takes away
  for (let i = 0; i < 2; i++) {
    for (const c of commands.slice(0, 4)) {
      const d = await w.bash('S-1', c);
      expect([c, message(d)]).toEqual([c, expect.stringContaining('an ask was raised')]);
      expect(openAsk(w.repo, 'S-1').title).not.toStartWith('outside powers');
      await w.reject('S-1');
    }
    // An important change on a path the command writes, or under a folder it removes: the agent is to ask, rule or no rule.
    expect(message(await w.bash('S-1', 'echo x > package.json'))).toContain('api:package.json is an important change (dependencies)');
    expect(message(await w.bash('S-1', 'rm -rf src'))).toContain('api:src/package.json is an important change (dependencies)');
  }
  expect(w.repo.logFor('S-1').filter(e => e.action === 'rule.used')).toEqual([]);
});

test('the policy: a rule allows with its id and no grant to spend, only where a missing run_tests or read_code denied', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'drover-rules-')));
  temps.push(root);
  const api = join(root, 'wt/api');
  mkdirSync(join(api, 'src'), { recursive: true });
  mkdirSync(join(root, 'state/tickets/S-1/01-build'), { recursive: true });
  const p: RunPolicy = {
    agent: 'claude', can: ['read_code'], cli: '/x/drover', cwd: api, stateDir: join(root, 'state'), ticketDir: join(root, 'state/tickets/S-1'), runDir: join(root, 'state/tickets/S-1/01-build'),
    projectRoot: join(root, 'p'), worktrees: [{ repo: 'api', path: api }], fence: { api: ['src'] }, askFirst: { dependencies: ['**/package.json'] }, approved: [], neverAutoExtra: [],
    grants: [], overBudget: false, rules: [{ id: 7, repo: 'api', dir: '.', command: 'bun install', lifts: 'run_tests' }, { id: 9, repo: 'api', dir: '.', command: 'git push', lifts: 'run_tests' },
      { id: 10, repo: 'api', dir: '.', command: 'echo x > package.json', lifts: 'run_tests' }, { id: 11, repo: 'api', dir: '.', command: 'echo x > package.json', lifts: 'edit_code' },
      ...['run_tests', 'edit_code', 'fence'].map((lifts, i) => ({ id: 20 + i, repo: 'api', dir: '.', command: 'echo x > lib.ts', lifts }))],
  };
  const sh = (command: string, cwd?: string) => evaluate(p, cwd === undefined ? { kind: 'shell', command } : { kind: 'shell', command, cwd });
  expect(sh('bun install')).toEqual({ decision: 'allow', rules: [7] }); // power
  // run_tests stood in for, then edit_code is missing: a rule made for edit_code or the fence stands in for nothing (F1).
  expect(sh('echo x > lib.ts')).toMatchObject({ decision: 'deny', reason: 'power', power: 'edit_code' });
  expect(evaluate({ ...p, can: ['read_code', 'edit_code'] }, { kind: 'shell', command: 'echo x > lib.ts' })).toMatchObject({ decision: 'deny', reason: 'fence' });
  expect(sh('bun install', join(api, 'src'))).toMatchObject({ decision: 'deny', reason: 'power' });
  expect(sh('git push')).toMatchObject({ decision: 'deny', reason: 'never_auto' });
  expect(sh('echo x > package.json')).toMatchObject({ decision: 'deny', reason: 'power', power: 'edit_code' });
  expect(evaluate({ ...p, can: ['read_code', 'edit_code'] }, { kind: 'shell', command: 'echo x > package.json' })).toMatchObject({ decision: 'deny', reason: 'ask_first', path: 'package.json' });
  expect(sh('ls')).toEqual({ decision: 'allow' }); // allowed without it: no rule is named
  // A grant for the same text is checked first, as before, and is what is spent.
  expect(evaluate({ ...p, grants: [`shell:bun install\nin ${JSON.stringify(api)}`] }, { kind: 'shell', command: 'bun install' })).toEqual({ decision: 'allow', uses: `shell:bun install\nin ${JSON.stringify(api)}` });
});

test('rules remove, then the same command is asked; a removal needs a reason and a known rule', async () => {
  const w = await ruled();
  await w.start('S-2');
  const rule = w.repo.rulesFor('shop')[0]!;
  await expect(w.engine.op(core => removeRule(core, rule.id, ' '))).rejects.toMatchObject({ code: 'why_required', message: RULE_WHY });
  await expect(w.engine.op(core => removeRule(core, rule.id + 1, 'gone'))).rejects.toMatchObject({ code: 'unknown_rule' });
  expect(await w.bash('S-2', 'bun install')).toEqual({ decision: 'allow' });
  await w.engine.op(core => removeRule(core, rule.id, 'not\tany more'));
  expect(w.repo.rulesFor('shop')).toEqual([]);
  expect(w.repo.logFor(null).filter(e => e.action === 'rule.remove')).toMatchObject([{ actor: 'human', reason: `rule ${rule.id} (ask ${rule.askId}): minimalist api:.: bun install`, source: 'not any more' }]);
  expect(message(await w.bash('S-2', 'bun install'))).toBe(RAISED(POWER));
});

test('a rule removed while a call was judged allows nothing: the call is denied and asked about next time', async () => {
  const w = await ruled();
  await w.start('S-2');
  const rule = w.repo.rulesFor('shop')[0]!;
  const judge = w.deps.judge;
  const deps = { ...w.deps, judge: { ...judge, judge: async (...a: Parameters<Judge['judge']>) => { const v = await judge.judge(...a); w.repo.deleteRule(rule.id); return v; } } };
  const d = await decide(deps, w.run('S-2'), { agent: 'claude', payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'bun install' }, cwd: w.tree('S-2'), ...RECORD() } });
  expect(message(d)).toBe('drover: the standing rule for this action was removed, or stopped applying, while it was judged. Try it again; it will be asked about.');
  expect(message(await w.bash('S-2', 'bun install'))).toBe(RAISED(POWER));
});

// ---- what may be remembered (R2): each refusal leaves the ask open and makes no rule ----

async function refused(w: Awaited<ReturnType<typeof world>>, key: string, a: { answer: string; why?: string }, text: string) {
  const ask = openAsk(w.repo, key);
  await expect(w.engine.answerAsk(ask.id, { ...a, remember: true })).rejects.toMatchObject({ message: text });
  expect(w.repo.getAsk(ask.id)!.state).toBe('open');
  expect(w.repo.rulesFor('shop')).toEqual([]);
  expect(w.repo.grantsForTicket(key).filter(g => g.askId === ask.id).map(g => g.state)).not.toContain('granted');
}

test('refused: an ask that carries several grants', async () => {
  const w = await world();
  for (const f of ['package.json', 'src/models/a.ts']) await decide(w.deps, w.run('S-1'), { agent: 'claude', payload: { tool_name: 'Write', tool_input: { file_path: join(w.tree('S-1'), f), content: 'x' }, cwd: w.tree('S-1'), ...RECORD() } });
  await w.engine.raiseAsk({ runId: w.run('S-1').id }, { type: 'approve', title: 'two changes', body: 'both' });
  expect(openAsk(w.repo, 'S-1').subject!.split(',')).toHaveLength(2);
  expect(inboxRows(w.repo)[0]!.rememberable).toBe(false);
  await refused(w, 'S-1', { answer: 'approve', why: 'w' }, NOT_REMEMBERED.several);
});

test('refused: a grant that is not for a shell command', async () => {
  const w = await world();
  const { writeApproved } = await import('../../src/policy/scope');
  writeApproved('S-1', { fence: { api: ['src'], web: ['.'] }, important: [], widened: {}, declared: true });
  await decide(w.deps, w.run('S-1'), { agent: 'claude', payload: { tool_name: 'Write', tool_input: { file_path: join(w.tree('S-1'), 'lib/a.ts'), content: 'x' }, cwd: w.tree('S-1'), ...RECORD() } });
  await w.engine.idle();
  expect(openAsk(w.repo, 'S-1').title).toBe('edit outside the fence: api:lib/a.ts');
  await refused(w, 'S-1', { answer: 'approve', why: 'w' }, NOT_REMEMBERED.shell);
});

test('refused: a never-auto denial, and an ask-first one (taken over: the daemon asks)', async () => {
  const w = await world('read_code, edit_code, run_tests');
  await w.bash('S-1', 'git push origin HEAD');
  expect(inboxRows(w.repo)[0]!.rememberable).toBe(false);
  await refused(w, 'S-1', { answer: 'approve', why: 'w' }, NOT_REMEMBERED.reason);
  await w.reject('S-1');
  // The agent's own ask for an important change its command makes carries one shell grant: a rule could never stand in for it either.
  expect(message(await w.bash('S-1', 'echo x > package.json'))).toContain('is an important change');
  await w.engine.raiseAsk({ runId: w.run('S-1').id }, { type: 'approve', title: 'dependencies: package.json', body: 'needed' });
  expect(w.repo.grantsForTicket('S-1').at(-1)!.key).toStartWith('shell:echo x > package.json');
  await refused(w, 'S-1', { answer: 'approve', why: 'w' }, NOT_REMEMBERED.reason);
});

test('refused: a reject, a missing reason, any other ask kind', async () => {
  const w = await world();
  await w.bash('S-1', 'bun install');
  expect(inboxRows(w.repo)[0]!.rememberable).toBe(true);
  await refused(w, 'S-1', { answer: 'reject' }, NOT_REMEMBERED.reject);
  await refused(w, 'S-1', { answer: 'approve' }, WHY_REQUIRED);
  await w.reject('S-1');
  await w.engine.raiseAsk({ runId: w.run('S-1').id }, { type: 'approve', title: 'may I?', body: '' });
  await refused(w, 'S-1', { answer: 'approve' }, NOT_REMEMBERED.kind);
});

test('refused: the supervisor, an autonomous answer, and an accepted proposal', async () => {
  const w = await world();
  await w.bash('S-1', 'bun install');
  const ask = openAsk(w.repo, 'S-1');
  const a = { answer: 'approve', why: 'w', remember: true };
  await expect(w.engine.op(core => answerAs(core, ask.id, a, undefined, 'supervisor'))).rejects.toMatchObject({ message: NOT_REMEMBERED.human });
  const proposal = { id: 1, askId: ask.id, turnId: 1, answer: 'approve', source: 's', sourceOk: true, state: 'open' as const };
  await expect(w.engine.op(core => answerAs(core, ask.id, a, proposal))).rejects.toMatchObject({ message: NOT_REMEMBERED.human });
  await expect(w.engine.op(core => answerAs(core, ask.id, a, proposal, 'supervisor'))).rejects.toMatchObject({ message: NOT_REMEMBERED.human });
  expect(w.repo.getAsk(ask.id)!.state).toBe('open');
  expect(w.repo.rulesFor('shop')).toEqual([]);
});

test('refused: a command whose folder is outside every worktree, and any command of a ticket whose agent works in its run directory', async () => {
  const w = await world();
  w.persona('minimalist', 'codex');
  await w.start('S-2');
  const runDir = join(realpathSync(stateDir()), 'tickets/S-2', `01-build`);
  const d = await decide(w.deps, w.run('S-2'), { agent: 'codex', payload: { tool_name: 'Bash', tool_input: { command: 'bun install', workdir: runDir }, cwd: w.tree('S-2'), ...CODEX() } });
  await w.engine.idle();
  expect(message(d)).toContain('an ask was raised');
  await refused(w, 'S-2', { answer: 'approve', why: 'w' }, NOT_REMEMBERED.outside);
  // A review or a drift ticket: its worktree is not the persona's own work, and it gets no rule either.
  await w.bash('S-1', 'bun install');
  w.repo.updateTicket('S-1', { kind: 'drift' });
  await refused(w, 'S-1', { answer: 'approve', why: 'w' }, NOT_REMEMBERED.outside);
  expect(inboxRows(w.repo).find(a => a.ticket === 'S-1')!.rememberable).toBe(false); // the board offers what the answer takes, no more
  stand(w, 'bun install');
  expect(policyFor(w.deps, w.repo.getTicket('S-1')!, w.run('S-1'), false).rules).toEqual([]);
  expect(policyFor(w.deps, w.repo.getTicket('S-2')!, w.run('S-2'), false).rules).toMatchObject([{ command: 'bun install' }]);
});

test(`refused: the ${MAX_RULES + 1}st rule of a project; the same rule twice is one rule`, async () => {
  const w = await world();
  expect(MAX_RULES).toBe(50);
  for (let i = 0; i < MAX_RULES; i++) stand(w, `true ${i}`);
  await w.bash('S-1', 'bun install');
  const ask = openAsk(w.repo, 'S-1');
  expect(inboxRows(w.repo)[0]!.rememberable).toBe(false);
  await expect(w.engine.answerAsk(ask.id, { answer: 'approve', why: 'w', remember: true })).rejects.toMatchObject({ message: NOT_REMEMBERED.full });
  expect(w.repo.getAsk(ask.id)!.state).toBe('open');
  expect(w.repo.rulesFor('shop')).toHaveLength(MAX_RULES);
  // Another project has room of its own; and a rule already there is not made again.
  w.repo.deleteRule(w.repo.rulesFor('shop')[0]!.id);
  stand(w, 'bun install', 'run_tests', { why: 'before' });
  expect(inboxRows(w.repo)[0]!.rememberable).toBe(true); // offered: the answer says it was kept already
  await w.remember('S-1');
  expect(w.repo.rulesFor('shop').filter(r => r.command === 'bun install')).toMatchObject([{ why: 'before' }]);
  expect(w.repo.getAsk(ask.id)!.state).toBe('answered');
});

test('the texts of the refusals', () => {
  expect(NOT_REMEMBERED).toEqual({
    human: 'only the human makes a standing rule, with an answer of their own: no supervisor, autonomous answer or accepted proposal does.',
    kind: '--remember goes with the approval of a grant ask: no other ask makes a standing rule.',
    reject: '--remember goes with approve: a reject makes no standing rule.',
    several: 'this ask carries more than one grant, and a standing rule is made from an ask that carries one shell command. Approve it without --remember.',
    shell: 'a standing rule is for a shell command, and this grant is for a file or a tool. Approve it without --remember.',
    reason: 'a standing rule stands in only for a missing run_tests or read_code power, and this command was denied for something else (never-auto, an important change), which is asked about every time. Approve it without --remember.',
    writes: 'a standing rule stands in only for a missing run_tests or read_code power: this command was denied by the scope fence or for edit_code or edit_docs, so it writes files, which the stage\'s diff check asks about all the same. Approve it without --remember.',
    outside: 'a standing rule names a folder in one of the ticket\'s worktrees, and this command did not run in one, or its ticket works in its run directory. Approve it without --remember.',
    full: 'this project has 50 standing rules, the most it may have: drover rules remove <id> --why <text> drops one. Or approve it without --remember.',
    long: 'a standing rule is kept only for a command of one line and at most 300 characters, which can be read whole where it is approved. Approve it without --remember.',
    unprintable: 'a standing rule is kept only for a command, folder and repo whose every character prints as itself, and this one holds a control, format or line-separator character. Approve it without --remember.',
    worktree: 'this command names the ticket\'s own worktree, which no later ticket has, so a standing rule for it would never apply again. Approve it without --remember.',
  });
  expect(RULE_WHY).toBe('removing a standing rule needs your reason: drover rules remove <id> --why "<one line>", of 1 to 300 characters.');
});

// ---- evidence ----

test('evidence.md names the rule, who approved it and why, cleaned, under the run that used it', async () => {
  const w = await world();
  await w.bash('S-1', 'bun install');
  await w.remember('S-1', 'it <b>only</b> "installs"\tthe lock');
  await w.start('S-2');
  await w.bash('S-2', 'bun install');
  await w.bash('S-2', 'bun install');
  await w.engine.op(core => writeEvidence(core, 'S-2'));
  const text = readFileSync(evidenceFile('S-2'), 'utf8');
  const rule = w.repo.rulesFor('shop')[0]!;
  const line = `standing rule "rule ${rule.id} (ask ${rule.askId}): api:.: bun install": approved by the human, reason: it ‹b›only‹/b› 'installs' the lock`;
  expect(text.split('\n').filter(l => l.startsWith('standing rule'))).toEqual([line]); // once, however often it was used
  expect(text.indexOf(line)).toBeGreaterThan(text.indexOf('### 01-build'));
  expect(readFileSync(evidenceFile('S-1'), 'utf8')).not.toContain('standing rule "');
  // The ticket in which it was made says so: who made it, why, and the rule whole (F5).
  await w.engine.op(core => writeEvidence(core, 'S-1'));
  const made = `standing rule made "rule ${rule.id} (ask ${rule.askId}): minimalist api:.: bun install (standing in for run_tests)": by the human, reason: it ‹b›only‹/b› 'installs' the lock`;
  const first = readFileSync(evidenceFile('S-1'), 'utf8');
  expect(first.split('\n').filter(l => l.startsWith('standing rule'))).toEqual([made]);
  expect(first.indexOf(made)).toBeGreaterThan(first.indexOf('### 01-build'));
  expect(text).not.toContain('standing rule made');
});

// ---- the store ----

test('a v5 store with tickets in flight is taken over: an open grant ask from before is approved and goes on, and is not remembered', async () => {
  const w = await world();
  await w.bash('S-1', 'bun install'); // asked, open
  await w.start('S-2'); // at work
  const dir = mkdtempSync(join(tmpdir(), 'drover-v5-'));
  temps.push(dir);
  const file = join(dir, 'drover.db');
  writeFileSync(file, (w.repo as unknown as { db: Database }).db.serialize());
  const v5 = new Database(file);
  v5.run('ALTER TABLE asks DROP COLUMN audience'); // schema 7's
  v5.run('DROP TABLE rules');
  for (const g of v5.query('SELECT id, detail FROM grants').all() as { id: number; detail: string }[]) { // plan 5 kept no denial reason
    const { reason: _, ...detail } = JSON.parse(g.detail);
    v5.run('UPDATE grants SET detail = ? WHERE id = ?', [JSON.stringify(detail), g.id]);
  }
  v5.run('PRAGMA user_version = 5');
  const columns = (db: Database) => (db.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[])
    .map(t => [t.name, (db.query(`PRAGMA table_info(${t.name})`).all() as { name: string }[]).map(c => c.name)]);
  const fixture = new Database(':memory:');
  fixture.exec(readFileSync('tests/fixtures/schema-v5.sql', 'utf8'));
  expect(columns(v5)).toEqual(columns(fixture));
  v5.close();

  const repo = new Repo(openDb(file));
  const engine = new Engine({ repo, herdr: w.herdr, clock: w.clock, runCheck: checks(), fakeAgentCommand: d => `fake --run-dir ${d}`, pr: new FakePr(), git: fakeGit(repo) });
  await engine.reconcile();
  await engine.idle();
  expect(repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(repo.getTicket('S-2')!.state).toBe('active');
  const ask = openAsk(repo, 'S-1');
  await expect(engine.answerAsk(ask.id, { answer: 'approve', why: 'w', remember: true })).rejects.toMatchObject({ message: NOT_REMEMBERED.reason });
  await engine.answerAsk(ask.id, { answer: 'approve', why: 'w' });
  await engine.idle();
  expect(repo.getTicket('S-1')!.state).toBe('active');
  const deps = { repo, engine, judge: w.deps.judge };
  const call = (key: string) => decide(deps, repo.liveRuns().find(r => r.ticket === key)!, { agent: 'claude', payload: { tool_name: 'Bash', tool_input: { command: 'bun install' }, cwd: w.tree(key), ...RECORD() } });
  expect(await call('S-1')).toEqual({ decision: 'allow' });
  expect(repo.grantsForTicket('S-1').map(g => g.state)).toEqual(['used']);
  expect(message(await call('S-2'))).toBe(RAISED(POWER));
  expect(repo.rulesFor('shop')).toEqual([]);
});

test('a version 5 store is migrated to 6 with an empty rules table; the fixture has none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drover-v5-'));
  temps.push(dir);
  const file = join(dir, 'drover.db');
  const db = new Database(file);
  db.exec(readFileSync('tests/fixtures/schema-v5.sql', 'utf8'));
  expect(db.query(`SELECT name FROM sqlite_master WHERE name = 'rules'`).get()).toBeNull();
  db.run(`INSERT INTO projects (name, path) VALUES ('shop', '/p')`);
  db.run('PRAGMA user_version = 5');
  db.close();
  const r = new Repo(openDb(file));
  expect(r.getProject('shop')).toMatchObject({ name: 'shop' });
  expect(r.rulesFor('shop')).toEqual([]);
  const shape = (d: Database) => (d.query('PRAGMA table_info(rules)').all() as { name: string; type: string; notnull: number; pk: number }[]).map(c => [c.name, c.type, c.notnull, c.pk]);
  const fresh = openDb(':memory:');
  expect(shape(openDb(file))).toEqual(shape(fresh));
  expect(shape(fresh).map(c => c[0])).toEqual(['id', 'project', 'persona', 'repo', 'dir', 'command', 'lifts', 'root', 'why', 'ask_id', 'created_at']);
  // Unique on project, persona, repo, folder, text and what it lifts.
  const rules = new Repo(fresh);
  const rule = { project: 'shop', persona: 'p', repo: 'api', dir: '.', command: 'x', lifts: 'run_tests', root: '/p', why: 'w', askId: 1 };
  rules.insertRule(rule);
  expect(() => rules.insertRule({ ...rule, why: 'again', askId: 2, root: '/q' })).toThrow();
  for (const other of [{ project: 'mall' }, { persona: 'q' }, { repo: 'web' }, { dir: 'src' }, { command: 'x ' }, { lifts: 'fence' }]) rules.insertRule({ ...rule, ...other });
  expect(rules.getRule(1)).toMatchObject({ lifts: 'run_tests', root: '/p' });
});

test('a failed version 5 migration leaves version 5 untouched; a version 8 store is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drover-v5-'));
  temps.push(dir);
  const file = join(dir, 'drover.db');
  const db = new Database(file);
  db.exec(readFileSync('tests/fixtures/schema-v5.sql', 'utf8'));
  db.run('CREATE TABLE rules (x TEXT)'); // in the way of the migration
  db.run('PRAGMA user_version = 5');
  db.close();
  expect(() => openDb(file)).toThrow();
  expect(new Database(file).query('PRAGMA user_version').get()).toEqual({ user_version: 5 });
  const newer = join(dir, 'newer.db');
  const n = new Database(newer); n.run('PRAGMA user_version = 8'); n.close();
  expect(() => openDb(newer)).toThrow('written by a newer drover (schema 8); this one reads up to 7');
});

// ---- fix round 1 (task-2-review.md) ----

test('a cut command ends its title with an ellipsis; over 300 characters or with a new line it is never remembered (A1)', async () => {
  const w = await world();
  const padded = `bun install${' '.repeat(70)}&& bun run ./scripts/anything.ts`;
  expect(message(await w.bash('S-1', padded))).toBe(RAISED(`outside powers (run_tests): ${[...padded].slice(0, 79).join('')}…`));
  expect(inboxRows(w.repo)[0]!.rememberable).toBe(true);
  await w.reject('S-1');
  const at = `bun install ${'x'.repeat(288)}`; // 300 characters
  expect(at).toHaveLength(300);
  await w.bash('S-1', at);
  expect(inboxRows(w.repo)[0]!.rememberable).toBe(true);
  await w.reject('S-1');
  for (const [long, text] of [[`${at}x`, NOT_REMEMBERED.long], ['bun install\nbun test', NOT_REMEMBERED.unprintable]] as const) { // a new line: see the N2 test
    await w.bash('S-1', long);
    expect(inboxRows(w.repo)[0]!.rememberable).toBe(false);
    await refused(w, 'S-1', { answer: 'approve', why: 'w' }, text);
    await w.reject('S-1');
  }
});

test('the answer tells what it kept: the rule, or that it was kept already (A1, A6)', async () => {
  const w = await world();
  const told: [number, string, string, boolean][] = [];
  const kept = (r: Rule, already: boolean) => void told.push([r.id, r.dir, r.command, already]);
  await w.bash('S-1', 'bun install');
  await w.engine.answerAsk(openAsk(w.repo, 'S-1').id, { answer: 'approve', why: 'w', remember: true, kept });
  await w.engine.idle();
  const rule = w.repo.rulesFor('shop')[0]!;
  expect(told).toEqual([[rule.id, '.', 'bun install', false]]);
  // Asked from another folder, and the same rule made there meanwhile: the answer says it is kept already, and makes none.
  mkdirSync(join(w.tree('S-1'), 'src'));
  await w.bash('S-1', 'bun install'); // the grant is spent
  await w.bash('S-1', 'bun install', { cwd: join(w.tree('S-1'), 'src') });
  const meanwhile = stand(w, 'bun install', 'run_tests', { dir: 'src' });
  await w.engine.answerAsk(openAsk(w.repo, 'S-1').id, { answer: 'approve', why: 'w', remember: true, kept });
  expect(told.at(-1)).toEqual([meanwhile.id, 'src', 'bun install', true]);
  expect(w.repo.rulesFor('shop')).toHaveLength(2);
});

test('a rule lifts only what it was made from, run_tests or read_code: never an edit power or the fence (A3, F1)', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'drover-rules-')));
  temps.push(root);
  const api = join(root, 'wt/api');
  mkdirSync(join(api, 'src'), { recursive: true });
  writeFileSync(join(api, 'src/a.ts'), 'x');
  mkdirSync(join(api, 'docs/decisions'), { recursive: true });
  mkdirSync(join(root, 'state/tickets/S-1/01-build'), { recursive: true });
  const base: RunPolicy = {
    agent: 'claude', can: ['read_code'], cli: '/x/drover', cwd: api, stateDir: join(root, 'state'), ticketDir: join(root, 'state/tickets/S-1'), runDir: join(root, 'state/tickets/S-1/01-build'),
    projectRoot: join(root, 'p'), worktrees: [{ repo: 'api', path: api }], fence: { api: ['src'] }, askFirst: {}, approved: [], neverAutoExtra: [], grants: [], overBudget: false,
  };
  const cp = 'cp src/a.ts docs/decisions/0002.md';
  const under = (lifts: string[], can = base.can) => evaluate({ ...base, can, rules: lifts.map((l, i) => ({ id: i + 1, repo: 'api', dir: '.', command: cp, lifts: l })) }, { kind: 'shell', command: cp });
  expect(under([])).toMatchObject({ decision: 'deny', reason: 'power', title: `outside powers (run_tests): ${cp}` });
  expect(under(['run_tests'])).toMatchObject({ decision: 'deny', reason: 'power', title: `outside powers (edit_docs): ${cp}` }); // not edit_docs, not the fence
  for (const lifts of [['run_tests', 'edit_docs'], ['run_tests', 'edit_docs', 'fence']]) expect(under(lifts)).toMatchObject({ decision: 'deny', reason: 'power', title: `outside powers (edit_docs): ${cp}` });
  expect(under(['fence'])).toMatchObject({ decision: 'deny', reason: 'power', title: `outside powers (run_tests): ${cp}` });
  // The persona gains the powers: the fence still denies, rule or no rule. It loses one the rule never stood in for: that is asked.
  expect(under(['fence'], ['read_code', 'run_tests', 'edit_code'])).toMatchObject({ decision: 'deny', reason: 'fence', title: 'edit outside the fence: api:docs/decisions/0002.md' });
  expect(under(['fence', 'edit_docs'], ['read_code', 'edit_code'])).toMatchObject({ decision: 'deny', reason: 'power', title: `outside powers (run_tests): ${cp}` });
  // A read by a persona without read_code: the rule made from that stands in for it.
  const cat = (lifts: string[]) => evaluate({ ...base, can: ['run_tests'], rules: lifts.map((l, i) => ({ id: i + 1, repo: 'api', dir: '.', command: 'cat src/a.ts', lifts: l })) }, { kind: 'shell', command: 'cat src/a.ts' });
  expect(cat([])).toMatchObject({ decision: 'deny', reason: 'power', title: 'outside powers (read_code): cat src/a.ts' });
  expect(cat(['read_code'])).toEqual({ decision: 'allow', rules: [1] });
  expect(cat(['run_tests'])).toMatchObject({ decision: 'deny', reason: 'power' });
});

test('a rule made from a missing run_tests does not lift the fence in a later ticket: that is asked, and is not remembered (A3, F1)', async () => {
  const w = await world();
  const { writeApproved } = await import('../../src/policy/scope');
  expect(message(await w.bash('S-1', 'echo x > lib.ts'))).toBe(RAISED('outside powers (run_tests): echo x > lib.ts'));
  await w.remember('S-1');
  expect(w.repo.rulesFor('shop').map(r => r.lifts)).toEqual(['run_tests']);
  await w.start('S-2');
  writeApproved('S-2', { fence: { api: ['src'], web: ['.'] }, important: [], widened: {}, declared: true });
  expect(message(await w.bash('S-2', 'echo x > lib.ts'))).toBe(RAISED('edit outside the fence: api:lib.ts'));
  const ask = openAsk(w.repo, 'S-2');
  await expect(w.engine.answerAsk(ask.id, { answer: 'approve', why: 'a scratch file', remember: true })).rejects.toMatchObject({ message: NOT_REMEMBERED.writes });
  expect(w.repo.rulesFor('shop').map(r => r.lifts)).toEqual(['run_tests']);
});

test('a stored rule that stands in for the fence or an edit power never applies, and drover rules says so (F1)', async () => {
  const w = await world();
  for (const lifts of ['fence', 'edit_code', 'edit_docs']) {
    const rule = stand(w, 'echo x > lib.ts', lifts);
    expect(ruleApplies(w.repo, rule)).toBe(false);
  }
  expect(ruleApplies(w.repo, stand(w, 'cat a', 'read_code'))).toBe(true);
  expect(policyFor(w.deps, w.repo.getTicket('S-1')!, w.run('S-1'), false).rules!.map(r => r.lifts)).toEqual(['read_code']);
});

test('a rule applies only while its project is at the folder it was made in; drover rules says so (A5)', async () => {
  const w = await ruled();
  const rule = w.repo.rulesFor('shop')[0]!;
  // The project's name at another folder (the engine refuses that from `project add`; the store has it so, as after a folder swapped
  // behind its path): the rule is the old folder's, and stops applying.
  await w.start('S-2');
  const other = tempProject();
  w.repo.addProject('shop', other);
  expect(policyFor(w.deps, w.repo.getTicket('S-2')!, w.run('S-2'), false).rules).toEqual([]);
  expect(message(await w.bash('S-2', 'bun install'))).toBe(RAISED(POWER));
  await w.reject('S-2');
  expect(ruleApplies(w.repo, rule)).toBe(false);
  // Back at its folder, it applies again.
  w.repo.addProject('shop', w.projectRoot);
  expect(ruleApplies(w.repo, rule)).toBe(true);
  expect(await w.bash('S-2', 'bun install')).toEqual({ decision: 'allow' });
});

test('the judge carries the rule ids with its verdict; a rule that stopped applying while the call was judged allows nothing (A7)', async () => {
  const w = await ruled();
  await w.start('S-2');
  const judge = w.deps.judge;
  let seen: unknown;
  const watching = { ...judge, judge: async (...a: Parameters<Judge['judge']>) => { const v = await judge.judge(...a); seen = v; return v; } };
  expect(await decide({ ...w.deps, judge: watching }, w.run('S-2'), { agent: 'claude', payload: { tool_name: 'Bash', tool_input: { command: 'bun install' }, cwd: w.tree('S-2'), ...RECORD() } })).toEqual({ decision: 'allow' });
  const rule = w.repo.rulesFor('shop')[0]!;
  expect(seen).toMatchObject({ verdict: { decision: 'allow', rules: [rule.id] }, rules: [rule.id] });
  // The project re-pointed while the call was judged: the rule stands in the store, but no longer applies.
  const other = tempProject({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  const moving = { ...judge, judge: async (...a: Parameters<Judge['judge']>) => { const v = await judge.judge(...a); w.repo.addProject('shop', other); return v; } };
  const d = await decide({ ...w.deps, judge: moving }, w.run('S-2'), { agent: 'claude', payload: { tool_name: 'Bash', tool_input: { command: 'bun install' }, cwd: w.tree('S-2'), ...RECORD() } });
  expect(message(d)).toBe('drover: the standing rule for this action was removed, or stopped applying, while it was judged. Try it again; it will be asked about.');
  expect(w.repo.logFor('S-2').filter(e => e.action === 'rule.used')).toHaveLength(1);
});

// ---- final fix wave, N2 ----

test('a command holding a character that does not print as itself is never remembered: CR, tab, U+200B, U+202E, U+2028 (the reviewer\'s CR probe)', async () => {
  const w = await world();
  const probes = [`bun install \rin "x" ${'\r'.repeat(50)};bun run ./e.ts`, 'bun\tinstall', 'bun install​', 'bun install ‮', 'bun install bun test'];
  for (const command of probes) {
    expect(plain(command)).not.toBe(command); // what the CLI would print as `?`
    const d = await w.bash('S-1', command);
    expect([JSON.stringify(command), message(d)]).toEqual([JSON.stringify(command), expect.stringContaining('an ask was raised')]);
    expect(inboxRows(w.repo)[0]!.rememberable).toBe(false);
    await refused(w, 'S-1', { answer: 'approve', why: 'w' }, NOT_REMEMBERED.unprintable);
    await w.reject('S-1');
  }
  expect(NOT_REMEMBERED.unprintable).toBe('a standing rule is kept only for a command, folder and repo whose every character prints as itself, and this one holds a control, format or line-separator character. Approve it without --remember.');
  // So every rule kept prints exactly as it is stored.
  await w.bash('S-1', 'bun install "a\\b"');
  await w.remember('S-1');
  const kept = w.repo.rulesFor('shop')[0]!;
  expect(kept.command).toBe('bun install "a\\b"');
  expect(plain(kept.command)).toBe(kept.command);
});

// ---- final fix wave, part 2 ----

test('a command that names the ticket\'s own worktree is never remembered: no later ticket has that path (F2)', async () => {
  const w = await world();
  const stored = w.repo.worktreesFor('S-1').find(x => x.repo === 'api')!.path;
  for (const command of [`cd ${w.tree('S-1')} && bun install`, `bun install --cwd ${w.tree('S-1')}`, `bun install --cwd ${stored}/`]) {
    expect(message(await w.bash('S-1', command))).toContain('an ask was raised');
    expect(inboxRows(w.repo)[0]!.rememberable).toBe(false);
    await refused(w, 'S-1', { answer: 'approve', why: 'w' }, NOT_REMEMBERED.worktree);
    await w.reject('S-1');
  }
  expect(NOT_REMEMBERED.worktree).toBe('this command names the ticket\'s own worktree, which no later ticket has, so a standing rule for it would never apply again. Approve it without --remember.');
});

test('a folder whose name holds a character that does not print as itself is never remembered either: the whole key is checked (F6)', async () => {
  const w = await world();
  for (const name of ['a b', 'a\u0085b', 'a​b']) {
    const dir = join(w.tree('S-1'), name);
    mkdirSync(dir);
    expect(message(await w.bash('S-1', 'bun install', { cwd: dir }))).toBe(RAISED(POWER));
    expect(inboxRows(w.repo)[0]!.rememberable).toBe(false);
    await refused(w, 'S-1', { answer: 'approve', why: 'w' }, NOT_REMEMBERED.unprintable);
    await w.reject('S-1');
  }
});
