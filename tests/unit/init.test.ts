import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../src/cli/main';
import { loadProject } from '../../src/config/project';
import { projectName } from '../../src/init/init';

const FILES = ['drover.yaml', 'personas/planner.md', 'personas/minimalist.md', 'personas/skeptic.md', 'personas/dispatcher.md',
  'prompts/intake.md', 'prompts/spec.md', 'prompts/build.md', 'prompts/review.md', 'prompts/manual-test.md', 'prompts/pr.md'];

const dirs: string[] = [];
const saved = process.env.DROVER_STATE_DIR;
let state: string;

const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'drover-init-')); dirs.push(d); return d; };

beforeEach(() => { state = tmp(); process.env.DROVER_STATE_DIR = state; });
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (saved === undefined) delete process.env.DROVER_STATE_DIR;
  else process.env.DROVER_STATE_DIR = saved;
});

async function run(...argv: string[]) {
  let out = '', err = '';
  const code = await main(argv, { out: s => (out += s), err: s => (err += s) });
  return { code, out, err };
}

function snapshot(dir: string): Record<string, string> {
  const o: Record<string, string> = {};
  for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (f.isFile()) { const p = join(f.parentPath, f.name); o[p] = readFileSync(p, 'utf8'); }
  }
  return o;
}

/** Declare one repo in the written drover.yaml, as the user would. */
function addRepo(dir: string): void {
  const repo = join(dir, 'api');
  mkdirSync(repo);
  const git = (...a: string[]) => {
    const r = Bun.spawnSync(['git', ...a], { cwd: repo });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };
  git('init', '-q');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'init');
  const file = join(dir, 'drover.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace('repos: {}', 'repos:\n  api: ./api'));
}

test('init into an empty directory writes every template file', async () => {
  const dir = tmp();
  const r = await run('init', dir);
  expect(r.code).toBe(0);
  for (const f of FILES) expect(existsSync(join(dir, f))).toBe(true);
});

test('the written project loads once it has one repo', async () => {
  const dir = tmp();
  await run('init', dir);
  expect(() => loadProject(dir)).toThrow('repos must name at least one repo');
  addRepo(dir);
  const p = loadProject(dir);
  expect(p.stages.map(s => s.id)).toEqual(['intake', 'spec', 'build', 'review', 'test', 'pr']);
  expect(Object.keys(p.personas).sort()).toEqual(['dispatcher', 'minimalist', 'planner', 'skeptic']);
  expect(p.personas.skeptic!.agent).toBe('codex');
  expect(p.stages.find(s => s.id === 'build')!.maxAttempts).toBe(3);
});

test('the template has a dispatcher supervisor', async () => {
  const dir = tmp();
  await run('init', dir);
  addRepo(dir);
  const p = loadProject(dir);
  expect(p.supervisor).toBe('dispatcher');
  expect(p.personas.dispatcher!.can).toEqual(['read_code', 'restart_agent', 'pause_ticket']);
  expect(p.limits.supervisorTokens).toBe(2000000);
});

test('the project name comes from the directory name', async () => {
  const base = tmp();
  const dir = join(base, 'My Shop_2.0');
  const r = await run('init', dir);
  expect(r.code).toBe(0);
  expect(readFileSync(join(dir, 'drover.yaml'), 'utf8')).toMatch(/^name: "my-shop-2-0"$/m);
  expect(r.out).toContain('--project my-shop-2-0');
});

test.each(['123', 'true', 'null', '1e3', '-', '___'])('a directory named %s gets a name that loads as a string', async leaf => {
  const dir = join(tmp(), leaf);
  const r = await run('init', dir);
  expect(r.code).toBe(0);
  addRepo(dir);
  const p = loadProject(dir);
  expect(typeof p.name).toBe('string');
  expect(r.out).toContain(`--project ${p.name} `);
  expect(readFileSync(join(dir, 'drover.yaml'), 'utf8')).toContain(`name: "${p.name}"`);
});

test('init drops a trailing slash from the printed directory', async () => {
  const dir = tmp();
  const r = await run('init', `${dir}/`);
  expect(r.out).toContain(`initialised in ${dir}\n`);
  expect(r.out).toContain(`edit ${dir}/drover.yaml`);
});

test('a dangling symlink counts as an existing file', async () => {
  const dir = tmp();
  mkdirSync(join(dir, 'prompts'));
  symlinkSync(join(dir, 'nowhere'), join(dir, 'prompts/pr.md'));
  const r = await run('init', dir);
  expect(r.code).toBe(1);
  expect(r.err).toContain('prompts/pr.md');
  expect(existsSync(join(dir, 'drover.yaml'))).toBe(false);
});

test('init creates a missing directory', async () => {
  const dir = join(tmp(), 'a', 'b');
  expect((await run('init', dir)).code).toBe(0);
  expect(existsSync(join(dir, 'drover.yaml'))).toBe(true);
});

test('init twice exits 1 and changes nothing', async () => {
  const dir = tmp();
  await run('init', dir);
  writeFileSync(join(dir, 'prompts/build.md'), 'edited by the user\n');
  const before = snapshot(dir);
  const r = await run('init', dir);
  expect(r.code).toBe(1);
  expect(r.err).toContain(`drover.yaml already exists in ${dir}`);
  expect(snapshot(dir)).toEqual(before);
});

test('init refuses when only a persona file exists, and creates nothing', async () => {
  const dir = tmp();
  mkdirSync(join(dir, 'personas'));
  writeFileSync(join(dir, 'personas/planner.md'), 'mine\n');
  const r = await run('init', dir);
  expect(r.code).toBe(1);
  expect(r.err).toContain('personas/planner.md');
  expect(snapshot(dir)).toEqual({ [join(dir, 'personas/planner.md')]: 'mine\n' });
  expect(existsSync(join(dir, 'drover.yaml'))).toBe(false);
});

test('init prints the next steps', async () => {
  const dir = tmp();
  const r = await run('init', dir);
  expect(r.out).toContain(`drover project initialised in ${dir}\n`);
  expect(r.out).toContain(`edit ${dir}/drover.yaml and list your repos under \`repos:\``);
  expect(r.out).toContain(`drover project add ${dir}`);
  expect(r.out).toContain('drover ticket add DEMO-1 --project');
  expect(r.out).toContain('drover ticket start DEMO-1 --dry');
});

test('init --json prints one document, and an error one when it refuses', async () => {
  const dir = tmp();
  const ok = await run('init', dir, '--json');
  expect(ok.code).toBe(0);
  expect(JSON.parse(ok.out)).toMatchObject({ dir, name: expect.any(String) });
  const again = await run('init', dir, '--json');
  expect(again.code).toBe(1);
  expect(JSON.parse(again.out)).toMatchObject({ ok: false, error: { code: 'exists' } });
});

test('init needs no daemon', async () => {
  await run('init', tmp());
  await run('init', tmp()); // second call after a first, still no daemon
  expect(readdirSync(state)).toEqual([]);
  expect(existsSync(join(state, 'drover.sock'))).toBe(false);
  expect(existsSync(join(state, 'daemon.lock'))).toBe(false);
});

test('a project folder named .drover takes its name from the folder above it', () => {
  expect(projectName('/work/My Shop/.drover')).toBe('my-shop');
  expect(projectName('/work/shop-api/.drover/')).toBe('shop-api');
  expect(projectName('/work/shop-api')).toBe('shop-api');
});
