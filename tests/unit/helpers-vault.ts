import { tmpdir } from 'node:os';
import { realVault, vaultPathProblem, vaultTempProblem } from '../../src/config/vault';
import { sh, tmp, write } from './helpers-git';

/** What every test vault holds as its own instructions file. */
export const TEST_AGENTS = '# Test vault\n\nNotes go in notes/, one decision per note.\n';
const NOWHERE = { root: '/p', repos: [], state: '/s' };

/**
 * A vault of the test's own: a git repository on `main` in a new folder under the OS temp directory, with its own `AGENTS.md`, `files`,
 * one commit and a local git user. Removed with the other temp folders of `helpers-git` (`restore`).
 *
 * The owner's real vault is never handed out and never touched: the temp directory is judged as a string before a folder is made in
 * it, and the new folder again before anything is written there; either throws. `guarded`: the folder to stay out of, the real vault
 * unless a test names a stand-in.
 */
export function tempVault(files: Record<string, string> = {}, guarded: string = realVault()): string {
  const refuse = (path: string): void => {
    const problem = (path === tmpdir() ? null : vaultTempProblem(path)) ?? vaultPathProblem(path, NOWHERE, guarded); // the new folder: under the temp directory, whatever home this process has
    if (problem !== null) throw new Error(`tempVault: ${path} cannot be a test vault: ${problem}`);
  };
  refuse(tmpdir());
  const dir = tmp('vault-');
  refuse(dir);
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.name', 'Vault Owner');
  sh(dir, 'config', 'user.email', 'owner@example.com');
  write(dir, { 'AGENTS.md': TEST_AGENTS, ...files });
  sh(dir, 'add', '-A');
  sh(dir, '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'commit', '-q', '-m', 'init'); // no maintenance left running in the new `.git` behind the test's back
  return dir;
}
