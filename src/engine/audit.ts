/**
 * Self-audit before `done` (addendum, section 3). A stage with `selfAudit` has its agent look at its own work once more before the
 * stage's condition is checked: its first `done --status pass` is refused with a fixed checklist (`audit_required`), and a later one is
 * taken only while every worktree's tree is as it was at that refusal. Then the agent's trace (`trace.json` in its run directory: each
 * acceptance criterion with evidence) is read as data, checked for its shape and for evidence that exists, and kept where no agent can
 * write (`traceFile`). An edit after a refusal changes a tree, so the next `done` is a first one again: one rule for every round.
 *
 * The daemon never judges whether the evidence proves anything, and an audit changes no proof level: it is the same agent grading
 * itself. A refusal is no round and nothing counts it; the round's timer, which no refusal starts again, and the token budget bound them.
 * Both refusals are fixed texts: the checklist quotes nothing, and a bad trace is named by place only (a number, a field).
 */
import { lstatSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { digestOf } from '../agents/channel';
import { ticketDir } from '../paths';
import { readApproved } from '../policy/scope';
import type { Criterion, Stage, StageRun, Ticket, Worktree } from '../types';
import type { Core } from './core';
import { EngineError } from './errors';
import { keepFile, ownDir, readRegular, realInside, runPath } from './folder';
import { MAX_LINED } from './panel';
import { treeNow, treesOf } from './stage-diff';
import { orderedWorktrees } from './worktrees';

export const MAX_TRACE = 256 * 1024;
export const MAX_CRITERIA = 200;
export const MAX_EVIDENCE = 20;
export const MAX_TRACE_NOTE = 500;

export const AUDIT_CHECKLIST = 'Before this stage can end, audit your own work. 1. Read ticket.md and the approved spec again. 2. Write trace.json in your run directory: {"criteria": [{"id": "<criterion id>", "evidence": [{"kind": "file" or "test" or "output", "repo": "<repo>", "path": "<path>", "line": <n>, "note": "<what it shows>"}]}]}. Give every acceptance criterion exactly once, by its id from the approved spec (the approved criteria are in scope.json in the ticket folder), each with evidence that exists; with no approved list, name the criteria yourself from the ticket. 3. Look at boundaries and failure paths. 4. Fix what is missing. 5. Run the same done command again. If any file changes after that, you will be asked to audit again.';
export const BAD_TRACE = 'trace.json in the run directory must be a regular file of at most 256 KiB: {"criteria": [...]} with every approved criterion id exactly once, 1 to 20 evidence entries each, every path a file that exists and every line a line it has.';

export interface Trace { criteria: { id: string; evidence: { kind: 'file' | 'test' | 'output'; repo?: string; path: string; line?: number; note?: string }[] }[] }
type Evidence = Trace['criteria'][number]['evidence'][number];

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/; // a criterion's, as in a scope (policy/scope.ts)
const KINDS: unknown[] = ['file', 'test', 'output'];

const bad = (where = ''): EngineError => new EngineError('bad_trace', BAD_TRACE + where);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (list: unknown, max: number): list is unknown[] => Array.isArray(list) && list.length >= 1 && list.length <= max;

/**
 * The trace in `text`, an agent's file, by its shape alone: 1 to `MAX_CRITERIA` criteria, each with an id of a criterion's form, none
 * twice, and 1 to `MAX_EVIDENCE` evidence entries; an entry has a `kind`, a relative `path` with no `..` segment, and may have a `repo`, a
 * `line` from 1 and a `note` of 1 to `MAX_TRACE_NOTE` characters. What it returns holds those fields and nothing else of the file.
 * Anything else is `bad_trace`: `BAD_TRACE` and the place, by number and field name, never a value.
 */
export function parseTrace(text: string): Trace {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw bad();
  }
  if (!isObject(v) || !count(v.criteria, MAX_CRITERIA)) throw bad();
  const ids: unknown[] = [];
  return { criteria: v.criteria.map((c, i) => {
    const at = `criterion ${i + 1}`;
    if (!isObject(c)) throw bad(` (${at})`);
    const { id, evidence } = c;
    if (typeof id !== 'string' || !ID.test(id) || ids.includes(id)) throw bad(` (${at}: id)`);
    ids.push(id);
    if (!count(evidence, MAX_EVIDENCE)) throw bad(` (${at}: evidence)`);
    return { id, evidence: evidence.map((e, j): Evidence => {
      const no = (field?: string): EngineError => bad(` (${at}, evidence ${j + 1}${field ? `: ${field}` : ''})`);
      if (!isObject(e)) throw no();
      const { kind, repo, path, line, note } = e;
      if (!KINDS.includes(kind)) throw no('kind');
      if (repo !== undefined && typeof repo !== 'string') throw no('repo');
      if (typeof path !== 'string' || path === '' || isAbsolute(path) || path.split(/[\\/]/).includes('..')) throw no('path');
      if (line !== undefined && !(Number.isSafeInteger(line) && (line as number) >= 1)) throw no('line');
      if (note !== undefined && (typeof note !== 'string' || note.length < 1 || note.length > MAX_TRACE_NOTE)) throw no('note');
      return { kind: kind as Evidence['kind'], ...(repo === undefined ? {} : { repo }), path, ...(line === undefined ? {} : { line: line as number }), ...(note === undefined ? {} : { note }) };
    }) };
  }) };
}

/** Whether `path`, a real path, is a regular file. */
function regular(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** The lines of the regular file at `path`, read bounded as a finding's file is (panel.ts `checkFindings`); 0 for one over `MAX_LINED` bytes. */
function lined(path: string): number {
  const text = readRegular(path, MAX_LINED);
  if (text === null || text === '') return 0;
  let n = text.endsWith('\n') ? 0 : 1; // a last line without a line feed is a line
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

/**
 * Whether the trace holds for the run: null, or the place that does not, as the text added to `BAD_TRACE` (numbers and field names only).
 * With an approved list its ids are exactly the list's. `file` and `test` evidence names a worktree of the ticket by its `repo` (it may be
 * left out when there is one) and, by real path, a regular file inside it with at least `line` lines; `output` evidence a regular file
 * inside the run directory, by real path. Nothing is read of a file but its line feeds.
 */
export function checkTrace(run: { dir: string }, worktrees: Worktree[], trace: Trace, approved: Criterion[] | null): string | null {
  if (approved) {
    const extra = trace.criteria.findIndex(c => !approved.some(a => a.id === c.id));
    if (extra !== -1) return ` (criterion ${extra + 1}: id)`;
    if (approved.some(a => !trace.criteria.some(c => c.id === a.id))) return ' (criteria: an approved id is missing)';
  }
  for (const [i, c] of trace.criteria.entries()) {
    for (const [j, e] of c.evidence.entries()) {
      const no = (field: string): string => ` (criterion ${i + 1}, evidence ${j + 1}: ${field})`;
      const wt = e.repo === undefined && worktrees.length === 1 ? worktrees[0] : worktrees.find(w => w.repo === e.repo);
      if (e.kind !== 'output' && !wt) return no('repo');
      const root = e.kind === 'output' ? run.dir : wt!.path;
      const path = realInside(e.path, root, [root]);
      if (path === null || !regular(path)) return no('path');
      if (e.kind !== 'output' && e.line !== undefined && e.line > lined(path)) return no('line');
    }
  }
  return null;
}

/** The checked trace of a run, where no agent can write: in the ticket folder under the run directory's name. */
export const traceFile = (ticket: Ticket, run: StageRun): string =>
  join(ticketDir(ticket.key), 'traces', `${basename(runPath(ticket.key, run.n, run.stageId))}.json`);

/**
 * The audit of a `done --status pass` (engine.ts `agentDone`, inside the queue, before the report changes anything); nothing for a stage
 * without `selfAudit`. It returns when the pass may go on, and throws the refusal otherwise:
 * - a tree cannot be taken: the diff check's error for that, and the run's audit stays as it was;
 * - the trees are not those of the run's last refusal, or it has none: they are kept on the run with the digest of the trace as it is now
 *   (a record: never compared), and the refusal is `audit_required` with the checklist. The run stays `working`;
 * - the trees are the same and the trace is no regular file of at most `MAX_TRACE` in the run's own directory, or does not hold
 *   (`parseTrace`, `checkTrace`): `bad_trace`, and nothing changes. The agent mends the trace and reports again.
 * A trace that holds is kept as parsed (`traceFile`): what was checked is what anything later reads.
 */
export async function audit(core: Core, ticket: Ticket, run: StageRun, stage: Stage): Promise<void> {
  if (!stage.selfAudit) return;
  const { repo } = core.deps;
  const worktrees = orderedWorktrees(repo, ticket);
  const taken: Record<string, string> = {};
  for (const wt of worktrees) {
    const tree = await treeNow(core, ticket, run, wt);
    if (tree === null) throw new EngineError('bad_state', `ticket ${ticket.key}: the worktree's tree to diff against could not be read`); // as `ticket.diff` says it (daemon/server.ts)
    taken[wt.repo] = tree;
  }
  const trees = treesOf(taken);
  const dir = runPath(ticket.key, run.n, run.stageId);
  const text = ownDir(dir) ? readRegular(join(dir, 'trace.json'), MAX_TRACE) : null;
  const round = `${stage.id} round ${run.round}`;
  if (run.audit?.trees !== trees) {
    repo.atomically(() => {
      repo.updateRun(run.id, { audit: { trees, trace: text === null ? 'none' : digestOf(text) } });
      repo.log({ ticket: ticket.key, actor: 'daemon', action: 'audit.required', reason: round });
    });
    throw new EngineError('audit_required', AUDIT_CHECKLIST);
  }
  if (text === null) throw bad();
  const trace = parseTrace(text);
  const approved = readApproved(ticket.key)?.criteria;
  const problem = checkTrace({ dir }, worktrees, trace, approved?.length ? approved : null);
  if (problem !== null) throw bad(problem);
  keepFile(traceFile(ticket, run), `${JSON.stringify(trace)}\n`);
  repo.log({ ticket: ticket.key, actor: 'daemon', action: 'audit.pass', reason: round });
}
