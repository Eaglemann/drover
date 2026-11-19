/**
 * The agent channel: how an agent reaches the daemon. The agent writes a request file into `.rpc` in
 * its own stage-run directory and reads the answer from the run's control directory, which only the
 * daemon writes. Who is calling is the directory the request lies in, never anything the request says.
 *
 * The run directory is the agent's to write, so the daemon side trusts nothing about its shape and
 * changes nothing in it: the run directory and `.rpc` must be real directories at their real places
 * (`channelOk`), a request is read only from a regular file with a request id for a name, and the
 * daemon never writes, renames or removes anything in `.rpc`. The answer in the control directory is
 * the record that a request was handled: one that has an answer is not carried out again. The agent's
 * command removes its own request once it has read the answer.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, opendirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { RpcError } from '../daemon/protocol';
import { ownDir, readRegular } from '../engine/folder';
import { stateDir } from '../paths';

export const runsDir = (): string => resolve(stateDir(), 'runs'); // daemon-only: one control directory per run
export const ctlDir = (runId: number): string => join(runsDir(), String(runId));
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
 * daemon never sees half of it, and removed once its answer was read. It stays where it is when no
 * answer comes (`timeout`), and a daemon that starts later still carries it out.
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
      rmSync(`${request}.json`, { force: true }); // the daemon removes nothing here
      const res = JSON.parse(text) as AgentResponse;
      if ('error' in res) throw new RpcError(res.error.code, res.error.message);
      return res.result as T;
    }
    if (Date.now() >= deadline) throw new RpcError('timeout', NO_ANSWER);
  }
}

// ---- daemon side ----

/**
 * Whether the run directory and its `.rpc` are directories themselves, not links, each where it
 * should be by real paths: the run directory in the ticket folder under its own name, `.rpc` in it.
 */
export function channelOk(runDir: string): boolean {
  return ownDir(runDir) && ownDir(requestDir(runDir));
}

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
 * An id `skip` answers true for is neither read nor given: the caller's requests in flight and those
 * already answered, which stay in the directory until the agent's command removes them.
 */
export function pending(runDir: string, skip: (id: string) => boolean = () => false): { id: string; request: AgentRequest | null }[] {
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
        if (skip(id!)) continue;
        out.push({ id: id!, request: parse(readRegular(join(rpc, entry.name), MAX_REQUEST)) });
      }
    } finally {
      dir.closeSync();
    }
  } catch {
    return [];
  }
  // Read while `.rpc` was being swapped for something else: none of it is taken.
  return channelOk(runDir) ? out : [];
}

/** Whether request `id` of the run whose control directory is `ctl` has its answer: it was handled. */
export const answered = (ctl: string, id: string): boolean => ID.test(id) && existsSync(responseFile(ctl, id));

/**
 * Answers request `id` of the run whose control directory is `ctl`: writes `<ctl>/res/<id>.json`,
 * through a temporary file. The first answer to an id stands. Nothing in the run directory is touched.
 */
export function respond(ctl: string, id: string, response: AgentResponse): void {
  if (!ID.test(id) || answered(ctl, id)) return;
  const tmp = join(ctl, 'res', `${id}.tmp`);
  mkdirSync(join(ctl, 'res'), { recursive: true, mode: 0o700 }); // also for a run started before control directories existed
  writeFileSync(tmp, JSON.stringify(response));
  renameSync(tmp, responseFile(ctl, id));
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
