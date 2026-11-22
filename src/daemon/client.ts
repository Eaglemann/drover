import { spawn } from 'node:child_process';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { socketPath, stateDir } from '../paths';
import { readKey } from './key';
import { pidAlive, readLockPid } from './lock';
import { PROTOCOL, type Response, RpcError, WRONG_VERSION } from './protocol';

const CONNECT_TIMEOUT_MS = 2000;
const CALL_TIMEOUT_MS = 30_000;
let nextId = 0;

/**
 * One request on one connection, with the human key read from its file each time (none when there is
 * no file). Rejects with the socket's own error (`code` ECONNREFUSED, ENOENT, ...) when it cannot connect.
 */
function exchange(method: string, params: object, timeoutMs = CALL_TIMEOUT_MS): Promise<Response> {
  return new Promise((resolve, reject) => {
    const key = readKey(stateDir());
    const conn = createConnection(socketPath());
    let buffer = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      fn();
    };
    timer = setTimeout(() => settle(() => reject(new RpcError('timeout', 'could not connect to the drover daemon within 2s'))), CONNECT_TIMEOUT_MS);
    conn.setEncoding('utf8');
    conn.on('connect', () => {
      clearTimeout(timer);
      timer = setTimeout(() => settle(() => reject(new RpcError('timeout', `the drover daemon did not answer within ${Math.round(timeoutMs / 1000)}s`))), timeoutMs);
      conn.write(`${JSON.stringify({ id: String(++nextId), method, params, ...(key === null ? {} : { key }) })}\n`);
    });
    conn.on('data', (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf('\n');
      if (nl < 0) return;
      settle(() => {
        try {
          resolve(JSON.parse(buffer.slice(0, nl)) as Response);
        } catch {
          reject(new RpcError('bad_response', 'the drover daemon sent a response that is not JSON'));
        }
      });
    });
    conn.on('error', e => settle(() => reject(e)));
    conn.on('close', () => settle(() => reject(new RpcError('daemon_unavailable', 'the drover daemon closed the connection'))));
  });
}

const notListening = (e: unknown): boolean => ['ECONNREFUSED', 'ENOENT'].includes((e as NodeJS.ErrnoException)?.code ?? '');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** The last line with text of what was appended to `file` after byte `from`, or '' when there is none. */
function lastLineSince(file: string, from: number): string {
  try {
    return readFileSync(file).subarray(from).toString('utf8').split('\n').map(l => l.trim()).filter(Boolean).at(-1) ?? '';
  } catch {
    return '';
  }
}

/**
 * Spawns the daemon and waits up to 5 s for `ping`. A leftover socket file is the daemon's to remove,
 * under its lock. A failure carries the last line this start wrote to `daemon.log`: the cause.
 */
async function startDaemon(): Promise<void> {
  const dir = stateDir();
  const logFile = join(dir, 'daemon.log');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const log = openSync(logFile, 'a');
  const from = fstatSync(log).size;
  const unavailable = () => {
    const cause = lastLineSince(logFile, from);
    return new RpcError('daemon_unavailable',
      cause ? `could not start the drover daemon: ${cause} (see ${logFile})` : `could not start the drover daemon; see ${logFile}`);
  };
  let child;
  let exited = false;
  try {
    // In the state directory, with no `.env` and no `bunfig.toml` (a preload among them) read: the caller's directory may be a worktree.
    child = spawn(process.execPath, ['--no-env-file', '--config=/dev/null', join(import.meta.dir, 'main.ts')], { cwd: dir, env: daemonEnv(process.env, dir), detached: true, stdio: ['ignore', log, log] });
  } finally {
    closeSync(log);
  }
  child.on('error', () => { exited = true; });
  child.on('exit', () => { exited = true; });
  child.unref();
  for (const deadline = Date.now() + 5000; Date.now() < deadline; await sleep(50)) {
    try {
      await exchange('ping', {}, 1000);
      return;
    } catch { /* not up yet */ }
    // Our child lost the lock to a daemon another client started: keep waiting for that one. Any other exit is final.
    if (exited) {
      const holder = readLockPid(dir);
      if (!(pidAlive(holder) && holder !== child.pid)) throw unavailable();
    }
  }
  throw unavailable();
}

/** The auto-started daemon's environment: Bun's verbose-fetch switches are dropped, since they print request URLs, the Telegram token's among them, to daemon.log. */
export function daemonEnv(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('BUN_CONFIG_VERBOSE')));
  return { ...kept, DROVER_STATE_DIR: dir };
}

/** Methods sent to a daemon of any version: what tells a daemon's version, and what stops one that is not ours. */
const ANY_VERSION = ['ping', 'daemon.stop'];
let vetted: string | null = null; // the daemon whose `ping` gave our PROTOCOL: its socket and the process that holds its lock

/**
 * One request to the daemon, which is started first when none runs (`autoStart`). Before the first request to a daemon, and again when
 * another process holds the state directory's lock (the daemon was restarted under a board, say), its `ping` must give this checkout's
 * `PROTOCOL`: one that gives another, or none, is sent nothing else, and the call fails as `wrong_version` with `WRONG_VERSION`.
 * `ping` and `daemon.stop` are sent whatever the version, so `drover daemon status`, `ensure` and `stop` work against any daemon.
 */
export async function call<T = unknown>(method: string, params: object, opts: { autoStart?: boolean; timeoutMs?: number } = {}): Promise<T> {
  if (ANY_VERSION.includes(method)) return request<T>(method, params, opts);
  const daemon = () => `${socketPath()} ${readLockPid(stateDir())}`;
  if (vetted !== daemon()) {
    const pong = await request<{ protocol?: unknown } | null>('ping', {}, opts);
    if (pong?.protocol !== PROTOCOL) throw new RpcError('wrong_version', WRONG_VERSION);
    vetted = daemon(); // read after the ping: it may have started the daemon
  }
  return request<T>(method, params, opts);
}

async function request<T>(method: string, params: object, opts: { autoStart?: boolean; timeoutMs?: number }): Promise<T> {
  let res: Response;
  try {
    res = await exchange(method, params, opts.timeoutMs);
  } catch (e) {
    if (!notListening(e)) throw e;
    if (opts.autoStart === false) throw new RpcError('daemon_unavailable', 'the drover daemon is not running');
    await startDaemon();
    res = await exchange(method, params, opts.timeoutMs);
  }
  if ('error' in res) throw new RpcError(res.error.code, res.error.message);
  return res.result as T;
}
