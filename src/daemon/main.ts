import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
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
const logError = (e: unknown) => console.error(e instanceof Error ? e.stack : e);

async function main(): Promise<void> {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let lock: ReturnType<typeof acquireLock>;
  try {
    lock = acquireLock(dir);
  } catch (e) {
    if (!(e instanceof LockHeldError)) throw e;
    console.error(e.message);
    process.exit(1);
  }
  try {
    const repo = new Repo(openDb(join(dir, 'drover.db')));
    const herdr = createHerdr();
    await herdr.ensureReady();
    const engine = new Engine({
      repo, herdr, clock: { now: Date.now }, runCheck,
      fakeAgentCommand: id => `echo "drover fake agent is not built yet (run ${id})"`,
    });
    const timer = setInterval(() => engine.tick().catch(logError), TICK_MS);
    let stopping = false;
    const server = await startServer({
      engine, repo,
      onStop: () => void shutdown(),
    }, socketPath());
    async function shutdown() {
      if (stopping) return;
      stopping = true;
      clearInterval(timer);
      await server.close();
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
