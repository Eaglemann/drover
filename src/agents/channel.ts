/**
 * The agent channel: how an agent reaches the daemon. The agent writes a request file into `.rpc` in
 * its own stage-run directory and reads the answer from the run's control directory, which only the
 * daemon writes. Who is calling is the directory the request lies in, never anything the request says.
 *
 * A hook's request does not go that way. The hook runs outside the agent's sandbox with the user's
 * access, and the run directory is the agent's: a sandboxed command can put a link where it or its
 * `.rpc` was. So the hook writes into `req` in the run's control directory (`hookRequestDir`), where no
 * agent can write, and never into the run directory. The daemon takes `hook` requests only from there
 * and every other request only from `.rpc`.
 *
 * The run directory is the agent's to write, so the daemon side trusts nothing about its shape and
 * changes nothing in it: the run directory and `.rpc` must be real directories at their real places
 * (`channelOk`), a request is read only from a regular file with a request id for a name, and the
 * daemon never writes, renames or removes anything in `.rpc`. The answer in the control directory is
 * the record that a request was handled: one that has an answer is not carried out again. The agent's
 * command removes its own request once it has read the answer.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, opendirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { RpcError } from '../daemon/protocol';
import { ownDir, readRegular } from '../engine/folder';
import { seatCtl, stateDir, turnCtl } from '../paths';

export const runsDir = (): string => resolve(stateDir(), 'runs'); // daemon-only: one control directory per run
export const ctlDir = (runId: number): string => join(runsDir(), String(runId));
export { turnCtl, turnDir, turnsDir } from '../paths'; // a supervisor turn's control directory (daemon-only) and its own, the turn's to write
export const turnCli = (turnId: number): string => join(turnCtl(turnId), 'drover');
export { seatCtl, seatDir, seatsDir } from '../paths'; // a seat's control directory (daemon-only) and its own, the seat's to write
export const seatCli = (seatId: number): string => join(seatCtl(seatId), 'drover');
export const requestDir = (runDir: string): string => join(runDir, '.rpc'); // the agent writes here
export const hookRequestDir = (ctl: string): string => join(ctl, 'req'); // the hook writes here; daemon-only, in no sandbox write list
export const cliPath = (runId: number): string => join(ctlDir(runId), 'drover');
export const responseFile = (ctl: string, id: string): string => join(ctl, 'res', `${id}.json`);

export type AgentMethod = 'done' | 'ask' | 'context' | 'hook' | 'propose' | 'pause' | 'restart';
export type AgentResponse = { result: unknown } | { error: { code: string; message: string } };
/** The SHA-256 of a request's text: what binds an answer to the request it answers. */
export const digestOf = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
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
 *
 * `bound` is for a request whose answer lets something happen outside the agent's sandbox (a hook's).
 * It is written into the control directory's `req`, never into the run directory, and its answer is
 * taken only when it carries the digest of exactly the text written here (the daemon puts the digest
 * of the text it read and judged into its answer); any other answer is refused (`unbound`). Such a
 * request is also worth nothing late: it is removed when no answer comes.
 */
export async function agentCall<T>(runDir: string, ctl: string, method: AgentMethod, params: object, timeoutMs: number, bound = false): Promise<T> {
  const id = randomBytes(8).toString('hex');
  const request = join(bound ? hookRequestDir(ctl) : requestDir(runDir), id);
  const sent = JSON.stringify({ method, params });
  writeFileSync(`${request}.tmp`, sent);
  renameSync(`${request}.tmp`, `${request}.json`);
  for (const deadline = Date.now() + timeoutMs; ; await new Promise(r => setTimeout(r, POLL_MS))) {
    let text: string | undefined;
    try {
      text = readFileSync(responseFile(ctl, id), 'utf8');
    } catch { /* not answered yet */ }
    const over = text === undefined && Date.now() >= deadline;
    if (text !== undefined || (over && bound)) rmSync(`${request}.json`, { force: true }); // the daemon removes nothing here
    if (text !== undefined) {
      const res = JSON.parse(text) as AgentResponse & { digest?: unknown };
      // An error lets nothing happen, so it needs no digest (the daemon gives it none) and keeps its own reason.
      if ('error' in res) throw new RpcError(res.error.code, res.error.message);
      if (bound && res.digest !== digestOf(sent)) throw new RpcError('unbound', 'the answer is not for the request that was sent');
      return res.result as T;
    }
    if (over) throw new RpcError('timeout', NO_ANSWER);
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

export interface Waiting { id: string; request: AgentRequest | null; digest: string | null }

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
 * already answered, which stay in the directory until the agent's command removes them. `digest` is
 * of the text read, the very text `request` was parsed from (null when none could be read).
 */
export function pending(runDir: string, skip: (id: string) => boolean = () => false): Waiting[] {
  if (!channelOk(runDir)) return [];
  try {
    const out = scan(join(realpathSync(runDir), '.rpc'), skip);
    // Read while `.rpc` was being swapped for something else: none of it is taken.
    return channelOk(runDir) ? out : [];
  } catch {
    return [];
  }
}

/** `pending` for the hook requests of the run whose control directory is `ctl` (`hookRequestDir`); none when there is no such directory. */
export function pendingHooks(ctl: string, skip: (id: string) => boolean = () => false): Waiting[] {
  try {
    return ownDir(hookRequestDir(ctl)) ? scan(hookRequestDir(ctl), skip) : [];
  } catch {
    return [];
  }
}

/** The request files of one directory, at most MAX_BATCH of the first MAX_SCAN entries. Throws when it cannot be opened. */
function scan(rpc: string, skip: (id: string) => boolean): Waiting[] {
  const out: Waiting[] = [];
  const dir = opendirSync(rpc);
  try {
    for (let seen = 0; seen < MAX_SCAN && out.length < MAX_BATCH; seen++) {
      const entry = dir.readSync();
      if (!entry) break;
      const [id, ext, ...more] = entry.name.split('.');
      if (ext !== 'json' || more.length || !ID.test(id!)) continue;
      if (skip(id!)) continue;
      const text = readRegular(join(rpc, entry.name), MAX_REQUEST);
      out.push({ id: id!, request: parse(text), digest: text === null ? null : digestOf(text) });
    }
  } finally {
    dir.closeSync();
  }
  return out;
}

/** Whether request `id` of the run whose control directory is `ctl` has its answer: it was handled. */
export const answered = (ctl: string, id: string): boolean => ID.test(id) && existsSync(responseFile(ctl, id));

/**
 * Answers request `id` of the run whose control directory is `ctl`: writes `<ctl>/res/<id>.json`,
 * through a temporary file. The first answer to an id stands. Nothing in the run directory is touched.
 * `digest` is that of the request text this answers (`pending`): see `agentCall`.
 */
export function respond(ctl: string, id: string, response: AgentResponse, digest?: string | null): void {
  if (!ID.test(id) || answered(ctl, id)) return;
  const tmp = join(ctl, 'res', `${id}.tmp`);
  mkdirSync(join(ctl, 'res'), { recursive: true, mode: 0o700 }); // also for a run started before control directories existed
  writeFileSync(tmp, JSON.stringify(typeof digest === 'string' ? { ...response, digest } : response));
  renameSync(tmp, responseFile(ctl, id));
}

const CLI = resolve(import.meta.dir, '../cli/main.ts');
const HOOK = resolve(import.meta.dir, 'hook.ts');
/**
 * Given to every bun drover starts for an agent (its `drover` command, the hook, the fake agent), before the script: bun reads no
 * `.env` file and no `bunfig.toml` (a preload among them) from the working directory, which is an agent's worktree. A `.env` there that
 * Claude Code's sandbox refuses to let bun read made bun exit 1 with no output (F10).
 */
export const BUN_OPTIONS = '--no-env-file --config=/dev/null';
export const HOOK_FAILED = 'drover: the policy check could not be made (the hook failed); the action is denied.';

/**
 * The hook command of a run, as shell text. Claude Code and Codex run hooks outside the agent's
 * sandbox, from the agent's working directory and with their own environment, and this must take
 * nothing from either: bun runs the preload of a `bunfig.toml` it finds in the working directory and
 * reads `.env` there, and a shell obeys its environment before its first line (imported functions
 * named like `cd` or `[`, `SHELLOPTS=xtrace` with a `PS4` that runs a command). So Claude Code is
 * configured with `hookArgv` and Codex with `codexHookCommand`, which start this text's shell from an
 * empty environment; the text changes to the run's control directory, starts hook.ts with an empty
 * environment again and `BUN_OPTIONS`, and names
 * the run it speaks for itself. Whatever goes wrong ends as a denial both agents take: exit 2 with the
 * reason on stderr. It holds only fixed words and paths the daemon built.
 */
export function hookScript(runDir: string, ctl: string, paths: { bun: string; hook: string } = { bun: process.execPath, hook: HOOK }): string {
  return `cd ${quote(ctl)} && /usr/bin/env -i ${quote(paths.bun)} ${BUN_OPTIONS} ${quote(paths.hook)} "$1" ${quote(runDir)} ${quote(ctl)}\ncode=$?\n`
    + `[ "$code" -eq 0 ] && exit 0\n[ "$code" -eq 2 ] || echo ${quote(HOOK_FAILED)} >&2\nexit 2\n`;
}

/**
 * The exact command an agent's hook settings must name for the run whose directory is `runDir` and
 * control directory `ctl`: no shell in between, each element one argument. The script is an argument
 * itself (`hookScript`), so there is no file that could be missing, empty or replaced: the command
 * either runs this text or does not start. `/usr/bin/env -i` is the only program that runs in the
 * caller's environment, and it does nothing with it but drop it: the shell that reads the script
 * starts with no variable at all, so no function, option, `IFS`, `PATH` or startup file of the
 * caller's exists for it, and every program the script names is an absolute path or a builtin. What
 * stays outside this command's reach is what the system does before `env` itself runs (a library
 * the dynamic loader is told to insert, where the system honours that for `/usr/bin/env`). When the
 * control directory is gone (the run ended, the agent lives on in an open pane) the `cd` fails: a denial.
 */
export const hookArgv = (runDir: string, ctl: string, agent: 'claude' | 'codex', paths?: { bun: string; hook: string }): string[] =>
  ['/usr/bin/env', '-i', '/bin/sh', '-c', hookScript(runDir, ctl, paths), 'drover-hook', agent];

/** Where a run's Codex hook script lies (`hookScript`, written by the launch): in its control directory, which only the daemon writes. */
export const codexHookFile = (ctl: string): string => join(ctl, 'codex-hook');

/**
 * The hook command of a Codex agent: the one line Codex hands to the user's shell. It goes on the command line herdr types into the
 * agent's pane, where a shell that is still starting reads 1024 bytes a line at most (F11), so the script is not in it: the line runs the
 * run's `codexHookFile`, whose path is its one quoted word (`$0` of the inner shell). As in `hookArgv`, the first word is
 * `/usr/bin/env` by its absolute path and `-i` drops the caller's environment, and every failure is exit 2: a script that cannot be run
 * (the run ended and its control directory went) is a denial, and so is an empty one, which `sh` would run as an exit 0 with no output:
 * Codex's allow. The file is written whole, through a rename, and read back before the agent starts.
 */
export const codexHookCommand = (ctl: string): string => `/usr/bin/env -i /bin/sh -c '[ -s "$0" ] && /bin/sh "$0" codex || exit 2' ${quote(codexHookFile(ctl))}`;

/**
 * What a run needs before its agent starts: the control directory with `res` and `req` (0700), `.rpc`
 * in the run directory, and the `drover` command the agent runs, which names both directories.
 */
export function prepareRun(runId: number, runDir: string, paths = { bun: process.execPath, cli: CLI }): void {
  prepare(ctlDir(runId), cliPath(runId), runDir, paths);
}

/** `prepareRun` for a supervisor turn: its control directory is `turnCtl`, its directory `turnDir`. */
export function prepareTurn(turnId: number, runDir: string, paths = { bun: process.execPath, cli: CLI }): void {
  prepare(turnCtl(turnId), turnCli(turnId), runDir, paths);
}

/** `prepareRun` for a seat: its control directory is `seatCtl`, its directory `seatDir`. */
export function prepareSeat(seatId: number, runDir: string, paths = { bun: process.execPath, cli: CLI }): void {
  prepare(seatCtl(seatId), seatCli(seatId), runDir, paths);
}

function prepare(ctl: string, cli: string, runDir: string, paths: { bun: string; cli: string }): void {
  mkdirSync(join(ctl, 'res'), { recursive: true, mode: 0o700 });
  mkdirSync(hookRequestDir(ctl), { recursive: true, mode: 0o700 });
  mkdirSync(requestDir(runDir), { recursive: true });
  writeFileSync(cli,
    `#!/bin/sh\nDROVER_RUN_DIR=${quote(runDir)} DROVER_CTL_DIR=${quote(ctl)} exec ${quote(paths.bun)} ${BUN_OPTIONS} ${quote(paths.cli)} "$@"\n`, { mode: 0o755 });
}
