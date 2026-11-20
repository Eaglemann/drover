import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Checkout } from '../../src/engine/git';
import { realGit } from '../../src/engine/git';

/*
 * Real git repositories under the OS temp directory, for the tests of git.ts and of the diff check
 * on real worktrees. `isolate` points HOME and GIT_CONFIG_GLOBAL at an empty folder for the test
 * file, so the developer's own git config neither changes a result nor is touched.
 */

const made: string[] = [];
const saved = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };

export const tmp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
};

/** Call in `beforeAll`; `restore` in `afterAll`. */
export function isolate(): string {
  const home = tmp('drover-git-home-');
  Object.assign(process.env, { HOME: home, GIT_CONFIG_GLOBAL: join(home, 'none'), GIT_CONFIG_NOSYSTEM: '1' });
  return home;
}

export function restore(): void {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
}

/** Runs git in `cwd` as a person would, and returns what it printed; throws when it fails. */
export function sh(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', ...args], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

export function write(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

/** A repository on `main` with a local user and one commit holding `files`. */
export function repository(files: Record<string, string> = { 'a.txt': 'a\n' }): string {
  const dir = tmp('drover-git-');
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.name', 'Test User');
  sh(dir, 'config', 'user.email', 'test@example.com');
  write(dir, files);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** A worktree of `main` on a new branch, as herdr makes one for a ticket. */
export function worktree(main: string, branch = 'feat/S-1-x'): string {
  const dir = join(tmp('drover-git-wt-'), 'wt');
  sh(main, 'worktree', 'add', '-q', '-b', branch, dir);
  return dir;
}

export async function checkout(main: string, path: string): Promise<Checkout> {
  const gitDir = await realGit.gitDir(main, path);
  if (gitDir === null) throw new Error(`no git directory for ${path}`);
  return { path, gitDir };
}

/** An executable that leaves `marker` behind when it runs, then does `then`. */
export function trap(file: string, marker: string, then = ''): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\necho ran >> '${marker}'\n${then}\n`);
  chmodSync(file, 0o755);
  return file;
}

export const ran = (marker: string): boolean => existsSync(marker);
