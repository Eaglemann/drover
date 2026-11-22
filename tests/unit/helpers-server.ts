import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Probe } from '../../src/agents/launch';
import { ensureKey } from '../../src/daemon/key';
import { startServer } from '../../src/daemon/server';
import { setup } from './helpers';

const servers: { close(): Promise<void> }[] = [];
const dirs: string[] = [];

/** A real server with its human key on a socket in a short temp state dir (socket paths are limited to about 100 bytes), engine on MockHerdr. */
export async function serve(overrides: Record<string, unknown> = {}, onStop?: () => void) {
  const env = await setup(overrides);
  const dir = mkdtempSync('/tmp/drv-');
  dirs.push(dir);
  process.env.DROVER_STATE_DIR = dir; // restored by teardown
  const socket = join(dir, 'drover.sock');
  const key = ensureKey(dir); // the client reads it from the state dir, as for a real daemon
  // The preflight asks this stand-in, never the installed programs: both agents present, current and logged in, nothing trusted.
  const probe: Probe = {
    which: bin => `/x/${bin}`, version: async bin => (bin === 'claude' ? '2.1.328' : '0.145.0'), loggedIn: async () => true, topLevel: repo => repo, claudeTrusted: () => false,
    exists: path => path.endsWith('/.codex/auth.json') || path === '/bin/zsh', env: name => (name === 'SHELL' ? '/bin/zsh' : undefined), codexFeatures: async () => ['hooks', 'shell_tool'], tempRoots: () => [realpathSync('/tmp')],
    accountShell: async () => '/bin/zsh',
  };
  const server = await startServer({ engine: env.engine, repo: env.repo, herdr: env.herdr, key, onStop, probe }, socket);
  servers.push(server);
  return { ...env, dir, socket, server, key, probe }; // `probe`: a test may replace what it answers
}

export async function stopServers(): Promise<void> {
  for (const s of servers.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}
