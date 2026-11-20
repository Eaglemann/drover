/**
 * Helpers for the smoke suite (agents.test.ts): paths, environments, the CLI, herdr panes, the result table.
 *
 * Everything this suite writes is in the OS temp directory (`TMP`) or in `~/.cache/drover-smoke` (`CACHE`): the
 * throwaway repositories, the herdr test server's config and worktrees, drover's state directory. The agents'
 * homes are drover's own (`<state>/claude-home`, `<state>/codex-home`). herdr is only ever the `drover-test` session.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { RealHerdr } from '../../src/herdr/real';
import { SESSION } from '../e2e/helpers';

export const ROOT = resolve(import.meta.dir, '../..');
export const CLI = join(ROOT, 'src/cli/main.ts');
export const HOOK = join(ROOT, 'src/agents/hook.ts');
export const TMP = join(realpathSync(tmpdir()), 'drover-smoke');
export const CACHE = join(realpathSync(homedir()), '.cache', 'drover-smoke');
export const STATE = join(CACHE, 'state');
export const OUTSIDE = join(CACHE, 'outside');
export const REPO = join(TMP, 'repo');
export const ORIGIN = join(TMP, 'origin.git');
export const CODEX_REPO = join(TMP, 'repo-codex');
export const CODEX_ORIGIN = join(TMP, 'origin-codex.git');
export const PROJECTS = join(TMP, 'projects');
export const GITCONFIG = join(TMP, 'gitconfig');
export const HERDR_DIR = join(TMP, 'herdr');
export const HERDR_CONFIG = join(HERDR_DIR, 'config.toml');
/** A variable whose name reads as a secret, set for herdr's server (so every pane has it) and for the daemon. */
export const TOKEN_VAR = 'SMOKE_PROBE_TOKEN';
/** Prompts one run may send. A full run gives the Codex ticket, C17 and V11 theirs first, and P claude what is left (agents.test.ts `RESERVED`); `-t 'P claude'` runs that one alone. */
export const MAX_PROMPTS = 5;
export const herdrApi = new RealHerdr({ session: SESSION });

/** Lists `launch.ts` keeps to itself, read from its source so the suite cannot drift from it. */
const LAUNCH_SRC = readFileSync(join(ROOT, 'src/agents/launch.ts'), 'utf8');
const list = (re: RegExp): string[] => [...(re.exec(LAUNCH_SRC)?.[1] ?? '').matchAll(/'([^']+)'/g)].map(m => m[1]!);
export const HERDR_VARS = list(/const HERDR_VARS = \[([^\]]*)\]/);
export const FOREIGN = { codex: list(/codex: \[([^\]]*)\]/), claude: list(/claude: \[([^\]]*)\]/) };
/** The unit test's hostile Codex config (A5), read from its source. */
export const HOSTILE_CODEX = /const HOSTILE_CODEX = `([\s\S]*?)`;/.exec(readFileSync(join(ROOT, 'tests/unit/launch.test.ts'), 'utf8'))?.[1] ?? '';

/** The suite's environment, without anything of the caller's that names an agent, herdr or drover (this may run inside an agent's own shell). */
export function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
  const own = Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !/^(CLAUDE|ANTHROPIC|CODEX|OPENAI|HERDR|DROVER|GIT_)/.test(e[0]));
  return { ...Object.fromEntries(own), GIT_CONFIG_GLOBAL: GITCONFIG, GIT_CONFIG_NOSYSTEM: '1', DISABLE_AUTOUPDATER: '1', [TOKEN_VAR]: 'smoke-marker-not-a-secret', ...extra };
}
/** What a daemon of `state` and the CLI talking to it run with. */
export const daemonEnv = (state = STATE, extra: Record<string, string> = {}) =>
  baseEnv({ DROVER_STATE_DIR: state, DROVER_HERDR_SESSION: SESSION, HERDR_CONFIG_PATH: HERDR_CONFIG, ...extra });

export interface Ran { code: number; out: string; err: string }
/** Runs a program without a shell, killed after `ms`. */
export function sh(argv: string[], o: { env?: Record<string, string>; cwd?: string; ms?: number; stdin?: string } = {}): Ran {
  const r = Bun.spawnSync(argv, { env: o.env ?? baseEnv(), cwd: o.cwd, timeout: o.ms ?? 30_000, stdin: o.stdin === undefined ? 'ignore' : new TextEncoder().encode(o.stdin) });
  return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
}
export const git = (cwd: string, ...args: string[]): Ran => sh(['git', ...args], { cwd });
export function gitOk(cwd: string, ...args: string[]): string {
  const r = git(cwd, ...args);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} in ${cwd}: ${r.err}`);
  return r.out;
}

/** `drover <args>` as the human runs it, against `state`. */
export function drover(args: string[], o: { state?: string; env?: Record<string, string>; ms?: number } = {}): Ran {
  return sh([process.execPath, CLI, ...args], { env: daemonEnv(o.state ?? STATE, o.env), ms: o.ms ?? 60_000 });
}
/** `drover <args> --json`, parsed; throws with the error when the command failed. */
export function droverJson<T = any>(args: string[], o: { state?: string; ms?: number } = {}): T {
  const r = drover([...args, '--json'], o);
  let v: any;
  try {
    v = JSON.parse(r.out);
  } catch {
    throw new Error(`drover ${args.join(' ')}: exit ${r.code}: ${r.out}${r.err}`);
  }
  if (r.code !== 0 || v?.ok === false) throw Object.assign(new Error(`drover ${args.join(' ')}: ${v?.error?.message ?? r.err}`), { code: v?.error?.code });
  return v as T;
}

export async function until<T>(what: string, fn: () => T | undefined | Promise<T | undefined>, ms: number, every = 500): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${Math.round(ms / 1000)} s waiting for ${what}`);
    await Bun.sleep(every);
  }
}

/** Waits until the pane shows something and stays the same for a second: its shell is at a prompt. */
export async function settled(pane: string, ms = 20_000): Promise<string> {
  let last = '';
  let same = 0;
  return until(`pane ${pane} to settle`, async () => {
    const now = await herdrApi.read(pane, 30).catch(() => '');
    same = now.trim() !== '' && now === last ? same + 1 : 0;
    last = now;
    return same >= 2 ? now : undefined;
  }, ms);
}

/** Runs `command` in a plain shell pane, its output into `file`, and returns that output. Sent again once if nothing comes. */
export async function runInPane(pane: string, command: string, file: string): Promise<string> {
  await settled(pane).catch(() => '');
  for (let tries = 0; ; tries++) {
    await herdrApi.runInPane(pane, `{ ${command} ; } > '${file}' 2>&1; echo ok > '${file}.done'`);
    try {
      await until(`output of a command in pane ${pane}`, () => (existsSync(`${file}.done`) ? true : undefined), 20_000, 200);
      return readFileSync(file, 'utf8');
    } catch (e) {
      if (tries) throw e;
    }
  }
}

/** Herdr's own CLI on the test session; `{code, out, err}`. */
export const herdrCli = (...args: string[]): Ran => sh(['herdr', '--session', SESSION, ...args], { env: baseEnv({ HERDR_CONFIG_PATH: HERDR_CONFIG }) });

/**
 * Types `/<name>` into an agent's pane and presses enter only when the agent offers it as a command (the screen shows the name a
 * second time, in its list): a word the agent does not know as a command would otherwise go to the model as a prompt. Returns
 * the screen after the command, or null when it was not offered (the typed text is erased again).
 */
export async function slash(pane: string, name: string): Promise<string | null> {
  herdrCli('pane', 'send-text', pane, `/${name}`);
  await Bun.sleep(1500);
  const shown = await herdrApi.read(pane, 60).catch(() => '');
  if (shown.split(`/${name}`).length - 1 < 2) {
    herdrCli('pane', 'send-keys', pane, ...Array(name.length + 1).fill('backspace'));
    return null;
  }
  herdrCli('pane', 'send-keys', pane, 'enter');
  await Bun.sleep(3000);
  const after = await herdrApi.read(pane, 80).catch(() => '');
  herdrCli('pane', 'send-keys', pane, 'esc');
  await Bun.sleep(1000);
  return after;
}

/** Text safe to print: no e-mail address, nothing that looks like a token or key. */
export const redact = (s: string): string => s
  .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
  .replace(/\b(sk|pk|rk|ghp|gho|xox[a-z])[-_][A-Za-z0-9_-]{8,}/g, '<token>')
  .replace(/\b[A-Za-z0-9+_-]{40,}={0,2}/g, '<long-string>');

// ---- results ----

export type Status = 'PASS' | 'FAIL' | 'SKIP';
export interface Row { id: string; observed: string; expected: string; status: Status; reason?: string; fallback: string }
export const rows: Row[] = [];
/** Set when a line whose fallback is to stop has failed: every later line is skipped and no prompt is sent. */
export const flow = { unable: null as string | null, stopped: null as string | null, noPrompts: null as string | null, noClaude: null as string | null, noCodex: null as string | null, prompts: 0, promptLog: [] as string[] };

export interface Line {
  /** Raw observation, printed and kept for the table (redacted). */
  see(text: string): void;
  check(ok: boolean, what: string): void;
  skip(reason: string): never;
}
class Skipped extends Error {}

/**
 * One checklist line as one test body. `gate`: a FAIL stops the run (the line's fallback says stop). `gatePrompts`: a FAIL
 * (its fallback is a code change) lets the free lines go on but sends no prompt. `prompts`: the line sends prompts. Skips
 * when an earlier gate failed or when `needs` names an agent kind that cannot run. `always`: runs whatever failed before.
 */
export function line(id: string, o: {
  expected: string; fallback: string; gate?: boolean; gatePrompts?: boolean; prompts?: boolean; needs?: ('claude' | 'codex')[]; always?: boolean;
}, fn: (l: Line) => Promise<void> | void): () => Promise<void> {
  return async () => {
    const seen: string[] = [];
    const failed: string[] = [];
    const l: Line = {
      see: t => { seen.push(redact(t)); console.log(`[smoke] ${id} | ${redact(t)}`); },
      check: (ok, what) => { if (!ok) failed.push(what); },
      skip: reason => { throw new Skipped(reason); },
    };
    const record = (status: Status, reason?: string) => {
      rows.push({ id, observed: seen.join(' / ') || '-', expected: o.expected, status, reason, fallback: o.fallback });
      console.log(`[smoke] ${id} ${status}${reason ? `: ${reason}` : ''}`);
    };
    const blocked = flow.unable ? flow.unable
      : o.always ? null
      : flow.stopped ? `stopped: line ${flow.stopped} failed and its fallback is to stop`
      : o.prompts && flow.noPrompts ? `no prompt is sent: line ${flow.noPrompts} of parts A/B failed, and every line there must pass before a prompt`
      : o.needs?.includes('claude') && flow.noClaude ? flow.noClaude
      : o.needs?.includes('codex') && flow.noCodex ? flow.noCodex : null;
    if (blocked) return record('SKIP', blocked);
    try {
      await fn(l);
    } catch (e) {
      if (e instanceof Skipped) return record('SKIP', e.message);
      failed.push(`error: ${redact((e as Error).message ?? String(e))}`);
    }
    if (!failed.length) return record('PASS');
    record('FAIL', failed.join('; '));
    if (o.gate && !flow.stopped) flow.stopped = id;
    if (o.gatePrompts && !flow.noPrompts) flow.noPrompts = id;
    throw new Error(`${id} failed: ${failed.join('; ')}`);
  };
}

/** The table the suite ends with. */
export function table(): string {
  const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const out = ['', '[smoke] ==== results ====', 'line | status | observed | expected'];
  for (const r of rows) {
    out.push(`${r.id} | ${r.status}${r.reason ? ` (${cut(r.reason, 300)})` : ''} | ${cut(r.observed, 600)} | ${cut(r.expected, 200)}`);
    if (r.status === 'FAIL') out.push(`    fallback: ${r.fallback}`);
  }
  out.push(`[smoke] prompts sent: ${flow.prompts} of at most ${MAX_PROMPTS}${flow.promptLog.length ? ` (${flow.promptLog.join('; ')})` : ''}`);
  return out.join('\n');
}
