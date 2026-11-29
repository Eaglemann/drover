import { join } from 'node:path';
import { cliPath, seatCli, seatDir, turnCli, turnDir } from '../agents/channel';
import { overBudget } from '../engine/budget';
import { runPath } from '../engine/folder';
import { recordRepos } from '../engine/records';
import { vaultAt } from '../engine/vault';
import { orderedWorktrees } from '../engine/worktrees';
import { stateDir, ticketDir } from '../paths';
import type { Repo } from '../store/repo';
import { type Persona, type Rule, RULE_POWERS, type Seat, type StageRun, type SupervisorRun, type Ticket } from '../types';
import { real } from './actions';
import type { RunPolicy } from './evaluate';
import { readApproved } from './scope';

/**
 * Whether a stage run's agent of the ticket is started in its run directory, the one place it may write, and not in the first worktree:
 * in a review of someone else's pull request, whose worktree holds its author's files (engine/launching.ts, engine/prreview.ts), and
 * in a drift report, whose reader changes nothing (engine/drift.ts).
 */
export const inRunDir = (ticket: Ticket): boolean => ticket.kind === 'review' || ticket.kind === 'drift';

/**
 * Whether a standing rule applies: it stands in for one of `RULE_POWERS` (one an earlier drover kept for the fence or an edit power never
 * does), and its project is still at the folder it was made in (by real path). Another folder added under the project's name is another
 * codebase, and the rule waits until the project is back there. Persona and repo are matched by name only.
 */
export const ruleApplies = (repo: Repo, rule: Rule): boolean => {
  const project = repo.getProject(rule.project);
  return RULE_POWERS.includes(rule.lifts) && project !== null && real(project.path) === rule.root;
};

/**
 * The policy of one persona run, from the store and the ticket's approved scope. A ticket without
 * one (no spec stage, or none passed yet) is fenced to the whole of each worktree; only important
 * changes the human approved count as approved, each exactly its one file. A panel's run (no persona,
 * a stage with `owners`) has no agent of its own and its reviewers only read: it holds `read_code`
 * alone, so whatever changed in a worktree while it ran is held against that by its diff check.
 * A `pr` run whose persona holds `edit_docs` may write its ticket's decision records in the repos that have an approved important change (`records`).
 * The human's standing rules for the run's persona in its project go with it (`rules`, engine/grants.ts).
 * An agent works in the first worktree, or in its run directory when it was started there (`inRunDir`).
 */
export function policyFor(deps: { repo: Repo }, ticket: Ticket, run: StageRun, overBudget: boolean): RunPolicy {
  const config = ticket.config!;
  const panel = run.persona === null && config.stages.find(s => s.id === run.stageId)?.owners !== undefined;
  const persona: Pick<Persona, 'agent' | 'can'> = panel ? { agent: 'fake', can: ['read_code'] } : config.personas[run.persona!]!;
  const worktrees = orderedWorktrees(deps.repo, ticket).map(w => ({ repo: w.repo, path: w.path }));
  const scope = readApproved(ticket.key);
  const records = recordRepos(ticket, run);
  return {
    agent: persona.agent, can: persona.can, cli: cliPath(run.id), cwd: inRunDir(ticket) ? runPath(ticket.key, run.n, run.stageId) : worktrees[0]!.path,
    stateDir: stateDir(), ticketDir: ticketDir(ticket.key), runDir: runPath(ticket.key, run.n, run.stageId), projectRoot: config.root,
    worktrees,
    fence: scope?.fence ?? Object.fromEntries(worktrees.map(w => [w.repo, ['.']])),
    askFirst: config.askFirst,
    approved: (scope?.important ?? []).filter(i => i.approved).map(i => ({ repo: i.repo, path: i.file })),
    neverAutoExtra: config.neverAuto,
    grants: deps.repo.grantsForRun(run.id).filter(g => g.state === 'granted').map(g => g.key),
    // The human's standing rules for the persona in this project; none for a panel's run, nor where the agent works in its run directory.
    rules: run.persona === null || inRunDir(ticket) ? []
      : deps.repo.rulesFor(ticket.project).filter(r => r.persona === run.persona && ruleApplies(deps.repo, r)).map(r => ({ id: r.id, repo: r.repo, dir: r.dir, command: r.command, lifts: r.lifts })),
    overBudget,
    ...(records.length ? { records: { key: ticket.key, repos: records } } : {}),
  };
}

/**
 * The policy of a supervisor turn: its persona may only read (`read_code`) and run its own command
 * (`turnCli`); it is bound to the ask's ticket (that folder, its worktrees, the project folder), with
 * its own directory as its run directory and where it works, and holds no fence, ask-first rule,
 * approval or grant. The secret files of the worktrees are found by the judge, from the ticket
 * folder, as for a stage run.
 */
export function supervisorPolicy(repo: Repo, ticket: Ticket, turn: SupervisorRun): RunPolicy {
  const config = ticket.config!;
  const worktrees = orderedWorktrees(repo, ticket).map(w => ({ repo: w.repo, path: w.path }));
  return {
    agent: config.personas[turn.persona]!.agent, can: ['read_code'], cli: turnCli(turn.id), cwd: turnDir(ticket.key, turn.id),
    stateDir: stateDir(), ticketDir: ticketDir(ticket.key), runDir: turnDir(ticket.key, turn.id), projectRoot: config.root, worktrees,
    fence: {}, askFirst: {}, approved: [], neverAutoExtra: config.neverAuto, grants: [], overBudget: false,
  };
}

/**
 * The policy of a reviewer's or a judge's seat: as a supervisor turn's, with the seat's own directory as
 * its run directory and where it works, and its own command (`seatCli`). It holds `read_code` whatever
 * its persona says. At the ticket's token budget, or while an over-budget ask is open (as `decide` has
 * it for a run, daemon/agents.ts), it is denied everything but that command.
 */
export function seatPolicy(repo: Repo, ticket: Ticket, seat: Seat): RunPolicy {
  const config = ticket.config!;
  const worktrees = orderedWorktrees(repo, ticket).map(w => ({ repo: w.repo, path: w.path }));
  const dir = seatDir(ticket.key, seat.id);
  return {
    agent: config.personas[seat.persona]!.agent, can: ['read_code'], cli: seatCli(seat.id), cwd: dir,
    stateDir: stateDir(), ticketDir: ticketDir(ticket.key), runDir: dir, projectRoot: config.root, worktrees,
    fence: {}, askFirst: {}, approved: [], neverAutoExtra: config.neverAuto, grants: [],
    overBudget: overBudget(repo, ticket) || repo.openAsks().some(a => a.ticket === ticket.key && a.kind === 'budget'),
  };
}

/** The daemon-written list of what a vault's owner has uncommitted, which the ticket's Keeper may read (engine/remember.ts writes it). */
export const dirtyList = (key: string): string => join(ticketDir(key), 'vault', 'dirty.json');

/**
 * The policy of a keeper seat (chosen by the seat's role, daemon/seats.ts, never by what a persona's file says): a seat's, with
 * `write_vault`, the vault as it was found ready when the seat started, and what its owner had uncommitted then, each path as written
 * and as it really leads. A keeper seat whose agent was never started has nothing kept, and gets a reading seat's policy.
 */
export function keeperPolicy(repo: Repo, ticket: Ticket, seat: Seat): RunPolicy {
  const at = vaultAt(seat.id);
  if (!at) return seatPolicy(repo, ticket, seat);
  const paths = at.dirty.flatMap(d => [join(at.path, d), real(join(at.path, d.replace(/\/+$/, '')))]);
  const top = real(at.path);
  const ignored = (at.ignored ?? []).flatMap(f => [join(at.path, f.path), join(top, f.path)]); // (not resolved one by one: there may be thousands)
  return { ...seatPolicy(repo, ticket, seat), can: ['read_code', 'write_vault'], vault: at.path, vaultDirty: { paths, file: dirtyList(ticket.key) }, vaultIgnored: ignored };
}
