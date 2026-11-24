import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';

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

const sq = (text: string): string => `'${text.replaceAll('\'', '\'\\\'\'')}'`;

/** Runs git as a person would, killed after 10 s; what it printed, trimmed. Throws when it fails. */
export function git(...args: string[]): string {
  return gitWith(undefined, args);
}

/** The developer's own git config is neither read nor at risk: an empty one unless the test set another. */
const gitEnv = () => ({ ...process.env, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' });

function gitWith(stdin: string | undefined, args: string[]): string {
  const r = Bun.spawnSync(['git', '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    timeout: SPAWN_TIMEOUT_MS, env: gitEnv(), ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin) }),
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** Puts `refs/pull/<number>/head` of the bare repository at a new commit on top of its `main` that adds `file`; the commit. */
export function pullHead(bare: string, number: number, file: string, text = `${file}\n`): string {
  const inBare = (...args: string[]) => git('--git-dir', bare, ...args);
  const blob = gitWith(text, ['--git-dir', bare, 'hash-object', '-w', '--stdin']);
  const tree = gitWith(`100644 blob ${blob}\t${file}\n`, ['--git-dir', bare, 'mktree']);
  const commit = inBare('commit-tree', '-p', 'refs/heads/main', '-m', `add ${file}`, tree);
  inBare('update-ref', `refs/pull/${number}/head`, commit);
  return commit;
}

/**
 * Local remotes for the fixture project at `<root>/shop`: a bare repository per repo at `<root>/remotes/acme/<repo>.git`, set as
 * `origin` of its main checkout and holding its `main`; on `api`, `refs/pull/1/head` is a commit that adds `flaw.txt`.
 * Returns each bare repository by repo name. Nothing here is a remote host.
 */
export function remotes(root: string): Record<string, string> {
  const bares: Record<string, string> = {};
  for (const name of ['api', 'web']) {
    const main = `${root}/shop/repos/${name}`;
    const bare = `${root}/remotes/acme/${name}.git`;
    git('init', '-q', '--bare', '-b', 'main', bare);
    git('--git-dir', bare, 'config', 'core.logAllRefUpdates', 'true'); // a reflog, so a test can count the pushes of a branch
    git('-C', main, 'remote', 'add', 'origin', bare);
    git('-C', main, 'push', '-q', 'origin', 'main');
    bares[name] = bare;
  }
  pullHead(bares.api!, 1, 'flaw.txt');
  return bares;
}

/** Where a world keeps how long its stand-in's `pr create` waits, in milliseconds; no file: no wait. */
const ghSleepFile = (root: string): string => `${root}/gh-sleep-create`;

/**
 * The `sh` wrapper a test's daemon gets as `DROVER_GH`: the driver gives `gh` only its own short list of variables, so the wrapper
 * itself names the stand-in's state file, `<root>/gh-state.json`, and reads the delay of `pr create` from `ghSleepFile` each time it
 * runs. Written once per world, whole (a new file renamed into place): no daemon ever executes a half-written one. Returns its path.
 */
export function ghWrapper(root: string): string {
  const path = `${root}/gh`;
  const lines = [
    '#!/bin/sh',
    `export GH_STANDIN_STATE=${sq(`${root}/gh-state.json`)}`,
    `[ -f ${sq(ghSleepFile(root))} ] && export GH_STANDIN_SLEEP_CREATE="$(cat ${sq(ghSleepFile(root))})"`,
    `exec ${sq(process.execPath)} --no-env-file --config=/dev/null ${sq(`${import.meta.dir}/gh-standin.ts`)} "$@"`,
  ];
  writeFileSync(`${path}.tmp`, `${lines.join('\n')}\n`, { mode: 0o755 });
  chmodSync(`${path}.tmp`, 0o755);
  renameSync(`${path}.tmp`, path);
  return path;
}

/** From the stand-in's next run on, `pr create` waits `ms` (null: not at all). */
export function ghSleepCreate(root: string, ms: number | null): void {
  if (ms === null) return rmSync(ghSleepFile(root), { force: true });
  writeFileSync(`${ghSleepFile(root)}.tmp`, String(ms));
  renameSync(`${ghSleepFile(root)}.tmp`, ghSleepFile(root));
}

/**
 * A stand-in for dependency-cruiser in `worktree` (any checkout of a repo): the executable `node_modules/.bin/depcruise`, a shell
 * script whose body is `script`. No linter is installed anywhere in the suite; the daemon runs this file as it would run the real one.
 */
export function linterStandIn(worktree: string, script: string): void {
  const file = `${worktree}/node_modules/.bin/depcruise`;
  mkdirSync(`${worktree}/node_modules/.bin`, { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
}
