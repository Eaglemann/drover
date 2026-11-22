// End-to-end tests run against a headless herdr server for the named session `drover-test`, never the
// default session. The e2e suite runs every herdr command through the wrapper isolate.ts names in
// DROVER_E2E_HERDR, which keeps herdr's config, state and home inside the suite's root: worktrees land
// there, not in ~/.herdr, and nothing reaches the developer's herdr. Without it (the smoke suite) herdr runs as installed.
// Every wait here is bounded: a synchronous command by SPAWN_TIMEOUT_MS, a poll by its deadline.
export const SESSION = 'drover-test';
const SPAWN_TIMEOUT_MS = 10_000;
export const bin = Bun.which('herdr');
const HERDR = process.env.DROVER_E2E_HERDR ?? bin ?? 'herdr';
const version = bin ? /(\d+)\.(\d+)\.\d+/.exec(Bun.spawnSync([HERDR, '--version'], { timeout: SPAWN_TIMEOUT_MS }).stdout.toString()) : null;
/** Why the herdr e2e tests cannot run here, or '' when they can. */
export const skip = !bin ? 'herdr is not installed'
  : !version ? 'cannot read the herdr version'
  : Number(version[1]) === 0 && Number(version[2]) < 9 ? `herdr ${version[0]} is older than 0.9`
  : '';

export type Server = ReturnType<typeof Bun.spawn>;

/** Runs a command, killed after 10 s, and returns stdout. */
export function run(cmd: string[]): string {
  return Bun.spawnSync(cmd, { timeout: SPAWN_TIMEOUT_MS }).stdout.toString();
}

/** Runs `herdr --session drover-test <args>` and returns stdout. */
export function herdr(...args: string[]): string {
  return run([HERDR, '--session', SESSION, ...args]);
}

export async function waitFor(cond: () => boolean | Promise<boolean>, ms = 5000, what = 'condition'): Promise<void> {
  const until = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error(`timed out after ${ms / 1000} s waiting for ${what}`);
    await Bun.sleep(50);
  }
}

const running = () => {
  try {
    return JSON.parse(herdr('status', '--json')).server.running === true;
  } catch {
    return false; // no answer within the spawn timeout, or not JSON
  }
};

/** Stops and deletes what an aborted run may have left of the session. */
export function clearSession(): void {
  herdr('server', 'stop');
  herdr('session', 'delete', SESSION);
}

/**
 * Starts the session's server, with `env` added to the test's environment (its panes and plugin
 * commands get it); one that does not come up within 10 s is killed before the error is thrown.
 */
export async function startServer(env: Record<string, string> = {}): Promise<Server> {
  const server = Bun.spawn([HERDR, '--session', SESSION, 'server'], { env: { ...process.env, ...env }, stdout: 'ignore', stderr: 'ignore' });
  try {
    await waitFor(running, 10_000, 'the herdr server');
  } catch (e) {
    await stopServer(server);
    throw e;
  }
  return server;
}

/** Asks the server to stop, then kills it after 5 s; resolves once it has exited (at most about 15 s). */
export async function stopServer(server: Server | undefined): Promise<void> {
  herdr('server', 'stop');
  if (!server) return;
  await Promise.race([server.exited, Bun.sleep(5000)]);
  if (!exited(server)) server.kill('SIGKILL');
  await server.exited;
}

export const exited = (p: Server): boolean => p.exitCode !== null || p.signalCode !== null;

/** Polls until no process matches `pattern`; on timeout the error lists what is still running. */
export async function noneLeft(pattern: string, ms = 5000): Promise<void> {
  try {
    await waitFor(() => run(['pgrep', '-f', pattern]).trim() === '', ms, `no process matching ${pattern}`);
  } catch (e) {
    throw new Error(`${(e as Error).message}; still running:\n${run(['pgrep', '-fl', pattern])}`);
  }
}

/** The session's server processes: none may be left after a test file. */
export const SERVER_PATTERN = `herdr --session ${SESSION} server`;

/** Runs a hook body and prints its duration once, e.g. `[e2e] dry-run beforeAll 8.2s`. */
export async function timed(label: string, fn: () => Promise<void>): Promise<void> {
  const start = Date.now();
  try {
    await fn();
  } finally {
    console.log(`[e2e] ${label} ${((Date.now() - start) / 1000).toFixed(1)}s`);
  }
}

/** What the pane shows, its last `lines` lines as plain text; `recent-unwrapped` joins the lines the pane's width wrapped. */
export const readPane = (pane: string, lines = 50, source = 'recent'): string => herdr('pane', 'read', pane, '--source', source, '--lines', String(lines));

/** Waits until the pane shows every one of `texts`; the error says what it shows instead. */
export async function waitForPane(pane: string, texts: string[], ms = 15_000, source?: string): Promise<string> {
  let shown = '';
  try {
    await waitFor(() => texts.every(t => (shown = readPane(pane, 50, source)).includes(t)), ms, `pane ${pane} to show ${JSON.stringify(texts)}`);
  } catch (e) {
    throw new Error(`${(e as Error).message}; it shows:\n${shown}`);
  }
  return shown;
}

/**
 * A new workspace in `cwd` whose root pane runs `command` once its shell takes input; `command` runs
 * with the server's environment. Returns the pane.
 */
export async function inNewPane(cwd: string, command: string): Promise<string> {
  const pane: string = JSON.parse(herdr('workspace', 'create', '--cwd', cwd, '--no-focus')).result.root_pane.pane_id;
  herdr('pane', 'run', pane, 'echo ready-$((1+1))'); // the sum appears only once the shell ran the line
  await waitForPane(pane, ['ready-2']);
  herdr('pane', 'run', pane, command);
  return pane;
}
