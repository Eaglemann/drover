/**
 * The ticket's scope: the fence (the files and folders it may touch, per repo) and its important
 * changes. The spec stage's agent declares it in `scope.json` in its run directory (`parseScope`);
 * what the human approved, and what was approved later (`widen`), is kept in `<ticket>/scope.json`,
 * which only the daemon writes.
 */
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { EngineError } from '../engine/errors';
import { readKept, writeAtomic } from '../engine/folder';
import { SUMMARY_HEADING } from '../engine/heading';
import { ticketDir } from '../paths';
import type { Repo } from '../store/repo';
import type { Criterion } from '../types';
import { matches } from './glob';

/** One important change: one file, as approvals are (an approval covers exactly that file). `reason`: the human's, given with the approval (engine/why.ts). */
export interface Important { category: string; repo: string; file: string; why: string; approved?: 'spec' | 'later'; reason?: string }
/** `criteria`: the acceptance criteria the spec stage listed, when it listed any; a self-audit's trace maps each to evidence (engine/audit.ts). */
export interface Scope { fence: Record<string, string[]>; important: Important[]; criteria?: Criterion[] }
/**
 * The ticket's scope as approved. `widened` holds the fence paths `widen` added; `declared` is false
 * while no spec has passed, when the rest of the fence is only the default whole of each worktree.
 */
export interface Approved extends Scope { widened: Record<string, string[]>; declared: boolean }

export const MAX_SCOPE = 256 * 1024;
const MAX_FENCE = 500;
const MAX_IMPORTANT = 100;
const MAX_FILES = 50;
const MAX_PATH = 300;
const MAX_WHY = 200;
export const MAX_CRITERIA = 200;
const MAX_CRITERION = 500;
export const CRITERION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const BAD_CRITERIA = `criteria must be a list of at most ${MAX_CRITERIA} entries {"id", "text"}: each id 1 to 32 letters, digits, _ or -, starting with a letter or digit, and none twice; each text one line of 1 to ${MAX_CRITERION} characters`;
// Control and format characters (bidi overrides, zero-width), line and paragraph separators: nothing that can reorder or hide a gate line.
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** How a gate shows the human's own reason (`importantText`): no text an agent declares may hold these words, wherever it is shown. */
const REASON_WORDS = /\(\s*your\s+reason\s*:/i;
const REASON_SAID = '"(your reason:", the words drover shows a human\'s reason with';
const WHY_PROBLEM = (why: unknown): string => (typeof why === 'string' && REASON_WORDS.test(why) ? `why may not hold ${REASON_SAID}` : `why must be one line of 1 to ${MAX_WHY} characters`);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What is wrong with one path of the scope, or null. */
function pathProblem(p: unknown): string | null {
  if (typeof p !== 'string') return 'is not a string';
  if (p === '') return 'is empty';
  if (p.length > MAX_PATH) return `is over ${MAX_PATH} characters`;
  if (CONTROL.test(p)) return 'holds a control character';
  if (p.trim() !== p) return 'starts or ends with a space';
  if (p.includes(SUMMARY_HEADING)) return 'holds the gate\'s summary heading';
  if (REASON_WORDS.test(p)) return `holds ${REASON_SAID}`;
  if (p.startsWith('/') || p.startsWith('~')) return 'is not relative';
  if (p.split('/').includes('..')) return 'has a .. segment';
  return null;
}

/** Whether `text` is one line a gate can show: 1 to `max` characters, nothing that hides, reorders or breaks a line, no summary heading. */
const oneLine = (text: unknown, max: number): text is string =>
  typeof text === 'string' && text.length >= 1 && text.length <= max && !CONTROL.test(text) && !text.includes(SUMMARY_HEADING);
const goodWhy = (why: unknown): why is string => oneLine(why, MAX_WHY) && !REASON_WORDS.test(why);

/** Whether two important changes are the same change: category, repo and file. */
const sameChange = (a: Important, b: Important): boolean => a.category === b.category && a.repo === b.repo && a.file === b.file;

/**
 * The scope the spec stage wrote, checked whole: every problem is listed, '; '-joined, in a
 * `bad_scope` error. The text goes back to the agent, so a problem names places (an entry's number,
 * a repo or category of the project) and never what the file holds. An `approved` field is dropped:
 * only the human approves. Repos are the ticket's worktrees (`ctx.worktrees`, repo -> path), so no
 * fence line grants nothing. An important change names files, each matched by one of its own
 * category's `ask_first` patterns and none a folder: approving it approves no more than its line says.
 * `criteria` may be left out; a list that is not one is refused with one fixed text.
 */
export function parseScope(text: string, ctx: { worktrees: Record<string, string>; askFirst: Record<string, string[]> }): Scope {
  const repos = Object.keys(ctx.worktrees);
  const categories = Object.keys(ctx.askFirst);
  const refuse = (problems: string[]) => new EngineError('bad_scope', `scope.json: ${problems.join('; ')}`);
  if (Buffer.byteLength(text) > MAX_SCOPE) throw refuse([`it is over ${MAX_SCOPE / 1024} KiB`]);
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw refuse(['it is not JSON']);
  }
  if (!isObject(v)) throw refuse(['it must be a JSON object {"fence": {...}, "important": [...]}']);
  const problems: string[] = [];
  const paths = (where: string, list: unknown, max: number): string[] => {
    if (!Array.isArray(list) || list.length < 1 || list.length > max) {
      problems.push(`${where} must list 1 to ${max} paths`);
      return [];
    }
    list.forEach((p, j) => {
      const problem = pathProblem(p);
      if (problem) problems.push(`${where} path ${j + 1} ${problem}`);
    });
    return list as string[];
  };

  const fence: Record<string, string[]> = {};
  if (!isObject(v.fence) || Object.keys(v.fence).length === 0) {
    problems.push(`fence must map at least one repo (${repos.join(', ')}) to its paths`);
  } else {
    Object.entries(v.fence).forEach(([repo, list], i) => {
      const known = repos.includes(repo);
      if (!known) problems.push(`fence entry ${i + 1} is not a repo of this ticket (${repos.join(', ')})`);
      const checked = paths(known ? `fence of ${repo}` : `fence entry ${i + 1}`, list, MAX_FENCE);
      if (known) fence[repo] = checked;
    });
  }

  const important: Important[] = [];
  if (!Array.isArray(v.important) || v.important.length > MAX_IMPORTANT) {
    problems.push(`important must be a list of at most ${MAX_IMPORTANT} entries`);
  } else {
    v.important.forEach((e: unknown, k) => {
      const where = `important ${k + 1}`;
      if (!isObject(e)) return void problems.push(`${where} must be an object {"category", "repo", "files", "why"}`);
      const { category, repo, files, why } = e;
      if (typeof category !== 'string' || !categories.includes(category)) problems.push(`${where}: category must be one of ${categories.join(', ')}`);
      if (typeof repo !== 'string' || !repos.includes(repo)) problems.push(`${where}: repo must be one of ${repos.join(', ')}`);
      const checked = paths(`${where}: files`, files, MAX_FILES);
      const own = typeof category === 'string' && categories.includes(category) ? ctx.askFirst[category]! : null;
      const folder = (f: string): boolean => f.endsWith('/') || f.split('/').some(seg => seg === '.' || seg === '')
        || (typeof repo === 'string' && repos.includes(repo) && isDir(join(ctx.worktrees[repo]!, f)));
      if (own && checked.some(f => typeof f === 'string' && pathProblem(f) === null && (folder(f) || !own.some(p => matches(p, f))))) {
        problems.push(`${where}: each file must be a file, not a folder, that a ${category} pattern of ask_first matches`);
      }
      if (!goodWhy(why)) problems.push(`${where}: ${WHY_PROBLEM(why)}`);
      for (const file of checked) {
        const change = { category: category as string, repo: repo as string, file, why: why as string };
        if (!important.some(i => sameChange(i, change))) important.push(change); // one entry per file, each once
      }
    });
  }
  let criteria: Criterion[] | undefined;
  if (v.criteria !== undefined) {
    const list: unknown[] = Array.isArray(v.criteria) && v.criteria.length <= MAX_CRITERIA ? v.criteria : [null];
    const good = (c: unknown, i: number): boolean => isObject(c) && typeof c.id === 'string' && CRITERION_ID.test(c.id) && oneLine(c.text, MAX_CRITERION)
      && !list.some((d, j) => j < i && isObject(d) && d.id === c.id);
    if (list.every(good)) criteria = (list as Criterion[]).map(c => ({ id: c.id, text: c.text }));
    else problems.push(BAD_CRITERIA);
  }
  if (problems.length) throw refuse(problems);
  return { fence, important, ...(criteria ? { criteria } : {}) };
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const approvedFile = (ticketKey: string): string => join(ticketDir(ticketKey), 'scope.json');

/** Important changes as kept by the first version, one entry for several `files`, as one entry per file, each change once. */
export function oneFileEach(list: (Important | (Omit<Important, 'file'> & { files: string[] }))[]): Important[] {
  const each: Important[] = list.flatMap(i => ('files' in i ? i.files.map(file => {
    const { files: _, ...rest } = i;
    return { ...rest, file };
  }) : [i]));
  // An early version could keep one change twice: each is kept once, its approved copy when it has one.
  return each.filter((i, k) => !each.some((j, m) => sameChange(i, j) && (!!j.approved === !!i.approved ? m < k : !!j.approved)));
}

/** The ticket's approved scope, as approved at the spec and widened since; null when it has none. */
export function readApproved(ticketKey: string): Approved | null {
  const text = readKept(approvedFile(ticketKey));
  if (text === undefined) return null;
  const v = JSON.parse(text);
  return { widened: {}, declared: true, ...v, important: oneFileEach(v.important) }; // `widened`, `declared`: kept since the second version
}

export function writeApproved(ticketKey: string, scope: Approved): void {
  writeAtomic(approvedFile(ticketKey), `${JSON.stringify(scope, null, 2)}\n`);
}

/** Adds each of `paths` that `to[repo]` lacks, in order. */
const addPaths = (to: Record<string, string[]>, repo: string, paths: string[]): void => {
  const there = Object.hasOwn(to, repo) ? to[repo]! : [];
  to[repo] = [...there, ...paths.filter((p, i) => !there.includes(p) && paths.indexOf(p) === i)];
};

/** Why `widen` would refuse `add`, or null: asked before an approve ask is raised for it, so no answer is refused half way. */
export function widenProblem(add: { path: string; why?: string }): string | null {
  const problem = pathProblem(add.path);
  if (problem) return `the path ${problem}`;
  return add.why !== undefined && !goodWhy(add.why) ? WHY_PROBLEM(add.why) : null;
}

/**
 * Adds `path` to the fence of `repo` for the rest of the ticket; with a category it is also an
 * important change approved later. A ticket without a scope starts from the whole of each of its
 * worktrees (not `declared`), so widening never narrows. The path is also recorded as `widened`, so
 * a later spec can tell it from that default (`keptOf`). `reason`: the human's, kept on the important change this approves.
 */
export function widen(deps: { repo: Repo }, ticketKey: string, add: { repo: string; path: string; category?: string; why?: string; reason?: string }): void {
  const problem = widenProblem(add);
  if (problem) throw new EngineError('bad_widen', `cannot widen the scope: ${problem}`);
  const scope: Approved = readApproved(ticketKey) ?? {
    fence: Object.fromEntries(deps.repo.worktreesFor(ticketKey).map(w => [w.repo, ['.']])), important: [], widened: {}, declared: false,
  };
  addPaths(scope.fence, add.repo, [add.path]);
  addPaths(scope.widened, add.repo, [add.path]);
  if (add.category !== undefined) {
    const change: Important = { category: add.category, repo: add.repo, file: add.path, why: add.why ?? 'approved during the ticket', approved: 'later', ...(add.reason === undefined ? {} : { reason: add.reason }) };
    if (!scope.important.some(i => i.approved && sameChange(i, change))) scope.important.push(change);
  }
  writeApproved(ticketKey, scope);
}

/*
 * Gate text: a heading line holds only drover's words, config names (categories, repos: letters, digits, `_` and `-`, config/project.ts)
 * and the human's own reason, and, last, a why; each path stands alone on its own indented line. Nothing an agent wrote comes before the
 * why, so a why cannot pass for a name or for the human's reason, and no path or why can make a line of its own that looks like drover's.
 */
const pathLines = (paths: string[]): string[] => paths.map(p => `    ${p}`);

/** `Important changes:` and, per change, `- <category> in <repo>: <why>` (` (your reason: <reason>)` before the colon when it was approved with one) with its file on the next line; or `- none`. */
export function importantText(list: Important[]): string {
  const lines = list.flatMap(i => [`- ${i.category} in ${i.repo}${i.reason === undefined ? '' : ` (your reason: ${i.reason})`}: ${i.why}`, ...pathLines([i.file])]);
  return ['Important changes:', ...(lines.length ? lines : ['- none'])].join('\n');
}

const fenceText = (groups: [string, string[]][]): string =>
  ['Scope fence:', ...(groups.length ? groups.flatMap(([head, paths]) => [`- ${head}:`, ...pathLines(paths)]) : ['- none'])].join('\n');

/** What the human reads at the spec gate: the important changes, then the fence per repo, one path per line, then the acceptance criteria when the spec listed any, `<id>: <text>` each. */
export function scopeText(scope: Scope): string {
  const criteria = scope.criteria?.length ? `\n\nAcceptance criteria:\n${scope.criteria.map(c => `${c.id}: ${c.text}`).join('\n')}` : '';
  return `${importantText(scope.important)}\n\n${fenceText(Object.entries(scope.fence))}${criteria}`;
}

/**
 * What a new spec keeps of the ticket's approved scope: every important change approved so far, and
 * the fence approved so far (while no spec had passed, only its widened paths: the rest was the
 * default). Null when there is nothing to keep.
 */
export function keptOf(earlier: Approved | null): Approved | null {
  if (!earlier) return null;
  const fence = earlier.declared ? earlier.fence : earlier.widened;
  const important = earlier.important.filter(i => i.approved);
  return Object.keys(fence).length || important.length ? { fence, important, widened: earlier.widened, declared: true } : null;
}

/** Everything either keeps: fence paths, widened paths and important changes of both, each once. */
export function union(a: Approved | null, b: Approved | null): Approved | null {
  if (!a || !b) return a ?? b;
  const out: Approved = { fence: {}, important: [...a.important], widened: {}, declared: true };
  for (const s of [a, b]) {
    for (const [repo, paths] of Object.entries(s.fence)) addPaths(out.fence, repo, paths);
    for (const [repo, paths] of Object.entries(s.widened)) addPaths(out.widened, repo, paths);
  }
  out.important.push(...b.important.filter(i => !a.important.some(k => sameChange(k, i))));
  return out;
}

/** The new spec's important changes without those it keeps already: each change is listed, and approved, once. */
export const newChanges = (scope: Scope, kept: Approved | null): Scope =>
  ({ ...scope, important: scope.important.filter(i => !(kept?.important ?? []).some(k => sameChange(k, i))) });

/** The new spec's scope and what it keeps, as the ticket's scope; at a gate its own important changes are approved with it, with the human's `reason` when one came. The criteria are the new spec's own: the latest spec run's list. */
export function merge(scope: Scope, kept: Approved | null, gated: boolean, reason?: string): Approved {
  const fence: Record<string, string[]> = {};
  for (const [repo, paths] of [...Object.entries(scope.fence), ...Object.entries(kept?.fence ?? {})]) addPaths(fence, repo, paths);
  const own = newChanges(scope, kept).important.map(i => (gated ? { ...i, approved: 'spec' as const, ...(reason === undefined ? {} : { reason }) } : i));
  return { fence, important: [...own, ...(kept?.important ?? [])], widened: kept?.widened ?? {}, declared: true, ...(scope.criteria ? { criteria: scope.criteria } : {}) };
}

/** What the spec gate shows after the new spec's own lists: what the ticket keeps, widened paths in their own group per repo. */
export function keptText(kept: Approved): string {
  const widened = (repo: string, p: string): boolean => Object.hasOwn(kept.widened, repo) && kept.widened[repo]!.includes(p);
  const groups: [string, string[]][] = [];
  for (const [repo, paths] of Object.entries(kept.fence)) {
    const declared = paths.filter(p => !widened(repo, p));
    const later = paths.filter(p => widened(repo, p));
    if (declared.length) groups.push([repo, declared]);
    if (later.length) groups.push([`${repo}, widened during the ticket`, later]);
  }
  return `Approved earlier, kept:\n${importantText(kept.important)}\n\n${fenceText(groups)}`;
}
