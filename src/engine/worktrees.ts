import { rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type HerdrDriver, HerdrError, type PaneInfo, type WorktreeInfo } from '../herdr/driver';
import { reviewTree, ticketDir } from '../paths';
import type { Repo } from '../store/repo';
import type { Ticket, Worktree } from '../types';
import type { Core } from './core';
import { crashPoint } from './crashpoint';
import type { GitReader } from './git';
import { branchName, ownDir, writeAtomic } from './folder';
import { message } from './errors';
import { knownTrees, unsafeConfig } from './repo-config';
import { nameWorkspace, workspaceLabel } from './names';
import { ours, panesOf, present, samePath } from './ownership';

interface Deps { repo: Repo; herdr: HerdrDriver; git: GitReader }

/** What became of a worktree that was to be removed: `dirty` and `failed` keep it, `gone` and `unread` found nothing to ask herdr for. */
export type Removal = 'removed' | 'gone' | 'dirty' | 'failed' | 'unread';

/**
 * The worktree of the ticket's repo `name` on `branch`, in a herdr workspace. herdr makes it (`worktree create`: a plain `git worktree
 * add`, the human's hooks and filters running on files that are the project's own), but for a review: its branch holds a stranger's
 * files, so drover makes that worktree itself with every hook and filter off (`addWorktree`, git.ts), at `reviewTree`, and herdr only
 * opens it. One that is there on that branch already (herdr failed to open it the last time) is opened as it is.
 */
export async function makeWorktree({ repo, herdr, git }: Deps, ticket: Ticket, name: string, branch: string): Promise<WorktreeInfo> {
  const main = ticket.config!.repos[name]!;
  if (ticket.kind !== 'review') return herdr.createWorktree(main, branch, workspaceLabel(ticket.key, name));
  const path = reviewTree(ticket.key, name);
  const refused = ownDir(path) && await git.branch(path, main) === branch ? null : await git.addWorktree(main, path, branch);
  if (refused !== null) {
    try {
      rmdirSync(dirname(path)); // the review's own folder, which the add made and left empty
    } catch { /* not empty, or not there */ }
    throw new HerdrError('failed', `the worktree of ${name} at ${path} on ${branch} was not made: ${refused}`);
  }
  const opened = await herdr.openWorktree(path, main);
  await nameWorkspace({ repo, herdr }, ticket.key, opened.workspaceId, name); // herdr names it by its folder
  return opened;
}

/**
 * The store's mark (in `meta`: the store is no agent's to read or write) that drover asked herdr for the ticket's worktree of `name`:
 * the branch, and the checkouts herdr showed open right before it first asked (`open`). Set only from a snapshot that was read, and
 * never dropped or rewritten for want of one. When a create throws (a herdr that timed out may have made the worktree all the same) it
 * gets `made`: the checkouts that appeared during that create, from a snapshot right after it, the only ones it can have made; kept as
 * it was when that snapshot cannot be read. Dropped with the record, or when the ticket is cancelled or done (`forgetMaking`).
 */
const makingKey = (key: string, name: string): string => `worktree_making ${key} ${name}`;
interface Making { branch: string; open: string[]; made?: string[] }
const openPaths = (panes: PaneInfo[]): string[] => [...new Set(panes.map(p => p.workspacePath).filter((p): p is string => !!p))];
const making = (repo: Repo, key: string, name: string): Making | null => {
  const value = repo.getMeta(makingKey(key, name));
  return value === null ? null : JSON.parse(value) as Making;
};

/** Drops the ticket's marks (`makingKey`): it is cancelled or done, and makes no worktree any more. */
export function forgetMaking(repo: Repo, ticket: Ticket): void {
  for (const name of Object.keys(ticket.config?.repos ?? {})) repo.deleteMeta(makingKey(ticket.key, name));
}

/**
 * The worktree herdr made of `main` on `branch` that no ticket records, as `panes` shows it open: a daemon that died between herdr's
 * `worktree create` and the record left it, and herdr would not make that branch's checkout again. Looked for only while drover's
 * mark that it set out to make that worktree is there (`making`): without it a checkout on the branch is someone else's, and is never
 * taken. Nor is one that was open already when drover asked for its own (the mark's `open`, by path, which stays what it is when herdr
 * restarts and hands its ids out again): that one was not made by that create, and is what made herdr refuse it. After a create
 * that threw, only one that appeared during it is (the mark's `made`); after a daemon that died in one, any other. Taken
 * (`worktree.adopt`) when git says it is a checkout of `main` on `branch` whose `.git` is git's own. Any pane of its workspace serves
 * as its root pane: the root is only the pane new ones are split from (`rootPane` takes any pane of the workspace when the recorded
 * one is gone), so the order herdr lists panes in does not matter. (A review's worktree is at a path of drover's own: `makeWorktree`
 * opens the one there.)
 */
async function leftBehind({ repo, git }: Pick<Deps, 'repo' | 'git'>, key: string, panes: PaneInfo[], main: string, mark: Making): Promise<WorktreeInfo | null> {
  const recorded = new Set(repo.ticketRows().flatMap(t => repo.worktreesFor(t.key)).map(w => w.workspaceId));
  const seen = new Set<string>();
  for (const p of panes) {
    if (!p.workspacePath || recorded.has(p.workspaceId) || seen.has(p.workspaceId) || samePath(p.workspacePath, main)) continue;
    seen.add(p.workspaceId);
    if (mark.open.some(o => samePath(o, p.workspacePath!))) continue;
    if (mark.made && !mark.made.some(m => samePath(m, p.workspacePath!))) continue; // after a create that threw: only what it made
    if (!ownDir(p.workspacePath) || await git.branch(p.workspacePath, main) !== mark.branch || !await git.pointerIntact(main, p.workspacePath)) continue;
    repo.log({ ticket: key, actor: 'daemon', action: 'worktree.adopt', reason: `${p.workspacePath} on ${mark.branch}: made by herdr and recorded nowhere; it is used` });
    return { path: p.workspacePath, workspaceId: p.workspaceId, rootPaneId: p.paneId };
  }
  return null;
}

/**
 * One worktree per project repo, in config order, all on the ticket's branch. Repos that already have one are skipped.
 * herdr also opens a workspace for the repo's main checkout, or reuses one that is open: one the snapshots
 * before and after show it opened is recorded (`recordMainWorkspace`), for `closeMainWorkspaces`. When
 * either snapshot cannot be read nothing is recorded.
 */
export async function createWorktrees({ repo, herdr, git }: Deps, ticket: Ticket): Promise<void> {
  const config = ticket.config!;
  const branch = branchName(config.branch, ticket.key, ticket.title);
  const existing = new Set(repo.worktreesFor(ticket.key).map(w => w.repo));
  const snapshot = () => herdr.snapshot().catch(() => null);
  // Asked on every call, of the worktrees that were there too: a ticket that failed here and is tried again is asked again.
  const safe = async (name: string, main: string): Promise<void> => {
    const wt = repo.worktreesFor(ticket.key).find(w => w.repo === name)!;
    const gitDir = await git.gitDir(main, wt.path);
    const why = gitDir === null ? `${name}: drover cannot find the git directory of its new worktree, so it cannot tell whether git would start a file from that worktree.`
      : await unsafeConfig(git, name, { path: wt.path, gitDir }, { trusted: config.trustedGitPrograms ?? [], trees: knownTrees(repo, config) }); // as the worktree sees it: a conditional include
    if (why !== null) throw new Error(why);
  };
  for (const [name, path] of Object.entries(config.repos)) {
    if (existing.has(name)) {
      await safe(name, path);
      continue;
    }
    const before = await snapshot();
    const had = making(repo, ticket.key, name); // an earlier create of it that threw, or a daemon that died before it recorded it
    const mark = had?.branch === branch ? had : null;
    const left = mark && before && ticket.kind !== 'review' ? await leftBehind({ repo, git }, ticket.key, before, path, mark) : null;
    // A first mark only from a snapshot: without one nothing could tell a checkout open before this create from the one it makes.
    if (!mark && before) repo.setMeta(makingKey(ticket.key, name), JSON.stringify({ branch, open: openPaths(before) }));
    let wt: WorktreeInfo;
    try {
      wt = left ?? await makeWorktree({ repo, herdr, git }, ticket, name, branch);
    } catch (e) {
      const now = making(repo, ticket.key, name);
      const after = now && before && await snapshot();
      if (now && after) {
        const appeared = openPaths(after).filter(p => !openPaths(before!).some(b => samePath(b, p)) && !now.open.some(o => samePath(o, p)));
        repo.setMeta(makingKey(ticket.key, name), JSON.stringify({ ...now, made: [...new Set([...(now.made ?? []), ...appeared])] }));
      }
      throw e;
    }
    crashPoint('worktree.created');
    repo.atomically(() => {
      repo.upsertWorktree({ ticket: ticket.key, repo: name, ...wt, branch, setupDone: false, kept: false });
      repo.deleteMeta(makingKey(ticket.key, name));
    });
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'worktree.create', reason: `${name} at ${wt.path} on ${branch}` });
    if (left) await nameWorkspace({ repo, herdr }, ticket.key, wt.workspaceId, name); // an adopted one is named by its folder
    const after = before && await snapshot();
    // An adopted worktree's create opened the main checkout's workspace before this snapshot: drover's when it appeared during that
    // create (the mark's `made`), or, after a daemon that died in it, when it was not open before drover first asked (`open`).
    const mine = mark && (mark.made ? mark.made.some(m => samePath(m, path)) : !mark.open.some(o => samePath(o, path)));
    const opened = left ? (mine ? before!.find(p => p.workspacePath && samePath(p.workspacePath, path)) : undefined)
      : after?.find(p => p.workspacePath && samePath(p.workspacePath, path) && !before!.some(b => b.workspaceId === p.workspaceId));
    if (opened?.terminalId) repo.recordMainWorkspace(path, opened.workspaceId, opened.terminalId);
    await safe(name, path);
  }
}

const keptSaid = new WeakMap<Repo, Set<string>>(); // `<workspace> <path>` already logged as `workspace.keep`, per store: once per daemon run

/**
 * Closes the main-checkout workspaces drover had herdr open (`createWorktrees`) whose repo has no
 * worktree left in the store, for any ticket. One is closed only while `panes` shows it open for that
 * checkout with exactly one pane, the one recorded (same terminal: after a herdr restart every pane is
 * on a new terminal, and a workspace with the same id and checkout may be the human's), no agent in it
 * and nothing but its shell running (`paneIdle`) (`workspace.close`). Otherwise, also when herdr
 * cannot tell what runs in it or refuses the close for a worktree workspace still linked to it, the
 * record stays and that is logged once per daemon run (`workspace.keep`). One that is gone, or whose
 * id names another checkout now, has its record dropped. Any other failed close is logged and the record stays.
 */
export async function closeMainWorkspaces(core: Core, panes: PaneInfo[]): Promise<void> {
  const { repo, herdr } = core.deps;
  const inUse = repo.listTickets().flatMap(t => repo.worktreesFor(t.key).map(w => t.config?.repos[w.repo]));
  const said = keptSaid.get(repo) ?? keptSaid.set(repo, new Set()).get(repo)!;
  for (const main of repo.mainWorkspaces()) {
    if (inUse.some(p => p !== undefined && samePath(p, main.repoPath))) continue;
    const own = panes.filter(p => p.workspaceId === main.workspaceId && p.workspacePath && samePath(p.workspacePath, main.repoPath));
    if (!own.length) {
      repo.dropMainWorkspace(main.repoPath);
      continue;
    }
    const keep = (why: string) => {
      const key = `${main.workspaceId} ${main.repoPath}`;
      if (said.has(key)) return;
      said.add(key);
      repo.log({ ticket: null, actor: 'daemon', action: 'workspace.keep', reason: `${main.repoPath}: ${why} (workspace ${main.workspaceId})` });
    };
    const pane = own[0]!;
    if (own.length > 1 || pane.status !== 'none') {
      keep('something else runs in its workspace');
      continue;
    }
    if (pane.terminalId !== main.terminalId) {
      keep('its pane is not the one herdr opened for drover (herdr may have restarted)');
      continue;
    }
    if (!(await herdr.paneIdle(pane.paneId).catch(() => false))) {
      keep('its pane runs something besides its shell, or herdr cannot tell');
      continue;
    }
    try {
      await herdr.closeWorkspace(main.workspaceId);
    } catch (e) {
      if (e instanceof HerdrError && e.code === 'in_use') keep('herdr keeps it while a worktree workspace is linked to it');
      else repo.log({ ticket: null, actor: 'daemon', action: 'herdr.error', reason: `close workspace ${main.workspaceId}: ${message(e)}` });
      continue;
    }
    repo.dropMainWorkspace(main.repoPath);
    repo.log({ ticket: null, actor: 'daemon', action: 'workspace.close', reason: main.repoPath });
  }
}

/**
 * The daemon's own look at each worktree's `.git` (git.ts `pointerIntact`), before a stage's check and before herdr is asked to open
 * a worktree: why nothing more may run on the ticket, a fixed sentence that names the repo; null when every one is as it was made.
 */
export async function pointerChanged({ repo, git }: Pick<Deps, 'repo' | 'git'>, ticket: Ticket, only?: string): Promise<string | null> {
  for (const wt of orderedWorktrees(repo, ticket).filter(w => only === undefined || w.repo === only)) {
    if (!await git.pointerIntact(ticket.config!.repos[wt.repo]!, wt.path)) {
      return `${wt.repo}: the .git file of its worktree is not the one drover made the worktree with (changed, replaced or gone), so git run there could be led to a git directory of an agent's making. drover runs nothing more on this ticket: look at the worktree before you retry.`;
    }
  }
  return null;
}

/** The ticket's worktrees in config repo order; agents work in a pane of the first. */
export function orderedWorktrees(repo: Repo, ticket: Ticket): Worktree[] {
  const order = Object.keys(ticket.config!.repos);
  return repo.worktreesFor(ticket.key).sort((a, b) => order.indexOf(a.repo) - order.indexOf(b.repo));
}

/**
 * The pane to split for an agent of the ticket: the first worktree's root pane, as `panes` shows it
 * (the caller made sure that worktree is there). When the recorded root pane is gone, or its id now
 * names something else, another pane of that workspace is recorded as root and returned.
 */
export function rootPane(core: Core, ticket: Ticket, panes: PaneInfo[]): string {
  const { repo } = core.deps;
  const first = orderedWorktrees(repo, ticket)[0]!;
  const own = panesOf(first, panes);
  const root = (own.find(p => p.paneId === first.rootPaneId) ?? own[0]!).paneId;
  if (root !== first.rootPaneId) {
    ours(repo, core.foreign, ticket.key, first.rootPaneId, panes); // says so once when the id now names something else
    repo.upsertWorktree({ ...first, rootPaneId: root });
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'worktree.root', reason: `${first.repo}: its root pane was gone, ${root} is the root now` });
  }
  return root;
}

/**
 * Writes the ticket's worktrees, one `<repo>: <path>` line each in config order, to `worktrees.txt` in
 * the ticket folder, which only the daemon writes, and returns its path. A worktree's path is herdr's
 * and may hold the branch name, made from the ticket's title: an agent is told only this file's path.
 * Rewritten whenever the ticket's worktrees change (intake prune, a missing worktree brought back) and
 * before each agent starts.
 */
export function writeWorktreeList(repo: Repo, ticket: Ticket): string {
  const file = join(ticketDir(ticket.key), 'worktrees.txt');
  writeAtomic(file, orderedWorktrees(repo, ticket).map(w => `${w.repo}: ${w.path}\n`).join(''));
  return file;
}

/**
 * `writeWorktreeList` where the list is only brought up to date and the ticket must go on whatever
 * happens: a failure is logged (`worktree.list_error`), and the list is written again before the next
 * agent starts.
 */
export function refreshWorktreeList(repo: Repo, ticket: Ticket): void {
  try {
    writeWorktreeList(repo, ticket);
  } catch (e) {
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'worktree.list_error', reason: e instanceof Error ? e.message : String(e) });
  }
}

/**
 * The repos to keep of those intake named (`named`, null when it named none): names outside the
 * project are ignored, and a list that names none of the project's repos keeps them all (null): a
 * ticket needs at least one worktree.
 */
export function keptRepos(ticket: Ticket, named: string[] | null): string[] | null {
  const keep = (named ?? []).filter(name => Object.hasOwn(ticket.config!.repos, name));
  return keep.length ? keep : null;
}

/**
 * Keep only the worktrees of the repos intake named (see `keptRepos`). A worktree that cannot be
 * removed (dirty, or any other herdr failure) is kept, logged, and the rest are still pruned; this
 * never throws a herdr error.
 */
export async function pruneWorktrees(deps: Deps, ticket: Ticket, named: string[], panes: PaneInfo[] | null): Promise<void> {
  const { repo } = deps;
  const keep = keptRepos(ticket, named);
  if (!keep) return;
  for (const wt of repo.worktreesFor(ticket.key)) {
    if (!keep.includes(wt.repo)) await removeWorktree(deps, wt, 'not in the intake repo list', panes, 'worktree.prune_keep');
  }
  refreshWorktreeList(repo, ticket);
}

const adoptSaid = new WeakMap<Repo, Set<string>>(); // worktree paths already logged as `worktree.foreign`, per store: once per daemon run

/**
 * Removes one worktree and its record. One that herdr cannot remove (dirty, or any other failure)
 * is kept and logged; this never throws a herdr error. A dirty one is logged as `keepAction`; with
 * `worktree.keep` it is also marked `kept`, which tells recovery it was kept when the ticket ended
 * (recovery.ts), so the intake prune logs another action.
 *
 * herdr is asked only while `panes`, a snapshot, shows the worktree's workspace open for its path
 * (ownership.ts): the recorded workspace id may by now name another checkout. A worktree whose
 * workspace is gone from herdr is opened again (`worktree.reopen`, its record updated) and removed as
 * one that is there, when its path is still a folder of its own and git says it is that repo's
 * checkout of the ticket's branch, and no other workspace is open on it (then nothing is done, the
 * record stays, and that is logged once per daemon run: `worktree.foreign`). Any other one has only its record dropped (`worktree.gone`);
 * whatever is on disk is left. Without a snapshot nothing is done: the record stays, and recovery
 * tries again. Returns what happened.
 */
export async function removeWorktree(
  { repo, herdr, git }: Deps, wt: Worktree, why: string, panes: PaneInfo[] | null,
  keepAction: 'worktree.keep' | 'worktree.prune_keep' = 'worktree.keep',
): Promise<Removal> {
  if (!panes) return 'unread';
  try {
    if (wt.path === reviewTree(wt.ticket, wt.repo)) {
      // A review's worktree, which drover made itself, holds a stranger's files: herdr's `git worktree remove` is a plain git there (a
      // filter or a file-system monitor program of the config would run on them). drover's own git removes it, and herdr closes what it opened.
      const main = repo.getTicket(wt.ticket)?.config?.repos[wt.repo];
      const out = main === undefined ? 'failed' : await git.removeWorktree(main, wt.path);
      if (out === 'dirty') throw new HerdrError('dirty', `${wt.path} contains modified or untracked files`);
      if (out !== 'removed') throw new Error(`git could not remove the worktree at ${wt.path}`);
      if (present(wt, panes)) await herdr.closeWorkspace(wt.workspaceId);
    } else if (!present(wt, panes)) {
      const main = repo.getTicket(wt.ticket)?.config?.repos[wt.repo];
      if (main === undefined || !ownDir(wt.path) || await git.branch(wt.path, main) !== wt.branch || !await git.pointerIntact(main, wt.path)) { // a `.git` that is not git's own: herdr is not led there
        repo.deleteWorktree(wt.ticket, wt.repo);
        const reason = `${wt.repo}: its workspace is gone from herdr; what is at ${wt.path} was left as it is (${why})`;
        repo.log({ ticket: wt.ticket, actor: 'daemon', action: 'worktree.gone', reason });
        return 'gone';
      }
      // Another workspace is open on that folder (the human's, or one herdr brought back under a new id): `openWorktree` would hand it over, and drover removes only what it opened.
      if (panes.some(p => p.workspacePath && samePath(p.workspacePath, wt.path))) {
        const said = adoptSaid.get(repo) ?? adoptSaid.set(repo, new Set()).get(repo)!;
        if (!said.has(wt.path)) repo.log({ ticket: wt.ticket, actor: 'daemon', action: 'worktree.foreign', reason: `${wt.repo}: a workspace drover did not open is open on ${wt.path}; the worktree was left (${why}). Close that workspace, then run drover ticket close ${wt.ticket}` });
        said.add(wt.path);
        return 'failed';
      }
      repo.log({ ticket: wt.ticket, actor: 'daemon', action: 'worktree.reopen', reason: `${wt.repo}: its workspace was gone from herdr and its folder is still on ${wt.branch}` });
      wt = { ...wt, ...await herdr.openWorktree(wt.path) };
      repo.upsertWorktree(wt);
      await herdr.removeWorktree(wt.workspaceId);
    } else await herdr.removeWorktree(wt.workspaceId);
  } catch (e) {
    const dirty = e instanceof HerdrError && e.code === 'dirty';
    const reason = `${wt.repo}: ${e instanceof Error ? e.message : String(e)}`;
    repo.log({ ticket: wt.ticket, actor: 'daemon', action: dirty ? keepAction : 'herdr.error', reason });
    if (dirty && keepAction === 'worktree.keep') repo.upsertWorktree({ ...wt, kept: true });
    return dirty ? 'dirty' : 'failed';
  }
  repo.deleteWorktree(wt.ticket, wt.repo);
  if (wt.path === reviewTree(wt.ticket, wt.repo)) {
    try {
      rmdirSync(dirname(wt.path)); // a review's own folder, once empty
    } catch { /* not empty, or gone */ }
  }
  repo.log({ ticket: wt.ticket, actor: 'daemon', action: 'worktree.remove', reason: `${wt.repo}: ${why}` });
  return 'removed';
}
