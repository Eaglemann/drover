import { cliPath } from '../agents/channel';
import { runPath } from '../engine/folder';
import { orderedWorktrees } from '../engine/worktrees';
import { stateDir, ticketDir } from '../paths';
import type { Repo } from '../store/repo';
import type { StageRun, Ticket } from '../types';
import type { RunPolicy } from './evaluate';
import { readApproved } from './scope';

/**
 * The policy of one persona run, from the store and the ticket's approved scope. A ticket without
 * one (no spec stage, or none passed yet) is fenced to the whole of each worktree; only important
 * changes the human approved count as approved, each exactly its one file.
 */
export function policyFor(deps: { repo: Repo }, ticket: Ticket, run: StageRun, overBudget: boolean): RunPolicy {
  const config = ticket.config!;
  const persona = config.personas[run.persona!]!;
  const worktrees = orderedWorktrees(deps.repo, ticket).map(w => ({ repo: w.repo, path: w.path }));
  const scope = readApproved(ticket.key);
  return {
    agent: persona.agent, can: persona.can, cli: cliPath(run.id), cwd: worktrees[0]!.path,
    stateDir: stateDir(), ticketDir: ticketDir(ticket.key), runDir: runPath(ticket.key, run.n, run.stageId), projectRoot: config.root,
    worktrees,
    fence: scope?.fence ?? Object.fromEntries(worktrees.map(w => [w.repo, ['.']])),
    askFirst: config.askFirst,
    approved: (scope?.important ?? []).filter(i => i.approved).map(i => ({ repo: i.repo, path: i.file })),
    neverAutoExtra: config.neverAuto,
    grants: deps.repo.grantsForRun(run.id).filter(g => g.state === 'granted').map(g => g.key),
    overBudget,
  };
}
