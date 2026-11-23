/**
 * The evidence file (addendum section 7): `evidence.md` in the ticket folder, what was checked in each stage run, what became of each
 * finding, every important change and fence widening, and every approval with its reason. The daemon writes it, from its store and the
 * files it keeps where no agent can write, at each gate and at the ticket's end (`writeEvidence`); no agent can change it, and nothing
 * posts it anywhere. It is computed whole each time, never added to: the log is read only for what it shows (check results, applied
 * verdicts, dropped findings), and decides nothing.
 *
 * Every heading and sentence here is a constant. A value an agent wrote (a ticket's or an ask's title, a finding's file and text, a
 * verdict's reasons, a path of the scope) is cleaned (`plain`), cut, and holds no double quote; an agent's words stand between double
 * quotes, so what follows the last one on a line is the daemon's. A run's summary, an important change's own `why` and a trace's notes
 * and paths are not quoted at all. Each list ends at `MAX_LISTED` entries and the whole text at `MAX_EVIDENCE` bytes.
 */
import { join } from 'node:path';
import { plain, tokenCount } from '../cli/format';
import { ticketDir } from '../paths';
import { readApproved } from '../policy/scope';
import type { Repo } from '../store/repo';
import type { Ask, LogEntry, Stage, StageRun, Ticket } from '../types';
import { traceFile } from './audit';
import { ticketUsage } from './budget';
import type { Core } from './core';
import { message } from './errors';
import { keepFile, readKept } from './folder';
import { panelFindings } from './panel';
import { ruleWords } from './rules';
import { WHY_KINDS } from './why';

export const MAX_EVIDENCE = 512 * 1024;
export const MAX_EVIDENCE_LINE = 300; // an agent's text in one entry
export const MAX_LISTED = 200; // entries of any one list
export const EVIDENCE_CUT = '(cut here: this evidence is longer than 512 KiB)';

const WRITER = 'Written by the drover daemon from its store. No agent can change this file.';
const NONE = 'none';
const MAX_NAME = 100; // a repo, a persona, a category: names of the config, cleaned and cut all the same
const MAX_PATH = 200; // a finding's file, beside its text on one line
const MAX_TREES = 500; // a gate's judged trees, `[repo, tree]` pairs

export const evidenceFile = (key: string): string => join(ticketDir(key), 'evidence.md');

/** `text` cleaned and at most `max` characters (code points). */
function cut(text: string, max: number): string {
  const chars = [...plain(text)];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}
/** `text` as the file shows what an agent wrote: cleaned, cut, and with no double quote. */
const bare = (text: unknown, max = MAX_EVIDENCE_LINE): string => cut(String(text).replaceAll('"', "'"), max);
const quoted = (text: unknown): string => `"${bare(text)}"`;

/** The first `MAX_LISTED` of `items`, each as its lines, then how many more there are. */
function listed<T>(items: T[], lines: (item: T) => string[]): string[] {
  const more = items.length - MAX_LISTED;
  return [...items.slice(0, MAX_LISTED).flatMap(lines), ...(more > 0 ? [`and ${more} more`] : [])];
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
  try {
    const { criteria } = JSON.parse(readKept(traceFile(ticket, run))!) as { criteria: { id: string; evidence: unknown[] }[] };
    const counts = criteria.map(c => ({ id: c.id, n: c.evidence.length }));
    return [`trace: ${counts.length} criteria, ${counts.reduce((sum, c) => sum + c.n, 0)} evidence entries`, ...listed(counts, c => [`  ${bare(c.id, MAX_NAME)}: ${c.n}`])];
  } catch {
    return ['trace: not kept'];
  }
}

/** One run: its heading, then what was checked in it, in the order of the kinds; `said`: the log lines of the run. */
function runLines(repo: Repo, ticket: Ticket, run: StageRun, stage: Stage | undefined, said: LogEntry[]): string[] {
  const used = [run, ...repo.seatsForRun(run.id)].flatMap(x => (x.tokens === null ? [] : [x.tokens])); // a panel's or a judge's seats count for their run
  const tokens = used.length ? `${tokenCount(used.reduce((sum, n) => sum + n, 0))} tokens` : 'tokens unknown';
  const lines = [`### ${String(run.n).padStart(2, '0')}-${bare(run.stageId, MAX_NAME)}: ${run.state}, proof ${run.proof ?? 'none'}, ${run.persona === null ? 'drover' : bare(run.persona, MAX_NAME)}, round ${run.round}, ${tokens}`];
  // No exit code of a failed check is stored: it is shown as `failed`.
  lines.push(...listed(said.filter(e => e.action === 'check.pass' || e.action === 'check.fail'), e => [`check ${bare(e.reason, MAX_NAME)}: ${e.action === 'check.pass' ? 'exit 0' : 'failed'}`]));
  lines.push(...ruleWords(ticket, run).map(([name, words]) => `rules ${bare(name, MAX_NAME)}: ${words}`)); // the daemon's own record of the run's linters (rules.ts)
  if (said.some(e => e.action === 'audit.pass')) lines.push(...traceLines(ticket, run));
  // A verdict as it was applied (`judge.met`, `judge.unmet`): a judge's kept copy goes with its seat's control directory.
  lines.push(...listed(said.filter(e => e.action === 'judge.met' || e.action === 'judge.unmet'),
    e => [`judge ${bare(e.actor.replace(/^persona:/, ''), MAX_NAME)}: ${e.action === 'judge.met' ? 'met' : 'not met'}: ${quoted(e.reason ?? '')}`]));
  const dropped = new Map<string, number>(); // per reviewer, as its last `panel.drop` line says
  for (const e of said) {
    const m = e.action === 'panel.drop' ? /^(.*): (\d+) dropped$/.exec(e.reason ?? '') : null;
    if (m) dropped.set(m[1]!, Number(m[2]));
  }
  const back = `sent back to ${bare(stage?.onReject ?? run.stageId, MAX_NAME)}`;
  const atGate = run.state === 'passed' && ticket.config!.stages.some(s => s.id === 'pr'); // as `raiseText` lists them (panel.ts)
  for (const [persona, all] of Object.entries(panelFindings(ticket, run))) {
    const count = (severity: string): number => all.filter(f => f.severity === severity).length;
    lines.push(`panel ${bare(persona, MAX_NAME)}: ${count('blocking')} blocking, ${count('raise')} to raise, ${count('nit')} nits`);
    lines.push(...listed(all.filter(f => f.severity === 'blocking' || f.severity === 'raise'), f => {
      const became = f.severity === 'blocking' ? (run.state === 'rejected' ? back : 'not sent back') : atGate ? 'listed at the pr gate' : 'not listed at a gate';
      return [`${f.severity} ${bare(f.repo, MAX_NAME)}:${bare(f.file, MAX_PATH)}:${Number(f.line)} ${quoted(f.text)}: ${became}`];
    }));
    if (dropped.has(persona)) lines.push(`dropped: ${dropped.get(persona)}`);
  }
  return lines;
}

/** The ticket's important changes, each with how it was approved and the human's reason, then each fence path widened during the ticket. */
function scopeLines(key: string): string[] {
  const approved = readApproved(key);
  const how = { spec: 'declared in the spec', later: 'approved later' };
  const widened = Object.entries(approved?.widened ?? {}).flatMap(([repo, paths]) => paths.map(path => ({ repo, path })));
  const lines = [
    ...listed(approved?.important ?? [], i => [
      `${bare(i.category, MAX_NAME)} ${bare(i.repo, MAX_NAME)}:${bare(i.file)}: ${i.approved ? how[i.approved] : 'not approved'}`,
      ...(i.reason === undefined ? [] : [`reason: ${bare(i.reason)}`]),
    ]),
    ...listed(widened, w => [`fence widened: ${bare(w.repo, MAX_NAME)}:${bare(w.path)}`]),
  ];
  return lines.length ? lines : [NONE];
}

/**
 * Every approve ask a human approved, oldest first, then every one rejected. The reason is the ask's own field (`why`): an approval of a
 * fence widening or of more budget has no important change to carry it. An ask answered before reasons and times were kept has neither.
 */
function approvalLines(asks: Ask[]): string[] {
  const answered = (answer: string): Ask[] => asks.filter(a => a.type === 'approve' && a.state === 'answered' && a.answer === answer);
  const at = (a: Ask): string => (a.answeredAt === null ? 'an unrecorded time' : iso(a.answeredAt));
  const head = (a: Ask): string => `#${a.id} ${a.kind} ${quoted(a.title)}`;
  const lines = [
    ...listed(answered('approve'), a => [
      `${head(a)}: approved by the human at ${at(a)}`,
      ...(a.kind === 'gate' ? [`trees: ${cut(a.subject ?? 'unknown', MAX_TREES)}`] : []), // the daemon's own: the trees its diff check judged
      `reason: ${a.why !== null ? bare(a.why) : WHY_KINDS.includes(a.kind) ? 'no reason recorded' : 'none given'}`,
    ]),
    ...listed(answered('reject'), a => [`${head(a)}: rejected at ${at(a)}`]),
  ];
  return lines.length ? lines : [NONE];
}

/** The evidence of the ticket as it is at `now`, from the store and the daemon's kept files; writes nothing. */
export function evidenceText(repo: Repo, ticket: Ticket, now: number): string {
  const usage = ticketUsage(repo, ticket.key);
  const lines = [
    `# Evidence: ${ticket.key}`,
    WRITER,
    '',
    `Title: ${bare(ticket.title)}`,
    `State: ${ticket.state}`,
    `Flow: ${ticket.flow === null ? '-' : bare(ticket.flow, MAX_NAME)}`,
    `Tokens: ${usage === null ? 'unknown' : `${tokenCount(usage.tokens)} (cache ${tokenCount(usage.cache)})`}`,
    `Written: ${iso(now)}`,
    '',
    '## Stage runs',
  ];
  const runs = repo.runsFor(ticket.key);
  const said = byRun(repo.logFor(ticket.key));
  let bytes = 0;
  const shown = listed(runs, run => {
    if (bytes > MAX_EVIDENCE) return []; // past the cut already: nothing more is read
    const of = runLines(repo, ticket, run, ticket.config?.stages.find(s => s.id === run.stageId), said.get(run.n) ?? []);
    bytes += of.reduce((sum, l) => sum + Buffer.byteLength(l) + 1, 0);
    return of;
  });
  lines.push(...(shown.length ? shown : [NONE]));
  lines.push('', '## Important changes and fence', ...scopeLines(ticket.key));
  lines.push('', '## Approvals', ...approvalLines(repo.asksForTicket(ticket.key)));
  lines.push('', '## Vault', 'no vault write');
  const text = `${lines.join('\n')}\n`;
  if (Buffer.byteLength(text) <= MAX_EVIDENCE) return text;
  const head = Buffer.from(text).subarray(0, MAX_EVIDENCE).toString('utf8');
  return `${head.slice(0, head.lastIndexOf('\n') + 1)}${EVIDENCE_CUT}\n`; // whole lines only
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
