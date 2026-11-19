import { type HerdrDriver, HerdrError } from '../herdr/driver';
import type { Repo } from '../store/repo';
import type { Ticket, Worktree } from '../types';
import { branchName } from './folder';

interface Deps { repo: Repo; herdr: HerdrDriver }

/** One worktree per project repo, in config order, all on the ticket's branch. */
export async function createWorktrees({ repo, herdr }: Deps, ticket: Ticket): Promise<void> {
  const config = ticket.config!;
  const branch = branchName(config.branch, ticket.key, ticket.title);
  for (const [name, path] of Object.entries(config.repos)) {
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
 * A worktree git refuses to remove because it is dirty is kept.
 */
export async function pruneWorktrees({ repo, herdr }: Deps, ticket: Ticket, named: string[]): Promise<void> {
  const keep = named.filter(name => Object.hasOwn(ticket.config!.repos, name));
  if (!keep.length) return;
  for (const wt of repo.worktreesFor(ticket.key)) {
    if (keep.includes(wt.repo)) continue;
    try {
      await herdr.removeWorktree(wt.workspaceId);
    } catch (e) {
      if (!(e instanceof HerdrError && e.code === 'dirty')) throw e;
      repo.log({ ticket: ticket.key, actor: 'daemon', action: 'worktree.keep', reason: `${wt.repo}: ${e.message}` });
      continue;
    }
    repo.deleteWorktree(ticket.key, wt.repo);
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'worktree.remove', reason: `${wt.repo}: not in the intake repo list` });
  }
}
