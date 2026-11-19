import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { socketPath, stateDir } from '../paths';
import { type Response, RpcError } from './protocol';

let nextId = 0;

/** One request on one connection. Rejects with the socket's own error (`code` ECONNREFUSED, ENOENT, ...) when it cannot connect. */
function exchange(method: string, params: object): Promise<Response> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(socketPath());
    let buffer = '';
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      conn.destroy();
      fn();
    };
    conn.setEncoding('utf8');
    conn.on('connect', () => conn.write(`${JSON.stringify({ id: String(++nextId), method, params })}\n`));
    conn.on('data', (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf('\n');
      if (nl >= 0) settle(() => resolve(JSON.parse(buffer.slice(0, nl)) as Response));
    });
    conn.on('error', e => settle(() => reject(e)));
    conn.on('close', () => settle(() => reject(new RpcError('daemon_unavailable', 'the drover daemon closed the connection'))));
  });
}

const notListening = (e: unknown): boolean => ['ECONNREFUSED', 'ENOENT'].includes((e as NodeJS.ErrnoException)?.code ?? '');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function startDaemon(): Promise<void> {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  rmSync(socketPath(), { force: true }); // nothing answered, so a leftover socket file is stale
  const log = openSync(join(dir, 'daemon.log'), 'a');
  try {
    spawn(process.execPath, [join(import.meta.dir, 'main.ts')], { detached: true, stdio: ['ignore', log, log] }).unref();
  } finally {
    closeSync(log);
  }
  for (const deadline = Date.now() + 5000; Date.now() < deadline; await sleep(50)) {
    try {
      await exchange('ping', {});
      return;
    } catch { /* not up yet */ }
  }
  throw new RpcError('daemon_unavailable', `could not start the drover daemon; see ${join(dir, 'daemon.log')}`);
}

export async function call<T = unknown>(method: string, params: object, opts: { autoStart?: boolean } = {}): Promise<T> {
  let res: Response;
  try {
    res = await exchange(method, params);
  } catch (e) {
    if (!notListening(e)) throw e;
    if (opts.autoStart === false) throw new RpcError('daemon_unavailable', 'the drover daemon is not running');
    await startDaemon();
    res = await exchange(method, params);
  }
  if ('error' in res) throw new RpcError(res.error.code, res.error.message);
  return res.result as T;
}
