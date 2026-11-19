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
import { ticketDir } from '../paths';
import type { Repo } from '../store/repo';
import { matches } from './glob';

export interface Important { category: string; repo: string; files: string[]; why: string; approved?: 'spec' | 'later' }
export interface Scope { fence: Record<string, string[]>; important: Important[] }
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
// Control and format characters (bidi overrides, zero-width), line and paragraph separators: nothing that can reorder or hide a gate line.
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What is wrong with one path of the scope, or null. */
function pathProblem(p: unknown): string | null {
  if (typeof p !== 'string') return 'is not a string';
  if (p === '') return 'is empty';
  if (p.length > MAX_PATH) return `is over ${MAX_PATH} characters`;
  if (CONTROL.test(p)) return 'holds a control character';
  if (p.startsWith('/') || p.startsWith('~')) return 'is not relative';
  if (p.split('/').includes('..')) return 'has a .. segment';
  return null;
}

/**
 * The scope the spec stage wrote, checked whole: every problem is listed, '; '-joined, in a
 * `bad_scope` error. The text goes back to the agent, so a problem names places (an entry's number,
 * a repo or category of the project) and never what the file holds. An `approved` field is dropped:
 * only the human approves. Repos are the ticket's worktrees (`ctx.worktrees`, repo -> path), so no
 * fence line grants nothing. An important change names files, each matched by one of its own
 * category's `ask_first` patterns and none a folder: approving it approves no more than its line says.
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
      if (typeof why !== 'string' || why.length < 1 || why.length > MAX_WHY || CONTROL.test(why)) {
        problems.push(`${where}: why must be one line of 1 to ${MAX_WHY} characters`);
      }
      important.push({ category: category as string, repo: repo as string, files: checked, why: why as string });
    });
  }
  if (problems.length) throw refuse(problems);
  return { fence, important };
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const approvedFile = (ticketKey: string): string => join(ticketDir(ticketKey), 'scope.json');

/** The ticket's approved scope, as approved at the spec and widened since; null when it has none. */
export function readApproved(ticketKey: string): Approved | null {
  const text = readKept(approvedFile(ticketKey));
  if (text === undefined) return null;
  const v = JSON.parse(text);
  return { widened: {}, declared: true, ...v }; // a file from before `widened` and `declared` were kept
}

export function writeApproved(ticketKey: string, scope: Approved): void {
  writeAtomic(approvedFile(ticketKey), `${JSON.stringify(scope, null, 2)}\n`);
}

/** Adds each of `paths` that `to[repo]` lacks, in order. */
const addPaths = (to: Record<string, string[]>, repo: string, paths: string[]): void => {
  const there = Object.hasOwn(to, repo) ? to[repo]! : [];
  to[repo] = [...there, ...paths.filter((p, i) => !there.includes(p) && paths.indexOf(p) === i)];
};

/**
 * Adds `path` to the fence of `repo` for the rest of the ticket; with a category it is also an
 * important change approved later. A ticket without a scope starts from the whole of each of its
 * worktrees (not `declared`), so widening never narrows. The path is also recorded as `widened`, so
 * a later spec can tell it from that default (`keptOf`).
 */
export function widen(deps: { repo: Repo }, ticketKey: string, add: { repo: string; path: string; category?: string; why?: string }): void {
  const scope: Approved = readApproved(ticketKey) ?? {
    fence: Object.fromEntries(deps.repo.worktreesFor(ticketKey).map(w => [w.repo, ['.']])), important: [], widened: {}, declared: false,
  };
  addPaths(scope.fence, add.repo, [add.path]);
  addPaths(scope.widened, add.repo, [add.path]);
  if (add.category !== undefined) {
    scope.important.push({ category: add.category, repo: add.repo, files: [add.path], why: add.why ?? 'approved during the ticket', approved: 'later' });
  }
  writeApproved(ticketKey, scope);
}

/** `Important changes:` and one line per entry, or `- none`. */
export function importantText(list: Important[]): string {
  const lines = list.map(i => `- ${i.category}: ${i.repo}: ${i.files.join(', ')}: ${i.why}`);
  return ['Important changes:', ...(lines.length ? lines : ['- none'])].join('\n');
}

/** What the human reads at the spec gate: the important changes, then the fence per repo. */
export function scopeText(scope: Scope): string {
  const fence = Object.entries(scope.fence).map(([repo, paths]) => `- ${repo}: ${paths.join(', ')}`);
  return `${importantText(scope.important)}\n\nScope fence:\n${fence.join('\n')}`;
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

/** The new spec's scope and what it keeps, as the ticket's scope; at a gate its own important changes are approved with it. */
export function merge(scope: Scope, kept: Approved | null, gated: boolean): Approved {
  const fence: Record<string, string[]> = {};
  for (const [repo, paths] of [...Object.entries(scope.fence), ...Object.entries(kept?.fence ?? {})]) addPaths(fence, repo, paths);
  const own = gated ? scope.important.map(i => ({ ...i, approved: 'spec' as const })) : scope.important;
  return { fence, important: [...own, ...(kept?.important ?? [])], widened: kept?.widened ?? {}, declared: true };
}

/** What the spec gate shows after the new spec's own lists: what the ticket keeps, widened paths marked. */
export function keptText(kept: Approved): string {
  const widened = (repo: string, p: string): boolean => Object.hasOwn(kept.widened, repo) && kept.widened[repo]!.includes(p);
  const fence = Object.entries(kept.fence).map(([repo, paths]) => `- ${repo}: ${paths.map(p => (widened(repo, p) ? `${p} (widened)` : p)).join(', ')}`);
  return `Approved earlier, kept:\n${importantText(kept.important)}\n\nScope fence:\n${fence.length ? fence.join('\n') : '- none'}`;
}
