import { basename, isAbsolute } from 'node:path';
import { plain } from '../cli/format';
import { ConfigError } from '../config/persona';
import { vaultTreesProblem } from '../config/vault';
import { stateDir } from '../paths';
import { realNearest } from '../policy/actions';
import { fold } from '../policy/glob';
import type { Repo } from '../store/repo';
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

/**
 * Why a command only a person's own git command starts could start a file of the worktree (an alias's shell line, a pager, an editor, a diff or merge
 * driver, a credential helper, a gpg or ssh program): herdr's status refresh never reaches it, and drover's own git neutralises it.
 * Such a line may be a small shell program of the human's, so operators, pipes, functions, `$1` and `NAME=value` are theirs to use.
 * Refused is only what can start a file of the worktree: a word anywhere in the line that is a relative path (`./x`, `tools/x`; not
 * `~/x` or `$HOME/x`), and an interpreter or wrapper that is given `-m` (a module is looked for in the folder it runs in first) or
 * whose first argument that is no option is not an absolute path.
 */
export function unsafeTyped(command: string): string | null {
  // A path put together from where the command runs: a `/` right after a substitution, a closing quote, or a variable other than HOME.
  let quote = '';
  for (const [i, ch] of [...command].entries()) {
    const closes = quote !== '' && ch === quote;
    if (closes) quote = '';
    else if (quote === '' && (ch === '"' || ch === "'")) quote = ch;
    const next = /^["']?\//.test(command.slice(i + 1, i + 3)); // a quote may open in between: `$(pwd)"/x"`
    if ((closes || ch === ')' || ch === '`') && next) return 'a command that names a relative path';
  }
  // A variable other than HOME in front of a slash, and any `${...}` but exactly `${HOME}/` (`${PWD:-x}`, `${HOME%x}`).
  if (/\$(?!HOME\/)\w+["']?\/|\$\{(?!HOME\}\/)/.test(command)) return 'a command that names a relative path';
  const line = command.replace(/^!/, '').replace(/["']/g, ' ');
  const relative = (w: string): boolean => /^\.\.?(\/|$)/.test(w) || (w.includes('/') && !isAbsolute(w) && !/^(~|\$HOME|\$\{HOME\})\//.test(w));
  // One simple command after another, wherever an operator, a bracket or a line end parts them.
  for (const part of line.split(/[;&|(){}<>\n]+/)) {
    const all = part.trim().split(/\s+/).filter(Boolean);
    if (all.some(w => w !== '%f' && relative(w.replace(/^--?[\w-]+=/, '')))) return 'a command that names a relative path';
    const [first, ...args] = all.filter((w, i) => !(/^[A-Za-z_]\w*=/.test(w) && all.slice(0, i).every(v => /^[A-Za-z_]\w*=/.test(v)))); // after leading assignments
    const via = first === undefined ? '' : basename(first);
    if (!VIA.test(via) && via !== 'source') continue; // `source x` reads `x` of the folder it runs in, as `. x` does
    const given = args.find(w => !w.startsWith('-') && !/^[A-Za-z_]\w*=/.test(w));
    if (args.includes('-m') || given === undefined || !isAbsolute(given)) return `a command run through ${via.replace(/[^\w.-]/g, '?').slice(0, 40)}, which can load a file from the folder it runs in`;
  }
  return null;
}

/** The lines git-lfs itself writes for its filter: the one program of the first class drover knows by name. */
const BUILT_IN = ['git-lfs clean -- %f', 'git-lfs smudge -- %f', 'git-lfs filter-process', 'git-lfs smudge --skip -- %f', 'git-lfs filter-process --skip'];
const GPG_KEYS = /^gpg\.(.*\.)?program$|^gpg\.ssh\.defaultkeycommand$/;

/** `trusted`: the project's `trusted_git_programs`. `trees`: the project's main checkouts and the ticket's worktrees: a file inside one may be an agent's. */
export interface Trust { trusted: string[]; trees: string[] }

/**
 * Why no ticket may start on the repo `name`, read at `at` (its main checkout, or a worktree of it); a fixed text that names the
 * repo, the key and why; null when there is none. Two classes.
 *
 * What git starts by itself, on the `git status` herdr makes unasked or in the daemon's own commit: `core.hooksPath`,
 * `core.fsmonitor`, the filter drivers, the hooks of the config (`hook.<name>.command`) and, where `commit.gpgsign` is on, the gpg
 * programs. No look at such a command can tell whether it loads code from the folder it runs in (`make`, `awk -f`, a formatter that
 * reads its config there), so none is judged by its looks: a value passes when it is neutral (not set, empty, a boolean; an absolute
 * hooks folder or gpg program outside `trees`, by real path), one of git-lfs's own lines (`BUILT_IN`, spaces aside), or exactly one the human
 * listed (`trusted`). Anything else is refused, with the line to add to `drover.yaml`.
 *
 * What only a person's own git command starts: `unsafeTyped`.
 */
export async function unsafeConfig(git: Pick<GitReader, 'programs'>, name: string, at: Checkout, trust: Trust): Promise<string | null> {
  const found = await git.programs(at);
  if (!found) return `${name}: drover cannot read its git config (is it a git repository?), so it cannot tell whether git would start a file from a ticket's worktree.`;
  const listed = (value: string): boolean => trust.trusted.some(t => t.trim() === value.trim());
  // By real paths (a link, `..`, `//` and, folded, another case all lead where they lead), also for a path that does not exist yet.
  const where = (path: string): string => fold(realNearest(path));
  const trees = trust.trees.map(where);
  const outside = (path: string): boolean => isAbsolute(path) && !trees.some(tree => where(path) === tree || where(path).startsWith(`${tree}/`));
  const known = (command: string): boolean => BUILT_IN.includes(command.trim().replace(/\s+/g, ' ')) || listed(command);
  const signing = found.signs ? found.others.filter(c => GPG_KEYS.test(c.key)) : [];
  const auto = [
    ...(found.hooksPath === null || outside(found.hooksPath) || listed(found.hooksPath) ? [] : [{ key: 'core.hooksPath', command: found.hooksPath }]),
    ...[...(found.fsmonitor === null ? [] : [{ key: 'core.fsmonitor', command: found.fsmonitor }]), ...found.filters, ...found.hooks].filter(c => !known(c.command)),
    ...signing.filter(c => !outside(c.command.trim()) && !listed(c.command)),
  ][0];
  const clean = (text: string): string => plain([...text.trim()].slice(0, 300).join(''));
  if (auto) {
    const key = clean(auto.key).slice(0, 100);
    return `${name}: its git config sets ${key} to ${key === 'core.hooksPath' ? 'a hooks folder' : 'a program'} drover does not know as safe (${clean(auto.command)}). git starts it by itself in a ticket's worktree, where an agent writes files, so no ticket starts on this repo until you say it is yours to trust. To do that, add this line to drover.yaml under trusted_git_programs:\n  - ${JSON.stringify(clean(auto.command))}\nA trusted program that loads code from the folder it runs in (an interpreter, a build tool) can be made to run files an agent wrote.`;
  }
  const bad = found.others.filter(c => !signing.includes(c)).map(c => ({ key: c.key, why: unsafeTyped(c.command) })).find(c => c.why !== null);
  if (!bad) return null;
  const key = clean(bad.key).slice(0, 100);
  return `${name}: its git config sets ${key} to ${bad.why}, so git run in a ticket's worktree could start a file an agent can write there, outside any sandbox. Give ${key} one program by its name or its absolute path, with plain arguments, or unset it.`;
}

/**
 * What a hooks folder or a signing program must lie outside of: the project's main checkouts, every worktree of every ticket the
 * store knows (herdr's and drover's own), and the folder drover makes review worktrees in.
 */
export const knownTrees = (repo: Repo, config: ProjectConfig): string[] =>
  [...Object.values(config.repos), ...repo.listTickets().flatMap(t => repo.worktreesFor(t.key).map(w => w.path)), `${stateDir()}-worktrees`];

/** What is wrong with a vault that is, lies in or holds one of `trees` (`knownTrees`: the store's worktrees, which `loadProject` cannot know), or null. */
const vaultAmong = (config: ProjectConfig, trees: string[]): string | null => (config.vault ? vaultTreesProblem(config.vault.path, trees) : null);

/** `unsafeConfig` of every repo of `config`, in its main checkout: what `drover project add` warns of, after a vault among the worktrees. `trees`: `knownTrees`. */
export async function unsafeRepos(git: Pick<GitReader, 'programs'>, config: ProjectConfig, trees: string[]): Promise<string[]> {
  const found: string[] = [];
  const held = vaultAmong(config, trees);
  if (held !== null) found.push(held);
  const trust = { trusted: config.trustedGitPrograms ?? [], trees };
  for (const [name, main] of Object.entries(config.repos)) {
    const why = await unsafeConfig(git, name, { path: main, gitDir: '' }, trust);
    if (why !== null) found.push(why);
  }
  return found;
}

/** Before a ticket takes `config`: refused (`unsafe_repo_config`) for the first repo `unsafeRepos` names, and as a config error for a vault among the worktrees. */
export async function requireSafeRepos(git: Pick<GitReader, 'programs'>, config: ProjectConfig, trees: string[]): Promise<void> {
  const [why] = await unsafeRepos(git, config, trees);
  if (why !== undefined && why === vaultAmong(config, trees)) throw new ConfigError(`invalid project config:\n- ${why}`, [why]);
  if (why !== undefined) throw new EngineError('unsafe_repo_config', why);
}
