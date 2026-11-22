import { goalOk, loadProject, SEAT_AGENTS } from '../config/project';
import { READ_ONLY } from '../config/persona';
import { widenProblem, writeApproved } from '../policy/scope';
import type { Repo } from '../store/repo';
import type { ProjectConfig, Stage, Ticket } from '../types';
import { openTicket } from './commands';
import type { Core } from './core';
import { EngineError } from './errors';

/*
 * `drover loop` (spec section 10, "Loops", "One-off"): a bounded loop the human starts from the command line, as a ticket of kind `loop`
 * whose config is the project's with one stage, `loop`, on one repo. Rounds, no progress, the timeout, the budget, the fence, ask-first
 * and the stopped-stage ask are that stage's, as in any ticket. It has no `pr` stage: nothing is pushed. When it passes the ticket is
 * done and a note names the branch (control.ts `finishTicket`).
 */

export interface LoopInput { goal: string; until?: string; judge?: string; persona: string; repo: string; project?: string; paths?: string[]; rounds?: number; dry?: boolean }

export const LOOP_ROUNDS = 10;
export const MAX_LOOP_ROUNDS = 50;
/** The stage's prompt, kept as `config.prompts['@loop']`. The goal is in the ticket, which the agent reads: it is never typed. */
export const LOOP_PROMPT = 'Work towards the goal in the ticket. When you believe it holds, report done; drover then checks it, and tells you what is still wrong.';

const MAX_UNTIL = 1000;
const MAX_PATHS = 500; // as a scope's fence (policy/scope.ts)

/** The project's config with one flow of one stage, `loop`, on the one repo; `i` has passed `loopPlan`. */
export function loopConfig(config: ProjectConfig, i: LoopInput): ProjectConfig {
  const stages: Stage[] = [{
    id: 'loop', owner: i.persona, prompt: '@loop', check: i.until ? { [i.repo]: i.until } : undefined,
    goal: i.judge ? i.goal : undefined, judge: i.judge, maxAttempts: i.rounds ?? LOOP_ROUNDS, timeoutMin: 60,
    selfAudit: config.personas[i.persona]!.can.includes('edit_code'), // as a stage of the project that does not say (config/project.ts)
  }];
  return {
    ...config, repos: { [i.repo]: config.repos[i.repo]! }, stages, flows: { loop: stages }, defaultFlow: 'loop', review: undefined,
    prompts: { ...config.prompts, '@loop': LOOP_PROMPT },
  };
}

/**
 * The project a loop of `i` runs in and the config it takes, or the refusal (`bad_loop`). Nothing is written: the daemon asks it once
 * outside the engine's queue, for the preflight, and `startLoop` again inside it.
 */
export function loopPlan(repo: Pick<Repo, 'listProjects' | 'getProject'>, i: LoopInput): { project: string; config: ProjectConfig } {
  const refuse = (why: string): never => { throw new EngineError('bad_loop', why); };
  if (i.until === undefined && i.judge === undefined) refuse('a loop needs --until or --judge');
  if (!goalOk(i.goal)) refuse('the goal must be 1 to 4000 characters with no control character other than a line feed');
  if (i.until !== undefined && (i.until === '' || i.until.length > MAX_UNTIL || /\p{Cc}/u.test(i.until))) refuse(`--until must be a command of 1 to ${MAX_UNTIL} characters with no control character`);
  if (i.rounds !== undefined && !(Number.isInteger(i.rounds) && i.rounds >= 1 && i.rounds <= MAX_LOOP_ROUNDS)) refuse(`--rounds must be a whole number from 1 to ${MAX_LOOP_ROUNDS}`);
  if (i.paths !== undefined) {
    if (i.paths.length < 1 || i.paths.length > MAX_PATHS) refuse(`--paths must name 1 to ${MAX_PATHS} paths`);
    for (const path of i.paths) {
      const problem = widenProblem({ path });
      if (problem) refuse(`--paths: ${problem}`);
    }
  }
  const named = i.project === undefined ? repo.listProjects() : [repo.getProject(i.project) ?? refuse(`unknown project: ${i.project}`)];
  const having = named.map(p => loadProject(p.path)).filter(c => Object.hasOwn(c.repos, i.repo));
  if (!having.length) refuse(i.project === undefined ? `no project has a repo ${i.repo}` : `project ${i.project} has no repo ${i.repo}`);
  if (having.length > 1) refuse(`repo ${i.repo} is in projects ${having.map(c => c.name).join(', ')}: name one with --project`);
  const config = having[0]!;
  const persona = (name: string) => (Object.hasOwn(config.personas, name) ? config.personas[name]! : undefined);
  if (!persona(i.persona)) refuse(`unknown persona ${i.persona}`);
  if (i.judge !== undefined) {
    // The rules of a stage's judge (config/project.ts): it reads and nothing else, as an agent drover can hold to a directory of its own.
    const judge = persona(i.judge) ?? refuse(`unknown judge persona ${i.judge}`);
    if (judge.can.some(c => !READ_ONLY.includes(c))) refuse(`judge: persona ${i.judge} may hold only ${READ_ONLY.join(', ')}`);
    if (!SEAT_AGENTS.includes(judge.agent)) refuse(`judge: persona ${i.judge} runs ${judge.agent}, which drover cannot hold to its own directory; use claude, codex or fake`);
  }
  return { project: config.name, config: loopConfig(config, i) };
}

/**
 * Starts a loop: ticket `LOOP-<n>`, titled with the goal's first line, the goal in its `ticket.md`, fenced to its repo or to `paths`
 * with no important change approved. Refused (`bad_loop`, or by `vet`) before anything is written. The number comes from a counter of
 * the whole store, which moves on before the ticket is made: a key the human already used is refused by name (`duplicate_ticket`) and
 * the next loop gets the next number.
 */
export async function startLoop(core: Core, i: LoopInput, vet?: (config: ProjectConfig) => Promise<void>): Promise<Ticket> {
  const { repo } = core.deps;
  const { project, config } = loopPlan(repo, i);
  await vet?.(config);
  const n = Number(repo.getMeta('loop_seq') ?? 0) + 1;
  repo.setMeta('loop_seq', String(n));
  const title = [...i.goal.split('\n')[0]!].slice(0, 80).join('');
  const ticket = await openTicket(core, { key: `LOOP-${n}`, project, title, body: i.goal, kind: 'loop', config, dry: i.dry ?? false });
  writeApproved(ticket.key, { fence: { [i.repo]: i.paths ?? ['.'] }, important: [], widened: {}, declared: true });
  return ticket;
}
