/**
 * The agent channel: how an agent reaches the daemon. The agent writes a request file into `.rpc` in
 * its own stage-run directory and reads the answer from the run's control directory, which only the
 * daemon writes. Who is calling is the directory the request lies in, never anything the request says.
 *
 * The run directory is the agent's to write, so the daemon side trusts nothing about its shape:
 * `.rpc` must be a real directory at its real place (`channelOk`), a request is read only from a
 * regular file with a request id for a name, and what is removed is only such a file, after its answer
 * was written. An answer is written once per id: a request seen again is not carried out again.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, opendirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { RpcError } from '../daemon/protocol';
import { readRegular } from '../engine/folder';
import { stateDir } from '../paths';

export const ctlDir = (runId: number): string => resolve(stateDir(), 'runs', String(runId)); // daemon-only
export const requestDir = (runDir: string): string => join(runDir, '.rpc'); // the agent writes here
export const cliPath = (runId: number): string => join(ctlDir(runId), 'drover');
export const responseFile = (ctl: string, id: string): string => join(ctl, 'res', `${id}.json`);

export type AgentMethod = 'done' | 'ask' | 'context' | 'hook';
export type AgentResponse = { result: unknown } | { error: { code: string; message: string } };
export interface AgentRequest { method: string; params: Record<string, unknown> }

const POLL_MS = 25;
const ID = /^[0-9a-f]{16}$/;
const MAX_REQUEST = 4 * 1024 * 1024;
// Per pass and run: a directory stuffed with entries or large requests delays only its own run.
const MAX_SCAN = 1024;
const MAX_BATCH = 16;
const NO_ANSWER = 'the drover daemon did not answer; it may be down, or this run may have ended. Wait, then run the same command again.';

export const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

// ---- agent side ----

/**
 * One request, and its answer. The request is written under a temporary name and renamed, so the
 * daemon never sees half of it; it stays where it is when no answer comes (`timeout`), and a daemon
 * that starts later still carries it out.
 */
export async function agentCall<T>(runDir: string, ctl: string, method: AgentMethod, params: object, timeoutMs: number): Promise<T> {
  const id = randomBytes(8).toString('hex');
  const request = join(requestDir(runDir), id);
  writeFileSync(`${request}.tmp`, JSON.stringify({ method, params }));
  renameSync(`${request}.tmp`, `${request}.json`);
  for (const deadline = Date.now() + timeoutMs; ; await new Promise(r => setTimeout(r, POLL_MS))) {
    let text: string | undefined;
    try {
      text = readFileSync(responseFile(ctl, id), 'utf8');
    } catch { /* not answered yet */ }
    if (text !== undefined) {
      const res = JSON.parse(text) as AgentResponse;
      if ('error' in res) throw new RpcError(res.error.code, res.error.message);
      return res.result as T;
    }
    if (Date.now() >= deadline) throw new RpcError('timeout', NO_ANSWER);
  }
}

// ---- daemon side ----

/** Whether `<runDir>/.rpc` is a directory, not a link, and lies where it should by real paths. */
export function channelOk(runDir: string): boolean {
  try {
    const rpc = requestDir(runDir);
    return lstatSync(rpc).isDirectory() && realpathSync(rpc) === join(realpathSync(runDir), '.rpc');
  } catch {
    return false;
  }
}

const given = new Map<string, string>(); // request id -> the run directory `pending` gave it from, until `respond` answered it

function parse(text: string | null): AgentRequest | null {
  if (text === null) return null;
  try {
    const v = JSON.parse(text);
    const object = (x: unknown): boolean => typeof x === 'object' && x !== null && !Array.isArray(x);
    return object(v) && typeof v.method === 'string' && object(v.params) ? { method: v.method, params: v.params } : null;
  } catch {
    return null;
  }
}

/**
 * The requests waiting in the run directory: files named `<16 hex digits>.json`, anything else is
 * left alone. `request` is null for what cannot be read as one (not a regular file, over 4 MiB, not
 * JSON, not `{method: string, params: object}`). Nothing at all unless `channelOk`, before and after.
 * A request is given once: its id is not given again, from any run, until `respond` was called for it.
 */
export function pending(runDir: string): { id: string; request: AgentRequest | null }[] {
  const out: { id: string; request: AgentRequest | null }[] = [];
  if (!channelOk(runDir)) return out;
  try {
    const rpc = join(realpathSync(runDir), '.rpc');
    const dir = opendirSync(rpc);
    try {
      for (let seen = 0; seen < MAX_SCAN && out.length < MAX_BATCH; seen++) {
        const entry = dir.readSync();
        if (!entry) break;
        const [id, ext, ...more] = entry.name.split('.');
        if (ext !== 'json' || more.length || !ID.test(id!)) continue;
        if (given.has(id!)) continue; // given and not answered yet (were it by another run: after that one)
        out.push({ id: id!, request: parse(readRegular(join(rpc, entry.name), MAX_REQUEST)) });
      }
    } finally {
      dir.closeSync();
    }
  } catch {
    return [];
  }
  // Read while `.rpc` was being swapped for something else: none of it is taken.
  if (!channelOk(runDir)) return [];
  for (const { id } of out) given.set(id, runDir);
  return out;
}

/**
 * Answers request `id` of the run whose control directory is `ctl`, then removes the request file:
 * only `<real runDir>/.rpc/<id>.json`, for an id `pending` gave, while `channelOk`. The first answer
 * to an id stands; a later one only removes the request.
 */
export function respond(ctl: string, id: string, response: AgentResponse): void {
  if (!ID.test(id)) return;
  const file = responseFile(ctl, id);
  if (!existsSync(file)) {
    const tmp = join(ctl, 'res', `${id}.tmp`);
    writeFileSync(tmp, JSON.stringify(response));
    renameSync(tmp, file);
  }
  const runDir = given.get(id);
  given.delete(id);
  if (runDir === undefined || !channelOk(runDir)) return;
  try {
    unlinkSync(join(realpathSync(runDir), '.rpc', `${id}.json`));
  } catch { /* gone, or not a file: its answer exists, so it is not carried out again */ }
}

const CLI = resolve(import.meta.dir, '../cli/main.ts');

/**
 * What a run needs before its agent starts: the control directory with `res` (0700), `.rpc` in the
 * run directory, and the `drover` command the agent runs, which names both directories.
 */
export function prepareRun(runId: number, runDir: string, paths = { bun: process.execPath, cli: CLI }): void {
  const ctl = ctlDir(runId);
  mkdirSync(join(ctl, 'res'), { recursive: true, mode: 0o700 });
  mkdirSync(requestDir(runDir), { recursive: true });
  writeFileSync(cliPath(runId),
    `#!/bin/sh\nDROVER_RUN_DIR=${quote(runDir)} DROVER_CTL_DIR=${quote(ctl)} exec ${quote(paths.bun)} ${quote(paths.cli)} "$@"\n`, { mode: 0o755 });
}
