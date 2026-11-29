/**
 * Between a stage's check and its pass (spec section 12, "After a stage"): the check of the stage's
 * diff against the policy, then the gate, then the stage's commit, made by the daemon and never by
 * the agent. The order after a reported pass is: check, diff check, gate, commit, pass.
 *
 * All git work runs outside the engine's queue, one piece per run at a time (`Core.startJob`), and
 * what it finds is applied by a queued operation that discards it when the run moved on meanwhile.
 * Nothing here is remembered in memory across those steps but the pass being carried out: a daemon
 * that stops in between goes on from the store (a `checking` run is checked again, an approved gate's
 * answer is carried out again), and each step can be repeated.
 *
 * Kept per run, in the daemon-only part of the ticket folder (`<ticket>/diffs/`): the base each
 * worktree's diff is taken from, the end state once it was judged and accepted, and the findings of
 * its open diff ask.
 */
import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { ctlDir } from '../agents/channel';
import { SKIPPED } from '../daemon/secrets';
import type { PaneInfo } from '../herdr/driver';
import { ticketDir } from '../paths';
import { inside, real } from '../policy/actions';
import { fold } from '../policy/glob';
import { checkDiff, isTestFile, MAX_SHOWN, type StageDiff, type Violation } from '../policy/diff';
import type { RunPolicy } from '../policy/evaluate';
import { policyFor } from '../policy/run-policy';
import { widen } from '../policy/scope';
import type { Repo } from '../store/repo';
import type { Actor, Ask, Proof, Stage, StageRun, Ticket, Worktree } from '../types';
import { afterCommit } from './after';
import { dropCcWrites } from './agent-files';
import { backToWork, holdAtGate, insertAsk, logApplied, unapplied } from './asks';
import { CHECK_PGID, normalise } from './check';
import { type Job, rootGone } from './commands';
import { cancel, closePane, restartStage } from './control';
import type { Core } from './core';
import { crashPoint } from './crashpoint';
import { message } from './errors';
import { keepFile, note, ownDir, readKept, runPath } from './folder';
import { type Change, type Checkout, type Committed, type Facts, stagedTree } from './git';
import { judgeHolds } from './judging';
import { panelRejects } from './panel';
import { feedbackAfter } from './recovery';
import { editsCode, keepRound, rejectedTrees } from './kept';
import { markTouched } from './reject-notes';
import { recordsBase, recordsHold } from './records';
import { stopStage } from './rounds';
import { rulesBase, rulesHold, rulesReported } from './rules';
import { stagePanelHolds } from './stage-panel';
import { runTo, ticketTo } from './transitions';
import { gitEntry, isGitEntry, neverCtx, watchedFiles as look } from './watched';
import { orderedWorktrees } from './worktrees';

/**
 * A worktree at one moment: its tree, what git ignores in it, and its watched files with a fingerprint
 * each (null: not known, and `unwatched` says why). `dir` tells a folder made anew. `blocked`: every
 * folder in it that could not be read. `at`: its head and branch, kept with a judged end. `presentSkip`: the skip-worktree entries of a
 * sparse checkout its snapshot took as files (git.ts `snapshot`); a base's is what every later snapshot of the run is given.
 */
interface State {
  tree: string | null; ignored: string[]; watched: Record<string, string> | null; unwatched?: string; blocked?: string[]; dir: string; at?: string; presentSkip?: string[];
}
interface Base extends State { head: string | null; setupDone: boolean }
/**
 * `hooked`: per repo, the tree a commit hook made of the judged one, whose difference the open ask is about. `checked`: the trees
 * (`trees`) the stage's check last passed on, taken in its job right before its commands (`checkedTrees`): the ones that check vouches
 * for. `stale`: the round in which a judged tree last differed from `checked` and the check was run again (`applyDiff`).
 * `committing`: per repo, the head `commitJob` saw right before it ran `git commit` there, until that commit is applied.
 * `made`: per repo, the commit the daemon made for the run (its last), kept once applied. `meantToGo`: the round and stop count of the
 * run when the daemon set out to close its pane for the commit (`closeAwaited`).
 */
interface Rec {
  base: Record<string, Base>; end?: Record<string, State>; asked?: Violation[]; hooked?: Record<string, string>; checked?: string; stale?: number;
  committing?: Record<string, string>; made?: Record<string, string>; meantToGo?: string;
}
/** `gone`: the worktree is no longer a folder of its own. `listed`: its watched files, to stand in for a base that has none. */
type Found = Record<string, { diff: StageDiff; end: State; gone?: true; listed?: Record<string, string> }>;
/** What a diff job found; `same`: every worktree is as the run's accepted end has it (asked only while the run's pane waits to be closed). */
type Read = Found | 'same';
interface Ctl { signal: AbortSignal; until: number }

const MAX_ASKED = 100;
const MAX_BLOCKED = 200; // unreadable folders git is asked about; any beyond them stay findings
const BASE_MS = 30_000;
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const FIXED_ANSWERS = ['look again', 'reject', 'cancel'];

const named = (ticket: Ticket, run: StageRun): string => join(ticketDir(ticket.key), 'diffs', basename(runPath(ticket.key, run.n, run.stageId)));
const indexFile = (ticket: Ticket, run: StageRun, repo: string): string => `${named(ticket, run)}.${repo}.index`;

function readRec(ticket: Ticket, run: StageRun): Rec | null {
  const text = readKept(`${named(ticket, run)}.json`);
  return text === undefined ? null : JSON.parse(text);
}

/**
 * The trees of the run's diff in `repo`'s worktree as its record holds them: the base recorded at its
 * launch (`recordBase`) and the end judged and accepted, each null when none was recorded.
 */
export function runTrees(ticket: Ticket, run: StageRun, repo: string): { base: string | null; end: string | null } {
  const rec = readRec(ticket, run);
  return { base: rec?.base[repo]?.tree ?? null, end: rec?.end?.[repo]?.tree ?? null };
}

/**
 * The tree of the worktree as it is now, taken as the run's snapshots are (its base's sparse entries
 * given), on an index file of its own so that no diff or check job of the run shares it; null when it
 * cannot be taken. Bounded like the base (BASE_MS). It does not enter the engine's queue itself: its
 * caller runs it inside `engine.op`, as `ticket.diff` does.
 */
export async function treeNow(core: Core, ticket: Ticket, run: StageRun, wt: Worktree): Promise<string | null> {
  const { git } = core.deps;
  const gitDir = ownDir(wt.path) ? await git.gitDir(ticket.config!.repos[wt.repo]!, wt.path) : null;
  if (gitDir === null) return null;
  const index = `${named(ticket, run)}.${wt.repo}.now.index`;
  mkdirSync(dirname(index), { recursive: true });
  try {
    const ctl = { signal: new AbortController().signal, until: Date.now() + BASE_MS };
    // A commit of the run may be under way: its lock is not this look's to remove (`keepLock`).
    return (await git.snapshot({ path: wt.path, gitDir, ...ctl }, index, { presentSkipAtBase: readRec(ticket, run)?.base[wt.repo]?.presentSkip, keepLock: true }))?.tree ?? null;
  } finally {
    rmSync(index, { force: true });
  }
}

const writeRec = (ticket: Ticket, run: StageRun, rec: Rec): void => keepFile(`${named(ticket, run)}.json`, `${JSON.stringify(rec)}\n`);

/**
 * Work outside the queue with a time limit and a way to end it. Work that throws is not left hanging
 * and not tried again in silence: it is said in the daemon's log and ends as `failed` makes of it, a
 * diff nobody could read or a commit that was refused, which goes the way those go.
 */
function job<T>(ms: number, failed: (e: unknown) => T, work: (ctl: Ctl) => Promise<T>): Job<T> {
  const abort = new AbortController();
  const outcome = work({ signal: abort.signal, until: Date.now() + ms }).catch(e => {
    console.error('drover: git work for a stage failed:', e);
    return failed(e);
  });
  return { outcome, kill: () => abort.abort() };
}

/** The watched files of the run's worktrees, by worktree path, each with its fingerprint (watched.ts); null when they are not known. */
export async function watchedFiles(policy: RunPolicy, hookDirs: string[]): Promise<Record<string, Record<string, string>> | null> {
  const found = await look(policy, hookDirs);
  return 'files' in found ? found.files : null;
}

/** The folder `core.hooksPath` names, as a real path, when it lies in the worktree. */
function hooksDir(wt: Worktree, facts: Facts | null): string | null {
  if (!facts?.hooksPath) return null;
  const dir = resolve(real(wt.path), facts.hooksPath);
  return inside(fold(real(wt.path)), fold(dir)) ? dir : null; // the volume may ignore case
}

const dirId = (path: string): string => {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return st ? `${st.ino}:${st.birthtimeMs}` : '';
};

interface Seen { co: Checkout | null; facts: Facts | null; state: State; gone: boolean }

/** The worktree's own `.git`, and every `.git` entry `known` names (what stands where a submodule's checkout goes), added to its watched files. */
function withRepositories(wt: Worktree, watched: Record<string, string>, known: string[]): Record<string, string> {
  const out: Record<string, string> = { ...watched, '.git': gitEntry(join(wt.path, '.git'), true) };
  for (const rel of known) if (rel !== '.git' && !Object.hasOwn(watched, rel)) out[rel] = gitEntry(join(wt.path, rel));
  return out;
}

/**
 * Looks at each worktree as it is now. Git is reached through the worktree's git directory as the
 * main repository names it (`GitReader.gitDir`). `snap`: whether a worktree's tree is taken; else only
 * its head and branch are read. A worktree that is no longer a folder of its own (a link, a file,
 * nothing) is not looked at: `gone`. `base`: the run's base, whose `presentSkip` each snapshot is given.
 */
async function survey(
  core: Core, ticket: Ticket, run: StageRun, worktrees: Worktree[], policy: RunPolicy, ctl: Ctl, snap: (wt: Worktree) => boolean, base?: Record<string, Base>,
): Promise<Record<string, Seen>> {
  const { git } = core.deps;
  const seen: Record<string, Seen> = {};
  for (const wt of worktrees) {
    const gone = !ownDir(wt.path);
    const gitDir = gone ? null : await git.gitDir(ticket.config!.repos[wt.repo]!, wt.path);
    const co = gitDir === null ? null : { path: wt.path, gitDir, ...ctl };
    seen[wt.repo] = { co, facts: co && await git.facts(co), state: { tree: null, ignored: [], watched: null, dir: dirId(wt.path) }, gone };
  }
  if (worktrees.some(wt => seen[wt.repo]!.gone)) return seen;
  const hooks = worktrees.flatMap(wt => hooksDir(wt, seen[wt.repo]!.facts) ?? []);
  // Hooks kept in a folder the walk does not enter (a dependency folder) cannot be watched: the files then count as not known.
  const skipped = hooks.find(dir => dir.split('/').some(part => SKIPPED.includes(part)));
  const watched = skipped !== undefined ? { unseen: `the hooks are kept in a dependency or build folder, which is not looked through (${skipped.slice(-80)})` }
    : await look(policy, hooks, ctl);
  for (const wt of worktrees) {
    const { co, state } = seen[wt.repo]!;
    if ('unseen' in watched) state.unwatched = watched.unseen;
    let submodules: string[] = [];
    if (co && snap(wt)) {
      const index = indexFile(ticket, run, wt.repo);
      mkdirSync(dirname(index), { recursive: true });
      const shot = await git.snapshot(co, index, { presentSkipAtBase: base?.[wt.repo]?.presentSkip });
      rmSync(index, { force: true });
      if (shot) Object.assign(state, { tree: shot.tree, ignored: shot.ignored, presentSkip: shot.presentSkip });
      submodules = shot?.submodules ?? [];
    }
    // Repositories inside the worktree: its own `.git`, and what stands where each submodule's checkout goes (the walk skips some folders).
    if ('files' in watched) state.blocked = watched.blocked[wt.path] ?? [];
    if ('files' in watched) state.watched = withRepositories(wt, watched.files[wt.path] ?? {}, submodules.map(sub => `${sub}/.git`));
  }
  return seen;
}

// ---- the base ----

/** The record of the ticket's latest run before `run` that has one. */
function previous(core: Core, ticket: Ticket, run: StageRun): Rec | null {
  for (const earlier of core.deps.repo.runsFor(ticket.key).filter(r => r.n < run.n).reverse()) {
    const rec = readRec(ticket, earlier);
    if (rec) return rec;
  }
  return null;
}

/**
 * Records the base of the run's diff, per worktree, right before its agent starts (after any setup,
 * so what setup changed is not held against the agent). It is the state the ticket's run before it
 * was judged at and accepted (after a commit: the committed tree), so whatever changed in the
 * worktree after that judgement shows in this run's diff; or, when that run was never judged, that
 * run's own base, so its changes are still judged. A fresh snapshot is taken when there is neither,
 * when setup ran in the worktree since the judgement, or when the worktree's folder was made anew.
 *
 * This runs inside the queue, as the launch it is part of does, with a limit of 30 s in all. A base
 * that could not be taken or kept is logged and the agent starts all the same: its diff then cannot
 * be read, which the diff check takes to the human.
 */
export async function recordBase(core: Core, ticket: Ticket, run: StageRun): Promise<void> {
  const { repo } = core.deps;
  const worktrees = orderedWorktrees(repo, ticket);
  // No agent is started in a worktree that is not a folder of its own: the launch fails, with this as its reason.
  const bad = worktrees.find(wt => !ownDir(wt.path));
  if (bad) throw new Error(`the worktree for ${bad.repo} at ${bad.path} is not a folder of its own (it is a link, a file, or gone)`);
  try {
    rulesBase(core, ticket, run); // which linter programs are there before the ticket's first agent (rules.ts)
    const prev = previous(core, ticket, run);
    const carried = (wt: Worktree): State | undefined => {
      const before = prev?.base[wt.repo];
      const end = prev?.end?.[wt.repo];
      const state = end && !before?.setupDone && wt.setupDone ? undefined : end ?? before;
      return state && state.tree !== null && state.dir === dirId(wt.path) ? state : undefined;
    };
    const ctl = { signal: new AbortController().signal, until: Date.now() + BASE_MS };
    // A carried state without its watched files (they could not be listed then) is not carried on as it is: they are listed now.
    const seen = await survey(core, ticket, run, worktrees, policyFor(core.deps, ticket, run, false), ctl, wt => !carried(wt)?.watched);
    writeRec(ticket, run, { base: Object.fromEntries(worktrees.map(wt => {
      const now = seen[wt.repo]!;
      const kept = carried(wt);
      const state: State = !kept ? now.state : kept.watched ? kept : { ...kept, watched: now.state.watched, unwatched: now.state.unwatched };
      return [wt.repo, { ...state, head: now.facts?.head ?? null, setupDone: wt.setupDone }];
    })) });
    await recordsBase(core, ticket, run); // for a pr run: which repos had ARCHITECTURE.md or docs/decisions when the ticket started (records.ts)
  } catch (e) {
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'base.error', reason: `run ${run.id}: ${message(e)}` });
  }
}

// ---- the diff check ----

function changed(base: Record<string, string>, end: Record<string, string>): Change[] {
  const out: Change[] = [];
  for (const path of Object.keys(end)) if (base[path] !== end[path]) out.push({ path, status: Object.hasOwn(base, path) ? 'M' : 'A', sha: end[path]! });
  for (const path of Object.keys(base)) if (!Object.hasOwn(end, path)) out.push({ path, status: 'D' });
  return out;
}

const NO_DIFF: StageDiff = {
  runId: 0, changes: [], added: [], merges: 0, headMoved: false, branch: null, readable: false, baseTops: [], ignored: [], watched: [], unseen: null, blocked: [], hooksPath: null,
};

/** One worktree's diff from its base to what `now` shows; not `readable` when any part of it could not be read. */
async function compare(core: Core, run: StageRun, policy: RunPolicy, wt: Worktree, main: string, base: Base | undefined, now: Seen): Promise<StageDiff> {
  const { git } = core.deps;
  const { co, facts, state } = now;
  const diff: StageDiff = { ...NO_DIFF, runId: run.id, branch: facts?.branch ?? null };
  // What is known of repositories inside the worktree is said also when the rest cannot be read: one of them is the usual cause.
  // (Not as removed, though, when the worktree could not be taken in: the submodule paths are then simply not known.)
  let watched = base?.watched && state.watched ? changed(base.watched, state.watched).filter(c => state.tree !== null || !(c.status === 'D' && isGitEntry(c.path))) : [];
  // A repository in a folder git ignores is a tool's checkout (`.terraform/modules`, `deps`, `node_modules`): git does not go into ignored
  // folders, so it is no finding. Asked of git through the main repository, with the patterns of the worktree.
  const nested = watched.filter(c => isGitEntry(c.path) && c.path !== '.git').map(c => `${dirname(c.path)}/`);
  const shut = (state.blocked ?? []).filter(dir => dir !== '.').slice(0, MAX_BLOCKED);
  const asked = [...nested, ...shut.map(dir => `${dir}/`)];
  const ignored = asked.length && co ? await git.ignored(wt.path, asked, main) ?? [] : [];
  watched = watched.filter(c => !(isGitEntry(c.path) && ignored.includes(`${dirname(c.path)}/`)));
  // A folder nobody can read is no finding when git ignores it (git does not go into it, and holds nothing of it), nor when it could
  // not be read when the stage started either and the base tree holds nothing of it: nobody on the ticket made it so, and nothing of it
  // is committed. (A container's data folder, owned by another user, is the usual one.) Whether a tree holds it is asked of git; when
  // that cannot be known the folder stays a finding.
  const before = shut.filter(dir => base?.blocked?.includes(dir) && !ignored.includes(`${dir}/`));
  const held = !before.length ? [] : co && base?.tree ? await git.holds(co, base.tree, before) : null;
  diff.blocked = (state.blocked ?? []).filter(dir => !shut.includes(dir) || !(ignored.includes(`${dir}/`) || (before.includes(dir) && held !== null && !held.includes(dir))));
  const unread = (unreadable: string): StageDiff => ({ ...diff, unreadable, watched });
  if (!base || base.tree === null) return unread('no base was recorded for this worktree when the stage started');
  if (base.dir !== state.dir) return unread('the worktree\'s folder was replaced since the stage started');
  if (!co || !facts) return unread('git could not read the worktree\'s repository');
  if (state.tree === null) return unread('git could not take in the worktree as it is (a folder holding a .git without a commit does this, and so does a file name that is not UTF-8)');
  const changes = await git.changes(co, base.tree, state.tree);
  if (!changes) return unread('the changes could not be listed (more than 200 changed links, a file name that is not UTF-8, or git ran out of time)');
  const ctx = neverCtx(policy);
  const tests = changes.filter(c => c.status !== 'D').flatMap(c => [c.path, ...(c.from === undefined ? [] : [c.from])]).filter(rel => isTestFile(ctx, real(wt.path), rel));
  const added = tests.length ? await git.addedLines(co, base.tree, state.tree, tests) : [];
  const tops = await git.tops(co, base.tree);
  const merges = base.head !== null && facts.head !== null && base.head !== facts.head ? await git.merges(co, base.head, facts.head) : 0;
  if (!added) return unread('what the stage added to test files could not be read (more than 8 MiB, or git ran out of time)');
  if (!tops || merges === null) return unread('the stage\'s base is gone from the repository, or git ran out of time');
  const hooks = hooksDir(wt, facts);
  return {
    ...diff, readable: true, changes, added, merges, headMoved: base.head !== facts.head,
    baseTops: [...tops, ...base.ignored.map(p => p.split('/')[0]!)],
    ignored: state.ignored.filter(p => !base.ignored.includes(p)),
    watched,
    unseen: state.watched === null ? state.unwatched ?? 'not known'
      : base.watched === null ? `they were not listed when the stage started (${base.unwatched ?? 'not known'}); they are listed now, and compared from here on: look again` : null,
    hooksPath: hooks === null ? null : hooks.slice(real(wt.path).length + 1),
  };
}

const where = (facts: Facts | null): string => `${facts?.head} ${facts?.branch}`;

/** Whether the worktree is now exactly as `end`, the state the run's diff check judged and accepted, has it: nothing to judge again. */
function asJudged(end: State | undefined, now: Seen): boolean {
  const s = now.state;
  return !!end && !now.gone && s.tree !== null && s.tree === end.tree && s.dir === end.dir && end.at === where(now.facts)
    && !!s.watched && !!end.watched && same(s.watched, end.watched)
    && JSON.stringify([s.ignored, s.blocked ?? []]) === JSON.stringify([end.ignored, end.blocked ?? []]);
}

/**
 * Reads the run's diff. `quick`: the diff was judged and accepted already, and this look only comes
 * because the run's pane could not be confirmed closed for its commit: when every worktree is still
 * what was judged (its tree, head and branch, ignored entries, watched files, unreadable folders),
 * nothing is compared or judged again (`same`).
 */
function diffJob(core: Core, ticket: Ticket, run: StageRun, stage: Stage, quick: boolean): Job<Read> {
  const worktrees = orderedWorktrees(core.deps.repo, ticket);
  const policy = policyFor(core.deps, ticket, run, false);
  const rec = readRec(ticket, run);
  const broken = (e: unknown): Found => Object.fromEntries(worktrees.map(wt => [wt.repo, {
    diff: { ...NO_DIFF, runId: run.id, branch: wt.branch, unreadable: `drover failed while reading it (${message(e).slice(0, 200)}; see daemon.log)` },
    end: { tree: null, ignored: [], watched: null, dir: '' },
  }]));
  return job(stage.timeoutMin * 60_000, broken, async ctl => {
    const seen = await survey(core, ticket, run, worktrees, policy, ctl, () => true, rec?.base);
    if (quick && rec?.end && worktrees.every(wt => asJudged(rec.end![wt.repo], seen[wt.repo]!) && ownDir(wt.path))) return 'same';
    const found: Found = {};
    for (const wt of worktrees) {
      const now = seen[wt.repo]!;
      const base = rec?.base[wt.repo];
      const diff = now.gone ? { ...NO_DIFF, runId: run.id } : await compare(core, run, policy, wt, ticket.config!.repos[wt.repo]!, base, now);
      found[wt.repo] = { diff, end: { ...now.state, at: where(now.facts) } };
      // Swapped while it was read: what was read is of no folder in particular.
      if (now.gone || !ownDir(wt.path) || dirId(wt.path) !== now.state.dir) found[wt.repo]!.gone = true;
      if (base && base.watched === null && now.state.watched) found[wt.repo]!.listed = now.state.watched;
    }
    return found;
  });
}

/**
 * What `look` of a check job (loop.ts `runCheckSteps`) gives: the trees of the ticket's worktrees as
 * the check is about to run on them, in the form `trees` gives a judged end. Null when one cannot be
 * taken. Built inside the queue; the function it returns runs in the check job, and does git work only.
 */
export function checkedTrees(core: Core, ticket: Ticket, run: StageRun): (ctl: Ctl) => Promise<string | null> {
  const { git } = core.deps;
  const base = readRec(ticket, run)?.base;
  const worktrees = orderedWorktrees(core.deps.repo, ticket).map(wt => ({ wt, main: ticket.config!.repos[wt.repo]!, index: indexFile(ticket, run, wt.repo), presentSkipAtBase: base?.[wt.repo]?.presentSkip }));
  return async ctl => {
    const end: Record<string, State> = {};
    for (const { wt, main, index, presentSkipAtBase } of worktrees) {
      const gitDir = ownDir(wt.path) ? await git.gitDir(main, wt.path) : null;
      if (gitDir === null) return null;
      mkdirSync(dirname(index), { recursive: true });
      const shot = await git.snapshot({ path: wt.path, gitDir, ...ctl }, index, { presentSkipAtBase });
      rmSync(index, { force: true });
      if (!shot) return null;
      end[wt.repo] = { tree: shot.tree, ignored: [], watched: null, dir: '' };
    }
    return trees(end);
  };
}

/**
 * The trees of the ticket's worktrees as they are now, in the form `judged` gives, taken inside the queue as `recordBase` takes a
 * base: what a judge is seated on (seats.ts). Null when one cannot be taken.
 */
export const treesNow = (core: Core, ticket: Ticket, run: StageRun): Promise<string | null> =>
  checkedTrees(core, ticket, run)({ signal: new AbortController().signal, until: Date.now() + BASE_MS }).catch(() => null);

/**
 * The stage's condition holds (its check passed, or it has none): its diff is read, outside the
 * queue, and judged (`applyDiff`). The proof is kept on the run, which stays `checking`: a daemon
 * that stops meanwhile goes on from here without running the check again. `checked`: for a check
 * that has just passed, the trees it ran on (`checkedTrees`).
 */
export function diffCheck(core: Core, ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string, checked?: string | null): void {
  // The check has just passed (the run had no proof): it vouches for the trees it ran on, and only those (`applyDiff`).
  if (proof === 'verified' && run.proof === null) writeRec(ticket, run, { ...(readRec(ticket, run) ?? { base: {} }), checked: checked ?? undefined, end: undefined });
  core.deps.repo.updateRun(run.id, { proof, summary });
  if (core.hasCheck(run.id)) return;
  core.startJob(run.id, diffJob(core, ticket, run, stage, closeAwaited(core, run.id)), found => applyDiff(core, run.id, run.round, found));
}

/** One ask of kind `diff` for `all`: at most 100 at a time, its subject their keys; when one cannot be approved, the answers are look again, reject and cancel. */
function raise(core: Core, ticket: Ticket, run: StageRun, title: string, all: Violation[], keep: Omit<Rec, 'asked'>): void {
  const { repo } = core.deps;
  const asked = all.slice(0, MAX_ASKED);
  const fixed = asked.some(v => v.fixed);
  const shown = (s: string): string => s.replace(UNPRINTABLE, '?').slice(0, MAX_SHOWN);
  const lines = asked.map(v => `${v.reason}: ${shown(v.repo)}:${shown(v.path)}: ${shown(v.detail)}${v.fixed ? ' (cannot be approved)' : ''}`);
  if (all.length > asked.length) lines.push(`and ${all.length - asked.length} more, shown once these are answered`);
  if (fixed) lines.unshift(keep.hooked ? HOOK_FIXED : FIXED);
  if (run.persona === null) lines.unshift(NO_WRITER);
  writeRec(ticket, run, { ...keep, asked });
  closeWaitOver(core, run.id); // the time the human takes is not held against the pane
  repo.atomically(() => {
    ticketTo(repo, ticket.key, 'waiting_human');
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'diff.hold', reason: `${run.stageId}: ${all.length}` });
    insertAsk(core, {
      ticket: ticket.key, runId: run.id, type: fixed ? 'choice' : 'approve', title, body: lines.join('\n'),
      options: !fixed ? [] : keep.hooked ? ['reject', 'cancel'] : FIXED_ANSWERS, kind: 'diff', subject: JSON.stringify(asked.map(v => v.key)),
    }, 'daemon');
  });
}

/**
 * What the run's diff check last judged and accepted, as one text: each worktree's tree. A gate's ask
 * keeps it as its `subject` (`holdAtGate`): that is what the human is shown and approves.
 */
export function judged(ticket: Ticket, run: StageRun): string | null {
  const end = readRec(ticket, run)?.end;
  return end ? trees(end) : null;
}

/** The commit the daemon made for the run in `repo` (stage-diff.ts `applyCommit`), when it made one: the only commit of its own a run puts on a branch. */
export const madeFor = (ticket: Ticket, run: StageRun, repo: string): string | undefined => readRec(ticket, run)?.made?.[repo];

/**
 * The head drover last committed or judged in `repo` among `runs` (the ticket's, oldest first): of the newest run that has one, the
 * commit it made there, else the head its accepted end was judged at. Undefined when no run has either as a commit id.
 */
export function lastHead(ticket: Ticket, runs: StageRun[], repo: string): string | undefined {
  for (const run of [...runs].reverse()) {
    const rec = readRec(ticket, run);
    const head = [rec?.made?.[repo], rec?.end?.[repo]?.at?.split(' ')[0]].find(h => h !== undefined && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(h));
    if (head) return head;
  }
  return undefined;
}

/** Each repo's tree as one text: the JSON of `[repo, tree]` pairs sorted by repo. What a run keeps of trees is in this form (`audit.trees`, `lastTrees`, a gate's subject). */
export const treesOf = (trees: Record<string, string | null>): string => JSON.stringify(Object.keys(trees).sort().map(name => [name, trees[name]]));
const trees = (end: Record<string, State>): string => treesOf(Object.fromEntries(Object.entries(end).map(([name, state]) => [name, state.tree])));

/**
 * The gate's approval that stands for the run now: its latest gate ask, approved and carried out,
 * while the run has not worked again since it came to that gate. It approves one reported pass. A run
 * that is `working` again has its `gateAt` cleared (`runTo`), and so has one whose agent was given an
 * answer since (`deliver`): the approval is void and the next reported pass comes to the gate again.
 * Read from the store alone: the run's `gateAt`, and the ask with its `subject` (`judged`).
 */
export function approval(core: Core, run: StageRun): Ask | undefined {
  const gate = core.deps.repo.asksFor(run.id).filter(a => a.kind === 'gate').at(-1);
  return run.gateAt !== null && gate?.answer === 'approve' && gate.appliedAt !== null ? gate : undefined;
}

/** Whose pass an ungated run's is: its persona's, or the daemon's for a run without one (a panel's, whose verdict the daemon computed). */
const passer = (run: StageRun): Actor => (run.persona === null ? 'daemon' : `persona:${run.persona}`);

const granted = (core: Core, ticket: Ticket): string[] =>
  core.deps.repo.grantsForTicket(ticket.key).filter(g => g.state === 'granted' && g.key.startsWith('diff:')).map(g => g.key);

/**
 * A read diff, judged inside the queue; discarded when it was killed, or its run is no longer
 * `checking` in that round, or its ticket no longer active (the next review reads it again when it is
 * still wanted). A worktree that is no longer a folder of its own ends the run (`rootGone`). No
 * finding (or `same`: nothing changed since none was found): the end state is kept as accepted and the
 * stage goes on, to its gate or to its commit and pass. Findings: the run stays `checking`, the ticket
 * waits on the human, and one ask lists them (`raise`).
 *
 * The stage's check passed on the trees it ran on (`Rec.checked`), and vouches for those only. Other
 * trees, which the agent made since its check started (it runs until its pane is closed for the
 * commit) or the check itself wrote, are not committed or gated on that proof once they have no
 * finding left: it is cleared, and the
 * next review runs the check again (engine.ts `considerCheck`), whose pass has the diff judged again.
 * A check that fails then sends the run back as any failed check. The second time in a row in one
 * round, the stage stops for the human: a check that writes files git does not ignore makes every
 * tree differ from the one it ran on, and would run again for ever.
 */
async function applyDiff(core: Core, runId: number, round: number, found: Read | null): Promise<void> {
  const { repo } = core.deps;
  const run = repo.getRun(runId)!;
  const ticket = core.ticket(run.ticket);
  if (!found || run.state !== 'checking' || run.round !== round || ticket.state !== 'active') {
    const reason = `diff of run ${run.id} round ${round}${found ? '' : ' (killed)'}: run is ${run.state} in round ${run.round}, ticket is ${ticket.state}`;
    return repo.log({ ticket: ticket.key, actor: 'daemon', action: 'diff.discard', reason });
  }
  try {
    const stage = core.stage(ticket, run.stageId);
    if (found !== 'same') {
      const worktrees = orderedWorktrees(repo, ticket);
      const gone = worktrees.find(wt => found[wt.repo]?.gone);
      if (gone) return rootGone(core, ticket, run, gone.repo);
      const policy: RunPolicy = { ...policyFor(core.deps, ticket, run, false), grants: [] };
      const all = worktrees.flatMap(wt => (found[wt.repo] ? checkDiff(policy, wt, found[wt.repo]!.diff, granted(core, ticket)) : []));
      const rec = readRec(ticket, run) ?? { base: {} };
      // A base that had no list of its watched files gets the one made now: the next look compares from here.
      for (const wt of worktrees) if (found[wt.repo]?.listed && rec.base[wt.repo]) rec.base[wt.repo] = { ...rec.base[wt.repo]!, watched: found[wt.repo]!.listed!, unwatched: undefined };
      const end = Object.fromEntries(worktrees.flatMap(wt => (found[wt.repo] ? [[wt.repo, found[wt.repo]!.end]] : [])));
      const vouched = !!stage.check && run.proof === 'verified';
      const checked = vouched ? rec.checked : undefined;
      if (all.length) return raise(core, ticket, run, `${stage.id}: ${all.length} change(s) need your approval`, all, { base: rec.base, checked, meantToGo: rec.meantToGo });
      if (vouched && rec.checked !== trees(end)) {
        if (rec.stale === run.round) {
          writeRec(ticket, run, { ...rec, stale: undefined });
          return stopStage(core, ticket, run, stage, STALE, STALE_BODY);
        }
        writeRec(ticket, run, { ...rec, stale: run.round });
        repo.updateRun(run.id, { proof: null });
        return repo.log({ ticket: ticket.key, actor: 'daemon', action: 'check.stale', reason: `run ${run.id}: the worktree changed after its check started; the check runs again` });
      }
      writeRec(ticket, run, { base: rec.base, end, checked, meantToGo: rec.meantToGo }); // a pane meant to go is still meant to go
      markTouched(ticket, run, Object.fromEntries(worktrees.map(wt => [wt.repo, (found[wt.repo]?.diff.changes ?? []).flatMap(c => [c.path, ...(c.from === undefined ? [] : [c.from])])])));
      // A stage that edits code and was sent back by the review panel must change what was rejected: the same trees stop it here,
      // before its gate, its commit or the panel that follows (kept.ts). `more rounds` comes back to this line.
      if (editsCode(ticket, run) && trees(end) === rejectedTrees(repo, ticket, run)) return stopStage(core, ticket, run, stage, 'no progress', UNCHANGED(ticket.key));
    }
    if (await rulesHold(core, ticket, run, stage)) return; // the repo's dependency linter, as a second check, on a diff that was read and accepted (rules.ts)
    if (await recordsHold(core, ticket, run, stage)) return; // a pr run's decision records, for the important changes a human approved (records.ts)
    if (await panelRejects(core, ticket, run, stage)) return; // a panel's blocking verdict is applied only now, on a diff that was read and accepted (panel.ts)
    if (await judgeHolds(core, ticket, run, stage)) return; // and so is a judge's: a judged stage goes on only on its kept verdict of met (judging.ts)
    if (await stagePanelHolds(core, ticket, run, stage)) return; // a stage's own panel reads what was judged before its gate is asked (stage-panel.ts)
    const proof = run.proof ?? 'reported';
    const summary = run.summary ?? '';
    // A gate's approval is for the trees that were judged and shown then. It stands while the run has not worked again (`approval`) and
    // what is judged now is those same trees: its commit is being carried on (see `finishStage`). Otherwise the gate is asked again.
    const gate = approval(core, run);
    const approved = gate !== undefined && gate.subject !== null && gate.subject === judged(ticket, run);
    if (gate && !approved) repo.log({ ticket: ticket.key, actor: 'daemon', action: 'gate.void', reason: `${stage.id}: the worktree is no longer what was approved at the gate` });
    if (stage.gate === 'human' && !approved) return holdAtGate(core, ticket, run, stage, proof, summary);
    return await finishStage(core, ticket, run, stage, proof, summary, approved ? 'human' : passer(run));
  } catch (e) {
    core.failRun(ticket, run, e);
  }
}

/** The body of the stop of a stage that came back from the panel's reject with the same trees: what is so, and every way on. */
const UNCHANGED = (key: string): string => 'The worktrees are exactly as they were when the review panel last rejected them. Ways on: answer more rounds, and the agent must change a '
  + `file before it reports again; take over and change one yourself; or start a stage of your choice with drover ticket move ${key} <stage>.`;
const STALE = 'the worktree changed while its check ran';
const STALE_BODY = 'Twice in a row the worktree was not what the stage\'s check ran on when the diff was read after it passed. Either the agent kept '
  + 'changing files while the check ran, or the check itself writes files git does not ignore (snapshots, generated code, coverage): '
  + 'add those to .gitignore, then choose more rounds.';
const FIXED = 'Some of these cannot be approved. When their cause is gone, answer "look again" (the changes are read again; the agent is not told). Reject has the agent revert them all. Or cancel the ticket.';
const HOOK_FIXED = 'A commit hook made these changes, they are committed, and some cannot be approved. Reject stops the stage for you to take over, or cancel the ticket.';
const HOOK_STOP = 'a commit hook changed files that were not approved';
const NO_WRITER = 'No agent of this stage is allowed to write: its reviewers only read. These changed in the worktrees while it ran.';
const NO_WRITER_STOP = 'files changed while only reviewers ran';
const NO_WRITER_BODY = 'Nobody is told to revert these: no agent of this stage may write. Revert them by hand, then answer "more rounds": the changes are read again, and no reviewer runs again.';

/**
 * Carries out the answer to a diff ask, from `answer` or from recovery; each part can be repeated.
 * `approve`: every finding the ask listed is granted under its key (a file's for the rest of the
 * ticket, a path-`.` one for this run and that finding), a fence finding widens the fence and an
 * ask-first one becomes an important change approved later (`widen`); then the diff is checked again.
 * `look again` (offered when a finding cannot be approved): nothing is granted and the agent is told
 * nothing; the diff is read again, for when the human removed the cause.
 * `reject`: the run is `working` again with its round counted, and its agent is told to revert (the
 * list goes in a note: `deliveryText`) once the ticket has a slot; with no round left the stage stops
 * for the human instead. `cancel` cancels the ticket. On a run without a persona (a panel's) a reject
 * stops the stage at once: the human reverts by hand, and `more rounds` reads the changes again.
 *
 * An ask about what a commit hook put into a commit (`Rec.hooked`): `approve` takes the committed tree
 * as the stage's end and the stage goes on; `reject` stops the stage for the human (more rounds, take
 * over, cancel), since no agent can undo a commit.
 */
export async function answerDiff(core: Core, ticket: Ticket, run: StageRun, stage: Stage, ask: Ask): Promise<void> {
  const { repo } = core.deps;
  const rec = readRec(ticket, run);
  const proof = run.proof ?? 'reported';
  const summary = run.summary ?? '';
  if (ask.answer === 'cancel') return cancel(core, ticket, ask);
  if (ask.answer === 'look again') {
    repo.atomically(() => {
      ticketTo(repo, ticket.key, 'active');
      logApplied(repo, ask);
    });
    return diffCheck(core, core.ticket(ticket.key), run, stage, proof, summary);
  }
  if (ask.answer !== 'approve') {
    if (run.persona === null) { // a panel's run: there is no agent to send back, and running the reviewers again changes nothing
      repo.atomically(() => {
        logApplied(repo, ask);
        repo.markAsk(ask.id, 'delivered'); // its answer is for nobody (asks.ts `undeliveredAnswers`)
      });
      return stopStage(core, ticket, run, stage, NO_WRITER_STOP, `${NO_WRITER_BODY}\n${ask.body}`);
    }
    if (rec?.hooked || run.round >= stage.maxAttempts) {
      logApplied(repo, ask);
      return stopStage(core, ticket, run, stage, rec?.hooked ? HOOK_STOP : 'rounds used up', ask.body);
    }
    repo.atomically(() => {
      runTo(repo, run.id, 'working', { round: run.round + 1, proof: null });
      logApplied(repo, ask);
    });
    return backToWork(core, ticket, repo.getRun(run.id)!, repo.getAsk(ask.id)!);
  }
  const keys: unknown = JSON.parse(ask.subject ?? '[]');
  const asked = (rec?.asked ?? []).filter(v => Array.isArray(keys) && keys.includes(v.key) && !v.fixed);
  for (const v of asked) {
    if (v.path === '.') continue;
    if (v.reason === 'fence') widen(core.deps, ticket.key, { repo: v.repo, path: v.path });
    if (v.reason === 'ask_first') widen(core.deps, ticket.key, { repo: v.repo, path: v.path, category: v.detail.split('; ')[0]!, why: `approved at the ${stage.id} diff check`, reason: ask.why ?? undefined });
  }
  // A gated stage's commit was approved at its gate by the human, who now approves what the hook made of it too: the pass is theirs.
  const actor: Actor = approval(core, run) ? 'human' : passer(run);
  // What the hook committed is now the stage's end: the next stage starts from it.
  if (rec?.hooked && rec.end) {
    for (const [name, tree] of Object.entries(rec.hooked)) if (rec.end[name]) rec.end[name] = { ...rec.end[name]!, tree };
    writeRec(ticket, run, { base: rec.base, end: rec.end, made: rec.made }); // drover's own commit stays the run's (`lastHead`)
  }
  const have = repo.grantsForRun(run.id).filter(g => g.askId === ask.id).map(g => g.key);
  repo.atomically(() => {
    for (const v of asked) {
      if (!have.includes(v.key)) repo.insertGrant({ ticket: ticket.key, runId: run.id, kind: 'once', key: v.key, detail: JSON.stringify({ title: v.detail }), state: 'granted', askId: ask.id });
    }
    ticketTo(repo, ticket.key, 'active');
    logApplied(repo, ask);
  });
  if (rec?.hooked) return finishStage(core, core.ticket(ticket.key), run, stage, proof, summary, actor);
  diffCheck(core, core.ticket(ticket.key), run, stage, proof, summary);
}

// ---- the commit, and the pass ----

/**
 * `delta`: what a commit hook made of the judged tree, as a diff from it to the committed one (`committed`). `before`: the commit was
 * made by an earlier job of the run that was ended (`commitJob`). `gone`: as in `Found`.
 */
interface Made {
  made: { repo: string; sha: string; tree: string; committed?: string; delta?: StageDiff; before?: true }[];
  failed: { repo: string; changed: boolean; output: string } | null; gone?: string;
}

const same = (a: Record<string, string>, b: Record<string, string>): boolean =>
  Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(k => a[k] === b[k]);

/**
 * Commits each worktree's accepted end tree, in config order, as `<ticket key>: <stage id>`; stops
 * at the first that cannot be. Right before git commits, what no tree holds is looked at once more:
 * the `.git` entries and the watched files as they were judged (`before`), so a repository or a hook
 * file planted since the judgement refuses the commit and the diff is judged again. What a commit
 * hook made of the tree is read as a diff from the judged tree to the committed one.
 *
 * The head seen right before `git commit` runs is kept in the run's record (`committing`) until that
 * commit is applied. A job ended meanwhile (a pause, a daemon that stopped) may have committed all the
 * same: when the next job finds the head moved, on the ticket's branch, from that one to a commit whose
 * one parent it is and whose subject is the stage's, that commit is the one the ended job made. It is not made again; it is
 * taken as made here, and what a hook changed in it is judged as for any other.
 */
function commitJob(core: Core, ticket: Ticket, run: StageRun, stage: Stage): Job<Made | null> {
  const { repo, git } = core.deps;
  const worktrees = orderedWorktrees(repo, ticket);
  const rec = readRec(ticket, run);
  const end = rec?.end ?? {};
  const policy = policyFor(core.deps, ticket, run, false);
  const pgidFile = join(ctlDir(run.id), CHECK_PGID);
  const done: Made = { made: [], failed: null };
  const broken = (e: unknown): Made => ({ ...done, failed: { repo: worktrees[0]?.repo ?? '', changed: false, output: `drover failed while committing: ${message(e)} (see daemon.log)` } });
  return job(stage.timeoutMin * 60_000, broken, async ctl => {
    for (const wt of worktrees) {
      if (!ownDir(wt.path)) return { ...done, gone: wt.repo };
      const judged = end[wt.repo];
      const gitDir = judged?.tree ? await git.gitDir(ticket.config!.repos[wt.repo]!, wt.path) : null;
      if (!judged?.tree || !judged.watched || !gitDir) return { ...done, failed: { repo: wt.repo, changed: false, output: 'the worktree could not be read' } };
      // The run's pane is gone (`finishStage`): Claude Code's own record, which no snapshot took in (git.ts `CC_WRITES`), goes before the commit.
      await dropCcWrites(git, ticket.config!.repos[wt.repo]!, wt.path, [rec?.base[wt.repo]?.tree, judged.tree], ctl);
      // From here the work is not ended by a kill (a pause, a cancel): git killed in the middle of a commit leaves its own `index.lock`,
      // which no later commit gets past. It keeps its time limit. A killed job's outcome is discarded, and the next job (`resumeCommit`)
      // finds the commit it made (`committing`).
      const co = { path: wt.path, gitDir, until: ctl.until };
      const before = async (): Promise<string | null> => {
        const hooks = hooksDir(wt, await git.facts(co));
        const now = await look(policy, hooks ? [hooks] : [], { until: ctl.until });
        if (!('files' in now)) return 'the files git does not track could not be looked at again';
        const listed = withRepositories(wt, now.files[wt.path] ?? {}, Object.keys(judged.watched!).filter(isGitEntry));
        return same(listed, judged.watched!) ? null : 'a repository, or a secret, agent or hook file that git ignores, changed after it was judged';
      };
      const message = `${ticket.key}: ${stage.id}`;
      const facts = await git.facts(co);
      const head = facts?.head ?? null;
      const was = rec?.committing?.[wt.repo];
      const info = was !== undefined && head !== null && head !== was && facts!.branch === wt.branch ? await git.commitInfo(co, head) : null;
      // A `prepare-commit-msg` or `commit-msg` hook that rewrites the subject (a ticket prefix, say) keeps a commit a killed job made from
      // being found. That is safe: the commit below then meets a worktree already committed (`sha: null`) or one that differs from what
      // was judged (refused as changed, judged again), so nothing is committed twice or unjudged; only that commit's `stage.commit` line is lost.
      const found = info && info.parents.length === 1 && info.parents[0] === was && info.subject === message ? info : null;
      if (!found && head !== null) {
        const now = readRec(ticket, run) ?? rec!;
        writeRec(ticket, run, { ...now, committing: { ...now.committing, [wt.repo]: head } });
      }
      const index = indexFile(ticket, run, wt.repo);
      mkdirSync(dirname(index), { recursive: true });
      // A found commit is taken from the tree that was handed to `git commit`, its clean filters run, as `git.commit` gives it.
      const handed = found && (stagedTree(gitDir) ?? judged.tree);
      const r: Committed = found ? { ok: true, sha: head, tree: handed!, ...(found.tree === handed ? {} : { committed: found.tree }) }
        : await git.commit(co, message, judged.tree, wt.branch, index, pgidFile, before, { presentSkipAtBase: rec?.base[wt.repo]?.presentSkip });
      crashPoint('commit.made');
      if (!r.ok) return { ...done, failed: { repo: wt.repo, changed: r.changed, output: r.output } };
      if (r.sha === null) continue;
      const delta = r.committed === undefined ? undefined : await hookDelta(core, run, policy, wt, co, r.tree, r.committed);
      done.made.push({ repo: wt.repo, sha: r.sha, tree: r.tree, ...(r.committed === undefined ? {} : { committed: r.committed, delta }), ...(found ? { before: true as const } : {}) });
    }
    return done;
  });
}

/** What a commit hook changed: the diff from the tree drover handed to `git commit` to the tree of the commit. */
async function hookDelta(core: Core, run: StageRun, policy: RunPolicy, wt: Worktree, co: Checkout, from: string, to: string): Promise<StageDiff> {
  const { git } = core.deps;
  const diff: StageDiff = { ...NO_DIFF, runId: run.id, branch: wt.branch };
  const changes = await git.changes(co, from, to);
  const tops = await git.tops(co, from);
  if (!changes || !tops) return { ...diff, unreadable: 'what the commit hook changed could not be listed' };
  const ctx = neverCtx(policy);
  const tests = changes.filter(c => c.status !== 'D').flatMap(c => [c.path, ...(c.from === undefined ? [] : [c.from])]).filter(rel => isTestFile(ctx, real(wt.path), rel));
  const added = tests.length ? await git.addedLines(co, from, to, tests) : [];
  if (!added) return { ...diff, unreadable: 'what the commit hook added to test files could not be read' };
  return { ...diff, readable: true, changes, added, baseTops: tops };
}

/**
 * Runs whose pane could not be confirmed closed for their commit, and since when (memory only: a new
 * daemon starts the wait anew). The wait is over, and starts anew if it comes to that again, whenever
 * the run's timers are dropped (`closeWaitOver`: its ticket waits on a human, is paused, the run ends).
 */
const closing = new WeakMap<Core, Map<number, number>>();
export const closeWaitOver = (core: Core, runId: number): void => void closing.get(core)?.delete(runId);

/**
 * A run whose pane the daemon set out to close for its commit and has not yet seen gone (and recorded so), with the round and stop
 * count it had then: kept in the run's record (`meantToGo`) before the close, so a daemon that dies right after the close goes on to
 * the commit, as this one would. Unlike the wait above this outlasts a human's answer, a pause and a restart: the pane is still meant
 * to go. It holds while the run is `checking` in that round with no stop since; a run sent back to work (a diff reject, a failed
 * check, a stop) has no agent to work once its pane is gone, and is interrupted as any run whose pane went.
 */
const mark = (run: StageRun): string => `${run.round} ${run.stops}`;
function meanToGo(ticket: Ticket, run: StageRun, at: string | undefined): void {
  const rec = readRec(ticket, run);
  // A run with no record yet gets one holding the mark alone: whatever reads a record takes a missing base and end as it takes no record.
  if (rec?.meantToGo !== at && (rec || at !== undefined)) writeRec(ticket, run, { ...(rec ?? { base: {} }), meantToGo: at });
}

/** A new reported pass of the run: a close meant for an earlier pass is not meant for this one (`meantToGo`). */
export function forgetClose(core: Core, runId: number): void {
  const run = core.deps.repo.getRun(runId);
  if (run) meanToGo(core.ticket(run.ticket), run, undefined);
}

/** A new reported pass of the run: a stale re-check of an earlier pass does not count towards the stop (`stale`). */
export function forgetStale(ticket: Ticket, run: StageRun): void {
  const rec = readRec(ticket, run);
  if (rec?.stale !== undefined) writeRec(ticket, run, { ...rec, stale: undefined });
  rulesReported(ticket, run); // nor are the linter jobs of an earlier pass (rules.ts)
}

/** Whether the run's pane is meant to go for its commit (`meantToGo`): a review, a resume or the scheduler finding it gone does not interrupt the run, and the next look confirms the close. */
export function closeAwaited(core: Core, runId: number): boolean {
  const run = core.deps.repo.getRun(runId);
  return run?.state === 'checking' && readRec(core.ticket(run.ticket), run)?.meantToGo === mark(run);
}
const CLOSE_TRIES = 5;
const CLOSE_WAIT_MS = 200;

/**
 * The stage passed its check, its diff check and its gate. A run whose persona does not hold `commit`
 * passes at once and commits nothing. For one that does, the daemon commits what was judged, and no
 * agent runs meanwhile: the order is close the agent's pane, confirm from a fresh snapshot that it is
 * gone, look once more at what no tree holds (`before` in `commitJob`), commit, pass. So nothing the
 * agent's own process does can land between that last look and the hooks git runs. (A process the
 * agent detached from its pane survives it, inside the agent's sandbox: see the README.)
 *
 * `answered`: the gate's ask this carries out. For a committing persona the approval is recorded now
 * and the run is `checking` again, so a daemon that stops meanwhile goes on to the commit, not back to
 * the gate (`approval`).
 *
 * A pane that cannot be confirmed gone (herdr unreadable, the close failed): nothing is committed,
 * the run stays `checking` with its pane, and the next tick comes back here through the diff check
 * (which judges again only what changed: `diffJob`), also when the pane is gone by then; after the
 * stage's timeout, not counting time the ticket waited on a human, the stage stops for the human.
 */
export async function finishStage(
  core: Core, ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string, actor: Actor, answered?: Ask,
): Promise<void> {
  const { repo, clock } = core.deps;
  const persona = run.persona === null ? undefined : ticket.config!.personas[run.persona];
  if (!persona?.can.includes('commit')) return pass(core, ticket, run, stage, proof, summary, actor, answered);
  if (core.hasCheck(run.id)) return; // its commit is in flight: a reconcile came back here
  if (answered && unapplied(repo.getAsk(answered.id)!)) {
    repo.atomically(() => {
      if (run.state === 'waiting_gate') runTo(repo, run.id, 'checking');
      logApplied(repo, answered);
    });
  }
  const waits = closing.get(core) ?? closing.set(core, new Map()).get(core)!;
  if (run.paneId !== null) {
    meanToGo(ticket, run, mark(repo.getRun(run.id)!)); // before the close: a daemon that dies after it goes on to the commit
    // Closed for the commit only while it is the run's own pane on the run's terminal (`runPane`): under an id that herdr brought back on
    // another terminal, or handed to something else, the agent that ran there is gone all the same.
    const seen = await core.snapshot();
    if (seen && core.runPane(ticket, run, seen)) await closePane(core, ticket.key, run.paneId, seen);
    crashPoint('commit.pane_closed');
    let panes: PaneInfo[] | null = null;
    for (let tries = 0; tries < CLOSE_TRIES && !(panes && !core.runPane(ticket, run, panes)); tries++) {
      if (tries) await Bun.sleep(CLOSE_WAIT_MS);
      panes = await core.snapshot();
    }
    if (!panes || core.runPane(ticket, run, panes)) {
      const since = waits.get(run.id) ?? waits.set(run.id, clock.now()).get(run.id)!;
      if (clock.now() - since <= stage.timeoutMin * 60_000) return repo.log({ ticket: ticket.key, actor: 'daemon', action: 'commit.wait', reason: `run ${run.id}: its pane could not be confirmed closed; nothing is committed while it may be open` });
      waits.delete(run.id);
      meanToGo(ticket, run, undefined);
      return stopStage(core, ticket, repo.getRun(run.id)!, stage, 'its pane could not be closed for the commit', '');
    }
    // Its agent is gone. Under the run's pane id herdr may show a pane brought back on a new terminal after a restart, with a fresh
    // shell: nothing will use it once the id is let go, so it is closed now, while it is still the ticket's own (`closePane`).
    if (await closePane(core, ticket.key, run.paneId, panes)) repo.log({ ticket: ticket.key, actor: 'daemon', action: 'commit.restored', reason: `run ${run.id}: ${run.paneId} was back on a new terminal and is closed` });
    repo.updateRun(run.id, { paneId: null }); // closed by the daemon, for the commit: no review takes it for a pane that vanished
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'commit.closed', reason: `run ${run.id}: its agent's pane is closed and gone` });
  }
  waits.delete(run.id);
  meanToGo(ticket, run, undefined);
  core.startJob(run.id, commitJob(core, ticket, run, stage), done => applyCommit(core, run.id, done, { proof, summary, actor }));
}

/**
 * A `checking` run whose pane the daemon closed for its commit (`paneId` null) and that has no commit
 * in flight: a daemon stopped between the close and the pass, or the commit's job was ended (a pause)
 * and the ticket is active again. Recovery and every review go on with the commit, which commits
 * nothing twice (a commit an ended job made is found: `commitJob`). No agent is alive in such a run, so
 * nothing but this drives it; each try is bounded by the stage's timeout (`commitJob`) and one that
 * fails is a round (`sendBack`).
 */
export async function resumeCommit(core: Core, ticket: Ticket, run: StageRun): Promise<boolean> {
  if (run.state !== 'checking' || run.paneId !== null || run.proof === null || run.persona === null || ticket.state !== 'active') return false;
  await finishStage(core, ticket, run, core.stage(ticket, run.stageId), run.proof, run.summary ?? '', approval(core, run) ? 'human' : `persona:${run.persona}`);
  return true;
}

/**
 * The stage's script, when it has one, then the pass (`afterCommit`, after.ts). passRun can refuse before it changes anything (a bad intake repos.json), or throw after the pass is
 * recorded; the ticket then fails rather than stay active without a run, and a gate's answer is over
 * all the same, recorded once. (A next stage that cannot start fails the ticket itself: `startStage`.)
 */
async function pass(core: Core, ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string, actor: Actor, answered?: Ask): Promise<void> {
  const { repo } = core.deps;
  try {
    await afterCommit(core, ticket, run, stage, proof, summary, actor, answered);
  } catch (e) {
    core.failRun(ticket, run, e);
    if (answered && unapplied(repo.getAsk(answered.id)!)) logApplied(repo, answered);
  }
}

/**
 * The agent of `run` is gone (its pane was closed for the commit), so what went wrong at the commit
 * goes to a fresh agent: the stage starts again, as a round, its feedback `sentence` with the note
 * holding `output`, then the feedback `run` itself was started with and any answer it was never given
 * (`feedbackAfter`, as after an interrupted run). The same `key` and output as the last time stops for
 * no progress, the last round for rounds used up, the output then in the stop ask.
 *
 * The round is carried on by the store, not by this call: the output is left on `run` as its last
 * (`lastOutput`, under `SENT_BACK`), and the stage's next run starts from it (`carried`), also when
 * it starts later because the ticket had to wait for a slot or for its token budget.
 */
async function sendBack(core: Core, ticket: Ticket, run: StageRun, stage: Stage, f: { key: string; output: string; why: string; sentence(file: string): string }): Promise<void> {
  const { repo } = core.deps;
  const output = `${f.key}\n${normalise(f.output)}`;
  await keepRound(core, ticket, run, 'commit'); // a record only: the stage goes on with a fresh run, which no tree rule holds to this one
  if (output === run.lastOutput) return stopStage(core, ticket, run, stage, 'no progress', f.output);
  if (run.round >= stage.maxAttempts) return stopStage(core, ticket, run, stage, 'rounds used up', f.output);
  const feedback = feedbackAfter(core, ticket, run, f.sentence(note(ticket.key, run.n, 'commit-output', f.output))).filter(Boolean).join('\n\n');
  repo.updateRun(run.id, { lastOutput: `${SENT_BACK}${output}` });
  await restartStage(core, ticket, run, f.why, feedback);
}

/**
 * The first line of the last output of a run that `sendBack` ended. No other output starts so: a
 * failed check's starts with a repo's name, which holds no space, and a run that goes on from this
 * one gets the output without the line.
 */
const SENT_BACK = 'sent back from its commit\n';

/**
 * The round a new run of the stage starts in and the output it goes on from: those of the ticket's
 * latest run when `sendBack` ended that run (or, in the same round and with its limit count, when a limit's end did, `LIMIT_OVER`, or the
 * fallback of a resumed run that did not come up, `NOT_RESUMED`), or, one round on and from the same output, when an interruption did
 * (`PANE_LOST`); else a first round. Read where the run is recorded
 * (engine.ts `startStage`). Only the restart the daemon made goes on so: a stage the human starts
 * (`move`) has the mark taken off first (`forgetCarried`).
 */
export function carried(repo: Repo, key: string, stageId: string, now: number): { round: number; lastOutput: string | null; limited: number; limitUntil: number | null } {
  const last = repo.runsFor(key).at(-1);
  const of = last?.stageId === stageId && last.state === 'interrupted' ? last.lastOutput : null;
  // A run ended because its limit was over and its pane could not be continued (limits.ts), a resumed run that did not come up
  // (resume.ts), or one cut while it was still starting (recovery.ts `notStarted`): the same round goes on, with its limit count.
  const same = [LIMIT_OVER, NOT_RESUMED, NOT_STARTED].find(m => of?.startsWith(m));
  // After a limit this run is the try the hold waits for (limits.ts), whenever it is recorded: `now` is the time of that try.
  if (same) return { round: last!.round, lastOutput: of!.slice(same.length) || null, limited: last!.limited, limitUntil: same === LIMIT_OVER ? now : null };
  // An interruption (recovery.ts `interrupt`) used an attempt: the next round, from the same output, with its limit count.
  if (of?.startsWith(PANE_LOST)) return { round: last!.round + 1, lastOutput: of.slice(PANE_LOST.length) || null, limited: last!.limited, limitUntil: null };
  if (!of?.startsWith(SENT_BACK)) return { round: 1, lastOutput: null, limited: 0, limitUntil: null };
  return { round: last!.round + 1, lastOutput: of.slice(SENT_BACK.length), limited: 0, limitUntil: null };
}

/** The first line of the last output of a run ended to start its stage again after a limit (limits.ts `retry`); as `SENT_BACK`, no other output starts so. */
export const LIMIT_OVER = 'its limit is over\n';

/** The first line of the last output of a resumed run that did not come up and was ended for a fresh agent (resume.ts `resumeFallback`); as `LIMIT_OVER`. */
export const NOT_RESUMED = 'its session could not be resumed\n';

/**
 * The first line of the last output of a run whose pane was lost (recovery.ts `interrupt`); as `LIMIT_OVER`. The run that follows is in
 * the next round, resumed or not: an interruption hands no round back.
 */
export const PANE_LOST = 'its pane was lost\n';

/** The first line of the last output of a run cut while it was still `starting` (recovery.ts `notStarted`): it worked on nothing; as `LIMIT_OVER`. */
export const NOT_STARTED = 'its launch never completed\n';

/** The ticket's latest run hands no round on (`carried`): its last output is kept without the mark. */
export function forgetCarried(repo: Repo, key: string): void {
  const last = repo.runsFor(key).at(-1);
  const mark = [SENT_BACK, LIMIT_OVER, NOT_RESUMED, PANE_LOST, NOT_STARTED].find(m => last?.lastOutput?.startsWith(m));
  if (mark) repo.updateRun(last!.id, { lastOutput: last!.lastOutput!.slice(mark.length) || null });
}

/**
 * The commits, applied inside the queue. Each one made is logged (`stage.commit`), also one an ended
 * job made (`commitJob`), and becomes its worktree's accepted end, whatever follows; its `committing`
 * mark is cleared. All made, or nothing to commit: the run passes.
 *
 * A failure never passes and loses nothing: nothing is reset or stashed. The run's agent is gone by
 * now, so the stage starts again with a fresh one (`sendBack`): for a commit git refused, with git's
 * output in a note; for a worktree that no longer was what the diff check judged (its tree, or what
 * no tree holds: `before` in `commitJob`), with a sentence saying so, and its diff is judged again at
 * that agent's reported pass. A gate that was approved belonged to the run that ended.
 *
 * A commit a hook changed (`commit.differs`): what the hook changed is judged here, at once, by the
 * same `checkDiff`, as the hook's doing (no persona's powers are held against it). No finding: the
 * committed tree is the stage's end. Findings: one ask lists them, before anything else goes on.
 */
async function applyCommit(core: Core, runId: number, done: Made | null, c: { proof: Proof; summary: string; actor: Actor }): Promise<void> {
  const { repo } = core.deps;
  const run = repo.getRun(runId)!;
  const ticket = core.ticket(run.ticket);
  const rec = readRec(ticket, run);
  const worktrees = orderedWorktrees(repo, ticket);
  const hooked: Record<string, string> = {};
  const findings: Violation[] = [];
  for (const m of done?.made ?? []) {
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'stage.commit', reason: `${m.repo} ${m.sha}${m.before ? ' (made before the daemon stopped or the stage paused)' : ''}` });
    if (rec?.end?.[m.repo]) rec.end[m.repo]!.tree = m.tree;
    delete rec?.committing?.[m.repo];
    if (rec) rec.made = { ...rec.made, [m.repo]: m.sha };
    const wt = worktrees.find(w => w.repo === m.repo);
    if (m.committed === undefined || !m.delta || !wt) continue;
    const base = policyFor(core.deps, ticket, run, false);
    const loose: RunPolicy = { ...base, grants: [], can: [...base.can, 'edit_code', 'commit'] };
    const found = checkDiff(loose, wt, m.delta, granted(core, ticket));
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'commit.differs', reason: `${m.repo}: a commit hook changed what was committed; ${found.length ? `${found.length} of its changes need a human` : 'its changes were judged and need nobody'}` });
    if (found.length) {
      hooked[m.repo] = m.committed;
      findings.push(...found);
    } else if (rec?.end?.[m.repo]) rec.end[m.repo]!.tree = m.committed;
  }
  if (rec && done?.made.length) writeRec(ticket, run, rec);
  if (!done || run.state !== 'checking' || ticket.state !== 'active') {
    return repo.log({ ticket: ticket.key, actor: 'daemon', action: 'commit.discard', reason: `commit of run ${run.id}${done ? '' : ' (killed)'}: run is ${run.state}, ticket is ${ticket.state}` });
  }
  try {
    const stage = core.stage(ticket, run.stageId);
    if (done.gone !== undefined) return rootGone(core, ticket, run, done.gone);
    const { failed } = done;
    if (findings.length && rec) return raise(core, ticket, run, `${stage.id}: a commit hook made ${findings.length} change(s) that need your approval`, findings, { base: rec.base, end: rec.end, hooked, made: rec.made });
    if (!failed) return await pass(core, ticket, run, stage, c.proof, c.summary, c.actor);
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'commit.fail', reason: `${failed.repo}: ${failed.changed ? 'the worktree changed after it was judged' : 'refused'}` });
    if (failed.changed) {
      return await sendBack(core, ticket, run, stage, {
        key: `changed ${failed.repo}`, output: failed.output || 'the files changed after they were judged', why: `the worktree for ${failed.repo} changed after it was judged`,
        sentence: file => `Nothing was committed: the worktree for ${failed.repo} changed after the stage's changes were checked (what was seen is in ${file}). Leave nothing running that writes there, then report again. Do not commit yourself.`,
      });
    }
    await sendBack(core, ticket, run, stage, {
      key: `commit ${failed.repo}`, output: failed.output, why: `the commit was refused in ${failed.repo}`,
      sentence: file => `The commit of the previous attempt was refused in ${failed.repo}. Its output is in ${file}. Fix what it reports, then report again. Do not commit yourself.`,
    });
  } catch (e) {
    core.failRun(ticket, run, e);
  }
}
