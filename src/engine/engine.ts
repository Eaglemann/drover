import { cliPath, ctlDir, prepareRun } from '../agents/channel';
import { flowConfig, loadProject } from '../config/project';
import { type AgentStatus, type HerdrDriver, HerdrError, type PaneInfo } from '../herdr/driver';
import type { PrDriver } from '../pr/driver';
import { LIVE_RUN_STATES, type Repo } from '../store/repo';
import type { Actor, Ask, AskType, ProjectConfig, Proof, Stage, StageRun, Ticket, Worktree } from '../types';
import { answer, logApplied, raise, raiseBlock, rejectsSinceLastStop, startHumanStage, stopRejects } from './asks';
import { audit } from './audit';
import { holdForBudget, raiseBudget } from './budget';
import type { CheckRunner } from './check';
import { applySetup, chosenFlow, InFlight, rootGone, setupBefore } from './commands';
import { cancel, close, closePane, type CloseReport, endRun, failTicket, fakeRun, findRun, finishTicket, move, pause, recordResult, requireAtWork, resume, vetReport } from './control';
import type { Core } from './core';
import { EngineError, message } from './errors';
import { createTicketFolder, feedbackFile, keepFile, ownDir, readRepos, runDir, runPath, validKey, writeRepos } from './folder';
import { approveSpec, holdSpec, readSpecScope } from './gates';
import type { GitReader } from './git';
import { raiseGrant } from './grants';
import { type CheckOutcome, checkSteps, RoundTimers } from './loop';
import { needsAgent, startOwnerless } from './ownerless';
import { present, runPaneOf } from './ownership';
import { nudge, PendingPrompts, sendWaiting } from './pending';
import { holdPr } from './pr';
import { sameHead } from './prreview';
import { conditionMet, judging } from './judging';
import { knownTrees, requireSafeRepos, unsafeRepos } from './repo-config';
import { interrupt, notReconciled, reconcile, reconcileDue, reconcilePending } from './recovery';
import { failedRound, stopStage } from './rounds';
import { discardPendingFeedback, park, parkAtStage, schedule, slotFree } from './schedule';
import { supervise } from './supervisor';
import { carried, checkedTrees, closeAwaited, closeWaitOver, forgetClose, forgetStale, recordBase, resumeCommit } from './stage-diff';
import { runTo, ticketTo } from './transitions';
import { handleMissing, holdForWorktree, missingWorktreeOpen } from './worktree-recovery';
import { closeMisplaced, lookFirst, PANE_TO_CLOSE, startReal } from './launching';
import { agentReported, held, limited, limitMarked } from './limits';
import { keptRepos, orderedWorktrees, pointerChanged, pruneWorktrees, rootPane, writeWorktreeList } from './worktrees';

export interface Clock { now(): number }
export interface EngineDeps {
  repo: Repo; herdr: HerdrDriver; clock: Clock; runCheck: CheckRunner; fakeAgentCommand: (runDir: string, ctl: string) => string; git: GitReader; pr: PrDriver;
  onAsk?: (ask: Ask) => void; // called by insertAsk once the row is stored (the Telegram ping)
  onNotice?: (title: string) => void; // a hold on an agent kind was set, or a plan window is near its limit (limits.ts): one ping each
  codexFeatures?: (home: string) => Promise<string[] | null>; // the Codex features that are on (launch.ts); the installed codex is asked when left out
}

export { EngineError };

type Report = { status: 'pass' | 'reject'; summary: string; artifact?: string };

/** A launch found worktrees of the ticket gone from herdr: no agent starts, the human is asked (worktree-recovery.ts). */
class WorktreesMissing extends Error {
  constructor(readonly missing: Worktree[]) {
    super(`gone from herdr: the worktree for ${missing.map(w => w.repo).join(', ')}`);
  }
}

const CHECK_WAIT_MS = 60_000;

/**
 * The ticket state machine. Every public method is one operation on a single promise queue, so no
 * two state changes interleave; each ends with `schedule()`, then `supervise()` (supervisor.ts), even when it threw.
 *
 * Ticket: new -> queued -> active -> done | failed; active <-> waiting_human while an ask is open
 * (a stopped stage, an agent's ask, a gate, a human-owned stage); paused and cancelled by the human.
 * A ticket that needs a slot when its project has none free goes back to queued (see schedule.ts).
 * Run: starting -> working -> passed | rejected; a stage with a check goes working -> checking ->
 * passed, or back to working for another round; a gate holds a passing run in waiting_gate. A run
 * fails when herdr cannot launch or prompt it, and is interrupted when moved, cancelled or restarted.
 * Asks and ticket commands live in asks.ts and control.ts, working on the engine through `core`.
 * Check commands run outside the queue; their outcome is applied by a queued operation.
 *
 * A herdr failure never rejects an operation that did not cause it and never leaves a ticket
 * active without a live run: the affected ticket is marked failed instead.
 *
 * herdr hands ids out again after a restart, so nothing in herdr is touched by its recorded id alone:
 * a pane is closed, prompted or split, and a worktree removed, only while a snapshot shows it as the
 * ticket's own (ownership.ts). What is not is treated as gone. A live run whose pane is gone is
 * interrupted and its stage starts again (`review`); a worktree that is gone is asked about before
 * any agent starts (`launchAgent`, worktree-recovery.ts).
 *
 * An engine whose `reconcile` could not read herdr has not finished starting (`notReconciled`): until
 * a reconcile succeeds, which every tick tries first, no agent is started. Starting, resuming and
 * moving a ticket are refused, the scheduler waits, and a stage that would start an agent parks its
 * ticket instead (`startStage`). A reconcile after a herdr reconnect that could not read herdr holds
 * agents and the scheduler the same way until it succeeds (`reconcilePending`); commands are taken.
 */
export class Engine {
  private queue: Promise<unknown> = Promise.resolve();
  private timers = new RoundTimers();
  private prompts = new PendingPrompts(); // prompts refused because the agent was blocked (pending.ts)
  private inFlight: InFlight; // each run's setup or check in flight (commands.ts)
  private checkWaits = new Map<number, number>(); // run id -> when it began waiting for its agent to stop working
  private herdrDown = false; // whether the last snapshot failed
  private changed?: Promise<void>; // the review queued for herdr events, until it starts
  private foreign = new Set<string>(); // `<ticket> <paneId>` already logged as `pane.foreign` (ownership.ts)
  private unwired = new Set<number>(); // runs whose agent reported with no hook call judged (`hookMissing`)
  private core: Core;

  constructor(private deps: EngineDeps) {
    this.inFlight = new InFlight(deps.runCheck, op => this.enqueue(op));
    this.core = {
      deps,
      ticket: key => this.ticket(key),
      stage: (ticket, id) => this.stage(ticket, id),
      snapshot: () => this.snapshot(),
      runPane: (ticket, run, panes) => this.runPane(ticket, run, panes),
      prompts: this.prompts,
      foreign: this.foreign,
      startTimer: (runId, feedback) => this.timers.start(runId, deps.clock.now(), feedback ?? null),
      dropTimers: runId => {
        this.timers.drop(runId);
        this.checkWaits.delete(runId);
        closeWaitOver(this.core, runId);
        this.inFlight.kill(runId); // its result would be discarded: it does not go on running in the worktree
      },
      hasCheck: runId => this.inFlight.has(runId),
      startJob: (...a) => this.inFlight.startJob(...a),
      startStage: (...a) => this.startStage(...a),
      passRun: (...a) => this.passRun(...a),
      rejectRun: (...a) => this.rejectRun(...a),
      failRun: (...a) => this.failRun(...a),
      failTicket: (...a) => this.failTicket(...a),
      advance: (...a) => this.advance(...a),
    };
  }

  // ---- public operations ----

  /** Runs `fn` on the queue, as every public operation; the operations added since are functions of `core` (control.ts). */
  op<T>(fn: (core: Core) => T | Promise<T>): Promise<T> {
    return this.enqueue(() => fn(this.core));
  }

  addProject(root: string): Promise<ProjectConfig> {
    return this.enqueue(() => {
      const config = loadProject(root);
      const existing = this.deps.repo.getProject(config.name);
      if (existing && existing.path !== config.root) {
        throw new EngineError('project_exists',
          `a project named ${config.name} is already registered at ${existing.path}; ${config.root} has the same name (change \`name:\` in its drover.yaml)`);
      }
      this.deps.repo.addProject(config.name, config.root);
      this.deps.repo.setSupervisorTokens(config.name, config.limits.supervisorTokens);
      this.deps.repo.setDefaultFlow(config.name, config.defaultFlow);
      return config;
    });
  }

  /** What `drover project add` warns of: the repos of the project at `root` no ticket would start on (repo-config.ts). */
  repoWarnings = (root: string): Promise<string[]> => unsafeRepos(this.deps.git, loadProject(root), knownTrees(this.deps.repo, loadProject(root)));

  addTicket(input: { project: string; key: string; title: string; body: string; flow?: string }): Promise<Ticket> {
    return this.enqueue(() => {
      const { repo } = this.deps;
      if (!validKey(input.key)) throw new EngineError('invalid_key', `invalid ticket key: ${input.key}`);
      if (!repo.getProject(input.project)) throw new EngineError('unknown_project', `unknown project: ${input.project}`);
      if (repo.getTicket(input.key)) throw new EngineError('duplicate_ticket', `ticket ${input.key} already exists`);
      const flow = input.flow === undefined ? null : chosenFlow(loadProject(repo.getProject(input.project)!.path), input.flow); // refused before anything is made
      createTicketFolder(input.key, input.title, input.body);
      const ticket: Ticket = {
        key: input.key, project: input.project, title: input.title, state: 'new', stageId: null, dry: false, config: null,
        queuedSeq: null, budgetGrants: 0, auto: null, takenOver: false, kind: 'ticket', flow,
      };
      repo.insertTicket(ticket);
      repo.log({ ticket: ticket.key, actor: 'human', action: 'ticket.add' });
      return ticket;
    });
  }

  /** `flow`: the human's choice, over the one given at `addTicket`; none: the project's default. `vet` may refuse the config the ticket would take (its flow alone), by throwing, before anything changes. */
  startTicket(key: string, opts: { dry?: boolean; flow?: string; vet?: (config: ProjectConfig) => void | Promise<void> } = {}): Promise<void> {
    return this.enqueue(async () => {
      this.requireStarted();
      const { repo } = this.deps;
      const ticket = this.ticket(key);
      if (ticket.state !== 'new') throw new EngineError('bad_state', `ticket ${key} is ${ticket.state}, not new`);
      const project = repo.getProject(ticket.project);
      if (!project) throw new EngineError('unknown_project', `unknown project: ${ticket.project}`);
      const loaded = loadProject(project.path);
      const config = flowConfig(loaded, chosenFlow(loaded, opts.flow ?? ticket.flow))!;
      await opts.vet?.(config);
      await requireSafeRepos(this.deps.git, config, knownTrees(repo, config)); // no ticket where git would start an agent-written file (repo-config.ts)
      repo.updateTicket(key, { config, dry: opts.dry ?? false, flow: config.defaultFlow });
      repo.setDefaultFlow(project.name, loaded.defaultFlow); // what the board and `ticket list` take for the project's default
      repo.log({ ticket: key, actor: 'human', action: 'ticket.start' });
      park(repo, key);
    });
  }

  agentDone(ref: { runId: number }, r: Report): Promise<void> {
    return this.enqueue(async () => {
      const run = findRun(this.deps.repo, ref);
      if (run?.state !== 'working') throw new EngineError('no_active_run', 'no working stage run matches this done');
      const ticket = this.ticket(run.ticket);
      requireAtWork(ticket, this.deps.repo);
      const stage = this.stage(ticket, run.stageId);
      const scope = r.status === 'pass' && stage.id === 'spec' ? readSpecScope(this.deps.repo, ticket, run) : null; // refused before anything changes
      if (r.status === 'pass' && stage.id === 'intake' && !stage.check) readRepos(runPath(ticket.key, run.n, stage.id)); // so is a bad repo list
      vetReport(this.core, ticket, run, r); // so is this
      if (r.status === 'pass') await audit(this.core, ticket, run, stage); // and an audited stage's pass before its agent audited itself
      if (r.status === 'pass' && stage.id === 'pr') await holdPr(this.core, ticket, run); // and a pr stage without its text; what is kept is what its gate shows
      if (scope) holdSpec(ticket, run, scope);
      agentReported(this.core, run.id); // the report holds: a limited ticket's agent is not limited (limits.ts)
      const actor: Actor = `persona:${run.persona}`;
      if (r.status === 'reject') await this.rejectRun(ticket, run, stage, r.summary, actor);
      else await this.afterReportedPass(ticket, run, stage, r.summary);
    });
  }

  raiseAsk(ref: { runId: number }, a: { type: AskType; title: string; body?: string; options?: string[] }): Promise<Ask> {
    return this.enqueue(() => raise(this.core, ref, a));
  }

  /** The approve ask for a tool call the hook denied (grants.ts); the decision itself is made outside this queue. */
  raiseGrantAsk(runId: number, grantId: number, title: string, body: string): Promise<void> {
    return this.enqueue(() => raiseGrant(this.core, runId, grantId, title, body));
  }

  /** A real agent's `done` or `ask` came with no hook call of its run judged (daemon/agents.ts): said once, and the stage's stop then names it, until one is (`wired`). */
  hookMissing(run: StageRun, wired = false): void {
    if (wired) return void this.unwired.delete(run.id);
    if (!this.unwired.has(run.id)) this.deps.repo.log({ ticket: run.ticket, actor: 'daemon', action: 'hook.missing', reason: `run ${run.id}: done or ask before any hook call` });
    this.unwired.add(run.id);
  }

  /**
   * A hook call showed the run's agent is not what drover started (daemon/agents.ts): the run and its ticket fail with `reason`, and its pane,
   * still its own, is closed so it spends no more; marked on the run first, so a review closes it when that cannot be done now (`closeMisplaced`).
   */
  failAgent(runId: number, reason: string): Promise<void> {
    return this.enqueue(async () => {
      const run = this.deps.repo.getRun(runId);
      if (!run || !LIVE_RUN_STATES.includes(run.state)) return;
      this.failRun(this.ticket(run.ticket), run, new Error(reason));
      if (run.paneId !== null) this.deps.repo.updateRun(run.id, { stopCause: PANE_TO_CLOSE });
      await closeMisplaced(this.core, await this.snapshot());
    });
  }

  /** A ticket the budget reader found at its cap (budget.ts); the token totals are read outside this queue. */
  checkBudget(key: string): Promise<void> {
    return this.enqueue(() => raiseBudget(this.core, key));
  }

  answerAsk(askId: number, a: { answer: string; note?: string; notes?: string; warn?(text: string): void }): Promise<void> {
    return this.enqueue(() => answer(this.core, askId, a));
  }

  pauseTicket(key: string): Promise<void> {
    return this.enqueue(() => pause(this.core, this.ticket(key)));
  }

  resumeTicket(key: string): Promise<void> {
    return this.enqueue(() => {
      this.requireStarted();
      return resume(this.core, this.ticket(key));
    });
  }

  cancelTicket(key: string): Promise<void> {
    return this.enqueue(() => cancel(this.core, this.ticket(key)));
  }

  /** Removes what a done or cancelled ticket still has in herdr: its clean worktrees (see `close` in control.ts). */
  closeTicket(key: string): Promise<CloseReport> {
    return this.enqueue(() => close(this.core, this.ticket(key)));
  }

  moveTicket(key: string, stageId: string): Promise<void> {
    return this.enqueue(() => {
      this.requireStarted();
      return move(this.core, this.ticket(key), stageId);
    });
  }

  /**
   * Brings the store in line with what herdr has (see recovery.ts): when the daemon starts, and again
   * when herdr's event connection came back after it was lost (`reconnect`: herdr may have restarted).
   */
  reconcile(cause: 'start' | 'reconnect' = 'start'): Promise<void> {
    return this.enqueue(() => reconcile(this.core, cause));
  }

  /**
   * Evaluates round and quiet-agent timers against `clock.now()`, and runs checks that were waiting.
   * While the engine has not reconciled, or a reconcile after a herdr reconnect could not read herdr,
   * each tick first tries that again (`reconcileDue`).
   */
  tick(): Promise<void> {
    return this.enqueue(async () => {
      const due = reconcileDue(this.core);
      if (due) await reconcile(this.core, due);
      await this.review();
    });
  }

  /**
   * herdr reported a change: re-reads its panes, the same evaluation as `tick`. Events come in
   * bursts and each review takes a snapshot, so at most one review waits in the queue: an event
   * that arrives while one waits is answered by it.
   */
  herdrChanged(): Promise<void> {
    return this.changed ??= this.enqueue(() => {
      this.changed = undefined;
      return this.review();
    });
  }

  /**
   * Kills every check in flight, with all it started: the daemon is stopping. Their runs stay
   * `checking` and are checked again by the next daemon.
   */
  killChecks(): void {
    this.inFlight.killAll();
  }

  /** Resolves once every queued operation, including ones queued meanwhile, has finished and no check is in flight. */
  async idle(): Promise<void> {
    for (let q = this.queue; ; q = this.queue) {
      await q;
      const jobs = this.inFlight.jobs();
      if (jobs.length) await Promise.all(jobs);
      else if (q === this.queue) return;
    }
  }

  // ---- queue and scheduling ----

  private enqueue<T>(op: () => T | Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      try {
        return await op();
      } finally {
        // Nothing is continued while a reconcile is still due: that would start agents. Supervisor turns are looked at after the scheduler.
        if (!reconcilePending(this.core)) {
          await schedule(this.core).catch(e => console.error('drover: scheduling failed:', e));
          await supervise(this.core).catch(e => console.error('drover: supervising failed:', e));
        }
      }
    });
    this.queue = result.catch(() => {});
    return result;
  }

  private requireStarted(): void {
    if (notReconciled(this.core)) throw new EngineError('bad_state', 'drover has not finished starting; herdr could not be read yet');
  }

  // ---- stages ----

  /**
   * Opens run n of the ticket for `stage`; `feedback` is the rejecter's summary when sent back. A stage
   * that needs an agent (`needsAgent`: a script-only stage does not, and is never parked) while the project has no slot, or while a reconcile is still due, parks the
   * ticket at it instead, its feedback kept: the scheduler starts it once there is a slot and herdr
   * was read. While a worktree of the ticket is missing it starts nothing and the ticket waits on the
   * human (worktree-recovery.ts), who goes on from the store once it is recreated; and no real agent
   * starts while the ticket is at its token budget (`holdForBudget`: it waits on the budget ask). Any pending feedback
   * was either passed in or is stale: it is dropped with the run recorded, before the launch is awaited.
   *
   * A failure to start it (run directory, feedback file, store, setup, launch) is not thrown: it fails
   * the ticket with its own reason (`failTicket`), the run too once recorded, and the caller goes on as
   * done. Only an error in recording that failure (a store write, the missing-worktree ask) is thrown.
   */
  private async startStage(ticket: Ticket, stage: Stage, feedback?: string): Promise<void> {
    const { repo, clock } = this.deps;
    let run: StageRun | undefined;
    try {
      if (stage.owner !== 'human' && missingWorktreeOpen(repo, ticket.key)) return holdForWorktree(repo, ticket.key);
      if (holdForBudget(this.core, ticket, stage, feedback)) return; // a real agent's stage does not start at the cap
      if (needsAgent(stage) && (reconcilePending(this.core) || !slotFree(repo, ticket) || held(this.core, ticket, stage))) return parkAtStage(repo, ticket, stage.id, feedback);
      const n = repo.runsFor(ticket.key).length + 1;
      const dir = runDir(ticket.key, n, stage.id);
      if (feedback !== undefined) keepFile(feedbackFile(ticket.key, n, stage.id), `${feedback}\n`);
      const human = stage.owner === 'human';
      run = repo.insertRun({
        ticket: ticket.key, stageId: stage.id, n, ...carried(repo, ticket.key, stage.id, clock.now()), persona: human ? null : stage.owner ?? null, paneId: null,
        state: 'starting', proof: null, summary: null, startedAt: clock.now(), endedAt: null,
        terminalId: null, gateAt: null, stops: 0, stopCause: null, transcript: null, tokens: null, cacheTokens: null, audit: null, lastTrees: null, session: null,
      });
      discardPendingFeedback(ticket.key);
      repo.updateTicket(ticket.key, { stageId: stage.id });
      repo.log({ ticket: ticket.key, actor: 'daemon', action: 'stage.start', reason: `${stage.id} run ${n}` });
      if (human) return startHumanStage(this.core, ticket, run, stage);
      if (stage.owner === undefined) return await startOwnerless(this.core, ticket, run, stage); // no persona: a script, a panel, the watch
      prepareRun(run.id, dir);
      await this.launchAgent(ticket, run, stage, dir, feedback);
    } catch (e) {
      if (run) return this.launchFailed(ticket, run, e);
      this.failTicket(ticket, message(e), undefined, 'stage.fail');
    }
  }

  /**
   * A recorded run whose agent could not start fails, unless a worktree is missing: the run then ends
   * as recovery would end it and the human is asked; the stage starts again once the worktree is back.
   */
  private async launchFailed(ticket: Ticket, run: StageRun, e: unknown): Promise<void> {
    const { repo } = this.deps;
    if (!(e instanceof WorktreesMissing)) return this.failRun(ticket, run, e);
    endRun(this.core, run, 'a worktree is missing');
    ticketTo(repo, ticket.key, 'waiting_human');
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'recover.interrupt', reason: `run ${run.id}: a worktree is missing` });
    return handleMissing(this.core, this.ticket(ticket.key), e.missing);
  }

  /**
   * A fresh agent for the stage's persona, in a pane split from the first worktree's root pane. What
   * is split is checked against a snapshot first (ownership.ts): every worktree of the ticket must
   * be there, or nothing starts (`WorktreesMissing`); and when the recorded root pane is gone, or
   * its id now names something else, another pane of that workspace is split and recorded as root.
   * Before an agent that edits code, or in a stage with a check, `setup` runs first (commands.ts),
   * and this is called again once it is applied. The worktree list is written for the agent to read.
   * A real agent is started by launching.ts: after a look at the worktrees outside this queue (`lookFirst`),
   * which calls this again with the Codex `features` it found (none for the other kinds).
   */
  private async launchAgent(ticket: Ticket, run: StageRun, stage: Stage, dir: string, feedback?: string, features?: string[]): Promise<void> {
    const { repo, herdr } = this.deps;
    const config = ticket.config!;
    const persona = config.personas[stage.owner!]!;
    const fake = fakeRun(ticket, stage.owner!);
    const panes = await this.snapshot();
    if (!panes) throw new HerdrError('failed', 'herdr cannot be read');
    const worktrees = orderedWorktrees(repo, ticket);
    const first = worktrees[0];
    if (!first) throw new Error(`ticket ${ticket.key} has no worktree`);
    const missing = worktrees.filter(w => !present(w, panes) || !ownDir(w.path)); // also one that is no longer a folder of its own: nothing starts there
    if (missing.length) throw new WorktreesMissing(missing);
    const root = rootPane(this.core, ticket, panes);
    const steps = setupBefore(repo, ticket, stage, persona);
    if (steps.length) {
      const launch = (t: Ticket, r: StageRun) => this.launchAgent(t, r, stage, dir, feedback);
      const failed = (t: Ticket, r: StageRun, e: unknown) => this.launchFailed(t, r, e);
      return this.inFlight.start(run.id, steps, stage.timeoutMin * 60_000, outcome => applySetup(this.core, run.id, outcome, launch, failed));
    }
    if (!fake && features === undefined) {
      return lookFirst(this.core, ticket, run, persona.agent, (t, r, on) => this.launchAgent(t, r, stage, dir, feedback, on), (t, r, e) => this.launchFailed(t, r, e));
    }
    await sameHead(this.core, ticket); // a review's worktree is at the commit it was opened for, or no agent starts (prreview.ts)
    await recordBase(this.core, ticket, run); // the base of the stage's diff: after any setup, right before the agent starts
    const worktreesFile = writeWorktreeList(repo, ticket);
    if (!fake) return startReal(this.core, ticket, run, { stage, dir, root, worktrees, worktreesFile, feedback, features: features! });
    const paneId = await herdr.splitPane(root);
    repo.updateRun(run.id, { paneId });
    // The pane's terminal is recorded now, not at its first review: herdr may restart before that.
    const split = await this.snapshot();
    if (split) this.runPane(ticket, { ...run, paneId }, split);
    await herdr.runInPane(paneId, this.deps.fakeAgentCommand(dir, ctlDir(run.id)));
    runTo(repo, run.id, 'working');
    this.timers.start(run.id, this.deps.clock.now());
  }

  /**
   * The agent reported pass: the run is `checking` until it passes, waits at its gate or goes back to
   * work. Without a check the report stands and the stage's diff is checked. With one the run waits
   * for its check (see `considerCheck`).
   */
  private async afterReportedPass(ticket: Ticket, run: StageRun, stage: Stage, summary: string): Promise<void> {
    const { repo, clock } = this.deps;
    forgetClose(this.core, run.id); // a pane meant to go for an earlier pass's commit is not meant to go for this one
    forgetStale(ticket, run); // nor is a stale re-check of an earlier pass counted towards this one's stop
    runTo(repo, run.id, 'checking', { summary, proof: null, limited: 0 });
    if (!stage.check) return conditionMet(this.core, ticket, run, stage, 'reported', summary);
    this.checkWaits.set(run.id, clock.now());
    const panes = await this.snapshot();
    await this.considerCheck(ticket, repo.getRun(run.id)!, stage, panes ? this.runPane(ticket, run, panes)?.status : 'working');
  }

  /**
   * Starts the check of a `checking` run once herdr no longer shows its agent as working (status
   * 'working' also stands for herdr being unreadable), or after CHECK_WAIT_MS regardless, since
   * herdr's state is only a hint. One check per run at a time; the commands run outside the queue.
   * A check whose repos were all pruned has nothing to run: the stage's condition holds as reported.
   * A run that has its proof is past its check (or has none): its diff is checked (stage-diff.ts).
   */
  private async considerCheck(ticket: Ticket, run: StageRun, stage: Stage, status: AgentStatus | undefined): Promise<void> {
    const { repo, clock } = this.deps;
    if (this.inFlight.has(run.id) || judging(this.core, run)) return;
    const moved = await pointerChanged(this.deps, ticket); // an agent-made `.git` in a worktree: nothing more runs (worktrees.ts)
    if (moved !== null) return this.core.failRun(ticket, run, new Error(moved));
    if (!stage.check || run.proof) return conditionMet(this.core, ticket, run, stage, run.proof ?? 'reported', run.summary ?? '');
    const steps = checkSteps(repo, ticket, stage);
    if (!steps.length) {
      repo.log({ ticket: ticket.key, actor: 'daemon', action: 'check.skip', reason: 'no worktree for any checked repo' });
      this.checkWaits.delete(run.id);
      return conditionMet(this.core, ticket, run, stage, 'reported', run.summary ?? '');
    }
    const since = this.checkWaits.get(run.id) ?? clock.now();
    this.checkWaits.set(run.id, since);
    if (status === 'working') {
      if (clock.now() - since < CHECK_WAIT_MS) return;
      repo.log({ ticket: ticket.key, actor: 'daemon', action: 'check.forced', reason: `agent still shown working after ${CHECK_WAIT_MS / 1000} s` });
    }
    this.inFlight.start(run.id, steps, stage.timeoutMin * 60_000, outcome => this.applyCheck(run.id, run.round, outcome), checkedTrees(this.core, ticket, run));
  }

  /**
   * A finished check of `round`, applied inside the queue; it frees the run's check slot either way.
   * Discarded when it was killed (`outcome` null: what it reports is the kill, not the code), or the
   * run is no longer `checking` in that round, or the ticket no longer active; the next review
   * starts a fresh check if one is still wanted. If applying throws, the run fails.
   */
  private async applyCheck(runId: number, round: number, outcome: CheckOutcome | null): Promise<void> {
    const { repo } = this.deps;
    this.checkWaits.delete(runId);
    const run = repo.getRun(runId)!;
    const ticket = this.ticket(run.ticket);
    if (!outcome || run.state !== 'checking' || run.round !== round || ticket.state !== 'active') {
      const reason = `check of run ${run.id} round ${round}${outcome ? '' : ' (killed)'}: run is ${run.state} in round ${run.round}, ticket is ${ticket.state}`;
      repo.log({ ticket: ticket.key, actor: 'daemon', action: 'check.discard', reason });
      return;
    }
    try {
      await this.checkOutcome(ticket, run, outcome);
    } catch (e) {
      this.failRun(ticket, run, e);
    }
  }

  /**
   * All pass: the stage's condition holds as verified and its diff is checked (stage-diff.ts). A
   * failure sends the agent back for another round, or stops the stage (`failedRound` in rounds.ts).
   */
  private async checkOutcome(ticket: Ticket, run: StageRun, outcome: CheckOutcome): Promise<void> {
    const { repo } = this.deps;
    const stage = this.stage(ticket, run.stageId);
    if (outcome.gone !== undefined) return rootGone(this.core, ticket, run, outcome.gone);
    for (const wt of repo.worktreesFor(ticket.key)) if (outcome.setUp.includes(wt.repo)) repo.upsertWorktree({ ...wt, setupDone: true });
    for (const name of outcome.passed) repo.log({ ticket: ticket.key, actor: 'daemon', action: 'check.pass', reason: name });
    const { failure } = outcome;
    if (!failure) return conditionMet(this.core, ticket, run, stage, 'verified', run.summary ?? '', outcome.trees);
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'check.fail', reason: failure.repo });
    return failedRound(this.core, ticket, run, stage, {
      key: failure.repo, output: failure.output, name: 'check-output', cause: 'check', trees: outcome.trees,
      text: file => `The check failed in ${failure.repo}. Its output is in ${file}. Fix it, then run ${cliPath(run.id)} done again.`,
    });
  }

  /**
   * One herdr snapshot against every live run of an active ticket: waiting checks may start, working
   * runs' timers fire (a pane shown `blocked` is never nudged), a real agent seen blocked long enough
   * is asked about (`raiseBlock`), prompts herdr refused while the agent was blocked are sent once it
   * is not (`sendWaiting`). A run left `starting` is one whose launch prompt waits, or, when none
   * does, waited in a daemon that is gone: it is interrupted. A run whose pane is gone from the
   * snapshot (closed, or no longer the ticket's own, or back on a new terminal after herdr
   * restarted) will not finish: it is interrupted at once, as recovery does, and its stage starts
   * again within its rounds. Without a snapshot nothing is concluded about panes: only the forced
   * start of a waiting check can happen. A run whose pane the daemon closed for its commit has no
   * pane to look at: its commit is gone on with (`resumeCommit`, stage-diff.ts).
   */
  private async review(): Promise<void> {
    const { repo, clock } = this.deps;
    const panes = await this.snapshot();
    await closeMisplaced(this.core, panes);
    const live = repo.liveRuns();
    this.prompts.keep(live.map(r => r.id));
    for (const run of live) {
      try {
        const ticket = this.ticket(run.ticket);
        if (ticket.state !== 'active' || !run.paneId) {
          if (panes) await resumeCommit(this.core, ticket, run); // a pane closed for the run's commit, and no commit in flight: it goes on
          continue;
        }
        const stage = this.stage(ticket, run.stageId);
        const pane = panes ? this.runPane(ticket, run, panes) : undefined;
        if (panes && !pane && !(run.state === 'checking' && closeAwaited(this.core, run.id))) { // (a pane being closed for the commit is meant to go)
          await interrupt(this.core, ticket, run, false, 'running');
        } else if (run.state === 'checking') {
          await this.considerCheck(ticket, run, stage, pane ? pane.status : 'working');
        } else if (run.state === 'starting' && panes && this.prompts.first(run.id)?.kind !== 'launch' && !this.inFlight.has(run.id)) {
          await interrupt(this.core, ticket, run, true, 'running');
        } else if ((run.state === 'working' || run.state === 'starting') && panes) {
          if (this.timers.blocked(run.id, pane!.status, clock.now()) && await raiseBlock(this.core, ticket, run, stage)) continue;
          if (pane!.status !== 'blocked') await sendWaiting(this.core, ticket, run, panes);
          const verdict = this.timers.observe(run.id, pane!.status, clock.now(), stage.timeoutMin * 60_000);
          if ((verdict || limitMarked(this.core, run)) && await limited(this.core, ticket, run, pane)) continue; // its agent's plan limit: no nudge is typed and no stop counted (limits.ts)
          if (verdict === 'nudge') await nudge(this.core, ticket, run, this.timers.minutes(run.id, clock.now()), panes);
          if (verdict === 'stop') stopStage(this.core, ticket, run, stage, this.unwired.has(run.id) ? 'the agent\'s hook is not wired' : 'timed out', this.timers.feedback(run.id) ?? run.lastOutput ?? '');
        }
      } catch (e) {
        // One broken ticket must not stop the timers and checks of the others, nor fail again on
        // every tick: its run fails, once.
        try {
          this.failRun(this.ticket(run.ticket), run, e);
        } catch {
          repo.log({ ticket: run.ticket, actor: 'daemon', action: 'review.error', reason: message(e) });
        }
      }
    }
  }

  /**
   * Every pane herdr has, or null when herdr cannot be read (the caller retries on the next tick).
   * A read failure is logged when it starts (`herdr.error`) and when it ends (`herdr.ok`), not each time.
   */
  private async snapshot(): Promise<PaneInfo[] | null> {
    const { repo, herdr } = this.deps;
    try {
      const panes = await herdr.snapshot();
      if (this.herdrDown) repo.log({ ticket: null, actor: 'daemon', action: 'herdr.ok', reason: 'snapshot' });
      this.herdrDown = false;
      return panes;
    } catch (e) {
      if (!this.herdrDown) repo.log({ ticket: null, actor: 'daemon', action: 'herdr.error', reason: `snapshot: ${message(e)}` });
      this.herdrDown = true;
      return null;
    }
  }

  /** The run's pane as `panes` shows it, while it is the ticket's own and on the terminal first seen for the run (`runPaneOf`, ownership.ts). */
  private runPane(ticket: Ticket, run: StageRun, panes: PaneInfo[]): PaneInfo | undefined {
    return runPaneOf(this.core, ticket, run, panes);
  }

  /**
   * Something went wrong for the run: its timers and any check in flight end, the run fails while it
   * is still open, and the ticket fails unless it has ended (`failTicket`).
   */
  private failRun(ticket: Ticket, run: StageRun, e: unknown): void {
    this.core.dropTimers(run.id);
    this.failTicket(ticket, message(e), run);
  }

  /** Every move to `failed` comes here (`failTicket`, control.ts). */
  private failTicket(ticket: Ticket, reason: string, run?: StageRun, action?: 'stage.fail' | 'ticket.fail'): void {
    failTicket(this.core, ticket, reason, run, action);
  }

  /** Records the pass first (an intake pass its repo list, a spec pass its scope, before that); closing the pane and pruning are best-effort. */
  private async passRun(ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string, actor: Actor, answered?: Ask): Promise<void> {
    const { repo, clock } = this.deps;
    // Read first: a bad file changes nothing. The run directory is only read, never created again.
    const kept = stage.id === 'intake' ? keptRepos(ticket, readRepos(runPath(ticket.key, run.n, stage.id))) : null;
    if (kept) writeRepos(ticket.key, kept);
    if (stage.id === 'spec' && run.persona !== null) approveSpec(ticket, run, stage.gate === 'human'); // the scope it held at its pass
    recordResult(this.core, ticket, run, { status: 'pass', summary, proof });
    this.timers.drop(run.id);
    runTo(repo, run.id, 'passed', { proof, summary, endedAt: clock.now() });
    repo.log({ ticket: ticket.key, actor, action: 'stage.pass', reason: summary });
    if (answered) logApplied(repo, answered);
    if (run.paneId) await closePane(this.core, ticket.key, run.paneId);
    if (kept) await pruneWorktrees(this.deps, ticket, kept, await this.snapshot());
    await this.advance(ticket, stage);
  }

  /**
   * The pane stays open for inspection; the ticket goes to `onReject` (default: this stage). An agent's
   * reject that reaches the stage's bound stops there instead, the human choosing (`stopRejects`); a
   * human's (`answered`) is never bounded. A stop that cannot be written fails the ticket, the reject
   * kept as recorded (`startStage` does the same for a stage that cannot start).
   */
  private async rejectRun(ticket: Ticket, run: StageRun, stage: Stage, summary: string, actor: Actor, answered?: Ask): Promise<void> {
    const { repo, clock } = this.deps;
    recordResult(this.core, ticket, run, { status: 'reject', summary, proof: null });
    this.timers.drop(run.id);
    runTo(repo, run.id, 'rejected', { summary, endedAt: clock.now() });
    repo.log({ ticket: ticket.key, actor, action: 'stage.reject', reason: summary });
    if (answered) logApplied(repo, answered);
    const target = this.stage(ticket, stage.onReject ?? stage.id);
    const n = answered ? 0 : rejectsSinceLastStop(repo, ticket.key, stage.id);
    if (n < stage.maxAttempts) return this.startStage(ticket, target, summary);
    try {
      stopRejects(this.core, ticket, run, stage, target, summary, n);
    } catch (e) {
      this.failRun(ticket, run, e);
    }
  }

  private async advance(ticket: Ticket, stage: Stage): Promise<void> {
    const stages = ticket.config!.stages;
    const next = stages[stages.findIndex(s => s.id === stage.id) + 1];
    if (next) return this.startStage(ticket, next);
    ticketTo(this.deps.repo, ticket.key, 'done');
    this.deps.repo.log({ ticket: ticket.key, actor: 'daemon', action: 'ticket.done' });
    await finishTicket(this.core, ticket.key);
  }

  // ---- lookups ----

  private ticket(key: string): Ticket {
    const ticket = this.deps.repo.getTicket(key);
    if (!ticket) throw new EngineError('unknown_ticket', `unknown ticket: ${key}`);
    return ticket;
  }

  private stage(ticket: Ticket, id: string): Stage {
    const stage = ticket.config!.stages.find(s => s.id === id);
    if (!stage) throw new EngineError('unknown_stage', `ticket ${ticket.key} has no stage ${id}`);
    return stage;
  }
}
