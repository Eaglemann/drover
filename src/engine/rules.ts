/**
 * Machine rules (spec section 12, "Architecture drift", layer 3): when a repo holds a rule file of a
 * dependency linter drover knows, the daemon runs that linter itself after every stage whose persona
 * holds `edit_code`, as a second check: once the stage's diff was read and accepted, before its panel,
 * its judge's verdict and its gate (`rulesHold`, from stage-diff.ts `applyDiff`).
 *
 * The linter is the repo's own program (`node_modules/.bin/depcruise`, a venv's `lint-imports`) and
 * runs exactly as a stage's `check` does, through the same runner (`Core.startCheck`): `sh -c`, as
 * the daemon's user, in no sandbox, on code an agent wrote, with the reduced environment, in a process
 * group of its own that is killed at the time limit, its last 64 KiB of output kept. The command is
 * built here from fixed parts, each quoted (`ruleCommand`): no script of the repo names it and nothing
 * an agent wrote is read by the shell. It starts only under a check's conditions: the worktrees' `.git`
 * pointers are as drover made them, the repo's git config, read anew in the worktree, is safe, and the
 * rule file is the one the ticket started with or a change of it a human approved. `drift.linters:
 * false` in the project switches it off.
 *
 * What became of it is kept per run where no agent can write (`rulesFile`), said at any gate
 * (`rulesLine`) and in the evidence file (`ruleWords`). A linter that fails is a failed round like a
 * failed check: its output goes to a note the agent is given by path, never typed. A rule file with
 * no linter installed is not run and is no failure. No result changes a proof level.
 */
import { lstatSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { cliPath, quote } from '../agents/channel';
import { ticketDir } from '../paths';
import { readApproved } from '../policy/scope';
import type { Stage, StageRun, Ticket } from '../types';
import { rootGone } from './commands';
import type { Core } from './core';
import { keepFile, readKept, runPath } from './folder';
import type { Checkout } from './git';
import { editsCode } from './kept';
import type { CheckOutcome, CheckStep } from './loop';
import { firstBase } from './panel';
import { knownTrees, unsafeConfig } from './repo-config';
import { failedRound, stopStage } from './rounds';
import { checkedTrees, diffCheck, judged, runTrees } from './stage-diff';
import { orderedWorktrees, pointerChanged } from './worktrees';

export interface Linter { name: 'dependency-cruiser' | 'import-linter'; files: string[]; bins: string[]; args(file: string, target: string): string[] }

/** The linters drover knows, in the order they are looked for: the rule files at a repo's top, the programs in its worktree, the arguments. */
export const LINTERS: Linter[] = [
  {
    name: 'dependency-cruiser', files: ['.dependency-cruiser.js', '.dependency-cruiser.cjs', '.dependency-cruiser.mjs', '.dependency-cruiser.json'],
    bins: ['node_modules/.bin/depcruise'], args: (file, target) => ['--config', file, '--output-type', 'err', target],
  },
  { name: 'import-linter', files: ['.importlinter'], bins: ['.venv/bin/lint-imports', 'venv/bin/lint-imports'], args: file => ['--config', file] },
];
export const RULES_LIMIT_MS = 10 * 60_000;
export type RuleOutcome = 'passed' | 'failed' | 'not installed' | 'switched off' | 'rule file changed without approval' | 'unsafe git config';
export interface RuleResult { repo: string; linter: Linter['name']; file: string; outcome: RuleOutcome }

export const RULES_FAILED = (repo: string, linter: string, file: string, cli: string): string =>
  `The architecture rules failed in ${repo} (${linter}). The linter's output is in ${file}. Change the code so that it keeps the rules. A change to the rule file or to ARCHITECTURE.md needs a human's approval first: raise it with ${cli} ask --type approve. Then run ${cli} done again.`;
export const RULES_MOVED = 'the worktree changed while its architecture rules ran';
export const NOT_REGULAR = 'the rule file is not a regular file';

/**
 * What is kept of a run's linters. `trees`: the trees they ran on (`checkedTrees`), or, when none was run, the judged ones.
 * `moved`: the round in which the linters last ran on other trees than the judged ones and were due again (`applyRules`).
 */
interface Kept { trees: string; results: RuleResult[]; moved?: number }

const STEP = '@rules:'; // a linter's step is named `@rules:<repo>`: no repo of a project has such a name
const GIT_MS = 5000; // each git call here runs inside the engine's queue

/** The run's record, where no agent can write: in the ticket folder under the run directory's name. */
export const rulesFile = (ticket: Ticket, run: StageRun): string => join(ticketDir(ticket.key), 'rules', `${basename(runPath(ticket.key, run.n, run.stageId))}.json`);

function readRec(ticket: Ticket, run: StageRun): Kept | null {
  const text = readKept(rulesFile(ticket, run));
  return text === undefined ? null : JSON.parse(text);
}
const keep = (ticket: Ticket, run: StageRun, rec: Kept): void => keepFile(rulesFile(ticket, run), `${JSON.stringify(rec)}\n`);

/** The command line of a linter for `sh -c`: the program and each argument quoted, so the shell reads none of them. */
export const ruleCommand = (bin: string, args: string[]): string => [bin, ...args].map(quote).join(' ');

function runnable(path: string): boolean {
  try {
    const st = statSync(path);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

const WORDS: Record<RuleOutcome, (r: RuleResult) => string> = {
  passed: r => `${r.linter} passed`,
  failed: r => `${r.linter} failed`,
  'not installed': r => `${r.linter} is not installed in the worktree (not run)`,
  'switched off': r => `${r.file} found, not run: drift.linters is false in drover.yaml`,
  'rule file changed without approval': r => `${r.file} found, not run: it was changed in this ticket and that change is not approved`,
  'unsafe git config': r => `${r.file} found, not run: the repo's git config is not safe`,
};

/** Per repo the run's record names, in order: the repo and what became of its linter, in the words a gate and the evidence file use. */
export const ruleWords = (ticket: Ticket, run: StageRun): [repo: string, words: string][] =>
  (readRec(ticket, run)?.results ?? []).map(r => [r.repo, WORDS[r.outcome](r)]);

/** The line any gate shows of the run's linters; null when the run has no record of any. */
export function rulesLine(ticket: Ticket, run: StageRun): string | null {
  const said = ruleWords(ticket, run);
  return said.length ? `Architecture rules: ${said.map(([repo, words]) => `${repo}: ${words}`).join('; ')}` : null;
}

/**
 * The run's diff was read and accepted: its repos' linters, when it has any to run. True when the run
 * was handed to a linter job, sent back or stopped (the caller returns); false when nothing applies
 * or the rules passed for exactly the judged trees.
 *
 * It applies to a run whose persona holds `edit_code`, on a ticket or a loop: never on a review of
 * someone else's pull request or a drift report. Per worktree, in config order, the linter is the
 * first of `LINTERS` one of whose rule files the judged tree holds at its top. A record for the judged
 * trees that holds no failure is not run again. Otherwise, per repo with a rule file: nothing is run
 * when the project switched the linters off, when its git config is no longer safe (`unsafeConfig`,
 * read in the worktree), when the rule file differs from where the ticket's work started and that
 * change is not an approved important change, or when the linter is not installed; each is said at
 * the gate and logged (`rules.skip`). A rule file that is no regular file on disk fails the round with
 * nothing run. Before any command is built the worktrees' `.git` pointers are looked at, as before a
 * check: one that changed fails the run.
 */
export async function rulesHold(core: Core, ticket: Ticket, run: StageRun, stage: Stage): Promise<boolean> {
  const { repo, git } = core.deps;
  const trees = judged(ticket, run);
  if (trees === null || !editsCode(ticket, run) || (ticket.kind !== 'ticket' && ticket.kind !== 'loop')) return false;
  const rec = readRec(ticket, run);
  if (rec?.trees === trees && !rec.results.some(r => r.outcome === 'failed')) return false;
  const config = ticket.config!;
  const found: { name: string; path: string; co(): Checkout; tree: string; linter: Linter; file: string; target: string }[] = [];
  for (const wt of orderedWorktrees(repo, ticket)) {
    const tree = runTrees(ticket, run, wt.repo).end;
    const gitDir = tree === null ? null : await git.gitDir(config.repos[wt.repo]!, wt.path);
    const co = (): Checkout => ({ path: wt.path, gitDir: gitDir!, until: Date.now() + GIT_MS });
    const held = gitDir === null ? null : await git.holds(co(), tree!, [...LINTERS.flatMap(l => l.files), 'src']);
    if (held === null) throw new Error(`${wt.repo}: git could not say whether the judged tree holds a rule file`);
    const linter = LINTERS.find(l => l.files.some(f => held.includes(f)));
    if (linter) found.push({ name: wt.repo, path: wt.path, co, tree: tree!, linter, file: linter.files.find(f => held.includes(f))!, target: held.includes('src') ? 'src' : '.' });
  }
  if (!found.length) {
    if (rec) keep(ticket, run, { trees, results: [] }); // the rule file is gone from the judged tree: what was said of it no longer holds
    return false;
  }
  const results: RuleResult[] = [];
  const skip = (f: (typeof found)[number], outcome: RuleOutcome, reason: string): void => {
    results.push({ repo: f.name, linter: f.linter.name, file: f.file, outcome });
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'rules.skip', reason });
  };
  if (!config.drift.linters) {
    for (const f of found) skip(f, 'switched off', `${f.name}: drift.linters is false`);
    keep(ticket, run, { trees, results });
    return false;
  }
  const moved = await pointerChanged(core.deps, ticket); // an agent-made `.git` in a worktree: nothing more runs (worktrees.ts)
  if (moved !== null) {
    core.failRun(ticket, run, new Error(moved));
    return true;
  }
  const approved = readApproved(ticket.key)?.important ?? [];
  const trust = { trusted: config.trustedGitPrograms ?? [], trees: knownTrees(repo, config) };
  const steps: CheckStep[] = [];
  for (const f of found) {
    const unsafe = await unsafeConfig(git, f.name, f.co(), trust);
    if (unsafe !== null) {
      skip(f, 'unsafe git config', unsafe);
      continue;
    }
    const changes = await git.changes(f.co(), firstBase(repo, ticket, f.name), f.tree);
    if (!changes) throw new Error(`${f.name}: git could not say whether the ticket changed the rule file`);
    if (changes.some(c => c.path === f.file) && !approved.some(i => i.approved && i.repo === f.name && i.file === f.file)) {
      skip(f, 'rule file changed without approval', `${f.name}: ${f.file} was changed in this ticket and that change is not approved`);
      continue;
    }
    const result: RuleResult = { repo: f.name, linter: f.linter.name, file: f.file, outcome: 'passed' }; // as it will be said when its step passes
    if (!lstatSync(join(f.path, f.file), { throwIfNoEntry: false })?.isFile()) {
      await failedRules(core, ticket, run, stage, [...results, { ...result, outcome: 'failed' }], result, NOT_REGULAR, trees);
      return true;
    }
    const bin = f.linter.bins.map(b => join(f.path, b)).find(runnable);
    if (bin === undefined) {
      skip(f, 'not installed', `${f.name}: ${f.linter.name} is not installed in the worktree`);
      continue;
    }
    results.push(result);
    steps.push({ repo: `${STEP}${f.name}`, cwd: f.path, command: ruleCommand(bin, f.linter.args(f.file, f.target)), setup: null });
  }
  if (!steps.length) {
    keep(ticket, run, { trees, results });
    return false;
  }
  core.startCheck(run.id, steps, Math.min(RULES_LIMIT_MS, stage.timeoutMin * 60_000), outcome => applyRules(core, run.id, run.round, results, outcome), checkedTrees(core, ticket, run));
  return true;
}

/** The linter of `at` did not hold: the record says so, and the round is a failed round as a failed check's is (rounds.ts), its output in a note. */
function failedRules(core: Core, ticket: Ticket, run: StageRun, stage: Stage, results: RuleResult[], at: RuleResult, output: string, trees: string | null | undefined): Promise<void> {
  keep(ticket, run, { trees: trees ?? '', results });
  core.deps.repo.log({ ticket: ticket.key, actor: 'daemon', action: 'rules.fail', reason: `${at.repo}: ${at.linter}` });
  return failedRound(core, ticket, run, stage, {
    key: `${STEP}${at.repo}`, output, name: 'rules-output', cause: 'rules', trees,
    text: file => RULES_FAILED(at.repo, at.linter, file, cliPath(run.id)),
  });
}

/**
 * A finished linter job of `round`, applied inside the queue and discarded as a check's is (killed, the
 * run no longer `checking` in that round, the ticket no longer active: `rules.discard`). `results`: what
 * `rulesHold` found, each repo that was to be run as `passed`.
 *
 * A step that failed or ran out of time: a failed round (`failedRules`); the repos after it were not run
 * and are not in the record. Every step passed: the record is written for the trees the linters ran on,
 * and the diff is read again; `rulesHold` then finds the record for the trees it judged and the stage
 * goes on. Trees other than the judged ones (the agent wrote on, or the linter itself writes files git
 * does not ignore) have the linters run again, and the second time in a row in one round the stage stops.
 */
async function applyRules(core: Core, runId: number, round: number, results: RuleResult[], outcome: CheckOutcome | null): Promise<void> {
  const { repo } = core.deps;
  const run = repo.getRun(runId)!;
  const ticket = core.ticket(run.ticket);
  if (!outcome || run.state !== 'checking' || run.round !== round || ticket.state !== 'active') {
    const reason = `rules of run ${run.id} round ${round}${outcome ? '' : ' (killed)'}: run is ${run.state} in round ${run.round}, ticket is ${ticket.state}`;
    return repo.log({ ticket: ticket.key, actor: 'daemon', action: 'rules.discard', reason });
  }
  try {
    const stage = core.stage(ticket, run.stageId);
    if (outcome.gone !== undefined) return rootGone(core, ticket, run, outcome.gone.slice(STEP.length));
    const failed = outcome.failure?.repo.slice(STEP.length);
    const said = results.filter(r => r.outcome !== 'passed' || r.repo === failed || outcome.passed.includes(`${STEP}${r.repo}`))
      .map(r => (r.repo === failed ? { ...r, outcome: 'failed' as const } : r));
    if (outcome.failure) return await failedRules(core, ticket, run, stage, said, said.find(r => r.repo === failed)!, outcome.failure.output, outcome.trees);
    for (const r of said) if (r.outcome === 'passed') repo.log({ ticket: ticket.key, actor: 'daemon', action: 'rules.pass', reason: `${r.repo}: ${r.linter}` });
    const same = outcome.trees === judged(ticket, run);
    const again = !same && readRec(ticket, run)?.moved === run.round;
    keep(ticket, run, { trees: outcome.trees ?? '', results: said, ...(same || again ? {} : { moved: run.round }) });
    if (again) return stopStage(core, ticket, run, stage, RULES_MOVED, '');
    diffCheck(core, ticket, run, stage, run.proof ?? 'reported', run.summary ?? '');
  } catch (e) {
    core.failRun(ticket, run, e);
  }
}
