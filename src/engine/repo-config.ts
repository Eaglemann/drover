import { isAbsolute } from 'node:path';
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

/** The first word of a command line, without its quotes. */
const firstWord = (command: string): string => command.trim().replace(/^(["'])(.*?)\1.*$/, '$2').split(/\s/)[0] ?? '';
/** A program given as a relative path with a folder in it: resolved where git runs. */
const relativeProgram = (command: string): boolean => !isAbsolute(firstWord(command)) && firstWord(command).includes('/');

/**
 * Why no ticket may start on the repo `name`, read at `at` (its main checkout, or a worktree of it): the first of `core.hooksPath`
 * (any path that is not absolute), `core.fsmonitor` and each `filter.<driver>.clean|smudge|process` (a command whose first word is a
 * relative path with a slash in it) that is one; a fixed sentence that names the repo and the key. Null when there is none.
 */
export async function unsafeConfig(git: Pick<GitReader, 'programs'>, name: string, at: Checkout): Promise<string | null> {
  const found = await git.programs(at);
  if (!found) return `${name}: drover cannot read its git config (is it a git repository?), so it cannot tell whether git would start a file from a ticket's worktree.`;
  const key = found.hooksPath !== null && !isAbsolute(found.hooksPath) ? 'core.hooksPath'
    : found.fsmonitor !== null && relativeProgram(found.fsmonitor) ? 'core.fsmonitor'
    : found.filters.find(f => relativeProgram(f.command))?.key;
  return key === undefined ? null
    : `${name}: its git config sets ${key.replace(/[^\w.-]/g, '?').slice(0, 100)} to a relative path, so git run in a ticket's worktree would start a file an agent can write there, outside any sandbox. Make ${key.replace(/[^\w.-]/g, '?').slice(0, 100)} an absolute path or unset it.`;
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
