import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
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
  const server = await startServer({ engine: env.engine, repo: env.repo, key, onStop }, socket);
  servers.push(server);
  return { ...env, dir, socket, server, key };
}

export async function stopServers(): Promise<void> {
  for (const s of servers.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}
