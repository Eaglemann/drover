/**
 * The one policy function. The agents' pre-tool hooks call it before an action and the diff check
 * calls it after each stage; no rule lives anywhere else. What it does not recognise it denies.
 */
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { AgentKind, Power } from '../types';
import { type Action, actionKey, inside, MAX_COMMAND, real, realNearest } from './actions';
import { globBase, matches } from './glob';
import { neverAuto } from './never';
import { classify, parse } from './shell';

export interface RunPolicy {
  agent: AgentKind; can: Power[]; cli: string; cwd: string;   // the diff check builds a policy for fake, opencode and cursor runs too
  // `cwd` is where the agent's commands run: for a hook call the hook input's `cwd`, which a `cd` in an earlier command may have moved.
  stateDir: string; ticketDir: string; runDir: string; projectRoot: string;
  worktrees: { repo: string; path: string }[];
  fence: Record<string, string[]>;                 // repo -> paths relative to its worktree; '.' is the whole repo
  askFirst: Record<string, string[]>;              // category -> patterns
  approved: { repo: string; path: string }[];      // ask-first files or folders the human approved for this ticket
  neverAutoExtra: string[];
  grants: string[];                                // action keys with a grant in state 'granted' for this run
  overBudget: boolean;
}

export type Verdict =
  | { decision: 'allow'; uses?: string }
  | { decision: 'deny'; reason: 'hard'; message: string }
  | { decision: 'deny'; reason: 'never_auto' | 'power'; key: string; title: string }
  | { decision: 'deny'; reason: 'fence'; key: string; title: string; repo: string | null; path: string }   // repo null: outside every worktree, path absolute; else path relative to the repo's worktree
  | { decision: 'deny'; reason: 'ask_first'; key: string; category: string; repo: string; path: string };

const hard = (message: string): Verdict => ({ decision: 'deny', reason: 'hard', message });
const own = (path: string): Verdict => hard(`drover's own files are not yours to touch: ${path}`);
const fold = (s: string): string => s.normalize('NFKC').toLowerCase();
const tidy = (entry: string): string => entry.replace(/^\.\/+/, '').replace(/\/+$/, '');
/** `entry` of a fence or an approval is `path` or a folder containing it. */
const covers = (entry: string, path: string): boolean => inside(tidy(entry), path);

/** Whether `text` spells one of `dirs` out, other than as the start of one of `except`. Case is ignored. */
function spells(text: string, dirs: string[], except: string[]): boolean {
  const low = text.toLowerCase();
  const at = (dir: string, i: number): boolean =>
    low.startsWith(dir.toLowerCase(), i) && !/[\w.~\/-]/.test(low[i - 1] ?? ' ') && !/[\w.-]/.test(low[i + dir.length] ?? ' ');
  for (let i = low.indexOf('/'); i >= 0; i = low.indexOf('/', i + 1)) {
    if (dirs.some(dir => at(dir, i)) && !except.some(dir => at(dir, i))) return true;
  }
  return false;
}

/**
 * Decides one action of one stage run. Paths in `a` are real paths as `actionsOf` gives them (the
 * folders above a path are resolved again here; a last part that is a link is taken as the link
 * itself, which is what a diff changes). Every folder of the policy is compared by its real path.
 */
export function evaluate(p: RunPolicy, a: Action): Verdict {
  if (a.kind === 'shell' && (typeof a.command !== 'string' || a.command.length > MAX_COMMAND || a.command.includes('\0'))) {
    return hard('drover does not judge a command of this size or shape.');
  }
  const cls = a.kind === 'shell' ? classify(a.command, p.cli) : null;
  if (p.overBudget && cls !== 'drover') return hard('This ticket is over its token budget. Stop and wait.');

  const state = real(p.stateDir);
  const ticket = real(p.ticketDir);
  const run = real(p.runDir);
  const cwd = real(p.cwd);
  const worktrees = p.worktrees.map(w => ({ repo: w.repo, path: real(w.path) }));
  // What one path may and may not do in drover's own folder; null when it has nothing to do with it.
  const ownFiles = (path: string, kind: 'read' | 'write' | 'run'): 'allow' | 'deny' | null => {
    const reach = globBase(path) ?? path; // a wildcard, or a folder searched, reaches everything under it
    if (!inside(state, path) && !inside(reach, state)) return null;
    if (kind === 'read') return inside(ticket, reach) ? 'allow' : 'deny';
    return inside(run, reach) && (kind === 'run' || run !== path) ? 'allow' : 'deny';
  };

  let path = '';
  if (a.kind === 'read' || a.kind === 'write') {
    try {
      if (a.path.includes('\0')) throw new Error('null byte');
      const name = basename(a.path);
      path = name === '.' || name === '..' ? realNearest(a.path) : join(realNearest(dirname(a.path)), name);
    } catch {
      return hard(`drover cannot tell where this path leads: ${String(a.path).slice(0, 80)}`);
    }
    const mine = ownFiles(path, a.kind);
    if (mine) return mine === 'allow' ? { decision: 'allow' } : own(path);
  } else if (a.kind === 'shell') {
    if (cls !== 'drover') {
      // A command that only reads may read the ticket folder; any other may name nothing of drover's but its run directory.
      const named = parse(a.command, cwd).paths.find(q => ownFiles(q, cls === 'read' ? 'read' : 'run') === 'deny');
      if (named) return own(named);
      if (spells(a.command, [state, p.stateDir], [ticket, p.ticketDir])) return own(state);
    }
  } else if (a.kind === 'tool') {
    return hard(a.name === 'AskUserQuestion'
      ? `Ask through drover instead: ${p.cli} ask --type question|choice --title "<short>".`
      : `drover does not allow the ${String(a.name).slice(0, 80)} tool.`);
  } else {
    return hard('drover does not know this kind of action.');
  }

  const judged: Action = a.kind === 'shell' ? a : { ...a, path };
  const key = actionKey(judged);
  if (p.grants.includes(key)) return { decision: 'allow', uses: key };
  const subject = a.kind === 'shell' ? a.command.trim().slice(0, 80) : path.length > 80 ? `…${path.slice(-79)}` : path;

  // The run's own `drover done` or `drover ask` runs nothing else, and its summary or title may well say "git push".
  const rule = cls === 'drover' ? null
    : neverAuto(judged, { cwd, worktrees: worktrees.map(w => w.path), runDir: run, projectRoot: p.projectRoot, extra: p.neverAutoExtra });
  if (rule) return { decision: 'deny', reason: 'never_auto', key, title: `${rule}: ${subject}` };

  const worktree = worktrees.filter(w => w.path !== path && inside(w.path, path)).sort((x, y) => y.path.length - x.path.length)[0];
  const rel = worktree ? path.slice(worktree.path.length + 1) : '';
  let power: Power | null = null;
  if (a.kind === 'read') power = 'read_code';
  else if (cls) power = ({ drover: null, read: 'read_code', commit: 'commit', exec: 'run_tests' } as const)[cls];
  else if (worktree && !p.can.includes('edit_code')) power = rel === 'ARCHITECTURE.md' || rel.startsWith('docs/decisions/') ? 'edit_docs' : 'edit_code';
  if (power && !p.can.includes(power)) return { decision: 'deny', reason: 'power', key, title: `outside powers (${power}): ${subject}` };
  if (a.kind !== 'write') return { decision: 'allow' };

  if (!worktree) return { decision: 'deny', reason: 'fence', key, title: `edit outside the worktrees: ${path}`, repo: null, path };
  const { repo } = worktree;

  const matching = (pattern: string): boolean => matches(pattern, rel) || matches(fold(pattern), fold(rel));
  const category = Object.keys(p.askFirst).find(c => p.askFirst[c]!.some(matching));
  if (category !== undefined && !p.approved.some(e => e.repo === repo && covers(e.path, rel))) {
    return { decision: 'deny', reason: 'ask_first', key, category, repo, path: rel };
  }

  const fence = Object.hasOwn(p.fence, repo) ? p.fence[repo]! : [];
  const top = rel.split('/')[0]!;
  const newFolder = top !== rel && !existsSync(join(worktree.path, top));
  if (!fence.some(e => e === '.' || covers(e, rel)) || (newFolder && !fence.some(e => e !== '.' && inside(top, tidy(e))))) {
    return { decision: 'deny', reason: 'fence', key, title: `edit outside the fence: ${repo}:${rel}`, repo, path: rel };
  }
  return { decision: 'allow' };
}
