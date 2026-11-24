import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { realVault, vaultPathProblem, vaultTempProblem } from '../../src/config/vault';
import { call } from '../../src/daemon/client';
import { pidAlive, readLockPid } from '../../src/daemon/lock';
import type { Ask, PrRow, Seat, StageRun, Ticket, TicketState, Worktree } from '../../src/types';
import { writeTempProject } from '../unit/helpers-config';
import { TEST_AGENTS } from '../unit/helpers-vault';
import { readState, type StandinState, writeState } from './gh-standin';
import { isolated, ROOT } from './isolate';
import { stillOwn } from './own';
import { ghSleepCreate, ghWrapper, git, herdr, noneLeft, readPane, remotes, SESSION, waitFor } from './helpers';

/*
 * One test's own drover: a root inside the suite's own (`/tmp/drv-e2e-*`, isolate.ts, which removes what a killed run left there) holding the fixture project (`<root>/shop`), its local remotes and the
 * stand-in gh's state; a state directory; and a daemon on them, in the suite's isolated `drover-test` herdr session (the test file
 * starts the herdr server). Every agent is the fake one. `end()` checks what every test of these files ends with (nothing the
 * stand-in refused, every remote under the root), stops the daemon and removes everything.
 */

const DROVER = resolve(import.meta.dir, '../..');
const MAIN = join(DROVER, 'src/daemon/main.ts');
export const CLI = join(DROVER, 'src/cli/main.ts');
const BUN = [process.execPath, '--no-env-file', '--config=/dev/null'];
const SAVED = ['DROVER_STATE_DIR', 'DROVER_HERDR_SESSION'] as const;

export type LogRow = { actor: string; action: string; reason: string | null };
export type Shown = { ticket: Ticket & { otherFlow?: boolean }; runs: StageRun[]; worktrees: Worktree[]; prs: PrRow[]; seats: Seat[] };

/** Polls `fn` every 200 ms until it returns something other than undefined. */
export async function until<T>(what: string, fn: () => Promise<T | undefined> | T | undefined, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms / 1000} s waiting for ${what}`);
    await Bun.sleep(200);
  }
}

export interface WorldOptions {
  /** Replaces top-level keys of the fixture's drover.yaml. */
  overrides?: Record<string, unknown>;
  /** Files written into the project before it is registered, by their path in it (a persona, say). */
  files?: Record<string, string>;
  /** Local bare remotes as `origin` of both repos (helpers.ts `remotes`). */
  remotes?: boolean;
  /** `pr create` of the stand-in gh waits this long, until the test says otherwise (`gh.sleepCreate`). */
  sleepCreateMs?: number;
  /** Added to the daemon's environment. */
  env?: Record<string, string>;
  /** A temp vault of this world's own (`makeVault`), named in the project file as `vault: { path }`; `world.vault` is its path. */
  vault?: boolean;
}

/** The notes every world's vault starts with, committed: a test stages the first, modifies the second and leaves the third alone. */
export const VAULT_NOTES = { 'staged.md': 'staged\n', 'modified.md': 'modified\n', 'old.md': 'old\n' };

/**
 * A vault of the world's own at `dir`, under its root, made as `tempVault` makes one (tests/unit/helpers-vault.ts): refused, before
 * anything is written, unless it lies under the OS temp directory and is nowhere near the owner's real vault (judged as strings: no
 * file call is ever made on that one); a git repository on `main` with a local user, its own `AGENTS.md`, the three notes and one
 * commit. Its `origin` is the local bare repository `<dir>-origin.git`, which holds that commit: nothing may ever be pushed there.
 */
function makeVault(dir: string): string {
  const problem = vaultTempProblem(dir) ?? vaultPathProblem(dir, { root: '/p', repos: [], state: '/s' });
  if (problem !== null) throw new Error(`${dir} cannot be a test vault: ${problem}`);
  const origin = `${dir}-origin.git`;
  git('init', '-q', '-b', 'main', dir);
  git('-C', dir, 'config', 'user.name', 'Vault Owner');
  git('-C', dir, 'config', 'user.email', 'owner@example.com');
  for (const [name, text] of Object.entries({ 'AGENTS.md': TEST_AGENTS, ...VAULT_NOTES })) writeFileSync(join(dir, name), text);
  git('-C', dir, 'add', '-A');
  git('-C', dir, '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'commit', '-q', '-m', 'init');
  git('init', '-q', '--bare', '-b', 'main', origin);
  git('-C', dir, 'remote', 'add', 'origin', origin);
  git('-C', dir, 'push', '-q', 'origin', 'main'); // the owner's own push, before any daemon: the only one there ever is
  return origin;
}

export type World = Awaited<ReturnType<typeof world>>;

let made = 0;

export async function world(o: WorldOptions = {}) {
  const root = realpathSync(mkdtempSync(join(ROOT, 'w-')));
  const state = mkdtempSync(join(ROOT, 's-')); // short: the socket path is limited
  const project = join(root, 'shop');
  // herdr keeps every worktree of the suite under one folder, by repo name and branch: a branch of this test is no other test's.
  const vault = join(root, 'vault');
  renameSync(writeTempProject({ branch: `feat/w${process.pid}-${++made}/{key}-{slug}`, ...(o.vault ? { vault: { path: vault } } : {}), ...o.overrides }), project);
  const vaultOrigin = o.vault ? makeVault(vault) : null;
  const vaultRefs = vaultOrigin === null ? '' : git('--git-dir', vaultOrigin, 'for-each-ref');
  for (const [rel, text] of Object.entries(o.files ?? {})) writeFileSync(join(project, rel), text);
  const mains = Object.fromEntries(['api', 'web'].map(name => [name, join(project, 'repos', name)]));
  for (const main of Object.values(mains)) {
    git('init', '-q', '-b', 'main', main);
    git('-C', main, 'config', 'user.name', 'test'); // local: the daemon commits a stage as the repository's own user
    git('-C', main, 'config', 'user.email', 'test@example.com');
    git('-C', main, 'commit', '-q', '--allow-empty', '-m', 'init');
  }
  const bares = o.remotes ? remotes(root) : {};
  const ghState = join(root, 'gh-state.json');
  const saved = Object.fromEntries(SAVED.map(k => [k, process.env[k]]));
  Object.assign(process.env, { DROVER_STATE_DIR: state, DROVER_HERDR_SESSION: SESSION });
  const ghPath = ghWrapper(root); // once: every daemon and command of this world gets the same file
  if (o.sleepCreateMs !== undefined) ghSleepCreate(root, o.sleepCreateMs);
  const env = (extra: Record<string, string> = {}) => isolated({ DROVER_STATE_DIR: state, DROVER_HERDR_SESSION: SESSION, DROVER_GH: ghPath, ...o.env, ...extra });

  const rpc = <T = any>(method: string, params: object = {}, timeoutMs?: number) => {
    stillOwn(state); // `call` reads the variable at each request: a world that is over must not reach the next one's daemon (own.ts)
    return call<T>(method, params, { autoStart: false, timeoutMs });
  };

  /** Which socket file is there (inode and change time), or null. */
  const socketId = (): string | null => {
    try {
      const s = statSync(join(state, 'drover.sock'));
      return `${s.ino}:${s.ctimeMs}`;
    } catch {
      return null;
    }
  };

  /** Waits for a daemon on a socket other than `stale` to answer. */
  async function daemonUp(stale: string | null = null): Promise<void> {
    await waitFor(() => ![null, stale].includes(socketId()), 10_000, 'the daemon socket');
    await waitFor(async () => rpc('ping', {}, 1000).then(() => true, () => false), 5000, 'the daemon');
  }

  /** Starts a daemon on the state directory, its output appended to daemon.log. */
  async function startDaemon(stale: string | null = null): Promise<void> {
    const log = openSync(join(state, 'daemon.log'), 'a');
    Bun.spawn([process.execPath, MAIN], { env: env(), stdout: log, stderr: log });
    closeSync(log);
    await daemonUp(stale);
  }

  /** Stops whichever daemon holds the state directory's lock; kills it after 10 s. */
  async function stopDaemon(): Promise<void> {
    const pid = readLockPid(state);
    // By its socket while the test process still points at this world; else (a world closed late) by its pid alone: `rpc` refuses.
    if (process.env.DROVER_STATE_DIR === state) await rpc('daemon.stop', {}, 5000).catch(() => {});
    else if (!Number.isNaN(pid) && pidAlive(pid)) process.kill(pid, 'SIGTERM');
    if (Number.isNaN(pid)) return;
    await waitFor(() => !pidAlive(pid), 10_000, 'the daemon to exit').catch(() => process.kill(pid, 'SIGKILL'));
    await waitFor(() => !pidAlive(pid), 5000, 'the killed daemon to exit');
  }

  /** Kills the daemon as a crash would (`kill -9`); returns the socket it left behind, for `daemonUp`. */
  async function killDaemon(): Promise<string | null> {
    const pid = readLockPid(state);
    process.kill(pid, 'SIGKILL');
    await waitFor(() => !pidAlive(pid), 10_000, 'the killed daemon to exit');
    return socketId();
  }

  /** Runs the drover command line as the human would, against this world's daemon. */
  async function cli(...args: string[]): Promise<{ code: number; out: string; err: string }> {
    const p = Bun.spawn([...BUN, CLI, ...args], { env: env(), stdout: 'pipe', stderr: 'pipe', timeout: 60_000 });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  }

  /** The command's standard output; throws when it did not exit 0. */
  async function drover(...args: string[]): Promise<string> {
    const r = await cli(...args);
    if (r.code !== 0) throw new Error(`drover ${args.join(' ')} exited ${r.code}: ${r.err}${r.out}`);
    return r.out;
  }

  const json = async <T = any>(...args: string[]): Promise<T> => JSON.parse(await drover(...args, '--json'));
  const show = (key: string) => rpc<Shown>('ticket.show', { key });
  const logOf = (key: string) => rpc<LogRow[]>('log', { ticket: key });
  const actions = async (key: string) => (await logOf(key)).map(l => l.action);
  const asksOf = async (key: string) => (await rpc<Ask[]>('inbox')).filter(a => a.ticket === key);
  const matches = (title: string, want: string | RegExp) => (typeof want === 'string' ? title === want : want.test(title));
  const whenAsked = (key: string, title: string | RegExp, ms = 60_000) =>
    until(`ask ${title} on ${key}`, async () => (await asksOf(key)).find(a => matches(a.title, title)), ms);
  const reply = (id: number, answer: string) => rpc('ask.answer', { id, answer });

  async function waitForState(key: string, want: TicketState, ms = 60_000): Promise<void> {
    await until(`${key} to be ${want}`, async () => {
      const { ticket } = await show(key);
      if (ticket.state === want) return true;
      if (['failed', 'cancelled', 'done'].includes(ticket.state)) throw new Error(`${key} is ${ticket.state}, expected ${want}`);
      return undefined;
    }, ms);
  }

  const atStage = (key: string, stageId: string, ms = 60_000) =>
    until(`${key} at ${stageId}`, async () => ((await show(key)).ticket.stageId === stageId ? true : undefined), ms);

  /** The ticket's folder gets `steps` as its `fake.json`: what its fake agents do. Moved into place, so an agent at work never reads half of it. */
  function script(key: string, steps: object): void {
    const file = join(state, 'tickets', key, 'fake.json');
    writeFileSync(`${file}.tmp`, JSON.stringify(steps));
    renameSync(`${file}.tmp`, file);
  }

  /**
   * Gives a ticket the daemon makes and starts by itself (a loop, a review) its fake script: written the moment its folder is there,
   * which is before the daemon answers the command that made it, and long before its first agent starts. Start it before that command.
   */
  async function scriptOnceMade(key: string, steps: object): Promise<void> {
    const made = join(state, 'tickets', key, 'ticket.md');
    for (const deadline = Date.now() + 30_000; !existsSync(made); await Bun.sleep(5)) {
      if (Date.now() > deadline) throw new Error(`timed out after 30 s waiting for the folder of ${key}`);
    }
    script(key, steps);
  }

  /** `ticket add`, the fake agents' script, `ticket start`: through the command line. */
  async function add(key: string, steps: object, opt: { dry?: boolean; flow?: string; title?: string } = {}): Promise<void> {
    await drover('ticket', 'add', key, '--project', 'shop', '--title', opt.title ?? `E2E ${key}`, ...(opt.flow ? ['--flow', opt.flow] : []));
    script(key, steps);
    await drover('ticket', 'start', key, ...(opt.dry ? ['--dry'] : []));
  }

  const gh = {
    state: (): StandinState => readState(ghState),
    /** Changes the stand-in's state as GitHub would change by itself: the test calls it only while no `pr create` is running. */
    change(fn: (s: StandinState) => void): void {
      const s = readState(ghState);
      fn(s);
      writeState(ghState, s);
    },
    /** Every call the stand-in got, as its arguments. */
    /** From its next run on, the stand-in's `pr create` waits `ms` (null: not at all). */
    sleepCreate: (ms: number | null): void => ghSleepCreate(root, ms),
    calls: (): string[][] => (existsSync(`${ghState}.log`) ? readFileSync(`${ghState}.log`, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []),
  };

  const boards: string[] = [];

  /** A pane of a workspace of its own, running the board of this world's daemon; returns the pane. `close` closes it. */
  async function board(): Promise<string> {
    const pane: string = JSON.parse(herdr('workspace', 'create', '--cwd', root, '--no-focus')).result.root_pane.pane_id;
    boards.push(pane);
    herdr('pane', 'run', pane, 'echo ready-$((1+1))');
    await waitFor(() => readPane(pane).includes('ready-2'), 15_000, 'the board pane\'s shell');
    herdr('pane', 'run', pane, `DROVER_STATE_DIR='${state}' DROVER_HERDR_SESSION='${SESSION}' '${process.execPath}' --no-env-file --config=/dev/null '${CLI}' board --project shop`);
    return pane;
  }

  /** Every ticket's log, as text: for a failure's explanation. */
  async function dump(): Promise<string> {
    const all = await rpc<Ticket[]>('ticket.list').catch(() => []);
    const parts: string[] = [];
    for (const { key } of all) {
      const entries = await logOf(key).catch(() => []);
      parts.push(`--- ${key} ---\n${entries.map(l => `${l.actor} ${l.action} ${l.reason ?? ''}`).join('\n')}`);
    }
    return parts.join('\n');
  }

  /** On failure, prints the daemon's own log and the drover log of every ticket of this world. */
  async function explained(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      const log = join(state, 'daemon.log');
      console.error(`--- daemon.log (tail) ---\n${existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(-40).join('\n') : '(none)'}`);
      console.error(await dump());
      throw e;
    }
  }

  /**
   * What every test ends with: the stand-in refused no command, and every remote the daemon used (each main checkout's remotes, and
   * what each ticket's pull request rows name) is under this test's root; with a vault, so are the vault and its remotes, and its
   * origin holds what it held. Throws on the first that does not hold.
   */
  async function onlyLocal(): Promise<void> {
    if (existsSync(`${ghState}.forbidden`)) throw new Error(`the stand-in gh refused: ${readFileSync(`${ghState}.forbidden`, 'utf8')}`);
    const urls = Object.values(mains).flatMap(main => git('-C', main, 'remote').split('\n').filter(Boolean).flatMap(r => git('-C', main, 'remote', 'get-url', '--all', r).split('\n')));
    for (const t of await rpc<Ticket[]>('ticket.list')) urls.push(...(await show(t.key)).prs.flatMap(p => (p.remoteUrl === null ? [] : [p.remoteUrl])));
    if (vaultOrigin !== null) urls.push(vault, ...git('-C', vault, 'remote').split('\n').filter(Boolean).flatMap(r => git('-C', vault, 'remote', 'get-url', '--all', r).split('\n')));
    const foreign = urls.filter(u => !u.startsWith(`${root}/`));
    if (foreign.length) throw new Error(`a remote or a vault outside the test's root: ${foreign.join(', ')}`);
    if (vaultOrigin === null) return;
    // Nothing is ever pushed from the vault: its origin's refs are byte for byte what they were when the world was made.
    const now = git('--git-dir', vaultOrigin, 'for-each-ref');
    if (now !== vaultRefs) throw new Error(`the vault's origin changed:\n${now}\nwas:\n${vaultRefs}`);
    // The owner's real vault is named nowhere: not in the daemon's own output, not in any ticket's log (its path as a string; nothing looks at it).
    const said = `${existsSync(join(state, 'daemon.log')) ? readFileSync(join(state, 'daemon.log'), 'utf8') : ''}\n${await dump()}`;
    if (said.includes(realVault())) throw new Error('the daemon named the real vault');
  }

  /** Stops the daemon and removes everything this world made. */
  async function close(): Promise<void> {
    try {
      // A board goes first: no pane of this world is left once its daemon has stopped (a board starts no daemon, it would only go on asking for one).
      try {
        for (const pane of boards) herdr('pane', 'close', pane);
        if (boards.length) await noneLeft('cli/main.ts board');
      } finally {
        await stopDaemon(); // whatever the board check found (another world's board, when this one closes late): its own daemon stops
      }
    } finally {
      for (const d of [root, state]) rmSync(d, { recursive: true, force: true });
      // Only while the variable is still this world's: a world closed late (its test ran out of time) leaves the next world's alone.
      if (process.env.DROVER_STATE_DIR === state) {
        for (const k of SAVED) {
          if (saved[k] === undefined) delete process.env[k];
          else process.env[k] = saved[k];
        }
      }
    }
  }

  /** Runs the test's body in this world: explained when it fails, checked for remotes at its end, and closed whatever happened. */
  async function run(body: () => Promise<void>): Promise<void> {
    try {
      await explained(async () => {
        await body();
        await onlyLocal();
      });
    } finally {
      await close();
    }
  }

  try {
    await startDaemon();
    await rpc('project.add', { path: project }, 15_000); // behind the daemon's first reconcile
  } catch (e) {
    await close();
    throw e;
  }
  return {
    root, state, project, mains, bares, ghState, vault, vaultOrigin, env, rpc, cli, drover, json, show, logOf, actions, asksOf, whenAsked, reply, waitForState, atStage, script, scriptOnceMade, add, gh, board,
    startDaemon, stopDaemon, killDaemon, daemonUp, run,
  };
}
