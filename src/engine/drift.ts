/**
 * `drover drift <project>` (addendum section 9.1): a read-only report of where a project's architecture documents and its code differ, as
 * a ticket of kind `drift` whose config the daemon makes (`driftPlan`): the project's, on the repos that have such a document, with two
 * stages. `drift`: a reader persona, started in its run directory with `read_code` alone whatever its file says, writes `drift.md` there.
 * `read`: the human gets the report as a task. It has no `pr`, `watch` or `remember` stage, no `setup`, no check and no vault: nothing is
 * edited, committed, pushed or written to the vault, and a change found in a worktree after the stage is held by the diff check.
 *
 * The report is an agent's text: it is kept as read when the agent reports (`keepDrift`), shown cleaned, never typed, and nothing of it
 * is read as an instruction. Whether a difference is real is the human's to judge.
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { plain } from '../cli/format';
import { loadProject, SEAT_AGENTS } from '../config/project';
import { ticketDir } from '../paths';
import type { Repo } from '../store/repo';
import type { ProjectConfig, Stage, StageRun, Ticket } from '../types';
import { keyTaken, openTicket } from './commands'; // a cycle (control.ts and asks.ts use this file): each uses the other's functions only when called
import type { Core } from './core';
import { EngineError } from './errors';
import { keepFile, ownDir, readKept, readRegular, runPath } from './folder';
import { knownTrees, requireSafeRepos } from './repo-config';

export const DRIFT_MAX = 256 * 1024;
/** Where the snapshot keeps `DRIFT_PROMPT`: no file of a project is kept under an absolute path (as `LOOP_KEY`, oneoff.ts). */
export const DRIFT_KEY = '/@drift';
/** The stage's prompt: fixed text, the only text of a drift report that is typed. */
export const DRIFT_PROMPT = 'Compare this project\'s architecture documents with its code, and report only where they differ. In each repo the documents are ARCHITECTURE.md at its top and every file under docs/decisions/. Read each one, then the code it speaks about. Write drift.md in the run directory: one heading per document you read ("## <repo>: <path>"), and under it one bullet per difference: what the document says, what the code does, and where the code shows it ("<repo>:<file>:<line>"). Under a document that still matches the code write the one line "No drift detected". Report nothing that agrees, give no advice, and change no file but drift.md.';
export const BAD_DRIFT = 'drift.md in the run directory must be a regular file of 1 byte to 256 KiB';
export const NOTHING = (project: string): string =>
  `no repo of ${project} has an ARCHITECTURE.md or a docs/decisions folder, so there is nothing to compare; drover project onboard ${project} --repo <repo> has one written`;
const DRIFT_BODY = 'Compare ARCHITECTURE.md and the decision records of each repo with its code, and report where they differ.';
const NO_REPORT = '(no report was written)';
const TASK_MAX = 64 * 1024; // of the report, in the task the human reads

export interface DriftInput { project: string; repo?: string; persona?: string; dry?: boolean }

/** Whether the repo's main checkout has a regular file `ARCHITECTURE.md` at its top or a folder `docs/decisions` in a folder `docs`; a link is neither (`docs` itself included), and what cannot be looked at is none. */
function documented(main: string): boolean {
  try {
    return lstatSync(join(main, 'ARCHITECTURE.md'), { throwIfNoEntry: false })?.isFile() === true
      || (lstatSync(join(main, 'docs'), { throwIfNoEntry: false })?.isDirectory() === true && lstatSync(join(main, 'docs', 'decisions'), { throwIfNoEntry: false })?.isDirectory() === true);
  } catch {
    return false;
  }
}

/**
 * The config a drift report of `i` takes and the repos it reads, or the refusal. Nothing is written: the daemon asks it once outside the
 * engine's queue, for the preflight, and `startDrift` again inside it. The repos: those of the project that have a document (`documented`),
 * or the one `i.repo` names. Every persona holds `read_code` alone; the reader must be an agent drover can hold to a directory of its own.
 */
export function driftPlan(repo: Pick<Repo, 'getProject'>, i: DriftInput): { config: ProjectConfig; repos: string[] } {
  const project = repo.getProject(i.project);
  if (!project) throw new EngineError('unknown_project', `unknown project: ${i.project}`);
  const config = loadProject(project.path);
  if (i.repo !== undefined && !Object.hasOwn(config.repos, i.repo)) throw new EngineError('unknown_repo', `unknown repo ${i.repo}; repos: ${Object.keys(config.repos).join(', ')}`);
  const owner = i.persona ?? 'standards';
  if (!Object.hasOwn(config.personas, owner)) throw new EngineError('unknown_persona', `unknown persona ${owner}`);
  const { agent } = config.personas[owner]!;
  if (!SEAT_AGENTS.includes(agent)) throw new EngineError('bad_persona', `persona ${owner} runs ${agent}, which drover cannot hold to its own directory; use claude, codex or fake`);
  const repos = Object.keys(config.repos).filter(name => (i.repo === undefined || name === i.repo) && documented(config.repos[name]!));
  if (!repos.length) {
    throw new EngineError('nothing_to_compare', i.repo === undefined ? NOTHING(i.project)
      : `repo ${i.repo} has neither an ARCHITECTURE.md nor a docs/decisions folder, so there is nothing to compare; drover project onboard ${i.project} --repo ${i.repo} has one written`);
  }
  const stages: Stage[] = [
    { id: 'drift', owner, prompt: DRIFT_KEY, maxAttempts: 1, timeoutMin: 60, selfAudit: false },
    { id: 'read', owner: 'human', maxAttempts: 1, timeoutMin: 60, selfAudit: false },
  ];
  return {
    repos,
    config: {
      ...config, repos: Object.fromEntries(repos.map(name => [name, config.repos[name]!])), branch: 'drover/drift/{key}', setup: undefined, review: undefined, vault: undefined,
      stages, flows: { drift: stages }, defaultFlow: 'drift', prompts: { ...config.prompts, [DRIFT_KEY]: DRIFT_PROMPT },
      personas: Object.fromEntries(Object.entries(config.personas).map(([name, p]) => [name, { ...p, can: ['read_code'] }])),
    },
  };
}

/**
 * Starts a drift report: ticket `DRIFT-<n>`, the first number from 1 that no ticket has in any case, made and started in one step (`openTicket`).
 * Refused by `driftPlan`, by `vet` or for a repo whose git config is not safe, before anything is written.
 */
export async function startDrift(core: Core, i: DriftInput, vet?: (config: ProjectConfig) => Promise<void>): Promise<Ticket> {
  const { repo, git } = core.deps;
  const { config } = driftPlan(repo, i);
  await vet?.(config);
  await requireSafeRepos(git, config, knownTrees(repo, config));
  let n = 1;
  while (keyTaken(repo, `DRIFT-${n}`) !== undefined) n++; // also a number a ticket of the human's holds in another case
  return openTicket(core, { key: `DRIFT-${n}`, project: i.project, title: `Drift report: ${i.project}`, body: DRIFT_BODY, kind: 'drift', config, dry: i.dry ?? false });
}

const kept = (ticket: Ticket): string => join(ticketDir(ticket.key), 'drift.md');

/**
 * The agent of a drift ticket's `drift` run reported a pass (control.ts `vetReport`): its `drift.md` is read from the run's own directory,
 * as a regular file of 1 byte to 256 KiB (the refusal is a fixed text), and kept where no agent can write. What the human is shown is that copy.
 */
export function keepDrift(ticket: Ticket, run: StageRun): void {
  const dir = runPath(ticket.key, run.n, run.stageId);
  const text = ownDir(dir) ? readRegular(join(dir, 'drift.md'), DRIFT_MAX) : null;
  if (text === null || text === '') throw new EngineError('bad_drift', BAD_DRIFT);
  keepFile(kept(ticket), text);
}

/**
 * A drift ticket's `read` stage (asks.ts `startHumanStage`): the kept report as the task, each line cleaned, cut at 64 KiB with the path of
 * the whole. The kept file is the latest report's, whatever became of its run: it is shown only when the ticket's last `drift` run passed.
 * The cut never ends on half a character (a high surrogate without its low one), and its note is on a line of its own.
 */
export function driftTask(repo: Pick<Repo, 'runsFor'>, ticket: Ticket): { title: string; body: string } {
  const passed = repo.runsFor(ticket.key).findLast(r => r.stageId === 'drift')?.state === 'passed';
  const text = ((passed ? readKept(kept(ticket)) : undefined) ?? NO_REPORT).trimEnd().split('\n').map(plain).join('\n');
  const body = text.length > TASK_MAX ? `${text.slice(0, TASK_MAX).replace(/[\uD800-\uDBFF]$/, '')}\n(cut: the whole report is in ${kept(ticket)})` : text;
  return { title: `Drift report: ${ticket.project}`, body };
}
