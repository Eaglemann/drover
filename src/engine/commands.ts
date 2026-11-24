import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ctlDir } from '../agents/channel';
import { ticketDir } from '../paths';
import type { Repo } from '../store/repo';
import type { Persona, ProjectConfig, Stage, StageRun, Ticket, TicketKind } from '../types';
import { CHECK_PGID, type CheckRunner } from './check';
import { endRun } from './control';
import type { Core } from './core';
import { EngineError } from './errors';
import { createTicketFolder, note, ownDir, validKey } from './folder';
import { type CheckOutcome, type CheckStep, runCheckSteps, setupSteps } from './loop';
import { rulesSetUp } from './rules';
import { notReconciled } from './recovery'; // a cycle (recovery.ts reaches this file through control.ts): used only when called
import { park } from './schedule';

/*
 * The project's commands, a stage's `setup` and its `check`, run outside the engine's queue: what
 * they find is applied by a queued operation. A run has at most one of them in flight.
 */

/** Work in flight outside the queue: what it finds, and a way to end it now. */
export interface Job<T> { outcome: Promise<T>; kill(): void }

/** The commands in flight, by run id; each entry is dropped when its outcome is applied. */
export class InFlight {
  private runs = new Map<number, { job: Promise<void>; kill(): void }>();

  constructor(private runCheck: CheckRunner, private enqueue: (op: () => Promise<void>) => Promise<void>) {}

  /** Runs `steps` for the run; `apply` gets the outcome in the queue, null when it was killed. `look`: see `runCheckSteps`. */
  start(runId: number, steps: CheckStep[], timeoutMs: number, apply: (outcome: CheckOutcome | null) => Promise<void>, look?: Parameters<typeof runCheckSteps>[4]): void {
    const pgidFile = join(ctlDir(runId), CHECK_PGID); // where no agent can name a process group to kill
    this.startJob(runId, runCheckSteps(this.runCheck, steps, timeoutMs, pgidFile, look), apply);
  }

  /** `start` for any work done outside the queue (the git work of stage-diff.ts): `running.outcome` must not reject. */
  startJob<T>(runId: number, running: Job<T>, apply: (outcome: T | null) => Promise<void>): void {
    let killed = false;
    const job = running.outcome
      .then(outcome => this.enqueue(() => {
        this.runs.delete(runId);
        return apply(killed ? null : outcome);
      }))
      .catch(e => console.error('drover: applying a check failed:', e));
    const kill = () => {
      killed = true;
      running.kill();
    };
    this.runs.set(runId, { job, kill });
  }

  has(runId: number): boolean {
    return this.runs.has(runId);
  }

  /** Kills the run's command; its outcome will be discarded. */
  kill(runId: number): void {
    this.runs.get(runId)?.kill();
  }

  killAll(): void {
    for (const r of this.runs.values()) r.kill();
  }

  /** What is in flight, settled once applied. */
  jobs(): Promise<void>[] {
    return [...this.runs.values()].map(r => r.job);
  }
}

/**
 * A worktree of the ticket is no longer a real folder at its recorded path (a link, a file, or
 * nothing: under some sandboxes an agent can replace a root it may write). The daemon runs nothing
 * there, no check, setup, git or commit; the run ends as one whose pane vanished, and the ticket
 * fails with the reason, which its ask shows the human.
 */
export function rootGone(core: Core, ticket: Ticket, run: StageRun, name: string): void {
  const wt = core.deps.repo.worktreesFor(ticket.key).find(w => w.repo === name);
  const why = `the worktree for ${name}${wt ? ` at ${wt.path}` : ''} is no longer a folder of its own (it is a link, a file, or gone): nothing was run there`;
  endRun(core, run, why);
  core.failTicket(core.ticket(ticket.key), why);
}

/** The setup steps due before the stage's agent starts: when its persona edits code or the stage has a check. */
export function setupBefore(repo: Repo, ticket: Ticket, stage: Stage, persona: Persona): CheckStep[] {
  return stage.check || persona.can.includes('edit_code') ? setupSteps(repo, ticket) : [];
}

/**
 * A finished setup, applied inside the queue; its run stayed `starting` meanwhile. Discarded when it
 * was killed (`outcome` null) or its run or ticket moved on. Otherwise the worktrees set up are marked
 * and the agent starts (`launch`), or at a failure the ticket fails with the output in a note.
 * Whatever throws goes to `failed`.
 */
export async function applySetup(
  core: Core, runId: number, outcome: CheckOutcome | null,
  launch: (ticket: Ticket, run: StageRun) => Promise<void>, failed: (ticket: Ticket, run: StageRun, e: unknown) => Promise<void>,
): Promise<void> {
  const { repo } = core.deps;
  const run = repo.getRun(runId)!;
  const ticket = core.ticket(run.ticket);
  if (!outcome || run.state !== 'starting' || ticket.state !== 'active') {
    const reason = `setup of run ${run.id}${outcome ? '' : ' (killed)'}: run is ${run.state}, ticket is ${ticket.state}`;
    return repo.log({ ticket: ticket.key, actor: 'daemon', action: 'setup.discard', reason });
  }
  if (outcome.gone !== undefined) return rootGone(core, ticket, run, outcome.gone);
  try {
    for (const wt of repo.worktreesFor(ticket.key)) if (outcome.passed.includes(wt.repo)) repo.upsertWorktree({ ...wt, setupDone: true });
    rulesSetUp(core, ticket, outcome.passed); // the linter programs setup brought (rules.ts)
    const { failure } = outcome;
    if (!failure) return await launch(ticket, run);
    const file = note(ticket.key, run.n, 'setup-output', failure.output);
    core.failTicket(ticket, `setup failed in ${failure.repo}; its output is in ${file}`, run);
  } catch (e) {
    await failed(ticket, run, e);
  }
}

/**
 * The one way to create a ticket that already has its config (a one-off loop, a review): added and started in one step, as the human's
 * act, and waiting for a slot like any other. Refused, as starting any ticket is, while the engine has not read herdr. A key that is
 * invalid or exists (also in another case: `keyTaken`) is refused, the second by name; `vet` may then refuse the config, by throwing; nothing is written before both.
 * `fill` writes what the ticket's folder must hold before the ticket can run (a loop's scope): when it throws, the folder is removed and
 * there is no ticket. A folder that is there for a key no ticket has is what a daemon that died between the folder and the row left: it
 * is removed first, when it is a folder of its own in drover's tickets directory (not a link, not a file), so the key is not lost for good.
 */
/** The key of a ticket that is `key` in any case, when there is one: on a volume that folds case the two would share one folder. */
export const keyTaken = (repo: Repo, key: string): string | undefined => repo.ticketRows().find(t => t.key.toLowerCase() === key.toLowerCase())?.key;

export async function openTicket(core: Core, o: {
  key: string; project: string; title: string; body: string; kind: TicketKind; config: ProjectConfig; dry: boolean;
  vet?: (config: ProjectConfig) => void | Promise<void>; fill?: (key: string) => void;
}): Promise<Ticket> {
  const { repo } = core.deps;
  if (notReconciled(core)) throw new EngineError('bad_state', 'drover has not finished starting; herdr could not be read yet');
  if (!validKey(o.key)) throw new EngineError('invalid_key', `invalid ticket key: ${o.key}`);
  if (repo.getTicket(o.key)) throw new EngineError('duplicate_ticket', `ticket ${o.key} already exists`);
  const folded = keyTaken(repo, o.key); // one folder on a volume that folds case
  if (folded !== undefined) throw new EngineError('duplicate_ticket', `a ticket whose key differs only by case exists: ${folded}`);
  await o.vet?.(o.config);
  if (ownDir(ticketDir(o.key))) rmSync(ticketDir(o.key), { recursive: true });
  createTicketFolder(o.key, o.title, o.body);
  try {
    o.fill?.(o.key);
  } catch (e) {
    rmSync(ticketDir(o.key), { recursive: true, force: true });
    throw e;
  }
  repo.insertTicket({
    key: o.key, project: o.project, title: o.title, state: 'new', stageId: null, dry: o.dry, config: o.config,
    queuedSeq: null, budgetGrants: 0, auto: null, takenOver: false, kind: o.kind, flow: null,
  });
  repo.log({ ticket: o.key, actor: 'human', action: 'ticket.add' });
  repo.log({ ticket: o.key, actor: 'human', action: 'ticket.start' });
  park(repo, o.key);
  return core.ticket(o.key);
}

/** The flow a ticket takes: `name`, or the project's default flow when none is given. A name the project does not have is refused with the names it has. */
export function chosenFlow(config: ProjectConfig, name: string | null | undefined): string {
  const flow = name ?? config.defaultFlow;
  if (!Object.hasOwn(config.flows, flow)) throw new EngineError('unknown_flow', `unknown flow ${flow}; flows: ${Object.keys(config.flows).join(', ')}`);
  return flow;
}
