/**
 * Starting a real agent (Claude Code, Codex, OpenCode, Cursor), around what must not hold the engine's
 * queue: the look at the worktrees' agent and config files (agent-files.ts) and, for Codex, the list of
 * its features. Both run outside the queue, as a stage's setup and check do (`Core.startJob`), and what
 * they find is applied by a queued operation that takes it only while the run is still `starting` and
 * its ticket active. The files are looked at twice: before the pane is made (`lookFirst`), and again
 * once the agent's program is up and before it is told anything (`startReal`).
 */
import { cliPath, ctlDir, quote } from '../agents/channel';
import { agentHomes, otherWorktrees, prepareHomes, prepareLaunch, realProbe } from '../agents/launch';
import type { PaneInfo } from '../herdr/driver';
import { ticketDir } from '../paths';
import type { AgentKind, Stage, StageRun, Ticket, Worktree } from '../types';
import { agentFileDrift, driftError, dropCcWrites } from './agent-files';
import { closePane } from './control';
import type { Core } from './core';
import { message } from './errors';
import { feedbackFile } from './folder';
import { sendLaunch } from './pending';
import { buildPrompt } from './prompt';
import { runTo } from './transitions';
import { orderedWorktrees } from './worktrees';

/**
 * What Claude Code 2.1 prints in its trust dialog, with every space and line break taken out: herdr
 * wraps a narrow pane anywhere, mid-word too. The second is the wording of earlier versions.
 */
const TRUST_DIALOG = ['Yes,Itrustthisfolder', 'Doyoutrustthefilesinthisfolder'];
/** Why a launch typed nothing: herdr calls the agent ready while it shows its trust dialog, whose default answer exits. */
export const TRUST_REFUSED = 'Claude Code asks whether to trust the folder it started in, and drover types nothing into a dialog';

/** Whether Claude Code's trust dialog is on the pane's screen. The screen is the pane's text: it is only matched, never kept or logged. */
export async function trustDialogShown(core: Core, paneId: string): Promise<boolean> {
  const screen = (await core.deps.herdr.read(paneId, 60)).replace(/\s+/g, '');
  return TRUST_DIALOG.some(t => screen.includes(t));
}

type Found<T> = { ok: T } | { error: unknown };
const found = <T>(work: Promise<T>): { outcome: Promise<Found<T>>; kill(): void } => ({ outcome: work.then(ok => ({ ok }), error => ({ error })), kill() {} });

/** Whether what was looked at outside the queue still applies: the run waits to start, its ticket is active. Said in the log when not. */
function current(core: Core, ticket: Ticket, run: StageRun, what: string): { ticket: Ticket; run: StageRun } | null {
  const now = core.deps.repo.getRun(run.id)!;
  const t = core.ticket(ticket.key);
  if (now.state === 'starting' && t.state === 'active') return { ticket: t, run: now };
  core.deps.repo.log({ ticket: ticket.key, actor: 'daemon', action: 'launch.discard', reason: `${what} of run ${run.id}: run is ${now.state}, ticket is ${t.state}` });
  return null;
}

/** What `prepareHomes` took out of an agent's home, said in the log. */
export function cleaned(core: Core, ticket: Ticket, removed: string[]): void {
  if (removed.length) core.deps.repo.log({ ticket: ticket.key, actor: 'daemon', action: 'home.clean', reason: removed.join(', ') });
}

/**
 * The first look, before anything is started: no agent or config file differs from what is committed,
 * and for Codex the features it has on. `launch` goes on with those features; `failed` gets what
 * stands in the way.
 */
export function lookFirst(
  core: Core, ticket: Ticket, run: StageRun, kind: AgentKind, launch: (t: Ticket, r: StageRun, features: string[]) => Promise<void>, failed: (t: Ticket, r: StageRun, e: unknown) => Promise<void>,
): void {
  if (kind === 'claude' || kind === 'codex') cleaned(core, ticket, prepareHomes([kind]).removed);
  const features = kind === 'codex' ? (core.deps.codexFeatures ?? realProbe.codexFeatures)(agentHomes().codex) : Promise.resolve([]);
  const look = async (): Promise<string[]> => {
    // No agent runs in the worktrees yet: Claude Code's own record from an earlier session goes, unless the branch's last commit holds it.
    for (const wt of orderedWorktrees(core.deps.repo, ticket)) await dropCcWrites(core.deps.git, ticket.config!.repos[wt.repo]!, wt.path, ['HEAD']);
    return agentFileDrift(core, ticket, run);
  };
  core.startJob(run.id, found(Promise.all([look(), features])), async seen => {
    const at = seen && current(core, ticket, run, 'the look before the launch');
    if (!at) return;
    try {
      if ('error' in seen) throw seen.error;
      const [drift, on] = seen.ok;
      if (drift.length) throw driftError(drift);
      if (on === null) throw new Error('codex features list could not be read, so drover cannot switch off the Codex tools that run outside the sandbox');
      await launch(at.ticket, at.run, on);
    } catch (e) {
      await failed(at.ticket, at.run, e);
    }
  });
}

/**
 * The agent's pane, in its first worktree with drover's home for it in the environment, the agent
 * with the arguments of launch.ts, the second look, then its prompt. An agent that opened on a dialog
 * stays `starting`, its prompt waiting (pending.ts); timers run, so a block ask shows the dialog.
 */
export async function startReal(core: Core, ticket: Ticket, run: StageRun, o: {
  stage: Stage; dir: string; root: string; worktrees: Worktree[]; worktreesFile: string; feedback?: string; features: string[];
}): Promise<void> {
  const { repo, herdr, git } = core.deps;
  const config = ticket.config!;
  const persona = config.personas[o.stage.owner!]!;
  const plan = await prepareLaunch({ persona, ctl: ctlDir(run.id), runDir: o.dir, ticketDir: ticketDir(ticket.key), worktrees: o.worktrees, mains: config.repos, others: otherWorktrees(repo, ticket.key), git, features: o.features });
  cleaned(core, ticket, plan.removed);
  const paneId = await herdr.splitPane(o.root, { cwd: plan.cwd, env: plan.env });
  repo.updateRun(run.id, { paneId });
  // The pane's terminal is recorded now, not at its first review: herdr may restart before that.
  const split = await core.snapshot();
  if (split) core.runPane(ticket, { ...run, paneId }, split);
  await herdr.startAgent(paneId, persona.agent as Exclude<AgentKind, 'fake'>, plan.args).catch(e => {
    throw persona.agent === 'claude' ? new Error(`${message(e)}; if Claude Code is waiting on a dialog in the pane, answer it there and retry the ticket`) : e;
  });
  // Again, now that the agent's program is up and before it is given anything to do: a file put there since the first look closes the pane.
  core.startJob(run.id, found(agentFileDrift(core, ticket, run)), async seen => {
    const at = seen && current(core, ticket, run, 'the look before the prompt');
    if (!at) return;
    try {
      if ('error' in seen) throw seen.error;
      if (seen.ok.length) {
        await closePane(core, ticket.key, paneId);
        throw driftError(seen.ok);
      }
      const stagePrompt = o.stage.prompt === undefined ? '' : config.prompts[o.stage.prompt]!;
      const fed = o.feedback === undefined ? undefined : feedbackFile(ticket.key, run.n, o.stage.id); // written by `startStage`
      // Nothing is typed into a dialog: the prompt's Enter would answer it.
      if (persona.agent === 'claude' && await trustDialogShown(core, paneId)) {
        throw new Error(`${TRUST_REFUSED}: run CLAUDE_CONFIG_DIR=${quote(agentHomes().claude)} claude in ${o.worktrees[0]!.path} once and accept it, then retry`);
      }
      const text = buildPrompt({ persona, stagePrompt, ticketDir: ticketDir(ticket.key), runDir: o.dir, worktreesFile: o.worktreesFile, cli: cliPath(run.id), feedbackFile: fed });
      if (await sendLaunch(core, at.ticket, at.run, text)) runTo(repo, run.id, 'working');
      core.startTimer(run.id);
    } catch (e) {
      core.failRun(at.ticket, at.run, e);
    }
  });
}

/** What `stopCause` holds on a run failed by `Engine.failAgent` while its pane is still to be closed. */
export const PANE_TO_CLOSE = 'misplaced agent: its pane is to be closed';

/**
 * Closes the panes of runs failed because their agent was not what drover started (`Engine.failAgent`
 * marks them `PANE_TO_CLOSE`), while each is still the run's own (ownership and the terminal recorded
 * at launch): such an agent must not go on spending. Without a snapshot nothing is closed and the mark
 * stays for the next review, in this daemon or the next. A pane gone, or no longer the run's, is not
 * closed and its mark dropped; a close herdr refused is tried again.
 */
export async function closeMisplaced(core: Core, panes: PaneInfo[] | null): Promise<void> {
  const { repo } = core.deps;
  let seen = panes;
  for (const run of repo.failedWith(PANE_TO_CLOSE)) {
    if (!seen) return;
    const ticket = core.ticket(run.ticket);
    if (core.runPane(ticket, run, seen)) {
      if (!(await closePane(core, ticket.key, run.paneId!, seen))) continue;
      seen = await core.snapshot(); // what is left decides whether the next one is a workspace's last pane
    }
    repo.updateRun(run.id, { stopCause: null });
  }
}
