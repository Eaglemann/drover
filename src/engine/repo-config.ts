import { basename, isAbsolute } from 'node:path';
import type { ProjectConfig } from '../types';
import { EngineError } from './errors';
import type { Checkout, GitReader } from './git';

/*
 * A ticket's worktree holds files its agent wrote. Where the repository's git config names a program by a relative path (a hooks
 * folder, a file-system monitor, a filter driver's command), git resolves it in the folder it runs in: any git run in that worktree,
 * herdr's, the human's or a shell prompt's, would start the agent's file outside every sandbox, with nothing committed. No stage's
 * diff check sees that (it holds a changed file of the hooks folder for approval, and only at a commit). So such a repo starts no
 * ticket: the config is read in the main checkout before a worktree is made, and once more as each new worktree sees it (a
 * conditional include can hold only there).
 */

/** Programs that run what they are given, or load code from the folder they run in, whatever their arguments: by name, also at the end of an absolute path. */
const VIA = /^(sh|bash|zsh|dash|ksh|fish|env|exec|command|nohup|time|xargs|python[\d.]*|node|deno|bun|ruby|perl|php|lua|osascript)$/;

/** The words of a command line as a shell would split it, quotes taken off; null when a quote does not close. */
function words(command: string): string[] | null {
  const out: string[] = [];
  let word: string | null = null;
  let quote = '';
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = '';
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= '';
    } else if (/\s/.test(ch)) {
      if (word !== null) out.push(word);
      word = null;
    } else word = (word ?? '') + ch;
  }
  if (word !== null) out.push(word);
  return quote ? null : out;
}

/**
 * Why a command of the git config (a filter, a monitor, a pager, a helper, an alias's shell line: git hands each to a shell, in the
 * folder it runs in) is not plainly one program that is the human's own; null when it is: a bare name or an absolute path that is no
 * interpreter or wrapper, with arguments that name no relative path. The whole line is judged: a shell operator or an expansion
 * anywhere, a variable assignment in front, a word (but `%f`, the file git names) that is a relative path, and a first word that runs
 * what it is given or loads code from where it runs (`sh x`, `python3 -m mod`: Python looks in that folder first) each refuse it.
 */
export function unsafeProgram(command: string): string | null {
  const line = command.replace(/^!/, ''); // a credential helper's and an alias's mark of a shell line
  if (/[;&|<>`\\]|\$[({\w]/.test(line)) return 'a command with a shell operator or expansion';
  const all = words(line);
  if (all === null) return 'a command whose quotes do not close';
  if (!all.length) return null;
  if (/^[A-Za-z_]\w*=/.test(all[0]!)) return 'a command that starts with a variable assignment';
  const via = basename(all[0]!);
  if (VIA.test(via)) return `a command run through ${via.replace(/[^\w.-]/g, '?').slice(0, 40)}, which can load a file from the folder it runs in`;
  const relative = (w: string): boolean => w === '.' || w === '..' || (!isAbsolute(w) && !w.startsWith('~/') && w.includes('/'));
  return all.some(w => w !== '%f' && relative(w.replace(/^--?[\w-]+=/, ''))) ? 'a command that names a relative path' : null;
}

/**
 * As `unsafeProgram`, for a command only a person's own git command starts (an alias's shell line, a pager, an editor, a diff or merge
 * driver, a credential helper, a gpg or ssh program): herdr's status refresh never reaches it, and drover's own git neutralises it.
 * Such a line may be a small shell program of the human's, so operators, pipes, functions, `$1` and `NAME=value` are theirs to use.
 * Refused is only what can start a file of the worktree: a word anywhere in the line that is a relative path (`./x`, `tools/x`; not
 * `~/x` or `$HOME/x`), and an interpreter or wrapper that is given `-m` (a module is looked for in the folder it runs in first) or
 * whose first argument that is no option is not an absolute path.
 */
export function unsafeTyped(command: string): string | null {
  const line = command.replace(/^!/, '').replace(/["']/g, ' ');
  const relative = (w: string): boolean => /^\.\.?(\/|$)/.test(w) || (w.includes('/') && !isAbsolute(w) && !/^(~|\$HOME|\$\{HOME\})\//.test(w));
  // One simple command after another, wherever an operator, a bracket or a line end parts them.
  for (const part of line.split(/[;&|(){}<>\n]+/)) {
    const all = part.trim().split(/\s+/).filter(Boolean);
    if (all.some(w => w !== '%f' && relative(w.replace(/^--?[\w-]+=/, '')))) return 'a command that names a relative path';
    const [first, ...args] = all.filter((w, i) => !(/^[A-Za-z_]\w*=/.test(w) && all.slice(0, i).every(v => /^[A-Za-z_]\w*=/.test(v)))); // after leading assignments
    const via = first === undefined ? '' : basename(first);
    if (!VIA.test(via)) continue;
    const given = args.find(w => !w.startsWith('-') && !/^[A-Za-z_]\w*=/.test(w));
    if (args.includes('-m') || given === undefined || !isAbsolute(given)) return `a command run through ${via.replace(/[^\w.-]/g, '?').slice(0, 40)}, which can load a file from the folder it runs in`;
  }
  return null;
}

/**
 * Why no ticket may start on the repo `name`, read at `at` (its main checkout, or a worktree of it): the first of `core.hooksPath`
 * (any path that is not absolute), of `core.fsmonitor` and the filter drivers that `unsafeProgram` refuses, and of every other command
 * of `Programs` that `unsafeTyped` refuses; a fixed sentence that names the repo, the key and why. Null when there is none.
 */
export async function unsafeConfig(git: Pick<GitReader, 'programs'>, name: string, at: Checkout): Promise<string | null> {
  const found = await git.programs(at);
  if (!found) return `${name}: drover cannot read its git config (is it a git repository?), so it cannot tell whether git would start a file from a ticket's worktree.`;
  // Two classes. What a plain `git status` starts by itself (herdr makes one unasked): the strict rule. What only a person's own git
  // command starts: the rule for a human's own shell line.
  const auto = [...(found.fsmonitor === null ? [] : [{ key: 'core.fsmonitor', command: found.fsmonitor }]), ...found.filters];
  const bad = found.hooksPath !== null && !isAbsolute(found.hooksPath) ? { key: 'core.hooksPath', why: 'a relative path' }
    : [...auto.map(c => ({ key: c.key, why: unsafeProgram(c.command) })), ...found.others.map(c => ({ key: c.key, why: unsafeTyped(c.command) }))].find(c => c.why !== null);
  if (!bad) return null;
  const key = bad.key.replace(/[^\w.:/-]/g, '?').slice(0, 100);
  return `${name}: its git config sets ${key} to ${bad.why}, so git run in a ticket's worktree could start a file an agent can write there, outside any sandbox. Give ${key} one program by its name or its absolute path, with plain arguments, or unset it.`;
}

/** `unsafeConfig` of every repo of `config`, in its main checkout: what `drover project add` warns of. */
export async function unsafeRepos(git: Pick<GitReader, 'programs'>, config: ProjectConfig): Promise<string[]> {
  const found: string[] = [];
  for (const [name, main] of Object.entries(config.repos)) {
    const why = await unsafeConfig(git, name, { path: main, gitDir: '' });
    if (why !== null) found.push(why);
  }
  return found;
}

/** Before a ticket takes `config`: refused (`unsafe_repo_config`) for the first repo `unsafeRepos` names. */
export async function requireSafeRepos(git: Pick<GitReader, 'programs'>, config: ProjectConfig): Promise<void> {
  const [why] = await unsafeRepos(git, config);
  if (why !== undefined) throw new EngineError('unsafe_repo_config', why);
}
