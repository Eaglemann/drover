/**
 * The one policy function. The agents' pre-tool hooks call it before an action and the diff check
 * calls it after each stage; no rule lives anywhere else. What it does not recognise it denies, and
 * a shell command it cannot fully judge is never allowed.
 */
import { existsSync, lstatSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { AgentKind, Power } from '../types';
import { type Action, actionKey, inside, MAX_COMMAND, real, realNearest, realPaths } from './actions';
import { fold, globBase, matches } from './glob';
import { neverAuto } from './never';
import { classify, parse } from './shell';

export interface RunPolicy {
  agent: AgentKind; can: Power[]; cli: string; cwd: string;   // the diff check builds a policy for fake, opencode and cursor runs too
  // `cwd` is where the agent's commands run: for a hook call the hook input's `cwd`, which a `cd` in an earlier command may have moved.
  stateDir: string; ticketDir: string; runDir: string; projectRoot: string;
  worktrees: { repo: string; path: string }[];
  fence: Record<string, string[]>;                 // repo -> paths relative to its worktree; '.' is the whole repo
  askFirst: Record<string, string[]>;              // category -> patterns
  approved: { repo: string; path: string }[];      // ask-first files the human approved for this ticket: each covers exactly that path, nothing under it
  neverAutoExtra: string[];
  grants: string[];                                // action keys with a grant in state 'granted' for this run
  overBudget: boolean;
  /**
   * Real paths of the files in the worktrees that match the secrets list (`.env`, keys, logins), as
   * the daemon found them when the run started; null, or left out, when it does not know (not
   * looked, or more than its cap). A search that would read one of them asks first; when the files
   * are not known, every search of a folder asks. To become required once the daemon fills it.
   */
  secretFiles?: string[] | null;
}

export type Verdict =
  | { decision: 'allow'; uses?: string }
  | { decision: 'deny'; reason: 'hard'; message: string }
  | { decision: 'deny'; reason: 'never_auto' | 'power'; key: string; title: string }
  | { decision: 'deny'; reason: 'fence'; key: string; title: string; repo: string | null; path: string }   // repo null: outside every worktree, path absolute; else path relative to the repo's worktree
  | { decision: 'deny'; reason: 'ask_first'; key: string; category: string; repo: string; path: string };

const hard = (message: string): Verdict => ({ decision: 'deny', reason: 'hard', message });
const own = (path: string): Verdict => hard(`drover's own files are not yours to touch: ${path}`);
const tidy = (entry: string): string => entry.replace(/^\.\/+/, '').replace(/\/+$/, '');
/** `entry` of a fence is `path` or a folder containing it. */
const covers = (entry: string, path: string): boolean => inside(tidy(entry), path);
const TICKET_FILES = ['ticket.md', 'scope.json', 'repos.json', 'worktrees.txt'];
const TICKET_FOLDERS = ['notes', 'feedback', 'results'];
const FILE_FLAGS = ['--summary-file', '--body-file', '--artifact'];

/** Whether `text` spells one of `dirs` out, other than as the start of one of `except`. Case is ignored; option letters may be glued on in front. */
function spells(text: string, dirs: string[], except: string[]): boolean {
  const low = text.toLowerCase();
  const at = (dir: string, i: number): boolean => low.startsWith(dir.toLowerCase(), i) && !/[\w.-]/.test(low[i + dir.length] ?? ' ')
    && (!/[\w.~\/-]/.test(low[i - 1] ?? ' ') || /(^|[^\w.~\/-])-[a-z]+$/.test(low.slice(Math.max(0, i - 40), i)));
  for (let i = low.indexOf('/'); i >= 0; i = low.indexOf('/', i + 1)) {
    if (dirs.some(dir => at(dir, i)) && !except.some(dir => at(dir, i))) return true;
  }
  return false;
}

/** The verdict on a tool call: every action it yields must be allowed. This is what a hook calls. */
export function evaluateAll(p: RunPolicy, actions: Action[]): Verdict {
  const verdicts = actions.map(a => evaluate(p, a));
  return verdicts.find(v => v.decision === 'deny') ?? verdicts.find(v => v.decision === 'allow' && v.uses !== undefined) ?? { decision: 'allow' };
}

/**
 * Decides one action of one stage run. Every folder of the policy is compared by its real path, and
 * so is the action's path: the folders above it are resolved here, and when its last part is a
 * symlink both the link and where it leads are judged.
 */
export function evaluate(p: RunPolicy, a: Action): Verdict {
  if (a.kind === 'shell' && (typeof a.command !== 'string' || a.command.length > MAX_COMMAND || a.command.includes('\0'))) {
    return hard('drover does not judge a command of this size or shape.');
  }
  if (p.overBudget && !(a.kind === 'shell' && classify(a.command, p.cli) === 'drover')) return hard('This ticket is over its token budget. Stop and wait.');

  const state = real(p.stateDir);
  const ticket = real(p.ticketDir);
  const run = real(p.runDir);
  const cwd = real(p.cwd);
  const worktrees = p.worktrees.map(w => ({ repo: w.repo, path: real(w.path) }));
  const never = { cwd, worktrees: worktrees.map(w => w.path), runDir: run, projectRoot: p.projectRoot, extra: p.neverAutoExtra, secretFiles: p.secretFiles, ticketDir: ticket };
  const ownRun = dirname(run) === ticket ? /^(\d+)-/.exec(basename(run)) : null;

  /**
   * What a path may do in drover's own folder; null when it has nothing to do with it. Readable: the
   * ticket's own text and notes, and the run directories up to this run. Writable: this run's
   * directory. `deep`: everything under the path is reached (a search, a recursive command, a wildcard).
   */
  const ownFiles = (path: string, write: boolean, deep: boolean, whole = false): 'allow' | 'deny' | null => {
    const reach = globBase(path) ?? path;
    if (!inside(state, reach)) return inside(reach, state) && (deep || reach !== path) ? 'deny' : null;
    if (write) return inside(run, reach) && (whole || reach !== run) ? 'allow' : 'deny';
    if (reach === ticket || !inside(ticket, reach)) return 'deny';
    const [top = '', ...rest] = reach.slice(ticket.length + 1).split('/');
    const earlier = /^(\d+)-/.exec(top);
    if (TICKET_FOLDERS.includes(top) || (rest.length === 0 && TICKET_FILES.includes(top))) return 'allow';
    return inside(run, reach) || (ownRun && earlier && Number(earlier[1]) <= Number(ownRun[1])) ? 'allow' : 'deny';
  };

  /** Steps 6 to 9 for a write of the real path `path`, under the grant key `key`; `subject` is what a title shows. */
  const judgeWrite = (path: string, key: string, subject: string, whole = false): Verdict => {
    const worktree = worktrees.filter(w => inside(w.path, path) && (whole || w.path !== path)).sort((x, y) => y.path.length - x.path.length)[0];
    if (!worktree) return { decision: 'deny', reason: 'fence', key, title: `edit outside the worktrees: ${path}`, repo: null, path };
    const rel = path.slice(worktree.path.length + 1) || '.';
    const { repo } = worktree;
    if (!p.can.includes('edit_code')) {
      const power: Power = rel === 'ARCHITECTURE.md' || rel.startsWith('docs/decisions/') ? 'edit_docs' : 'edit_code';
      if (!p.can.includes(power)) return { decision: 'deny', reason: 'power', key, title: `outside powers (${power}): ${subject}` };
    }
    const matching = (pattern: string): boolean => matches(pattern, rel) || matches(fold(pattern), fold(rel));
    const category = Object.keys(p.askFirst).find(c => p.askFirst[c]!.some(matching));
    // An approval is for the one file it names, never for what lies under a folder of that name; only a fence entry covers a folder.
    if (category !== undefined && !p.approved.some(e => e.repo === repo && tidy(e.path) === rel)) {
      return { decision: 'deny', reason: 'ask_first', key, category, repo, path: rel };
    }
    const fence = Object.hasOwn(p.fence, repo) ? p.fence[repo]! : [];
    const top = rel.split('/')[0]!;
    const newFolder = top !== rel && !existsSync(join(worktree.path, top));
    const fenced = rel === '.' ? fence.includes('.') : fence.some(e => e === '.' || covers(e, rel));
    if (!fenced || (newFolder && !fence.some(e => e !== '.' && inside(top, tidy(e))))) {
      return { decision: 'deny', reason: 'fence', key, title: `edit outside the fence: ${repo}:${rel}`, repo, path: rel };
    }
    return { decision: 'allow' };
  };

  /** A read or a write of one real path. */
  const judgeFile = (file: Extract<Action, { kind: 'read' | 'write' }>, path: string): Verdict => {
    const mine = ownFiles(path, file.kind === 'write', file.kind === 'read' && (file.search !== undefined || file.list === true));
    if (mine) return mine === 'allow' ? { decision: 'allow' } : own(path);
    const judged = { ...file, path };
    const key = actionKey(judged);
    if (p.grants.includes(key)) return { decision: 'allow', uses: key };
    const subject = path.length > 80 ? `…${path.slice(-79)}` : path;
    const rule = neverAuto(judged, never);
    if (rule) return { decision: 'deny', reason: 'never_auto', key, title: `${rule}: ${subject}` };
    if (file.kind === 'write') return judgeWrite(path, key, subject);
    return p.can.includes('read_code') ? { decision: 'allow' } : { decision: 'deny', reason: 'power', key, title: `outside powers (read_code): ${subject}` };
  };

  if (a.kind === 'read' || a.kind === 'write') {
    const places: string[] = [];
    try {
      if (a.path.includes('\0')) throw new Error('null byte');
      const name = basename(a.path);
      const self = name === '.' || name === '..' ? realNearest(a.path) : join(realNearest(dirname(a.path)), name);
      places.push(self);
      let link = false;
      try {
        link = lstatSync(self).isSymbolicLink();
      } catch { /* not there: nothing to follow */ }
      if (link) places.push(...realPaths('/', self).filter(to => to !== self));
    } catch {
      return hard(`drover cannot tell where this path leads: ${String(a.path).slice(0, 80)}`);
    }
    const verdicts = places.map(path => judgeFile(a, path));
    return verdicts.find(v => v.decision === 'deny') ?? verdicts[0]!;
  }
  if (a.kind === 'tool') {
    return hard(a.name === 'AskUserQuestion'
      ? `Ask through drover instead: ${p.cli} ask --type question|choice --title "<short>".`
      : `drover does not allow the ${String(a.name).slice(0, 80)} tool.`);
  }
  if (a.kind !== 'shell') return hard('drover does not know this kind of action.');

  const parsed = parse(a.command, p.cli, cwd);
  const alone = `Run ${p.cli} done or ${p.cli} ask alone, with its arguments in plain single or double quotes: no $(...), backticks, redirection or second`
    + ` command. Long text goes in a file in your run directory: done --summary-file <file>, ask --body-file <file>.`;
  if (parsed.cls === 'drover') {
    // Its file arguments are read by the command, outside any sandbox: only files of the run directory.
    const args = parsed.commands[0]!.args;
    for (let i = 0; i < args.length; i++) {
      const flag = FILE_FLAGS.find(f => args[i] === f || args[i]!.startsWith(`${f}=`));
      if (!flag) continue;
      const file = args[i] === flag ? args[i + 1] ?? '' : args[i]!.slice(flag.length + 1);
      let inRun = flag === '--body-file' && file === '-';
      try {
        inRun ||= realPaths(cwd, file).every(to => to !== run && inside(run, to));
      } catch { /* cannot be resolved: not in the run directory */ }
      if (!inRun) return hard(`${flag} must name a file in your run directory, ${run}.`);
    }
    return { decision: 'allow' };
  }
  if (parsed.cliFirst) return hard(alone);
  const plainly = (why: string): Verdict => hard(`drover cannot judge this command: ${why}. Write it plainly: one command, or a few joined by &&, ; or |,`
    + ' with arguments in plain single or double quotes; no $..., backticks, (...), {...} or here-documents.');
  if (parsed.over) return plainly(parsed.over);
  for (const c of parsed.commands) {
    const wrong = c.writes.find(t => ownFiles(t.path, true, false, t.within) === 'deny') ?? null;
    const named = wrong?.path ?? c.named.find(q => ownFiles(q, false, c.descends) === 'deny');
    if (named !== undefined) return own(named);
  }
  if (spells(a.command, [state, p.stateDir], [ticket, p.ticketDir])) return own(state);
  if (parsed.opaque) {
    // Where a path may be put together from a variable, the names of drover's own files are enough.
    const named = /human\.key|drover\.db|\/runs\/|\/scopes\//i.exec(a.command);
    if (named) return own(named[0]);
    // A persona that may run programs may write one as a shell line too; the rules below then go by its text. Any other gets no unreadable command.
    if (!p.can.includes('run_tests')) return plainly('part of it cannot be read');
  }

  const key = actionKey(a);
  if (p.grants.includes(key)) return { decision: 'allow', uses: key };
  const subject = a.command.trim().slice(0, 80);
  const rule = neverAuto(a, never, parsed);
  if (rule) return { decision: 'deny', reason: 'never_auto', key, title: `${rule}: ${subject}` };

  // A `cd` is reading only when it stays in the worktrees or the ticket folder.
  const stays = parsed.cds.every(dir => inside(ticket, dir) || worktrees.some(w => inside(w.path, dir)));
  const cls = parsed.cls === 'read' && !stays ? 'exec' : parsed.cls;
  const power = ({ drover: null, read: 'read_code', commit: 'commit', exec: 'run_tests' } as const)[cls];
  if (power && !p.can.includes(power)) return { decision: 'deny', reason: 'power', key, title: `outside powers (${power}): ${subject}` };

  // What the command itself says it writes or deletes in a worktree is judged as that write.
  for (const t of parsed.commands.flatMap(c => c.writes)) {
    if (inside(run, t.path)) continue;
    const v = judgeWrite(t.path, key, subject, t.within);
    if (v.decision === 'deny') return v;
  }
  return { decision: 'allow' };
}
