import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse, stringify } from 'yaml';
import type { CheckRunner } from '../../src/engine/check';
import { armCrashPoint, type CrashPointName, CrashPointHit, disarmCrashPoints, firedCrashPoints } from '../../src/engine/crashpoint';
import { Engine, type EngineDeps } from '../../src/engine/engine';
import { openRun } from '../../src/engine/control';
import { feedbackFile, resultFile, runDir } from '../../src/engine/folder';
import type { Change, Committed, GitReader, IgnoredFile } from '../../src/engine/git';
import { openSeats, type Settler, settlers, type Vetter, vetters } from '../../src/engine/seats';
import { needsWhy } from '../../src/engine/why';
import { MockHerdr } from '../../src/herdr/mock';
import { ticketDir } from '../../src/paths';
import { FakePr } from '../../src/pr/fake';
import { openDb } from '../../src/store/db';
import { Repo } from '../../src/store/repo';
import type { AgentKind, Ask, Seat, SeatRole, StageRun } from '../../src/types';
import { FIXTURE, removeTempProjects, writeTempProject } from './helpers-config';

const dirs: string[] = [];
const herdrs: MockHerdr[] = [];
const savedStateDir = process.env.DROVER_STATE_DIR;
const restores: (() => void)[] = []; // what `withSettler` and `withVetter` replaced, put back by `teardown`

export const clockAt = (t = 0) => ({ t, now() { return this.t; } });

export type ScriptedChecks = CheckRunner & { calls: { command: string; cwd: string }[] };

/** Answers successive calls from `script` (`fail:<output>` exits 1 with that output, `timeout` ends as a command killed at its time limit, anything else exits 0), then exits 0. */
export function checks(script: string[] = []): ScriptedChecks {
  const calls: { command: string; cwd: string }[] = [];
  const runner: CheckRunner = (command, cwd) => {
    calls.push({ command, cwd });
    const step = script[calls.length - 1] ?? 'pass';
    const result = step.startsWith('fail:')
      ? { code: 1, output: step.slice('fail:'.length), timedOut: false }
      : step === 'timeout' ? { code: -1, output: '\n[check timed out]', timedOut: true } // as `runGroup` ends one (check.ts)
      : { code: 0, output: '', timedOut: false };
    return { result: Promise.resolve(result), kill() {} };
  };
  return Object.assign(runner, { calls });
}

/** What a test makes `fakeGit` show for one worktree, by its path. */
export interface FakeGit extends GitReader {
  calls: string[]; // `<method> <worktree path> ...`, in order
  /** Each `keepRef`, `dropRefs` and `diffTrees` call, in order, with its arguments. */
  refCalls: { method: string; args: unknown[] }[];
  /** The refs it holds under `refs/drover/`, per main checkout: `<main path> <ref>` to the commit named. */
  refs: Map<string, string>;
  /** The agent changed the worktree: its tree is a new one, and these are the changes and added lines since the one before. */
  edit(path: string, changes: Change[], added?: string[]): void;
  /** The agent took its last edit back. */
  revert(path: string): void;
  /** The next commits in the worktree end like this, in order; after them a commit succeeds. */
  refuse(path: string, ...results: Committed[]): void;
  /** What the worktree's snapshots give as `presentSkip` from now on. */
  presentSkip(path: string, paths: string[]): void;
  /** What `dirty` and `ignoredFiles` answer, wherever they are asked: a test sets them. */
  dirtyNow: string[];
  ignoredNow: IgnoredFile[];
  /** What `unlisted` answers. */
  unlistedNow: string[];
}

/**
 * A git that answers, for a path, the branch recorded for the worktree at that path (null for any
 * other), and for the diff check a worktree nothing changed in: one tree, one head, no ignored file.
 * `edit`, `revert`, `refuse` and `presentSkip` script it; `overrides` replace methods. `commitInfo` knows the commits it made and each worktree's head.
 */
export function fakeGit(repo: Repo, overrides: Partial<GitReader> = {}): FakeGit {
  const trees = new Map<string, { id: string; changes: Change[]; added: string[] }[]>(); // per worktree: its trees, oldest first
  const heads = new Map<string, { sha: string; tree: string }>();
  const refusals = new Map<string, Committed[]>();
  const presentSkip = new Map<string, string[]>();
  const made = new Map<string, { parents: string[]; subject: string; tree: string }>();
  const calls: string[] = [];
  const vaultMade = new Map<string, string>(); // the commits `commitPaths` and `revertPaths` made, with their messages
  const refCalls: FakeGit['refCalls'] = [];
  const refs = new Map<string, string>();
  let n = 0;
  const branchOf = (path: string) => repo.listTickets().flatMap(t => repo.worktreesFor(t.key)).find(w => w.path === path)?.branch ?? null;
  const of = (path: string) => trees.get(path) ?? trees.set(path, [{ id: 't0', changes: [], added: [] }]).get(path)!;
  const head = (path: string) => heads.get(path) ?? { sha: 'h0', tree: 't0' };
  const between = (path: string, from: string, to: string) => {
    const all = of(path);
    return all.slice(all.findIndex(t => t.id === from) + 1, all.findIndex(t => t.id === to) + 1);
  };
  const git: FakeGit = {
    calls,
    refCalls,
    refs,
    edit: (path, changes, added = []) => {
      of(path).push({ id: `t${++n}`, changes, added });
      // The files are there, as after a real edit: the policy looks at the worktree too (a folder that does not exist is a new one).
      for (const c of changes.filter(c => c.status !== 'D' && !c.gitlink)) {
        mkdirSync(dirname(join(path, c.path)), { recursive: true });
        if (!existsSync(join(path, c.path))) writeFileSync(join(path, c.path), '');
      }
    },
    revert: path => void of(path).pop(),
    refuse: (path, ...results) => void refusals.set(path, [...(refusals.get(path) ?? []), ...results]),
    presentSkip: (path, paths) => void presentSkip.set(path, paths),
    dirtyNow: [],
    ignoredNow: [],
    unlistedNow: [],
    unlisted: async co => (calls.push(`unlisted ${co.path}`), [...git.unlistedNow]),
    // A commit made here by `commitPaths` or `revertPaths`, and no other.
    droverCommit: async (_co, sha) => (vaultMade.has(sha) ? { parent: made.get(sha)!.parents[0]!, message: vaultMade.get(sha)! } : null),
    hasCommit: async (_co, sha) => vaultMade.has(sha),
    commitsSince: async () => [],
    configSources: async () => ({ files: [], named: [] }),
    dirty: async co => (calls.push(`dirty ${co.path}`), [...git.dirtyNow]),
    ignoredFiles: async co => (calls.push(`ignoredFiles ${co.path}`), [...git.ignoredNow]),
    midway: co => (calls.push(`midway ${co.path}`), false),
    // A commit of paths, and its revert, are commits on the head with the head's tree: what they hold is not modelled.
    commitPaths: async (co, paths, message, branch) => {
      calls.push(`commitPaths ${co.path} ${branch} ${message.split('\n')[0]} ${paths.join(',')}`);
      const parent = head(co.path);
      const sha = `v${++n}`;
      made.set(sha, { parents: [parent.sha], subject: message.split('\n')[0]!, tree: parent.tree });
      vaultMade.set(sha, message);
      heads.set(co.path, { sha, tree: parent.tree });
      return { ok: true, sha, parent: parent.sha };
    },
    revertPaths: async (co, sha, branch) => {
      calls.push(`revertPaths ${co.path} ${branch} ${sha}`);
      const parent = head(co.path);
      const back = `v${++n}`;
      const subject = `Revert "${made.get(sha)?.subject ?? ''}"`;
      made.set(back, { parents: [parent.sha], subject, tree: parent.tree });
      vaultMade.set(back, `${subject}\n\n${(vaultMade.get(sha) ?? '').split('\n').at(-1)}`);
      heads.set(co.path, { sha: back, tree: parent.tree });
      return { ok: true, sha: back };
    },
    branch: async path => branchOf(path),
    ignored: async () => [],
    gitDir: async (_main, path) => join(path, '.git'),
    facts: async co => ({ head: head(co.path).sha, branch: branchOf(co.path), hooksPath: null }),
    snapshot: async co => {
      calls.push(`snapshot ${co.path}`);
      return { tree: of(co.path).at(-1)!.id, ignored: [], submodules: [], presentSkip: presentSkip.get(co.path) ?? [] };
    },
    // `from` may be a head, as at a launch (agent-files.ts): the tree it committed, the first tree for the head a worktree starts with.
    changes: async (co, from, to) => between(co.path, from === 'h0' ? 't0' : from === head(co.path).sha ? head(co.path).tree : from, to).flatMap(t => t.changes),
    addedLines: async (co, from, to) => between(co.path, from, to).flatMap(t => t.added),
    diffTrees: async (co, from, to, max) => (refCalls.push({ method: 'diffTrees', args: [co, from, to, max] }), { text: between(co.path, from, to).flatMap(t => [...t.changes.map(c => `+++ b/${c.path}`), ...t.added.map(l => `+${l}`)]).join('\n'), cut: false }),
    // A tree is kept as a commit made here (`k<n>`), a commit as it is; a ref outside `refs/drover/` is refused as the real one refuses it.
    keepRef: async (co, ref, at) => {
      refCalls.push({ method: 'keepRef', args: [co, ref, at] });
      if (!ref.startsWith('refs/drover/')) return null;
      const sha = 'commit' in at ? at.commit : `k${++n}`;
      refs.set(`${co.path} ${ref}`, sha);
      return sha;
    },
    dropRefs: async (co, prefix) => {
      refCalls.push({ method: 'dropRefs', args: [co, prefix] });
      const under = [...refs.keys()].filter(k => k.startsWith(`${co.path} ${prefix}`));
      for (const k of under) refs.delete(k);
      return under.length;
    },
    checkoutRuns: async () => ({ hook: false, filters: [], clean: [], fsmonitor: null, hooksPath: null, others: [], hooks: [] }),
    programs: async () => ({ hooksPath: null, fsmonitor: null, filters: [], others: [], hooks: [], signs: false }),
    pointerIntact: async () => true,
    removeWorktree: async (_main, path) => (rmSync(path, { recursive: true, force: true }), 'removed'),
    addWorktree: async (_main, path) => (mkdirSync(path, { recursive: true }), null),
    merges: async () => 0,
    ahead: async () => ({ commits: 1, files: 0, added: 0, deleted: 0 }), // a branch at its pr stage has something to propose (pr.ts `unchanged`); a test sets 0
    tops: async () => ['src', 'lib', 'docs', 'package.json', 'README.md', 'fixed.txt'],
    holds: async () => [],
    // A tree's folder is the worktree's folder as it is on disk, read as a tree would hold it: no folder behind a link, a link is no file.
    entries: async (co, _tree, dir) => {
      const kind = (p: string) => lstatSync(p, { throwIfNoEntry: false });
      const parts = dir.split('/');
      if (!parts.every((_, i) => kind(join(co.path, ...parts.slice(0, i + 1)))?.isDirectory())) return [];
      return readdirSync(join(co.path, dir)).sort().map(name => {
        const st = kind(join(co.path, dir, name))!;
        return { name, blob: st.isFile() ? `disk:${join(co.path, dir, name)}` : null, size: st.isFile() ? st.size : 0 };
      });
    },
    blob: async (_co, sha, max) => (lstatSync(sha.slice('disk:'.length)).size > max ? null : readFileSync(sha.slice('disk:'.length), 'utf8')),
    commit: async (co, message, tree, _branch, _index, _pgid, before) => {
      calls.push(`commit ${co.path} ${message} ${tree}`);
      const scripted = refusals.get(co.path)?.shift();
      if (scripted) return scripted;
      if (of(co.path).at(-1)!.id !== tree) return { ok: false, changed: true, output: '' };
      const moved = await before?.();
      if (moved) return { ok: false, changed: true, output: moved };
      if (head(co.path).tree === tree) return { ok: true, sha: null, tree };
      const sha = `c${++n}`;
      made.set(sha, { parents: [head(co.path).sha], subject: message, tree });
      heads.set(co.path, { sha, tree });
      return { ok: true, sha, tree };
    },
    // A commit it made, or the head a worktree is at (the one it started with has the first tree).
    commitInfo: async (co, sha) => made.get(sha) ?? (sha === head(co.path).sha ? { parents: [], subject: '', tree: head(co.path).tree } : null),
    ...overrides,
  };
  return git;
}

/** Engine on a temp copy of the fixture (top-level drover.yaml keys replaced by `overrides`), project added; `deps`: more of the engine's own (`onNotice`). */
export async function setup(overrides: Record<string, unknown> = {}, runCheck: CheckRunner = checks(), deps: Pick<EngineDeps, 'onNotice'> = {}) {
  const projectRoot = writeTempProject(overrides);
  const stateDir = mkdtempSync(join(tmpdir(), 'drover-state-'));
  dirs.push(projectRoot, stateDir, `${stateDir}-worktrees`); // the last: where a review's worktree is made (paths.ts `reviewTree`)
  process.env.DROVER_STATE_DIR = stateDir;
  const herdr = new MockHerdr();
  herdrs.push(herdr);
  const repo = new Repo(openDb(':memory:'));
  const clock = clockAt();
  const git = fakeGit(repo); // a test may replace its methods
  const pr = new FakePr();
  // A worktree on a branch the pull request driver set (`branchAt`: a review's) is at the commit it was last set to.
  const facts = git.facts;
  git.facts = async co => {
    const found = await facts(co);
    const at = found && pr.calls.findLast(c => c.method === 'branchAt' && c.args[1] === found.branch)?.args[2];
    return found && typeof at === 'string' ? { ...found, head: at } : found;
  };
  // `codexFeatures`: what the installed codex would list; no unit test starts it.
  const engine = new Engine({ repo: dying(repo), herdr: dying(herdr), clock, runCheck, fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: dying(pr), git: dying(git), codexFeatures: async () => ['hooks', 'shell_tool', 'apps'], ...deps });
  if (crashing) diesAtCrash(engine);
  settleReports(engine, repo);
  settleLaunches(engine, repo);
  await engine.addProject(projectRoot);
  return { engine, herdr, repo, projectRoot, clock, git, pr };
}

let crashing = false;

/** The engines `setup` makes in this test from now on can be stopped at a crash point (`crashAt`). */
export function crashable(): void {
  crashing = true;
}

/**
 * What `setup` hands its engine of the store, herdr, git and the pull request driver: in a `crashable` test, once a crash point fired,
 * every call of that engine's throws `CrashPointHit`, as nothing of a daemon that died does anything more (its catch blocks included).
 */
function dying<T extends object>(dep: T): T {
  if (!crashing) return dep;
  return new Proxy(dep, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return (...a: unknown[]) => {
        const hit = [...firedCrashPoints()][0];
        if (hit) throw new CrashPointHit(hit);
        return value.apply(target, a);
      };
    },
  });
}

/**
 * Nothing the engine queues once a crash point fired runs (the outcome of work it left outside the queue included): it throws
 * `CrashPointHit`; and its `idle` waits for no work it had in flight, whose outcome will never be applied.
 */
function diesAtCrash(engine: Engine): void {
  const queued = engine as unknown as { enqueue(op: () => unknown): Promise<unknown>; inFlight: { jobs(): Promise<void>[] } };
  const jobs = queued.inFlight.jobs.bind(queued.inFlight);
  queued.inFlight.jobs = () => (firedCrashPoints().size ? [] : jobs());
  const enqueue = queued.enqueue.bind(engine);
  queued.enqueue = op => enqueue(() => {
    const hit = [...firedCrashPoints()][0];
    if (hit) throw new CrashPointHit(hit);
    return op();
  });
}

/**
 * Arms the crash point `name` on a `crashable` env's engine, runs `drive` (which may throw at the point), waits for the work it left
 * outside the queue, and fails unless the point fired. Then a new engine on the same store, herdr, git and ticket folder, as a
 * restarted daemon has, reconciles; it is returned. The fired-or-fail gate (crashpoint.test.ts) finds each test's point by this call.
 */
export async function crashAt(
  name: CrashPointName, env: { engine: Engine; repo: Repo; herdr: MockHerdr; clock: { now(): number }; git: GitReader; pr: FakePr }, drive: () => Promise<unknown>,
): Promise<Engine> {
  if (!crashing) throw new Error('crashAt needs crashable() before setup');
  armCrashPoint(name);
  const thrown = await drive().then(() => null, (e: unknown) => e);
  for (let i = 0; i < 2000 && !firedCrashPoints().has(name); i++) await new Promise(r => setTimeout(r, 1));
  await env.engine.idle();
  if (!firedCrashPoints().has(name)) throw thrown ?? new Error(`crash point ${name} did not fire`);
  const engine = new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: env.pr, git: env.git, codexFeatures: async () => ['hooks', 'shell_tool', 'apps'] });
  settleReports(engine, env.repo);
  settleLaunches(engine, env.repo);
  await engine.reconcile();
  await engine.idle();
  return engine;
}

/**
 * The crash points the test files' texts arm through `crashAt`, comments taken out first. A file that calls `crashAt` and holds a test
 * that may not run (`skip`, `todo`, `if`, `skipIf`, `todoIf`, `failing`, or an `only` that leaves the others out) throws, naming it:
 * its points would count without being seen to fire.
 */
export function crashedAt(files: { name: string; text: string }[]): Set<string> {
  const names = new Set<string>();
  for (const { name, text } of files) {
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
    if (!code.includes('crashAt(')) continue;
    if (/\b(test|it|describe)(\.each\([^)]*\))?\.(skip|todo|if|skipIf|todoIf|failing|only)\b/.test(code)) throw new Error(`${name} calls crashAt and holds a test that may not run`);
    for (const m of code.matchAll(/crashAt\('([a-z_.]+)'/g)) names.add(m[1]!);
  }
  return names;
}

/**
 * A real agent's launch looks at the worktrees outside the engine's queue (launching.ts), so the
 * operation that starts a stage returns before the agent is started. The tests written as if it were
 * one step wait here until no persona run is `starting` any more; one that stays so on purpose (a
 * setup that is held, a launch prompt herdr refuses) ends the wait after a bounded number of turns.
 */
export function settleLaunches(engine: Engine, repo: Repo): void {
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 200 && repo.liveRuns().some(r => r.state === 'starting' && r.persona !== null); i++) await new Promise(r => setImmediate(r));
  };
  for (const name of ['startTicket', 'moveTicket', 'resumeTicket', 'answerAsk', 'agentDone', 'tick', 'reconcile'] as const) {
    const op = (engine[name] as (...a: unknown[]) => Promise<unknown>).bind(engine);
    (engine as unknown as Record<string, unknown>)[name] = async (...a: unknown[]) => {
      const result = await op(...a);
      await settle();
      return result;
    };
  }
}

/**
 * A stage's diff is read outside the engine's queue, so a reported pass is carried out by a later
 * operation than the `done` that reported it. For a stage without a check that later operation is
 * waited for here, as the tests written before the diff check expect of `agentDone`; a stage with a
 * check is left alone (its tests wait themselves, or hold the check on purpose).
 */
export function settleReports(engine: Engine, repo: Repo): void {
  const done = engine.agentDone.bind(engine);
  engine.agentDone = async (ref, r) => {
    const run = repo.getRun(ref.runId);
    const stage = run && repo.getTicket(run.ticket)?.config?.stages.find(s => s.id === run.stageId);
    await done(ref, r);
    if (stage && !stage.check) await engine.idle();
  };
}

/** Another temp copy of the fixture, for a second project on the same engine; removed at teardown. */
export function tempProject(overrides: Record<string, unknown> = {}): string {
  const root = writeTempProject(overrides);
  dirs.push(root);
  return root;
}

export async function started(key: string, overrides: Record<string, unknown> = {}, runCheck?: CheckRunner) {
  const env = await setup(overrides, runCheck);
  await env.engine.addTicket({ project: 'shop', key, title: `Ticket ${key}`, body: 'Body' });
  await env.engine.startTicket(key);
  return env;
}

/**
 * Writes what the fake agent writes before it passes stage `spec`: a scope fencing the whole of each
 * worktree the run's agent was given, no important change.
 */
export function writeDefaultScope(run: StageRun): void {
  const repos = readFileSync(join(ticketDir(run.ticket), 'worktrees.txt'), 'utf8').split('\n').filter(Boolean).map(l => l.split(':')[0]!);
  writeFileSync(join(runDirOf(run), 'scope.json'), JSON.stringify({ fence: Object.fromEntries(repos.map(r => [r, ['.']])), important: [] }));
}

/** Writes what the fake agent writes before it passes stage `pr`: the pull request's text. */
export function writePrText(run: StageRun, text = 'fake pull request text'): void {
  writeFileSync(join(runDirOf(run), 'pr.md'), text);
}

/**
 * Start a ticket and pass each earlier stage's run until the ticket is at `stageId`, answering gates
 * and human-owned stages as a human would. Fake agents' panes never show `working`, so a stage with a
 * check is checked at once by `runCheck`; `idle()` waits for that check to be applied. A spec run, the
 * one it stops at included, gets the fake agent's scope (`writeDefaultScope`), and a pr run its `pr.md` (`writePrText`; `prText` null: the one
 * it stops at gets none).
 */
export async function atStage(key: string, stageId: string, runCheck?: CheckRunner, overrides: Record<string, unknown> = {}, opts: { prText?: string | null } = {}) {
  const env = await started(key, overrides, runCheck);
  for (let ticket = env.repo.getTicket(key)!; ticket.stageId !== stageId; ticket = env.repo.getTicket(key)!) {
    if (ticket.state === 'waiting_human') {
      await answer(env.engine, env.repo, key, openAsk(env.repo, key).type === 'task' ? 'pass' : 'approve');
      continue;
    }
    if (ticket.state !== 'active') throw new Error(`ticket ${key} is ${ticket.state} before reaching ${stageId}`);
    const run = liveRun(env.repo);
    if (run.stageId === 'spec') writeDefaultScope(run);
    if (run.stageId === 'pr') writePrText(run);
    await env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'ok' });
    await env.engine.idle();
  }
  const run = env.repo.liveRuns()[0];
  if (run?.stageId === 'spec' && run.persona !== null) writeDefaultScope(run);
  if (run?.stageId === 'pr' && run.persona !== null && opts.prText !== null) writePrText(run, opts.prText);
  return env;
}

/** The drover.yaml override for a flow of two stages: build (the fake `minimalist`, no check), then the script-only `notify` (`script`, with `extra` keys). */
export const withScriptStage = (script = 'scripts/ok.ts', extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }, { id: 'notify', script, ...extra }],
});

/** The drover.yaml override for a flow of three stages: build (the fake `minimalist`, no check), pr (the fake `planner`, gated), then drover's own `watch`, which sends back to build. */
export const withWatchStage = (repos: string[] = ['api']): Record<string, unknown> => ({
  repos: Object.fromEntries(repos.map(r => [r, `repos/${r}`])),
  stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }, { id: 'pr', owner: 'planner', prompt: 'prompts/pr.md', gate: 'human' }, { id: 'watch', on_reject: 'build' }],
});

/** Passes the ticket's stages as its fake agents and a human would (a pr run gets its `pr.md`, a gate its approval) until it is watching or has ended. */
export async function toWatch(env: { engine: Engine; repo: Repo }, key: string): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const ticket = env.repo.getTicket(key)!;
    if (ticket.state === 'watching' || ticket.state === 'done') return;
    if (ticket.state === 'waiting_human') {
      await answer(env.engine, env.repo, key, 'approve');
      continue;
    }
    const run = env.repo.liveRuns().find(r => r.ticket === key);
    if (ticket.state !== 'active' || !run) throw new Error(`ticket ${key} is ${ticket.state} before reaching watch`);
    if (run.stageId === 'pr') writePrText(run);
    await env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'ok' });
    await env.engine.idle();
  }
  throw new Error(`ticket ${key} did not reach watch`);
}

/**
 * S-1 of the `withWatchStage` flow, started (`dry`: as a dry run) and taken to its watch stage: each of `repos` has an origin on
 * github.com in the FakePr, so each has an open draft pull request at the pushed head (`url(repo)`), and the first poll has been made.
 */
export async function atWatch(o: { repos?: string[]; dry?: boolean; overrides?: Record<string, unknown> } = {}) {
  const env = await setup({ ...withWatchStage(o.repos), ...o.overrides });
  /** Adds and starts another ticket of the flow and takes it to its watch stage too. */
  const add = async (key: string, dry = false) => {
    await env.engine.addTicket({ project: 'shop', key, title: `Ticket ${key}`, body: 'Body' });
    await env.engine.startTicket(key, { dry });
    for (const [name, main] of Object.entries(env.repo.getTicket(key)!.config!.repos)) env.pr.remotes[main] = `https://github.com/acme/${name}.git`;
    await toWatch(env, key);
  };
  await add('S-1', o.dry);
  const url = (name: string, key = 'S-1'): string => env.repo.prsFor(key).find(p => p.repo === name)!.url!;
  const views = () => env.pr.calls.filter(c => c.method === 'view');
  /** A minute passes and the watch polls. */
  const poll = async () => {
    env.clock.t += 60_000;
    await env.engine.tick();
    await env.engine.idle();
  };
  return { ...env, add, url, views, poll };
}

/** The fixture's `bug` flow: build, a review that sends back to build, then the gated pr. */
export const BUG_FLOW: Record<string, unknown>[] = [
  { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' },
  { id: 'review', owner: 'skeptic', prompt: 'prompts/review.md', on_reject: 'build' },
  { id: 'pr', owner: 'planner', prompt: 'prompts/pr.md', gate: 'human' },
];

/** The drover.yaml override for two flows in place of top-level `stages`: `feature` (the fixture's six stages, the default) and `bug`. */
export const withFlows = (bug: Record<string, unknown>[] = BUG_FLOW): Record<string, unknown> => ({
  stages: undefined, flows: { feature: parse(readFileSync(join(FIXTURE, 'drover.yaml'), 'utf8')).stages, bug }, default_flow: 'feature',
});

/** The drover.yaml override that names the fixture's `dispatcher` (a fake agent) as the supervisor: `atStage(key, stage, undefined, withSupervisor())`. */
export const withSupervisor = (): Record<string, unknown> => ({ supervisor: 'dispatcher' });

/**
 * S-1 at its one stage, build (a fake agent), with the fixture's dispatcher, as an `agent` persona that
 * holds `can` (by default only `read_code`), as its supervisor. `raise` has the build run ask a question (or a choice of jobs and
 * mail), which starts the supervisor's turn; `before` counts herdr's calls until then.
 */
export async function realSupervisor(agent: AgentKind = 'claude', can = 'read_code') {
  const env = await setup({ ...withSupervisor(), stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  writeFileSync(`${env.projectRoot}/personas/dispatcher.md`, `---\nagent: ${agent}\ncan: [${can}]\n---\nYou draft the answer from the ticket's files.\n`);
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1');
  const before = env.herdr.calls.length;
  const raise = (type: 'question' | 'choice' = 'question') =>
    env.engine.raiseAsk({ runId: liveRun(env.repo).id }, type === 'choice' ? { type, title: 'Which queue?', options: ['jobs', 'mail'] } : { type, title: 'Which queue?' });
  return { ...env, before, raise };
}

/** A home folder of the test's own, with a Codex login file for drover's Codex home to link to; `teardown` removes it and puts `HOME` back. */
export function ownHome(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'drover-home-')));
  dirs.push(dir);
  mkdirSync(join(dir, '.codex'));
  writeFileSync(join(dir, '.codex', 'auth.json'), '{}');
  const had = process.env.HOME;
  restores.push(() => void (process.env.HOME = had));
  process.env.HOME = dir;
  return dir;
}

export const SEAT_GOAL = 'The cart total is right';

/**
 * S-1 started, in a home of the test's own, on a flow of build (the fake `minimalist`; with `judge`, its goal `SEAT_GOAL` judged by
 * `skeptic`) and, unless `panel` is null, a review panel of `panel` (by default `skeptic` alone) that sends back to build. `skeptic` is an
 * `agent` persona holding a reviewer's powers, `planner2` a fake reader; each worktree has `a.txt`, two lines. `built` has the builder
 * report a pass and waits for what follows, a real seat's launch and its prompt included.
 */
export async function realSeats(agent: AgentKind = 'claude', o: { judge?: boolean; panel?: string[] | null; title?: string } = {}) {
  ownHome();
  const env = await setup();
  writeFileSync(`${env.projectRoot}/personas/skeptic.md`, `---\nagent: ${agent}\ncan: [read_code, comment, reject_stage]\n---\nYou review.\n`);
  writeFileSync(`${env.projectRoot}/personas/planner2.md`, '---\nagent: fake\ncan: [read_code]\n---\nYou review.\n');
  const file = join(env.projectRoot, 'drover.yaml'); // read again when the ticket starts
  writeFileSync(file, stringify({ ...parse(readFileSync(file, 'utf8')), stages: [
    { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', self_audit: false, ...(o.judge ? { goal: SEAT_GOAL, judge: 'skeptic', max_attempts: 3 } : {}) },
    ...(o.panel === null ? [] : [{ id: 'review', owners: o.panel ?? ['skeptic'], prompt: 'prompts/review.md', on_reject: 'build', max_attempts: 3 }]),
  ] }));
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: o.title ?? 'T', body: 'B' });
  await env.engine.startTicket('S-1');
  for (const wt of env.repo.worktreesFor('S-1')) writeFileSync(join(wt.path, 'a.txt'), 'one\ntwo\n');
  const built = async (summary = 'built'): Promise<void> => {
    await env.engine.agentDone({ runId: env.repo.liveRuns().find(r => r.stageId === 'build')!.id }, { status: 'pass', summary });
    await env.engine.idle();
  };
  /** The latest seat of `role` on S-1. */
  const seatOf = (role: SeatRole, persona = 'skeptic'): Seat => env.repo.seatsForTicket('S-1').findLast(s => s.role === role && s.persona === persona)!;
  return { ...env, built, seatOf };
}

export function openAsk(repo: Repo, ticket: string): Ask {
  const ask = repo.openAsks().find(a => a.ticket === ticket);
  if (!ask) throw new Error(`no open ask for ${ticket}`);
  return ask;
}

/** Answers the ticket's open ask as a human and waits for what follows; an approval that needs a reason (engine/why.ts) is given `test`. */
export async function answer(engine: Engine, repo: Repo, ticket: string, text: string, note?: string): Promise<void> {
  const ask = openAsk(repo, ticket);
  await engine.answerAsk(ask.id, { answer: text, note, ...(needsWhy(ask, text) ? { why: 'test' } : {}) });
  await engine.idle();
}

/** The text of the last `prompt` call herdr got (a real agent's launch prompt, an answer, a nudge); empty when it got none. */
export const lastPrompt = (herdr: MockHerdr): string => String(herdr.calls.findLast(c => c.method === 'prompt')?.args[1] ?? '');

export const runDirOf = (run: StageRun): string => runDir(run.ticket, run.n, run.stageId);
/** Where the daemon keeps the run's feedback and its result: in the ticket folder, not in the run directory. */
export const feedbackPath = (run: StageRun): string => feedbackFile(run.ticket, run.n, run.stageId);
export const resultPath = (run: StageRun): string => resultFile(run.ticket, run.n, run.stageId);

/** Makes the run directory `<n>-<stageId>` of the ticket impossible to create: a file is in its place. */
export function blockRunDir(key: string, n: number, stageId: string): void {
  mkdirSync(ticketDir(key), { recursive: true });
  writeFileSync(join(ticketDir(key), `${String(n).padStart(2, '0')}-${stageId}`), 'not a directory');
}

/**
 * A `done --status pass` of the live run as an agent that audited itself makes it (Task A2), and what follows: a one-criterion `trace.json`
 * in the run directory, the report, and, when that is refused as `audit_required`, the report again. For a test that drives a stage with
 * an editing persona by hand with the self-audit on.
 */
export async function passAudited(env: { engine: Engine; repo: Repo }, summary = 'ok'): Promise<void> {
  const run = liveRun(env.repo);
  writeFileSync(join(runDirOf(run), 'audit.txt'), 'audited');
  writeFileSync(join(runDirOf(run), 'trace.json'), JSON.stringify({ criteria: [{ id: 'AC-1', evidence: [{ kind: 'output', path: 'audit.txt' }] }] }));
  const report = () => env.engine.agentDone({ runId: run.id }, { status: 'pass', summary });
  await report().catch(e => {
    if ((e as { code?: string }).code !== 'audit_required') throw e;
    return report();
  });
  await env.engine.idle();
}

let edits = 0;
/**
 * The ticket's agent changes a file of its first worktree, so that worktree's tree is a new one: what an agent does between two rounds.
 * A test that fails a stage's rounds one after another, or passes a stage again after a reject, calls it before each report: a stage
 * that edits code and comes back with the same trees is stopped for no progress (Task A3).
 */
export function edited(env: { repo: Repo; git: FakeGit }, key: string): void {
  env.git.edit(env.repo.worktreesFor(key)[0]!.path, [{ path: 'src/edited.ts', status: 'M', sha: `e${++edits}` }]);
}

export function liveRun(repo: Repo): StageRun {
  const run = repo.liveRuns()[0];
  if (!run) throw new Error('no live run');
  return run;
}

/** Opens seats of `role`, one per persona, on the ticket's open run, as a panel or a judged stage does; the pass that follows the operation starts those that may start. */
export async function seated(env: { engine: Engine; repo: Repo }, key: string, role: SeatRole, personas: string[]): Promise<Seat[]> {
  const seats = await env.engine.op(core => openSeats(core, core.ticket(key), openRun(env.repo, key)!, role, personas));
  return seats.map(s => env.repo.getSeat(s.id)!);
}

/** Makes the ticket's open run one without a persona and without a pane, as a panel's is: it is no agent, and no review looks at it. */
export function asPanel(env: { repo: Repo; herdr: MockHerdr }, key: string): StageRun {
  const run = openRun(env.repo, key)!;
  if (run.paneId) env.herdr.killPane(run.paneId);
  env.repo.updateRun(run.id, { persona: null, paneId: null });
  return env.repo.getRun(run.id)!;
}

function withEntry<T>(table: Partial<Record<SeatRole, T>>, role: SeatRole, fn: T): void {
  const had = table[role];
  table[role] = fn;
  restores.push(() => {
    if (had) table[role] = had;
    else delete table[role];
  });
}
/** Puts a test's settler in for `role`; `teardown` puts back the one that was there (seats.ts keeps them in module state). */
export const withSettler = (role: SeatRole, fn: Settler): void => withEntry(settlers, role, fn);
/** As `withSettler`, for a vetter. */
export const withVetter = (role: SeatRole, fn: Vetter): void => withEntry(vetters, role, fn);

export function teardown(): void {
  disarmCrashPoints();
  crashing = false;
  for (const restore of restores.splice(0).reverse()) restore();
  for (const h of herdrs.splice(0)) h.cleanup();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  removeTempProjects();
  if (savedStateDir === undefined) delete process.env.DROVER_STATE_DIR;
  else process.env.DROVER_STATE_DIR = savedStateDir;
}
