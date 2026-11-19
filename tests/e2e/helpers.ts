import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// End-to-end tests run against a headless herdr server for the named session `drover-test`, never the
// default session. The server gets its own config file so worktrees land under a temp dir, not in ~/.herdr.
export const SESSION = 'drover-test';
export const bin = Bun.which('herdr');
const version = bin ? /(\d+)\.(\d+)\.\d+/.exec(Bun.spawnSync([bin, '--version']).stdout.toString()) : null;
/** Why the herdr e2e tests cannot run here, or '' when they can. */
export const skip = !bin ? 'herdr is not installed'
  : !version ? 'cannot read the herdr version'
  : Number(version[1]) === 0 && Number(version[2]) < 9 ? `herdr ${version[0]} is older than 0.9`
  : '';

export type Server = ReturnType<typeof Bun.spawn>;

/** Runs `herdr --session drover-test <args>` and returns stdout. */
export function herdr(...args: string[]): string {
  return Bun.spawnSync([bin!, '--session', SESSION, ...args]).stdout.toString();
}

export async function waitFor(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error('timed out waiting for condition');
    await Bun.sleep(50);
  }
}

const running = () => JSON.parse(herdr('status', '--json')).server.running === true;

/** Writes `<root>/config.toml`, which puts worktrees under `<root>/wt`, and returns its path. */
export function herdrConfig(root: string): string {
  const file = join(root, 'config.toml');
  writeFileSync(file, `[worktrees]\ndirectory = ${JSON.stringify(join(root, 'wt'))}\n`);
  return file;
}

/** Stops and deletes what an aborted run may have left of the session. */
export function clearSession(): void {
  herdr('server', 'stop');
  herdr('session', 'delete', SESSION);
}

export async function startServer(config: string): Promise<Server> {
  const server = Bun.spawn([bin!, '--session', SESSION, 'server'], {
    env: { ...process.env, HERDR_CONFIG_PATH: config }, stdout: 'ignore', stderr: 'ignore',
  });
  await waitFor(running, 10000);
  return server;
}

export async function stopServer(server: Server | undefined): Promise<void> {
  herdr('server', 'stop');
  if (!server) return;
  await Promise.race([server.exited, Bun.sleep(5000)]);
  if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
  await server.exited;
}

/** The session's server processes still running (none expected after a test file). */
export const serversLeft = (): string => Bun.spawnSync(['pgrep', '-f', `herdr --session ${SESSION} server`]).stdout.toString().trim();
