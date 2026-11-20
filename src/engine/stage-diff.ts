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
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readlinkSync, readSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { cliPath, ctlDir } from '../agents/channel';
import { secretsOf, SKIPPED } from '../daemon/secrets';
import { ticketDir } from '../paths';
import { inside, real } from '../policy/actions';
import { fold } from '../policy/glob';
import { checkDiff, isTestFile, MAX_SHOWN, type StageDiff, type Violation, watches } from '../policy/diff';
import type { RunPolicy } from '../policy/evaluate';
import type { NeverContext } from '../policy/never';
import { policyFor } from '../policy/run-policy';
import { widen } from '../policy/scope';
import type { Actor, Ask, Proof, Stage, StageRun, Ticket, Worktree } from '../types';
import { backToWork, holdAtGate, insertAsk, logApplied, unapplied } from './asks';
import { CHECK_PGID } from './check';
import type { Job } from './commands';
import { cancel } from './control';
import type { Core } from './core';
import { message } from './errors';
import { keepFile, readKept, runPath } from './folder';
import type { Change, Checkout, Facts } from './git';
import { failedRound, stopStage } from './rounds';
import { runTo, ticketTo } from './transitions';
import { orderedWorktrees } from './worktrees';

/** A worktree at one moment: its tree, what git ignores in it, and its watched files with a fingerprint each (null: not known). `dir` tells a folder made anew. */
interface State { tree: string | null; ignored: string[]; watched: Record<string, string> | null; dir: string }
interface Base extends State { head: string | null; setupDone: boolean }
interface Rec { base: Record<string, Base>; end?: Record<string, State>; asked?: Violation[] }
type Found = Record<string, { diff: StageDiff; end: State }>;
interface Ctl { signal: AbortSignal; until: number }

const MAX_ASKED = 100;
const BASE_MS = 30_000;
const MAX_HASHED = 1024 * 1024;
/** Watched files fingerprinted for one look at a ticket's worktrees, and the bytes read for it; over either, the files count as not known. */
export const MAX_WATCHED = 5000;
export const MAX_WATCHED_BYTES = 64 * 1024 * 1024;
const SLICE_MS = 40; // the daemon's thread is given back at least this often while files are read
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

const named = (ticket: Ticket, run: StageRun): string => join(ticketDir(ticket.key), 'diffs', basename(runPath(ticket.key, run.n, run.stageId)));
const indexFile = (ticket: Ticket, run: StageRun, repo: string): string => `${named(ticket, run)}.${repo}.index`;

function readRec(ticket: Ticket, run: StageRun): Rec | null {
  const text = readKept(`${named(ticket, run)}.json`);
  return text === undefined ? null : JSON.parse(text);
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

const neverCtx = (p: RunPolicy): NeverContext => ({ cwd: p.cwd, worktrees: p.worktrees.map(w => w.path), runDir: p.runDir, projectRoot: p.projectRoot, extra: [] });

/** The first `max` bytes of a regular file (a link is not followed, a FIFO not waited on); null when it is none or cannot be read. */
function bytes(file: string, max: number): Buffer | null {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return null;
      const buf = Buffer.alloc(max);
      return buf.subarray(0, readSync(fd, buf, 0, max, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

const hash = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

/**
 * What a `.git` entry is: nothing, a file (with what it says), or a folder, and, unless it is the
 * worktree's own (`own`: its head moves with every commit), the commit its repository has checked
 * out. Read from the files alone: git is never run on a repository found inside a worktree.
 */
function gitEntry(path: string, own: boolean): string {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return 'none';
  if (st.isSymbolicLink()) return `link:${readlinkSync(path)}`;
  const said = st.isDirectory() ? null : bytes(path, 4096)?.toString('utf8') ?? '';
  const dir = said === null ? path : /^gitdir: (.+)$/m.test(said) ? resolve(dirname(path), /^gitdir: (.+)$/m.exec(said)![1]!.trim()) : null;
  let head = '';
  if (!own && dir !== null) {
    head = bytes(join(dir, 'HEAD'), 4096)?.toString('utf8').trim() ?? 'none';
    const ref = /^ref: (refs\/[^\0\n]+)$/.exec(head);
    if (ref && !ref[1]!.split('/').includes('..')) head += `=${bytes(join(dir, ref[1]!), 256)?.toString('utf8').trim() ?? 'unborn or packed'}`;
  }
  return said === null ? `dir:${head}` : `file:${hash(said)}:${head}`;
}

/** What a watched file holds, so that a change shows: its target for a link, a hash of at most 1 MiB, else its size and times. `read` is told the bytes read. */
function fingerprint(file: string, read: (bytes: number) => void): string {
  try {
    if (basename(file) === '.git') return gitEntry(file, false);
    const st = lstatSync(file);
    if (st.isSymbolicLink()) return `link:${readlinkSync(file)}`;
    if (!st.isFile() || st.size > MAX_HASHED) return `stat:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    const data = bytes(file, MAX_HASHED);
    read(data?.length ?? 0);
    return data ? hash(data) : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

/**
 * The watched files (`watches` in policy/diff.ts) of each worktree, by the worktree's path, each with
 * its fingerprint: found by the bounded walk the hook's secret search uses (secrets.ts), so files git
 * ignores are seen too, and so is every `.git` entry below the top (a repository inside the
 * worktree). Null when they cannot be known: the walk cannot finish (more than its cap of entries),
 * or there are more than MAX_WATCHED of them or MAX_WATCHED_BYTES to read. The walk keeps what it
 * read, so it is tried again while it gets further; between its passes, and at least every SLICE_MS
 * while files are read, the daemon's thread is given back.
 */
export async function watchedFiles(policy: RunPolicy, hookDirs: string[]): Promise<Record<string, Record<string, string>> | null> {
  const ctx = neverCtx(policy);
  for (let tries = 0; tries < 20; tries++) {
    const found = secretsOf(`${policy.ticketDir}:diff:${hookDirs.join(':')}`, policy, Date.now, undefined, path => watches(ctx, hookDirs, path));
    if (!found.groups) {
      await Bun.sleep(1);
      continue;
    }
    if (found.groups.reduce((n, g) => n + g.files.length, 0) > MAX_WATCHED) return null;
    const out: Record<string, Record<string, string>> = {};
    let total = 0;
    let since = Date.now();
    for (const g of found.groups) {
      const prints: Record<string, string> = out[g.root] = {};
      for (const f of g.files) {
        prints[f.slice(g.real.length + 1)] = fingerprint(f, n => (total += n));
        if (total > MAX_WATCHED_BYTES) return null;
        if (Date.now() - since < SLICE_MS) continue;
        await Bun.sleep(0);
        since = Date.now();
      }
    }
    return out;
  }
  return null;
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

interface Seen { co: Checkout | null; facts: Facts | null; state: State }

/**
 * Looks at each worktree as it is now. Git is reached through the worktree's git directory as the
 * main repository names it (`GitReader.gitDir`). `snap`: whether a worktree's tree is taken; else only
 * its head and branch are read.
 */
async function survey(core: Core, ticket: Ticket, run: StageRun, worktrees: Worktree[], policy: RunPolicy, ctl: Ctl, snap: (wt: Worktree) => boolean): Promise<Record<string, Seen>> {
  const { git } = core.deps;
  const seen: Record<string, Seen> = {};
  for (const wt of worktrees) {
    const gitDir = await git.gitDir(ticket.config!.repos[wt.repo]!, wt.path);
    const co = gitDir === null ? null : { path: wt.path, gitDir, ...ctl };
    seen[wt.repo] = { co, facts: co && await git.facts(co), state: { tree: null, ignored: [], watched: null, dir: dirId(wt.path) } };
  }
  const hooks = worktrees.flatMap(wt => hooksDir(wt, seen[wt.repo]!.facts) ?? []);
  // Hooks kept in a folder the walk does not enter (a dependency folder) cannot be watched: the files then count as not known.
  const watched = hooks.some(dir => dir.split('/').some(part => SKIPPED.includes(part))) ? null : await watchedFiles(policy, hooks);
  for (const wt of worktrees) {
    const { co, state } = seen[wt.repo]!;
    state.watched = watched?.[wt.path] ?? null;
    if (!co || !snap(wt)) continue;
    const index = indexFile(ticket, run, wt.repo);
    mkdirSync(dirname(index), { recursive: true });
    const shot = await git.snapshot(co, index);
    rmSync(index, { force: true });
    if (shot) Object.assign(state, { tree: shot.tree, ignored: shot.ignored });
    if (!state.watched) continue;
    // Repositories inside the worktree: its own `.git`, and what stands where each submodule's checkout goes (the walk skips some folders).
    state.watched['.git'] = gitEntry(join(wt.path, '.git'), true);
    for (const sub of shot?.submodules ?? []) state.watched[`${sub}/.git`] = gitEntry(join(wt.path, sub, '.git'), false);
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
  try {
    const worktrees = orderedWorktrees(repo, ticket);
    const prev = previous(core, ticket, run);
    const carried = (wt: Worktree): State | undefined => {
      const before = prev?.base[wt.repo];
      const end = prev?.end?.[wt.repo];
      const state = end && !before?.setupDone && wt.setupDone ? undefined : end ?? before;
      return state && state.tree !== null && state.dir === dirId(wt.path) ? state : undefined;
    };
    const ctl = { signal: new AbortController().signal, until: Date.now() + BASE_MS };
    const seen = await survey(core, ticket, run, worktrees, policyFor(core.deps, ticket, run, false), ctl, wt => !carried(wt));
    writeRec(ticket, run, { base: Object.fromEntries(worktrees.map(wt => {
      const now = seen[wt.repo]!;
      return [wt.repo, { ...(carried(wt) ?? now.state), head: now.facts?.head ?? null, setupDone: wt.setupDone }];
    })) });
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
  runId: 0, changes: [], added: [], merges: 0, headMoved: false, branch: null, readable: false, baseTops: [], ignored: [], watched: [], unseen: false, hooksPath: null,
};

/** One worktree's diff from its base to what `now` shows; not `readable` when any part of it could not be read. */
async function compare(core: Core, run: StageRun, policy: RunPolicy, wt: Worktree, base: Base | undefined, now: Seen): Promise<StageDiff> {
  const { git } = core.deps;
  const { co, facts, state } = now;
  const diff: StageDiff = { ...NO_DIFF, runId: run.id, branch: facts?.branch ?? null };
  // What is known of repositories inside the worktree is said also when the rest cannot be read: one of them is the usual cause.
  const watched = base?.watched && state.watched ? changed(base.watched, state.watched) : [];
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
    unseen: base.watched === null || state.watched === null,
    hooksPath: hooks === null ? null : hooks.slice(real(wt.path).length + 1),
  };
}

function diffJob(core: Core, ticket: Ticket, run: StageRun, stage: Stage): Job<Found> {
  const worktrees = orderedWorktrees(core.deps.repo, ticket);
  const policy = policyFor(core.deps, ticket, run, false);
  const rec = readRec(ticket, run);
  const broken = (e: unknown): Found => Object.fromEntries(worktrees.map(wt => [wt.repo, {
    diff: { ...NO_DIFF, runId: run.id, branch: wt.branch, unreadable: `drover failed while reading it (${message(e).slice(0, 200)}; see daemon.log)` },
    end: { tree: null, ignored: [], watched: null, dir: '' },
  }]));
  return job(stage.timeoutMin * 60_000, broken, async ctl => {
    const seen = await survey(core, ticket, run, worktrees, policy, ctl, () => true);
    const found: Found = {};
    for (const wt of worktrees) found[wt.repo] = { diff: await compare(core, run, policy, wt, rec?.base[wt.repo], seen[wt.repo]!), end: seen[wt.repo]!.state };
    return found;
  });
}

/**
 * The stage's condition holds (its check passed, or it has none): its diff is read, outside the
 * queue, and judged (`applyDiff`). The proof is kept on the run, which stays `checking`: a daemon
 * that stops meanwhile goes on from here without running the check again. `again`: this is the one
 * new judgement after the worktree changed under a commit.
 */
export function diffCheck(core: Core, ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string, again = false): void {
  core.deps.repo.updateRun(run.id, { proof, summary });
  if (core.hasCheck(run.id)) return;
  core.startJob(run.id, diffJob(core, ticket, run, stage), found => applyDiff(core, run.id, run.round, found, again));
}

/**
 * A read diff, judged inside the queue; discarded when it was killed, or its run is no longer
 * `checking` in that round, or its ticket no longer active (the next review reads it again when it is
 * still wanted). No finding: the end state is kept as accepted and the stage goes on, to its gate or
 * to its commit and pass. Findings: the run stays `checking`, the ticket waits on the human, and one
 * ask of kind `diff` lists them (at most 100 at a time); its subject is their keys. When a finding
 * cannot be approved (`fixed`), the ask offers reject and cancel only.
 */
async function applyDiff(core: Core, runId: number, round: number, found: Found | null, again: boolean): Promise<void> {
  const { repo } = core.deps;
  const run = repo.getRun(runId)!;
  const ticket = core.ticket(run.ticket);
  if (!found || run.state !== 'checking' || run.round !== round || ticket.state !== 'active') {
    const reason = `diff of run ${run.id} round ${round}${found ? '' : ' (killed)'}: run is ${run.state} in round ${run.round}, ticket is ${ticket.state}`;
    return repo.log({ ticket: ticket.key, actor: 'daemon', action: 'diff.discard', reason });
  }
  try {
    const stage = core.stage(ticket, run.stageId);
    const policy: RunPolicy = { ...policyFor(core.deps, ticket, run, false), grants: [] };
    const granted = repo.grantsForTicket(ticket.key).filter(g => g.state === 'granted' && g.key.startsWith('diff:')).map(g => g.key);
    const worktrees = orderedWorktrees(repo, ticket);
    const all = worktrees.flatMap(wt => (found[wt.repo] ? checkDiff(policy, wt, found[wt.repo]!.diff, granted) : []));
    const rec = readRec(ticket, run) ?? { base: {} };
    if (!all.length) {
      writeRec(ticket, run, { base: rec.base, end: Object.fromEntries(worktrees.flatMap(wt => (found[wt.repo] ? [[wt.repo, found[wt.repo]!.end]] : []))) });
      const proof = run.proof ?? 'reported';
      const summary = run.summary ?? '';
      if (stage.gate === 'human') return holdAtGate(core, ticket, run, stage, proof, summary);
      return await finishStage(core, ticket, run, stage, proof, summary, `persona:${run.persona}`, undefined, again);
    }
    const asked = all.slice(0, MAX_ASKED);
    const fixed = asked.some(v => v.fixed);
    const shown = (s: string): string => s.replace(UNPRINTABLE, '?').slice(0, MAX_SHOWN);
    const lines = asked.map(v => `${v.reason}: ${shown(v.repo)}:${shown(v.path)}: ${shown(v.detail)}${v.fixed ? ' (cannot be approved)' : ''}`);
    if (all.length > asked.length) lines.push(`and ${all.length - asked.length} more, shown once these are answered`);
    if (fixed) lines.unshift('Some of these cannot be approved. Reject to have the agent revert them all, or cancel the ticket.');
    writeRec(ticket, run, { base: rec.base, asked });
    repo.atomically(() => {
      ticketTo(repo, ticket.key, 'waiting_human');
      repo.log({ ticket: ticket.key, actor: 'daemon', action: 'diff.hold', reason: `${stage.id}: ${all.length}` });
      insertAsk(core, {
        ticket: ticket.key, runId: run.id, type: fixed ? 'choice' : 'approve', title: `${stage.id}: ${all.length} change(s) need your approval`,
        body: lines.join('\n'), options: fixed ? ['reject', 'cancel'] : [], kind: 'diff', subject: JSON.stringify(asked.map(v => v.key)),
      }, 'daemon');
    });
  } catch (e) {
    core.failRun(ticket, run, e);
  }
}

/**
 * Carries out the answer to a diff ask, from `answer` or from recovery; each part can be repeated.
 * `approve`: every finding the ask listed is granted under its key (a file's for the rest of the
 * ticket, a path-`.` one for this run and that finding), a fence finding widens the fence and an
 * ask-first one becomes an important change approved later (`widen`); then the diff is checked again.
 * `reject`: the run is `working` again with its round counted, and its agent is told to revert (the
 * list goes in a note: `deliveryText`) once the ticket has a slot; with no round left the stage stops
 * for the human instead. `cancel` cancels the ticket.
 */
export async function answerDiff(core: Core, ticket: Ticket, run: StageRun, stage: Stage, ask: Ask): Promise<void> {
  const { repo } = core.deps;
  if (ask.answer === 'cancel') return cancel(core, ticket, ask);
  if (ask.answer !== 'approve') {
    if (run.round >= stage.maxAttempts) {
      logApplied(repo, ask);
      return stopStage(core, ticket, run, stage, 'rounds used up', ask.body);
    }
    repo.atomically(() => {
      runTo(repo, run.id, 'working', { round: run.round + 1, proof: null });
      logApplied(repo, ask);
    });
    return backToWork(core, ticket, repo.getRun(run.id)!, repo.getAsk(ask.id)!);
  }
  const keys: unknown = JSON.parse(ask.subject ?? '[]');
  const asked = (readRec(ticket, run)?.asked ?? []).filter(v => Array.isArray(keys) && keys.includes(v.key) && !v.fixed);
  for (const v of asked) {
    if (v.path === '.') continue;
    if (v.reason === 'fence') widen(core.deps, ticket.key, { repo: v.repo, path: v.path });
    if (v.reason === 'ask_first') widen(core.deps, ticket.key, { repo: v.repo, path: v.path, category: v.detail, why: `approved at the ${stage.id} diff check` });
  }
  const have = repo.grantsForRun(run.id).filter(g => g.askId === ask.id).map(g => g.key);
  repo.atomically(() => {
    for (const v of asked) {
      if (!have.includes(v.key)) repo.insertGrant({ ticket: ticket.key, runId: run.id, kind: 'once', key: v.key, detail: JSON.stringify({ title: v.detail }), state: 'granted', askId: ask.id });
    }
    ticketTo(repo, ticket.key, 'active');
    logApplied(repo, ask);
  });
  diffCheck(core, core.ticket(ticket.key), run, stage, run.proof ?? 'reported', run.summary ?? '');
}

// ---- the commit, and the pass ----

interface Made { made: { repo: string; sha: string; tree: string; hooked: boolean }[]; failed: { repo: string; changed: boolean; output: string } | null }

/** Commits each worktree's accepted end tree, in config order, as `<ticket key>: <stage id>`; stops at the first that cannot be. */
function commitJob(core: Core, ticket: Ticket, run: StageRun, stage: Stage): Job<Made | null> {
  const { repo, git } = core.deps;
  const worktrees = orderedWorktrees(repo, ticket);
  const end = readRec(ticket, run)?.end ?? {};
  const pgidFile = join(ctlDir(run.id), CHECK_PGID);
  const done: Made = { made: [], failed: null };
  const broken = (e: unknown): Made => ({ ...done, failed: { repo: worktrees[0]?.repo ?? '', changed: false, output: `drover failed while committing: ${message(e)} (see daemon.log)` } });
  return job(stage.timeoutMin * 60_000, broken, async ctl => {
    for (const wt of worktrees) {
      const tree = end[wt.repo]?.tree;
      const gitDir = tree ? await git.gitDir(ticket.config!.repos[wt.repo]!, wt.path) : null;
      const index = indexFile(ticket, run, wt.repo);
      mkdirSync(dirname(index), { recursive: true });
      const r = tree && gitDir ? await git.commit({ path: wt.path, gitDir, ...ctl }, `${ticket.key}: ${stage.id}`, tree, wt.branch, index, pgidFile)
        : { ok: false as const, changed: false, output: 'the worktree could not be read' };
      if (!r.ok) return { ...done, failed: { repo: wt.repo, changed: r.changed, output: r.output } };
      if (r.sha !== null) done.made.push({ repo: wt.repo, sha: r.sha, tree: r.tree, hooked: r.hooked === true });
    }
    return done;
  });
}

/**
 * The stage passed its check, its diff check and its gate: for a persona holding `commit` the daemon
 * commits what was judged, outside the queue, and the run passes once that is applied; any other run
 * passes at once and commits nothing. `answered`: the gate's ask this carries out.
 */
export async function finishStage(
  core: Core, ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string, actor: Actor, answered?: Ask, again = false,
): Promise<void> {
  const persona = run.persona === null ? undefined : ticket.config!.personas[run.persona];
  if (!persona?.can.includes('commit')) return pass(core, ticket, run, stage, proof, summary, actor, answered);
  if (core.hasCheck(run.id)) return; // its commit is in flight: a reconcile came back here
  core.startJob(run.id, commitJob(core, ticket, run, stage), done => applyCommit(core, run.id, done, { proof, summary, actor, answered, again }));
}

/**
 * passRun can refuse before it changes anything (a bad intake repos.json), or throw after the pass is
 * recorded; the ticket then fails rather than stay active without a run, and a gate's answer is over
 * all the same, recorded once. (A next stage that cannot start fails the ticket itself: `startStage`.)
 */
async function pass(core: Core, ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string, actor: Actor, answered?: Ask): Promise<void> {
  const { repo } = core.deps;
  try {
    await core.passRun(ticket, run, stage, proof, summary, actor, answered);
  } catch (e) {
    core.failRun(ticket, run, e);
    if (answered && unapplied(repo.getAsk(answered.id)!)) logApplied(repo, answered);
  }
}

/**
 * The commits, applied inside the queue. Each one made is logged (`stage.commit`) and becomes its
 * worktree's accepted end, whatever follows. All made, or nothing to commit: the run passes. A
 * worktree that no longer was what the diff check judged: nothing was committed there and the diff
 * is judged again, once; a second time is a failure like any other. A failure never passes and
 * loses nothing: nothing is reset or stashed, git's output goes to a note, and the agent is sent back
 * as for a failed check round (`failedRound`: the same output twice stops for no progress, the last
 * round for rounds used up, the output then in the stop ask for the human). A gate that was approved
 * is over with the failure and is asked again after the next reported pass.
 */
async function applyCommit(
  core: Core, runId: number, done: Made | null, c: { proof: Proof; summary: string; actor: Actor; answered?: Ask; again: boolean },
): Promise<void> {
  const { repo } = core.deps;
  const run = repo.getRun(runId)!;
  const ticket = core.ticket(run.ticket);
  const rec = readRec(ticket, run);
  for (const m of done?.made ?? []) {
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'stage.commit', reason: `${m.repo} ${m.sha}` });
    // A hook changed what was committed: the next stage's base stays the judged tree, so what the hook put in is judged then, not adopted unseen.
    if (m.hooked) repo.log({ ticket: ticket.key, actor: 'daemon', action: 'commit.differs', reason: `${m.repo}: a commit hook changed what was committed; the difference is judged at the next stage` });
    if (rec?.end?.[m.repo]) rec.end[m.repo]!.tree = m.tree;
  }
  if (rec && done?.made.length) writeRec(ticket, run, rec);
  if (!done || (run.state !== 'checking' && run.state !== 'waiting_gate') || ticket.state !== 'active') {
    return repo.log({ ticket: ticket.key, actor: 'daemon', action: 'commit.discard', reason: `commit of run ${run.id}${done ? '' : ' (killed)'}: run is ${run.state}, ticket is ${ticket.state}` });
  }
  try {
    const stage = core.stage(ticket, run.stageId);
    const { failed } = done;
    if (!failed) return await pass(core, ticket, run, stage, c.proof, c.summary, c.actor, c.answered);
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'commit.fail', reason: `${failed.repo}: ${failed.changed ? 'the worktree changed after it was judged' : 'refused'}` });
    repo.atomically(() => {
      if (run.state === 'waiting_gate') runTo(repo, run.id, 'checking');
      if (c.answered && unapplied(repo.getAsk(c.answered.id)!)) logApplied(repo, c.answered);
    });
    const now = repo.getRun(run.id)!;
    if (failed.changed && !c.again) return diffCheck(core, ticket, now, stage, c.proof, c.summary, true);
    const output = failed.changed ? 'the worktree kept changing while it was being committed' : failed.output;
    await failedRound(core, ticket, now, stage, {
      key: `commit ${failed.repo}`, output, name: 'commit-output',
      text: file => `The commit was refused in ${failed.repo}. Its output is in ${file}. Fix what it reports, then run ${cliPath(run.id)} done again. Do not commit yourself.`,
    });
  } catch (e) {
    core.failRun(ticket, run, e);
  }
}
