import { chmodSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runCheck } from '../engine/check';
import { Engine } from '../engine/engine';
import { HerdrError } from '../herdr/driver';
import { createHerdr } from '../herdr/index';
import { socketPath, stateDir } from '../paths';
import { openDb } from '../store/db';
import { Repo } from '../store/repo';
import { acquireLock, LockHeldError } from './lock';
import { startServer } from './server';

const TICK_MS = 5000;
const FAKE_AGENT = resolve(import.meta.dir, '../agents/fake.ts');
const logError = (e: unknown) => console.error(e instanceof Error ? e.stack : e);
const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * The line typed into a plain pane to start the fake agent. It holds only the run id and absolute
 * paths the daemon knows, each single-quoted: nothing from tickets, stages, personas or repos.
 */
export function fakeAgentCommand(
  runId: number, paths = { bun: process.execPath, script: FAKE_AGENT, stateDir: resolve(stateDir()) },
): string {
  return `DROVER_STATE_DIR=${quote(paths.stateDir)} ${quote(paths.bun)} ${quote(paths.script)} --run ${runId}`;
}

async function main(): Promise<void> {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  let lock: ReturnType<typeof acquireLock>;
  try {
    lock = acquireLock(dir);
  } catch (e) {
    if (!(e instanceof LockHeldError)) throw e;
    console.error(e.message);
    process.exit(1);
  }
  try {
    const db = openDb(join(dir, 'drover.db'));
    const repo = new Repo(db);
    const herdr = createHerdr();
    await herdr.ensureReady();
    const engine = new Engine({
      repo, herdr, clock: { now: Date.now }, runCheck, fakeAgentCommand: id => fakeAgentCommand(id), refuseRealAgents: true,
    });
    // Queued first, so every request's operation runs after it. The server starts meanwhile: an agent
    // nudged or relaunched by reconciliation calls the daemon at once, and the fake agent does not retry.
    const reconciled = engine.reconcile();
    const timer = setInterval(() => engine.tick().catch(logError), TICK_MS);
    let stopping = false;
    const server = await startServer({
      engine, repo,
      onStop: () => void shutdown(),
    }, socketPath());
    await reconciled;
    async function shutdown() {
      if (stopping) return;
      stopping = true;
      clearInterval(timer);
      await server.close(); // stops accepting, drops connections, removes the socket
      await Promise.race([engine.idle().catch(logError), new Promise(r => setTimeout(r, 5000))]);
      (herdr as { close?: () => void }).close?.(); // the real driver's event connection
      db.close();
      lock.release();
      process.exit(0);
    }
    herdr.onChange(() => engine.herdrChanged().catch(logError));
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
  } catch (e) {
    lock.release();
    if (e instanceof HerdrError) console.error(`error: ${e.message}`);
    else console.error(e instanceof Error ? e.stack : e);
    process.exit(1);
  }
}

if (import.meta.main) await main();
