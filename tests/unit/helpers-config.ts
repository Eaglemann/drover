import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parse, stringify } from 'yaml';

export const FIXTURE = resolve(import.meta.dir, '../fixtures/shop');

export function ensureFixtureRepos(): void {
  for (const name of ['api', 'web']) {
    const dir = join(FIXTURE, 'repos', name);
    if (existsSync(join(dir, '.git'))) continue;
    mkdirSync(dir, { recursive: true });
    const run = (...args: string[]) => {
      const r = Bun.spawnSync(['git', ...args], { cwd: dir });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
    };
    run('init', '-q');
    run('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'init');
  }
}

/** Copy the fixture to a temp dir, replace top-level drover.yaml keys, create repo dirs, return the root. */
export function writeTempProject(overrides: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'drover-proj-'));
  cpSync(FIXTURE, root, { recursive: true, filter: src => !src.startsWith(join(FIXTURE, 'repos')) });
  const file = join(root, 'drover.yaml');
  const cfg = { ...parse(readFileSync(file, 'utf8')), ...overrides };
  writeFileSync(file, stringify(cfg));
  for (const p of Object.values(cfg.repos as Record<string, string>)) {
    if (p.startsWith('~')) continue;
    mkdirSync(isAbsolute(p) ? p : join(root, p), { recursive: true });
  }
  return root;
}
