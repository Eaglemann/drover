/**
 * Onboarding a repo (spec section 12): `drover project add` says, per repo without `ARCHITECTURE.md`, what is off for it and the one
 * command that adds a ticket to have the file and the dependency rules written. That ticket is an ordinary one: it takes the project's
 * default flow, is started by the human, and every file it asks for (`ARCHITECTURE.md`, a rule file, the linter's manifest entry) is on
 * the ask-first list, declared in its spec and approved at its gates. Nothing is written into a repo outside a ticket.
 *
 * Every text here is fixed but for the project's and the repo's names, in which the config allows letters, digits, `_` and `-` (and `.`
 * in a project's) and nothing else (config/project.ts): nothing read from a repo is put into an offer or a ticket.
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectConfig } from '../types';
import { EngineError } from './errors';

/**
 * Whether the repo's main checkout has a regular file `ARCHITECTURE.md` at its top; a link, a folder or nothing is none. Null when that
 * cannot be looked at (the repo's path is no folder, or one above it cannot be searched): never a throw.
 */
function looked(config: ProjectConfig, repo: string): boolean | null {
  try {
    return lstatSync(join(config.repos[repo]!, 'ARCHITECTURE.md'), { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return null;
  }
}

/** One line per repo of the project that has no `ARCHITECTURE.md`, as `drover project add` prints them. */
export const onboardOffers = (config: ProjectConfig): string[] => Object.keys(config.repos).filter(r => looked(config, r) !== true).map(r =>
  `repo ${r} has no ARCHITECTURE.md: the architecture file, the dependency rules and the decision records are off for it; the scope fence still applies. `
  + `To have them written in a ticket: drover project onboard ${config.name} --repo ${r}`);

export const ONBOARD_TITLE = (repo: string): string => `Onboard ${repo}: ARCHITECTURE.md and dependency rules`;

export const ONBOARD_BODY = (repo: string): string =>
  `Write ARCHITECTURE.md at the top of the repo ${repo}, from the code as it is: its layers and modules, which may depend on which, the main entities, the patterns in use, `
  + 'and a "never do" list. Where the repo is TypeScript or JavaScript, also add dependency-cruiser as a dev dependency and a .dependency-cruiser.cjs that expresses the '
  + '"may depend on" part; where it is Python, import-linter and a .importlinter. Describe what is, not what should be: a rule the code breaks today is listed as a known '
  + 'exception, not enforced. Every one of these files is an important change (architecture, dependencies): declare each in the spec.';

/** The onboarding ticket of `repo`, a repo of the project that has no `ARCHITECTURE.md` yet. */
export function onboardTicket(config: ProjectConfig, repo: string): { key: string; title: string; body: string } {
  if (!Object.hasOwn(config.repos, repo)) throw new EngineError('unknown_repo', `unknown repo ${repo}; repos: ${Object.keys(config.repos).join(', ')}`);
  const has = looked(config, repo);
  if (has === null) throw new EngineError('bad_state', `the folder of repo ${repo} cannot be read`);
  if (has) throw new EngineError('bad_state', `repo ${repo} already has ARCHITECTURE.md`);
  return { key: `ONBOARD-${repo}`, title: ONBOARD_TITLE(repo), body: ONBOARD_BODY(repo) };
}
