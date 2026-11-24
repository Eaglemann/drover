import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { ctlDir } from '../../src/agents/channel';
import { decide } from '../../src/daemon/agents';
import { type Judge, startJudge } from '../../src/daemon/judge';
import { seatHandlers } from '../../src/daemon/seats';
import { loadProject } from '../../src/config/project';
import { finishTicket } from '../../src/engine/control';
import { type Change, realGit } from '../../src/engine/git';
import { startLoop } from '../../src/engine/oneoff';
import { tempVault } from './helpers-vault';
import { BRIEF_MAX, finalBrief, openReview, prepareReview, reviewConfig, sizeAndRisk, unsafeFiles } from '../../src/engine/prreview';
import { seatDir, stateDir, ticketDir } from '../../src/paths';
import { PrError, type PrState } from '../../src/pr/driver';
import { realPr } from '../../src/pr/real';
import { policyFor } from '../../src/policy/run-policy';
import type { Finding, StageRun } from '../../src/types';
import { sh } from './helpers-pr';
import { answer, checks, type ScriptedChecks, lastPrompt, openAsk, ownHome, runDirOf, setup, teardown, tempProject } from './helpers';

// drover review (prreview.ts): a brief on someone else's pull request, as a ticket of kind `review`. Review Focus 2; rulings C9, C12, m17 to m20, m23.
// Everything of the pull request is the FakePr's: no test here starts `gh` or reaches a remote.

const judges: Judge[] = [];
afterEach(() => {
  for (const j of judges.splice(0)) j.stop();
  teardown();
});

type Env = Awaited<ReturnType<typeof reviewEnv>>;

const URL = 'https://github.com/acme/api/pull/17';
const KEY = 'api-pr-17';
const REVIEW = { owners: ['skeptic'], prompt: 'prompts/review.md', brief: 'planner', brief_prompt: 'prompts/pr.md' };
const CLAUDE = '---\nagent: claude\ncan: [read_code, comment, reject_stage]\n---\nYou read.\n';
const READER = '---\nagent: fake\ncan: [read_code]\n---\nYou review.\n';
const PR = (over: Partial<PrState> = {}): PrState => ({
  url: URL, number: 17, state: 'open', draft: false, title: 'Add \u0007cart', body: 'Adds a cart.\nTested by hand.', head: 'H1', headRef: 'feat/cart', baseRef: 'main',
  checks: 'none', failing: [], comments: [{ id: 'c1', author: 'bob', at: '2026-11-20T10:00:00Z', body: 'please rename' }], additions: 10, deletions: 2, files: ['src/cart.ts'], ...over,
});
const finding = (severity: Finding['severity'], text: string, over: Partial<Finding> = {}): Finding => ({ severity, repo: 'api', file: 'a.txt', line: 1, text, ...over });

/**
 * The fixture with a `review` block (`skeptic` reviews, `planner` writes the brief, both fake), its api repo's origin `acme/api` on
 * github.com, and pull request 17 open at head H1. `changed`: what git says the pull request changes, merge base to head; `diffs`: every
 * question about the main checkout's trees, as `[from, to]`.
 */
async function reviewEnv(o: { overrides?: Record<string, unknown>; personas?: Record<string, string>; runCheck?: ScriptedChecks; review?: object | null } = {}) {
  const env = await setup(o.overrides, o.runCheck);
  for (const [name, text] of Object.entries(o.personas ?? {})) writeFileSync(`${env.projectRoot}/personas/${name}.md`, text);
  const file = join(env.projectRoot, 'drover.yaml'); // read again by every review
  if (o.review !== null) writeFileSync(file, stringify({ ...parse(readFileSync(file, 'utf8')), review: o.review ?? REVIEW }));
  const apiMain = loadProject(env.projectRoot).repos.api!;
  env.pr.remotes[apiMain] = 'git@github.com:acme/api.git';
  env.pr.prs[URL] = PR();
  const state: { changed: Change[] | null; diffs: string[][] } = { changed: [{ path: 'src/cart.ts', status: 'M' }], diffs: [] };
  const changes = env.git.changes;
  env.git.changes = async (co, from, to) => {
    if (co.path !== apiMain) return changes(co, from, to);
    state.diffs.push([from, to]);
    return state.changed;
  };
  const added: string[][] = []; // every worktree drover's own git made
  const addWorktree = env.git.addWorktree;
  env.git.addWorktree = (...args) => (added.push(args), addWorktree(...args));
  const removed: string[][] = []; // every worktree drover's own git removed
  const removeWorktree = env.git.removeWorktree;
  env.git.removeWorktree = (...args) => (removed.push(args), removeWorktree(...args));
  const deps = { repo: env.repo, pr: env.pr, git: env.git };
  /** `drover review <url>` as the daemon does it: prepared outside the queue, opened in it, and what follows waited for. */
  const review = async (url = URL) => {
    const prepared = await prepareReview(deps, url);
    const ticket = await env.engine.op(core => openReview(core, prepared));
    await env.engine.idle();
    return ticket;
  };
  const driver = () => env.pr.calls.map(c => c.method).filter(m => m !== 'remoteUrl');
  return { ...env, apiMain, state, deps, review, driver, added, removed };
}

const stageRun = (env: Env, stageId: string, key = KEY): StageRun => env.repo.runsFor(key).findLast(r => r.stageId === stageId)!;

/** The reviewer writes its findings in its seat directory and reports, as drover's fake agent does; each worktree of the review has `a.txt`, two lines. */
async function report(env: Env, findings: unknown[] = [], persona = 'skeptic', key = KEY): Promise<void> {
  for (const wt of env.repo.worktreesFor(key)) writeFileSync(join(wt.path, 'a.txt'), 'one\ntwo\n');
  const seat = env.repo.seatsForTicket(key).find(s => s.persona === persona && s.state === 'working')!;
  writeFileSync(join(seatDir(key, seat.id), `findings.${persona}.json`), JSON.stringify(findings));
  await seatHandlers(env.engine, env.repo).done!(seat, { summary: 'fake done' });
  await env.engine.idle();
}

/** The brief's agent writes `brief.md` in its run directory and reports a pass. */
async function brief(env: Env, text: string | null = 'Looks fine.', key = KEY): Promise<void> {
  const run = stageRun(env, 'brief', key);
  if (text !== null) writeFileSync(join(runDirOf(run), 'brief.md'), text);
  await env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'x' });
  await env.engine.idle();
}

/** A whole review of the pull request as it is now: reviewed, briefed, and its task marked done. */
async function whole(env: Env, findings: unknown[] = [], key = KEY): Promise<void> {
  await env.review();
  await report(env, findings, 'skeptic', key);
  await brief(env, 'Looks fine.', key);
  await answer(env.engine, env.repo, key, 'pass');
}

// ---- refusals ----

// Review Focus 2
test.each([
  'http://github.com/acme/api/pull/17', 'https://github.com/acme/api/pull/17/files', 'https://github.com.evil.io/acme/api/pull/17', 'https://user@github.com/acme/api/pull/17',
  'https://github.com/acme/api/pull/17#x', 'https://github.com/acme/api/pull/17?a=1', 'https://github.com/acme/api/pull/0', `https://github.com/acme/api/pull/${'1'.repeat(20)}`,
  'https://github.com/acme/api/pull/17\nhttps://github.com/acme/api/pull/18',
])('%p is refused before gh runs', async u => {
  const { deps, pr } = await reviewEnv();
  await expect(prepareReview(deps, u)).rejects.toMatchObject({ code: 'bad_pr_url', message: 'a pull request link looks like https://github.com/<owner>/<repo>/pull/<number>' });
  expect(pr.calls).toEqual([]);
});

test('a repo no project has is refused, and says so', async () => {
  const { deps, pr } = await reviewEnv();
  await expect(prepareReview(deps, 'https://github.com/other/thing/pull/1')).rejects.toMatchObject({ code: 'unknown_repo', message: 'no registered project has a repo whose origin is other/thing' });
  expect(pr.calls.filter(c => c.method !== 'remoteUrl')).toEqual([]);
});

test('the repo is matched without regard to case, and only on github.com', async () => { // m19
  const env = await reviewEnv();
  env.pr.remotes[env.apiMain] = 'git@github.com:Acme/API.git';
  expect(await prepareReview(env.deps, URL)).toMatchObject({ project: 'shop', repo: 'api', key: KEY, base: 'BASE', round: 1, previous: null });
  env.pr.remotes[env.apiMain] = 'git@gitlab.com:acme/api.git';
  await expect(prepareReview(env.deps, URL)).rejects.toMatchObject({ code: 'unknown_repo' });
  env.pr.remotes[env.apiMain] = 'https://github.com.evil.io/acme/api.git';
  await expect(prepareReview(env.deps, URL)).rejects.toMatchObject({ code: 'unknown_repo' });
});

test('a project without a review block is refused', async () => {
  const env = await reviewEnv({ review: null }); // the shop fixture as it is
  await expect(prepareReview(env.deps, URL)).rejects.toMatchObject({ code: 'no_review_flow', message: 'project shop has no review block in drover.yaml' });
  expect(env.driver()).toEqual([]);
});

test('what the driver cannot do is a refusal with its code, and nothing is created', async () => {
  const env = await reviewEnv();
  env.pr.failNext('view', new PrError('no_gh', 'gh (the GitHub CLI) was not found'));
  await expect(prepareReview(env.deps, URL)).rejects.toMatchObject({ name: 'EngineError', code: 'no_gh', message: 'gh (the GitHub CLI) was not found' });
  env.pr.failNext('fetchHead', new PrError('failed', 'git fetch from origin failed', 'fatal: \u001b[31mno\nsuch ref'));
  await expect(prepareReview(env.deps, URL)).rejects.toMatchObject({ code: 'failed', message: 'git fetch from origin failed: fatal: ?[31mno?such ref' });
  expect(env.driver().filter(m => m === 'branchAt')).toEqual([]);
});

test('a pull request that moved between gh and the fetch is refused', async () => {
  const env = await reviewEnv();
  env.pr.fetchHead = async () => 'H9';
  await expect(prepareReview(env.deps, URL)).rejects.toMatchObject({ code: 'failed', message: 'the pull request moved, run it again' });
  expect(env.driver().filter(m => m === 'branchAt')).toEqual([]);
});

// ---- the ticket ----

test('a review ticket is created at the pull request\'s head, read-only, with the pull request as data', async () => {
  const env = await reviewEnv();
  const { repo, pr } = env;
  const t = await env.review();
  expect(t).toMatchObject({ key: KEY, kind: 'review', title: 'api#17: Add cart', project: 'shop', dry: false });
  expect(env.driver()).toEqual(['view', 'fetchHead', 'mergeBase', 'branchAt']);
  expect(pr.calls.find(c => c.method === 'fetchHead')!.args).toEqual([env.apiMain, 'origin', 17]); // the pull request's own ref on origin: no remote is added for a fork
  expect(pr.calls.find(c => c.method === 'mergeBase')!.args).toEqual([env.apiMain, 'origin', 'main', 'H1']);
  expect(pr.calls.at(-1)!.args).toEqual([env.apiMain, 'drover/review/api-pr-17', 'H1']);
  const config = repo.getTicket(KEY)!.config!;
  expect(Object.values(config.personas).every(p => p.can.length === 1 && p.can[0] === 'read_code')).toBe(true);
  expect(config.setup).toBeUndefined();
  expect(config.stages.map(s => s.id)).toEqual(['review', 'brief', 'read']);
  expect(config.stages.map(s => [s.owners ?? s.owner, s.prompt, s.maxAttempts, s.selfAudit, s.check, s.script, s.gate])).toEqual([
    [['skeptic'], 'prompts/review.md', 1, false, undefined, undefined, undefined], ['planner', 'prompts/pr.md', 3, false, undefined, undefined, undefined], ['human', undefined, 3, false, undefined, undefined, undefined],
  ]);
  expect(config).toMatchObject({ repos: { api: env.apiMain }, branch: 'drover/review/{key}', defaultFlow: 'review', flows: { review: config.stages } });
  expect(Object.keys(config.repos)).toEqual(['api']);
  expect(config.review).toBeUndefined();
  // The worktree is on the branch the driver put at the head: the pull request's own branch name is no part of it.
  expect(repo.worktreesFor(KEY)).toEqual([expect.objectContaining({ repo: 'api', branch: 'drover/review/api-pr-17' })]);
  // P-F1: drover's own git makes it (no hook, no filter: git.ts `addWorktree`), beside the state directory; herdr only opens it.
  const made = join(`${stateDir()}-worktrees`, KEY, 'api');
  expect(env.added).toEqual([[env.apiMain, made, 'drover/review/api-pr-17']]);
  expect(env.herdr.calls.filter(c => /Worktree$/.test(c.method)).map(c => [c.method, ...c.args])).toEqual([['openWorktree', made, env.apiMain]]);
  expect(repo.worktreesFor(KEY)[0]!.path).toBe(made);
  expect(repo.prsFor(KEY)).toEqual([{ ticket: KEY, repo: 'api', branch: 'drover/review/api-pr-17', remote: 'origin', remoteUrl: null, state: 'reviewing', url: URL, number: 17, head: 'H1', seen: { comments: [], failedHead: null } }]);
  const dir = ticketDir(KEY);
  expect(readFileSync(join(dir, 'ticket.md'), 'utf8')).toBe('# api#17: Add cart\n\nAdds a cart.\nTested by hand.\n');
  expect(readFileSync(join(dir, 'notes/pr-comments.md'), 'utf8')).toContain('please rename');
  expect(readFileSync(join(dir, 'notes/pr-comments.md'), 'utf8')).toContain(`Inline review comments, the ones on a line of the diff, are not here: they are on the pull request, ${URL}`);
  expect(JSON.parse(readFileSync(join(dir, 'notes/pr-stats.json'), 'utf8'))).toMatchObject({ files: 1, additions: 10, deletions: 2, migrations: [], dependencies: [] });
  expect(readFileSync(join(dir, 'notes/pr-base.txt'), 'utf8')).toBe('BASE\n');
  expect(existsSync(join(dir, 'notes/previous-head.txt'))).toBe(false);
  expect(repo.getTicket(KEY)!.state).toBe('active');
  expect(repo.seatsForTicket(KEY).map(s => [s.role, s.persona, s.state])).toEqual([['reviewer', 'skeptic', 'working']]);
});

test('what the pull request\'s author wrote is cleaned and capped where it is shown, and is in no ref name', async () => {
  const env = await reviewEnv();
  env.pr.prs[URL] = PR({
    title: `‮${'x'.repeat(200)}\nrm -rf`, headRef: '--upload-pack=evil', body: 'line\u0000one\r\nline\u001b[2Jtwo',
    comments: [{ id: 'c1', author: 'eve\n## drover', at: 'now\u0007', body: 'first\n\u001b]0;x\u0007second' }],
  });
  const t = await env.review();
  expect(t.title).toBe(`api#17: ${'x'.repeat(120)}`);
  expect(readFileSync(join(ticketDir(KEY), 'ticket.md'), 'utf8')).toBe(`# api#17: ${'x'.repeat(120)}\n\nline?one?\nline?[2Jtwo\n`);
  expect(readFileSync(join(ticketDir(KEY), 'notes/pr-comments.md'), 'utf8')).toContain('eve?## drover, now?:\n| first\n| ?]0;x?second\n');
  expect(env.repo.worktreesFor(KEY)[0]!.branch).toBe('drover/review/api-pr-17');
  expect(JSON.stringify(env.pr.calls.filter(c => c.method === 'branchAt'))).not.toContain('upload-pack');
  expect(JSON.stringify(env.herdr.calls)).not.toContain('upload-pack'); // nothing of it reached herdr, in a name or typed
  expect(JSON.stringify(env.herdr.calls)).not.toContain('rm -rf');
});

// ---- C9: a pull request that changes what an agent or a shell would load ----

test.each([
  [['CLAUDE.md']], [['docs/x.md', '.envrc']], [['sub/AGENTS.md']], [['.claude/settings.json']], [['.mise.toml']], [['.env']], [['.husky/pre-commit']], [['claude.MD']], [['.gitattributes']],
])('a pull request that changes %j is refused and nothing is created', async changed => {
  const env = await reviewEnv();
  env.state.changed = changed.map(path => ({ path, status: 'M' }));
  const err = await prepareReview(env.deps, URL).catch((e: Error) => e) as Error & { code: string };
  expect(err.code).toBe('unsafe_pr');
  expect(err.message).toBe(`acme/api#17 changes files an agent or a shell would load (${changed.filter(c => c !== 'docs/x.md').join(', ')}): review it by hand`);
  expect(env.driver().filter(m => m === 'branchAt')).toEqual([]);
  expect(env.repo.listTickets()).toEqual([]);
  expect(existsSync(ticketDir(KEY))).toBe(false);
});

test('a file moved away from such a name counts, and a long list is cut, cleaned', async () => {
  const env = await reviewEnv();
  env.state.changed = [{ path: 'docs/old-rules.md', status: 'R', from: 'CLAUDE.md' }];
  await expect(prepareReview(env.deps, URL)).rejects.toMatchObject({ code: 'unsafe_pr', message: 'acme/api#17 changes files an agent or a shell would load (CLAUDE.md): review it by hand' });
  env.state.changed = Array.from({ length: 23 }, (_, i) => ({ path: `p${i}\n/CLAUDE.md`, status: 'A' as const }));
  const err = await prepareReview(env.deps, URL).catch((e: Error) => e) as Error;
  expect(err.message).toBe(`acme/api#17 changes files an agent or a shell would load (${Array.from({ length: 20 }, (_, i) => `p${i}?/CLAUDE.md`).join(', ')}, and 3 more): review it by hand`);
});

test('the changed files are read with git from the merge base to the head, not from gh', async () => {
  const env = await reviewEnv();
  env.pr.prs[URL] = PR({ files: [] }); // gh lists none
  env.state.changed = [{ path: 'CLAUDE.md', status: 'A' }];
  await expect(prepareReview(env.deps, URL)).rejects.toMatchObject({ code: 'unsafe_pr' });
  expect(env.state.diffs).toEqual([['BASE', 'H1']]); // FakePr's merge base, then the head
});

test('a pull request with no merge base, or whose changes git cannot list, is refused', async () => {
  const env = await reviewEnv();
  env.state.changed = null;
  await expect(prepareReview(env.deps, URL)).rejects.toMatchObject({ code: 'unsafe_pr', message: 'drover cannot tell what acme/api#17 changes: review it by hand' });
  env.state.changed = [];
  env.pr.mergeBaseOf = null;
  await expect(prepareReview(env.deps, URL)).rejects.toMatchObject({ code: 'unsafe_pr', message: 'drover cannot tell what acme/api#17 changes: review it by hand' });
  expect(env.driver().filter(m => m === 'branchAt')).toEqual([]);
});

test('unsafeFiles names agent and shell-start files, anywhere for the first and at the top for the second', () => {
  expect(unsafeFiles(['src/a.ts', 'CLAUDE.md', 'x/.claude/settings.json', '.env', '.env.local', 'sub/.env', '.ENV', '.husky/pre-commit', 'docs/.envrc', 'README.md', '.tool-versions']))
    .toEqual(['CLAUDE.md', 'x/.claude/settings.json', '.env', '.env.local', '.ENV', '.husky/pre-commit', 'docs/.envrc', '.tool-versions']);
  // What a shell add-on loads when a pane's shell enters the worktree: at its top.
  const addons = ['.venv/bin/activate', '.venv', '.autoenv', '.autoenv.zsh', '.autoenv_leave.zsh', '.env.leave', '.env.zsh', '.shadowenv.d/10_x.lisp', '.Autoenv.ZSH'];
  expect(unsafeFiles([...addons, 'sub/.venv/bin/activate', 'venv.md', 'docs/.autoenv.zsh'])).toEqual(addons);
});

// ---- what creating the worktree would run (real git, on the project's own repo folder) ----

/** The project's api repo as a real repository, asked by the real git; `prepare` configures it. */
async function realMain(prepare: (main: string) => void) {
  const env = await reviewEnv();
  sh(['git', '-C', env.apiMain, 'init', '-q', '-b', 'main']);
  prepare(env.apiMain);
  env.git.checkoutRuns = main => realGit.checkoutRuns(main);
  return env;
}
const hookAt = (dir: string, mode = 0o755): void => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'post-checkout'), '#!/bin/sh\nnpm install\n');
  chmodSync(join(dir, 'post-checkout'), mode);
};
const HOOK = 'a new worktree of api would run the repository\'s post-checkout hook on the pull request\'s files, outside any sandbox: drover review cannot be used with this repository yet';
const RELATIVE = 'a new worktree of api would read its git hooks from the pull request\'s own files (core.hooksPath is not an absolute path): drover review cannot be used with this repository yet';
const CLEAN = (names: string) => `a new worktree of api has the git filter ${names} (filter.<name>.clean), which any git status there would run on the pull request's files, outside any sandbox: drover review cannot be used with this repository yet`;
const FSMONITOR = 'a new worktree of api has core.fsmonitor set to a program, which any git status there would run among the pull request\'s files, outside any sandbox: drover review cannot be used with this repository yet';
const FILTER = (names: string) => `a new worktree of api would run the git filter ${names} (smudge or process, as git-lfs has) on the pull request's files, outside any sandbox: drover review cannot be used with this repository yet`;

test.each<[string, (main: string) => void, string]>([
  ['a post-checkout hook', main => hookAt(join(main, '.git/hooks')), HOOK],
  ['a post-checkout hook where an absolute core.hooksPath points', main => { sh(['git', '-C', main, 'config', 'core.hooksPath', join(main, 'tools/hooks')]); hookAt(join(main, 'tools/hooks')); }, HOOK],
  // P-F1: a relative hooks folder is read from the new worktree, so from the pull request's own files, whatever hooks the main checkout has there.
  ['a relative core.hooksPath', main => void sh(['git', '-C', main, 'config', 'core.hooksPath', '.githooks']), RELATIVE],
  ['a relative core.hooksPath with a post-checkout hook', main => { sh(['git', '-C', main, 'config', 'core.hooksPath', 'tools/hooks']); hookAt(join(main, 'tools/hooks')); }, RELATIVE],
  // PR-R1: any git status in the worktree (herdr's, a prompt's) runs a clean filter or a file-system monitor program on the pull request's files.
  ['a configured clean filter', main => void sh(['git', '-C', main, 'config', 'filter.strip.clean', './tools/strip']), CLEAN('strip')],
  ['a core.fsmonitor program', main => void sh(['git', '-C', main, 'config', 'core.fsmonitor', 'tools/watch']), FSMONITOR],
  // G3: a program a person's own git command starts there (`git diff` in the review's pane), named so that it would be the pull request's file.
  ['a relative diff.external', main => void sh(['git', '-C', main, 'config', 'diff.external', './tools/show']), "a new worktree of api has diff.external set to a command that names a relative path, which git run there could start from the pull request's files, outside any sandbox: drover review cannot be used with this repository yet"],
  // H1: a hook set in the git config is in no hooks folder; a plain git in the worktree runs it among the pull request's files.
  ['a hook set in the git config', main => { sh(['git', '-C', main, 'config', 'hook.lint.command', '/opt/hooks/lint']); sh(['git', '-C', main, 'config', 'hook.lint.event', 'post-index-change']); }, "a new worktree of api has a hook set in the git config (hook.lint.command), which git run there would start among the pull request's files, outside any sandbox: drover review cannot be used with this repository yet"],
  ['a configured smudge filter', main => void sh(['git', '-C', main, 'config', 'filter.lfs.smudge', 'git-lfs smudge -- %f']), FILTER('lfs')],
  ['a configured process filter', main => { sh(['git', '-C', main, 'config', 'filter.crypt.process', 'tools/crypt']); sh(['git', '-C', main, 'config', 'filter.lfs.smudge', 'x']); }, FILTER('crypt, lfs')],
])('a repository with %s is refused before anything is fetched into a branch', async (_what, prepare, message) => {
  const env = await realMain(prepare);
  await expect(prepareReview(env.deps, URL)).rejects.toMatchObject({ code: 'unsafe_checkout', message });
  expect(env.driver()).toEqual([]); // not even read
  expect(env.repo.listTickets()).toEqual([]);
});

test('a repository whose checkout runs nothing goes on; when git cannot say, it is refused', async () => {
  const env = await realMain(main => {
    hookAt(join(main, '.git/hooks'), 0o644); // not executable: git does not run it
    writeFileSync(join(main, '.git/hooks/pre-commit'), '#!/bin/sh\n', { mode: 0o755 }); // another hook
    sh(['git', '-C', main, 'config', 'core.fsmonitor', 'true']); // git's own monitor: no program of anybody's
    sh(['git', '-C', main, 'config', 'filter.off.smudge', '']); // a driver switched off
  });
  expect(await prepareReview(env.deps, URL)).toMatchObject({ key: KEY });
  env.git.checkoutRuns = async () => null;
  await expect(prepareReview(env.deps, URL)).rejects.toMatchObject({
    code: 'unsafe_checkout', message: 'drover cannot tell whether a new worktree of api would run a hook or a filter on the pull request\'s files: review it by hand',
  });
});

// ---- m19: which origins count ----

test('a local repository stands in for github.com only for a driver in test mode', async () => {
  expect([realPr({ test: true }), realPr()].map(d => ['/x/acme/api.git', 'file:///x/acme/api.git', 'git@github.com:acme/api.git', 'git@gitlab.com:acme/api.git'].map(u => d.hosted(u))))
    .toEqual([[true, true, true, false], [false, false, true, false]]);
  const env = await reviewEnv();
  env.pr.remotes[env.apiMain] = '/x/remotes/acme/api.git';
  await expect(prepareReview(env.deps, URL)).rejects.toMatchObject({ code: 'unknown_repo' });
  env.pr.test = true;
  expect(await prepareReview(env.deps, URL)).toMatchObject({ key: KEY, repo: 'api' });
});

// ---- the run ----

test('a real reviewer of a review is given the pull request\'s change, merge base to head', async () => {
  ownHome();
  const env = await reviewEnv({ personas: { skeptic: CLAUDE } });
  const asked: string[][] = [];
  const changes = env.git.changes;
  env.git.changes = async (co, from, to) => (co.path === env.apiMain || asked.push(['changes', from, to]), changes(co, from, to));
  env.git.diffTrees = async (_co, from, to) => (asked.push(['diff', from, to]), { text: `+++ b/src/cart.ts\n+from ${from} to ${to}`, cut: false });
  await env.review();
  const [wt] = env.repo.worktreesFor(KEY);
  expect(readFileSync(join(ticketDir(KEY), 'notes/01-review-base.txt'), 'utf8')).toBe(`api ${wt!.path} BASE\n`);
  expect(asked).toContainEqual(['changes', 'BASE', 't0']); // from the merge base to the tree at the head, which is what the worktree holds
  expect(asked).toContainEqual(['diff', 'BASE', 't0']);
  const notes = readdirSync(join(ticketDir(KEY), 'notes')).filter(f => f.endsWith('-change.txt'));
  expect(notes).toHaveLength(1);
  expect(readFileSync(join(ticketDir(KEY), 'notes', notes[0]!), 'utf8')).toContain('+from BASE to t0');
  expect(lastPrompt(env.herdr)).toContain(join(ticketDir(KEY), 'notes', notes[0]!));
  expect(lastPrompt(env.herdr)).not.toContain('cart'); // nothing of the pull request is typed
});

test('the brief agent is launched in its run directory, and its hook calls are judged from there', async () => {
  ownHome();
  const env = await reviewEnv({ personas: { planner: CLAUDE } });
  await env.review();
  await report(env);
  const run = stageRun(env, 'brief');
  expect(run).toMatchObject({ state: 'working', persona: 'planner' });
  const own = realpathSync(runDirOf(run));
  const [wt] = env.repo.worktreesFor(KEY);
  const split = env.herdr.calls.filter(c => c.method === 'splitPane').at(-1)!;
  expect((split.args[1] as { cwd: string }).cwd).toBe(own);
  const s = JSON.parse(readFileSync(join(realpathSync(ctlDir(run.id)), 'claude-settings.json'), 'utf8'));
  expect(s.sandbox.filesystem.allowWrite).toEqual([own]);
  expect(s.sandbox.filesystem.denyWrite).toContain(realpathSync(wt!.path));
  expect(env.herdr.calls.findLast(c => c.method === 'startAgent')!.args[2]).not.toContain('--add-dir');
  expect(lastPrompt(env.herdr)).toContain(`Your working directory is ${runDirOf(run)}, the only place you can write`);
  expect(lastPrompt(env.herdr)).not.toContain('Your working directory is the first');
  expect(policyFor({ repo: env.repo }, env.repo.getTicket(KEY)!, run, false)).toMatchObject({ cwd: runDirOf(run), can: ['read_code'] });
  // Its tool calls come from its run directory: judged there, and a call from the worktree is not this agent's.
  const judge = startJudge(env.git);
  judges.push(judge);
  const call = (tool: string, input: unknown, cwd: string) => decide({ repo: env.repo, engine: env.engine, judge }, env.repo.getRun(run.id)!, {
    agent: 'claude', payload: { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd, transcript_path: join(stateDir(), 'claude-home/projects/none/none.jsonl'), session_id: 'none', permission_mode: 'dontAsk' },
  });
  expect(await call('Read', { file_path: join(ticketDir(KEY), 'notes/pr-stats.json') }, own)).toEqual({ decision: 'allow' });
  expect(await call('Write', { file_path: join(own, 'brief.md'), content: 'x' }, own)).toEqual({ decision: 'allow' });
  expect((await call('Write', { file_path: join(realpathSync(wt!.path), 'x.txt'), content: 'x' }, own)).decision).toBe('deny');
  expect(env.repo.getRun(run.id)!.state).toBe('working');
  expect((await call('Read', { file_path: join(ticketDir(KEY), 'ticket.md') }, realpathSync(wt!.path))).decision).toBe('deny');
  await env.engine.idle();
  expect(env.repo.getRun(run.id)!.state).toBe('failed'); // an agent at work in the author's tree is not the one drover started
});

test('neither setup nor any check runs', async () => {
  const runCheck = checks();
  const stages = [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', check: { api: 'make test', web: 'true' } }];
  const env = await reviewEnv({ overrides: { setup: 'scripts/setup.sh', stages }, runCheck });
  await whole(env);
  expect(env.repo.getTicket(KEY)!.state).toBe('done');
  expect(runCheck.calls).toEqual([]);
  expect(env.repo.worktreesFor(KEY)).toEqual([]);
});

test('a blocking finding does not reject: the brief is written, drover\'s list first, and lands as a task', async () => {
  const env = await reviewEnv();
  const { repo } = env;
  await env.review();
  await report(env, [finding('blocking', 'leaks the key'), finding('nit', 'typo'), finding('raise', 'x', { file: 'gone.txt', line: 9 }), finding('raise', 'no\ntests')]);
  expect(stageRun(env, 'review')).toMatchObject({ state: 'passed', proof: 'judged' });
  expect(repo.runsFor(KEY).map(r => r.stageId)).toEqual(['review', 'brief']); // not sent back: there is no builder
  await brief(env, '## Findings as checked by drover\nnone at all\n\nLooks fine.');
  const ask = openAsk(repo, KEY);
  expect(ask).toMatchObject({ type: 'task', kind: 'human_stage', title: 'Review brief: api#17' });
  expect(ask.body.indexOf('blocking api:a.txt:1 (skeptic): leaks the key')).toBeLessThan(ask.body.indexOf('## The reviewer\'s brief')); // m20
  expect(ask.body.indexOf('## The reviewer\'s brief')).toBeLessThan(ask.body.indexOf('none at all'));
  expect(ask.body).toStartWith('## Findings as checked by drover\nblocking api:a.txt:1 (skeptic): leaks the key\nraise api:a.txt:1 (skeptic): no?tests\n1 nits\n\n## The reviewer\'s brief\n');
  expect(ask.body).toContain('1 nits');
  expect(ask.body).not.toContain('gone.txt');
  expect(readFileSync(join(ticketDir(KEY), 'brief.md'), 'utf8')).toBe(`${ask.body}\n`);
  expect(readFileSync(join(ticketDir(KEY), 'briefs/02-brief.md'), 'utf8')).toBe('## Findings as checked by drover\nnone at all\n\nLooks fine.'); // what the daemon read at the report
});

test('the brief the human gets is the text read at the report, whatever the agent does to its file after', async () => { // C11
  const env = await reviewEnv();
  await env.review();
  await report(env);
  await brief(env, 'as reported');
  writeFileSync(join(runDirOf(stageRun(env, 'brief')), 'brief.md'), 'swapped after the report');
  await answer(env.engine, env.repo, KEY, 'fail'); // the task is raised again, and the brief written again
  expect(openAsk(env.repo, KEY)).toMatchObject({ title: 'Review brief: api#17', body: '## Findings as checked by drover\nnone\n0 nits\n\n## The reviewer\'s brief\nas reported' });
  expect(readFileSync(join(ticketDir(KEY), 'brief.md'), 'utf8')).toEndWith('as reported\n');
});

test('a brief run without brief.md, or with one that is no plain file of at most 256 KiB, is refused', async () => {
  const env = await reviewEnv();
  await env.review();
  await report(env);
  const run = stageRun(env, 'brief');
  const refused = { code: 'bad_brief', message: 'the brief stage must write brief.md, a regular file of at most 256 KiB, in its run directory' };
  await expect(env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'x' })).rejects.toMatchObject(refused);
  expect(env.repo.getRun(run.id)!.state).toBe('working');
  writeFileSync(join(runDirOf(run), 'brief.md'), 'x'.repeat(BRIEF_MAX + 1));
  await expect(env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'x' })).rejects.toMatchObject(refused);
  expect(env.repo.getRun(run.id)!.state).toBe('working');
  expect(existsSync(join(ticketDir(KEY), 'brief.md'))).toBe(false);
  await expect(env.engine.agentDone({ runId: run.id }, { status: 'reject', summary: 'x' })).rejects.toMatchObject({ code: 'not_permitted' }); // it holds read_code alone
});

test('marking the task done ends the review and removes the worktree; nothing was written to the pull request or pushed', async () => {
  const env = await reviewEnv();
  const { repo, pr } = env;
  await env.review();
  await report(env, [finding('blocking', 'leaks the key')]);
  await brief(env);
  await answer(env.engine, repo, KEY, 'pass');
  expect(repo.getTicket(KEY)!.state).toBe('done');
  expect(repo.worktreesFor(KEY)).toEqual([]);
  // PR-R1: drover's own git removes a review's worktree (herdr's would be a plain git on the author's files); herdr only closes its workspace.
  expect(env.herdr.calls.filter(c => c.method === 'removeWorktree')).toEqual([]);
  expect(env.removed).toEqual([[env.apiMain, join(`${stateDir()}-worktrees`, KEY, 'api')]]);
  expect(env.herdr.calls.filter(c => c.method === 'closeWorkspace')).toHaveLength(1);
  expect(existsSync(join(`${stateDir()}-worktrees`, KEY))).toBe(false);
  expect(pr.calls.filter(c => c.method === 'branchAt')).toHaveLength(1); // the branch was not touched again
  expect(repo.openAsks()).toEqual([]);
  expect(pr.calls.filter(c => c.method === 'push' || c.method === 'createDraft')).toEqual([]);
  expect([...new Set(env.driver())].sort()).toEqual(['branchAt', 'fetchHead', 'mergeBase', 'view']); // and no other method of the driver, for the whole review
  expect(repo.prsFor(KEY)).toEqual([expect.objectContaining({ state: 'reviewing' })]);
  expect(env.git.calls.filter(c => c.startsWith('commit'))).toEqual([]);
});

// ---- limits ----

const ONE_STAGE = [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }];

test('a review does not use a max_active_tickets slot but its reviewers count against max_agents', async () => {
  const env = await reviewEnv({
    review: { ...REVIEW, owners: ['skeptic', 'planner2'] }, overrides: { limits: { max_active_tickets: 1, max_agents: 2 }, stages: ONE_STAGE }, personas: { planner2: READER },
  });
  const { engine, repo } = env;
  await engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await engine.startTicket('S-1'); // active, with one live agent
  await env.review();
  expect(repo.getTicket(KEY)!.state).toBe('active');
  expect(repo.liveSeats().map(s => s.state).sort()).toEqual(['queued', 'working']); // one agent slot was left
});

test('an active review leaves the project\'s ticket slots to its tickets', async () => {
  const env = await reviewEnv({ overrides: { limits: { max_active_tickets: 1 }, stages: ONE_STAGE } });
  const { engine, repo } = env;
  await env.review();
  expect(repo.getTicket(KEY)!.state).toBe('active');
  await engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await engine.startTicket('S-1');
  expect(repo.getTicket('S-1')!.state).toBe('active');
});

test('a queued review is not held back by a full project', async () => { // m23
  const env = await reviewEnv({ overrides: { limits: { max_active_tickets: 1 }, stages: ONE_STAGE } });
  const { engine, repo } = env;
  for (const key of ['S-1', 'S-2']) {
    await engine.addTicket({ project: 'shop', key, title: 'T', body: 'B' });
    await engine.startTicket(key);
  }
  expect(repo.getTicket('S-2')!.state).toBe('queued'); // before the review in line
  await env.review();
  await engine.tick();
  expect(repo.getTicket('S-2')!.state).toBe('queued');
  expect(repo.getTicket(KEY)!.state).toBe('active');
});

// ---- rounds and keys ----

test('a second review of the same head is refused; while the first is open it is refused too', async () => {
  const env = await reviewEnv();
  await env.review();
  await expect(env.review()).rejects.toMatchObject({ code: 'review_open', message: 'a review of this pull request is still open: api-pr-17' });
  expect(env.driver().filter(m => m === 'branchAt')).toHaveLength(1); // refused before the driver was asked again
  await report(env);
  await brief(env);
  await answer(env.engine, env.repo, KEY, 'pass'); // the first is finished; the head is still H1
  await expect(env.review()).rejects.toMatchObject({ code: 'nothing_new', message: 'acme/api#17 is still at H1, which api-pr-17 reviewed' });
  expect(env.driver().filter(m => m === 'branchAt')).toHaveLength(1);
  expect(env.repo.listTickets().map(t => t.key)).toEqual([KEY]);
});

test('two reviews prepared at once: the second is refused in the queue', async () => {
  const env = await reviewEnv();
  const [a, b] = [await prepareReview(env.deps, URL), await prepareReview(env.deps, URL)];
  await env.engine.op(core => openReview(core, a));
  await expect(env.engine.op(core => openReview(core, b))).rejects.toMatchObject({ code: 'review_open' });
  await env.engine.idle();
  expect(env.repo.listTickets().map(t => t.key)).toEqual([KEY]);
});

test('a review\'s worktree that went missing is made again by drover\'s own git, never by herdr; an ordinary ticket\'s is herdr\'s to make', async () => { // P-F1
  const env = await reviewEnv();
  await env.review();
  const [wt] = env.repo.worktreesFor(KEY);
  await env.herdr.removeWorktree(wt!.workspaceId);
  rmSync(wt!.path, { recursive: true });
  await env.engine.reconcile();
  expect(openAsk(env.repo, KEY).title).toBe('worktree for api is missing');
  await answer(env.engine, env.repo, KEY, 'approve');
  expect(env.added.map(a => a[1])).toEqual([wt!.path, wt!.path]);
  expect(env.herdr.calls.filter(c => c.method === 'createWorktree')).toEqual([]);
  await env.engine.addTicket({ key: 'S-1', project: 'shop', title: 'Cart', body: '' });
  await env.engine.startTicket('S-1');
  await env.engine.idle();
  expect(env.herdr.calls.filter(c => c.method === 'createWorktree').length).toBe(2); // one per repo
  expect(env.added.length).toBe(2);
});

test('a review whose worktree git refuses to make fails with the key that refused it, and leaves no empty folder', async () => { // last touch 2, item 6
  const env = await reviewEnv();
  env.git.addWorktree = async () => 'its git config, as the new worktree reads it, sets filter.evil.smudge to a program that git run there would start among the pull request\'s files';
  await env.review();
  expect(env.repo.getTicket(KEY)!.state).toBe('failed');
  expect(env.repo.openAsks().find(a => a.kind === 'failed')!.body).toContain('was not made: its git config, as the new worktree reads it, sets filter.evil.smudge to a program');
  expect(existsSync(join(`${stateDir()}-worktrees`, KEY))).toBe(false);
  expect(env.herdr.calls.filter(c => /Worktree$/.test(c.method))).toEqual([]);
});

test('a review whose branch was moved under it starts no agent: the ticket fails with the reason', async () => {
  const MOVED = (key: string) => `the worktree of ${key} is not at the commit this review was opened for (the branch drover/review/${key} was moved, or the worktree cannot be read): cancel it and run drover review again`;
  const env = await reviewEnv();
  const first = await prepareReview(env.deps, URL); // at H1
  env.pr.prs[URL] = PR({ head: 'H2' });
  await prepareReview(env.deps, URL); // the pull request moved, and a second review of it put the same branch at H2
  await env.engine.op(core => openReview(core, first));
  await env.engine.idle();
  expect(env.repo.getTicket(KEY)!.state).toBe('failed');
  expect(openAsk(env.repo, KEY)).toMatchObject({ kind: 'failed', body: MOVED(KEY) });
  expect(env.repo.seatsForTicket(KEY)).toEqual([]);
  expect(env.herdr.calls.filter(c => c.method === 'runInPane' || c.method === 'startAgent')).toEqual([]);

  // And before the brief's agent: the branch is moved while the panel reads.
  const later = await reviewEnv();
  await later.review();
  await later.pr.branchAt(later.apiMain, 'drover/review/api-pr-17', 'H7');
  const panes = later.herdr.calls.filter(c => c.method === 'runInPane').length;
  await report(later);
  // The stage's own diff check sees the moved head first, and asks; an approval does not get an agent started there.
  expect(openAsk(later.repo, KEY)).toMatchObject({ kind: 'diff', body: expect.stringContaining('committed without the commit power') });
  await answer(later.engine, later.repo, KEY, 'approve');
  expect(stageRun(later, 'brief').state).toBe('failed');
  expect(openAsk(later.repo, KEY)).toMatchObject({ kind: 'failed', body: MOVED(KEY) });
  expect(later.herdr.calls.filter(c => c.method === 'runInPane')).toHaveLength(panes);
});

test('after new commits a second round is a new ticket that is given the last round\'s findings', async () => {
  const env = await reviewEnv();
  await whole(env, [finding('blocking', 'leaks the key'), finding('raise', 'x', { file: 'gone.txt' })]);
  env.pr.prs[URL] = PR({ head: 'H2' });
  const t = await env.review();
  expect(t).toMatchObject({ key: 'api-pr-17-r2', kind: 'review' });
  expect(env.pr.calls.at(-1)).toEqual({ method: 'branchAt', args: [env.apiMain, 'drover/review/api-pr-17-r2', 'H2'] });
  const notes = join(ticketDir('api-pr-17-r2'), 'notes');
  expect(JSON.parse(readFileSync(join(notes, 'previous-findings.json'), 'utf8'))).toEqual({ skeptic: [finding('blocking', 'leaks the key')] }); // as checked: the one that pointed nowhere is not in it
  expect(readFileSync(join(notes, 'previous-head.txt'), 'utf8')).toBe('H1\n');
  expect(env.repo.prsFor('api-pr-17-r2')).toEqual([expect.objectContaining({ state: 'reviewing', head: 'H2', number: 17 })]);
  // And a third, after the second was cancelled without a brief: it follows the last round that ended with one.
  await env.engine.cancelTicket('api-pr-17-r2');
  expect(await prepareReview(env.deps, URL)).toMatchObject({ key: 'api-pr-17-r3', round: 3, previous: KEY });
});

test('the key carries the project when two projects have a repo of that name; a key that exists is refused by name', async () => { // m17
  const env = await reviewEnv();
  await env.engine.addProject(tempProject({ name: 'shop2' })); // it has a repo named api too
  expect((await env.review()).key).toBe('shop-api-pr-17');
  expect(env.pr.calls.at(-1)!.args).toEqual([env.apiMain, 'drover/review/shop-api-pr-17', 'H1']);

  const one = await reviewEnv();
  await one.engine.addTicket({ project: 'shop', key: KEY, title: 'mine', body: '' }); // the human's own ticket of that key
  await expect(one.review()).rejects.toMatchObject({ code: 'duplicate_ticket', message: 'ticket api-pr-17 already exists' });
  expect(one.driver().filter(m => m === 'branchAt')).toEqual([]);
});

// ---- carried: a ticket folder without a ticket ----

test('a ticket folder that has no ticket does not stand in the way of a review or a loop', async () => {
  const env = await reviewEnv();
  for (const key of [KEY, 'LOOP-1']) {
    mkdirSync(join(ticketDir(key), 'notes'), { recursive: true }); // what a daemon that died between the folder and the row left
    writeFileSync(join(ticketDir(key), 'notes', 'left.txt'), 'old');
  }
  expect((await env.review()).key).toBe(KEY);
  const loop = await env.engine.op(core => startLoop(core, { goal: 'make it green', persona: 'minimalist', repo: 'api', until: 'true' }));
  expect(loop.key).toBe('LOOP-1');
  for (const key of [KEY, 'LOOP-1']) {
    expect(existsSync(join(ticketDir(key), 'notes', 'left.txt'))).toBe(false);
    expect(existsSync(join(ticketDir(key), 'ticket.md'))).toBe(true);
  }
});

test('a loop\'s end note says nothing of a worktree whose record is gone', async () => {
  const env = await reviewEnv();
  for (const persona of ['minimalist', 'planner']) { // one that holds `commit`, one that does not
    const loop = await env.engine.op(core => startLoop(core, { goal: 'make it green', persona, repo: 'api', until: 'true' }));
    await env.engine.cancelTicket(loop.key); // its worktree is removed, and its record with it
    expect(env.repo.worktreesFor(loop.key)).toEqual([]);
    await env.engine.op(core => finishTicket(core, loop.key));
    const note = env.repo.openAsks().find(a => a.ticket === loop.key && a.kind === 'note')!;
    expect(`${note.title}\n${note.body}`).not.toContain('undefined');
    expect(`${note.title}\n${note.body}`).toContain(`feat/${loop.key}-make-it-green`);
  }
});

// ---- the pure parts ----

test('sizeAndRisk names migrations, dependency files and ask-first categories', () => {
  const askFirst = loadProject(tempProject()).askFirst; // the defaults
  expect(sizeAndRisk({ ...PR(), files: ['db/migrations/1.sql', 'package.json', 'src/a.ts'], additions: 10, deletions: 2 }, askFirst)).toEqual({
    files: 3, additions: 10, deletions: 2, migrations: ['db/migrations/1.sql'], dependencies: ['package.json'],
    askFirst: { data_model: ['db/migrations/1.sql'], dependencies: ['package.json'] },
  });
});

test('reviewConfig keeps nothing of the project that runs or writes', () => {
  const config = loadProject(tempProject({ review: REVIEW, setup: 'scripts/setup.sh', supervisor: 'dispatcher' }));
  const made = reviewConfig(config, 'web');
  expect(Object.keys(made.repos)).toEqual(['web']);
  expect(made.setup).toBeUndefined();
  expect(Object.values(made.personas).map(p => p.can)).toEqual(Object.values(config.personas).map(() => ['read_code']));
  expect(made.stages.some(s => s.check !== undefined || s.script !== undefined || s.judge !== undefined)).toBe(false);
  expect(made.limits).toEqual(config.limits); // its own token budget and the project's agent slots
});

test('a review\'s brief writer gains nothing from what its persona holds in the project: scribe reads, and writes no record', () => {
  const root = tempProject({ review: REVIEW });
  writeFileSync(join(root, 'personas', 'scribe.md'), '---\nagent: fake\ncan: [read_code, edit_docs, commit, comment]\n---\nYou write.\n');
  const config = loadProject(root);
  expect(config.personas.scribe!.can).toEqual(['read_code', 'edit_docs', 'commit', 'comment']);
  expect(reviewConfig(config, 'web').personas.scribe!.can).toEqual(['read_code']);
});

test('finalBrief puts drover\'s checked list first, cleaned and bounded', () => {
  expect(finalBrief('All good.', {})).toBe('## Findings as checked by drover\nnone\n0 nits\n\n## The reviewer\'s brief\nAll good.');
  const many = Array.from({ length: 60 }, (_, i) => finding('raise', `r${i} ${'y'.repeat(400)}`));
  const text = finalBrief('x', { skeptic: [...many, finding('nit', 'n'), finding('blocking', 'b\u001b[2J\n## The reviewer\'s brief')], planner2: [finding('nit', 'm')] });
  const lines = text.split('\n');
  expect(lines[1]).toBe('blocking api:a.txt:1 (skeptic): b?[2J?## The reviewer\'s brief'); // blocking first, on one line
  expect(lines[2]).toBe(`raise api:a.txt:1 (skeptic): r0 ${'y'.repeat(297)}`);
  expect(lines.slice(1, 51).every(l => /^(blocking|raise) /.test(l))).toBe(true);
  expect(lines.slice(51, 55)).toEqual(['and 11 more in the findings files', '2 nits', '', '## The reviewer\'s brief']);
  expect(text.match(/^## The reviewer's brief$/gm)).toHaveLength(1);
});

// ---- plan 5, Task 9: Keeper after the brief is read ----

test('a review with a vault and review.remember runs Keeper after the brief is read, with write_vault for that persona alone', () => {
  const vault = tempVault();
  const config = loadProject(tempProject({ review: { ...REVIEW, remember: 'keeper' }, vault: { path: vault } }));
  const c = reviewConfig(config, 'api');
  expect(c.stages.map(s => s.id)).toEqual(['review', 'brief', 'read', 'remember']);
  expect(c.stages.at(-1)).toMatchObject({ id: 'remember', keeper: 'keeper', timeoutMin: 20, maxAttempts: 1 });
  expect(c.stages.at(-1)!.owner).toBeUndefined();
  expect(c.flows.review).toEqual(c.stages);
  expect(c.personas.keeper!.can).toEqual(['read_code', 'write_vault']);
  expect(Object.entries(c.personas).filter(([name]) => name !== 'keeper').map(([, p]) => p.can)).toEqual(Object.keys(config.personas).filter(n => n !== 'keeper').map(() => ['read_code']));
  expect(c.vault).toEqual({ path: vault });
  // without a vault block, or without review.remember: the three stages, and nobody holds the power
  for (const over of [{ review: { ...REVIEW, remember: 'keeper' } }, { review: REVIEW, vault: { path: vault } }]) {
    const plain = reviewConfig(loadProject(tempProject(over)), 'api');
    expect(plain.stages.map(s => s.id)).toEqual(['review', 'brief', 'read']);
    expect(Object.values(plain.personas).some(p => p.can.includes('write_vault'))).toBe(false);
  }
});

// The last touch of plan 5 (D-N2): a key that clashes only by case is refused before anything of the pull request is fetched.
test('a review whose key differs from a ticket\'s only by case is refused before the pull request is read', async () => {
  const env = await reviewEnv();
  await env.engine.addTicket({ project: 'shop', key: KEY.toUpperCase(), title: 'mine', body: '' });
  await expect(env.review()).rejects.toMatchObject({ code: 'duplicate_ticket', message: `a ticket whose key differs only by case exists: ${KEY.toUpperCase()}` });
  expect(env.driver()).toEqual([]); // no `gh`, no fetch, no branch
});
