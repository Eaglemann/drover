/**
 * Decision records (spec section 12, "Architecture drift", layer 4): when an important change was approved in a ticket, the `pr`
 * stage's persona writes a short record in that repo's `docs/decisions/`, in the same pull request. The persona writes it; the daemon
 * does two things. It lets a persona that holds `edit_docs` write exactly that file with no ask and outside the fence (`recordRepos`,
 * which `policyFor` hands to the one policy function: evaluate.ts `isRecord`), and it checks the record's shape once the stage's diff
 * was read and accepted, before the `pr` gate (`recordsHold`, from stage-diff.ts `applyDiff`).
 *
 * Both hold only in a repo that had `ARCHITECTURE.md` or `docs/decisions` in the tree the ticket started with (`recordsBase`): a repo
 * whose owner declined the onboarding has layer 4 off (spec section 12), whatever a stage of the ticket makes there. In such a repo a
 * write under `docs/decisions/` is judged like any other, no record is asked for, and the gate says so (`recordsLine`).
 *
 * What is checked is shape, not truth: that a file of the right name is in the judged tree's `docs/decisions` (the tree that is
 * committed, not the worktree), a regular file of bounded size, that the records name the ticket's key as a word of its own, and that
 * they hold each reason a human gave with an approval, word for word (runs of white space count as one space, so a wrapped line is
 * still the quote; case is exact). A reason is read from the approved scope (`Important.reason`), never out of a gate's text. Whether
 * the record says what really changed is for the human, who reads it in the stage's diff (`drover ticket diff`).
 *
 * A record is an agent's text: it is read as data, nothing of it is typed, shown at a gate or put in a note. A record that does not
 * hold is a failed round with a fixed text (`RECORD_MISSING`, then which of three things is wrong: `RECORD_LACKS`), bounded as a failed
 * check is: the same finding twice, or the stage's last round, stops the stage for the human.
 */
import { basename, join } from 'node:path';
import { cliPath } from '../agents/channel';
import { ticketDir } from '../paths';
import { isRecord, standsAlone } from '../policy/evaluate';
import { type Important, readApproved } from '../policy/scope';
import type { Stage, StageRun, Ticket } from '../types';
import type { Core } from './core';
import { keepFile, readKept, runPath } from './folder';
import { firstBase } from './panel';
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
/** What a repo's records lack, and the words the agent is told it in after `RECORD_MISSING`: drover's own, with the repo's config name; never a text from a file, never a reason. */
export const RECORD_LACKS = {
  'no record': (repo: string): string => `no record file for this ticket in ${repo}`,
  'the ticket key': (_repo: string): string => 'the record does not name the ticket key',
  'a reason': (_repo: string): string => 'the record does not quote the reason you were given',
};
type Lack = keyof typeof RECORD_LACKS;
export const RECORDS_UNREAD = 'git could not answer what the decision records need';

/** What the check found per repo, for the gate: its records' file names, or `off` for a repo that needs none; `unrecorded`: its approved changes that have no stored reason. */
interface Kept { repos: { repo: string; files: string[]; off: boolean; unrecorded: number }[] }
/** A question git did not answer: the stage stops for the human with this as its text (`recordsHold`). */
class Unread extends Error {}

const prFile = (ticket: Ticket, run: StageRun, what: string): string => join(ticketDir(ticket.key), 'pr', `${basename(runPath(ticket.key, run.n, run.stageId))}.${what}.json`);
/** Where the check's result is kept for the gate, in the pr run's own daemon-only folder of the ticket (pr.ts `prFile`). */
const keptFile = (ticket: Ticket, run: StageRun): string => prFile(ticket, run, 'records');
/** The repos that had `ARCHITECTURE.md` or `docs/decisions` when the ticket started (`recordsBase`), kept beside it. */
const onboardedFile = (ticket: Ticket, run: StageRun): string => prFile(ticket, run, 'onboarded');

const approved = (ticket: Ticket): Important[] => (readApproved(ticket.key)?.important ?? []).filter(i => i.approved);
const holdsDocs = (ticket: Ticket, run: StageRun): boolean => run.stageId === 'pr' && run.persona !== null && ticket.config!.personas[run.persona]?.can.includes('edit_docs') === true;
/** The ticket's repos with at least one important change a human approved, in config order. A widened fence or a raised budget is an approval with no entry there. */
const changed = (ticket: Ticket): string[] => Object.keys(ticket.config!.repos).filter(name => approved(ticket).some(i => i.repo === name));

/**
 * For a run of stage `pr` whose persona holds `edit_docs`: which of the ticket's repos had `ARCHITECTURE.md` or a `docs/decisions`
 * folder in the tree the ticket started with (`firstBase`), asked of git once and kept. Asked when the run's base is recorded, right
 * before its agent starts (stage-diff.ts `recordBase`), and again by the check when git gave no answer then (`Unread`, naming the repo).
 * Any other run: none.
 */
export async function recordsBase(core: Core, ticket: Ticket, run: StageRun): Promise<string[]> {
  if (!holdsDocs(ticket, run)) return [];
  const text = readKept(onboardedFile(ticket, run));
  if (text !== undefined) return JSON.parse(text);
  const { repo, git } = core.deps;
  const onboarded: string[] = [];
  for (const wt of orderedWorktrees(repo, ticket)) {
    const gitDir = await git.gitDir(ticket.config!.repos[wt.repo]!, wt.path);
    const there = gitDir === null ? null : await git.holds({ path: wt.path, gitDir, until: Date.now() + GIT_MS }, firstBase(repo, ticket, wt.repo), PLACES);
    if (there === null) throw new Unread(`${wt.repo}: git could not say whether the tree the ticket started with holds ARCHITECTURE.md or docs/decisions.`);
    if (there.length) onboarded.push(wt.repo);
  }
  keepFile(onboardedFile(ticket, run), `${JSON.stringify(onboarded)}\n`);
  return onboarded;
}

/**
 * The repos in which the run's persona writes its ticket's decision record with no ask, and for which the check asks for one: for a
 * `pr` run whose persona holds `edit_docs`, those that had `ARCHITECTURE.md` or `docs/decisions` when the ticket started (as kept by
 * `recordsBase`; none while that is not known) and have an approved important change, in config order. Else none.
 */
export function recordRepos(ticket: Ticket, run: StageRun): string[] {
  if (!holdsDocs(ticket, run)) return [];
  const text = readKept(onboardedFile(ticket, run));
  const onboarded: string[] = text === undefined ? [] : JSON.parse(text);
  return changed(ticket).filter(name => onboarded.includes(name));
}

/**
 * The ticket's records in `docs/decisions` of the tree, by file name and text with runs of white space as one space, or null: there is
 * none, the folder has more than `MAX_NAMES` entries or more than `MAX_RECORDS_READ` records of the ticket, or one of them is no
 * regular file (a link) or over `MAX_RECORD` bytes. A tree whose `docs` or `docs/decisions` is a link has no such folder.
 */
async function recordsIn(core: Core, ticket: Ticket, wt: { repo: string; path: string }, tree: string | null): Promise<{ name: string; text: string }[] | null> {
  const { git } = core.deps;
  const unread = new Unread(`${wt.repo}: git could not read docs/decisions in the tree that was judged.`);
  const gitDir = tree === null ? null : await git.gitDir(ticket.config!.repos[wt.repo]!, wt.path);
  const co = (): { path: string; gitDir: string; until: number } => ({ path: wt.path, gitDir: gitDir!, until: Date.now() + GIT_MS });
  const entries = gitDir === null ? null : await git.entries(co(), tree!, DIR);
  if (entries === null) throw unread;
  const mine = entries.filter(e => isRecord(`${DIR}/${e.name}`, ticket.key)).sort((a, b) => (a.name < b.name ? -1 : 1));
  if (entries.length > MAX_NAMES || mine.length === 0 || mine.length > MAX_RECORDS_READ || mine.some(e => e.blob === null || e.size > MAX_RECORD)) return null;
  const records: { name: string; text: string }[] = [];
  for (const e of mine) {
    const text = await git.blob(co(), e.blob!, MAX_RECORD);
    if (text === null) throw unread;
    records.push({ name: e.name, text: text.replace(/\s+/g, ' ') });
  }
  return records;
}

/**
 * The run's diff was read and accepted: for a `pr` run whose persona holds `edit_docs`, each repo with an approved important change
 * that had `ARCHITECTURE.md` or `docs/decisions` when the ticket started must have its record in the judged tree. True when the run was
 * sent back or stopped (the caller returns); false when nothing applies or every repo holds, and what was found is then kept for the
 * gate. A repo holds when one of its records names the ticket key as a word of its own and, together, they have each stored reason of
 * that repo's approved changes, exactly as stored. A change approved without a stored reason (a spec gate takes none; a store from
 * before reasons were kept has none) asks for no quote. The first repo that does not hold is a failed round (`RECORD_MISSING`, then
 * what is wrong). A tree git does not answer for stops the stage for the human (`RECORDS_UNREAD`, its text naming the repo).
 */
export async function recordsHold(core: Core, ticket: Ticket, run: StageRun, stage: Stage): Promise<boolean> {
  const repos = holdsDocs(ticket, run) ? changed(ticket) : [];
  if (!repos.length || judged(ticket, run) === null) return false;
  const { repo } = core.deps;
  const kept: Kept = { repos: [] };
  try {
    const onboarded = await recordsBase(core, ticket, run);
    for (const wt of orderedWorktrees(repo, ticket).filter(w => repos.includes(w.repo))) {
      const mine = approved(ticket).filter(i => i.repo === wt.repo);
      const unrecorded = mine.filter(i => i.reason === undefined).length;
      if (!onboarded.includes(wt.repo)) {
        kept.repos.push({ repo: wt.repo, files: [], off: true, unrecorded });
        continue;
      }
      const records = await recordsIn(core, ticket, wt, runTrees(ticket, run, wt.repo).end);
      const lack: Lack | null = records === null ? 'no record' : !records.some(r => standsAlone(r.text, ticket.key)) ? 'the ticket key'
        : mine.some(i => i.reason !== undefined && !records.some(r => standsAlone(r.text, i.reason!))) ? 'a reason' : null;
      if (lack !== null) {
        const output = `${wt.repo}: ${lack}`;
        repo.log({ ticket: ticket.key, actor: 'daemon', action: 'records.fail', reason: output });
        await failedRound(core, ticket, run, stage, {
          key: `@records:${wt.repo}`, output, name: 'records-output', cause: 'records',
          text: () => `${RECORD_MISSING(wt.repo, ticket.key, cliPath(run.id))} What is wrong now: ${RECORD_LACKS[lack](wt.repo)}.`,
        });
        return true;
      }
      kept.repos.push({ repo: wt.repo, files: records!.map(r => `${DIR}/${r.name}`), off: false, unrecorded });
    }
  } catch (e) {
    if (!(e instanceof Unread)) throw e;
    stopStage(core, ticket, run, stage, RECORDS_UNREAD, e.message);
    return true;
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
