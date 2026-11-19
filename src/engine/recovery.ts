import { HerdrError, type PaneInfo } from '../herdr/driver';
import { LIVE_RUN_STATES, type Repo } from '../store/repo';
import type { Ask, StageRun, Ticket, TicketState, Worktree } from '../types';
import { holdAtGate, insertAsk, STOP_OPTIONS, startHumanStage } from './asks';
import { cancel, closePane, type Core, endRun, openRun, promptRun, restartStage } from './control';
import { EngineError, message } from './errors';

/*
 * Reconciliation of the store with herdr when the daemon starts, from one snapshot. Every action is
 * logged by the daemon as `recover.*`. Open asks are never changed and never raised twice, so a
 * second reconcile changes nothing. A working agent is nudged once per engine, in case its
 * `drover done` failed while the daemon was down; a second daemon restart nudges it again, by design.
 */

const NUDGE = 'The drover daemon was restarted. If you had already finished, run drover done again; otherwise carry on.';
const CHECKED: TicketState[] = ['active', 'waiting_human', 'paused', 'queued'];

/** Per engine (its core), the live runs reconciled already: none of them is nudged again. */
const reconciled = new WeakMap<Core, Set<number>>();

const liveRun = (repo: Repo, key: string): StageRun | undefined =>
  repo.runsFor(key).filter(r => LIVE_RUN_STATES.includes(r.state)).at(-1);

export async function reconcile(core: Core): Promise<void> {
  const { repo, herdr } = core.deps;
  let snapshot: PaneInfo[];
  try {
    snapshot = await herdr.snapshot();
  } catch (e) {
    // Nothing is guessed: what herdr has is unknown, so nothing changes.
    repo.log({ ticket: null, actor: 'daemon', action: 'recover.error', reason: `snapshot: ${message(e)}` });
    return;
  }
  const panes = new Set(snapshot.map(p => p.paneId));
  const workspaces = new Set(snapshot.map(p => p.workspaceId));
  const known = reconciled.get(core) ?? new Set<number>();
  reconciled.set(core, known);
  for (const ticket of repo.listTickets()) {
    if (!CHECKED.includes(ticket.state)) continue;
    try {
      // A ticket without runs may be part way through creating its worktrees: only one with runs is checked.
      const missing = !repo.runsFor(ticket.key).length ? []
        : repo.worktreesFor(ticket.key).filter(w => !panes.has(w.rootPaneId) && !workspaces.has(w.workspaceId));
      if (missing.length) askForWorktrees(core, ticket, missing);
      else if (ticket.state === 'active') await reconcileActive(core, ticket, panes, known);
    } catch (e) {
      repo.log({ ticket: ticket.key, actor: 'daemon', action: 'recover.error', reason: message(e) });
    }
  }
  for (const run of repo.liveRuns()) known.add(run.id);
}

/**
 * An active ticket: a live run whose pane is there works on (nudged if working, its check run again
 * by the review if checking); one whose pane is gone, or that was still starting, is interrupted.
 * Without a live run or an open ask the ticket goes on from its latest run (see `continueTicket`).
 */
async function reconcileActive(core: Core, ticket: Ticket, panes: Set<string>, known: Set<number>): Promise<void> {
  const { repo } = core.deps;
  const run = liveRun(repo, ticket.key);
  if (!run) {
    if (repo.openAsks().some(a => a.ticket === ticket.key)) return;
    return continueTicket(core, ticket, panes);
  }
  const present = run.paneId !== null && panes.has(run.paneId);
  if (present && run.state !== 'starting') {
    if (run.state === 'working' && !known.has(run.id)) await nudge(core, ticket, run);
    return;
  }
  await interrupt(core, ticket, run, present);
}

/**
 * An active ticket with neither a live run nor an open ask: the daemon died inside an operation, and
 * the ticket's latest run says where. A run of the ticket's stage that passed goes on as the pass
 * would have (its pane closed, the next stage or done), unless its stage has a gate never answered,
 * which is held again; one rejected to another stage goes there with its summary; one held at its
 * gate without the ask gets the ask again. Anything else starts the ticket's stage. Nothing that
 * ended is run again.
 */
async function continueTicket(core: Core, ticket: Ticket, panes: Set<string>): Promise<void> {
  const { repo } = core.deps;
  const stage = ticket.stageId === null ? ticket.config!.stages[0]! : core.stage(ticket, ticket.stageId);
  const last = repo.runsFor(ticket.key).at(-1);
  const log = (action: string, reason: string) => repo.log({ ticket: ticket.key, actor: 'daemon', action, reason });
  if (!last) {
    log('recover.start', stage.id);
    return core.startStage(ticket, stage);
  }
  if (last.stageId === stage.id && last.state === 'passed') {
    if (stage.gate === 'human' && last.persona !== null && repo.lastAnsweredAsk(last.id)?.type !== 'approve') {
      log('recover.advance', `${stage.id} passed, its gate not answered`);
      return holdAtGate(core, ticket, last, stage, last.proof ?? 'reported', last.summary ?? '');
    }
    log('recover.advance', `${stage.id} passed`);
    if (last.paneId && panes.has(last.paneId)) await closePane(core, ticket.key, last.paneId);
    return core.advance(ticket, stage);
  }
  if (last.stageId === stage.id && last.state === 'rejected' && stage.onReject !== undefined && stage.onReject !== stage.id) {
    log('recover.advance', `${stage.id} rejected to ${stage.onReject}`);
    return core.startStage(ticket, core.stage(ticket, stage.onReject), last.summary ?? '');
  }
  if (last.stageId === stage.id && last.state === 'waiting_gate') {
    log('recover.gate', stage.id);
    if (last.persona === null) return startHumanStage(core, ticket, last, stage);
    return holdAtGate(core, ticket, last, stage, last.proof ?? 'reported', last.summary ?? '');
  }
  log('recover.start', stage.id);
  await core.startStage(ticket, stage);
}

async function nudge(core: Core, ticket: Ticket, run: StageRun): Promise<void> {
  try {
    await promptRun(core, ticket, run, NUDGE);
  } catch (e) {
    return core.failRun(ticket, run, e);
  }
  core.deps.repo.log({ ticket: ticket.key, actor: 'daemon', action: 'recover.nudge', reason: `run ${run.id}` });
}

/**
 * A live run that will not finish: its pane is gone, or its launch never completed (a pane that is
 * there is closed, since what runs in it is unknown). The stage starts again on a fresh run; with no
 * rounds left the human chooses instead, through the stopped-stage ask, its run kept `working` as
 * that ask needs (see asks.ts).
 */
async function interrupt(core: Core, ticket: Ticket, run: StageRun, present: boolean): Promise<void> {
  const { repo } = core.deps;
  const stage = core.stage(ticket, run.stageId);
  const why = run.paneId === null ? `run ${run.id} was starting and has no pane`
    : present ? `run ${run.id} was still starting` : `the pane of run ${run.id} is gone`;
  if (present) await closePane(core, ticket.key, run.paneId!);
  if (run.round >= stage.maxAttempts) {
    core.dropTimers(run.id);
    repo.updateRun(run.id, { state: 'working' });
    repo.updateTicket(ticket.key, { state: 'waiting_human' });
    insertAsk(core, {
      ticket: ticket.key, runId: run.id, type: 'choice', title: `${stage.id} stopped: interrupted`,
      body: `The drover daemon was restarted and ${why}. The stage has no rounds left.`, options: [...STOP_OPTIONS],
    }, 'daemon');
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'recover.stop', reason: why });
    return;
  }
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'recover.interrupt', reason: why });
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'recover.restart', reason: stage.id });
  await restartStage(core, ticket, run, `${why} at daemon restart`, 'The previous attempt was interrupted.');
}

/**
 * Worktrees whose workspace is gone from herdr: the ticket's live run ends and the human is asked,
 * once per repo, whether to recreate each. The `recover.ask` entry, `<askId>:<repo>`, is how such an
 * ask is recognised later (see `missingWorktreeRepo`).
 */
function askForWorktrees(core: Core, ticket: Ticket, missing: Worktree[]): void {
  const { repo } = core.deps;
  const asked = new Set(repo.openAsks().filter(a => a.ticket === ticket.key).map(a => missingWorktreeRepo(repo, a)));
  const fresh = missing.filter(wt => !asked.has(wt.repo));
  if (!fresh.length) return;
  const run = liveRun(repo, ticket.key);
  if (run) {
    endRun(core, run, 'a worktree is missing');
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'recover.interrupt', reason: `run ${run.id}: a worktree is missing` });
  }
  repo.updateTicket(ticket.key, { state: 'waiting_human' });
  for (const wt of fresh) {
    const ask = insertAsk(core, {
      ticket: ticket.key, runId: null, type: 'approve', title: `worktree for ${wt.repo} is missing`,
      body: `The worktree at ${wt.path}, on branch ${wt.branch}, is gone from herdr. Approve to recreate it on that branch and start the stage again; reject to cancel the ticket.`,
      options: [],
    }, 'daemon');
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'recover.ask', reason: `${ask.id}:${wt.repo}` });
  }
}

/** The repo a missing-worktree ask is about, or null when the ask is of another kind. */
export function missingWorktreeRepo(repo: Repo, ask: Ask): string | null {
  if (ask.type !== 'approve' || ask.runId !== null) return null;
  const prefix = `${ask.id}:`;
  const entry = repo.logFor(ask.ticket).find(e => e.action === 'recover.ask' && e.reason?.startsWith(prefix));
  return entry ? entry.reason!.slice(prefix.length) : null;
}

/**
 * Reject cancels the ticket. Approve recreates the worktree on its recorded branch, then, once no
 * other worktree of the ticket is still asked about, starts the ticket's stage again. A herdr failure
 * here fails the ticket and the answer, since the human's answer caused it.
 */
export async function answerMissingWorktree(core: Core, ticket: Ticket, ask: Ask, answer: string): Promise<void> {
  const { repo, herdr } = core.deps;
  if (answer === 'reject') return cancel(core, ticket);
  const name = missingWorktreeRepo(repo, ask)!;
  const wt = repo.worktreesFor(ticket.key).find(w => w.repo === name)!;
  let created: Awaited<ReturnType<typeof herdr.createWorktree>>;
  try {
    created = await herdr.createWorktree(ticket.config!.repos[name]!, wt.branch);
  } catch (e) {
    repo.updateTicket(ticket.key, { state: 'failed' });
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'ticket.fail', reason: message(e) });
    if (!(e instanceof HerdrError)) throw e;
    throw new EngineError('herdr_failed', `cannot recreate the worktree for ${name} of ticket ${ticket.key}: ${message(e)}`);
  }
  repo.upsertWorktree({ ...wt, ...created, setupDone: false });
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'worktree.create', reason: `${name} at ${created.path} on ${wt.branch}` });
  if (repo.openAsks().some(a => a.ticket === ticket.key && missingWorktreeRepo(repo, a) !== null)) return;
  const why = `worktree for ${name} recreated`;
  const feedback = `The worktree for ${name} was recreated.`;
  const run = openRun(repo, ticket.key);
  if (run) return restartStage(core, ticket, run, why, feedback);
  repo.updateTicket(ticket.key, { state: 'active' });
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'stage.restart', reason: why });
  await core.startStage(ticket, core.stage(ticket, ticket.stageId!), feedback);
}
