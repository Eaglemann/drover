import { chmodSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runCheck } from '../engine/check';
import { Engine } from '../engine/engine';
import { realGit } from '../engine/git';
import { type HerdrDriver, HerdrError } from '../herdr/driver';
import { createHerdr } from '../herdr/index';
import { socketPath, stateDir } from '../paths';
import { openDb } from '../store/db';
import { Repo } from '../store/repo';
import { ensureKey } from './key';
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

/** The state directory holds ids of one herdr session's panes and workspaces: it cannot be used with another. */
export class SessionMismatch extends Error {}

/**
 * Binds the state directory to the herdr session the daemon talks to, by its socket path: stored on
 * the first start, and required to be the same on every later one. A daemon started from another
 * environment would otherwise reconcile against another session, find every worktree missing and
 * end every live run.
 */
export async function bindSession(repo: Repo, herdr: HerdrDriver): Promise<void> {
  const socket = await herdr.socketPath();
  const bound = repo.getMeta('herdr_socket');
  if (bound === null) repo.setMeta('herdr_socket', socket);
  else if (bound !== socket) {
    throw new SessionMismatch(
      `this drover state belongs to herdr session ${bound}; current session is ${socket} (set DROVER_HERDR_SESSION, or use another DROVER_STATE_DIR)`);
  }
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
    const key = ensureKey(dir); // exists before the socket listens: no client is ever without one
    const db = openDb(join(dir, 'drover.db'));
    const repo = new Repo(db);
    const herdr = createHerdr();
    await herdr.ensureReady();
    await bindSession(repo, herdr); // before anything is reconciled against this session
    const engine = new Engine({
      repo, herdr, clock: { now: Date.now }, runCheck, fakeAgentCommand: id => fakeAgentCommand(id), git: realGit, refuseRealAgents: true,
    });
    let stopping = false;
    // The server listens first: it narrows the process umask while the socket is made, and nothing
    // else may create a file meanwhile. An agent nudged or relaunched by reconciliation calls the
    // daemon at once, and the fake agent does not retry.
    const server = await startServer({
      engine, repo, key,
      onStop: () => void shutdown(),
    }, socketPath());
    // Queued before any request can arrive (none is read before this turn ends), so every request's
    // operation runs after it.
    const reconciled = engine.reconcile();
    const timer = setInterval(() => engine.tick().catch(logError), TICK_MS);
    await reconciled;
    async function shutdown() {
      if (stopping) return;
      stopping = true;
      clearInterval(timer);
      await server.close(); // stops accepting, drops connections, removes the socket
      engine.killChecks(); // a check must not outlive the daemon: its run is checked again on the next start
      await Promise.race([engine.idle().catch(logError), new Promise(r => setTimeout(r, 5000))]);
      (herdr as { close?: () => void }).close?.(); // the real driver's event connection
      db.close();
      lock.release();
      process.exit(0);
    }
    herdr.onChange(() => engine.herdrChanged().catch(logError));
    // herdr may have restarted while this daemon ran: ids may name other things now, so everything is reconciled again.
    herdr.onReconnect(() => engine.reconcile('reconnect').catch(logError));
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
  } catch (e) {
    lock.release();
    if (e instanceof HerdrError || e instanceof SessionMismatch) console.error(`error: ${e.message}`);
    else console.error(e instanceof Error ? e.stack : e);
    process.exit(1);
  }
}

if (import.meta.main) await main();
