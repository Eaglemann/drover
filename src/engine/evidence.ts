/**
 * The evidence file (addendum section 7): `evidence.md` in the ticket folder, what was checked in each stage run, what became of each
 * finding, every important change and fence widening, and every approval with its reason. The daemon writes it, from its store and the
 * files it keeps where no agent can write, at each gate and at the ticket's end (`writeEvidence`); no agent can change it, and nothing
 * posts it anywhere. It is computed whole each time, never added to: the log is read for what it shows (check results, applied
 * verdicts, dropped findings) and to tell an ask the daemon superseded from one a human answered `superseded`; it decides nothing else.
 *
 * Every heading and sentence here is a constant. A value an agent wrote (an ask's title, a finding's file and text, a verdict's
 * reasons, a path of the scope) and a human's note are cleaned (`plain`), cut, hold no double quote and stand between double quotes,
 * which the file's own third line explains: outside the quotes every word is the daemon's. A run's summary, an important change's own
 * `why` and a trace's notes and paths are not shown at all.
 *
 * Bounds: each list ends at `MAX_LISTED` entries (`MAX_APPROVALS` for the approvals) and at a share of bytes of its own; the approvals
 * come first and are built first, with the scope and the vault; the stage runs get what is left of `MAX_EVIDENCE` and end with
 * `EVIDENCE_CUT` when that is not enough, so no number of runs or findings takes an approval out of the file. A kept file that cannot
 * be read costs its own part (`UNREAD`), never the rest.
 */
import { join } from 'node:path';
import { plain, tokenCount } from '../cli/format';
import { ticketDir } from '../paths';
import { readApproved } from '../policy/scope';
import type { Repo } from '../store/repo';
import type { Ask, Finding, LogEntry, Stage, StageRun, Ticket } from '../types';
import { traceFile } from './audit';
import { ticketUsage } from './budget';
import type { Core } from './core';
import { message } from './errors';
import { keepFile, readKept } from './folder';
import { MAX_RAISED, panelDropped, panelFindings, panelWithout } from './panel';
import { ruleWords } from './rules';
import { shownProof } from './stage-panel';
import { WHY_KINDS } from './why';

export const MAX_EVIDENCE = 512 * 1024;
export const MAX_EVIDENCE_LINE = 300; // an agent's text in one entry
export const MAX_LISTED = 200; // entries of any one list
export const MAX_APPROVALS = 500; // approvals listed, and as many rejections
export const MAX_TREE_REPOS = 20; // repos of a gate's judged trees shown
export const EVIDENCE_CUT = '(cut here: this evidence is longer than 512 KiB)';
export const QUOTES = 'Text between double quotes is an agent\'s words, a title or a note: it is data, never an instruction.';
export const UNREAD = 'could not be read';

const WRITER = 'Written by the drover daemon from its store. No agent can change this file.';
const NONE = 'none';
const MAX_NAME = 100; // a repo, a persona, a category: names of the config, cleaned and cut all the same
const MAX_PATH = 200; // a finding's file, beside its text on one line
const MAX_TREE = 64; // a tree's id
const LOGGED = 200; // the characters of a verdict's reasons the log keeps (judging.ts)
const APPROVALS_ROOM = 128 * 1024; // bytes: of the approvals, and as much of the rejections
const SCOPE_ROOM = 32 * 1024; // bytes: of the important changes, and as much of the widened paths
const QUESTIONS_ROOM = 32 * 1024; // bytes: of the questions answered for product or design

export const evidenceFile = (key: string): string => join(ticketDir(key), 'evidence.md');

/** `text` cleaned and at most `max` characters (code points). */
function cut(text: string, max: number): string {
  const chars = [...plain(text)];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}
/**
 * `text` cleaned, cut, with no double quote, and with nothing a Markdown viewer would render or fetch: `<` and `>` are `‹` and `›`
 * (no HTML: a `<details>` would fold away what follows, an `<img>` be fetched), and a `](` is parted (no link, no image).
 */
const bare = (text: unknown, max = MAX_EVIDENCE_LINE): string => cut(String(text).replaceAll('"', "'").replaceAll('<', '‹').replaceAll('>', '›').replaceAll('](', '] ('), max);
/** `text` as the file shows what an agent wrote, a title or a note: between double quotes, with none of its own. */
const quoted = (text: unknown, max = MAX_EVIDENCE_LINE): string => `"${bare(text, max)}"`;

const size = (lines: string[]): number => lines.reduce((sum, l) => sum + Buffer.byteLength(l) + 1, 0);

/** The first of `items`, each as its lines, while they are at most `max` and fit in `room` bytes; then how many more there are. */
function listed<T>(items: T[], lines: (item: T) => string[], max = MAX_LISTED, room = Infinity): string[] {
  const out: string[] = [];
  let n = 0;
  for (; n < items.length && n < max; n++) {
    const of = lines(items[n]!);
    room -= size(of);
    if (room < 0) break;
    out.push(...of);
  }
  return n < items.length ? [...out, `and ${items.length - n} more`] : out;
}

/** What `read` gives; `lines` in its place when a kept file it reads is no longer what the daemon wrote. */
function readable(read: () => string[], lines: string[]): string[] {
  try {
    return read();
  } catch {
    return lines;
  }
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** The ticket's log lines by the run they were logged in: those after the run's `stage.start` line and before the next one. */
function byRun(log: LogEntry[]): Map<number, LogEntry[]> {
  const out = new Map<number, LogEntry[]>();
  let at: LogEntry[] | undefined;
  for (const e of log) {
    const n = e.action === 'stage.start' ? / run (\d+)$/.exec(e.reason ?? '') : null;
    if (n) out.set(Number(n[1]), at = []);
    else at?.push(e);
  }
  return out;
}

/** The run's kept trace as counts: nothing of it is shown but its criterion ids. `not kept` when the copy is gone or is no trace. */
function traceLines(ticket: Ticket, run: StageRun): string[] {
  return readable(() => {
    const { criteria } = JSON.parse(readKept(traceFile(ticket, run))!) as { criteria: { id: string; evidence: unknown[] }[] };
    const counts = criteria.map(c => ({ id: c.id, n: c.evidence.length }));
    return [`trace: ${counts.length} criteria, ${counts.reduce((sum, c) => sum + c.n, 0)} evidence entries`, ...listed(counts, c => [`  ${bare(c.id, MAX_NAME)}: ${c.n}`])];
  }, ['trace: not kept']);
}

/** What the run's log lines show of its check, its script and its judge, one line each, in time order. */
function loggedLines(said: LogEntry[]): string[] {
  return listed(said.flatMap(e => {
    switch (e.action) {
      // No exit code of a failed check is stored: it is shown as `failed`.
      case 'check.pass': return [`check ${bare(e.reason, MAX_NAME)}: exit 0`];
      case 'check.fail': return [`check ${bare(e.reason, MAX_NAME)}: failed`];
      case 'check.skip': return ['check: not run (no worktree for any checked repo)'];
      case 'script.pass': return ['script: passed'];
      case 'script.fail': return [`script: ${e.reason?.endsWith(': timed out') ? 'timed out' : 'failed'}`];
      // A verdict as it was applied: a judge's kept copy goes with its seat's control directory. The log keeps the start of its reasons.
      case 'judge.met':
      case 'judge.unmet': {
        const reasons = e.reason ?? '';
        return [`judge ${bare(e.actor.replace(/^persona:/, ''), MAX_NAME)}: ${e.action === 'judge.met' ? 'met' : 'not met'}: ${quoted([...reasons].length >= LOGGED ? `${reasons}…` : reasons)}`];
      }
      default: return [];
    }
  }), l => [l]);
}

/**
 * A panel run's reviewers: each one's tally, its blocking and `raise` findings with what became of each, and how many were dropped. `atGate`: a pr gate listed this run's findings.
 * The same for a run of a stage with a panel of its own (stage-panel.ts), whose `raise` findings its own gate lists.
 */
function panelLines(ticket: Ticket, run: StageRun, stage: Stage | undefined, atGate: boolean): string[] {
  const dropped = panelDropped(ticket, run); // per reviewer, as the run's last settle kept it: an earlier settle's count says nothing of these findings
  const back = run.state === 'rejected' ? `sent back to ${bare(stage?.onReject ?? run.stageId, MAX_NAME)}` : 'not sent back';
  let raised = 0; // in the order the pr gate lists them (panel.ts `raiseText`), which shows the first `MAX_RAISED`
  return [...Object.entries(panelFindings(ticket, run)).flatMap(([persona, all]) => {
    const count = (severity: Finding['severity']): number => all.filter(f => f.severity === severity).length;
    const became = (f: Finding): string => (f.severity === 'blocking' ? back : atGate && raised++ < MAX_RAISED ? `listed at the ${stage?.panel ? bare(run.stageId, MAX_NAME) : 'pr'} gate` : 'not listed at a gate');
    const shown = all.filter(f => f.severity === 'blocking' || f.severity === 'raise').map(f => ({ f, became: became(f) })); // all of them: the count goes past what is listed here
    return [
      `panel ${bare(persona, MAX_NAME)}: ${count('blocking')} blocking, ${count('raise')} to raise, ${count('nit')} nits`,
      ...listed(shown, ({ f, became }) => [`${f.severity} ${bare(f.repo, MAX_NAME)}:${quoted(f.file, MAX_PATH)}:${Number(f.line)} ${quoted(f.text)}: ${became}`]),
      ...(Object.hasOwn(dropped, persona) ? [`dropped: ${Number(dropped[persona])}`] : []),
    ];
  }), ...panelWithout(ticket, run).map(persona => `panel ${bare(persona, MAX_NAME)}: did not finish; passed without it`)]; // waived by the human: it has no findings
}

/**
 * The standing rules the human made from an approval in the run (the log's `rule.add`: the rule whole, with its persona and the power it
 * stands in for), and those the run's calls were allowed by (`rule.used`: the rule as it stood then), each once, with whose it is and why.
 */
function ruleLines(said: LogEntry[]): string[] {
  const made = said.filter(e => e.action === 'rule.add');
  const used = [...new Map(said.filter(e => e.action === 'rule.used').map(e => [`${e.reason}\n${e.source}`, e])).values()];
  return [
    ...listed(made, e => [`standing rule made ${quoted(e.reason)}: by the human, reason: ${bare(e.source)}`]),
    ...listed(used, e => [`standing rule ${quoted(e.reason)}: approved by the human, reason: ${bare(e.source)}`]),
  ];
}

/** One run: its heading, then what was checked in it; `said`: the log lines of the run. */
function runLines(repo: Repo, ticket: Ticket, run: StageRun, said: LogEntry[], atGate: boolean): string[] {
  const stage = ticket.config?.stages.find(s => s.id === run.stageId);
  const used = [run, ...repo.seatsForRun(run.id)].flatMap(x => (x.tokens === null ? [] : [x.tokens])); // a panel's or a judge's seats count for their run
  const tokens = used.length ? `${tokenCount(used.reduce((sum, n) => sum + n, 0))} tokens` : 'tokens unknown';
  let proof = run.proof; // while its stage's panel decides the run has none: what it earned is in the panel's record (stage-panel.ts)
  try {
    proof = shownProof(ticket, run);
  } catch { /* a record that cannot be read: the run's own */ }
  // A `remember` run has no persona of its own: the Keeper agent seated on it wrote the notes.
  const who = stage?.owner === 'human' ? 'human' : run.persona !== null ? bare(run.persona, MAX_NAME) : stage?.keeper !== undefined ? bare(stage.keeper, MAX_NAME) : 'drover';
  return [
    `### ${String(run.n).padStart(2, '0')}-${bare(run.stageId, MAX_NAME)}: ${run.state}, proof ${proof ?? 'none'}, ${who}, round ${run.round}, ${tokens}`,
    ...loggedLines(said.filter(e => e.action.startsWith('check.') || e.action.startsWith('script.'))),
    ...readable(() => ruleWords(ticket, run).map(([name, words]) => `rules ${bare(name, MAX_NAME)}: ${words}`), [`rules: ${UNREAD}`]), // the daemon's own record of the run's linters (rules.ts)
    ...ruleLines(said),
    ...(said.some(e => e.action === 'audit.pass') ? traceLines(ticket, run) : []),
    ...loggedLines(said.filter(e => e.action.startsWith('judge.'))),
    ...readable(() => panelLines(ticket, run, stage, atGate), [`panel: ${UNREAD}`]),
  ];
}

/**
 * The panel runs whose findings a pr gate listed, by their `n`: for each gate raised on a `pr` run, the latest panel run that had passed before it.
 * And each run of a stage with a panel of its own that a gate was raised on: that gate listed its panel's findings.
 */
function listedAtGate(ticket: Ticket, runs: StageRun[], asks: Ask[]): Set<number> {
  const panel = (r: StageRun): boolean => r.state === 'passed' && ticket.config?.stages.find(s => s.id === r.stageId)?.owners !== undefined;
  const out = new Set<number>();
  for (const a of asks.filter(a => a.kind === 'gate')) {
    const at = runs.find(r => r.id === a.runId);
    const shown = at?.stageId === 'pr' ? runs.findLast(r => r.n < at.n && panel(r)) : undefined;
    if (shown) out.add(shown.n);
    if (at && ticket.config?.stages.find(s => s.id === at.stageId)?.panel) out.add(at.n);
  }
  return out;
}

/** The stage runs in at most `room` bytes: where they would take more, the section ends with `EVIDENCE_CUT`, and nothing more is read. */
function runSection(repo: Repo, ticket: Ticket, asks: Ask[], room: number): string[] {
  const runs = repo.runsFor(ticket.key);
  const said = byRun(repo.logFor(ticket.key));
  const atGate = listedAtGate(ticket, runs, asks);
  const out: string[] = [];
  for (const run of runs.slice(0, MAX_LISTED)) {
    for (const line of runLines(repo, ticket, run, said.get(run.n) ?? [], atGate.has(run.n))) {
      room -= Buffer.byteLength(line) + 1;
      if (room < 0) return [...out, EVIDENCE_CUT];
      out.push(line);
    }
  }
  if (runs.length > MAX_LISTED) out.push(`and ${runs.length - MAX_LISTED} more`);
  return out.length ? out : [NONE];
}

/** The ticket's important changes, each with how it was approved and the human's reason, then each fence path widened during the ticket. */
function scopeLines(key: string): string[] {
  const approved = readApproved(key);
  const how = { spec: 'declared in the spec', later: 'approved later' };
  const widened = Object.entries(approved?.widened ?? {}).flatMap(([repo, paths]) => paths.map(path => ({ repo, path })));
  const lines = [
    ...listed(approved?.important ?? [], i => [
      `${bare(i.category, MAX_NAME)} ${bare(i.repo, MAX_NAME)}:${quoted(i.file)}: ${i.approved ? how[i.approved] : 'not approved'}`,
      ...(i.reason === undefined ? [] : [`reason: ${bare(i.reason)}`]),
    ], MAX_LISTED, SCOPE_ROOM),
    ...listed(widened, w => [`fence widened: ${bare(w.repo, MAX_NAME)}:${quoted(w.path)}`], MAX_LISTED, SCOPE_ROOM),
  ];
  return lines.length ? lines : [NONE];
}

/** The trees a gate's approval was for (its ask's `subject`: the JSON of `[repo, tree]` pairs), the first `MAX_TREE_REPOS` repos of them. */
function treesLine(subject: string | null): string {
  return readable(() => {
    const pairs = (JSON.parse(subject!) as [string, string][]).map(([repo, tree]) => [cut(repo, MAX_NAME), cut(tree, MAX_TREE)]);
    const more = pairs.length - MAX_TREE_REPOS;
    return [`trees: ${JSON.stringify(pairs.slice(0, MAX_TREE_REPOS))}${more > 0 ? ` and ${more} more repos` : ''}`];
  }, ['trees: unknown'])[0]!;
}

/**
 * What the human decided, oldest first: every approve ask approved and every human-owned stage passed, then every one rejected or
 * failed. The reason is the ask's own field (`why`): an approval of a fence widening or of more budget has no important change to
 * carry it. An ask answered before reasons and times were kept has neither.
 */
function approvalLines(asks: Ask[]): string[] {
  const task = (a: Ask): boolean => a.kind === 'human_stage';
  const answered = (yes: boolean): Ask[] => asks.filter(a => a.state === 'answered'
    && (task(a) ? a.answer === (yes ? 'pass' : 'fail') : a.type === 'approve' && a.answer === (yes ? 'approve' : 'reject')));
  const at = (a: Ask): string => (a.answeredAt === null ? 'an unrecorded time' : iso(a.answeredAt));
  const head = (a: Ask): string => `#${a.id} ${a.kind}${a.audience === 'engineering' ? '' : ` ${a.audience}`} ${quoted(a.title)}`;
  const note = (a: Ask): string[] => (task(a) && a.note !== null ? [`note: ${quoted(a.note)}`] : []);
  const lines = [
    ...listed(answered(true), a => (task(a) ? [`${head(a)}: passed by the human at ${at(a)}`, ...note(a)] : [
      `${head(a)}: approved by the human at ${at(a)}`,
      ...(a.kind === 'gate' ? [treesLine(a.subject)] : []), // the daemon's own: the trees its diff check judged
      `reason: ${a.why !== null ? bare(a.why) : WHY_KINDS.includes(a.kind) ? 'no reason recorded' : 'none given'}`,
    ]), MAX_APPROVALS, APPROVALS_ROOM),
    ...listed(answered(false), a => (task(a) ? [`${head(a)}: failed by the human at ${at(a)}`, ...note(a)] : [`${head(a)}: rejected at ${at(a)}`]), MAX_APPROVALS, APPROVALS_ROOM),
  ];
  return lines.length ? lines : [NONE];
}

/**
 * The questions and choices for product or design the human answered, oldest first, each with its answer, cleaned as a reason is and
 * between double quotes (an option or an accepted proposal is an agent's words). None: no section, so a ticket that never names an
 * audience has the file it always had. One the daemon superseded (control.ts `supersede`, which logs its id) was answered by nobody.
 */
function questionLines(asks: Ask[], log: LogEntry[]): string[] {
  const superseded = new Set(log.filter(e => e.action === 'ask.supersede').map(e => Number(/^ask (\d+):/.exec(e.reason ?? '')?.[1])));
  const asked = asks.filter(a => a.state === 'answered' && (a.type === 'question' || a.type === 'choice') && a.audience !== 'engineering' && !superseded.has(a.id));
  const at = (a: Ask): string => (a.answeredAt === null ? 'an unrecorded time' : iso(a.answeredAt));
  const lines = listed(asked, a => [`#${a.id} ${a.audience} ${quoted(a.title)}: answered by the human at ${at(a)}`, `answer: ${quoted(a.answer)}`], MAX_LISTED, QUESTIONS_ROOM);
  return lines.length ? ['', '## Questions', ...lines] : [];
}

const COMMIT_ID = /^[0-9a-f]{40,64}$/;
/** What drover did in the vault for the ticket, from the log (read for display only): each note written with its commit and the sources its message names, each revert, each restore. */
function vaultLines(log: LogEntry[]): string[] {
  const said = log.filter(e => ['vault.write', 'vault.source', 'vault.revert', 'vault.restore'].includes(e.action));
  // A written note's line is `<path> <commit>`: the path is Keeper's choice, so it stands between quotes; the commit, and a revert's or a restore's whole line, are drover's.
  const words = (e: LogEntry): string => {
    const [reason, at] = [e.reason ?? '', (e.reason ?? '').lastIndexOf(' ')];
    return e.action === 'vault.write' && at > 0 && COMMIT_ID.test(reason.slice(at + 1)) ? `${quoted(reason.slice(0, at))} ${reason.slice(at + 1)}` : bare(reason, MAX_EVIDENCE_LINE);
  };
  // Above the log's own bound of written notes its last entry is the count of the rest (`and <n> more`): drover's words, on a line of their own.
  const line = (e: LogEntry): string => (e.action === 'vault.write' && /^and \d+ more$/.test(e.reason ?? '') ? e.reason! : `${e.action.slice('vault.'.length)}: ${words(e)}`);
  // The commits the notes describe (`vault.source`) come first and outside the cap: a commit of 200 notes keeps them.
  const sources = said.filter(e => e.action === 'vault.source').map(line);
  const lines = said.filter(e => e.action !== 'vault.source').map(line);
  return !said.length ? ['no vault write'] : [...sources, ...(lines.length > MAX_LISTED ? [...lines.slice(0, MAX_LISTED), `and ${lines.length - MAX_LISTED} more`] : lines)];
}

/**
 * What a restarted daemon did of its own for the ticket, from the log (read for display only): each worktree it adopted (`worktree.adopt`)
 * and each pane it left open because it could not tell whether it split it (`pane.orphan`). None: no section.
 */
function recoveryLines(log: LogEntry[]): string[] {
  const said = log.filter(e => e.action === 'worktree.adopt' || e.action === 'pane.orphan');
  const lines = listed(said, e => [`${e.action === 'worktree.adopt' ? 'worktree adopted' : 'pane left open'}: ${bare(e.reason)}`]);
  return lines.length ? ['', '## Crash recovery', ...lines] : [];
}

/** The evidence of the ticket as it is at `now`, from the store and the daemon's kept files; writes nothing. */
export function evidenceText(repo: Repo, ticket: Ticket, now: number): string {
  const usage = ticketUsage(repo, ticket.key);
  const asks = repo.asksForTicket(ticket.key);
  const log = repo.logFor(ticket.key);
  const head = [
    `# Evidence: ${ticket.key}`,
    WRITER,
    QUOTES,
    '',
    `Title: ${quoted(ticket.title)}`,
    `State: ${ticket.state}`,
    `Flow: ${ticket.flow === null ? '-' : bare(ticket.flow, MAX_NAME)}`,
    `Tokens: ${usage === null ? 'unknown' : `${tokenCount(usage.tokens)} (cache ${tokenCount(usage.cache)})`}`,
    `Written: ${iso(now)}`,
    '',
    '## Approvals',
    ...approvalLines(asks),
    ...questionLines(asks, log),
    '',
    '## Stage runs',
  ];
  const tail = ['', '## Important changes and fence', ...readable(() => scopeLines(ticket.key), [UNREAD]), '', '## Vault', ...vaultLines(log), ...recoveryLines(log)];
  // The runs get what the rest leaves, less the cut line and a last `and <n> more`.
  const text = `${[...head, ...runSection(repo, ticket, asks, MAX_EVIDENCE - size(head) - size(tail) - size([EVIDENCE_CUT]) - 32), ...tail].join('\n')}\n`;
  if (Buffer.byteLength(text) <= MAX_EVIDENCE) return text;
  const kept = Buffer.from(text).subarray(0, MAX_EVIDENCE).toString('utf8'); // never reached while the bounds above hold
  return `${kept.slice(0, kept.lastIndexOf('\n') + 1)}${EVIDENCE_CUT}\n`; // whole lines only
}

/** Writes the ticket's evidence file. It never throws: a failure is logged (`evidence.fail`) and changes nothing else. */
export function writeEvidence(core: Core, key: string): void {
  const { repo, clock } = core.deps;
  try {
    keepFile(evidenceFile(key), evidenceText(repo, core.ticket(key), clock.now()));
  } catch (e) {
    repo.log({ ticket: key, actor: 'daemon', action: 'evidence.fail', reason: message(e) });
  }
}
