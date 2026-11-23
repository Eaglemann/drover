/**
 * Decision records (spec section 12, "Architecture drift", layer 4): when an important change was approved in a ticket, the `pr`
 * stage's persona writes a short record in that repo's `docs/decisions/`, in the same pull request. The persona writes it; the daemon
 * does two things. It lets a persona that holds `edit_docs` write exactly that file with no ask and outside the fence (`recordRepos`,
 * which `policyFor` hands to the one policy function: evaluate.ts `isRecord`), and it checks the record's shape once the stage's diff
 * was read and accepted, before the `pr` gate (`recordsHold`, from stage-diff.ts `applyDiff`).
 *
 * What is checked is shape, not truth: that a file of the right name is there, a regular file of bounded size in a `docs/decisions`
 * that is a folder of the worktree's own, that the records hold the ticket's key, and that they hold each reason a human gave with an
 * approval, word for word. A reason is read from the approved scope (`Important.reason`), never out of a gate's text. Whether the
 * record says what really changed is for the human, who reads it in the diff they approve at the `pr` gate.
 *
 * A record is an agent's text: it is read as data, nothing of it is typed, shown at a gate or put in a note. A record that does not
 * hold is a failed round with one fixed text (`RECORD_MISSING`), bounded as a failed check is: the same finding twice, or the stage's
 * last round, stops the stage for the human. A repo with neither `ARCHITECTURE.md` nor `docs/decisions` in its judged tree needs none
 * (its owner declined the onboarding, spec section 12), and the gate says so (`recordsLine`).
 */
import { opendirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { cliPath } from '../agents/channel';
import { ticketDir } from '../paths';
import { isRecord } from '../policy/evaluate';
import { type Important, readApproved } from '../policy/scope';
import type { Stage, StageRun, Ticket } from '../types';
import type { Core } from './core';
import { keepFile, ownDir, readKept, readRegular, runPath } from './folder';
import { failedRound, stopStage } from './rounds';
import { judged, runTrees } from './stage-diff';
import { orderedWorktrees } from './worktrees';

export const MAX_RECORD = 64 * 1024;
export const MAX_RECORDS_READ = 50;
const MAX_NAMES = 1000; // entries of `docs/decisions` that are looked at
const GIT_MS = 5000; // each git call here runs inside the engine's queue
const DIR = 'docs/decisions';
const PLACES = ['ARCHITECTURE.md', DIR];

export const RECORD_MISSING = (repo: string, key: string, cli: string): string =>
  `An important change was approved in ${repo}, and its decision record is missing or incomplete. In that repo write ${DIR}/<today's date>-${key}.md: what changed, why, and the ticket key ${key}. `
  + `scope.json in the ticket folder lists the approved changes; where one has a "reason", quote it word for word. Then run ${cli} done again.`;
export const RECORDS_UNREAD = 'git could not answer what the decision records need';

/** What a repo's records lack, as a failed round keeps it: one of these, never a text from a file. */
type Lack = 'no record' | 'the ticket key' | 'a reason';
/** What the check found per repo, for the gate: its records' file names, or `off` for a repo that needs none; `unrecorded`: its approved changes that have no stored reason. */
interface Kept { repos: { repo: string; files: string[]; off: boolean; unrecorded: number }[] }

/** Where the check's result is kept for the gate, in the pr run's own daemon-only folder of the ticket (pr.ts `prFile`). */
const keptFile = (ticket: Ticket, run: StageRun): string => join(ticketDir(ticket.key), 'pr', `${basename(runPath(ticket.key, run.n, run.stageId))}.records.json`);

const approved = (ticket: Ticket): Important[] => (readApproved(ticket.key)?.important ?? []).filter(i => i.approved);
const holdsDocs = (ticket: Ticket, run: StageRun): boolean => run.persona !== null && ticket.config!.personas[run.persona]?.can.includes('edit_docs') === true;

/**
 * For a run of stage `pr` whose persona holds `edit_docs`: the ticket's repos with at least one important change a human approved, in
 * config order; else none. Only an important change counts: a widened fence or a raised budget is an approval with no entry there, and
 * needs no record.
 */
export function recordRepos(ticket: Ticket, run: StageRun): string[] {
  if (run.stageId !== 'pr' || !holdsDocs(ticket, run)) return [];
  const changed = new Set(approved(ticket).map(i => i.repo));
  return Object.keys(ticket.config!.repos).filter(name => changed.has(name));
}

/**
 * The ticket's records in the worktree at `path`, by file name and text, or what is wrong with them. `docs` and `docs/decisions` must
 * each be a folder of its own (no link), of at most `MAX_NAMES` entries; every file there that `isRecord` names for the ticket must be
 * a regular file of at most `MAX_RECORD` bytes (a link is not followed), and there are at most `MAX_RECORDS_READ` of them.
 */
function recordsIn(path: string, key: string): { name: string; text: string }[] | null {
  const dir = join(path, DIR);
  if (!ownDir(join(path, 'docs')) || !ownDir(dir)) return null;
  const names: string[] = [];
  const entries = opendirSync(dir);
  try {
    for (let e = entries.readSync(), n = 1; e !== null; e = entries.readSync(), n++) {
      if (n > MAX_NAMES) return null;
      if (isRecord(`${DIR}/${e.name}`, key)) names.push(e.name);
    }
  } finally {
    entries.closeSync();
  }
  if (names.length === 0 || names.length > MAX_RECORDS_READ) return null;
  const records = names.sort().map(name => ({ name, text: readRegular(join(dir, name), MAX_RECORD) }));
  return records.every((r): r is { name: string; text: string } => r.text !== null) ? records : null;
}

/**
 * The run's diff was read and accepted: for a `pr` run with `recordRepos`, each such repo whose judged tree holds `ARCHITECTURE.md` or
 * `docs/decisions` must have its record. True when the run was sent back or stopped (the caller returns); false when nothing applies or
 * every repo holds, and what was found is then kept for the gate. A repo holds when one of its records has the ticket key in its text
 * and, together, they have each stored reason of that repo's approved changes, exactly as stored. A change approved without a stored
 * reason (a spec gate takes none; a store from before reasons were kept has none) asks for no quote. The first repo that does not hold
 * is a failed round (`RECORD_MISSING`). A tree git does not answer for stops the stage for the human (`RECORDS_UNREAD`).
 */
export async function recordsHold(core: Core, ticket: Ticket, run: StageRun, stage: Stage): Promise<boolean> {
  const repos = recordRepos(ticket, run);
  if (!repos.length || judged(ticket, run) === null) return false;
  const { repo, git } = core.deps;
  const changes = approved(ticket);
  const kept: Kept = { repos: [] };
  for (const wt of orderedWorktrees(repo, ticket).filter(w => repos.includes(w.repo))) {
    const tree = runTrees(ticket, run, wt.repo).end;
    const gitDir = tree === null ? null : await git.gitDir(ticket.config!.repos[wt.repo]!, wt.path);
    const there = gitDir === null ? null : await git.holds({ path: wt.path, gitDir, until: Date.now() + GIT_MS }, tree!, PLACES);
    if (there === null) {
      stopStage(core, ticket, run, stage, RECORDS_UNREAD, `${wt.repo}: git could not say whether its tree holds ARCHITECTURE.md or docs/decisions.`);
      return true;
    }
    const mine = changes.filter(i => i.repo === wt.repo);
    const unrecorded = mine.filter(i => i.reason === undefined).length;
    if (!there.length) {
      kept.repos.push({ repo: wt.repo, files: [], off: true, unrecorded });
      continue;
    }
    const records = recordsIn(wt.path, ticket.key);
    const lack: Lack | null = records === null ? 'no record' : !records.some(r => r.text.includes(ticket.key)) ? 'the ticket key'
      : mine.some(i => i.reason !== undefined && !records.some(r => r.text.includes(i.reason!))) ? 'a reason' : null;
    if (lack !== null) {
      repo.log({ ticket: ticket.key, actor: 'daemon', action: 'records.fail', reason: `${wt.repo}: ${lack}` });
      await failedRound(core, ticket, run, stage, { key: `@records:${wt.repo}`, output: lack, name: 'records-output', cause: 'records', text: () => RECORD_MISSING(wt.repo, ticket.key, cliPath(run.id)) });
      return true;
    }
    kept.repos.push({ repo: wt.repo, files: records!.map(r => `${DIR}/${r.name}`), off: false, unrecorded });
  }
  keepFile(keptFile(ticket, run), `${JSON.stringify(kept)}\n`);
  return false;
}

/**
 * The `pr` gate's line about the ticket's decision records, after its important changes; null when the ticket has no approved important
 * change (or the run is no persona's `pr` run). Per repo: the records the check read, by name, or that the repo needs none; where a
 * change was approved with no stored reason, that is said (no quote was asked for). A persona without `edit_docs` writes none, and the
 * line says so. Every part is a config name, a file name `isRecord` took, or drover's own words.
 */
export function recordsLine(ticket: Ticket, run: StageRun): string | null {
  if (run.stageId !== 'pr' || run.persona === null || !approved(ticket).length) return null;
  if (!holdsDocs(ticket, run)) return `Decision records: none: ${run.persona} does not hold edit_docs`;
  const text = readKept(keptFile(ticket, run));
  if (text === undefined) return null;
  const said = (JSON.parse(text) as Kept).repos.map(r => `${r.repo}: ${r.off ? 'no ARCHITECTURE.md and no docs/decisions, so none (drover project onboard)'
    : `${r.files.join(', ')}${r.unrecorded ? ` (reason not recorded for ${r.unrecorded} approved change${r.unrecorded === 1 ? '' : 's'})` : ''}`}`);
  return said.length ? `Decision records: ${said.join('; ')}` : null;
}
