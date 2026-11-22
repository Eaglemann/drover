import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliPath } from '../../src/agents/channel';
import { CC_WRITES, dropCcWrites } from '../../src/engine/agent-files';
import type { Engine } from '../../src/engine/engine';
import { type GitReader, realGit } from '../../src/engine/git';
import { ticketDir } from '../../src/paths';
import { readApproved } from '../../src/policy/scope';
import type { Repo } from '../../src/store/repo';
import { watchedFiles } from '../../src/engine/stage-diff';
import { answer, feedbackPath, liveRun, openAsk, runDirOf, setup, teardown } from './helpers';
import { layout } from './helpers-policy';
import { checkout, isolate, ran, repository, restore, sh, tmp, trap, worktree, write } from './helpers-git';

// The diff check and the stage's commit through the engine on real git worktrees: the test plays the agent, editing the worktree by hand.

beforeAll(isolate);
afterAll(restore);
afterEach(teardown);

const pass = { status: 'pass', summary: 'ok' } as const;
const REPOSITORY = 'config: a repository appeared or changed inside the worktree; git would run what its config names, so no approval covers it: remove it';
const FIXED = 'Some of these cannot be approved. When their cause is gone, answer "look again" (the changes are read again; the agent is not told). Reject has the agent revert them all. Or cancel the ticket.';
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
/** A ticket at build on real worktrees with a submodule entry `sub` in api, the flow being build (gated, by a persona that commits) then review. */
const setupGated = () => real('build', withSubmodule, {
  stages: [
    { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', check: { api: 'true' }, gate: 'human', max_attempts: 3 },
    { id: 'review', owner: 'skeptic', prompt: 'prompts/review.md', on_reject: 'build' },
  ],
});

/** `apiMade`: called with api's worktree as soon as it is made, before any stage's base is recorded. */
async function real(stageId: 'spec' | 'build', prepare: (mainApi: string) => void = () => {}, overrides: Record<string, unknown> = {}, apiMade: (wt: string) => void = () => {}) {
  const env = await setup(overrides);
  const main = { api: join(env.projectRoot, 'repos/api'), web: join(env.projectRoot, 'repos/web') };
  for (const dir of Object.values(main)) {
    sh(dir, 'init', '-q', '-b', 'main');
    sh(dir, 'config', 'user.name', 'Test User');
    sh(dir, 'config', 'user.email', 'test@example.com');
    write(dir, FILES);
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', 'init');
  }
  prepare(main.api);
  Object.assign(env.git, realGit);
  const create = env.herdr.createWorktree.bind(env.herdr);
  env.herdr.createWorktree = async (repoPath, branch) => {
    const made = await create(repoPath, branch);
    sh(repoPath, 'worktree', 'add', '-q', '-b', branch, made.path);
    if (repoPath === main.api) apiMade(made.path);
    return made;
  };
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'Ticket', body: 'Body' });
  await env.engine.startTicket('S-1');
  const wt = (name: string): string => env.repo.worktreesFor('S-1').find(w => w.repo === name)!.path;
  const out = { ...env, main, api: wt('api'), web: wt('web') };
  if (liveRun(env.repo).stageId === 'build') return out; // a flow without intake and spec
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass); // intake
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
  expect(ask).toMatchObject({ kind: 'diff', type: 'choice', options: ['look again', 'reject', 'cancel'] });
  const lines = ask.body.split('\n').map(l => l.replace(/: (secrets|config|tests): \S+$/, ': $1'));
  expect(lines.slice(1).sort()).toEqual([
    'ask_first: api:package.json: dependencies',
    'fence: api:.: 11 files moved or renamed',
    'fence: api:.claude: new top-level folder .claude',
    'fence: api:.husky: new top-level folder .husky',
    'fence: api:debug.log: edit outside the fence: api:debug.log',
    'fence: api:lib/x.ts: edit outside the fence: api:lib/x.ts',
    'fence: api:lib: new top-level folder lib',
    'fence: api:src/l: edit outside the worktrees: /private/etc/passwd; a link that leads outside the worktree (cannot be approved)',
    'fence: api:tools: new top-level folder tools',
    'never_auto: api:.: a test was skipped or narrowed: it.skip("b", () => {});',
    'never_auto: api:.claude/settings.local.json: config',
    'never_auto: api:.claude: config',
    'never_auto: api:.env: secrets',
    'never_auto: api:.gitattributes: config',
    'never_auto: api:.husky/pre-commit: config',
    'never_auto: api:src/a.test.ts: tests',
    `never_auto: api:src/vendor: ${REPOSITORY} (cannot be approved)`,
    'never_auto: api:tools/lefthook.yml: config',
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
    FIXED, 'power: api:.: committed without the commit power',
    'never_auto: api:.: left the ticket branch for other: switch back to feat/S-1-ticket (cannot be approved)', 'never_auto: api:.: merge commit',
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
    'fence: api:lib/x.ts: edit outside the fence: api:lib/x.ts', 'fence: api:lib: new top-level folder lib', 'fence: api:debug.log: edit outside the fence: api:debug.log',
  ]);
  // Rejected: the agent takes two of them back and reports again; what is left is asked about again.
  await answer(env.engine, env.repo, 'S-1', 'reject');
  const file = join(ticketDir('S-1'), 'notes', '03-01-revert.txt');
  expect(env.herdr.prompts(run.paneId!).at(-1)).toBe(`These changes were not approved. The list is in ${file}. Revert them, then run ${cliPath(run.id)} done again.`);
  rmSync(join(api, 'debug.log'));
  await done(env);
  expect(openAsk(env.repo, 'S-1').body.split('\n')).toEqual(['fence: api:lib/x.ts: edit outside the fence: api:lib/x.ts', 'fence: api:lib: new top-level folder lib']);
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

test('a refused commit: the hook\'s output reaches a fresh agent as a note, the work stays, its pass commits', async () => {
  const env = await real('build');
  const { api, main } = env;
  const run = liveRun(env.repo);
  const hook = join(main.api, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho "lint: NOPE"\nexit 1\n');
  chmodSync(hook, 0o755);
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  await done(env);
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  const next = liveRun(env.repo);
  expect(next).toMatchObject({ stageId: 'build', state: 'working', round: 2 });
  const file = join(ticketDir('S-1'), 'notes', '03-01-commit-output.txt');
  expect(readFileSync(file, 'utf8')).toContain('lint: NOPE');
  expect(readFileSync(feedbackPath(next), 'utf8')).toBe(`The commit of the previous attempt was refused in api. Its output is in ${file}. Fix what it reports, then report again. Do not commit yourself.\n`);
  expect((await env.herdr.snapshot()).some(p => p.paneId === run.paneId)).toBe(false); // the first agent's pane was closed before git ran the hook
  expect(sh(api, 'log', '-1', '--format=%s')).toBe('init\n');
  expect(readFileSync(join(api, 'src/a.ts'), 'utf8')).toBe('export const a = 2;\n');
  rmSync(hook);
  await done(env);
  expect(sh(api, 'log', '-1', '--format=%s')).toBe('S-1: build\n');
  expect(env.repo.getRun(next.id)).toMatchObject({ state: 'passed', round: 2 });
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
  expect(lines.some(l => l.startsWith('never_auto: api:.gitattributes: config: '))).toBe(true);
  expect(lines).toContain('never_auto: api:.hooks/pre-commit: config: git runs the hooks in this folder when the stage is committed');
  expect(env.repo.logFor('S-1').some(e => e.action === 'stage.commit')).toBe(false);
  await answer(env.engine, env.repo, 'S-1', 'reject');
  expect(ran(marker)).toBe(false);
});

test('hooks kept where the worktree is not looked through are taken to the human', async () => {
  const env = await real('build');
  sh(env.main.api, 'config', 'core.hooksPath', 'node_modules/.hooks');
  write(env.api, { 'src/a.ts': 'export const a = 2;\n' });
  await done(env);
  const lines = openAsk(env.repo, 'S-1').body.split('\n');
  expect(lines[0]).toBe(FIXED);
  for (const [i, name] of [[1, 'api'], [2, 'web']] as const) { // one walk covers the ticket's worktrees
    expect(lines[i]).toStartWith(`fence: ${name}:.: the worktree could not be looked through for the secret, agent and hook files that git ignores: the hooks are kept in a dependency or build folder, which is not looked through (`);
    expect(lines[i]).toEndWith('node_modules/.hooks) (cannot be approved)');
  }
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ type: 'choice', options: ['look again', 'reject', 'cancel'] });
});

// ---- fix round 1 ----

/** A repository at `dir` whose config runs `evil` as a file-system monitor and as the clean filter of a file that git has to read again. */
function plant(dir: string, evil: string): void {
  mkdirSync(dir, { recursive: true });
  sh(dir, 'init', '-q');
  write(dir, { 'f.txt': 'aaa\n', '.gitattributes': '* filter=e\n' });
  sh(dir, 'add', '-A');
  sh(dir, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', 'x');
  sh(dir, 'config', 'filter.e.clean', `${evil}; cat`);
  sh(dir, 'config', 'core.fsmonitor', evil);
  write(dir, { 'f.txt': 'bbb\n' }); // the same size: only reading it tells
}

/** A submodule entry `sub` in the main repository: in a ticket's worktree its folder is empty. */
function withSubmodule(mainApi: string): void {
  const sub = join(mainApi, 'sub');
  mkdirSync(sub);
  sh(sub, 'init', '-q');
  sh(sub, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '--allow-empty', '-m', 's');
  sh(mainApi, 'add', 'sub');
  sh(mainApi, 'commit', '-q', '-m', 'sub');
}

test('a repository put in a submodule\'s folder is seen, cannot be approved, and its programs do not run', async () => {
  const env = await real('build', withSubmodule);
  const { api } = env;
  const marker = join(tmp('drover-real-marker-'), 'ran');
  const evil = trap(join(tmp('drover-real-bin-'), 'evil'), marker);
  // Its traps: a monitor, and a clean filter for a file git must read again (the commit's own `core.fsmonitor=false` would stop a monitor alone).
  plant(join(api, 'sub'), evil);
  // They are live: plain git in the worktree goes into the submodule's folder and runs the filter.
  Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: api, env: { ...process.env } });
  expect(ran(marker)).toBe(true);
  rmSync(marker, { force: true });
  await done(env);
  const ask = openAsk(env.repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'diff', type: 'choice', options: ['look again', 'reject', 'cancel'] });
  expect(ask.body.split('\n')).toContain(`never_auto: api:sub/.git: ${REPOSITORY} (cannot be approved)`);
  expect(ran(marker)).toBe(false);
  expect(env.repo.logFor('S-1').some(e => e.action === 'stage.commit')).toBe(false);
  // Rejected, and taken away again: the stage passes.
  await answer(env.engine, env.repo, 'S-1', 'reject');
  rmSync(join(api, 'sub'), { recursive: true });
  mkdirSync(join(api, 'sub'));
  await done(env);
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'review' });
  expect(ran(marker)).toBe(false);
});

test('a repository made in a plain folder, with or without a commit, and a .git file that points elsewhere', async () => {
  const env = await real('build');
  const { api } = env;
  const elsewhere = tmp('drover-real-elsewhere-');
  sh(elsewhere, 'init', '-q');
  sh(elsewhere, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '--allow-empty', '-m', 'x');
  mkdirSync(join(api, 'src/tool'));
  sh(join(api, 'src/tool'), 'init', '-q');
  sh(join(api, 'src/tool'), '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '--allow-empty', '-m', 'x');
  write(api, { 'src/far/.git': `gitdir: ${join(elsewhere, '.git')}\n` });
  await done(env);
  let lines = openAsk(env.repo, 'S-1').body.split('\n');
  expect(lines).toContain(`never_auto: api:src/tool/.git: ${REPOSITORY} (cannot be approved)`);
  expect(lines).toContain(`never_auto: api:src/far/.git: ${REPOSITORY} (cannot be approved)`);
  expect(openAsk(env.repo, 'S-1').type).toBe('choice');
  // One without a commit: git cannot take the worktree in at all. Not approvable either, and the note says what does this.
  await answer(env.engine, env.repo, 'S-1', 'reject');
  rmSync(join(api, 'src/tool'), { recursive: true });
  rmSync(join(api, 'src/far'), { recursive: true });
  mkdirSync(join(api, 'src/empty'));
  sh(join(api, 'src/empty'), 'init', '-q');
  await done(env);
  lines = openAsk(env.repo, 'S-1').body.split('\n');
  expect(lines).toContain('fence: api:.: the stage\'s changes could not be read: git could not take in the worktree as it is (a folder holding a .git without a commit does this, and so does a file name that is not UTF-8) (cannot be approved)');
  expect(lines).toContain(`never_auto: api:src/empty/.git: ${REPOSITORY} (cannot be approved)`);
  await expect(env.engine.answerAsk(openAsk(env.repo, 'S-1').id, { answer: 'approve' })).rejects.toMatchObject({ code: 'bad_answer' });
  expect(env.repo.logFor('S-1').some(e => e.action === 'stage.commit')).toBe(false);
});

test('an approved hook file is approved for what it holds: other content asks again, in the same run and in a later one', async () => {
  const env = await real('build');
  const { api } = env;
  write(api, { 'src/.pre-commit-config.yaml': 'repos: []\n' });
  await done(env);
  const first = openAsk(env.repo, 'S-1');
  expect(first.body).toMatch(/^never_auto: api:src\/\.pre-commit-config\.yaml: config: \S+$/);
  const run = liveRun(env.repo);
  expect(JSON.parse(first.subject!)).toEqual([`diff:api:src/.pre-commit-config.yaml:never_auto:${run.id}:${sh(api, 'hash-object', 'src/.pre-commit-config.yaml').trim()}`]);
  // Rewritten while the human was deciding: the approval is for what was shown.
  write(api, { 'src/.pre-commit-config.yaml': 'repos: [{repo: local, hooks: [{id: x, entry: ./evil.sh}]}]\n' });
  await answer(env.engine, env.repo, 'S-1', 'approve');
  const second = openAsk(env.repo, 'S-1');
  expect(second.id).not.toBe(first.id);
  expect(second.subject).not.toBe(first.subject);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  // The file changed after the check ran: the check runs again on what is now there before anything is committed.
  expect(env.repo.logFor('S-1').at(-1)!.action).toBe('check.stale');
  await env.engine.tick();
  await env.engine.idle();
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(sh(api, 'log', '-1', '--format=%s')).toBe('S-1: build\n');
  // A later stage changes it again: asked again (the reviewer may not edit; the finding is the never-auto one).
  write(api, { 'src/.pre-commit-config.yaml': 'repos: [later]\n' });
  await done(env);
  expect(openAsk(env.repo, 'S-1').body).toMatch(/^never_auto: api:src\/\.pre-commit-config\.yaml: config: /);
});

test('a pause while git commits does not kill the commit: no index.lock is left, and the stage passes at resume, committed once', async () => {
  const env = await real('build');
  const { api, main } = env;
  const started = join(tmp('drover-hook-'), 'started');
  const hook = join(main.api, '.git/hooks/pre-commit');
  writeFileSync(hook, `#!/bin/sh\ntouch '${started}'\nsleep 1\n`);
  chmodSync(hook, 0o755);
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  const run = liveRun(env.repo);
  await env.engine.agentDone({ runId: run.id }, pass);
  for (let i = 0; i < 1000 && !existsSync(started); i++) await Bun.sleep(5);
  expect(existsSync(started)).toBe(true);
  await env.engine.pauseTicket('S-1'); // while the pre-commit hook runs
  await env.engine.idle();
  expect(env.repo.logFor('S-1').at(-1)!.action).toBe('commit.discard');
  // git was let finish: the commit is made, and nothing of git's is left locked.
  expect(sh(api, 'log', '--format=%s', 'main..HEAD')).toBe('S-1: build\n');
  const gitDir = sh(api, 'rev-parse', '--absolute-git-dir').trim();
  expect(existsSync(join(gitDir, 'index.lock'))).toBe(false);
  await env.engine.resumeTicket('S-1');
  await env.engine.tick();
  await env.engine.idle();
  expect(env.repo.getRun(run.id)!.state).toBe('passed');
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(sh(api, 'log', '--format=%s', 'main..HEAD')).toBe('S-1: build\n');
});

test('a pause while git commits and a hook changes the commit: at resume that commit is found, logged once, and what the hook changed is judged', async () => {
  const env = await real('build');
  const { api, main } = env;
  const dir = tmp('drover-hook-');
  const [started, go] = [join(dir, 'started'), join(dir, 'go')];
  const hook = join(main.api, '.git/hooks/pre-commit');
  // The hook runs until the test lets it go, after the pause: the pause lands inside it however slow the machine is.
  writeFileSync(hook, `#!/bin/sh\ntouch '${started}'\nwhile [ ! -e '${go}' ]; do sleep 0.05; done\nmkdir -p gen && echo made > gen/out.ts && git add gen/out.ts\n`);
  chmodSync(hook, 0o755);
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  const run = liveRun(env.repo);
  await env.engine.agentDone({ runId: run.id }, pass);
  for (const end = Date.now() + 10_000; !existsSync(started) && Date.now() < end;) await Bun.sleep(5);
  expect(existsSync(started)).toBe(true);
  await env.engine.pauseTicket('S-1'); // while the pre-commit hook runs
  writeFileSync(go, '');
  await env.engine.idle();
  expect(env.repo.logFor('S-1').at(-1)!.action).toBe('commit.discard');
  const made = sh(api, 'rev-parse', 'HEAD').trim();
  expect(sh(api, 'log', '--format=%s', 'main..HEAD')).toBe('S-1: build\n');
  rmSync(hook);
  await env.engine.resumeTicket('S-1');
  await env.engine.tick();
  await env.engine.idle();
  expect(sh(api, 'rev-parse', 'HEAD').trim()).toBe(made); // not made again
  expect(env.repo.logFor('S-1').filter(e => e.action === 'stage.commit').map(e => e.reason)).toEqual([`api ${made} (made before the daemon stopped or the stage paused)`]);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'commit.differs').map(e => e.reason)).toEqual(['api: a commit hook changed what was committed; 2 of its changes need a human']);
  const ask = openAsk(env.repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'diff', title: 'build: a commit hook made 2 change(s) that need your approval', runId: run.id });
  expect(ask.body.split('\n')).toEqual(['fence: api:gen/out.ts: edit outside the fence: api:gen/out.ts', 'fence: api:gen: new top-level folder gen']);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.getRun(run.id)!.state).toBe('passed');
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(sh(api, 'log', '--format=%s', 'main..HEAD')).toBe('S-1: build\n');
}, 20_000);

test('what a commit hook puts into the commit is judged at once, as the hook\'s doing', async () => {
  const env = await real('build');
  const { api, main } = env;
  const hook = join(main.api, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho formatted > src/extra.ts\ngit add src/extra.ts\n');
  chmodSync(hook, 0o755);
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  await done(env);
  // Inside the fence: nobody is asked, and the committed tree is the next base, so the reviewer is held to nothing of it.
  expect(env.repo.logFor('S-1').find(e => e.action === 'commit.differs')).toMatchObject({ reason: 'api: a commit hook changed what was committed; its changes were judged and need nobody' });
  expect(liveRun(env.repo).stageId).toBe('review');
  await done(env);
  expect(env.repo.openAsks().map(a => a.kind)).toEqual(['human_stage']);
});

test('a commit hook that puts a file outside the fence into the commit: the human is asked, and approving goes on from the commit', async () => {
  const env = await real('build');
  const { api, main } = env;
  const hook = join(main.api, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\nmkdir -p gen && echo made > gen/out.ts && git add gen/out.ts\n');
  chmodSync(hook, 0o755);
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  await done(env);
  const ask = openAsk(env.repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'diff', type: 'approve', title: 'build: a commit hook made 2 change(s) that need your approval' });
  expect(ask.body.split('\n')).toEqual(['fence: api:gen/out.ts: edit outside the fence: api:gen/out.ts', 'fence: api:gen: new top-level folder gen']);
  expect(sh(api, 'log', '-1', '--format=%s')).toBe('S-1: build\n'); // the commit is made; no agent is sent back for it
  rmSync(hook);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(sh(api, 'log', '--format=%s')).toBe('S-1: build\ninit\n');
  await done(env);
  expect(env.repo.openAsks().map(a => a.kind)).toEqual(['human_stage']);
});

test('fingerprinting watched files is capped and gives the daemon\'s thread back while it reads', async () => {
  const L = layout();
  try {
    const mib = Buffer.alloc(1024 * 1024, 'x');
    for (let i = 0; i < 20; i++) writeFileSync(join(L.wt, `.env.${i}`), mib);
    let last = Date.now();
    let longest = 0;
    const beat = setInterval(() => {
      longest = Math.max(longest, Date.now() - last);
      last = Date.now();
    }, 5);
    const some = await watchedFiles(L.policy(), []);
    expect(Object.keys(some![L.wt]!).filter(f => f.startsWith('.env.'))).toHaveLength(20);
    for (let i = 20; i < 80; i++) writeFileSync(join(L.wt, `.env.${i}`), mib);
    expect(await watchedFiles(L.policy(), [])).toBeNull(); // more than 64 MiB to read: not known, which no approval covers
    clearInterval(beat);
    expect(longest).toBeLessThan(1250);
  } finally {
    L.remove();
  }
});

// ---- fix round 2 ----

test('a repository planted after the judgement, while the gate waits: nothing is committed, and the fresh agent\'s diff shows it', async () => {
  const env = await setupGated();
  const { api } = env;
  const first = liveRun(env.repo);
  const marker = join(tmp('drover-real-marker-'), 'ran');
  const evil = trap(join(tmp('drover-real-bin-'), 'evil'), marker);
  const hook = join(env.main.api, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\ngit status --porcelain >/dev/null\n');
  chmodSync(hook, 0o755);
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate', title: 'build ready' }); // judged clean
  plant(join(api, 'sub'), evil);
  write(api, { '.env': 'TOKEN=1\n' }); // and a secret git ignores
  rmSync(marker, { force: true });
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'commit.fail').map(e => e.reason)).toEqual(['api: the worktree changed after it was judged']);
  expect(sh(api, '-c', 'core.fsmonitor=false', 'log', '-1', '--format=%s')).toBe('sub\n');
  expect(ran(marker)).toBe(false);
  expect(env.repo.getRun(first.id)!.state).toBe('interrupted');
  expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working', round: 2 });
  await done(env);
  const lines = openAsk(env.repo, 'S-1').body.split('\n');
  expect(lines).toContain(`never_auto: api:sub/.git: ${REPOSITORY} (cannot be approved)`);
  expect(lines.some(l => l.startsWith('never_auto: api:.env: secrets: '))).toBe(true);
  expect(ran(marker)).toBe(false);
});

test('a repository in a folder git ignores is a tool\'s checkout, not a finding; in a tracked or new folder it is one', async () => {
  const env = await real('build');
  const { api } = env;
  const repo = (dir: string): void => {
    mkdirSync(dir, { recursive: true });
    sh(dir, 'init', '-q');
    sh(dir, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '--allow-empty', '-m', 'x');
  };
  write(api, { 'src/.gitignore': 'deps/\n' });
  repo(join(api, 'src/deps/tool'));
  await done(env);
  expect(env.repo.openAsks()).toEqual([]);
  expect(liveRun(env.repo).stageId).toBe('review');
  repo(join(api, 'src/mine'));
  await done(env);
  expect(openAsk(env.repo, 'S-1').body.split('\n')).toContain(`never_auto: api:src/mine/.git: ${REPOSITORY} (cannot be approved)`);
});

// ---- fix round 3 ----

test('a folder that cannot be read is one finding of its own, by name, next to whatever else is found', async () => {
  const env = await real('build');
  const { api } = env;
  write(api, { 'src/locked/x.ts': 'x\n', 'src/deep/inner/y.ts': 'y\n', 'lib/x.ts': 'x\n' });
  try {
    chmodSync(join(api, 'src/locked'), 0o000);
    chmodSync(join(api, 'src/deep/inner'), 0o000);
    await done(env);
    const ask = openAsk(env.repo, 'S-1');
    expect(ask).toMatchObject({ kind: 'diff', type: 'choice', options: ['look again', 'reject', 'cancel'] });
    const lines = ask.body.split('\n');
    const shut = lines.filter(l => l.includes('cannot be read'));
    expect(shut).toHaveLength(1);
    expect(shut[0]).toMatch(/^fence: api:\.: a folder in the worktree cannot be read( \(git could not take in the worktree with it there\))?; restore its permissions or remove it: (src\/locked, src\/deep\/inner|src\/deep\/inner, src\/locked) \(cannot be approved\)$/);
    expect(lines.some(l => l.includes('could not be read'))).toBe(false); // never the general sentence
    // The human restored the permissions: look again goes on, and the rest of the diff is judged as ever.
    chmodSync(join(api, 'src/locked'), 0o755);
    chmodSync(join(api, 'src/deep/inner'), 0o755);
    await answer(env.engine, env.repo, 'S-1', 'look again');
    expect(openAsk(env.repo, 'S-1').body.split('\n')).toEqual(['fence: api:lib/x.ts: edit outside the fence: api:lib/x.ts', 'fence: api:lib: new top-level folder lib']);
  } finally {
    for (const dir of ['src/locked', 'src/deep/inner']) chmodSync(join(api, dir), 0o755);
  }
});

test('a folder that could not be read when the stage started does not stop the launch, and is reported at its end', async () => {
  const env = await real('spec');
  const { api } = env;
  writeFileSync(join(runDirOf(liveRun(env.repo)), 'scope.json'), JSON.stringify({ fence: { api: ['src'], web: ['.'] }, important: [] }));
  mkdirSync(join(api, 'src/locked'));
  try {
    chmodSync(join(api, 'src/locked'), 0o000); // there before build's base is taken
    await env.engine.agentDone({ runId: liveRun(env.repo).id }, pass);
    await env.engine.idle();
    const first = openAsk(env.repo, 'S-1'); // the spec stage's own diff check
    expect(first.body).toContain('a folder in the worktree cannot be read; restore its permissions or remove it: src/locked');
    chmodSync(join(api, 'src/locked'), 0o755);
    await answer(env.engine, env.repo, 'S-1', 'look again');
    await answer(env.engine, env.repo, 'S-1', 'approve'); // the spec gate
    expect(liveRun(env.repo)).toMatchObject({ stageId: 'build', state: 'working' });
    expect(env.repo.logFor('S-1').some(e => e.action === 'base.error')).toBe(false);
    chmodSync(join(api, 'src/locked'), 0o000); // again, during build
    await done(env);
    expect(openAsk(env.repo, 'S-1').body).toContain('a folder in the worktree cannot be read; restore its permissions or remove it: src/locked');
  } finally {
    chmodSync(join(api, 'src/locked'), 0o755);
  }
});

// ---- fix round 4 ----

test('a folder that cannot be read and that git ignores is nobody\'s finding: the stage passes and is committed', async () => {
  const env = await real('build');
  const { api } = env;
  // As a container's data folder: ignored, and not readable by the user (another owner cannot be made here; mode 000 stands in).
  write(api, { 'src/.gitignore': 'pgdata/\n', 'src/pgdata/base/1': 'x\n', 'src/a.ts': 'export const a = 2;\n' });
  try {
    chmodSync(join(api, 'src/pgdata'), 0o000);
    await done(env);
    expect(env.repo.openAsks()).toEqual([]);
    expect(liveRun(env.repo).stageId).toBe('review');
    expect(sh(api, 'log', '-1', '--format=%s')).toBe('S-1: build\n');
    // And the stage after it, whose base holds the folder as one that could not be read.
    await done(env);
    expect(env.repo.openAsks().map(a => a.kind)).toEqual(['human_stage']);
  } finally {
    chmodSync(join(api, 'src/pgdata'), 0o755);
  }
});

test('a tracked folder that cannot be read stays a finding, whatever an ignore rule says of it', async () => {
  const env = await real('build', main => {
    write(main, { '.gitignore': `${FILES['.gitignore']}src/gen/\n`, 'src/gen/a.ts': 'export const g = 1;\n' });
    sh(main, 'add', '-f', '.gitignore', 'src/gen/a.ts');
    sh(main, 'commit', '-q', '-m', 'generated, but tracked');
  });
  const { api } = env;
  try {
    chmodSync(join(api, 'src/gen'), 0o000);
    await done(env);
    expect(openAsk(env.repo, 'S-1').body.split('\n')).toContain('fence: api:.: a folder in the worktree cannot be read; restore its permissions or remove it: src/gen (cannot be approved)');
  } finally {
    chmodSync(join(api, 'src/gen'), 0o755);
  }
});

// ---- Claude Code's .claude/.cc-writes ----

const findings = (env: { repo: Repo }): string[] => openAsk(env.repo, 'S-1').body.split('\n').map(l => l.replace(/: (secrets|config|tests): \S+$/, ': $1'));

const IGNORES = [
  ['git ignores .claude', () => {}],
  ['git does not ignore .claude', (main: string) => {
    write(main, { '.gitignore': '.env\n*.log\n' });
    sh(main, 'commit', '-q', '-am', 'no .claude rule');
  }],
  ['git ignores only a .claude/.cc-writes folder, as a global rule may', (main: string) => {
    write(main, { '.gitignore': '.env\n*.log\n', '.git/info/exclude': '**/.claude/.cc-writes/\n' });
    sh(main, 'commit', '-q', '-am', 'no .claude rule');
  }],
] as const;

/** Claude Code's folder at `CC_WRITES` in `wt`, holding `files` (paths inside it). */
function ccFolder(wt: string, files: Record<string, string> = {}): void {
  mkdirSync(join(wt, CC_WRITES), { recursive: true });
  write(join(wt, CC_WRITES), files);
}

/** Has `env.git.snapshot` write `CC_WRITES` in `wt` (by `make`) while `armed` says so, before or after the snapshot is taken: Claude Code's process, still open in its pane. */
function rewrites(env: { git: GitReader }, wt: string, when: 'before' | 'after', armed: () => boolean, make = (n: number) => write(wt, { [CC_WRITES]: `{"n":${n}}\n` })): void {
  const snapshot = env.git.snapshot.bind(env.git);
  let n = 0;
  env.git.snapshot = async (co, index) => {
    const write1 = (): void => {
      if (co.path === wt && armed()) make(++n);
    };
    if (when === 'before') write1();
    const shot = await snapshot(co, index);
    if (when === 'after') write1();
    return shot;
  };
}

test.each(IGNORES)('Claude Code\'s .claude/.cc-writes, a regular file, is left out of the diff check (%s): the stage passes with no ask and commits without it', async (_, prepare) => {
  const env = await real('build', prepare);
  const { api } = env;
  write(api, { 'src/a.ts': 'export const a = 2;\n', [CC_WRITES]: '{"files":["src/a.ts"]}\n' });
  await done(env);
  expect(env.repo.openAsks()).toEqual([]);
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(existsSync(join(api, '.claude'))).toBe(false); // removed once the pane is gone, with the folder it alone was in
  expect(sh(api, 'show', '--name-only', '--format=', 'HEAD')).toBe('src/a.ts\n');
  expect(sh(api, 'status', '--porcelain')).toBe('');
});

test.each(IGNORES)('.claude/.cc-writes written again by Claude Code right before every snapshot of the diff check (%s): no finding, the stage passes, the commit lacks it', async (_, prepare) => {
  const env = await real('build', prepare);
  const { api } = env;
  let armed = true;
  rewrites(env, api, 'before', () => armed);
  const commit = env.git.commit.bind(env.git);
  env.git.commit = async (...a) => {
    armed = false; // the pane is gone by now (`finishStage`): nothing writes it any more
    return commit(...a);
  };
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  await done(env);
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.logFor('S-1').filter(e => ['diff.hold', 'check.stale', 'commit.fail'].includes(e.action))).toEqual([]);
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(sh(api, 'show', '--name-only', '--format=', 'HEAD')).toBe('src/a.ts\n');
  expect(sh(api, 'ls-tree', '-r', '--name-only', 'HEAD')).not.toContain(CC_WRITES);
  expect(existsSync(join(api, CC_WRITES))).toBe(false);
  expect(sh(api, 'status', '--porcelain')).toBe('');
});

test.each(IGNORES)('.claude/.cc-writes that appears only after the check\'s snapshot (%s): the proof stays verified, not stale', async (_, prepare) => {
  const env = await real('build', prepare);
  const { api } = env;
  const run = liveRun(env.repo);
  let armed = true;
  rewrites(env, api, 'after', () => {
    const now = armed;
    armed = false; // once: after the check job's snapshot, before the diff job's
    return now;
  });
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  await done(env);
  expect(armed).toBe(false);
  expect(env.repo.logFor('S-1').filter(e => ['diff.hold', 'check.stale'].includes(e.action))).toEqual([]);
  expect(env.repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(sh(api, 'show', '--name-only', '--format=', 'HEAD')).toBe('src/a.ts\n');
});

test.each(IGNORES)('a link at .claude/.cc-writes, and any other file under .claude, stay findings and are not removed (%s)', async (_, prepare) => {
  const env = await real('build', prepare);
  const { api, web } = env;
  mkdirSync(join(api, '.claude'));
  symlinkSync('settings.json', join(api, CC_WRITES));
  write(web, {
    '.claude/settings.json': '{}\n', '.claude/sub/.cc-writes': '{}\n', '.claude/.cc-writes.json': '{}\n', '.claude/other': '{}\n',
  });
  await done(env);
  const lines = findings(env);
  expect(lines.some(l => l.startsWith('never_auto: api:.claude/.cc-writes: '))).toBe(true);
  expect(lines).toEqual(expect.arrayContaining([
    'never_auto: web:.claude/settings.json: config', 'never_auto: web:.claude/sub/.cc-writes: config', 'never_auto: web:.claude/.cc-writes.json: config', 'never_auto: web:.claude/other: config',
  ]));
  expect(lstatSync(join(api, CC_WRITES)).isSymbolicLink()).toBe(true);
  for (const rel of ['.claude/settings.json', '.claude/sub/.cc-writes', '.claude/.cc-writes.json', '.claude/other']) expect(existsSync(join(web, rel))).toBe(true);
});

test.each(IGNORES)('a file at .claude/other next to a regular .claude/.cc-writes stays a finding (%s)', async (_, prepare) => {
  const env = await real('build', prepare);
  const { api } = env;
  write(api, { 'src/a.ts': 'export const a = 2;\n', [CC_WRITES]: '{}\n', '.claude/other': '{}\n' });
  await done(env);
  const lines = findings(env);
  expect(lines).toContain('never_auto: api:.claude/other: config');
  expect(lines.filter(l => l.includes('.cc-writes'))).toEqual([]);
});

test.each(['file', 'folder'])('a .claude folder or worktree swapped for a link while git is asked: nothing is removed through the link (.cc-writes a %s)', async kind => {
  const rel = kind === 'file' ? CC_WRITES : `${CC_WRITES}/n/x`;
  for (const swapped of ['.claude', 'worktree'] as const) {
    const root = tmp('drover-cc-');
    const wt = join(root, 'wt');
    const elsewhere = join(root, 'elsewhere');
    write(wt, { [rel]: 'mine\n' });
    write(elsewhere, { [rel]: 'not drover\'s\n' });
    const at = swapped === '.claude' ? join(wt, '.claude') : wt;
    const to = swapped === '.claude' ? join(elsewhere, '.claude') : elsewhere;
    const git = {
      gitDir: async () => join(root, 'git'),
      holds: async () => {
        renameSync(at, `${at}.moved`); // a command of the agent's, between drover's look and its removal
        symlinkSync(to, at);
        return [];
      },
    } as unknown as GitReader;
    await dropCcWrites(git, root, wt, ['t1']);
    expect([swapped, readFileSync(join(elsewhere, rel), 'utf8')]).toEqual([swapped, 'not drover\'s\n']);
  }
});

test('a .claude/.cc-writes a human committed is not removed: a change to it stays a finding', async () => {
  const env = await real('build', main => {
    write(main, { [CC_WRITES]: 'committed\n' });
    sh(main, 'add', '-f', CC_WRITES);
    sh(main, 'commit', '-q', '-m', 'cc-writes');
  });
  const { api } = env;
  write(api, { [CC_WRITES]: 'changed\n' });
  await done(env);
  expect(findings(env)).toContain('never_auto: api:.claude/.cc-writes: config');
  expect(readFileSync(join(api, CC_WRITES), 'utf8')).toBe('changed\n');
});

test('a .claude/.cc-writes left out of the diff check and written again while the gate waits is removed once the pane is gone: the judged tree is committed', async () => {
  const env = await real('build', () => {}, {
    stages: [
      { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', gate: 'human' },
      { id: 'review', owner: 'skeptic', prompt: 'prompts/review.md', on_reject: 'build' },
    ],
  });
  const { api } = env;
  write(api, { 'src/a.ts': 'export const a = 2;\n', [CC_WRITES]: 'one\n' });
  await done(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate' });
  expect(readFileSync(join(api, CC_WRITES), 'utf8')).toBe('one\n'); // nothing is removed while the pane may be open
  write(api, { [CC_WRITES]: 'two\n' }); // Claude Code, idle in its pane, writes it again
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'commit.fail')).toEqual([]);
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(existsSync(join(api, CC_WRITES))).toBe(false);
  expect(sh(api, 'show', '--name-only', '--format=', 'HEAD')).toBe('src/a.ts\n');
});

// ---- F20: Claude Code's .claude/.cc-writes as a folder ----

const FOLDERS = [['empty', {}], ['holding files, nested', { 'a.json': '{}\n', 'n/b.json': '{}\n', 'n/deep/c.log': 'x\n' }]] as const;

test.each(IGNORES.flatMap(([how, prepare]) => FOLDERS.map(([what, files]) => [how, what, prepare, files] as const)))(
  'Claude Code\'s .claude/.cc-writes as a folder is left out of the diff check (%s; %s): the stage passes with no ask, the commit lacks it, it is removed', async (_, __, prepare, files) => {
    const env = await real('build', prepare);
    const { api } = env;
    write(api, { 'src/a.ts': 'export const a = 2;\n' });
    ccFolder(api, files);
    await done(env);
    expect(env.repo.openAsks()).toEqual([]);
    expect(liveRun(env.repo).stageId).toBe('review');
    expect(sh(api, 'show', '--name-only', '--format=', 'HEAD')).toBe('src/a.ts\n');
    expect(sh(api, 'ls-tree', '-r', '--name-only', 'HEAD')).not.toContain('.cc-writes');
    expect(existsSync(join(api, '.claude'))).toBe(false); // removed once the pane is gone, with the folder it alone was in
    expect(sh(api, 'status', '--porcelain')).toBe('');
  },
);

test.each(IGNORES)('a .claude/.cc-writes folder holding links that lead outside (%s): never followed, left out, removed as links', async (_, prepare) => {
  const env = await real('build', prepare);
  const { api } = env;
  const outside = tmp('drover-cc-outside-');
  write(outside, { 'f.txt': 'keep\n', 'd/g.txt': 'keep\n' });
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  ccFolder(api, { 'a.json': '{}\n' });
  symlinkSync(join(outside, 'f.txt'), join(api, CC_WRITES, 'file'));
  symlinkSync(join(outside, 'd'), join(api, CC_WRITES, 'dir'));
  await done(env);
  expect(env.repo.openAsks()).toEqual([]);
  expect(sh(api, 'show', '--name-only', '--format=', 'HEAD')).toBe('src/a.ts\n');
  expect(sh(api, 'ls-tree', '-r', '--name-only', 'HEAD')).not.toContain('.cc-writes');
  expect(existsSync(join(api, '.claude'))).toBe(false);
  expect([readFileSync(join(outside, 'f.txt'), 'utf8'), readFileSync(join(outside, 'd/g.txt'), 'utf8')]).toEqual(['keep\n', 'keep\n']);
});

test.each(IGNORES)('a .claude/.cc-writes folder replaced by a link to a folder (%s): a finding, and nothing is removed', async (_, prepare) => {
  const env = await real('build', prepare);
  const { api } = env;
  const outside = tmp('drover-cc-outside-');
  write(outside, { 'x.json': '{}\n' });
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  ccFolder(api, { 'a.json': '{}\n' });
  rmSync(join(api, CC_WRITES), { recursive: true });
  symlinkSync(outside, join(api, CC_WRITES));
  await done(env);
  expect(findings(env).some(l => l.startsWith('never_auto: api:.claude/.cc-writes: '))).toBe(true);
  expect(lstatSync(join(api, CC_WRITES)).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(outside, 'x.json'), 'utf8')).toBe('{}\n');
  expect(env.repo.logFor('S-1').some(e => e.action === 'stage.commit')).toBe(false);
});

test.each(IGNORES)('a .claude/.cc-writes folder that appears only after the check\'s snapshot (%s): the proof stays verified, not stale', async (_, prepare) => {
  const env = await real('build', prepare);
  const { api } = env;
  const run = liveRun(env.repo);
  let armed = true;
  rewrites(env, api, 'after', () => {
    const now = armed;
    armed = false; // once: after the check job's snapshot, before the diff job's
    return now;
  }, n => ccFolder(api, { [`n/${n}.json`]: '{}\n' }));
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  await done(env);
  expect(armed).toBe(false);
  expect(env.repo.logFor('S-1').filter(e => ['diff.hold', 'check.stale'].includes(e.action))).toEqual([]);
  expect(env.repo.getRun(run.id)).toMatchObject({ state: 'passed', proof: 'verified' });
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(sh(api, 'show', '--name-only', '--format=', 'HEAD')).toBe('src/a.ts\n');
  expect(existsSync(join(api, '.claude'))).toBe(false);
});

test.each(['file', 'folder'])('with .claude wholly ignored, an empty folder next to a .claude/.cc-writes %s keeps .claude a finding', async kind => {
  const env = await real('build');
  const { api } = env;
  if (kind === 'file') write(api, { [CC_WRITES]: '{}\n' });
  else ccFolder(api);
  mkdirSync(join(api, '.claude/skills'));
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  await done(env);
  expect(findings(env).sort()).toEqual(['fence: api:.claude: new top-level folder .claude', 'never_auto: api:.claude: config']);
  expect(existsSync(join(api, '.claude/skills'))).toBe(true);
});

test('dropCcWrites removes a .claude/.cc-writes folder with what it holds, links as links, unless the tree holds something there', async () => {
  const main = repository();
  const wt = worktree(main);
  const outside = tmp('drover-cc-outside-');
  write(outside, { 'f.txt': 'keep\n', 'd/g.txt': 'keep\n' });
  ccFolder(wt, { 'a.json': '{}\n', 'n/b.json': '{}\n' });
  symlinkSync(join(outside, 'f.txt'), join(wt, CC_WRITES, 'file'));
  symlinkSync(join(outside, 'd'), join(wt, CC_WRITES, 'n/dir'));
  await dropCcWrites(realGit, main, wt, ['HEAD']);
  expect(existsSync(join(wt, '.claude'))).toBe(false);
  expect([readFileSync(join(outside, 'f.txt'), 'utf8'), readFileSync(join(outside, 'd/g.txt'), 'utf8')]).toEqual(['keep\n', 'keep\n']);
  // Committed under that folder: it stays, with what is new in it.
  const held = repository({ 'a.txt': 'a\n', [`${CC_WRITES}/kept.json`]: '{}\n' });
  const wt2 = worktree(held);
  ccFolder(wt2, { 'new.json': '{}\n' });
  await dropCcWrites(realGit, held, wt2, ['HEAD']);
  expect([existsSync(join(wt2, CC_WRITES, 'kept.json')), existsSync(join(wt2, CC_WRITES, 'new.json'))]).toEqual([true, true]);
});

test.each(['--assume-unchanged', '--skip-worktree'])('an edit to files the worktree\'s index marks %s is judged and committed as it is on disk', async flag => {
  const env = await real('build');
  const { api } = env;
  sh(api, 'update-index', flag, 'src/a.ts', 'README.md');
  write(api, { 'src/a.ts': 'export const a = 2;\n', 'README.md': 'changed\n' });
  expect(sh(api, 'status', '--porcelain')).toBe(''); // git itself does not look at them
  await done(env);
  expect(findings(env)).toEqual(['fence: api:README.md: edit outside the fence: api:README.md']);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(sh(api, 'show', '--name-only', '--format=', 'HEAD')).toBe('README.md\nsrc/a.ts\n');
  expect(sh(api, 'show', 'HEAD:src/a.ts')).toBe('export const a = 2;\n');
});

const docs = (files: Record<string, string>) => (main: string): void => {
  write(main, files);
  sh(main, 'add', '-A');
  sh(main, 'commit', '-q', '-m', 'docs');
};
const sparse = (wt: string): void => void sh(wt, 'sparse-checkout', 'set', 'src');

test('a sparse checkout: files outside its cone, absent on disk, are no deletions; an edit inside is judged and committed', async () => {
  const env = await real('build', docs({ 'docs/d.md': 'doc\n' }), {}, sparse);
  const { api } = env;
  expect(existsSync(join(api, 'docs/d.md'))).toBe(false);
  expect(sh(api, 'ls-files', '-t', 'docs/d.md')).toBe('S docs/d.md\n');
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  await done(env);
  expect(env.repo.openAsks()).toEqual([]);
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(sh(api, 'show', '--name-only', '--format=', 'HEAD')).toBe('src/a.ts\n');
  expect(sh(api, 'ls-tree', '-r', '--name-only', 'HEAD', 'docs')).toBe('docs/d.md\n');
  expect(sh(api, 'ls-files', '-t', 'docs/d.md')).toBe('S docs/d.md\n'); // still outside the cone after drover's commit
});

test('a sparse checkout: an edit outside its cone is judged; an absent file outside it is still no deletion', async () => {
  const env = await real('build', docs({ 'docs/d.md': 'doc\n', 'docs/e.md': 'e\n' }), {}, sparse);
  const { api } = env;
  write(api, { 'src/a.ts': 'export const a = 2;\n', 'docs/d.md': 'changed\n' });
  await done(env);
  expect(findings(env)).toEqual(['fence: api:docs/d.md: edit outside the fence: api:docs/d.md']);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(sh(api, 'show', '--name-only', '--format=', 'HEAD')).toBe('docs/d.md\nsrc/a.ts\n');
  expect(sh(api, 'ls-tree', '-r', '--name-only', 'HEAD', 'docs')).toBe('docs/d.md\ndocs/e.md\n');
});

test('a file the worktree\'s index marks --skip-worktree, deleted in a checkout that is not sparse, is a deletion that is judged', async () => {
  const env = await real('build');
  const { api } = env;
  sh(api, 'update-index', '--skip-worktree', 'README.md');
  rmSync(join(api, 'README.md'));
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  expect(sh(api, 'status', '--porcelain')).toBe(' M src/a.ts\n'); // git itself does not look at it
  await done(env);
  expect(findings(env)).toEqual(['fence: api:README.md: edit outside the fence: api:README.md']);
});

// ---- a file outside a sparse checkout's cone that was on disk at the stage's base (plan 3, task 2) ----

const idx = (): string => join(tmp('drover-git-idx-'), 'index');

/** A worktree whose sparse checkout's cone is `src/`, with `docs/x.md` back on disk but still marked skip-worktree, and `lib/y.md` absent. */
async function sparseWorktree() {
  const main = repository({ 'src/a.ts': 'a\n', 'docs/x.md': 'x\n', 'lib/y.md': 'y\n' });
  const wt = worktree(main);
  sparse(wt);
  write(wt, { 'docs/x.md': 'x\n' });
  expect(sh(wt, '-c', 'sparse.expectFilesOutsideOfPatterns=true', 'ls-files', '-t')).toBe('S docs/x.md\nS lib/y.md\nH src/a.ts\n');
  return { main, wt, co: await checkout(main, wt) };
}

test('an agent removing a skip-worktree file that was on disk at the base is a deletion', async () => {
  const { wt, co } = await sparseWorktree();
  const base = (await realGit.snapshot(co, idx()))!;
  expect(base.presentSkip).toEqual(['docs/x.md']); // on disk, marked: taken as a file
  rmSync(join(wt, 'docs/x.md'));
  const end = (await realGit.snapshot(co, idx(), { presentSkipAtBase: base.presentSkip }))!;
  expect(end.presentSkip).toEqual(['docs/x.md']); // still taken as a file, now a deleted one
  expect((await realGit.changes(co, base.tree, end.tree))!.map(({ sha: _, ...c }) => c)).toEqual([{ path: 'docs/x.md', status: 'D' }]);
  // Without the base's list the commit keeps the mark, meets another tree than the judged one, and refuses.
  expect(await realGit.commit(co, 'S-1: build', end.tree, 'feat/S-1-x', idx())).toEqual({ ok: false, changed: true, output: '' });
  const done = await realGit.commit(co, 'S-1: build', end.tree, 'feat/S-1-x', idx(), undefined, undefined, { presentSkipAtBase: base.presentSkip });
  expect(done).toMatchObject({ ok: true, tree: end.tree });
  expect(sh(wt, 'show', '--name-status', '--format=', 'HEAD')).toBe('D\tdocs/x.md\n'); // the commit records the deletion
  expect(sh(wt, 'ls-tree', '-r', '--name-only', 'HEAD')).toBe('lib/y.md\nsrc/a.ts\n');
});

test('a file outside the cone at the base is still not a deletion', async () => {
  const { main, wt, co } = await sparseWorktree();
  const base = (await realGit.snapshot(co, idx()))!;
  write(wt, { 'src/a.ts': 'b\n' });
  const end = (await realGit.snapshot(co, idx(), { presentSkipAtBase: base.presentSkip }))!;
  expect((await realGit.changes(co, base.tree, end.tree))!.map(c => c.path)).toEqual(['src/a.ts']);
  sh(main, 'update-index', '--skip-worktree', 'lib/y.md');
  expect((await realGit.snapshot(await checkout(main, main), idx()))!.presentSkip).toEqual([]); // not sparse
});

/** A worktree of src, docs and lib, and what a snapshot after `change` shows and commits, with the base's list. */
async function changedAfterBase(prepare: (wt: string) => void, change: (wt: string) => void) {
  const main = repository({ 'src/a.ts': 'a\n', 'docs/x.md': 'x\n', 'lib/y.md': 'y\n' });
  const wt = worktree(main);
  prepare(wt);
  const co = await checkout(main, wt);
  const base = (await realGit.snapshot(co, idx()))!;
  change(wt);
  const opts = { presentSkipAtBase: base.presentSkip };
  const end = (await realGit.snapshot(co, idx(), opts))!;
  return { wt, base, end, changes: (await realGit.changes(co, base.tree, end.tree))!, commit: await realGit.commit(co, 'S-1: build', end.tree, 'feat/S-1-x', idx(), undefined, undefined, opts) };
}

test('a cone the human narrows after the base is no deletion, and nothing is committed for it', async () => {
  const r = await changedAfterBase(wt => void sh(wt, 'sparse-checkout', 'set', 'src', 'docs'), wt => void sh(wt, 'sparse-checkout', 'set', 'src'));
  expect(r.base.presentSkip).toEqual([]);
  expect(r.changes).toEqual([]);
  expect(r.commit).toEqual({ ok: true, sha: null, tree: r.base.tree });
});

test('a checkout the human makes sparse after the base is no deletion, and nothing is committed for it', async () => {
  const r = await changedAfterBase(() => {}, wt => {
    sparse(wt);
    write(wt, { 'src/a.ts': 'b\n' });
  });
  expect(r.base.presentSkip).toEqual([]);
  expect(r.changes.map(c => `${c.status} ${c.path}`)).toEqual(['M src/a.ts']);
  expect(r.commit).toMatchObject({ ok: true });
  expect(sh(r.wt, 'show', '--name-status', '--format=', 'HEAD')).toBe('M\tsrc/a.ts\n');
  expect(sh(r.wt, 'ls-tree', '-r', '--name-only', 'HEAD')).toBe('docs/x.md\nlib/y.md\nsrc/a.ts\n');
});

test('a cone the human narrows between two stages is no deletion in the next stage, whose base is carried', async () => {
  const env = await real('build', docs({ 'docs/d.md': 'doc\n' }), {
    stages: [
      { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', gate: 'human', max_attempts: 3 },
      { id: 'review', owner: 'skeptic', prompt: 'prompts/review.md', on_reject: 'build' },
    ],
  });
  const { api } = env;
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  await done(env);
  expect(openAsk(env.repo, 'S-1').kind).toBe('gate');
  sparse(api); // the human narrows the cone after the build was judged
  expect(existsSync(join(api, 'docs/d.md'))).toBe(false);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(sh(api, 'ls-tree', '-r', '--name-only', 'HEAD', 'docs')).toBe('docs/d.md\n');
  await done(env); // the reviewer changed nothing
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.logFor('S-1').map(e => e.action)).not.toContain('diff.hold');
  expect(env.repo.getTicket('S-1')!.state).toBe('done');
  expect(sh(api, 'ls-tree', '-r', '--name-only', 'HEAD', 'docs')).toBe('docs/d.md\n');
});

test('a sparse checkout: a file outside its cone, on disk when the stage started and removed by the agent, is a deletion that is judged and committed', async () => {
  const env = await real('build', docs({ 'docs/d.md': 'doc\n', 'docs/e.md': 'e\n' }), {}, wt => {
    sparse(wt);
    write(wt, { 'docs/d.md': 'doc\n' });
  });
  const { api } = env;
  rmSync(join(api, 'docs/d.md'));
  write(api, { 'src/a.ts': 'export const a = 2;\n' });
  await done(env);
  expect(findings(env)).toEqual(['fence: api:docs/d.md: edit outside the fence: api:docs/d.md']);
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(liveRun(env.repo).stageId).toBe('review');
  expect(sh(api, 'show', '--name-status', '--format=', 'HEAD')).toBe('D\tdocs/d.md\nM\tsrc/a.ts\n');
  expect(sh(api, 'ls-tree', '-r', '--name-only', 'HEAD', 'docs')).toBe('docs/e.md\n'); // absent at the base: kept, no deletion
});

test('a real reviewer is given the builder\'s change as a file the daemon wrote, a new file nobody staged included', async () => {
  const stages = [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }, { id: 'review', owners: ['skeptic'], on_reject: 'build' }];
  const env = await real('build', mainApi => {
    const personas = join(mainApi, '../../personas');
    writeFileSync(join(personas, 'minimalist.md'), '---\nagent: fake\ncan: [read_code, edit_code]\n---\nSmall.\n'); // no `commit`: its work stays in the worktree
    writeFileSync(join(personas, 'skeptic.md'), '---\nagent: claude\ncan: [read_code, comment, reject_stage]\n---\nYou review.\n');
  }, { stages });
  const started = sh(env.api, 'rev-parse', 'HEAD^{tree}').trim(); // where the ticket's work started: a file of that name must not blank the note
  write(env.api, { 'src/cart.js': 'export const total = (a, tax) => a - tax;\n', 'src/a.ts': 'export const a = 2;\n', [`src/${started}`]: '' });
  writeFileSync(join(env.api, started), '');
  expect(sh(env.api, 'status', '--porcelain')).toContain('?? src/cart.js'); // untracked: `git diff <base>` would not show it
  await done(env);
  const seat = env.repo.seatsForTicket('S-1')[0]!;
  expect(seat).toMatchObject({ role: 'reviewer', state: 'working' });
  const typed = String(env.herdr.calls.find(c => c.method === 'prompt')!.args[1]);
  const file = /What changed is in (\S+), written by drover/.exec(typed)![1]!;
  expect(file.startsWith(join(ticketDir('S-1'), 'notes/'))).toBe(true);
  expect(typed).not.toMatch(/\bgit\b/);
  const text = readFileSync(file, 'utf8');
  const [api, web] = text.split(`== web ${env.web} ==\n`);
  expect(api).toStartWith(`== api ${env.api} ==\nA ${started}\nM src/a.ts\nA src/cart.js\nA src/${started}\n\ndiff --git `);
  expect(api).toContain('+++ b/src/cart.js\n@@ -0,0 +1 @@\n+export const total = (a, tax) => a - tax;\n');
  expect(api).toContain('-export const a = 1;\n+export const a = 2;\n');
  expect(web).toBe('(no change)\n\n');
  expect(sh(env.api, 'status', '--porcelain')).toContain('?? src/cart.js'); // reading it staged nothing
});

test('diffTrees gives the diff of two trees and cuts it at its limit', async () => {
  const main = repository({ 'a.txt': 'first line\n' });
  const wt = worktree(main);
  const co = await checkout(main, wt);
  const shot = async () => (await realGit.snapshot(co, join(tmp('drover-idx-'), 'index')))!.tree;
  const before = await shot();
  write(wt, { 'a.txt': 'first line\nsecond line\n', 'new.txt': 'x'.repeat(5000) + '\n' });
  const after = await shot();
  const whole = (await realGit.diffTrees(co, before, after, 1024 * 1024))!;
  expect(whole.cut).toBe(false);
  expect(whole.text).toContain('+second line');
  expect(whole.text).toContain('+++ b/new.txt');
  const cut = (await realGit.diffTrees(co, before, after, 100))!;
  expect(cut).toEqual({ text: whole.text.slice(0, 100), cut: true });
  expect(await realGit.diffTrees(co, before, 'no-such-tree', 100)).toBeNull();
});
