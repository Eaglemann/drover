/**
 * The ticket's scope: the fence (the files and folders it may touch, per repo) and its important
 * changes. The spec stage's agent declares it in `scope.json` in its run directory (`parseScope`);
 * what the human approved, and what was approved later (`widen`), is kept in `<ticket>/scope.json`,
 * which only the daemon writes.
 */
import { join } from 'node:path';
import { EngineError } from '../engine/errors';
import { readKept, writeAtomic } from '../engine/folder';
import { ticketDir } from '../paths';
import type { Repo } from '../store/repo';

export interface Important { category: string; repo: string; files: string[]; why: string; approved?: 'spec' | 'later' }
export interface Scope { fence: Record<string, string[]>; important: Important[] }

export const MAX_SCOPE = 256 * 1024;
const MAX_FENCE = 500;
const MAX_IMPORTANT = 100;
const MAX_FILES = 50;
const MAX_PATH = 300;
const MAX_WHY = 200;
const CONTROL = /[\u0000-\u001f\u007f]/;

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
 * only the human approves.
 */
export function parseScope(text: string, ctx: { repos: string[]; categories: string[] }): Scope {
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
    problems.push(`fence must map at least one repo (${ctx.repos.join(', ')}) to its paths`);
  } else {
    Object.entries(v.fence).forEach(([repo, list], i) => {
      const known = ctx.repos.includes(repo);
      if (!known) problems.push(`fence entry ${i + 1} is not a repo of the project (${ctx.repos.join(', ')})`);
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
      if (typeof category !== 'string' || !ctx.categories.includes(category)) problems.push(`${where}: category must be one of ${ctx.categories.join(', ')}`);
      if (typeof repo !== 'string' || !ctx.repos.includes(repo)) problems.push(`${where}: repo must be one of ${ctx.repos.join(', ')}`);
      const checked = paths(`${where}: files`, files, MAX_FILES);
      if (typeof why !== 'string' || why.length < 1 || why.length > MAX_WHY || CONTROL.test(why)) {
        problems.push(`${where}: why must be one line of 1 to ${MAX_WHY} characters`);
      }
      important.push({ category: category as string, repo: repo as string, files: checked, why: why as string });
    });
  }
  if (problems.length) throw refuse(problems);
  return { fence, important };
}

const approvedFile = (ticketKey: string): string => join(ticketDir(ticketKey), 'scope.json');

/** The ticket's approved scope, as approved at the spec and widened since; null when it has none. */
export function readApproved(ticketKey: string): Scope | null {
  const text = readKept(approvedFile(ticketKey));
  return text === undefined ? null : JSON.parse(text);
}

export function writeApproved(ticketKey: string, scope: Scope): void {
  writeAtomic(approvedFile(ticketKey), `${JSON.stringify(scope, null, 2)}\n`);
}

/**
 * Adds `path` to the fence of `repo` for the rest of the ticket; with a category it is also an
 * important change approved later. A ticket without a scope starts from the whole of each of its
 * worktrees, so widening never narrows.
 */
export function widen(deps: { repo: Repo }, ticketKey: string, add: { repo: string; path: string; category?: string; why?: string }): void {
  const scope = readApproved(ticketKey)
    ?? { fence: Object.fromEntries(deps.repo.worktreesFor(ticketKey).map(w => [w.repo, ['.']])), important: [] };
  const paths = Object.hasOwn(scope.fence, add.repo) ? scope.fence[add.repo]! : [];
  if (!paths.includes(add.path)) scope.fence[add.repo] = [...paths, add.path];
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
