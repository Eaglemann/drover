import { existsSync } from 'node:fs';
import { HerdrError, type WorktreeInfo } from '../herdr/driver';
import { LIVE_RUN_STATES, type Repo } from '../store/repo';
import type { Ask, StageRun, Ticket, Worktree } from '../types';
import { insertAsk, logApplied, unapplied } from './asks';
import { cancel, endRun } from './control';
import type { Core } from './core';
import { EngineError, message } from './errors';
import { nameWorkspace } from './names';
import { hasOpenAsk, settle } from './recovery';
import { ticketTo } from './transitions';
import { makeWorktree, pointerChanged, refreshWorktreeList } from './worktrees';

/*
 * Worktrees whose workspace is gone from herdr, found by reconciliation (recovery.ts): the human is
 * asked before one is recreated, and while such an ask is open no agent is started for its ticket.
 */

const liveRun = (repo: Repo, key: string): StageRun | undefined =>
  repo.runsFor(key).filter(r => LIVE_RUN_STATES.includes(r.state)).at(-1);

const log = (core: Core, key: string, action: string, reason: string): void =>
  core.deps.repo.log({ ticket: key, actor: 'daemon', action, reason });

/** The ticket's missing-worktree asks, oldest first, each with its repo. */
export function worktreeAsks(repo: Repo, key: string): { ask: Ask; repo: string }[] {
  return repo.asksForTicket(key).filter(a => a.kind === 'missing_worktree').map(ask => ({ ask, repo: ask.subject! }));
}

/**
 * Missing worktrees, by the latest ask about each: one still open is left; one approved and not
 * carried out (`unapplied`) is carried out now, as the answer would have been; for any other a new
 * ask is raised. New asks come first, so a recreate never goes on while another worktree is still
 * asked about.
 */
export async function handleMissing(core: Core, ticket: Ticket, missing: Worktree[]): Promise<void> {
  const { repo } = core.deps;
  const asks = worktreeAsks(repo, ticket.key);
  const approved: Ask[] = [];
  const fresh: Worktree[] = [];
  for (const wt of missing) {
    const last = asks.filter(w => w.repo === wt.repo).at(-1)?.ask;
    if (last?.state === 'open') continue;
    if (last?.answer === 'approve' && unapplied(last)) approved.push(last);
    else fresh.push(wt);
  }
  if (fresh.length) askForWorktrees(core, ticket, fresh);
  for (const ask of approved) {
    log(core, ticket.key, 'recover.apply', `ask ${ask.id}: approve`);
    await answerMissingWorktree(core, core.ticket(ticket.key), ask);
  }
}

/**
 * Worktrees whose workspace is gone from herdr: a live agent run of the ticket ends (a run at a gate
 * keeps its ask) and the human is asked, once per repo, whether to recreate each. A paused or failed
 * ticket stays as it is; any other waits on the human. Each ask is stored with kind `missing_worktree`
 * and its repo as `subject` (see `missingWorktreeRepo`).
 */
function askForWorktrees(core: Core, ticket: Ticket, fresh: Worktree[]): void {
  const { repo } = core.deps;
  const run = liveRun(repo, ticket.key);
  if (run) {
    endRun(core, run, 'a worktree is missing');
    log(core, ticket.key, 'recover.interrupt', `run ${run.id}: a worktree is missing`);
  }
  if (ticket.state !== 'paused' && ticket.state !== 'failed') ticketTo(repo, ticket.key, 'waiting_human');
  for (const wt of fresh) {
    const ask = insertAsk(core, {
      ticket: ticket.key, runId: null, type: 'approve', title: `worktree for ${wt.repo} is missing`,
      body: `The worktree at ${wt.path}, on branch ${wt.branch}, is gone from herdr. Approve to open it again (or, if the folder is gone too, recreate it on that branch) and go on; reject to cancel the ticket.`,
      options: [], kind: 'missing_worktree', subject: wt.repo,
    }, 'daemon');
    log(core, ticket.key, 'recover.ask', `${ask.id}:${wt.repo}`);
  }
}

/** Whether the ticket has an open missing-worktree ask: no agent starts and no other answer is taken until it is answered. */
export const missingWorktreeOpen = (repo: Repo, key: string): boolean =>
  repo.openAsks().some(a => a.ticket === key && missingWorktreeRepo(a) !== null);

/** A stage that would start an agent while a worktree is missing: nothing starts, the ticket waits on the human. */
export function holdForWorktree(repo: Repo, key: string): void {
  ticketTo(repo, key, 'waiting_human');
  repo.log({ ticket: key, actor: 'daemon', action: 'ticket.hold', reason: 'a worktree is missing' });
}

/** The repo a missing-worktree ask is about, or null when the ask is of another kind. */
const missingWorktreeRepo = (ask: Ask): string | null => ask.kind === 'missing_worktree' ? ask.subject : null;

/**
 * Reject cancels the ticket. Approve brings the worktree back: a checkout that is still on disk
 * (its workspace was closed, which leaves the checkout and the branch) is opened again as it is,
 * since herdr refuses to create a worktree over an existing directory, provided it is still on its
 * recorded branch (one on another branch fails as herdr does); one that is gone is created on its
 * recorded branch. Once no other
 * worktree of the ticket is still asked about, the ticket goes on: a paused one stays paused, one
 * with an open ask (a gate) waits on it, and any other goes on from its runs as `settle` decides,
 * a restarted stage told the worktree was recreated. A herdr failure here fails the ticket and the
 * answer, since the human's answer caused it; the answer is then over, not pending (`logApplied`),
 * and the worktree, still missing, is asked about again, so no agent starts meanwhile.
 */
export async function answerMissingWorktree(core: Core, ticket: Ticket, ask: Ask): Promise<void> {
  const { repo, herdr, git } = core.deps;
  if (ask.answer === 'reject') return cancel(core, ticket, ask);
  const name = missingWorktreeRepo(ask)!;
  const wt = repo.worktreesFor(ticket.key).find(w => w.repo === name)!;
  let created: WorktreeInfo;
  try {
    if (existsSync(wt.path)) {
      const on = await git.branch(wt.path, ticket.config!.repos[name]!);
      if (on !== wt.branch) throw new HerdrError('failed', `the checkout at ${wt.path} is on ${on ?? 'no branch'}, not ${wt.branch}`);
      const moved = await pointerChanged(core.deps, ticket, name); // before herdr's git is led there
      if (moved !== null) throw new HerdrError('failed', moved);
      created = await herdr.openWorktree(wt.path, ticket.config!.repos[name]!);
      await nameWorkspace({ repo, herdr }, ticket.key, created.workspaceId, name); // herdr names it by its folder
    } else created = await makeWorktree(core.deps, ticket, name, wt.branch);
  } catch (e) {
    logApplied(repo, ask);
    core.failTicket(ticket, message(e));
    askForWorktrees(core, core.ticket(ticket.key), [wt]);
    if (!(e instanceof HerdrError)) throw e;
    throw new EngineError('herdr_failed', `cannot recreate the worktree for ${name} of ticket ${ticket.key}: ${message(e)}`);
  }
  repo.upsertWorktree({ ...wt, ...created, setupDone: false });
  logApplied(repo, ask);
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'worktree.create', reason: `${name} at ${created.path} on ${wt.branch}` });
  refreshWorktreeList(repo, ticket);
  // Paused stays paused (resume does the rest), failed stays failed (move is the way out), an open ask waits.
  if (ticket.state === 'paused' || ticket.state === 'failed' || hasOpenAsk(repo, ticket.key)) return;
  await settle(core, ticket, null, `The worktree for ${name} was recreated.`);
}
