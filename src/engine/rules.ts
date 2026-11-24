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
 * an agent wrote is read by the shell. It starts only under a check's conditions (the worktrees' `.git`
 * pointers are as drover made them, the repo's git config, read anew in the worktree, is safe) and only
 * when two things are what a human let them be: the rule file's content is the one the ticket started
 * with or the one an approved change of it was accepted with (`pins`), and the program was in the
 * worktree before the ticket's first agent started, or was brought by the project's `setup` (`rulesBase`,
 * `rulesSetUp`), and is no file the ticket changed. `drift.linters: false` in the project switches it off.
 *
 * What became of it is kept per run where no agent can write (`rulesFile`), said at any gate
 * (`rulesLine`) and in the evidence file (`ruleWords`). A linter that fails is a failed round like a
 * failed check: its output goes to a note the agent is given by path, never typed. A rule file with
 * no linter installed is not run and is no failure. No result changes a proof level. For one report
 * of the agent the linters are started twice at most: a third start stops the stage.
 */
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { cliPath, quote } from '../agents/channel';
import { ticketDir } from '../paths';
import { readApproved } from '../policy/scope';
import type { Repo } from '../store/repo';
import type { Stage, StageRun, Ticket } from '../types';
import { rootGone } from './commands';
import type { Core } from './core';
import { keepFile, readKept, runPath } from './folder';
import type { Change, Checkout } from './git';
import { editsCode } from './kept';
import type { CheckOutcome, CheckStep } from './loop';
import { firstBase } from './panel';
import { knownTrees, unsafeConfig } from './repo-config';
import { failedRound, stopStage } from './rounds';
import { checkedTrees, diffCheck, judged, runTrees } from './stage-diff';
import { orderedWorktrees, pointerChanged } from './worktrees';

export interface Linter { name: 'dependency-cruiser' | 'import-linter'; files: string[]; bins: string[]; args(file: string, target: string): string[] }

/**
 * The linters drover knows, in the order they are looked for: the rule files at a repo's top, the programs in its worktree, the
 * arguments. Both command lines were run against the real tools. import-linter keeps a cache in the folder it runs in unless told not to.
 */
export const LINTERS: Linter[] = [
  {
    name: 'dependency-cruiser', files: ['.dependency-cruiser.js', '.dependency-cruiser.cjs', '.dependency-cruiser.mjs', '.dependency-cruiser.json'],
    bins: ['node_modules/.bin/depcruise'], args: (file, target) => ['--config', file, '--output-type', 'err', target],
  },
  { name: 'import-linter', files: ['.importlinter'], bins: ['.venv/bin/lint-imports', 'venv/bin/lint-imports'], args: file => ['--config', file, '--no-cache'] },
];
export const RULES_LIMIT_MS = 10 * 60_000;
export const MAX_JOBS = 2; // linter jobs for one reported pass
export type RuleOutcome = 'passed' | 'failed' | 'not installed' | 'switched off' | 'rule file changed without approval' | 'unsafe git config'
  | 'rule file removed' | 'rule file changed after approval' | 'rule file content unknown' | 'program changed' | 'programs not looked at';
/** `changed`: the rule file it ran with is an approved change of the one the ticket started with. */
export interface RuleResult { repo: string; linter: Linter['name']; file: string; outcome: RuleOutcome; changed?: true }

export const RULES_FAILED = (repo: string, linter: string, file: string, cli: string): string =>
  `The architecture rules failed in ${repo} (${linter}). The linter's output is in ${file}. Change the code so that it keeps the rules. A change to the rule file or to ARCHITECTURE.md needs a human's approval first: raise it with ${cli} ask --type approve. Then run ${cli} done again.`;
export const RULES_MOVED = 'the worktree changed while its architecture rules ran';
export const RULES_MOVED_BODY = 'Twice for one report of the agent the worktree was not what the linters had run on when the diff was read after them. Either the agent kept '
  + 'changing files while they ran, or a linter itself writes files git does not ignore (a cache, a report): add those to .gitignore, then choose more rounds.';
export const RULES_UNREAD = 'git could not answer what the architecture rules need';
export const NOT_REGULAR = 'the rule file is not a regular file';

/**
 * What is kept of a run's linters. `trees`: the trees they ran on (`checkedTrees`), or, when none was run, the judged ones.
 * `jobs`: the linter jobs started since the run's agent last reported a pass (`rulesReported`).
 */
interface Kept { trees: string; results: RuleResult[]; jobs?: number }

const STEP = '@rules:'; // a linter's step is named `@rules:<repo>`: no repo of a project has such a name
const GIT_MS = 5000; // each git call here runs inside the engine's queue

/** A question git did not answer in time: the stage stops for the human with this as its text (`rulesHold`). */
class Unread extends Error {}

const dir = (key: string): string => join(ticketDir(key), 'rules');
/** The run's record, where no agent can write: in the ticket folder under the run directory's name. */
export const rulesFile = (ticket: Ticket, run: StageRun): string => join(dir(ticket.key), `${basename(runPath(ticket.key, run.n, run.stageId))}.json`);
/** Per repo, the linter programs (as in `Linter.bins`) a human's own doing put in its worktree: there before the ticket's first agent (`rulesBase`), or brought by `setup` (`rulesSetUp`). */
const programsFile = (key: string): string => join(dir(key), 'programs.json');
/** Per repo and rule file, the content (a blob) an approved change of it was first accepted with (`pins`). */
const pinsFile = (key: string): string => join(dir(key), 'approved.json');
/** Per repo, the linter programs in its worktree right before the project's `setup` last started there (`rulesBeforeSetup`). */
const presetFile = (key: string): string => join(dir(key), 'before-setup.json');

const kept = <T>(file: string): T | null => {
  const text = readKept(file);
  return text === undefined ? null : JSON.parse(text);
};
const readRec = (ticket: Ticket, run: StageRun): Kept | null => kept<Kept>(rulesFile(ticket, run));
/** Writes the run's record; the count of its jobs stays as it is unless given. */
function keep(ticket: Ticket, run: StageRun, rec: Kept): void {
  const jobs = rec.jobs ?? readRec(ticket, run)?.jobs;
  keepFile(rulesFile(ticket, run), `${JSON.stringify({ trees: rec.trees, results: rec.results, ...(jobs === undefined ? {} : { jobs }) })}\n`);
}

/** Whether the daemon runs linters after `run`: its persona holds `edit_code`, on a ticket or a loop; never on a review of someone else's pull request or a drift report. */
const applies = (ticket: Ticket, run: StageRun): boolean => editsCode(ticket, run) && (ticket.kind === 'ticket' || ticket.kind === 'loop');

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
  passed: r => (r.changed ? `${r.linter} passed, with ${r.file} as changed in this ticket` : `${r.linter} passed`),
  failed: r => `${r.linter} failed`,
  'not installed': r => `${r.linter} is not installed in the worktree (not run)`,
  'switched off': r => `${r.file} found, not run: drift.linters is false in drover.yaml`,
  'rule file changed without approval': r => `${r.file} found, not run: it was changed in this ticket and that change is not approved`,
  'unsafe git config': r => `${r.file} found, not run: the repo's git config is not safe`,
  'rule file removed': r => `${r.linter} not run: its rule file was removed in this ticket`,
  'rule file changed after approval': r => `${r.linter} not run: its rule file changed after it was approved`,
  'rule file content unknown': r => `${r.linter} not run: its rule file was changed and its content could not be read`,
  'program changed': r => `${r.linter} not run: the linter program appeared or changed in this ticket; install it in setup`,
  'programs not looked at': r => `${r.linter} not run: the linter programs were not looked at when this ticket started`,
};

/** Per result of the run's record, in order: the repo and what became of that linter, in the words a gate and the evidence file use. */
export const ruleWords = (ticket: Ticket, run: StageRun): [repo: string, words: string][] =>
  (readRec(ticket, run)?.results ?? []).map(r => [r.repo, WORDS[r.outcome](r)]);

/** The line of the run's linters; null when the run has no record of any. `of`: the stage the line is named after, when it is not the gate's own. */
export function rulesLine(ticket: Ticket, run: StageRun, of?: string): string | null {
  const said = ruleWords(ticket, run);
  return said.length ? `Architecture rules${of === undefined ? '' : ` (${of})`}: ${said.map(([repo, words]) => `${repo}: ${words}`).join('; ')}` : null;
}

/**
 * The line a gate of `run` shows: its own run's, else that of the ticket's latest earlier run that has a record, named after its stage.
 * So a gate after the stage that edited code (the `pr` gate, where `build` has none) still says what became of the linter there.
 */
export function gateRulesLine(repo: Repo, ticket: Ticket, run: StageRun): string | null {
  const own = rulesLine(ticket, run);
  if (own !== null) return own;
  for (const earlier of repo.runsFor(ticket.key).filter(r => r.id < run.id).reverse()) {
    const line = rulesLine(ticket, earlier, earlier.stageId);
    if (line !== null) return line;
  }
  return null;
}

const BINS = LINTERS.flatMap(l => l.bins);
/** Per repo, the linter programs its worktree holds now. */
const programsNow = (core: Core, ticket: Ticket): Record<string, string[]> =>
  Object.fromEntries(orderedWorktrees(core.deps.repo, ticket).map(wt => [wt.repo, BINS.filter(b => runnable(join(wt.path, b)))]));

/**
 * The base of `run` is being recorded, right before its agent starts and after any `setup`: for the first run of a ticket or a loop
 * that gets here (no earlier run of it has a recorded base: a human's or drover's own stage before it, or a `setup` that failed, started
 * no agent), whatever its persona, which linter programs each worktree holds is kept. That is the one look of the ticket: a ticket whose
 * earlier run has a base and that has none (it was started by an older daemon) gets none later, and runs no linter. A program that is
 * not on the list was put there while agents ran.
 */
export function rulesBase(core: Core, ticket: Ticket, run: StageRun): void {
  if ((ticket.kind !== 'ticket' && ticket.kind !== 'loop') || readKept(programsFile(ticket.key)) !== undefined) return;
  const { repo } = core.deps;
  const names = orderedWorktrees(repo, ticket).map(wt => wt.repo);
  if (repo.runsFor(ticket.key).some(r => r.n < run.n && names.some(name => runTrees(ticket, r, name).base !== null))) return; // an agent ran before this look
  keepFile(programsFile(ticket.key), `${JSON.stringify(programsNow(core, ticket))}\n`);
}

/** The project's `setup` is about to run in the ticket's worktrees: which linter programs are there now is kept, to tell what setup brings (`rulesSetUp`). */
export const rulesBeforeSetup = (core: Core, ticket: Ticket): void => keepFile(presetFile(ticket.key), `${JSON.stringify(programsNow(core, ticket))}\n`);

/**
 * `setup` passed in the worktrees of `repos`. The project's own script is the human's, as a check is: a linter program that is there
 * now and was not right before it ran joins the ticket's look. Setup runs before the first stage that edits code or has a check, which
 * need not be the ticket's first: without this, a linter that setup installs after a planner's stage would never run. A program
 * that was there before setup and is not on the look (an agent put it there) stays off it, whatever setup did to it. A ticket
 * without a look gets none here.
 */
export function rulesSetUp(core: Core, ticket: Ticket, repos: string[]): void {
  const looked = kept<Record<string, string[]>>(programsFile(ticket.key));
  const before = kept<Record<string, string[]>>(presetFile(ticket.key));
  if (!looked || !before || !repos.length) return;
  const now = programsNow(core, ticket);
  for (const name of repos) looked[name] = BINS.filter(b => looked[name]?.includes(b) || (now[name]?.includes(b) && !before[name]?.includes(b)));
  keepFile(programsFile(ticket.key), `${JSON.stringify(looked)}\n`);
}

/** A new reported pass of the run: the linter jobs of an earlier one do not count towards this one's stop. */
export function rulesReported(ticket: Ticket, run: StageRun): void {
  const rec = readRec(ticket, run);
  if (rec?.jobs !== undefined) keepFile(rulesFile(ticket, run), `${JSON.stringify({ trees: rec.trees, results: rec.results })}\n`);
}

/**
 * The run's diff was read and accepted: its repos' linters, when it has any to run. True when the run
 * was handed to a linter job, sent back or stopped (the caller returns); false when nothing applies
 * or the rules passed for exactly the judged trees. A record for the judged trees that holds no failure
 * is not run again. A question git does not answer stops the stage for the human (`RULES_UNREAD`).
 */
export async function rulesHold(core: Core, ticket: Ticket, run: StageRun, stage: Stage): Promise<boolean> {
  const trees = judged(ticket, run);
  if (trees === null || !applies(ticket, run)) return false;
  const rec = readRec(ticket, run);
  if (rec?.trees === trees && !rec.results.some(r => r.outcome === 'failed')) return false;
  try {
    return await lint(core, ticket, run, stage, trees, rec);
  } catch (e) {
    if (!(e instanceof Unread)) throw e;
    stopStage(core, ticket, run, stage, RULES_UNREAD, e.message);
    return true;
  }
}

/** One linter of one repo: its rule file in the tree the ticket started with (`removed`: gone from the judged tree) or in the judged tree. */
interface Found { name: string; path: string; co(): Checkout; base: string; tree: string; linter: Linter; file: string; target: string; removed: boolean }

/**
 * Per worktree, in config order, and per linter of `LINTERS`: the first of its rule files the judged
 * tree holds at its top, and the first the tree the ticket started with (`firstBase`) held. A rule
 * file of that first tree that the judged one no longer holds was removed in the ticket: said, and
 * nothing is run for it. The target (`src` or `.`) is that first tree's too, so no stage narrows it.
 *
 * Per rule file found, nothing is run, and the gate says why and it is logged (`rules.skip`), when: the
 * project switched the linters off; the repo's git config is no longer safe (`unsafeConfig`, read in the
 * worktree); the file's content is neither the first tree's nor the one an approved change was accepted
 * with (`pins`); the ticket has no look at its linter programs; the linter is not installed; or its
 * program is not on that look (`rulesBase`, `rulesSetUp`), or is a file the ticket changed (itself, or
 * what its link leads to inside the worktree). A rule file that is no regular file on disk fails the round with nothing
 * run. Before any command is built the worktrees' `.git` pointers are looked at, as before a check: one
 * that changed fails the run. A third job for one reported pass stops the stage instead (`RULES_MOVED`).
 */
async function lint(core: Core, ticket: Ticket, run: StageRun, stage: Stage, trees: string, rec: Kept | null): Promise<boolean> {
  const { repo, git } = core.deps;
  const config = ticket.config!;
  const names = LINTERS.flatMap(l => l.files);
  const found: Found[] = [];
  for (const wt of orderedWorktrees(repo, ticket)) {
    const tree = runTrees(ticket, run, wt.repo).end;
    const gitDir = tree === null ? null : await git.gitDir(config.repos[wt.repo]!, wt.path);
    const co = (): Checkout => ({ path: wt.path, gitDir: gitDir!, until: Date.now() + GIT_MS });
    const base = firstBase(repo, ticket, wt.repo);
    const now = gitDir === null ? null : await git.holds(co(), tree!, names);
    const was = now === null ? null : await git.holds(co(), base, [...names, 'src']);
    if (now === null || was === null) throw new Unread(`${wt.repo}: git could not say which rule files its trees hold.`);
    for (const linter of LINTERS) {
      const at = { name: wt.repo, path: wt.path, co, base, tree: tree!, linter, target: was.includes('src') ? 'src' : '.' };
      const before = linter.files.find(f => was.includes(f));
      const file = linter.files.find(f => now.includes(f));
      if (before !== undefined && !now.includes(before)) found.push({ ...at, file: before, removed: true });
      if (file !== undefined) found.push({ ...at, file, removed: false });
    }
  }
  if (!found.length) {
    if (rec?.results.length) keep(ticket, run, { trees, results: [] }); // what was said of an earlier tree no longer holds
    return false;
  }
  const results: RuleResult[] = [];
  const skip = (f: Found, outcome: RuleOutcome, reason: string): void => {
    results.push({ repo: f.name, linter: f.linter.name, file: f.file, outcome });
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'rules.skip', reason });
  };
  const gone = (f: Found): void => skip(f, 'rule file removed', `${f.name}: ${f.file} was removed in this ticket`);
  if (!config.drift.linters || found.every(f => f.removed)) {
    for (const f of found) f.removed ? gone(f) : skip(f, 'switched off', `${f.name}: drift.linters is false`);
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
  const programs = kept<Record<string, string[]>>(programsFile(ticket.key));
  const changed = new Map<string, Change[]>(); // per repo: what the ticket changed, first tree to judged tree
  const steps: CheckStep[] = [];
  for (const f of found) {
    if (f.removed) {
      gone(f);
      continue;
    }
    if (!changed.has(f.name)) {
      const changes = await git.changes(f.co(), f.base, f.tree);
      if (!changes) throw new Unread(`${f.name}: git could not say what the ticket changed.`);
      changed.set(f.name, changes);
    }
    const changes = changed.get(f.name)!;
    const content = contentOf(ticket, f, changes, approved.some(i => i.approved && i.repo === f.name && i.file === f.file));
    const unsafe = await unsafeConfig(git, f.name, f.co(), trust);
    if (unsafe !== null) {
      skip(f, 'unsafe git config', unsafe);
      continue;
    }
    if (content === 'unapproved') {
      skip(f, 'rule file changed without approval', `${f.name}: ${f.file} was changed in this ticket and that change is not approved`);
      continue;
    }
    if (content === 'other') {
      skip(f, 'rule file changed after approval', `${f.name}: ${f.file} changed after it was approved`);
      continue;
    }
    if (content === 'unknown') {
      skip(f, 'rule file content unknown', `${f.name}: ${f.file} was changed and its content could not be read`);
      continue;
    }
    // As it will be said when its step passes.
    const result: RuleResult = { repo: f.name, linter: f.linter.name, file: f.file, outcome: 'passed', ...(content === 'approved' ? { changed: true as const } : {}) };
    if (!lstatSync(join(f.path, f.file), { throwIfNoEntry: false })?.isFile()) {
      await failedRules(core, ticket, run, stage, [...results, { ...result, outcome: 'failed' }], result, NOT_REGULAR, trees);
      return true;
    }
    if (programs === null) {
      skip(f, 'programs not looked at', `${f.name}: the linter programs were not looked at when this ticket started`);
      continue;
    }
    const bin = f.linter.bins.find(b => runnable(join(f.path, b)));
    if (bin === undefined) {
      skip(f, 'not installed', `${f.name}: ${f.linter.name} is not installed in the worktree`);
      continue;
    }
    const files = [bin, ...linked(f.path, bin)];
    if (!programs[f.name]?.includes(bin) || changes.some(c => files.includes(c.path) || (c.from !== undefined && files.includes(c.from)))) {
      skip(f, 'program changed', `${f.name}: ${bin} appeared or changed in this ticket`);
      continue;
    }
    results.push(result);
    steps.push({ repo: `${STEP}${f.name}`, cwd: f.path, command: ruleCommand(join(f.path, bin), f.linter.args(f.file, f.target)), setup: null });
  }
  if (!steps.length) {
    keep(ticket, run, { trees, results });
    return false;
  }
  const jobs = rec?.jobs ?? 0;
  if (jobs >= MAX_JOBS) {
    stopStage(core, ticket, run, stage, RULES_MOVED, RULES_MOVED_BODY);
    return true;
  }
  core.startCheck(run.id, steps, Math.min(RULES_LIMIT_MS, stage.timeoutMin * 60_000), outcome => applyRules(core, run.id, run.round, results, outcome), checkedTrees(core, ticket, run));
  return true;
}

/**
 * Whether the rule file's content in the judged tree is one a human let stand: `same` as in the tree
 * the ticket started with; `approved`: the content an approved important change of the file was first
 * accepted with, which is kept here the first time a diff with that change is accepted (an approval
 * names a file, and holds for the rest of the ticket: without this, one approval would cover every
 * later rewrite of the rules); `other`: approved, and changed again since; `unknown`: approved, and git
 * gave no content for it, so nothing is kept; `unapproved`: changed with no approved change of it.
 */
function contentOf(ticket: Ticket, f: Found, changes: Change[], approved: boolean): 'same' | 'approved' | 'other' | 'unknown' | 'unapproved' {
  const change = changes.findLast(c => c.path === f.file);
  if (!change) return 'same';
  if (!approved) return 'unapproved';
  const pins = kept<Record<string, Record<string, string>>>(pinsFile(ticket.key)) ?? {};
  const pinned = pins[f.name]?.[f.file];
  if (change.sha === undefined) return 'unknown';
  if (pinned === undefined) keepFile(pinsFile(ticket.key), `${JSON.stringify({ ...pins, [f.name]: { ...pins[f.name], [f.file]: change.sha } })}\n`);
  return (pinned ?? change.sha) === change.sha ? 'approved' : 'other';
}

/** The file the program `bin` of the worktree at `path` is a link to, from the worktree's top, when it lies inside the worktree. */
function linked(path: string, bin: string): string[] {
  try {
    const [root, real] = [realpathSync(path), realpathSync(join(path, bin))];
    return real.startsWith(`${root}/`) && real !== join(root, bin) ? [real.slice(root.length + 1)] : [];
  } catch {
    return [];
  }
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
 * `lint` found, each linter that was to be run as `passed`, in the order of the steps.
 *
 * A step that failed or ran out of time: a failed round (`failedRules`); the linters after it were not run
 * and are not in the record. Every step passed: the record is written for the trees the linters ran on
 * (looked at right before the first of them), and the diff is read again: `rulesHold` then finds the record
 * for the trees it judged and the stage goes on. When the judged trees are others (the agent wrote on, or
 * a linter itself wrote a file git does not ignore), the linters are started again, `MAX_JOBS` times for
 * one reported pass in all (`lint`).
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
    let step = 0; // the steps are the results that were to be run, in order; they ran one after another up to the first failure
    const said = results.flatMap(r => {
      if (r.outcome !== 'passed') return [r];
      const k = step++;
      return k < outcome.passed.length ? [r] : k === outcome.passed.length && outcome.failure ? [{ ...r, outcome: 'failed' as const }] : [];
    });
    if (outcome.failure) return await failedRules(core, ticket, run, stage, said, said.find(r => r.outcome === 'failed')!, outcome.failure.output, outcome.trees);
    for (const r of said) if (r.outcome === 'passed') repo.log({ ticket: ticket.key, actor: 'daemon', action: 'rules.pass', reason: `${r.repo}: ${r.linter}` });
    // Counted here, when it ran through: a job a stopping daemon or a pause killed is no job of the report, so the stop for `MAX_JOBS` (`lint`)
    // is only ever reached by linters that ran on trees the diff then did not judge, which is what its text says.
    keep(ticket, run, { trees: outcome.trees ?? '', results: said, jobs: (readRec(ticket, run)?.jobs ?? 0) + 1 });
    diffCheck(core, ticket, run, stage, run.proof ?? 'reported', run.summary ?? '');
  } catch (e) {
    core.failRun(ticket, run, e);
  }
}
