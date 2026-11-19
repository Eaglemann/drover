import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadProject, unsupportedFields } from '../config/project';
import type { AgentStatus, HerdrDriver } from '../herdr/driver';
import { ticketDir } from '../paths';
import type { Repo } from '../store/repo';
import type { Actor, ProjectConfig, Proof, Stage, StageRun, Ticket } from '../types';
import { type CheckRunner, normalise } from './check';
import { createTicketFolder, readRepos, runDir, validKey, writeResult } from './folder';
import { type CheckOutcome, checkSteps, RoundTimers, runCheckSteps } from './loop';
import { buildPrompt } from './prompt';
import { createWorktrees, orderedWorktrees, pruneWorktrees } from './worktrees';

export interface Clock { now(): number }
export interface EngineDeps { repo: Repo; herdr: HerdrDriver; clock: Clock; runCheck: CheckRunner; fakeAgentCommand: (runId: number) => string }

export class EngineError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'EngineError';
  }
}

type Report = { status: 'pass' | 'reject'; summary: string; artifact?: string };

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const CHECK_WAIT_MS = 60_000;

/**
 * The ticket state machine. Every public method is one operation on a single promise queue, so no
 * two state changes interleave; each operation ends with `schedule()`, even when it threw.
 *
 * Ticket: new -> queued -> active -> done | failed, or active -> waiting_human when a stage stops.
 * Run: starting -> working -> passed | rejected; a stage with a check goes working -> checking ->
 * passed, or back to working for another round. A run fails when herdr cannot launch or prompt it.
 * Check commands run outside the queue; their outcome is applied by a queued operation.
 *
 * A herdr failure never rejects an operation that did not cause it and never leaves a ticket
 * active without a live run: the affected ticket is marked failed instead.
 */
export class Engine {
  private queue: Promise<unknown> = Promise.resolve();
  private timers = new RoundTimers();
  private checks = new Map<number, { round: number; job: Promise<void> }>(); // run id -> its check in flight, settled once applied
  private checkWaits = new Map<number, number>(); // run id -> when it began waiting for its agent to stop working

  constructor(private deps: EngineDeps) {}

  // ---- public operations ----

  addProject(root: string): Promise<ProjectConfig> {
    return this.enqueue(() => {
      const config = loadProject(root);
      this.deps.repo.addProject(config.name, config.root);
      return config;
    });
  }

  addTicket(input: { project: string; key: string; title: string; body: string }): Promise<Ticket> {
    return this.enqueue(() => {
      const { repo } = this.deps;
      if (!validKey(input.key)) throw new EngineError('invalid_key', `invalid ticket key: ${input.key}`);
      if (!repo.getProject(input.project)) throw new EngineError('unknown_project', `unknown project: ${input.project}`);
      if (repo.getTicket(input.key)) throw new EngineError('duplicate_ticket', `ticket ${input.key} already exists`);
      createTicketFolder(input.key, input.title, input.body);
      const ticket: Ticket = {
        key: input.key, project: input.project, title: input.title, state: 'new', stageId: null, dry: false, config: null,
      };
      repo.insertTicket(ticket);
      repo.log({ ticket: ticket.key, actor: 'human', action: 'ticket.add' });
      return ticket;
    });
  }

  startTicket(key: string, opts: { dry?: boolean } = {}): Promise<void> {
    return this.enqueue(() => {
      const { repo } = this.deps;
      const ticket = this.ticket(key);
      if (ticket.state !== 'new') throw new EngineError('bad_state', `ticket ${key} is ${ticket.state}, not new`);
      const project = repo.getProject(ticket.project);
      if (!project) throw new EngineError('unknown_project', `unknown project: ${ticket.project}`);
      const config = loadProject(project.path);
      const unsupported = unsupportedFields(config);
      if (unsupported.length) {
        throw new EngineError('unsupported_flow', `ticket ${key} uses what this version cannot run: ${unsupported.join(', ')}`);
      }
      repo.updateTicket(key, { config, state: 'queued', dry: opts.dry ?? false });
      repo.log({ ticket: key, actor: 'human', action: 'ticket.start' });
    });
  }

  agentDone(ref: { runId?: number; paneId?: string }, r: Report): Promise<void> {
    return this.enqueue(async () => {
      const { repo } = this.deps;
      const run = ref.runId !== undefined ? repo.getRun(ref.runId)
        : ref.paneId !== undefined ? repo.runByPane(ref.paneId) : null;
      if (run?.state !== 'working') throw new EngineError('no_active_run', 'no working stage run matches this done');
      const ticket = this.ticket(run.ticket);
      const stage = this.stage(ticket, run.stageId);
      const actor: Actor = `persona:${run.persona}`;
      if (r.status === 'reject') await this.rejectRun(ticket, run, stage, r.summary, actor);
      else await this.afterReportedPass(ticket, run, stage, r.summary, actor);
    });
  }

  /** Evaluates round and quiet-agent timers against `clock.now()`, and runs checks that were waiting. */
  tick(): Promise<void> {
    return this.enqueue(() => this.review());
  }

  /** herdr reported a change: re-reads its panes, the same evaluation as `tick`. */
  herdrChanged(): Promise<void> {
    return this.enqueue(() => this.review());
  }

  /** Resolves once every queued operation, including ones queued meanwhile, has finished and no check is in flight. */
  async idle(): Promise<void> {
    for (let q = this.queue; ; q = this.queue) {
      await q;
      if (this.checks.size) await Promise.all([...this.checks.values()].map(c => c.job));
      else if (q === this.queue) return;
    }
  }

  // ---- queue and scheduling ----

  private enqueue<T>(op: () => T | Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      try {
        return await op();
      } finally {
        await this.schedule().catch(e => console.error('drover: scheduling failed:', e));
      }
    });
    this.queue = result.catch(() => {});
    return result;
  }

  /** Activates queued tickets; one that cannot be activated fails alone. Task 8 adds the limits here. */
  private async schedule(): Promise<void> {
    const { repo } = this.deps;
    for (const ticket of repo.listTickets()) {
      if (ticket.state !== 'queued') continue;
      try {
        await this.activate(ticket);
      } catch (e) {
        repo.updateTicket(ticket.key, { state: 'failed' });
        repo.log({ ticket: ticket.key, actor: 'daemon', action: 'ticket.fail', reason: message(e) });
      }
    }
  }

  private async activate(ticket: Ticket): Promise<void> {
    await createWorktrees(this.deps, ticket);
    this.deps.repo.updateTicket(ticket.key, { state: 'active' });
    await this.startStage(ticket, ticket.config!.stages[0]!);
  }

  // ---- stages ----

  /** Opens run n of the ticket for `stage`; `feedback` is the rejecter's summary when sent back. */
  private async startStage(ticket: Ticket, stage: Stage, feedback?: string): Promise<void> {
    const { repo, clock } = this.deps;
    const n = repo.runsFor(ticket.key).length + 1;
    const dir = runDir(ticket.key, n, stage.id);
    if (feedback !== undefined) writeFileSync(join(dir, 'feedback.md'), `${feedback}\n`);
    const human = stage.owner === 'human';
    const run = repo.insertRun({
      ticket: ticket.key, stageId: stage.id, n, round: 1, persona: human ? null : stage.owner!, paneId: null,
      state: 'starting', proof: null, summary: null, lastOutput: null, startedAt: clock.now(), endedAt: null,
    });
    repo.updateTicket(ticket.key, { stageId: stage.id });
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'stage.start', reason: `${stage.id} run ${n}` });
    if (human) return this.startHumanStage(ticket, run, stage);
    try {
      await this.launchAgent(ticket, run, stage, dir, feedback);
    } catch (e) {
      // Not rethrown: the operation that led here (a done, or activation) has already succeeded.
      this.failRun(ticket, run, e);
    }
  }

  /** A fresh agent for the stage's persona, in a pane split from the first worktree's root pane. */
  private async launchAgent(ticket: Ticket, run: StageRun, stage: Stage, dir: string, feedback?: string): Promise<void> {
    const { repo, herdr } = this.deps;
    const config = ticket.config!;
    const persona = config.personas[stage.owner!]!;
    const worktrees = orderedWorktrees(repo, ticket);
    const paneId = await herdr.splitPane(worktrees[0]!.rootPaneId);
    repo.updateRun(run.id, { paneId });
    if (persona.agent === 'fake') {
      await herdr.runInPane(paneId, this.deps.fakeAgentCommand(run.id));
    } else {
      await herdr.startAgent(paneId, persona.agent, []);
      const stagePrompt = stage.prompt === undefined ? '' : config.prompts[stage.prompt]!;
      await herdr.prompt(paneId, buildPrompt({ persona, stagePrompt, ticketDir: ticketDir(ticket.key), runDir: dir, worktrees, feedback }));
    }
    repo.updateRun(run.id, { state: 'working' });
    this.timers.start(run.id, this.deps.clock.now());
  }

  /** An `owner: human` stage. For now it passes at once; Task 7 raises a task ask here instead. */
  private async startHumanStage(ticket: Ticket, run: StageRun, stage: Stage): Promise<void> {
    await this.passRun(ticket, run, stage, 'reported', 'human stage passed without an ask (asks not built yet)', 'daemon');
  }

  /**
   * The agent reported pass. Without a check the report passes the stage. With one the run waits
   * in `checking` for its check (see `considerCheck`). Task 7 raises the `gate: human` ask here.
   */
  private async afterReportedPass(ticket: Ticket, run: StageRun, stage: Stage, summary: string, actor: Actor): Promise<void> {
    if (!stage.check) return this.passRun(ticket, run, stage, 'reported', summary, actor);
    const { repo, clock } = this.deps;
    repo.updateRun(run.id, { state: 'checking', summary });
    this.checkWaits.set(run.id, clock.now());
    const panes = await this.panes(ticket.key);
    await this.considerCheck(ticket, repo.getRun(run.id)!, stage, panes ? panes.get(run.paneId!) : 'working');
  }

  /**
   * Starts the check of a `checking` run once herdr no longer shows its agent as working (status
   * 'working' also stands for herdr being unreadable), or after CHECK_WAIT_MS regardless, since
   * herdr's state is only a hint. One check per run at a time; the commands run outside the queue.
   * A check whose repos were all pruned has nothing to run: the stage passes as reported.
   */
  private async considerCheck(ticket: Ticket, run: StageRun, stage: Stage, status: AgentStatus | undefined): Promise<void> {
    const { repo, clock, runCheck } = this.deps;
    if (this.checks.has(run.id)) return;
    const steps = checkSteps(repo, ticket, stage);
    if (!steps.length) {
      repo.log({ ticket: ticket.key, actor: 'daemon', action: 'check.skip', reason: 'no worktree for any checked repo' });
      this.checkWaits.delete(run.id);
      return this.passRun(ticket, run, stage, 'reported', run.summary ?? '', `persona:${run.persona}`);
    }
    const since = this.checkWaits.get(run.id) ?? clock.now();
    this.checkWaits.set(run.id, since);
    if (status === 'working') {
      if (clock.now() - since < CHECK_WAIT_MS) return;
      repo.log({ ticket: ticket.key, actor: 'daemon', action: 'check.forced', reason: `agent still shown working after ${CHECK_WAIT_MS / 1000} s` });
    }
    const job = runCheckSteps(runCheck, steps, stage.timeoutMin * 60_000)
      .then(outcome => this.enqueue(() => this.applyCheck(run.id, run.round, outcome)))
      .catch(e => console.error('drover: applying a check failed:', e));
    this.checks.set(run.id, { round: run.round, job });
  }

  /**
   * A finished check of `round`, applied inside the queue; it frees the run's check slot either way.
   * Discarded when the run is no longer `checking` in that round or the ticket no longer active; the
   * next review starts a fresh check if one is still wanted. If applying throws, the run fails.
   */
  private async applyCheck(runId: number, round: number, outcome: CheckOutcome): Promise<void> {
    const { repo } = this.deps;
    this.checks.delete(runId);
    this.checkWaits.delete(runId);
    const run = repo.getRun(runId)!;
    const ticket = this.ticket(run.ticket);
    if (run.state !== 'checking' || run.round !== round || ticket.state !== 'active') {
      const reason = `check of run ${run.id} round ${round}: run is ${run.state} in round ${run.round}, ticket is ${ticket.state}`;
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
   * All pass: the stage passes as verified. A failure with the same repo and output as the last
   * round stops for no progress; at `maxAttempts` it stops for rounds; otherwise the output goes to
   * the same pane and a new round starts.
   */
  private async checkOutcome(ticket: Ticket, run: StageRun, outcome: CheckOutcome): Promise<void> {
    const { repo, herdr, clock } = this.deps;
    const stage = this.stage(ticket, run.stageId);
    for (const wt of repo.worktreesFor(ticket.key)) if (outcome.setUp.includes(wt.repo)) repo.upsertWorktree({ ...wt, setupDone: true });
    for (const name of outcome.passed) repo.log({ ticket: ticket.key, actor: 'daemon', action: 'check.pass', reason: name });
    const { failure } = outcome;
    if (!failure) return this.passRun(ticket, run, stage, 'verified', run.summary ?? '', `persona:${run.persona}`);
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'check.fail', reason: failure.repo });
    const output = `${failure.repo}\n${normalise(failure.output)}`;
    repo.updateRun(run.id, { lastOutput: output });
    if (output === run.lastOutput) return this.stopStage(ticket, run, stage, 'no progress', failure.output);
    if (run.round >= stage.maxAttempts) return this.stopStage(ticket, run, stage, 'rounds used up', failure.output);
    repo.updateRun(run.id, { round: run.round + 1, state: 'working' });
    this.timers.start(run.id, clock.now(), failure.output);
    try {
      await herdr.prompt(run.paneId!, `The check failed in ${failure.repo}:\n${failure.output}\nFix it, then run drover done again.`);
    } catch (e) {
      this.failRun(ticket, run, e);
    }
  }

  /** The run stays `working` with its pane open; the human chooses what follows (Task 7). */
  private stopStage(ticket: Ticket, run: StageRun, stage: Stage, cause: string, body: string): void {
    const { repo } = this.deps;
    this.timers.drop(run.id);
    repo.updateRun(run.id, { state: 'working' });
    repo.updateTicket(ticket.key, { state: 'waiting_human' });
    repo.insertAsk({
      ticket: ticket.key, runId: run.id, type: 'choice', title: `${stage.id} stopped: ${cause}`, body,
      options: ['more rounds', 'take over', 'cancel'],
    });
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'stage.stop', reason: cause });
  }

  /**
   * One herdr snapshot against every live run of an active ticket: waiting checks may start, working
   * runs' timers fire. Without a snapshot only the forced start of a waiting check can happen.
   */
  private async review(): Promise<void> {
    const { repo, clock } = this.deps;
    const panes = await this.panes(null);
    for (const run of repo.liveRuns()) {
      try {
        const ticket = this.ticket(run.ticket);
        if (ticket.state !== 'active' || !run.paneId) continue;
        const stage = this.stage(ticket, run.stageId);
        const status = panes?.get(run.paneId);
        if (run.state === 'checking') {
          await this.considerCheck(ticket, run, stage, panes ? status : 'working');
        } else if (run.state === 'working' && panes) {
          const verdict = this.timers.observe(run.id, status, clock.now(), stage.timeoutMin * 60_000);
          if (verdict === 'nudge') await this.nudge(ticket, run);
          if (verdict === 'stop') this.stopStage(ticket, run, stage, 'timed out', this.timers.feedback(run.id) ?? run.lastOutput ?? '');
        }
      } catch (e) {
        // One broken ticket must not stop the timers and checks of the others.
        repo.log({ ticket: run.ticket, actor: 'daemon', action: 'review.error', reason: message(e) });
      }
    }
  }

  private async nudge(ticket: Ticket, run: StageRun): Promise<void> {
    const n = this.timers.minutes(run.id, this.deps.clock.now());
    try {
      await this.deps.herdr.prompt(run.paneId!,
        `You have been working for ${n} minutes. If you are finished, run drover done. If you are stuck, run drover ask.`);
    } catch (e) {
      return this.failRun(ticket, run, e);
    }
    this.deps.repo.log({ ticket: ticket.key, actor: 'daemon', action: 'stage.nudge', reason: `${n} minutes into round ${run.round}` });
  }

  /** Pane statuses by pane id, or null when herdr cannot be read (logged; the caller retries on the next tick). */
  private async panes(ticketKey: string | null): Promise<Map<string, AgentStatus> | null> {
    try {
      return new Map((await this.deps.herdr.snapshot()).map(p => [p.paneId, p.status]));
    } catch (e) {
      this.deps.repo.log({ ticket: ticketKey, actor: 'daemon', action: 'herdr.error', reason: `snapshot: ${message(e)}` });
      return null;
    }
  }

  private failRun(ticket: Ticket, run: StageRun, e: unknown): void {
    const { repo, clock } = this.deps;
    this.timers.drop(run.id);
    repo.updateRun(run.id, { state: 'failed', endedAt: clock.now() });
    repo.updateTicket(ticket.key, { state: 'failed' });
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'stage.fail', reason: message(e) });
  }

  /** Records the pass first; closing the pane and pruning are best-effort and never stop the advance. */
  private async passRun(ticket: Ticket, run: StageRun, stage: Stage, proof: Proof, summary: string, actor: Actor): Promise<void> {
    const { repo, herdr, clock } = this.deps;
    const dir = runDir(ticket.key, run.n, stage.id);
    const intakeRepos = stage.id === 'intake' ? this.intakeRepos(dir) : null; // read first: a bad file changes nothing
    writeResult(dir, { status: 'pass', summary, proof, rounds: run.round });
    this.timers.drop(run.id);
    repo.updateRun(run.id, { state: 'passed', proof, summary, endedAt: clock.now() });
    repo.log({ ticket: ticket.key, actor, action: 'stage.pass', reason: summary });
    if (run.paneId) {
      try {
        await herdr.closePane(run.paneId);
      } catch (e) {
        repo.log({ ticket: ticket.key, actor: 'daemon', action: 'herdr.error', reason: `close pane ${run.paneId}: ${message(e)}` });
      }
    }
    if (intakeRepos) await pruneWorktrees(this.deps, ticket, intakeRepos);
    await this.advance(ticket, stage);
  }

  /** The pane stays open for inspection; the ticket goes to `onReject` (default: this stage). */
  private async rejectRun(ticket: Ticket, run: StageRun, stage: Stage, summary: string, actor: Actor): Promise<void> {
    const { repo, clock } = this.deps;
    writeResult(runDir(ticket.key, run.n, stage.id), { status: 'reject', summary, proof: null, rounds: run.round });
    this.timers.drop(run.id);
    repo.updateRun(run.id, { state: 'rejected', summary, endedAt: clock.now() });
    repo.log({ ticket: ticket.key, actor, action: 'stage.reject', reason: summary });
    await this.startStage(ticket, this.stage(ticket, stage.onReject ?? stage.id), summary);
  }

  private async advance(ticket: Ticket, stage: Stage): Promise<void> {
    const stages = ticket.config!.stages;
    const next = stages[stages.findIndex(s => s.id === stage.id) + 1];
    if (next) return this.startStage(ticket, next);
    this.deps.repo.updateTicket(ticket.key, { state: 'done' });
    this.deps.repo.log({ ticket: ticket.key, actor: 'daemon', action: 'ticket.done' });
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

  private intakeRepos(dir: string): string[] | null {
    try {
      return readRepos(dir);
    } catch (e) {
      throw new EngineError('bad_repos_file', message(e));
    }
  }
}
