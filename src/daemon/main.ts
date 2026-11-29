import { chmodSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BUN_OPTIONS, quote } from '../agents/channel';
import { loadProject } from '../config/project';
import { budgetReader } from '../engine/budget';
import { runCheck } from '../engine/check';
import { Engine } from '../engine/engine';
import { dropFetchRefs, FETCH_REFS, gitHooksProblem, gitTooOld, realGit } from '../engine/git';
import { type HerdrDriver, HerdrError } from '../herdr/driver';
import { createHerdr } from '../herdr/index';
import { socketPath, stateDir } from '../paths';
import type { PrDriver } from '../pr/driver';
import { FakePr } from '../pr/fake';
import { realPr } from '../pr/real';
import { openDb } from '../store/db';
import { Repo } from '../store/repo';
import { agentHandlers, startAgentChannel } from './agents';
import { startJudge } from './judge';
import { ensureKey } from './key';
import { acquireLock, LockHeldError } from './lock';
import { seatHandlers } from './seats';
import { startServer } from './server';
import { telegramPinger } from './telegram';
import { turnHandlers } from './turns';

const TICK_MS = 5000;
const FAKE_AGENT = resolve(import.meta.dir, '../agents/fake.ts');
const logError = (e: unknown) => console.error(e instanceof Error ? e.stack : e);

/**
 * The line typed into a plain pane to start the fake agent. It holds only absolute paths the daemon
 * built (the run directory and the run's control directory among them), each single-quoted.
 */
export function fakeAgentCommand(runDir: string, ctl: string, paths = { bun: process.execPath, script: FAKE_AGENT }): string {
  return `${quote(paths.bun)} ${BUN_OPTIONS} ${quote(paths.script)} --run-dir ${quote(runDir)} --ctl ${quote(ctl)}`;
}

/**
 * The daemon's pull request driver. Only with `DROVER_TEST=1`: `DROVER_PR=fake` gives the fake, `DROVER_GH` names
 * the `gh` to run (without it none is run), and only local remotes are reached.
 */
export function prDriver(env: Record<string, string | undefined> = process.env): PrDriver {
  const test = env.DROVER_TEST === '1';
  if (test && env.DROVER_PR === 'fake') return new FakePr();
  return realPr({ gh: test ? env.DROVER_GH : undefined, test });
}

/**
 * Removes, in the main checkout of every repository of every registered project, the refs a daemon
 * killed during a fetch left (src/pr/real.ts). A repository where that fails is logged and left.
 */
export async function clearFetchRefs(repo: Repo, drop = dropFetchRefs, log: (line: string) => void = console.error): Promise<void> {
  for (const project of repo.listProjects()) {
    try {
      for (const main of Object.values(loadProject(project.path).repos)) {
        if (!(await drop(main))) log(`warning: ${FETCH_REFS}* could not be cleared in ${main}`);
      }
    } catch (e) {
      log(`warning: ${FETCH_REFS}* could not be cleared for project ${project.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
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
  // Here and not in a ticket's preflight: every stage's diff check snapshots with this git, fake and `--dry` tickets too, and so do the tickets the start reconciles.
  const oldGit = await gitTooOld() ?? await gitHooksProblem(); // the second: tried for real, in a repository of its own under the temp directory
  if (oldGit !== null) {
    console.error(`error: ${oldGit}`);
    process.exit(1);
  }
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
    await clearFetchRefs(repo); // before anything can fetch
    const pinger = telegramPinger(dir, process.env, fetch, line => console.error(line));
    const engine = new Engine({
      repo, herdr, clock: { now: Date.now }, runCheck, fakeAgentCommand: (runDir, ctl) => fakeAgentCommand(runDir, ctl), git: realGit, pr: prDriver(),
      onAsk: a => pinger?.ping(a.ticket, a.title, a.audience),
      onNotice: t => pinger?.ping('drover', t), // a limit hold, or a plan window near its limit: a fixed text of drover's own (engine/limits.ts)
    });
    let stopping = false;
    let channel: ReturnType<typeof startAgentChannel> | undefined;
    // The server listens first: it narrows the process umask while the socket is made, and nothing
    // else may create a file meanwhile.
    const server = await startServer({
      engine, repo, herdr, key,
      onStop: () => void shutdown(),
    }, socketPath());
    // Queued before any request can arrive (none is read before this turn ends), so every request's
    // operation runs after it.
    const reconciled = engine.reconcile();
    const budget = budgetReader(repo, engine); // token totals are read here, outside the engine's queue and away from hook decisions
    const timer = setInterval(() => {
      engine.tick().catch(logError);
      budget.refresh().catch(logError);
    }, TICK_MS);
    await reconciled;
    // Agents', supervisor turns' and seats' requests wait in their directories until now: none is carried out before the first reconcile.
    const judge = startJudge(realGit);
    if (!stopping) channel = startAgentChannel(repo, agentHandlers(engine, repo, judge), undefined, undefined, turnHandlers(engine, repo, judge), seatHandlers(engine, repo, judge));
    async function shutdown() {
      if (stopping) return;
      stopping = true;
      clearInterval(timer);
      const answered = channel?.stop(); // no new request is taken; those in flight answer before the store closes
      await server.close(); // stops accepting, drops connections, removes the socket
      engine.killChecks(); // a check must not outlive the daemon: its run is checked again on the next start
      await Promise.race([Promise.all([engine.idle(), answered]).catch(logError), new Promise(r => setTimeout(r, 5000))]);
      judge.stop();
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
