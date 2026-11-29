/**
 * The `remember` stage: drover's own, after `pr`, once more with the outcome after `watch` ended, and after `read` in a review. Its run
 * has no persona and no pane. One keeper seat (seats.ts) writes note files in the project's knowledge vault; the daemon, not the seat,
 * commits what it changed (vault.ts: exactly those paths, around what the vault's owner has uncommitted, with no hook), checks that one
 * commit, and undoes it when it holds what a vault must not.
 *
 * Nothing here holds the ticket. A skip, a refusal, a Keeper that does not finish and a write that was reverted each end the run
 * `failed` with a fixed reason, and the ticket goes on to its next stage; no path calls `stopStage` or `failTicket` or raises an ask
 * with a run. The asks it does raise are of kind `vault`, beside the ticket: answerable in any state, counted by nothing that waits.
 *
 * The vault's work after a seat runs outside the engine's queue, one seat at a time per vault, and is not the run's job: it must go on
 * when the run has ended (a cancelled ticket's Keeper has written, too). What it found is applied in the queue and kept as the seat's
 * result (`<ticket>/vault/seat-<id>.json`); until then no other Keeper starts on that vault (`keeperBusy`). What is kept before each
 * step (`step`) lets a daemon that starts after a kill finish a half-done one: a commit that was made is never made again.
 */
import { lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { plain } from '../cli/format';
import { loadProject } from '../config/project';
import { seatCtl, ticketDir } from '../paths';
import { dirtyList } from '../policy/run-policy';
import { LIVE_RUN_STATES, type Repo } from '../store/repo';
import type { Ask, ProjectConfig, Seat, Stage, StageRun, Ticket } from '../types';
import { insertAsk } from './asks';
import { overBudget } from './budget';
import type { Core } from './core';
import { crashPoint } from './crashpoint';
import { EngineError, message } from './errors';
import { writeEvidence } from './evidence';
import { keepFile, ownDir, readKept } from './folder';
import { type Checkout, FILTER_APPLIES, type GitReader, REVERT_UNREAD, UNREAD_BACK } from './git';
import { heldFor, limitKind } from './limits';
import { unsafeConfig } from './repo-config';
import { type Settler, settlers, type Vetter, vetters } from './seat-roles';
import { openSeats } from './seats'; // a cycle (seats.ts calls into this file): each uses the other's functions only when called
import { samePath } from './ownership';
import { lastHead, treesNow } from './stage-diff';
import { runTo } from './transitions';
import { orderedWorktrees } from './worktrees';
import { checkCommit, commitKeeper, type Hit, ignoredChanges, keeperPaths, MAX_HITS_SHOWN, SKIP, type VaultAt, vaultAt, vaultAtFile, vaultHistory, vaultMessage, vaultReady } from './vault';

export type Trigger = 'after pr' | 'outcome' | 'review';

export const SKIPPED = { noVault: 'no vault is configured', dry: 'a dry run writes nothing to the vault' } as const;
export const FAILED = {
  budget: 'the ticket is at its token budget', limit: (kind: string) => `${kind} is at its plan limit`, unfinished: 'Keeper did not finish', reverted: 'a vault write was reverted',
  commit: 'the vault commit was refused', worktree: 'a worktree changed while Keeper ran', waited: 'Keeper waited for the vault longer than the stage\'s timeout',
} as const;
/** A config snapshot from before a vault's path was checked at load can hold one that is not absolute: nothing is looked at there. */
export const NOT_ABSOLUTE = 'vault.path is not an absolute path';
const BRANCH_MOVED = 'the vault is on another branch than when Keeper started';
const AWAY = 'the daemon was away while Keeper worked';
export const IGNORED_ASK = (key: string): string => `${key}: Keeper wrote paths the vault ignores`;
export const IGNORED_ASK_BODY = 'Keeper created or changed the paths below, which the vault\'s .gitignore keeps out of git. drover did not commit them, did not check them for secrets and did not remove them: they are in the vault as Keeper left them. Look at them; either answer closes this.';
export const VAULT_ASK = (key: string): string => `${key}: a vault write was reverted`;
export const VAULT_ASK_BODY = 'drover committed what Keeper wrote to the vault and then found the lines below, so it reverted that commit. Nothing was pushed. The text is still in the vault\'s git history. Approve restores the write (the revert is reverted); reject leaves it reverted.';
export const UNCHECKED_ASK = (key: string): string => `${key}: a vault write was not checked`;
export const UNCHECKED_ASK_BODY = 'drover committed what Keeper wrote to the vault and could not find that commit again (its owner or an app committed, amended or rebased in the same moment), so the commit was not checked for secrets and was not reverted. Nothing was pushed. Look at the vault\'s latest commits; either answer closes this.';
/** The body of the same ask when commits that are not drover's landed in the vault during the seat; their ids follow, one per line. */
export const FOREIGN_ASK_BODY = 'The commits below landed in the vault while Keeper worked and are not drover\'s. Whatever they hold of Keeper\'s writing was not checked for secrets and drover does not undo it. Look at them; either answer closes this.';
export const STUCK_ASK = (sha: string): string => `drover committed what Keeper wrote to the vault, found the lines below, and could not revert that commit: the commit ${sha} is still in the vault. Nothing was pushed. Look at it; either answer closes this.`;
export const UNCOMMITTED_ASK = (key: string): string => `${key}: Keeper's writes were not committed`;
export const UNCOMMITTED_ASK_BODY = 'The paths below were created or changed in the vault while Keeper worked, and drover could not commit them. They were not checked for secrets and not removed: they are in the vault as they were left, uncommitted, and a later Keeper takes them for yours. Look at them; either answer closes this.';
/** One more line of that ask's body when the commit was refused because a `filter` attribute applies to one of its paths (git.ts `FILTER_APPLIES`). */
export const FILTER_LINE = 'A git filter applies to one of them (git-crypt, git-lfs or another), and drover runs no filter: commit them yourself, with your own git.';
/** What the log says (`vault.uncommitted`) when the vault could not be listed after the seat: what Keeper left there is not known. */
export const UNLISTED = 'the vault could not be listed';
/** The ask of that case has a title and a body of its own: neither names a path or says that any was changed. */
export const UNLISTED_ASK = (key: string): string => `${key}: the vault could not be listed after Keeper`;
export const UNLISTED_ASK_BODY = 'drover could not list the vault after Keeper worked, so it does not know what Keeper left there: look at the vault; either answer closes this.';
export const UNWRITTEN_ASK = (key: string): string => `${key}: the vault was not written`;
export const UNWRITTEN_ASK_BODY = 'The last remember run of this ticket failed, so the vault holds nothing of how it ended, and no later run tries again. The reason is below. Either answer closes this.';
export const MOVED_ON = 'these notes changed since the revert: restore by hand with git revert';
export const RESTORE_KEPT = 'the write was restored before the daemon stopped and some of its notes changed since, so drover cannot revert it: leave nothing uncommitted in those notes, revert that restore commit by hand with git revert, then answer reject again';
export const RESTORE_UNREAD = 'the restore was reverted, but that revert could not be read back: look at the vault\'s latest commits, then answer again';
/** A reject while git cannot read the vault's history (or drover may not: its path or git config refused): it cannot look for a restore it made before it stopped. */
export const RESTORE_UNKNOWN = 'drover cannot read the vault now, so it cannot tell whether a restore it made before it stopped is in it: answer again once the vault can be read';
/** A reject that finds a restore still in effect in a vault that is not ready for drover's revert of it (`skip`: `vaultReady`'s fixed reason). */
export const RESTORE_WAITS = (skip: string): string => `the write was restored before the daemon stopped and is still in the vault, and drover cannot revert it now: ${skip}. End that, or revert that restore commit by hand with git revert, then answer reject again`;
/** A restore found, and git could not read what changed in it, or after it, or what is uncommitted (`restoreNow` `unread`). */
export const RESTORE_UNSURE = 'the write was restored before the daemon stopped, but git could not read what changed in the vault since that restore: answer again once it can';
export { VAULT_DIRTY } from '../policy/evaluate';

const MAX_IGNORED_SHOWN = 50;
const MAX_WRITES_LOGGED = 200;

/**
 * What became of one keeper seat's writes. `vault`: nothing changed, a commit that passed its check (`sha`, `n` files), one that was
 * undone, or no commit of drover's that can be vouched for. `reason`: why the seat's run fails, null when nothing does; `detail` goes
 * to the log beside it. `ignored`: the vault's ignored files could not be compared. `left`: how many paths the seat left uncommitted
 * in the vault (the commit was refused, or the vault was not ready for one any more): asked about, never committed by drover.
 */
export interface KeeperResult { vault: 'none' | 'written' | 'reverted' | 'failed'; reason: string | null; detail?: string; sha?: string; n?: number; ignored?: 'not compared'; left?: number; foreign?: number }
/** What the vault's work found, outside the queue; applied inside it (`applyKeeper`). `stuck`: a commit with hits that could not be undone; `unchecked`: one nobody could check; `unlisted`: nothing was committed and what the seat left could not be listed. */
interface Found { result: KeeperResult; writes: string[]; hits: Hit[]; ignored: string[]; sources?: string[]; revert?: string; stuck?: string; unchecked?: boolean; changed?: string[]; left?: string[]; unlisted?: boolean; foreign?: string[]; filtered?: boolean }

const resultFile = (seat: Pick<Seat, 'ticket' | 'id'>): string => join(ticketDir(seat.ticket), 'vault', `seat-${seat.id}.json`);
const writtenFile = (key: string): string => join(ticketDir(key), 'vault', 'written.json');
const stepFile = (seatId: number): string => join(seatCtl(seatId), 'vault-step');
/** The store's mark of a seat whose vault work was applied and whose result could not be written. */
const appliedMark = (seatId: number): string => `keeper_applied_${seatId}`;
const parsed = <T>(file: string): T | undefined => {
  const text = readKept(file);
  return text === undefined ? undefined : JSON.parse(text) as T;
};

/** The seat's result, once its vault work was applied (or it was refused before it started); undefined until then. */
export const keeperResult = (seat: Pick<Seat, 'ticket' | 'id'>): KeeperResult | undefined => parsed<KeeperResult>(resultFile(seat));
const keepResult = (seat: Pick<Seat, 'ticket' | 'id'>, result: KeeperResult): void => keepFile(resultFile(seat), `${JSON.stringify(result)}\n`);

/** The notes drover committed for the ticket, each with the commit that last wrote it: what the next Keeper is told to update first. */
export const vaultWrites = (key: string): { path: string; sha: string }[] => parsed<{ path: string; sha: string }[]>(writtenFile(key)) ?? [];

/**
 * Whether the run is one of drover's own `remember` stage: by that id and with no persona. A ticket started before plan 5 can hold an
 * agent stage of that name in its snapshot (it has an owner and no `keeper`): that one is an ordinary stage, run once where it stands
 * in its flow, and nothing of this file applies to it.
 */
export const keeps = (run: Pick<StageRun, 'stageId' | 'persona'>): boolean => run.stageId === 'remember' && run.persona === null;

/** The summary of the ticket's latest `remember` run when it is `failed`, else null: what the board marks. */
export function rememberFailed(repo: Repo, key: string): string | null {
  const last = repo.runsFor(key).findLast(keeps);
  return last?.state === 'failed' ? last.summary ?? FAILED.unfinished : null;
}

/** Why this run of the stage runs: after a review's brief was read, with the outcome once `watch` passed, else after `pr`. From the store's runs. */
export function triggerOf(repo: Repo, ticket: Ticket, run: StageRun): Trigger {
  if (ticket.kind === 'review') return 'review';
  const before = repo.runsFor(ticket.key).findLast(r => r.id < run.id && !keeps(r));
  return before?.stageId === 'watch' && before.state === 'passed' ? 'outcome' : 'after pr';
}

/**
 * The stage after `stage`, which has just passed (or, for `remember`, ended). After `watch`, in a flow with a `remember` stage of drover's own (one with a `keeper`): that
 * stage, once more, with the outcome. After a `remember` whose ticket's last run of another stage is a passed `watch`: none, the
 * ticket is done. Else the next of the list.
 */
export function nextStage(repo: Repo, ticket: Ticket, stage: Stage): Stage | undefined {
  const stages = ticket.config!.stages;
  const remember = stages.find(s => s.id === 'remember' && s.keeper !== undefined);
  if (stage.id === 'watch' && remember) return remember;
  const other = repo.runsFor(ticket.key).findLast(r => !keeps(r));
  if (stage.keeper !== undefined && other?.stageId === 'watch' && other.state === 'passed') return undefined;
  return stages[stages.findIndex(s => s.id === stage.id) + 1];
}

const say = (core: Core, key: string, action: string, reason: string): void => core.deps.repo.log({ ticket: key, actor: 'daemon', action, reason });
/** At most `max` lines, then how many more. */
const capped = (lines: string[], max: number): string[] => (lines.length > max ? [...lines.slice(0, max), `and ${lines.length - max} more`] : lines);

/** Ends the run `failed` with `reason` as its summary, logged once (`remember.fail`, with `detail`), and the ticket goes on. */
async function failRemember(core: Core, ticket: Ticket, run: StageRun, stage: Stage, reason: string, detail?: string): Promise<void> {
  const { repo, clock } = core.deps;
  core.dropTimers(run.id);
  runTo(repo, run.id, 'failed', { summary: reason, endedAt: clock.now() });
  say(core, ticket.key, 'remember.fail', detail ? `${reason}: ${detail}` : reason);
  // After `pr`, in a flow with a `watch`, the board marks the ticket and the outcome run tries again. An outcome run's or a review's
  // failure, and any in a flow with no `watch`, has neither (the ticket is done next): it is said in an ask beside the ticket, whatever
  // other ask about the vault is open for it.
  if (triggerOf(repo, ticket, run) !== 'after pr' || !ticket.config!.stages.some(s => s.id === 'watch')) vaultAsk(core, ticket.key, UNWRITTEN_ASK(ticket.key), `${UNWRITTEN_ASK_BODY}\n${reason}`, null);
  await core.advance(core.ticket(ticket.key), stage);
}

/** Whatever threw in this stage's own code: the run fails while it is still open, never the ticket; once it has ended the error is only logged. */
async function threw(core: Core, ticket: Ticket, run: StageRun, stage: Stage, e: unknown): Promise<void> {
  try {
    if (LIVE_RUN_STATES.includes(core.deps.repo.getRun(run.id)!.state)) return await failRemember(core, ticket, run, stage, FAILED.unfinished, message(e));
    say(core, ticket.key, 'remember.error', message(e));
  } catch (again) {
    console.error(`drover: the remember stage of ${ticket.key} could not be ended: ${message(again)}`);
  }
}

/** What the outcome run's Keeper reads: how each pull request of the ticket ended, in drover's own words. */
function outcomeNote(repo: Repo, key: string): string {
  const ended = repo.prsFor(key).filter(p => p.state === 'merged' || p.state === 'closed');
  return ['How this ticket ended, as drover read it on its pull requests.', ...ended.map(p => plain(`${p.repo}: ${p.state} ${p.url ?? ''}`.trimEnd())), ...(ended.length ? [] : ['No pull request of it was merged or closed.']), ''].join('\n');
}

/**
 * Starts the `remember` run (ownerless.ts), and is how an open one is entered again: a run that is no longer `starting` starts nothing,
 * its seat, the vault's work after it and the settle go on by themselves. In this order: no vault, or a dry run: passed at once as
 * skipped; the ticket at its token budget, or the keeper's agent kind held for a plan limit: failed, and the ticket goes on. Else the
 * outcome note (for an outcome run) and the ticket's evidence are written, for Keeper to read, and one keeper seat is opened with the
 * run's move to `working`. The vault itself is looked at when that seat starts (`beforeKeeper`).
 */
export async function startRemember(core: Core, ticket: Ticket, run: StageRun, stage: Stage): Promise<void> {
  const { repo } = core.deps;
  // `working` with no keeper seat at all: a daemon was killed between the skip's two writes below. It is gone through again, so no run stays open with nothing to end it.
  const seatless = run.state === 'working' && !repo.seatsForRun(run.id).some(s => s.role === 'keeper');
  if (run.state !== 'starting' && !seatless) return;
  try {
    const skip = ticket.config!.vault === undefined ? SKIPPED.noVault : ticket.dry ? SKIPPED.dry : null;
    if (skip !== null) {
      if (!seatless) runTo(repo, run.id, 'working');
      say(core, ticket.key, 'remember.skip', skip);
      return await core.passRun(ticket, core.deps.repo.getRun(run.id)!, stage, 'reported', `skipped: ${skip}`, 'daemon');
    }
    if (seatless) return await failRemember(core, ticket, run, stage, FAILED.unfinished);
    const why = refusal(core, ticket, stage.keeper!);
    if (why !== null) return await failRemember(core, ticket, run, stage, why);
    if (triggerOf(repo, ticket, run) === 'outcome') keepFile(join(ticketDir(ticket.key), 'notes', 'outcome.md'), outcomeNote(repo, ticket.key));
    writeEvidence(core, ticket.key); // a source Keeper reads: as it is before the seat
    repo.atomically(() => {
      runTo(repo, run.id, 'working');
      openSeats(core, ticket, run, 'keeper', [stage.keeper!]);
    });
  } catch (e) {
    await threw(core, ticket, run, stage, e);
  }
}

/** Why no Keeper may start on the ticket now, for a reason that would make any other seat wait: its token budget, a plan limit on its agent's kind. */
function refusal(core: Core, ticket: Ticket, persona: string): string | null {
  if (overBudget(core.deps.repo, ticket)) return FAILED.budget;
  return heldFor(core, ticket, persona) === null ? null : FAILED.limit(limitKind(ticket, persona) ?? 'its agent');
}

/**
 * For a queued keeper seat (seats.ts): the reason it ends now instead of waiting, with its result kept, or null. A keeper seat never
 * raises the budget ask and never waits on a held kind: either would hold its ticket. Nor does it wait longer than the stage's
 * timeout for the vault or an agent slot (`FAILED.waited`).
 */
export function refuseKeeper(core: Core, seat: Seat): string | null {
  const { repo, clock } = core.deps;
  const ticket = core.ticket(seat.ticket);
  const run = repo.getRun(seat.runId)!;
  // How long it has waited, as this daemon process saw it: from the first pass that found it queued. The time a daemon was not running
  // is not counted (nothing held the vault then), so a restart starts the count again.
  const { queued } = memoryOf(core);
  const since = queued.get(seat.id) ?? queued.set(seat.id, clock.now()).get(seat.id)!;
  const why = refusal(core, ticket, seat.persona) ?? (clock.now() - since >= core.stage(ticket, run.stageId).timeoutMin * 60_000 ? FAILED.waited : null);
  if (why !== null) keepResult(seat, { vault: 'none', reason: why });
  return why;
}

// seats whose vault work is not applied yet, by seat id, with their vault; the work in flight per vault; the seats this daemon process started
interface Memory { pending: Map<number, string>; chains: Map<string, Promise<void>>; started: Set<number>; queued: Map<number, number> } // `queued`: when this process first saw a keeper seat waiting
const memories = new WeakMap<Core, Memory>();
const memoryOf = (core: Core): Memory => memories.get(core) ?? memories.set(core, { pending: new Map(), chains: new Map(), started: new Set(), queued: new Map() }).get(core)!;

/** Whether another Keeper has the seat's vault: a keeper seat of any ticket that is starting or at work there, or one that ended and whose writes are not committed and checked yet. */
export function keeperBusy(core: Core, seat: Seat): boolean {
  const { repo } = core.deps;
  const vault = core.ticket(seat.ticket).config!.vault?.path;
  const pathOf = (s: Seat): string | undefined => repo.getTicket(s.ticket)?.config?.vault?.path;
  return [...memoryOf(core).pending.values()].includes(vault ?? '')
    || repo.liveSeats().some(s => s.id !== seat.id && s.role === 'keeper' && s.state !== 'queued' && pathOf(s) === vault)
    || repo.seatsWithPane().some(s => s.role === 'keeper' && pathOf(s) === vault && !keeperResult(s)); // ended, its pane not closed yet: its vault work has not started
}

/**
 * Right before a keeper seat's agent is started (seats.ts), in the queue: whether the vault is ready for it (`vaultReady`: the folder, a
 * branch, nothing half done, a git config held to the allow-list, the bound on what is uncommitted; under test, a temp vault). Not
 * ready: the seat's result is kept as failed with the fixed reason, which is returned; the caller ends the seat with no successor.
 * Ready: what the daemon needs afterwards is kept where no agent reaches it (`VaultAt`: the owner's uncommitted paths, the ignored
 * files, the worktrees' trees, the message of the commit to come), and the owner's uncommitted paths once more as a list Keeper may read.
 * Whatever throws is a refusal too.
 */
export async function beforeKeeper(core: Core, seat: Seat): Promise<string | null> {
  const { repo, git } = core.deps;
  const refuse = (reason: string): string => {
    keepResult(seat, { vault: 'failed', reason });
    return reason;
  };
  try {
    const ticket = core.ticket(seat.ticket);
    const config = ticket.config!;
    const path = config.vault?.path;
    if (path === undefined || !isAbsolute(path)) return refuse(NOT_ABSOLUTE);
    const ready = await vaultReady(core.deps, config);
    if ('skip' in ready) {
      // The fixed reason is what a human is shown; which setting it was goes to the log, whole.
      if (ready.skip === SKIP.unsafe) say(core, ticket.key, 'vault.unsafe', await unsafeConfig(git, 'vault', { path, gitDir: join(path, '.git') }, { trusted: config.trustedGitPrograms ?? [], trees: [path] }) ?? ready.skip);
      return refuse(ready.skip);
    }
    const run = repo.getRun(seat.runId)!;
    // Where the notes come from, as known now: per repo of the ticket, the head drover last committed or judged there (`lastHead`).
    const runs = repo.runsFor(ticket.key);
    const sources = orderedWorktrees(repo, ticket).flatMap(w => [lastHead(ticket, runs, w.repo)].filter(sha => sha !== undefined).map(sha => ({ repo: w.repo, sha })));
    const at: VaultAt = {
      path, branch: ready.branch, head: ready.head, dirty: ready.dirty, ignored: await git.ignoredFiles(ready.co), trees: await treesNow(core, ticket, run),
      message: vaultMessage(ticket.key, triggerOf(repo, ticket, run), run.id, sources),
    };
    keepFile(vaultAtFile(seat.id), JSON.stringify(at));
    keepFile(dirtyList(ticket.key), `${JSON.stringify(ready.dirty)}\n`);
    memoryOf(core).started.add(seat.id);
    return null;
  } catch (e) {
    say(core, seat.ticket, 'vault.error', message(e));
    return refuse(FAILED.unfinished);
  }
}

/** The skips after which the vault is still a repository whose uncommitted paths can be listed: what Keeper left there is said. */
const LISTABLE: string[] = [SKIP.midway, SKIP.detached, SKIP.tooDirty, SKIP.sparse, SKIP.included, SKIP.named];

/**
 * The paths uncommitted in the vault now that were not when the seat started: what it left there when nothing of it could be committed.
 * (With them, whatever the vault's owner newly edited meanwhile: the two cannot be told apart.) `co`: the checkout `vaultReady`
 * answered; without one (it answered a skip of `LISTABLE`) the vault is listed only while it is still a folder of its own with its own
 * `.git` and a git config held to the allow-list. Null when it cannot be listed.
 */
async function leftBy(core: Core, ticket: Ticket, at: VaultAt, co?: Checkout): Promise<string[] | null> {
  const { git } = core.deps;
  try {
    const own: Checkout = co ?? { path: at.path, gitDir: join(at.path, '.git') };
    const listable = co !== undefined || (ownDir(at.path) && lstatSync(own.gitDir, { throwIfNoEntry: false })?.isDirectory() === true
      && await unsafeConfig(git, 'vault', own, { trusted: ticket.config!.trustedGitPrograms ?? [], trees: [at.path] }) === null);
    const now = listable ? await git.dirty(own) : null;
    return now ? keeperPaths(at.dirty, now) : null;
  } catch {
    return null;
  }
}

type Step = { at: 'committed' | 'checked'; sha: string; parent: string } | { at: 'reverted'; sha: string; parent: string; revert: string };

/**
 * What the seat changed in the vault is committed, that commit checked, and undone on a hit: outside the queue, every git call through
 * the safe wrapper and on a checkout `vaultReady` answered now (so a vault that stopped being one since is not touched). Also for a
 * seat that timed out, lost its pane or was cancelled: what it wrote is in the vault all the same. The message kept before the seat
 * is how the commit is known: by it a commit a killed daemon made and did not record is found at the head, and against it the
 * recorded one is compared before it is checked or undone. Beside it: whether a worktree's tree differs from the one kept before the
 * seat, and which ignored paths were created or changed.
 */
async function vaultWork(core: Core, seat: Seat, at: VaultAt): Promise<Found> {
  const { repo, git } = core.deps;
  const ticket = core.ticket(seat.ticket);
  // The message's source lines (none in one an older daemon kept), said with the writes once its commit passed.
  const sources = at.message.split('\n').filter(l => l.startsWith('drover-source: ')).map(l => l.slice('drover-source: '.length));
  const found: Found = { result: { vault: 'none', reason: null }, writes: [], hits: [], ignored: [], sources };
  const failed = (reason: string, detail?: string, left: string[] | null = []): Found =>
    ({ ...found, left: left ?? [], unlisted: left === null, result: { ...found.result, vault: 'failed', reason, detail, ...(left?.length ? { left: left.length } : {}) } });
  const now = at.trees === null ? null : await treesNow(core, ticket, repo.getRun(seat.runId)!);
  if (at.trees !== null && now !== null && now !== at.trees) {
    const before = new Map<string, string | null>(JSON.parse(at.trees));
    found.changed = (JSON.parse(now) as [string, string | null][]).filter(([name, tree]) => before.get(name) !== tree).map(([name]) => name);
  }
  const ready = await vaultReady(core.deps, ticket.config!);
  if ('skip' in ready) return failed(ready.skip, undefined, LISTABLE.includes(ready.skip) ? await leftBy(core, ticket, at) : null);
  if (ready.branch !== at.branch) return failed(FAILED.commit, BRANCH_MOVED, await leftBy(core, ticket, at, ready.co));
  const ignored = at.ignored === null ? null : await git.ignoredFiles(ready.co);
  if (ignored === null) found.result.ignored = 'not compared';
  else found.ignored = ignoredChanges(at.ignored!, ignored);

  let step = parsed<Step>(stepFile(seat.id));
  const keep = (next: Step): void => keepFile(stepFile(seat.id), JSON.stringify(step = next));
  const subject = at.message.slice(0, at.message.indexOf('\n'));
  // What landed in the vault since the seat started. A commit that is not drover's may hold Keeper's writing: nobody checks it, so it is said.
  const since = ready.head === at.head ? [] : await git.commitsSince(ready.co, at.head);
  const foreign = since ? since.filter(c => !c.drover).map(c => c.sha) : [ready.head];
  if (foreign.length) Object.assign(found, { foreign, result: { ...found.result, foreign: foreign.length } });
  // Made by a daemon that was killed before it could say so: known by its message, wherever it lies under what its owner committed since.
  const ours = step ? undefined : since?.find(c => c.drover && c.message === at.message);
  if (ours) keep({ at: 'committed', sha: ours.sha, parent: ours.parent });
  if (!step && !memoryOf(core).started.has(seat.id)) {
    // The seat did not start and end under this daemon: for how long the daemon was away is not known, and what is uncommitted in the
    // vault now may be its owner's work of that time. Nothing is committed; what is there is asked about.
    const left = await leftBy(core, ticket, at, ready.co);
    return left?.length === 0 ? found : failed(FAILED.commit, AWAY, left);
  }
  if (!step) {
    const made = await commitKeeper(core.deps, { co: ready.co, branch: at.branch, dirty: at.dirty }, at.message);
    if (made === 'none') return found;
    if ('failed' in made) return made.failed === UNREAD_BACK ? { ...failed(FAILED.commit, made.failed), unchecked: true } : { ...failed(FAILED.commit, made.failed, await leftBy(core, ticket, at, ready.co)), filtered: made.failed === FILTER_APPLIES };
    crashPoint('vault.committed');
    keep({ at: 'committed', sha: made.sha, parent: made.parent });
  }
  const { sha, parent } = step!;
  const mine = await git.droverCommit(ready.co, sha);
  if (mine?.message !== at.message || mine.parent !== parent) return { ...failed(FAILED.commit, 'the commit kept for this seat is not the one drover made'), unchecked: true };
  const changes = await git.changes(ready.co, parent, sha);
  const paths = (changes ?? []).map(c => c.path);
  found.hits = await checkCommit(core.deps, ready.co, { sha, parent });
  if (!found.hits.length) {
    keep({ at: 'checked', sha, parent });
    return { ...found, writes: paths, result: { ...found.result, vault: 'written', sha, n: paths.length } };
  }
  if (step!.at === 'committed') {
    // A revert a killed daemon made and did not record is among the commits since, under the same run line.
    const undone = since?.find(c => c.drover && c.message === `Revert "${subject}"\n\n${at.message.slice(at.message.lastIndexOf('\n') + 1)}`);
    const back = undone ? { ok: true as const, sha: undone.sha } : await git.revertPaths(ready.co, sha, at.branch);
    if (!back.ok) return { ...failed(FAILED.reverted, `the revert could not be made (${back.output}): the commit ${sha} is still in the vault`), stuck: sha };
    crashPoint('vault.reverted');
    keep({ at: 'reverted', sha, parent, revert: back.sha });
  }
  return { ...found, revert: (step as Extract<Step, { at: 'reverted' }>).revert, result: { ...found.result, vault: 'reverted', reason: FAILED.reverted, sha } };
}

/** One line per hit: where and what, never the text; at most `MAX_HITS_SHOWN`, then how many more. */
const hitLines = (hits: Hit[]): string[] => capped(hits.map(h => plain(`${h.path}${h.line === null ? '' : `:${h.line}`} ${h.what}`)), MAX_HITS_SHOWN);
const vaultAsk = (core: Core, key: string, title: string, body: string, subject: string | null): void =>
  void insertAsk(core, { ticket: key, runId: null, type: 'approve', title, body, options: [], kind: 'vault', subject }, 'daemon');

/** Adds the notes to the ticket's list of what was written, each with the commit that wrote it last, and logs each (`vault.write`). */
function recordWrites(core: Core, key: string, paths: string[], sha: string): void {
  for (const line of capped(paths.map(path => `${plain(path)} ${sha}`), MAX_WRITES_LOGGED)) say(core, key, 'vault.write', line);
  const listed = new Map(vaultWrites(key).map(w => [w.path, w.sha]));
  for (const path of paths) listed.set(path, sha);
  keepFile(writtenFile(key), `${JSON.stringify([...listed].map(([path, at]) => ({ path, sha: at })))}\n`);
}

/**
 * What the vault's work found, applied in the queue: the log (each write, a revert, the ignored paths, a commit nobody checked), the
 * asks beside the ticket, the list of written notes, and the seat's result, which is what its run's settle and the next Keeper of the
 * vault wait for. A worktree that changed makes the result's reason `FAILED.worktree`, whatever the vault's part was. Paths the seat
 * left uncommitted are logged (`vault.uncommitted`; the one line `UNLISTED` when the vault could not be listed, and the ask then has its own title and body, `UNLISTED_ASK`) and asked about in the same step, so no later Keeper finds them in its dirty set
 * before that ask exists. Then the ticket's evidence is written again. Whatever throws here fails the seat's result instead. A killed job (`found` null: the daemon is stopping) applies nothing; the next daemon goes on.
 */
async function applyKeeper(core: Core, seat: Seat, found: Found | null): Promise<void> {
  if (!found) return;
  const key = seat.ticket;
  try {
    const result = { ...found.result };
    if (found.writes.length && result.sha !== undefined) {
      recordWrites(core, key, found.writes, result.sha);
      for (const line of found.sources ?? []) say(core, key, 'vault.source', line);
    }
    if (found.ignored.length) {
      const lines = capped(found.ignored.map(plain), MAX_IGNORED_SHOWN);
      say(core, key, 'vault.ignored', lines.join(', '));
      vaultAsk(core, key, IGNORED_ASK(key), [IGNORED_ASK_BODY, ...lines].join('\n'), null);
    }
    if (result.ignored) say(core, key, 'vault.ignored', 'ignored paths not compared');
    if (found.left?.length || found.unlisted) {
      const lines = found.unlisted ? [UNLISTED] : capped(found.left!.map(plain), MAX_IGNORED_SHOWN);
      say(core, key, 'vault.uncommitted', lines.join(', '));
      if (found.unlisted) vaultAsk(core, key, UNLISTED_ASK(key), UNLISTED_ASK_BODY, null);
      else vaultAsk(core, key, UNCOMMITTED_ASK(key), [UNCOMMITTED_ASK_BODY, ...(found.filtered ? [FILTER_LINE] : []), ...lines].join('\n'), null);
    }
    if (found.revert !== undefined) {
      say(core, key, 'vault.revert', `${result.sha} reverted by ${found.revert}`);
      vaultAsk(core, key, VAULT_ASK(key), [VAULT_ASK_BODY, ...hitLines(found.hits)].join('\n'), found.revert);
    }
    if (found.stuck !== undefined) vaultAsk(core, key, VAULT_ASK(key), [STUCK_ASK(found.stuck), ...hitLines(found.hits)].join('\n'), null);
    if (found.unchecked) {
      say(core, key, 'vault.unchecked', `${result.detail ?? ''}: a commit of Keeper's writes is in the vault and was not checked`);
      console.error(`drover: ${key}: a vault commit could not be checked: ${result.detail ?? ''}`);
      vaultAsk(core, key, UNCHECKED_ASK(key), UNCHECKED_ASK_BODY, null);
    }
    if (found.foreign?.length) {
      const shas = capped(found.foreign.map(plain), MAX_IGNORED_SHOWN);
      say(core, key, 'vault.unchecked', `commits not drover's since Keeper started: ${shas.join(', ')}`);
      vaultAsk(core, key, UNCHECKED_ASK(key), [FOREIGN_ASK_BODY, ...shas].join('\n'), null);
    }
    if (found.changed?.length) Object.assign(result, { reason: FAILED.worktree, detail: found.changed.map(plain).join(', ') });
    keepResult(seat, result);
  } catch (e) {
    // What could not be recorded (a daemon-side file that cannot be written or read) fails the seat's run; it never leaves it open.
    say(core, key, 'vault.error', message(e));
    try { keepResult(seat, { vault: 'failed', reason: FAILED.unfinished, detail: message(e) }); } catch { /* the next daemon's start tries again (`recoverKeepers`) */ }
  } finally {
    memoryOf(core).pending.delete(seat.id); // whatever happened: the vault is not left busy
    // No result could be kept (the ticket's folder cannot be written): said in the store, so that no later daemon's start does this
    // seat's vault work, and raises its asks, once more.
    if (keeperResult(seat) === undefined) core.deps.repo.setMeta(appliedMark(seat.id), '1');
    writeEvidence(core, key);
  }
}

/**
 * Wherever a keeper seat ends, however it ends, once it names no pane (seats.ts `finish`, `closeSeatPane`): its vault work is started, behind any other in flight on the same
 * vault, and what it finds is applied in the queue. Not the run's job (`dropTimers` would end it with the run, which is exactly when a
 * cancelled ticket's Keeper needs it): its own, under a number no run and no seat's start has. A seat with a result already (it was
 * refused before it started) has none; a seat that never started has nothing in the vault, and its result says it did not finish.
 * Returns whether the vault's work was started by this call.
 */
export function afterKeeper(core: Core, seat: Seat): boolean {
  const memory = memoryOf(core);
  if (memory.pending.has(seat.id) || keeperResult(seat) || core.deps.repo.getMeta(appliedMark(seat.id)) !== null) return false;
  const at = vaultAt(seat.id);
  if (!at) return (keepResult(seat, { vault: 'none', reason: FAILED.unfinished }), false);
  memory.pending.set(seat.id, at.path);
  const outcome = (memory.chains.get(at.path) ?? Promise.resolve()).then(() => vaultWork(core, seat, at))
    .catch((e): Found => ({ result: { vault: 'failed', reason: FAILED.unfinished, detail: message(e) }, writes: [], hits: [], ignored: [] }));
  memory.chains.set(at.path, outcome.then(() => {}));
  core.startJob(-seat.id - 0.5, { outcome, kill() {} }, found => applyKeeper(core, seat, found));
  return true;
}

/** At a daemon's start (recovery.ts): the vault work of every keeper seat that ended and has no result is started again, and goes on from what was kept. */
export function recoverKeepers(core: Core): void {
  const { repo } = core.deps;
  for (const seat of repo.ticketRows().flatMap(t => repo.seatsForTicket(t.key))) if (seat.role === 'keeper' && seat.state === 'ended' && seat.paneId === null) afterKeeper(core, seat); // one that names a pane: once it is closed (seats.ts)
}

/**
 * What `drover project add` warns of about the vault (daemon/server.ts): a `vault.mcp` that is parsed and not used, a vault no Keeper
 * could start on now (with the reason a `remember` run would fail with), one without its own instructions file, and a flow whose
 * `remember` stage will be skipped for lack of a vault. Fixed texts; none of them stops the project from being added.
 */
export async function vaultWarnings(deps: { git: GitReader }, config: ProjectConfig): Promise<string[]> {
  if (config.vault === undefined) {
    return Object.entries(config.flows).filter(([, stages]) => stages.some(s => s.id === 'remember')).map(([flow]) => `flow ${flow}: its remember stage is skipped: the project has no vault block`);
  }
  const ready = await vaultReady(deps, config);
  return [
    ...(config.vault.mcp === undefined ? [] : ['vault.mcp is not used yet: Keeper reads the vault\'s files']),
    ...('skip' in ready ? [`vault: ${ready.skip}: no note is written until that changes`]
      : lstatSync(join(ready.co.path, 'AGENTS.md'), { throwIfNoEntry: false }) ? [] : ['vault: it has no AGENTS.md, so Keeper has only its prompt to go by']),
  ];
}

/** A keeper's `done` has nothing to vet: what it wrote is in the vault, and the daemon's commit and check are what judge it. */
export const vetKeeper: Vetter = () => '';

/**
 * Once the run's keeper seats have ended (seats.ts) and the latest has its result: written or nothing to write, after a seat that
 * reported `done`: the run passes as reported. Anything else: the run fails with the result's reason (`FAILED.unfinished` for a seat
 * that did not finish) and the ticket goes on. It throws nothing: a settler that throws would fail the ticket.
 */
export const settleKeeper: Settler = async (core, run) => {
  const { repo } = core.deps;
  const ticket = core.ticket(run.ticket);
  const stage = core.stage(ticket, run.stageId);
  try {
    const seats = repo.seatsForRun(run.id).filter(s => s.role === 'keeper' && s.round === run.round);
    const seat = seats.at(-1)!;
    const result = keeperResult(seat);
    if (!result) {
      // Its vault work is not applied yet: it has not started while the seat names a pane (seats.ts), and is in flight while it is pending.
      if (seat.paneId !== null || memoryOf(core).pending.has(seat.id)) return;
      return await failRemember(core, ticket, run, stage, FAILED.unfinished, 'the seat\'s result could not be kept'); // nothing will ever write one: the run does not stay open for it
    }
    // A worktree that changed under any try of the round fails the run, also when a later try was clean: it is what shows a hole in the sandbox or the hook.
    const changed = seats.map(s => keeperResult(s)).find(r => r?.reason === FAILED.worktree);
    if (changed) return await failRemember(core, ticket, run, stage, FAILED.worktree, changed.detail);
    if (seat.outcome !== 'done' || result.reason !== null) return await failRemember(core, ticket, run, stage, result.reason ?? FAILED.unfinished, result.detail);
    const what = result.vault === 'written' ? `${result.n} notes written, commit ${result.sha!.slice(0, 7)}` : 'nothing to write';
    const notes = [what, ...(result.ignored ? ['ignored paths not compared'] : []), ...(result.foreign ? [`${result.foreign} commit${result.foreign === 1 ? '' : 's'} not drover's ${result.foreign === 1 ? 'was' : 'were'} not checked`] : [])];
    await core.passRun(ticket, run, stage, 'reported', notes.join('; '), 'daemon');
  } catch (e) {
    await threw(core, ticket, run, stage, e);
  }
};

/**
 * An answer to a `vault` ask, carried out before it is recorded (asks.ts): whatever refuses here leaves the ask open. An ask with no
 * subject (ignored paths, a commit nobody checked or could undo) is only closed by either answer. For a reverted write: `reject`
 * leaves it reverted (`rejectVault`); `approve` undoes the revert, on a checkout `vaultReady` answers now, while none of its notes changed
 * since (`revertPaths` refuses otherwise: `MOVED_ON`), and the notes are listed as written again, with the sources the reverted commit named.
 *
 * A restore already made for the ask (a daemon died after it and before the answer was recorded, so the ask is open again) is found
 * among the commits since the revert, by the message `revertPaths` gives it, and what is left of it decides (`restoreNow`): in effect,
 * approve takes it, not made twice; none or some of it, approve is refused (`MOVED_ON`), so nothing is recorded as written that is not
 * there; git cannot say, refused (`RESTORE_UNSURE`).
 */
export async function answerVault(core: Core, ticket: Ticket, ask: Ask): Promise<void> {
  const { git } = core.deps;
  const key = ticket.key;
  if (ask.subject === null) return say(core, key, ask.title === IGNORED_ASK(key) ? 'vault.ignored.seen' : 'vault.seen', `ask ${ask.id}: ${ask.answer}`);
  if (ask.answer !== 'approve') return rejectVault(core, ticket, ask);
  const ready = ticket.config?.vault === undefined ? { skip: SKIP.gone } : await vaultReady(core.deps, ticket.config);
  if ('skip' in ready) throw new EngineError('bad_state', ready.skip);
  const revert = await git.droverCommit(ready.co, ask.subject);
  const made = revert ? await restoreOf(git, ready.co, ask.subject, revert.message) : undefined;
  const now = made ? await restoreNow(git, ready.co, ready.head, made) : null;
  if (now === 'unread') throw new EngineError('bad_state', RESTORE_UNSURE);
  if (now !== null && now !== 'in effect') throw new EngineError('bad_state', MOVED_ON);
  const back = made ? { ok: true as const, sha: made.sha } : revert && await git.revertPaths(ready.co, ask.subject, ready.branch);
  if (!back?.ok) throw new EngineError('bad_state', MOVED_ON);
  crashPoint('vault.restored');
  say(core, key, 'vault.restore', `${ask.subject} reverted by ${back.sha}`);
  const restored = await git.droverCommit(ready.co, back.sha); // its own parent: the vault's owner may have committed since the revert
  recordWrites(core, key, (restored && await git.changes(ready.co, restored.parent, back.sha) || []).map(c => c.path), back.sha);
  // The commits the restored notes describe: the source lines of the commit the revert undid (none in one an older daemon made).
  const wrote = revert && await git.droverCommit(ready.co, revert.parent);
  for (const line of (wrote?.message ?? '').split('\n').filter(l => l.startsWith('drover-source: '))) say(core, key, 'vault.source', line.slice('drover-source: '.length));
}

/**
 * The restore drover made of the revert `subject` (whose message is `message`) among the commits since it, by the message `revertPaths`
 * gives it; undefined when there is none, null when those commits cannot be read.
 */
async function restoreOf(git: GitReader, co: Checkout, subject: string, message: string): Promise<{ sha: string; parent: string } | null | undefined> {
  const restore = `Revert "${message.slice(0, message.indexOf('\n'))}"\n\n${message.slice(message.lastIndexOf('\n') + 1)}`;
  const since = await git.commitsSince(co, subject);
  return since && since.find(c => c.drover && c.message === restore);
}

/**
 * A reject of a reverted write: it leaves the revert as it is, and never closes the ask without having looked for a restore drover made
 * before it stopped. The vault's history is read whatever its readiness (`vaultHistory`); nothing is looked at, and the reject goes
 * through, when the vault is no longer the one the project names, or no repository is there. The revert not in that history (it was
 * rewritten) has no restore to look for: through, and the log says so. A restore found:
 * - in effect (every note as it left them): reverted, so the vault is again as the ask says; refused when that cannot be done
 *   (`RESTORE_KEPT`; `RESTORE_UNREAD` when the revert was made and not read back), or while the vault is not ready for it (`RESTORE_WAITS`);
 * - none of it (every note changed since: the owner reverted it, or a daemon did and died, or later commits changed them): through;
 * - some of it: refused with what the owner can do so that a reject goes through (`RESTORE_KEPT`);
 * - git cannot say: refused (`RESTORE_UNSURE`).
 * No restore found: through, ready or not. Refused while git cannot read what it must, or drover may not read the vault (`RESTORE_UNKNOWN`).
 */
async function rejectVault(core: Core, ticket: Ticket, ask: Ask): Promise<void> {
  const { git } = core.deps;
  const key = ticket.key;
  const subject = ask.subject!;
  const through = (why = ''): void => say(core, key, 'vault.reject', plain(`${subject}${ask.note ? `: ${ask.note}` : ''}${why}`));
  const unknown = (): never => { throw new EngineError('bad_state', RESTORE_UNKNOWN); };
  const config = ticket.config;
  const named = vaultNamed(core, ticket);
  if (config?.vault === undefined || named === undefined || !samePath(named, config.vault.path)) return through(' (the vault is no longer the project\'s: nothing in it was looked at)');
  const ready = await vaultReady(core.deps, config);
  const co = 'skip' in ready ? await vaultHistory(core.deps, config) : ready.co;
  if (co === null) return unknown();
  if ('gone' in co) return through(` (${co.gone}: nothing in it was looked at)`);
  const revert = await git.droverCommit(co, subject);
  if (!revert) return await git.hasCommit(co, subject) === false ? through(' (the revert was not found in the vault\'s history, so no restore of it was looked for)') : unknown();
  const made = await restoreOf(git, co, subject, revert.message);
  if (made === null) return unknown();
  if (!made) return through();
  const head = 'skip' in ready ? (await git.facts(co))?.head : ready.head;
  if (!head) return unknown();
  const now = await restoreNow(git, co, head, made);
  if (now === 'unread') throw new EngineError('bad_state', RESTORE_UNSURE);
  if (now === 'some') throw new EngineError('bad_state', RESTORE_KEPT);
  if (now === 'in effect') {
    if ('skip' in ready) throw new EngineError('bad_state', RESTORE_WAITS(ready.skip));
    const undone = await git.revertPaths(ready.co, made.sha, ready.branch);
    if (!undone.ok) throw new EngineError('bad_state', undone.output === REVERT_UNREAD ? RESTORE_UNREAD : RESTORE_KEPT);
    say(core, key, 'vault.revert', `restore ${made.sha} made before the daemon stopped, reverted by ${undone.sha}`);
  }
  through(now === 'none' ? ` (the restore ${made.sha} was changed since: nothing of it was left to undo)` : '');
}

/** The vault path the ticket's project names now, from its drover.yaml; the ticket's own when that cannot be read. Undefined: none. */
function vaultNamed(core: Core, ticket: Ticket): string | undefined {
  const project = core.deps.repo.getProject(ticket.project);
  try {
    return project ? loadProject(project.path).vault?.path : undefined;
  } catch {
    return ticket.config?.vault?.path;
  }
}

/**
 * What is left of a found restore (`made`) in the vault at `head`, note by note: `in effect` while every note it restored is as it
 * left it (no commit since changed it, nothing uncommitted in it), `none` while no note is (each was changed since, by a commit),
 * `unread` when git cannot say (`RESTORE_UNSURE`), else `some` (also with anything uncommitted in one of them). drover reverts a restore only whole
 * (`revertPaths`), so `some` cannot be undone cleanly: once its owner reverts it by hand, every note is changed since, and it is `none`.
 */
async function restoreNow(git: GitReader, co: Checkout, head: string, made: { sha: string; parent: string }): Promise<'in effect' | 'none' | 'some' | 'unread'> {
  const [own, since, dirty] = [await git.changes(co, made.parent, made.sha), await git.changes(co, made.sha, head), await git.dirty(co)];
  if (!own || !since || !dirty) return 'unread';
  const names = (c: { path: string; from?: string }): string[] => (c.from === undefined ? [c.path] : [c.path, c.from]);
  const paths = [...new Set(own.flatMap(names))];
  if (dirty.some(d => paths.includes(d) || (d.endsWith('/') && paths.some(p => p.startsWith(d))))) return 'some';
  const changed = new Set(since.flatMap(names));
  const left = paths.filter(p => !changed.has(p)).length;
  return left === paths.length ? 'in effect' : left === 0 ? 'none' : 'some';
}

settlers.keeper = settleKeeper;
vetters.keeper = vetKeeper;
