import { afterAll, expect } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, join } from 'node:path';

/*
 * The e2e suite's isolation from the developer's herdr, preloaded by `bun run test:e2e` so that it
 * holds for every file (each e2e test file imports it before helpers.ts too): one root under /tmp (a
 * macOS temp dir is too long for the session socket under it) holds herdr's config, state and home
 * for every herdr command, server and daemon the suite starts. Bun's spawn does not see changes to
 * process.env, so herdr runs through a wrapper script that sets them (`HERDR`, which helpers.ts uses
 * through DROVER_E2E_HERDR), and every other process gets `ENV` in its env (`isolated`).
 *
 * Roots a killed run left are removed first, their server stopped when its socket is inside them; a
 * root whose run is still going (its `owner` file names a live process: another checkout's suite, say)
 * is left alone. The current root goes at the end, or on SIGINT or SIGTERM. The suite fails when the
 * developer's `~/.config/herdr` gained or lost an entry (log files aside), or its `plugins.json` or
 * anything under `sessions/drover-test` changed (the developer's own herdr rewrites its logs and
 * `session.json` meanwhile, so other files' sizes and mtimes and directories' mtimes are not
 * compared), when `~/.local/state/herdr` gained an entry or has one naming `drover-test` or this
 * run's root (the developer's own herdr writes there too, `agent-detection` among others), or when
 * `~/.herdr` exists.
 */
const SESSION = 'drover-test';
const bin = Bun.which('herdr');
const envOf = (root: string) => ({
  XDG_CONFIG_HOME: join(root, 'cfg'), XDG_STATE_HOME: join(root, 'state'), HOME: join(root, 'home'), HERDR_CONFIG_PATH: join(root, 'config.toml'),
});

/** Stops the `drover-test` server whose socket is inside `root`, if one answers there (no other herdr is ever addressed), then removes `root`. */
function clearRoot(root: string): void {
  if (bin) {
    const herdr = (...args: string[]) => Bun.spawnSync([bin, '--session', SESSION, ...args], { env: { ...process.env, ...envOf(root) }, timeout: 10_000 }).stdout.toString();
    try {
      const { server } = JSON.parse(herdr('status', '--json'));
      if (server.running === true && typeof server.socket === 'string' && server.socket.startsWith(`${root}/`)) herdr('server', 'stop');
    } catch { /* no answer: nothing to stop */ }
  }
  rmSync(root, { recursive: true, force: true });
}

/** Whether the run that made `root` is still going: the process its `owner` file names is alive. */
function owned(root: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(join(root, 'owner'), 'utf8'));
  } catch {
    return false; // none: a run killed before it wrote one, or one from before owners were written
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'; // alive, someone else's
  }
}

for (const name of readdirSync('/tmp').filter(n => n.startsWith('drv-e2e-'))) {
  const path = join(realpathSync('/tmp'), name);
  const s = lstatSync(path);
  if (s.isDirectory() && s.uid === process.getuid!() && !owned(path)) clearRoot(path);
}

export const ROOT = realpathSync(mkdtempSync('/tmp/drv-e2e-'));
writeFileSync(join(ROOT, 'owner'), String(process.pid));
for (const d of ['cfg', 'state', 'home']) mkdirSync(join(ROOT, d));
export const ENV = { ...envOf(ROOT), DROVER_TEST: '1' }; // every daemon of the suite: only local remotes, no `gh` but the one a test names (src/pr/real.ts)
export const CONFIG = ENV.HERDR_CONFIG_PATH;
export const WT = join(ROOT, 'wt'); // where herdr puts worktrees
writeFileSync(CONFIG, `[worktrees]\ndirectory = ${JSON.stringify(WT)}\n`);

/** The wrapper every herdr command of the suite runs through. */
export const HERDR = join(ROOT, 'herdr');
writeFileSync(HERDR, `#!/bin/sh\n${Object.entries(ENV).map(([k, v]) => `export ${k}=${JSON.stringify(v)}`).join('\n')}\nexec ${JSON.stringify(bin ?? 'herdr')} "$@"\n`, { mode: 0o755 });
process.env.DROVER_E2E_HERDR = HERDR;
// No state directory but a world's own is ever the test process's: with the variable unset, a request would go to the developer's
// `~/.local/state/drover` and its daemon (the test process keeps the real HOME). A world sets its own and restores this one (world.ts).
process.env.DROVER_STATE_DIR = join(ROOT, 'none');

/** The environment of a process the suite starts: the test's own, isolated, plus `extra`. */
export const isolated = (extra: Record<string, string> = {}): Record<string, string | undefined> => ({ ...process.env, ...ENV, ...extra });

for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
  process.on(sig, () => {
    clearRoot(ROOT);
    process.exit(code);
  });
}

const home = userInfo().homedir; // the developer's, whatever HOME says
const CONFIG_DIR = join(home, '.config', 'herdr');
const STATE_DIR = join(home, '.local', 'state', 'herdr');

/** Every path under `dir` (itself included) with its size and mtime, or [] when it does not exist. */
function listing(dir: string): { path: string; size: number; mtime: number }[] {
  if (!existsSync(dir)) return [];
  const s = lstatSync(dir);
  const own = { path: dir, size: s.size, mtime: s.mtimeMs };
  return s.isDirectory() ? [own, ...readdirSync(dir).sort().flatMap(n => listing(join(dir, n)))] : [own];
}

/**
 * What the end check compares of `~/.config/herdr`: the name of every entry but log files, and the size and mtime of
 * `plugins.json` and of whatever is under `sessions/drover-test`.
 */
const configState = () => listing(CONFIG_DIR).filter(e => !e.path.endsWith('.log')).map(e => {
  const rel = e.path.slice(CONFIG_DIR.length);
  return rel === '/plugins.json' || rel === `/sessions/${SESSION}` || rel.startsWith(`/sessions/${SESSION}/`) ? e : { path: e.path };
});
const configBefore = configState();
const stateBefore = new Set(listing(STATE_DIR).map(e => e.path));

afterAll(() => {
  clearRoot(ROOT);
  expect(configState()).toEqual(configBefore);
  const ours = (path: string) => [SESSION, basename(ROOT)].some(n => path.slice(STATE_DIR.length).includes(n));
  expect(listing(STATE_DIR).map(e => e.path).filter(p => !stateBefore.has(p) || ours(p))).toEqual([]);
  expect(existsSync(join(home, '.herdr'))).toBe(false);
});
