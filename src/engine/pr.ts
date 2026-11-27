import { basename, join } from 'node:path';
import { ctlDir } from '../agents/channel';
import { ticketDir } from '../paths';
import { standsAlone } from '../policy/evaluate';
import { readApproved } from '../policy/scope';
import { PrError } from '../pr/driver';
import type { Ask, PrRow, Stage, StageRun, Ticket } from '../types';
import { applyGateAnswer, insertAsk, logApplied, unappliedGate } from './asks';
import { CHECK_PGID } from './check';
import { cancel, openRun } from './control';
import { answerWatch } from './watch';
import type { Core } from './core';
import { crashPoint } from './crashpoint';
import { EngineError } from './errors';
import { keepFile, ownDir, readKept, readRegular, runPath } from './folder';
import type { Ahead, Checkout } from './git';
import { marked } from './grants';
import { SUMMARY_HEADING } from './heading';
import { approval, finishStage, judged, madeFor } from './stage-diff';
import { ticketTo } from './transitions';
import { orderedWorktrees } from './worktrees';

/*
 * The `pr` stage: after its gate the daemon pushes each repo's branch to `origin` and opens a draft
 * pull request, through the one `PrDriver`. What is pushed where (the branch, origin's URL, the commit
 * the branch is at), and the pull request's title and body, are kept by the daemon when the stage's
 * agent reports (`holdPr`), shown whole in the gate (`prText`), and nothing but that kept copy is used
 * afterwards: the agent's `pr.md` is never read again. What is pushed is that commit, or the daemon's
 * commit of the stage on top of it, and only while it holds the tree the gate approved (`mayPush`).
 *
 * Each repo has a row (`prs`) that says how far it got: `new`, `pushing`, `pushed`, `opening`, `open`.
 * A row is written inside the queue before its command starts outside it, so a command the daemon
 * cannot account for (it stopped, the ticket was paused, the push did not end in time) leaves
 * `pushing` or `opening`: that is `unsure`, and nothing is sent again until the human, shown what the
 * remote holds now, says go on. Nothing is retried by itself and nothing is ever forced.
 */

export const MAX_PR_TEXT = 64 * 1024;
export const PR_OPTIONS = ['try again', 'cancel'] as const;
export const PR_UNSURE_OPTIONS = ['go on', 'cancel'] as const;

const REMOTE = 'origin';
const MAX_TITLE = 200;
const MAX_OUTPUT = 4096;
const BAD_TEXT = `the pr stage must write pr.md, a regular file of at most ${MAX_PR_TEXT / 1024} KiB, in its run directory`;
export const PR_HOLDS_REASON = 'pr.md holds a human\'s reason for an approval. A reason is quoted in a decision record only: remove it from pr.md, then run done again.';
const REASON_WORDS = 4;
const REASON_CHARS = 24;
const NOT_KEPT = 'No pull request text was kept for this gate: approving it pushes nothing. Move the ticket back to pr to be shown what would be pushed.';
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const NOT_AHEAD = 'no commits ahead of the main checkout';
const NOT_GITHUB = `${REMOTE} is not on github.com: pull requests on another host are not supported yet, so drover pushes nothing and opens no pull request for this ticket`;
const NOT_TEXT = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu; // control and format characters, but a line feed and a tab: those are text (a code block indented with tabs)
const NO_COMMIT = 'this stage changed files and its persona holds no commit: nothing of this repo can be pushed';
const NO_COMMIT_BODY = (key: string): string => 'The persona of this stage holds no commit, so nothing can commit what it changed: try again would not help. '
  + `To go on, run drover ticket move ${key} <stage> for a stage whose persona commits. cancel ends the ticket.`;
const NOTHING = 'pr: nothing to propose';
const NOTHING_OPTIONS = ['cancel'] as const; // nothing here can be tried again: what is proposed is read at the stage's report
const NOTHING_BODY = (key: string): string => 'No repo of this ticket has anything to propose: no branch has a commit ahead of its main checkout and this stage changed no file. Nothing was pushed and no pull request was opened.\n'
  + `To have something changed first, run drover ticket move ${key} <stage>. cancel ends the ticket.`;

/** `commit`: the branch's commit at the report, `tree` its tree, and `ahead`: what it has that the main checkout's HEAD has not; all null for a repo that is not pushed. */
interface Target { repo: string; branch: string; remoteUrl: string | null; commit: string | null; tree: string | null; ahead: Ahead | null }
interface Kept { title: string; body: string; repos: Target[] }
/** One pass through `pushAndOpen`: the run, what its gate showed, and what follows the last repo. */
interface Pass { core: Core; key: string; runId: number; stage: Stage; kept: Kept; then: () => Promise<void> }

/** The daemon's files of a pr run, where no agent can write: in the ticket folder under the run directory's name. */
const prFile = (ticket: Ticket, run: StageRun, ext: string): string =>
  join(ticketDir(ticket.key), 'pr', `${basename(runPath(ticket.key, run.n, run.stageId))}.${ext}`);

/**
 * The agent of a pr run reported a pass: its `pr.md` is read from the run's own directory, as a
 * regular file of at most 64 KiB (the refusal is a fixed text), and kept with the title and with where
 * each worktree's branch would go: origin's URL as the main checkout has it now, and for a repo that
 * has one the commit the branch is at with what it holds beyond the main checkout's HEAD, all read by
 * the daemon. An origin or a commit that cannot be read refuses the report: it is not "no remote". So does, but for a dry run (which pushes nothing), an origin that is not on
 * github.com (`PrDriver.hosted`), with a fixed text, before anything is kept or shown: no gate ever offers a push to it. So does a text that
 * holds a human's reason for an approval (`holdsReason`).
 * Nothing else changes.
 */
export async function holdPr(core: Core, ticket: Ticket, run: StageRun): Promise<void> {
  const { repo, pr, git } = core.deps;
  const dir = runPath(ticket.key, run.n, run.stageId);
  const written = ownDir(dir) ? readRegular(join(dir, 'pr.md'), MAX_PR_TEXT) : null;
  if (written === null) throw new EngineError('bad_pr_text', BAD_TEXT);
  // Kept cleaned: the gate's ask holds exactly this text (`marked` adds its line marks), and exactly this text is posted. A CR/LF line
  // end is kept as a line feed (the gate's lines have no other end); a carriage return by itself is no text.
  const body = written.replace(/\r\n/g, '\n').replace(NOT_TEXT, '?');
  if (holdsReason(core, ticket, written)) throw new EngineError('pr_reason', PR_HOLDS_REASON);
  const repos: Target[] = [];
  for (const w of orderedWorktrees(repo, ticket)) {
    try {
      const main = ticket.config!.repos[w.repo]!;
      const remoteUrl = await pr.remoteUrl(main, REMOTE);
      if (!ticket.dry && remoteUrl !== null && !pr.hosted(remoteUrl)) throw new EngineError('pr_remote', `${w.repo}: ${NOT_GITHUB}`);
      const at = remoteUrl === null ? null : await localHead(core, ticket.key, w.repo, w.branch, main);
      const mainDir = at && await git.gitDir(main, main);
      const base = mainDir ? (await git.facts({ path: main, gitDir: mainDir }))?.head : null;
      const tree = at && (await git.commitInfo(at.co, at.head))?.tree;
      repos.push({ repo: w.repo, branch: w.branch, remoteUrl, commit: at?.head ?? null, tree: tree ?? null, ahead: at && base ? await git.ahead(at.co, base, at.head) : null });
    } catch (e) {
      if (!(e instanceof PrError)) throw e;
      throw new EngineError('pr_remote', `${w.repo}: ${e.message}; report again once it can be read`);
    }
  }
  const title = [...`${ticket.key}: ${ticket.title}`.replace(UNPRINTABLE, '')].slice(0, MAX_TITLE).join('');
  keepFile(prFile(ticket, run, 'json'), `${JSON.stringify({ title, body, repos } satisfies Kept)}\n`);
}

/**
 * Whether the pull request's text holds a reason a human gave with an approval in this ticket: one kept on an important change of its
 * approved scope, or on any of its asks. A reason reaches a pull request only inside a decision record, a file of the stage's diff;
 * never in the text drover posts. Only a reason of at least `REASON_WORDS` words or `REASON_CHARS` characters is looked for: a shorter
 * one (`ok`, `needed`) says nothing of its own and cannot be told from prose. Both sides are compared by their letters and digits
 * alone, in lower case, every run of anything else one space (so marks put between a reason's words do not hide it), the reason as
 * words of its own: no letter or digit right before or after it. A reworded reason is not found: the human reads the body at the gate.
 */
function holdsReason(core: Core, ticket: Ticket, text: string): boolean {
  const reasons = [...(readApproved(ticket.key)?.important ?? []).map(i => i.reason), ...core.deps.repo.asksForTicket(ticket.key).map(a => a.why)];
  const words = (of: string): string => of.toWellFormed().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const cleaned = words(text);
  return reasons.map(r => words(r ?? '')).some(r => (r.split(' ').length >= REASON_WORDS || [...r].length >= REASON_CHARS) && standsAlone(cleaned, r));
}

const commits = (ticket: Ticket, run: StageRun): boolean => run.persona !== null && ticket.config!.personas[run.persona]?.can.includes('commit') === true;

/** Whether this stage changed the repo, read from the trees alone, whatever its persona holds: its judged tree is not the shown commit's. */
function changedHere(ticket: Ticket, run: StageRun, r: Target): boolean {
  const judgedTrees = new Map(JSON.parse(judged(ticket, run) ?? '[]') as [string, string][]);
  return judgedTrees.get(r.repo) !== r.tree;
}

/** For a persona that holds `commit`, a repo this stage changed has that committed on top of the shown commit before the push. */
const onTop = (ticket: Ticket, run: StageRun, r: Target): boolean => commits(ticket, run) && changedHere(ticket, run, r);

/**
 * A repo with an origin and nothing to propose: its branch had no commit ahead of the main checkout at the report, and this stage changed
 * no file in it. It is neither pushed nor given a pull request (a hosting service refuses one with no commits). One whose count could
 * not be read is not taken for unchanged, and neither is one this stage changed: a persona without `commit` gets `mayPush`'s ask for it.
 */
const unchanged = (ticket: Ticket, run: StageRun, r: Target): boolean => r.remoteUrl !== null && r.ahead?.commits === 0 && !changedHere(ticket, run, r);

/** Whether the repo has an open pull request of an earlier pass on the origin the gate shows: left as it is, and still watched (watch.ts). */
const stillOpen = (rows: PrRow[], r: Target): boolean => rows.some(row => row.repo === r.repo && row.state === 'open' && row.remoteUrl === r.remoteUrl);

/** What `holdPr` kept for the run; null when there is none. */
export function keptPr(ticket: Ticket, run: StageRun): Kept | null {
  const text = readKept(prFile(ticket, run, 'json'));
  return text === undefined ? null : JSON.parse(text);
}

/**
 * What the pr gate shows: where each branch goes and the commit it is at with what that changes (as the
 * daemon read them at the report; a repo with nothing to propose says so: `unchanged`, and whether a pull request of an earlier pass,
 * among `rows`, the ticket's, stays open), the title, and the body, each of its lines marked (an agent wrote it).
 */
export function prText(ticket: Ticket, run: StageRun, rows: PrRow[]): string {
  const kept = keptPr(ticket, run);
  if (!kept) return NOT_KEPT;
  const n = (count: number, what: string): string => `${count} ${what}${count === 1 ? '' : 's'}`;
  const lines = kept.repos.flatMap(r => (r.remoteUrl === null ? [`${r.repo}: no remote named ${REMOTE}; nothing is pushed`]
    : changedHere(ticket, run, r) && !commits(ticket, run) ? [`${r.repo}: ${NO_COMMIT}`]
    : unchanged(ticket, run, r) ? [`${r.repo}: ${NOT_AHEAD}; ${stillOpen(rows, r) ? 'nothing is pushed; its pull request stays open and is still watched' : 'nothing is pushed and no pull request is opened'}`] : [
    `${r.repo}: push ${r.branch} to ${r.remoteUrl} and open a draft pull request`,
    `${r.repo}: commit ${String(r.commit).slice(0, 12)}, ${r.ahead ? `${n(r.ahead.commits, 'commit')} ahead of the main checkout, ${n(r.ahead.files, 'file')} changed (+${r.ahead.added} -${r.ahead.deleted})`
      : 'what it changes could not be read'}${onTop(ticket, run, r) ? '; what this stage changed is committed on top of it before the push' : ''}`,
  ]));
  return [...(ticket.dry ? ['Dry run: nothing is pushed and no pull request is opened.'] : []), ...lines, `Title: ${kept.title}`, marked(kept.body)].join('\n');
}

/**
 * After the commit of a pr run: each repo the gate showed is pushed and gets its draft pull request,
 * in config order, then `then` (the stage's script and its pass). Only when both hold, read now from
 * the store and the ticket folder: the run's gate approval stands (carried out, as `approval` reads
 * it, or being carried out by this very call: a persona that does not commit passes with it), and the
 * approved ask showed this run's kept text. Otherwise nothing is pushed and the stage goes on
 * (`pr.skip`): so a ticket whose snapshot has no pr gate, or whose gate was raised before texts were
 * kept, pushes nothing. A repo with nothing to propose (`unchanged`) is passed over; when every repo that has an origin is one and none
 * has a pull request open, the stage stops with an ask instead of passing. Entered again (an answered ask, a restart) it skips what its rows say is done.
 */
export async function pushAndOpen(core: Core, ticket: Ticket, run: StageRun, stage: Stage, then: () => Promise<void>): Promise<void> {
  const { repo } = core.deps;
  if (core.hasCheck(run.id)) return; // a step of it is in flight: it goes on when that ends
  const gate = standing(core, run);
  const kept = keptPr(ticket, run);
  // What drover itself showed ends where the agent's summary starts: the summary is not taken for it.
  const skip = ticket.dry ? 'dry run' : !gate ? 'no approved gate for this run'
    : !kept || !gate.body.split(`\n\n${SUMMARY_HEADING}\n`)[0]!.endsWith(prText(ticket, run, repo.prsFor(ticket.key))) ? 'this gate showed no pull request text' : null;
  if (skip === null) {
    const p: Pass = { core, key: ticket.key, runId: run.id, stage, kept: kept!, then };
    // No repo has anything to propose and none has a pull request open: no empty one is opened, and the stage does not pass as if one
    // were. The human decides. With one still open from an earlier pass the stage goes on, to its watch.
    const remotes = kept!.repos.filter(r => r.remoteUrl !== null);
    const rows = repo.prsFor(ticket.key);
    if (remotes.length && remotes.every(r => unchanged(ticket, run, r) && !stillOpen(rows, r))) return askPr(p, NOTHING, NOTHING_BODY(ticket.key), NOTHING_OPTIONS, null);
    return nextRepo(p, 0);
  }
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'pr.skip', reason: skip });
  return then();
}

/** The gate approval a push stands on: carried out (`approval`), or the run's approve being carried out now; the run has not worked since that gate. */
function standing(core: Core, run: StageRun): Ask | undefined {
  const gate = approval(core, run) ?? unappliedGate(core.deps.repo, run);
  return gate?.kind === 'gate' && gate.answer === 'approve' && run.gateAt !== null ? gate : undefined;
}

const rowOf = (p: Pass, t: Target): PrRow | undefined => p.core.deps.repo.prsFor(p.key).find(r => r.repo === t.repo);
const pgidOf = (p: Pass): string => join(ctlDir(p.runId), CHECK_PGID); // where a restarted daemon finds a command to end (recovery.ts)

/**
 * Inside the queue, before a row becomes `pushing`: what would be sent must be what the gate showed and
 * approved, each read now. The trees the run's diff check judged are still the ones the approved ask
 * carries (as `applyDiff` requires before the commit); the branch is at the commit the gate named, or,
 * for a persona that holds `commit`, at the very commit the daemon made for this run on top of it
 * (`madeFor`), and at no other; and that commit's tree is the judged tree of the repo. Else a `PrError`
 * whose fixed text says what differs, and nothing is pushed. A commit hook that changed the stage's
 * commit changes what was judged: `try again` cannot undo that, so the text names the way on.
 */
function mayPush(p: Pass, t: Target, head: string, info: { parents: string[]; tree: string } | null): void {
  const { repo } = p.core.deps;
  const run = repo.getRun(p.runId)!;
  const ticket = p.core.ticket(p.key);
  const trees = judged(ticket, run);
  if (trees === null || standing(p.core, run)?.subject !== trees) {
    throw new PrError('failed', `the worktrees are not what the gate approved (a commit hook may have changed the commit): run drover ticket move ${p.key} pr to be shown the gate again`);
  }
  const own = commits(ticket, run) && head === madeFor(ticket, run, t.repo) && info?.parents.length === 1 && info.parents[0] === t.commit;
  if (head !== t.commit && !own) throw new PrError('failed', 'the branch is not at the commit the gate showed');
  const tree = (JSON.parse(trees) as [string, string][]).find(([name]) => name === t.repo)?.[1];
  if (!info || info.tree !== tree) {
    const what = 'the branch does not hold what the gate approved: this stage\'s approved changes are not committed';
    throw commits(ticket, run) ? new PrError('failed', what) : new Stuck('failed', what, NO_COMMIT_BODY(p.key));
  }
}

/** A refusal `try again` cannot lift (the gate said so: `NO_COMMIT`): its ask offers `cancel` alone, and its `output` is drover's own text that names the way on. */
class Stuck extends PrError {}

/** Before `gh` is told origin's repository again (`find`, `createDraft`): origin is still the one the gate showed, as `nextRepo` asks before a push. */
async function sameOrigin(p: Pass, t: Target, main: string): Promise<void> {
  if (await p.core.deps.pr.remoteUrl(main, REMOTE) !== t.remoteUrl) throw new PrError('failed', `${REMOTE} is not the remote the gate showed`);
}

/**
 * Inside the queue: goes on with the `i`th repo from what its row says; after the last, `then`. A
 * row left `pushing` or `opening` with nothing in flight is `unsure`; an `open` or `pushed` row of
 * another origin than the gate showed says nothing about this one, and counts as none. Else the local
 * branch's commit and origin's URL are read: an `open` row at that commit is done; an origin that is
 * not the one the gate showed is refused; a `pushed` row at that commit goes on to its pull request;
 * anything else is pushed, when it is what the gate approved (`mayPush`).
 */
async function nextRepo(p: Pass, i: number): Promise<void> {
  const { repo, pr, git } = p.core.deps;
  const t = p.kept.repos[i];
  if (!t) return p.then();
  if (t.remoteUrl === null) {
    repo.log({ ticket: p.key, actor: 'daemon', action: 'pr.skip', reason: `${t.repo}: no remote named ${REMOTE}` });
    return nextRepo(p, i + 1);
  }
  if (unchanged(p.core.ticket(p.key), repo.getRun(p.runId)!, t)) {
    repo.log({ ticket: p.key, actor: 'daemon', action: 'pr.skip', reason: `${t.repo}: ${NOT_AHEAD}` });
    return nextRepo(p, i + 1);
  }
  const main = p.core.ticket(p.key).config!.repos[t.repo]!;
  const stored = rowOf(p, t);
  const was = stored && (stored.state === 'open' || stored.state === 'pushed') && stored.remoteUrl !== t.remoteUrl ? undefined : stored;
  const row: PrRow = was ?? { ticket: p.key, repo: t.repo, branch: t.branch, remote: REMOTE, remoteUrl: t.remoteUrl, state: 'new', url: null, number: null, head: null, seen: { comments: [], failedHead: null } };
  if (row.state === 'pushing' || row.state === 'opening') {
    row.state = 'unsure';
    repo.upsertPr(row);
  }
  if (row.state === 'unsure') return lookAt(p, i, row, main);
  const read = async () => {
    const { co, head } = await localHead(p.core, p.key, t.repo, t.branch, main);
    return { head, info: await git.commitInfo(co, head), url: await pr.remoteUrl(main, REMOTE) };
  };
  prJob(p, i, row, read, ({ head, info, url }) => {
    mayPush(p, t, head, info); // first: a row that says the commit is there already does not vouch for what the gate approved
    if (row.state === 'open' && row.head === head) return nextRepo(p, i + 1);
    if (url !== t.remoteUrl) throw new PrError('failed', `${REMOTE} is not the remote the gate showed`);
    if (row.state === 'pushed' && row.head === head) return openPull(p, i, row, main);
    const pushing: PrRow = { ...row, branch: t.branch, remoteUrl: t.remoteUrl, state: 'pushing', head };
    repo.upsertPr(pushing);
    // The URL goes to the driver exactly as the gate showed it, and the commit is the one just checked, by its id: nothing else arrives.
    prJob(p, i, row, () => pr.push(main, REMOTE, t.branch, t.remoteUrl!, head, pgidOf(p)), () => {
      crashPoint('pr.pushed');
      const pushed: PrRow = { ...pushing, state: 'pushed' };
      repo.upsertPr(pushed);
      repo.log({ ticket: p.key, actor: 'daemon', action: 'pr.push', reason: `${t.repo} ${t.branch} -> ${t.remoteUrl} ${head.slice(0, 12)}` });
      openPull(p, i, pushed, main);
    });
  });
}

/** The commit of the repo's branch, read in its worktree, which must still be a folder of its own on that branch. */
async function localHead(core: Core, key: string, name: string, branch: string, main: string): Promise<{ co: Checkout; head: string }> {
  const { repo, git } = core.deps;
  const wt = repo.worktreesFor(key).find(w => w.repo === name);
  const gitDir = wt && ownDir(wt.path) ? await git.gitDir(main, wt.path) : null;
  const co = gitDir ? { path: wt!.path, gitDir } : null;
  const facts = co ? await git.facts(co) : null;
  if (!co || !facts?.head || facts.branch !== branch) throw new PrError('failed', `the commit of ${branch} could not be read in its worktree`);
  return { co, head: facts.head };
}

/**
 * The pull request of a pushed branch: the open one it has, else a new draft with the kept title and
 * body (from a file of the daemon's). Two commands, two jobs: the draft is created only from the
 * queue, where the run and the ticket were just seen live, so none is created after a cancel or a pause.
 */
function openPull(p: Pass, i: number, row: PrRow, main: string): void {
  const { repo, pr } = p.core.deps;
  const t = p.kept.repos[i]!;
  const bodyFile = prFile(p.core.ticket(p.key), repo.getRun(p.runId)!, 'md');
  keepFile(bodyFile, p.kept.body);
  repo.upsertPr({ ...row, state: 'opening' });
  const opened = (ref: { url: string; number: number }, how: string): Promise<void> => {
    crashPoint('pr.opened');
    repo.upsertPr({ ...row, state: 'open', url: ref.url, number: ref.number });
    repo.log({ ticket: p.key, actor: 'daemon', action: 'pr.open', reason: `${t.repo} ${ref.url} (${how})` });
    return nextRepo(p, i + 1);
  };
  prJob(p, i, row, () => sameOrigin(p, t, main).then(() => pr.find(main, t.branch, pgidOf(p))), found => {
    if (found) return opened(found, 'already open');
    prJob(p, i, row, () => sameOrigin(p, t, main).then(() => pr.createDraft(main, { branch: t.branch, title: p.kept.title, bodyFile, pgidFile: pgidOf(p) })), ref => opened(ref, 'draft'));
  });
}

/**
 * An `unsure` row: the daemon looks, writing nothing (the remote's branch, an open pull request), and
 * asks. The ask keeps, as its `subject`, the row that look amounts to; `go on` sets it (`answerPr`).
 * `why`: what made it unsure, when this pass saw it.
 */
function lookAt(p: Pass, i: number, row: PrRow, main: string, why = 'the daemon stopped during a push or a pull request'): void {
  const { pr } = p.core.deps;
  const t = p.kept.repos[i]!;
  const tried = <T>(read: Promise<T>): Promise<T | PrError> => read.catch((e: unknown) => (e instanceof PrError ? e : Promise.reject(e)));
  prJob(p, i, row, async () => ({
    local: (await localHead(p.core, p.key, t.repo, t.branch, main)).head, remote: await tried(sameOrigin(p, t, main).then(() => pr.remoteHead(main, REMOTE, t.branch))), found: await tried(sameOrigin(p, t, main).then(() => pr.find(main, t.branch, pgidOf(p)))),
  }), ({ local, remote, found }) => {
    const at = remote instanceof PrError ? `unknown (${remote.message})` : remote ?? 'nothing';
    const body = `the branch on ${REMOTE} is at ${at}; the local branch is at ${local}\n${
      found instanceof PrError ? `whether a pull request for the branch exists could not be read: ${found.message}`
      : found ? `a pull request for the branch exists: ${found.url}` : 'no pull request for the branch was found'}`;
    const next: PrRow = found && !(found instanceof PrError) ? { ...row, state: 'open', url: found.url, number: found.number, head: typeof remote === 'string' ? remote : null }
      : remote === local ? { ...row, state: 'pushed', head: local } : { ...row, state: 'new', head: null };
    askPr(p, `pr: ${t.repo}: ${why}`, body, PR_UNSURE_OPTIONS, JSON.stringify(next));
  });
}

/**
 * Runs `work` outside the queue as the run's one job, and `apply` with what it gave inside the queue.
 * Nothing here ends a command that was started (a push cannot be taken back): a job ended meanwhile
 * (a pause, a cancel) is not applied, its row stays as written, and the stage is entered again if the
 * ticket is active by then. Discarded too when the run or the ticket moved on. A push or `gh` records
 * its process group (`pgidOf`), so a daemon started after this one was killed ends it before it looks.
 *
 * A `PrError`: a push that may have arrived (`unsure`) is looked at and asked about; any other puts
 * the row back to `back`, its state before the step, and raises one ask with the output. Whatever
 * else throws, `then` included, fails the run.
 */
function prJob<T>(p: Pass, i: number, back: PrRow, work: () => Promise<T>, apply: (found: T) => void | Promise<void>): void {
  const { core } = p;
  const { repo } = core.deps;
  const t = p.kept.repos[i]!;
  const outcome = work().then(value => ({ value }), (error: unknown) => ({ error }));
  core.startJob(p.runId, { outcome, kill() {} }, async out => {
    const run = repo.getRun(p.runId)!;
    const ticket = core.ticket(p.key);
    const live = (run.state === 'checking' || run.state === 'waiting_gate') && ticket.state === 'active';
    try {
      if (!out) return live ? await pushAndOpen(core, ticket, run, p.stage, p.then) : undefined;
      if (!live) return repo.log({ ticket: p.key, actor: 'daemon', action: 'pr.discard', reason: `${t.repo}: run is ${run.state}, ticket is ${ticket.state}` });
      if ('error' in out) throw out.error;
      await apply(out.value);
    } catch (e) {
      if (!(e instanceof PrError)) {
        core.failRun(ticket, run, e);
        const gate = unappliedGate(repo, run); // a gate's answer is over all the same, recorded once (as `pass` in stage-diff.ts)
        if (gate) logApplied(repo, gate);
        return;
      }
      if (e.code === 'unsure') {
        const unsure: PrRow = { ...rowOf(p, t)!, state: 'unsure' };
        repo.upsertPr(unsure);
        return lookAt(p, i, unsure, ticket.config!.repos[t.repo]!, e.message);
      }
      repo.upsertPr(back);
      repo.log({ ticket: p.key, actor: 'daemon', action: 'pr.fail', reason: `${t.repo}: ${e.message}` });
      if (e instanceof Stuck) return askPr(p, `pr: ${t.repo}: ${e.message}`, e.output, NOTHING_OPTIONS, null);
      askPr(p, `pr: ${t.repo}: ${e.message}`, e.output === '' ? '' : marked(e.output.slice(-MAX_OUTPUT)), PR_OPTIONS, null);
    }
  });
}

function askPr(p: Pass, title: string, body: string, options: readonly string[], subject: string | null): void {
  const { repo } = p.core.deps;
  repo.atomically(() => {
    ticketTo(repo, p.key, 'waiting_human');
    insertAsk(p.core, { ticket: p.key, runId: p.runId, type: 'choice', title, body, options: [...options], kind: 'pr', subject }, 'daemon');
  });
}

/**
 * The answer to a pr ask, from `answer` or from recovery: `cancel` cancels; `go on` sets the row to
 * what the look found (the ask's `subject`); then, as for `try again`, the stage is entered again
 * where it was: through the gate's answer it was carrying out, else through `finishStage`, which
 * commits nothing twice and comes back to `pushAndOpen`. The ask is marked applied with the first state write.
 */
export async function answerPr(core: Core, ticket: Ticket, run: StageRun, answered: Ask): Promise<void> {
  if (run.stageId === 'watch') return answerWatch(core, ticket, run, answered); // the watch's own ask of this kind (watch.ts)
  if (answered.answer === 'cancel') return cancel(core, ticket, answered);
  const { repo } = core.deps;
  const stage = core.stage(ticket, run.stageId);
  repo.atomically(() => {
    if (answered.subject !== null) repo.upsertPr(JSON.parse(answered.subject));
    ticketTo(repo, ticket.key, 'active');
    logApplied(repo, answered);
  });
  const gate = unappliedGate(repo, run);
  if (gate) return applyGateAnswer(core, ticket, run, stage, gate);
  return finishStage(core, ticket, run, stage, run.proof ?? 'reported', run.summary ?? '', 'human');
}

/**
 * When the daemon starts: a row left `pushing` or `opening` is one whose command nobody saw end. It
 * becomes `unsure`, and the stage, entered again, asks before anything is sent (`lookAt`). A row whose
 * run has work in flight in this engine is its own and is left.
 */
export function recoverPrs(core: Core): void {
  const { repo } = core.deps;
  for (const { key } of repo.ticketRows()) {
    const run = openRun(repo, key);
    if (run && core.hasCheck(run.id)) continue;
    for (const row of repo.prsFor(key).filter(r => r.state === 'pushing' || r.state === 'opening')) {
      repo.upsertPr({ ...row, state: 'unsure' });
      repo.log({ ticket: key, actor: 'daemon', action: 'recover.pr', reason: `${row.repo}: was ${row.state}` });
    }
  }
}
