import { afterAll, expect } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';

/*
 * The e2e suite's isolation from the developer's herdr, preloaded by `bun run test:e2e` so that it
 * holds for every file (each e2e test file imports it before helpers.ts too): one root under /tmp (a
 * macOS temp dir is too long for the session socket under it) holds herdr's config, state and home
 * for every herdr command, server and daemon the suite starts. Bun's spawn does not see changes to
 * process.env, so herdr runs through a wrapper script that sets them (`HERDR`, which helpers.ts uses
 * through DROVER_E2E_HERDR), and every other process gets `ENV` in its env (`isolated`). At the end
 * the root is removed, and the suite fails when the developer's `~/.config/herdr` or
 * `~/.local/state/herdr` changed in any way (names, sizes, mtimes) or `~/.herdr` exists.
 */
export const ROOT = realpathSync(mkdtempSync('/tmp/drv-e2e-'));
for (const d of ['cfg', 'state', 'home']) mkdirSync(join(ROOT, d));
export const CONFIG = join(ROOT, 'config.toml');
export const WT = join(ROOT, 'wt'); // where herdr puts worktrees
writeFileSync(CONFIG, `[worktrees]\ndirectory = ${JSON.stringify(WT)}\n`);
export const ENV = { XDG_CONFIG_HOME: join(ROOT, 'cfg'), XDG_STATE_HOME: join(ROOT, 'state'), HOME: join(ROOT, 'home'), HERDR_CONFIG_PATH: CONFIG };

/** The wrapper every herdr command of the suite runs through. */
export const HERDR = join(ROOT, 'herdr');
writeFileSync(HERDR, `#!/bin/sh\n${Object.entries(ENV).map(([k, v]) => `export ${k}=${JSON.stringify(v)}`).join('\n')}\nexec ${JSON.stringify(Bun.which('herdr') ?? 'herdr')} "$@"\n`, { mode: 0o755 });
process.env.DROVER_E2E_HERDR = HERDR;

/** The environment of a process the suite starts: the test's own, isolated, plus `extra`. */
export const isolated = (extra: Record<string, string> = {}): Record<string, string | undefined> => ({ ...process.env, ...ENV, ...extra });

const home = userInfo().homedir; // the developer's, whatever HOME says
const WATCHED = [join(home, '.config', 'herdr'), join(home, '.local', 'state', 'herdr')];

/** Every path under `dir` with its size and mtime, or [] when it does not exist. */
function listing(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const s = lstatSync(dir);
  const own = `${dir} ${s.size} ${s.mtimeMs}`;
  return s.isDirectory() ? [own, ...readdirSync(dir).sort().flatMap(n => listing(join(dir, n)))] : [own];
}

const before = WATCHED.flatMap(listing);

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
  expect(WATCHED.flatMap(listing)).toEqual(before);
  expect(existsSync(join(home, '.herdr'))).toBe(false);
});
