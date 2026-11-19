import { type HerdrDriver, HerdrError } from '../herdr/driver';
import type { Repo } from '../store/repo';
import type { Ticket, Worktree } from '../types';
import { branchName } from './folder';

interface Deps { repo: Repo; herdr: HerdrDriver }

/** One worktree per project repo, in config order, all on the ticket's branch. Repos that already have one are skipped. */
export async function createWorktrees({ repo, herdr }: Deps, ticket: Ticket): Promise<void> {
  const config = ticket.config!;
  const branch = branchName(config.branch, ticket.key, ticket.title);
  const existing = new Set(repo.worktreesFor(ticket.key).map(w => w.repo));
  for (const [name, path] of Object.entries(config.repos)) {
    if (existing.has(name)) continue;
    const wt = await herdr.createWorktree(path, branch);
    repo.upsertWorktree({ ticket: ticket.key, repo: name, ...wt, branch, setupDone: false });
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'worktree.create', reason: `${name} at ${wt.path} on ${branch}` });
  }
}

/** The ticket's worktrees in config repo order; agents work in a pane of the first. */
export function orderedWorktrees(repo: Repo, ticket: Ticket): Worktree[] {
  const order = Object.keys(ticket.config!.repos);
  return repo.worktreesFor(ticket.key).sort((a, b) => order.indexOf(a.repo) - order.indexOf(b.repo));
}

/**
 * Keep only the worktrees of the repos intake named. Names outside the project are ignored, and a
 * list that names none of the project's repos keeps them all: a ticket needs at least one worktree.
 * A worktree that cannot be removed (dirty, or any other herdr failure) is kept, logged, and the
 * rest are still pruned; this never throws a herdr error.
 */
export async function pruneWorktrees({ repo, herdr }: Deps, ticket: Ticket, named: string[]): Promise<void> {
  const keep = named.filter(name => Object.hasOwn(ticket.config!.repos, name));
  if (!keep.length) return;
  for (const wt of repo.worktreesFor(ticket.key)) {
    if (!keep.includes(wt.repo)) await removeWorktree({ repo, herdr }, wt, 'not in the intake repo list');
  }
}

/**
 * Removes one worktree and its record. One that herdr cannot remove (dirty, or any other failure)
 * is kept and logged; this never throws a herdr error.
 */
export async function removeWorktree({ repo, herdr }: Deps, wt: Worktree, why: string): Promise<void> {
  try {
    await herdr.removeWorktree(wt.workspaceId);
  } catch (e) {
    const dirty = e instanceof HerdrError && e.code === 'dirty';
    const reason = `${wt.repo}: ${e instanceof Error ? e.message : String(e)}`;
    repo.log({ ticket: wt.ticket, actor: 'daemon', action: dirty ? 'worktree.keep' : 'herdr.error', reason });
    return;
  }
  repo.deleteWorktree(wt.ticket, wt.repo);
  repo.log({ ticket: wt.ticket, actor: 'daemon', action: 'worktree.remove', reason: `${wt.repo}: ${why}` });
}
