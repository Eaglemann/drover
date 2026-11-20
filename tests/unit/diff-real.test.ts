import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliPath } from '../../src/agents/channel';
import type { Engine } from '../../src/engine/engine';
import { realGit } from '../../src/engine/git';
import { ticketDir } from '../../src/paths';
import { readApproved } from '../../src/policy/scope';
import type { Repo } from '../../src/store/repo';
import { answer, liveRun, openAsk, runDirOf, setup, teardown } from './helpers';
import { isolate, ran, restore, sh, tmp, trap, write } from './helpers-git';

// The diff check and the stage's commit through the engine on real git worktrees: the test plays the agent, editing the worktree by hand.

beforeAll(isolate);
afterAll(restore);
afterEach(teardown);

const pass = { status: 'pass', summary: 'ok' } as const;
const FILES: Record<string, string> = {
  'src/a.ts': 'export const a = 1;\n', 'src/a.test.ts': 'it("a", () => {});\n', 'src/b.test.ts': 'it("b", () => {});\n', 'package.json': '{}\n',
  '.gitignore': '.env\n.claude/\n*.log\n', 'README.md': 'readme\n',
  ...Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`src/m${i}.ts`, `export const m${i} = ${i};\nexport const more${i} = "${'x'.repeat(40)}";\n`])),
};

async function done(env: { engine: Engine; repo: Repo }): Promise<void> {
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass);
  await env.engine.idle();
}

/** A ticket on real repositories and worktrees, at `stageId` (`spec` or `build`); its spec fences api to `src`. */
async function real(stageId: 'spec' | 'build') {
  const env = await setup();
  const main = { api: join(env.projectRoot, 'repos/api'), web: join(env.projectRoot, 'repos/web') };
  for (const dir of Object.values(main)) {
    sh(dir, 'init', '-q', '-b', 'main');
    sh(dir, 'config', 'user.name', 'Test User');
    sh(dir, 'config', 'user.email', 'test@example.com');
    write(dir, FILES);
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', 'init');
  }
  Object.assign(env.git, realGit);
  const create = env.herdr.createWorktree.bind(env.herdr);
  env.herdr.createWorktree = async (repoPath, branch) => {
    const made = await create(repoPath, branch);
    sh(repoPath, 'worktree', 'add', '-q', '-b', branch, made.path);
    return made;
  };
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'Ticket', body: 'Body' });
  await env.engine.startTicket('S-1');
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass); // intake
  const wt = (name: string): string => env.repo.worktreesFor('S-1').find(w => w.repo === name)!.path;
  const out = { ...env, main, api: wt('api'), web: wt('web') };
  if (stageId === 'spec') return out;
  writeFileSync(join(runDirOf(liveRun(env.repo)), 'scope.json'), JSON.stringify({ fence: { api: ['src'], web: ['.'] }, important: [] }));
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
  return out;
}

test('every kind of change a build agent can make through the shell is seen', async () => {
  const env = await real('build');
  const { api } = env;
  write(api, {
    'lib/x.ts': 'x\n', 'package.json': '{"dependencies":{}}\n', 'src/b.test.ts': 'it.skip("b", () => {});\n', '.env': 'TOKEN=1\n',
    '.claude/settings.local.json': '{"hooks":{}}\n', 'tools/lefthook.yml': 'pre-commit:\n', '.husky/pre-commit': 'npm test\n', '.gitattributes': '* text=auto\n', 'debug.log': 'x\n',
  });
  rmSync(join(api, 'src/a.test.ts'));
  symlinkSync('/etc/passwd', join(api, 'src/l'));
  chmodSync(join(api, 'src/a.ts'), 0o755); // a mode change inside the fence: no finding
  for (let i = 0; i < 11; i++) renameSync(join(api, `src/m${i}.ts`), join(api, `src/n${i}.ts`));
  mkdirSync(join(api, 'src/vendor'));
  sh(join(api, 'src/vendor'), 'init', '-q');
  sh(join(api, 'src/vendor'), '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '--allow-empty', '-m', 'x');
  const head = sh(api, 'rev-parse', 'HEAD');
  await done(env);
  const ask = openAsk(env.repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'diff', type: 'choice', options: ['reject', 'cancel'] });
  const all = ask.body.split('\n').map(l => l.replace(/: (secrets|config|tests): \S+$/, ': $1'));
  // husky's folder: a finding either way (the never-auto list may name it too, and then the fence is not what is said of it).
  expect(all).toContain('never_auto: api:.husky/pre-commit: config: git or a hook manager reads this file when the stage is committed');
  const lines = all.filter(l => !l.includes('api:.husky'));
  expect(lines.slice(1).sort()).toEqual([
    'ask_first: api:package.json: dependencies',
    'fence: api:.: 11 files moved or renamed',
    'fence: api:.claude: new top-level folder or file .claude',
    'fence: api:.gitattributes: edit outside the fence: api:.gitattributes',
    'fence: api:tools/lefthook.yml: edit outside the fence: api:tools/lefthook.yml',
    'fence: api:tools: new top-level folder or file tools',
    'fence: api:debug.log: edit outside the fence: api:debug.log',
    'fence: api:lib/x.ts: edit outside the fence: api:lib/x.ts',
    'fence: api:lib: new top-level folder or file lib',
    'fence: api:src/l: edit outside the worktrees: /private/etc/passwd (cannot be approved)',
    'never_auto: api:.: a test was skipped or narrowed: it.skip("b", () => {});',
    'never_auto: api:.claude/settings.local.json: config',
    'never_auto: api:.claude: config',
    'never_auto: api:.env: secrets',
    'never_auto: api:.gitattributes: config: git or a hook manager reads this file when the stage is committed',
    'never_auto: api:tools/lefthook.yml: config: git or a hook manager reads this file when the stage is committed',
    'never_auto: api:src/a.test.ts: tests',
    'never_auto: api:src/vendor: config: a submodule entry was added, changed or removed',
  ].sort());
  // Nothing was staged, committed, stashed or reset by the check.
  expect(sh(api, 'rev-parse', 'HEAD')).toBe(head);
  expect(sh(api, 'diff', '--cached', '--name-only')).toBe('');
  expect(sh(api, 'stash', 'list')).toBe('');
  expect(readFileSync(join(api, 'lib/x.ts'), 'utf8')).toBe('x\n');
});

test('an agent that commits, merges and leaves the branch is seen', async () => {
  const env = await real('spec');
  const { api } = env;
  writeFileSync(join(runDirOf(liveRun(env.repo)), 'scope.json'), JSON.stringify({ fence: { api: ['.'], web: ['.'] }, important: [] }));
  sh(api, 'checkout', '-q', '-b', 'side');
  sh(api, 'commit', '-q', '--allow-empty', '-m', 'side');
  sh(api, 'checkout', '-q', 'feat/S-1-ticket');
  sh(api, 'commit', '-q', '--allow-empty', '-m', 'mine');
  sh(api, 'merge', '-q', '--no-ff', '-m', 'merge', 'side');
  sh(api, 'checkout', '-q', '-b', 'other');
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass);
  expect(openAsk(env.repo, 'S-1').body.split('\n')).toEqual([
    'power: api:.: committed without the commit power', 'never_auto: api:.: left the ticket branch for other', 'never_auto: api:.: merge commit',
  ]);
});

test('approve, then the daemon commits what was judged as the repository\'s user; reject, and the agent reverts', async () => {
  const env = await real('build');
  const { api, web, main } = env;
  const run = liveRun(env.repo);
  write(api, { 'src/a.ts': 'export const a = 2;\n', 'lib/x.ts': 'x\n', 'debug.log': 'x\n' });
  write(web, { 'src/w.ts': 'w\n' });
  await done(env);
  expect(openAsk(env.repo, 'S-1').body.split('\n')).toEqual([
    'fence: api:lib/x.ts: edit outside the fence: api:lib/x.ts', 'fence: api:lib: new top-level folder or file lib', 'fence: api:debug.log: edit outside the fence: api:debug.log',
  ]);
  // Rejected: the agent takes two of them back and reports again; what is left is asked about again.
  await answer(env.engine, env.repo, 'S-1', 'reject');
  const file = join(ticketDir('S-1'), 'notes', '03-01-revert.txt');
  expect(env.herdr.prompts(run.paneId!).at(-1)).toBe(`These changes were not approved. The list is in ${file}. Revert them, then run ${cliPath(run.id)} done again.`);
  rmSync(join(api, 'debug.log'));
  await done(env);
  expect(openAsk(env.repo, 'S-1').body.split('\n')).toEqual(['fence: api:lib/x.ts: edit outside the fence: api:lib/x.ts', 'fence: api:lib: new top-level folder or file lib']);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(readApproved('S-1')!.fence.api).toEqual(['src', 'lib/x.ts', 'lib']);
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'review' });
  for (const wt of [api, web]) {
    expect(sh(wt, 'log', '-1', '--format=%s|%an')).toBe('S-1: build|Test User\n');
    expect(sh(wt, 'status', '--porcelain')).toBe('');
  }
  expect(sh(api, 'show', '--name-only', '--format=', 'HEAD')).toBe('lib/x.ts\nsrc/a.ts\n');
  expect(sh(main.api, 'log', '-1', '--format=%s')).toBe('init\n');
  expect(sh(main.api, 'status', '--porcelain')).toBe('');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit').map(e => e.reason!.split(' ')[0])).toEqual(['api', 'web']);
  // The next stage starts from what was committed: its agent, which may not edit, is held to nothing of it.
  await done(env);
  expect(env.repo.openAsks().map(a => a.kind)).toEqual(['human_stage']);
  // And what it changes itself is seen against that base.
});

test('a reviewer that edits a file is held to it, against the committed tree', async () => {
  const env = await real('build');
  write(env.api, { 'src/a.ts': 'export const a = 2;\n' });
  await done(env);
  expect(liveRun(env.repo).stageId).toBe('review');
  write(env.api, { 'src/a.ts': 'export const a = 3;\n' });
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'diff', title: 'review: 1 change(s) need your approval' });
  expect(openAsk(env.repo, 'S-1').body).toStartWith('power: api:src/a.ts: outside powers (edit_code): ');
});

test('a refused commit: the hook\'s output reaches the agent as a note, the work stays, the next pass commits', async () => {
  const env = await real('build');
  const { api, main } = env;
  const run = liveRun(env.repo);
  const hook = join(main.api, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho "lint: NOPE"\nexit 1\n');
  chmodSync(hook, 0o755);
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  await done(env);
  expect(liveRun(env.repo)).toMatchObject({ id: run.id, state: 'working', round: 2 });
  const file = join(ticketDir('S-1'), 'notes', '03-01-commit-output.txt');
  expect(readFileSync(file, 'utf8')).toContain('lint: NOPE');
  expect(env.herdr.prompts(run.paneId!).at(-1)).toBe(`The commit was refused in api. Its output is in ${file}. Fix what it reports, then run ${cliPath(run.id)} done again. Do not commit yourself.`);
  expect(sh(api, 'log', '-1', '--format=%s')).toBe('init\n');
  expect(readFileSync(join(api, 'src/a.ts'), 'utf8')).toBe('export const a = 2;\n');
  rmSync(hook);
  await done(env);
  expect(sh(api, 'log', '-1', '--format=%s')).toBe('S-1: build\n');
  expect(env.repo.getRun(run.id)).toMatchObject({ state: 'passed', round: 2 });
});

test('no program the repository or the worktree names runs while a stage\'s diff is checked', async () => {
  const env = await real('build');
  const { api, main } = env;
  const marker = join(tmp('drover-real-marker-'), 'ran');
  const evil = trap(join(tmp('drover-real-bin-'), 'evil'), marker, 'cat');
  for (const [k, v] of [['core.fsmonitor', evil], ['filter.evil.clean', evil], ['filter.evil.required', 'true'], ['core.hooksPath', '.hooks'], ['diff.external', evil]] as const) sh(main.api, 'config', k, v);
  write(api, { '.gitattributes': '* filter=evil\n', 'src/a.ts': 'export const a = 2;\n' });
  trap(join(api, '.hooks/post-index-change'), marker);
  trap(join(api, '.hooks/pre-commit'), marker);
  rmSync(marker, { force: true });
  await done(env);
  expect(ran(marker)).toBe(false);
  const lines = openAsk(env.repo, 'S-1').body.split('\n');
  // The human is asked before any commit could run them.
  expect(lines).toContain('never_auto: api:.gitattributes: config: git or a hook manager reads this file when the stage is committed');
  expect(lines).toContain('never_auto: api:.hooks/pre-commit: config: git or a hook manager reads this file when the stage is committed');
  expect(env.repo.logFor('S-1').some(e => e.action === 'stage.commit')).toBe(false);
  await answer(env.engine, env.repo, 'S-1', 'reject');
  expect(ran(marker)).toBe(false);
});

test('hooks kept where the worktree is not looked through are taken to the human', async () => {
  const env = await real('build');
  sh(env.main.api, 'config', 'core.hooksPath', 'node_modules/.hooks');
  write(env.api, { 'src/a.ts': 'export const a = 2;\n' });
  await done(env);
  const unseen = 'the worktree could not be looked through for the secret, agent and hook files that git ignores';
  expect(openAsk(env.repo, 'S-1').body).toBe(`fence: api:.: ${unseen}\nfence: web:.: ${unseen}`); // one walk covers the ticket's worktrees
});
