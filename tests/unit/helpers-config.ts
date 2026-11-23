import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parse, stringify } from 'yaml';

export const FIXTURE = resolve(import.meta.dir, '../fixtures/shop');

// No unit test reads, or can change, the developer's own git config: git started from here or by the code under test gets an empty one.
process.env.GIT_CONFIG_GLOBAL ??= '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM ??= '1';

export function ensureFixtureRepos(): void {
  for (const name of ['api', 'web']) {
    const dir = join(FIXTURE, 'repos', name);
    if (existsSync(join(dir, '.git'))) continue;
    mkdirSync(dir, { recursive: true });
    const run = (...args: string[]) => {
      const r = Bun.spawnSync(['git', ...args], { cwd: dir, env: { ...process.env } });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
    };
    run('init', '-q');
    run('config', 'user.name', 'test'); // local: the daemon commits a stage as the repository's own user
    run('config', 'user.email', 'test@example.com');
    run('commit', '--allow-empty', '-qm', 'init');
  }
}

const made: string[] = [];

/** Removes every temp project `writeTempProject` made; each test file calls it after each test (or all). */
export function removeTempProjects(): void {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
}

/** The stage list with `self_audit: false` on every stage a persona owns that does not set the key (a `remember` stage takes no such key). */
const unaudited = (stages: unknown): unknown => (Array.isArray(stages)
  ? stages.map(s => (s && typeof s === 'object' && typeof s.owner === 'string' && s.owner !== 'human' && s.id !== 'remember' && s.self_audit === undefined ? { ...s, self_audit: false } : s))
  : stages);

/**
 * Copy the fixture to a temp dir, replace top-level drover.yaml keys, create repo dirs, return the root. Removed by `removeTempProjects`.
 * The self-audit (default on for a persona that edits code) is switched off on every persona-owned stage that does not set `self_audit`,
 * in `stages` and in each flow: a test about audits sets the key.
 */
export function writeTempProject(overrides: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'drover-proj-'));
  made.push(root);
  cpSync(FIXTURE, root, { recursive: true, filter: src => !src.startsWith(join(FIXTURE, 'repos')) });
  const file = join(root, 'drover.yaml');
  const cfg = { ...parse(readFileSync(file, 'utf8')), ...overrides };
  cfg.stages = unaudited(cfg.stages);
  if (cfg.flows && typeof cfg.flows === 'object' && !Array.isArray(cfg.flows)) cfg.flows = Object.fromEntries(Object.entries(cfg.flows).map(([name, stages]) => [name, unaudited(stages)]));
  writeFileSync(file, stringify(cfg));
  for (const p of Object.values(cfg.repos as Record<string, string>)) {
    if (typeof p !== 'string' || p.startsWith('~')) continue;
    mkdirSync(isAbsolute(p) ? p : join(root, p), { recursive: true });
  }
  return root;
}
