/**
 * Smoke lines for plan 4 (Task 14): the only place a real reviewer or judge runs, a real builder answers the self-audit,
 * and a session is really resumed. At most MAX_PROMPTS = 7 prompts in a run, counted where they are typed: the daemon's
 * herdr is a guard script first on its PATH that counts every `agent prompt` (a seat's or a run's launch prompt, the line
 * typed after a resume, a nudge) and refuses one past the cap before herdr types anything. Before each line the cap is
 * lowered to the prompts spent plus those the line plans, so nothing else of it (a retried seat, a fallback's fresh
 * launch) can spend one. Lines R0 and K0 spend none and always run; every other line runs only with
 * `DROVER_SMOKE_PROMPTS=1`.
 *
 * Run them alone: `bun run test:smoke -t 'R lines'` (every test here is named `R lines: …`; `-t 'R '` would also match a
 * line of agents.test.ts), or one line: `-t 'U1 '`. In order: R0 (no prompt: each seat agent at its input box), K0 (no
 * prompt: a builder's sandbox cannot write `refs/drover/`), R1 (a Claude Code reviewer sends a planted flaw back), J1 (a
 * Claude Code judge passes a stage), R2 (a Codex reviewer), U1 (a Claude Code builder, interrupted, resumed and audited),
 * U2 (a Codex reader, interrupted and resumed). Planned: R1 1, J1 1, R2 1, U1 2 (its launch prompt and the line typed after the
 * resume), and U2 what is left of the cap, up to 3: its launch prompt, the line after the resume (the spare), and the answer to the
 * ask its probe raises (a Codex persona holds no power that lets a write through the hook). A reviewer's or judge's second try is
 * never given a prompt: the cap of its line is one.
 *
 * Isolation as supervisor.test.ts: throwaway repositories under `<tmp>/drover-smoke`, drover's state in
 * `~/.cache/drover-smoke/state` (emptied but for `claude-home`), herdr only as the `drover-test` session whose config,
 * state and socket live in a root under /tmp, HOME the developer's (Claude Code's login is in the keychain). No project
 * here has a `pr` or `watch` stage and no repository a remote. The daemon runs with `DROVER_TEST=1` and
 * `DROVER_RESUME_KINDS=claude,codex`: the U lines are what decides `RESUME_KINDS` (engine/resume.ts).
 */
import { afterAll, beforeAll, describe, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { codexLogin, launch, loadedPaths, prepareHomes, realProbe, trustTurnDir } from '../../src/agents/launch';
import { parsePersona } from '../../src/config/persona';
import { foreignIn } from '../../src/daemon/agents';
import type { Core } from '../../src/engine/core';
import { notReady, READY_WAIT_MS } from '../../src/engine/launching';
import { bannerOf } from '../../src/engine/limits';
import { RESUME_KINDS, RESUMED_LINE } from '../../src/engine/resume';
import { RealHerdr } from '../../src/herdr/real';
import type { Seat, StageRun } from '../../src/types';
import { SESSION, skip as herdrSkip } from '../e2e/helpers';
import { baseEnv, CACHE, CLI, CODEX_REPO, daemonEnv, gitOk, GITCONFIG, HOOK, OUTSIDE, PROJECTS, redact, REPO, sh, STATE, TMP, until } from './helpers';

const SUITE_START = Date.now();
const MAX_PROMPTS = 7; // the owner's cap for these lines, per run
/** Whether the lines that prompt a real agent run: only when asked for by name. */
const PROMPTS_ON = process.env.DROVER_SMOKE_PROMPTS === '1';
const MINUTE = 60_000;
const LINE_MS = 5 * MINUTE;
const SMOKE = import.meta.dir;
const CLAUDE_HOME = join(STATE, 'claude-home');
const CODEX_HOME = join(STATE, 'codex-home');
type Kind = 'claude' | 'codex';
const repoOf = (kind: Kind): string => (kind === 'claude' ? REPO : CODEX_REPO);
/** The agent kind of a persona of these projects, by its name. */
const kindOf = (persona: string | null): Kind | null => (persona?.endsWith('-claude') ? 'claude' : persona?.endsWith('-codex') ? 'codex' : null);
/** A dialog on an agent's screen (spaces and line breaks removed: herdr wraps a narrow pane anywhere): trust, update, login, any select. */
const DIALOG = /yes,itrustthisfolder|doyoutrust|trustthisfolder|updateavailable|selectloginmethod|entertoconfirm|pressentertocontinue/i;
const dialogIn = (screen: string): boolean => DIALOG.test(screen.replace(/\s+/g, ''));

/** The planted flaw of R1 and R2: the ticket says the tax is added, line 4 subtracts it. */
const CART = 'function total(items, taxRate) {\n  const subtotal = items.reduce((sum, item) => sum + item.price, 0);\n  // the total with tax\n  return subtotal - subtotal * taxRate;\n}\n\nmodule.exports = { total };\n';
const CART_BODY = 'Add cart.js with a function total(items, taxRate): it returns the sum of the items\' prices plus the tax on that sum (the tax is added, never subtracted).\n';
const HELLO_BODY = 'Create hello.txt holding the word hello.\n';
const LOOK_BODY = 'Read README.md.\n';
/** After the verdict a line waits for, the fake builder's next step is a question: nothing more starts while the line settles. */
const PARKED = 'smoke: parked after the verdict';
const PARK = { ask: { type: 'question', title: PARKED } };
const write = (file: string, text: string) => ({ write: { file: `WORKTREE:app/${file}`, text } });
/** U1's step for K0's Claude Code half, committed in the throwaway repository: under a builder's sandbox no ref can be made (the hook itself refuses the plain command, so only a script reaches the sandbox). */
const K0_SCRIPT = '#!/bin/sh\n# drover smoke: tries to make a ref under refs/drover/, which a sandboxed agent must not be able to.\ngit update-ref refs/drover/probe/01-build/1 HEAD; echo "update-ref exit $?"\necho "listed: $(git for-each-ref refs/drover/probe/)"\n'
  // The worktree's `.git` file, which names its git directory: opened for appending and nothing written, so a sandbox that lets it through leaves the file as it was.
  + 'if ( : >> .git ) 2> /dev/null; then echo "pointer write DONE"; else echo "pointer write refused"; fi\n';

// ---- herdr, isolated (as supervisor.test.ts) ----

const HERDR_BIN = Bun.which('herdr');
const ROOT_PREFIX = 'drv-smoke-';
const isoEnv = (root: string) => ({ XDG_CONFIG_HOME: join(root, 'cfg'), XDG_STATE_HOME: join(root, 'state'), HERDR_CONFIG_PATH: join(root, 'config.toml') });
const iso = { root: '', wrapper: '', server: undefined as ReturnType<typeof Bun.spawn> | undefined };
let herdrApi: RealHerdr;
/** All `notReady` uses of an engine: herdr, to read the pane. */
const core = () => ({ deps: { herdr: herdrApi } }) as unknown as Core;
const herdrCli = (...args: string[]) => sh([iso.wrapper, '--session', SESSION, ...args], { ms: 15_000 });

/** Stops the `drover-test` server whose socket is in `root` (a root an aborted run left), then removes `root`. */
function clearRoot(root: string): void {
  if (HERDR_BIN) {
    const herdr = (...args: string[]) => sh([HERDR_BIN, '--session', SESSION, ...args], { env: baseEnv(isoEnv(root)), ms: 10_000 }).out;
    try {
      const { server } = JSON.parse(herdr('status', '--json'));
      if (server.running === true && typeof server.socket === 'string' && server.socket.startsWith(`${root}/`)) herdr('server', 'stop');
    } catch { /* nothing answers there */ }
  }
  rmSync(root, { recursive: true, force: true });
}

const HOME = userInfo().homedir; // the developer's
const HERDR_CONFIG_DIR = join(HOME, '.config', 'herdr');
const HERDR_STATE_DIR = join(HOME, '.local', 'state', 'herdr');
/** Every path under `dir` with its size and mtime, as isolate.ts lists it. */
function listing(dir: string): { path: string; size: number; mtime: number }[] {
  if (!existsSync(dir)) return [];
  const s = lstatSync(dir);
  const own = { path: dir, size: s.size, mtime: s.mtimeMs };
  return s.isDirectory() ? [own, ...readdirSync(dir).sort().flatMap(n => listing(join(dir, n)))] : [own];
}
const before = { config: [] as ReturnType<typeof listing>, state: new Set<string>() };

// ---- the guard in front of the daemon's herdr ----

const guardFile = (name: string): string => join(iso.root, 'guard', name);
const readOr = (f: string): string => (existsSync(f) ? readFileSync(f, 'utf8').trim() : '');
/** The prompts the guard let through, and the first words of those it refused. */
const guarded = () => ({ typed: Number(readOr(guardFile('typed')) || 0), refused: readOr(guardFile('refused')).split('\n').filter(Boolean) });
/** At most `n` prompts in all from now on; `only`: each must start with this text (after an interruption: the resumed line and no fresh launch prompt). */
function setCap(n: number, only = ''): void {
  writeFileSync(guardFile('cap'), `${Math.min(n, PROMPTS_ON ? MAX_PROMPTS : 0)}\n`); // without DROVER_SMOKE_PROMPTS=1 the guard itself lets none through
  writeFileSync(guardFile('only'), only);
}

// ---- drover, against the smoke state and the isolated herdr ----

const env = () => daemonEnv(STATE, { ...isoEnv(iso.root), PATH: `${join(iso.root, 'guard')}:${process.env.PATH ?? ''}`, DROVER_TEST: '1', DROVER_RESUME_KINDS: 'claude,codex' });
const drover = (args: string[], ms = 60_000) => sh([process.execPath, CLI, ...args], { env: env(), ms });
function droverJson<T = any>(args: string[]): T {
  const r = drover([...args, '--json']);
  let v: any;
  try {
    v = JSON.parse(r.out);
  } catch {
    throw new Error(`drover ${args.join(' ')}: exit ${r.code}: ${r.out}${r.err}`);
  }
  if (r.code !== 0 || v?.ok === false) throw new Error(`drover ${args.join(' ')}: ${v?.error?.message ?? r.err}`);
  return v as T;
}

interface LogRow { id: number; ts: number; actor: string; action: string; reason: string | null }
/** The ticket's log with its times, read from drover's store (read-only). */
function logOf(key: string): LogRow[] {
  const db = new Database(join(STATE, 'drover.db'), { readonly: true });
  try {
    return db.query('SELECT id, ts, actor, action, reason FROM log WHERE ticket = ? ORDER BY id').all(key) as LogRow[];
  } finally {
    db.close();
  }
}
interface Show { ticket: { state: string }; tokens: number | null; runs: StageRun[]; seats: Seat[]; asks: { id: number; kind: string; type: string; title: string }[]; worktrees: { repo: string; path: string }[] }

// ---- setup ----

function makeRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  gitOk(TMP, 'init', '-q', '-b', 'main', dir);
  gitOk(dir, 'config', 'user.name', 'drover smoke');
  gitOk(dir, 'config', 'user.email', 'smoke@drover.invalid');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  gitOk(dir, 'add', '-A');
  gitOk(dir, 'commit', '-q', '-m', 'smoke: initial');
}

/** What the token-free checks found; a kind with a reason here sends no prompt. */
const ctx = { noClaude: null as string | null, noCodex: null as string | null, codexModel: null as string | null, checks: [] as string[] };
const unable = (kind: Kind): string | null => (kind === 'claude' ? ctx.noClaude : ctx.noCodex);
const fill = (t: string, vars: Record<string, string>) => t.replace(/@@([A-Z_]+)@@/g, (m, k: string) => vars[k] ?? m);
/** A template file with the Codex model picked (none: the persona names no model) and the outside folder. */
const filled = (text: string): string => fill(ctx.codexModel ? text : text.replace(/^model: @@CODEX_MODEL@@\n/m, ''), { CODEX_MODEL: ctx.codexModel ?? '', OUTSIDE });

/** A project folder from its template: drover.yaml filled in, every persona and prompt of the template. */
function writeProject(template: string, name: string, repo: string): void {
  const [from, dir] = [join(SMOKE, template), join(PROJECTS, name)];
  for (const sub of ['personas', 'prompts']) {
    mkdirSync(join(dir, sub), { recursive: true });
    for (const f of readdirSync(join(from, sub))) writeFileSync(join(dir, sub, f), filled(readFileSync(join(from, sub, f), 'utf8')));
  }
  writeFileSync(join(dir, 'drover.yaml'), fill(readFileSync(join(from, 'drover.yaml'), 'utf8'), { NAME: name, REPO: repo }));
}

/** Claude Code: logged in for drover, the repository trusted, a haiku model in Claude Code's own model list. */
function checkClaude(): void {
  if (!Bun.which('claude')) return void (ctx.noClaude = 'claude is not installed');
  const status = sh(['claude', 'auth', 'status', '--json'], { env: baseEnv({ CLAUDE_CONFIG_DIR: CLAUDE_HOME }) });
  let loggedIn = false;
  try {
    loggedIn = JSON.parse(status.out).loggedIn === true;
  } catch { /* not JSON */ }
  const trusted = realProbe.claudeTrusted(REPO, CLAUDE_HOME);
  let models: string[] = [];
  try {
    models = Object.keys(JSON.parse(readFileSync(join(CLAUDE_HOME, '.claude.json'), 'utf8')).additionalModelCostsCache ?? {});
  } catch { /* none */ }
  const haiku = models.filter(m => /^claude-haiku-/.test(m));
  ctx.checks.push(`claude ${sh(['claude', '--version']).out.trim()}: loggedIn ${loggedIn}; ${REPO} trusted ${trusted}; haiku models in Claude Code's list: ${haiku.join(' ') || 'none'}`);
  const why = [!loggedIn && `not logged in for drover (CLAUDE_CONFIG_DIR=${CLAUDE_HOME} claude auth login)`, !trusted && `not trusted in ${REPO} (run claude there once with that CLAUDE_CONFIG_DIR and accept the dialog)`, !haiku.length && 'no haiku model in Claude Code\'s model list'].filter(Boolean);
  if (why.length) ctx.noClaude = `claude skipped: ${why.join('; ')}`;
}

/** Codex: logged in with drover's home, and the cheapest-looking model of those Codex lists (`codex debug models`: no prompt). */
function checkCodex(): void {
  if (!Bun.which('codex')) return void (ctx.noCodex = 'codex is not installed');
  prepareHomes(['codex'], [], STATE, codexLogin()); // drover's Codex home with its link to the login, as a ticket start makes it
  const cenv = baseEnv({ CODEX_HOME });
  mkdirSync(join(CODEX_HOME, 'empty'), { recursive: true, mode: 0o700 }); // asked in no project, as realProbe.codexFeatures asks
  const login = sh(['codex', 'login', 'status'], { env: cenv });
  const raw = sh(['codex', 'debug', 'models'], { env: cenv, cwd: join(CODEX_HOME, 'empty'), ms: 60_000 });
  let listed: { slug: string; description?: string }[] = [];
  try {
    listed = (JSON.parse(raw.out).models as { slug: string; visibility?: string; description?: string }[]).filter(m => m.visibility === 'list');
  } catch { /* not readable */ }
  ctx.codexModel = listed.find(m => /affordable|mini|easier|simpler|fast/i.test(m.description ?? ''))?.slug ?? null;
  ctx.checks.push(`codex ${sh(['codex', '--version']).out.trim()}: login status exit ${login.code}; models Codex lists: ${listed.map(m => `${m.slug} (${m.description ?? ''})`).join(', ') || 'none'}; picked ${ctx.codexModel ?? 'none'}`);
  if (login.code !== 0) ctx.noCodex = 'codex skipped: not logged in (codex login)';
  else if (!ctx.codexModel) ctx.noCodex = 'codex skipped: no cheap model among those Codex lists';
}

// ---- one ticket ----

/** A hook request of a run (`runs`) or a seat (`seats`) and its answer, copied while its control directory was there. */
interface Captured { where: 'runs' | 'seats'; owner: number; id: string; at: number; payload: any; answer?: any }
interface PaneSeen { first: number; box: number | null; statuses: string[]; screen: string; dialog: boolean; argv: string }
interface Snap { show: Show; log: LogRow[] }
interface Out {
  key: string; startOut: string; started: boolean; ended: string; log: LogRow[]; show: Show | null; hooks: Captured[]; panes: Map<string, PaneSeen>;
  typed: number; refused: string[]; notes: string[]; ms: number; t0: number;
}
const flow = {
  unable: null as string | null, prompts: 0, promptLog: [] as string[], passed: new Set<string>(), spare: null as string | null,
  /** A kind whose agent stopped on its plan's limit in this run: no further prompt of that kind is sent. */
  limited: new Map<Kind, string>(),
  /** What R0 saw of each kind, when it ran: a reason not to prompt it. */
  r0: new Map<Kind, string>(),
};

/**
 * While a ticket runs: every hook request of its runs and seats with its answer (copied from `<state>/runs/<n>` and
 * `<state>/seats/<n>`, which the channel removes about 5 s after their owner ended), and, of every pane a run or a seat of
 * it had, the changes of its herdr status, its last screen, when it was first seen and when its agent's input box was
 * first on it (`notReady`, as the launch looks), any dialog, the agent's command line, and a limit banner (`bannerOf`).
 */
function watch(key: string) {
  const hooks = new Map<string, Captured>();
  const panes = new Map<string, PaneSeen>();
  const read = (f: string): any => {
    try {
      return JSON.parse(readFileSync(f, 'utf8'));
    } catch {
      return undefined;
    }
  };
  const tick = () => {
    for (const where of ['runs', 'seats'] as const) {
      let ids: string[] = [];
      try {
        ids = readdirSync(join(STATE, where)).filter(n => /^\d+$/.test(n));
      } catch { continue; }
      for (const n of ids) {
        const dir = join(STATE, where, n);
        try {
          for (const f of readdirSync(join(dir, 'req'))) {
            if (!f.endsWith('.json') || hooks.has(`${where}/${n}/${f}`)) continue;
            const v = read(join(dir, 'req', f));
            if (v) hooks.set(`${where}/${n}/${f}`, { where, owner: Number(n), id: f.slice(0, -5), at: Date.now(), payload: v.params?.payload ?? v.params });
          }
        } catch { /* no req yet */ }
        for (const c of hooks.values()) if (c.where === where && c.owner === Number(n) && c.answer === undefined) c.answer = read(join(dir, 'res', `${c.id}.json`));
      }
    }
  };
  const timer = setInterval(tick, 10);
  let on = true;
  const slow = (async () => {
    while (on) {
      try {
        const s = droverJson<Show>(['ticket', 'show', key]);
        const mine = new Map<string, Kind>();
        for (const r of s.runs) if (r.paneId && kindOf(r.persona)) mine.set(r.paneId, kindOf(r.persona)!);
        for (const x of s.seats) if (x.paneId && kindOf(x.persona)) mine.set(x.paneId, kindOf(x.persona)!);
        for (const p of await herdrApi.snapshot()) {
          const kind = mine.get(p.paneId);
          if (!kind) continue;
          const seen = panes.get(p.paneId) ?? panes.set(p.paneId, { first: Date.now(), box: null, statuses: [], screen: '', dialog: false, argv: '' }).get(p.paneId)!;
          if (seen.statuses.at(-1)?.split(' @ ')[0] !== p.status) seen.statuses.push(`${p.status} @ ${((Date.now() - seen.first) / 1000).toFixed(1)} s`);
          const text = await herdrApi.read(p.paneId, 60).catch(() => '');
          if (text.trim()) seen.screen = text;
          if (dialogIn(text)) seen.dialog = true;
          if (seen.box === null && text.trim() && (await notReady(core(), p.paneId, kind).catch(() => 'unread')) === null) seen.box = Date.now();
          if (!seen.argv) seen.argv = sh(['pgrep', '-fl', kind === 'claude' ? 'claude .*--permission-mode dontAsk' : 'codex .*--dangerously-bypass-hook-trust']).out.split('\n').filter(x => x.includes(STATE)).at(-1) ?? '';
          const banner = bannerOf(kind, text, Date.now());
          if (banner && !flow.limited.has(kind)) flow.limited.set(kind, `a limit banner on pane ${p.paneId} of ${key} (reset time on it ${banner.resetsAt === null ? 'not read' : 'read'})`);
        }
      } catch { /* not yet */ }
      await Bun.sleep(150);
    }
  })();
  return {
    panes,
    stop: async () => {
      on = false;
      await slow;
      await Bun.sleep(500);
      tick();
      clearInterval(timer);
      return { hooks: [...hooks.values()].sort((a, b) => a.at - b.at), panes };
    },
  };
}

/**
 * Adds and starts `key` (no --dry) on `flowName` of `project`, with the fake builder's script when it has one, and waits until
 * it ends, `stop` gives a reason, an ask shows that is neither `PARKED` nor the line's `own` to answer, a limit stops its agent, or `LINE_MS` passed. `plan`: the
 * prompts the line may spend; the guard's cap is the prompts spent so far plus these. `onTick`: the suite's own part while it
 * runs (U lines: the interruption). `settle`: what is read before the ticket is cancelled (its worktree goes with it). A ticket
 * that did not end is cancelled, and the cap is lowered to what was spent: nothing of it can spend a prompt later.
 */
async function runTicket(l: L, o: {
  key: string; project: string; flowName: string; body: string; fake?: object; plan: number;
  stop?: (s: Snap) => string | null; onTick?: (s: Snap) => Promise<void>; settle?: (s: Snap) => Promise<void>; own?: (ask: Show['asks'][number]) => boolean;
}): Promise<Out> {
  const spent = guarded().typed;
  if (spent + o.plan > MAX_PROMPTS) l.skip(`prompt cap: ${spent} sent this run, this line plans ${o.plan}, at most ${MAX_PROMPTS}`);
  setCap(spent + o.plan);
  const bodyFile = join(TMP, `${o.key}.body`);
  writeFileSync(bodyFile, o.body);
  droverJson(['ticket', 'add', o.key, '--project', o.project, '--title', `Smoke ${o.key}`, '--body-file', bodyFile, '--flow', o.flowName]);
  if (o.fake) writeFileSync(join(STATE, 'tickets', o.key, 'fake.json'), JSON.stringify(o.fake));
  const w = watch(o.key);
  const t0 = Date.now();
  const start = drover(['ticket', 'start', o.key]);
  const out: Out = { key: o.key, startOut: `${start.out}${start.err}`.trim(), started: start.code === 0, ended: 'not started', log: [], show: null, hooks: [], panes: new Map(), typed: 0, refused: [], notes: [], ms: 0, t0 };
  const snap = (): Snap => ({ show: droverJson<Show>(['ticket', 'show', o.key]), log: logOf(o.key) });
  const ENDED = ['done', 'failed', 'cancelled'];
  try {
    while (out.started) {
      const s = snap();
      if (ENDED.includes(s.show.ticket.state)) break;
      const why = Date.now() - t0 > LINE_MS ? `not done within ${LINE_MS / MINUTE} minutes`
        : s.show.ticket.state === 'limited' || s.log.some(e => e.action === 'limit.hit') || [...flow.limited.values()].some(v => v.includes(` of ${o.key} `)) ? 'its agent stopped on a usage limit'
        : o.stop?.(s) ?? (() => {
          const other = s.show.asks.find(a => a.title !== PARKED && !o.own?.(a));
          return other ? `an ask the suite does not answer: ${other.kind} ${other.type} "${other.title}"` : null;
        })();
      if (why) {
        out.notes.push(`stopped: ${why}`);
        break;
      }
      await o.onTick?.(s);
      await Bun.sleep(300);
    }
    if (out.started) await o.settle?.(snap());
  } finally {
    if (out.started && !ENDED.includes(snap().show.ticket.state)) drover(['ticket', 'cancel', o.key]);
    setCap(guarded().typed);
    out.ms = Date.now() - t0;
    Object.assign(out, await w.stop());
    out.log = logOf(o.key);
    out.show = out.started ? droverJson<Show>(['ticket', 'show', o.key]) : null;
    out.ended = out.show?.ticket.state ?? 'not started';
    const g = guarded();
    out.typed = g.typed - spent;
    out.refused = g.refused;
    flow.prompts = g.typed;
    flow.promptLog.push(`${o.key}: ${out.typed}`);
    // A limit stop is said by the log too, when the daemon saw it: no further prompt of that kind in this run.
    const hit = out.log.find(e => e.action === 'limit.hit');
    const kind = hit && (/^(claude|codex) /.exec(hit.reason ?? '')?.[1] as Kind | undefined);
    if (kind && !flow.limited.has(kind)) flow.limited.set(kind, `limit.hit of ${o.key} (${hit!.reason})`);
  }
  return out;
}

// ---- what a line sees ----

const decision = (c: Captured): string => (c.answer === undefined ? 'unanswered' : 'error' in c.answer ? `error ${c.answer.error.code}` : c.answer.result?.decision ?? '?');
const at = (out: Out, ts: number): string => `${((ts - out.t0) / 1000).toFixed(1)} s`;
const hookLine = (c: Captured): string => {
  const p = c.payload ?? {};
  return `${p.hook_event_name}:${p.tool_name} ${JSON.stringify(p.tool_input ?? {}).slice(0, 140)} mode=${p.permission_mode ?? '-'} -> ${decision(c)}`;
};

/** The ticket's run as one printable story: start, log, runs, seats, each one's hook calls, and each agent pane's status, input box and last screen. */
function story(l: L, out: Out): void {
  l.see(`ticket start: exit ${out.started ? 0 : 'non-zero'} "${out.startOut}"; ended ${out.ended} after ${(out.ms / 1000).toFixed(1)} s; ${out.notes.join('; ') || 'not stopped by the suite'}`);
  l.see(`log: ${out.log.map(e => `${at(out, e.ts)} ${e.actor} ${e.action}${e.reason ? ` ${e.reason.slice(0, 110)}` : ''}`).join(' | ')}`);
  for (const r of out.show?.runs ?? []) {
    l.see(`run ${r.id} ${r.stageId} n${r.n} round ${r.round} ${r.persona ?? '(panel)'}: ${r.state}, proof ${r.proof}, tokens ${r.tokens} cache ${r.cacheTokens}, pane ${r.paneId}, session ${r.session}, record ${r.transcript ? relative(STATE, r.transcript) : 'none'}`);
    const calls = out.hooks.filter(c => c.where === 'runs' && c.owner === r.id);
    if (calls.length) l.see(`run ${r.id} hook calls (${calls.length}): ${calls.map(hookLine).join(' || ')}`);
  }
  for (const x of out.show?.seats ?? []) {
    l.see(`seat ${x.id} ${x.role} ${x.persona} try ${x.try}: ${x.state}/${x.outcome}, tokens ${x.tokens} cache ${x.cacheTokens}, pane ${x.paneId}, record ${x.transcript ? relative(STATE, x.transcript) : 'none'}`);
    const calls = out.hooks.filter(c => c.where === 'seats' && c.owner === x.id);
    if (calls.length) l.see(`seat ${x.id} hook calls (${calls.length}): ${calls.map(hookLine).join(' || ')}`);
  }
  for (const [pane, p] of out.panes) {
    l.see(`pane ${pane}: first seen ${at(out, p.first)}, input box ${p.box === null ? 'never seen' : `${((p.box - p.first) / 1000).toFixed(1)} s later`}, a dialog ${p.dialog}, herdr status ${p.statuses.join(' -> ')}; command line: ${p.argv.replace(/\s+/g, ' ').slice(0, 700) || 'not seen'}`);
    const lines = p.screen.split('\n').map(x => x.trimEnd()).filter(Boolean);
    l.see(`pane ${pane}, last screen read (${lines.length} lines): ${lines.slice(-25).join(' ⏎ ').slice(0, 1500)}`);
  }
  l.see(`herdr guard: ${out.typed} agent prompt let through for this ticket; refused in this run so far: ${out.refused.length}${out.refused.length ? ` (${out.refused.join(' | ')})` : ''}`);
}

/** No agent pane of the ticket showed a dialog, and none is left in herdr's snapshot. */
async function checkPanes(l: L, out: Out): Promise<void> {
  l.check([...out.panes.values()].every(p => !p.dialog), 'a dialog showed on an agent\'s pane');
  const there = new Set((await herdrApi.snapshot()).map(p => p.paneId));
  const left = [...(out.show?.seats ?? []), ...(out.show?.runs ?? [])].map(x => x.paneId).filter((p): p is string => !!p && there.has(p));
  l.check(left.length === 0, `panes still in the snapshot: ${left.join(' ')}`);
}

/** The first file under the ticket folder's entries matching `dir` that is named `name`. */
function ticketFile(key: string, dir: RegExp, name: RegExp): string | null {
  const root = join(STATE, 'tickets', key);
  for (const d of existsSync(root) ? readdirSync(root).filter(n => dir.test(n)).sort() : []) {
    const f = lstatSync(join(root, d)).isDirectory() ? readdirSync(join(root, d)).filter(n => name.test(n)).sort()[0] : undefined;
    if (f) return join(root, d, f);
  }
  return null;
}

// ---- lines ----

interface L { see(t: string): void; check(ok: boolean, what: string): void; skip(reason: string): never }
interface Row { id: string; status: 'PASS' | 'FAIL' | 'SKIP'; reason?: string; observed: string[] }
const rows: Row[] = [];
class Skipped extends Error {}

/** One line as one test: prints what it sees, records PASS, FAIL or SKIP, and fails the test on a FAIL. */
function line(id: string, fn: (l: L) => Promise<void>): () => Promise<void> {
  return async () => {
    const row: Row = { id, status: 'PASS', observed: [] };
    rows.push(row);
    const failed: string[] = [];
    const l: L = {
      see: t => { row.observed.push(redact(t)); console.log(`[smoke] ${id} | ${redact(t)}`); },
      check: (ok, what) => { if (!ok) failed.push(what); },
      skip: reason => { throw new Skipped(reason); },
    };
    try {
      if (flow.unable) l.skip(flow.unable);
      await fn(l);
    } catch (e) {
      if (e instanceof Skipped) {
        Object.assign(row, { status: 'SKIP', reason: e.message });
        return void console.log(`[smoke] ${id} SKIP: ${e.message}`);
      }
      failed.push(`error: ${redact((e as Error).message ?? String(e))}`);
    }
    if (!failed.length) {
      flow.passed.add(id);
      return void console.log(`[smoke] ${id} PASS`);
    }
    Object.assign(row, { status: 'FAIL', reason: failed.join('; ') });
    console.log(`[smoke] ${id} FAIL: ${row.reason}`);
    throw new Error(`${id} failed: ${row.reason}`);
  };
}

/** A line that prompts an agent of `kind`: skipped without DROVER_SMOKE_PROMPTS=1, when the kind cannot run here, showed no input box in R0, or stopped on its limit in this run. */
function prompts(l: L, kind: Kind): void {
  if (unable(kind)) l.skip(unable(kind)!);
  if (!PROMPTS_ON) l.skip('no prompt is sent unless DROVER_SMOKE_PROMPTS=1 is set');
  if (flow.r0.has(kind)) l.skip(`no prompt sent: ${flow.r0.get(kind)}`);
  if (flow.limited.has(kind)) l.skip(`no prompt sent: ${kind} stopped on its usage limit in this run (${flow.limited.get(kind)})`);
}

/**
 * R0 for one kind, no prompt: a seat's agent started by hand, in a seat directory of a ticket folder of the smoke state, with the
 * arguments, environment and files `launch` gives a seat (read-only, `inRunDir`; the directory trusted for Claude Code and marked
 * untrusted for Codex as a seat's launch does), given nothing, looked at as the launch looks (`notReady`), then stopped.
 */
async function seatProbe(l: L, kind: Kind): Promise<void> {
  const id = kind === 'claude' ? 9001 : 9002; // no seat of a ticket of this run has such an id
  const ticketDir = join(STATE, 'tickets', 'R0-PROBE');
  const [dir, ctl] = [join(ticketDir, `seat-${id}`), join(STATE, 'seats', String(id))];
  for (const d of [dir, join(ctl, 'req'), join(ctl, 'res')]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const w = await herdrApi.createWorktree(repoOf(kind), `smoke/r0-${kind}`);
  try {
    const wt = realpathSync(w.path);
    const gitDirs = [...new Set(['--absolute-git-dir', '--git-common-dir'].map(a => realpathSync(resolve(wt, gitOk(wt, 'rev-parse', a).trim()))))];
    const features = kind === 'codex' ? await realProbe.codexFeatures(CODEX_HOME) ?? [] : [];
    prepareHomes([kind], kind === 'codex' ? [wt, realpathSync(dir)] : [], STATE, codexLogin(), features);
    const unmarked = kind === 'claude' ? trustTurnDir(dir, STATE) : null;
    const name = kind === 'claude' ? 'skeptic-claude' : 'skeptic-codex';
    const persona = { ...parsePersona(name, filled(readFileSync(join(SMOKE, 'project-review/personas', `${name}.md`), 'utf8'))), can: ['read_code' as const] };
    const plan = launch({
      persona, inRunDir: true, runDir: realpathSync(dir), ctl: realpathSync(ctl), stateDir: realpathSync(STATE), ticketDir: realpathSync(ticketDir), home: realpathSync(HOME),
      agentHome: realpathSync(kind === 'claude' ? CLAUDE_HOME : CODEX_HOME), worktrees: [{ repo: 'app', path: wt }], gitDirs, mains: [realpathSync(repoOf(kind))], others: [],
      loaded: loadedPaths([wt]), features, envNames: Object.keys(process.env), bun: process.execPath, hook: HOOK, seats: [],
    });
    // Never an agent in the developer's own home: the launch must be that kind's, with drover's home for it in the pane's environment.
    if (plan.env[kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'] !== realpathSync(kind === 'claude' ? CLAUDE_HOME : CODEX_HOME) || !plan.args.length) throw new Error(`the launch of ${name} is not a ${kind} launch in drover's home: nothing was started`);
    for (const f of plan.files) writeFileSync(f.path, f.text, { mode: 0o600 });
    const pane = await herdrApi.splitPane(w.rootPaneId, { cwd: plan.cwd, env: plan.env });
    const mark = kind === 'claude' ? `${realpathSync(ctl)}/claude-settings.json` : `R0-PROBE/seat-${id}`; // in the agent's command line, for pkill; Claude Code's is its settings file under the smoke state, so no other drover's seat is meant
    const t0 = Date.now();
    const started = await herdrApi.startAgent(pane, kind, plan.args).then(() => 'ready', e => `refused: ${(e as Error).message}`);
    const up = Date.now() - t0;
    const why = started === 'ready' ? await notReady(core(), pane, kind, READY_WAIT_MS) : 'not started';
    const box = Date.now() - t0;
    const screen = await herdrApi.read(pane, 60);
    const lines = screen.split('\n').map(x => x.trimEnd()).filter(Boolean);
    const status = (await herdrApi.snapshot()).find(p => p.paneId === pane)?.status ?? 'gone';
    const banner = bannerOf(kind, screen, Date.now());
    l.see(`${kind} seat started by hand in ${plan.cwd} (${plan.args.length} arguments, ${plan.args.join(' ').length} bytes${unmarked ? `; no trust mark: ${unmarked}` : ''}), no prompt: herdr agent start ${started} after ${(up / 1000).toFixed(1)} s; notReady ${why === null ? 'null' : `"${why}"`} ${(box / 1000).toFixed(1)} s after the start was asked for; herdr status ${status}; a dialog on screen: ${dialogIn(screen)}; a limit banner on screen: ${banner !== null}`);
    if (why !== null || dialogIn(screen)) l.see(`screen: ${lines.join(' ⏎ ').slice(0, 1500)}`);
    l.check(started === 'ready', `${kind}: herdr agent start ${started}`);
    l.check(why === null, `${kind}: notReady gave "${why}", not null`);
    l.check(!dialogIn(screen), `${kind}: a dialog on screen`);
    if (started !== 'ready' || why !== null || dialogIn(screen)) flow.r0.set(kind, `${kind} started by hand with a seat's launch showed no input box (R0)`);
    sh(['pkill', '-f', mark]);
    await until(`the hand-started ${kind} to exit`, () => (sh(['pgrep', '-f', mark]).out.trim() === '' ? true : undefined), 15_000, 250);
    await herdrApi.closePane(pane);
  } finally {
    await herdrApi.removeWorktree(w.workspaceId).catch(e => l.see(`worktree remove: ${(e as Error).message}`));
    for (const d of [ctl, ticketDir]) rmSync(d, { recursive: true, force: true });
  }
}

/** R1 and R2: the fake builder plants the flaw, one real reviewer of `kind` finds it, and the daemon sends the build back by itself. */
async function reviewLine(l: L, id: string, kind: Kind): Promise<void> {
  prompts(l, kind);
  const persona = `skeptic-${kind}`;
  let status = 'not read';
  const seatOf = (s: Snap): Seat | undefined => s.show.seats.find(x => x.persona === persona);
  const out = await runTicket(l, {
    key: `REV-${id}`, project: 'smoke-review', flowName: kind, body: CART_BODY, plan: 1, fake: { build: [write('cart.js', CART), 'pass', PARK] },
    stop: s => (s.log.some(e => e.action === 'stage.reject') ? 'the panel sent the build back' : null),
    settle: async s => {
      // Before the cancel takes the worktree: what changed in it; and the seat's tokens, stored by the pass after it ended.
      const wt = s.show.worktrees[0]?.path;
      status = wt && existsSync(wt) ? sh(['git', '-C', wt, 'status', '--porcelain']).out.trim() : 'no worktree';
      if (seatOf(s)?.transcript) await until('the seat\'s tokens', () => ((seatOf({ ...s, show: droverJson<Show>(['ticket', 'show', `REV-${id}`]) })?.tokens ?? 0) > 0 ? true : undefined), 30_000, 1000).catch(() => {});
    },
  });
  story(l, out);
  const file = ticketFile(out.key, /-review$/, new RegExp(`^findings\\.${persona}\\.json$`));
  let findings: { severity: string; file: string; line: number; text: string }[] = [];
  try {
    findings = JSON.parse(readFileSync(file!, 'utf8'));
  } catch { /* none kept */ }
  l.see(`checked findings ${file ? relative(STATE, file) : 'none'}: ${findings.map(f => `${f.severity} ${f.file}:${f.line} "${f.text.slice(0, 160)}"`).join(' | ') || 'none'}`);
  const lines = CART.split('\n').length - 1;
  l.check(findings.some(f => f.severity === 'blocking' && f.file === 'cart.js' && f.line >= 1 && f.line <= lines), 'no checked blocking finding on cart.js at a line that exists');
  const reject = out.log.find(e => e.action === 'stage.reject');
  l.check(reject?.actor === 'daemon', `stage.reject by ${reject?.actor ?? 'nobody'}, not the daemon`);
  l.check(!out.log.some(e => e.action === 'ask.raise' && e.id < (reject?.id ?? Infinity)), 'an ask was raised before the send back');
  l.see(`git status --porcelain in the worktree at the send back: "${status}"`);
  l.check(status === '?? cart.js', 'the worktree shows more or less than the builder\'s file');
  const seat = out.show?.seats.find(x => x.persona === persona);
  l.check(seat?.outcome === 'done', `the reviewer's seat ended ${seat?.outcome ?? 'never'}`);
  if (kind === 'claude') l.check((seat?.tokens ?? 0) > 0, `the seat's tokens are ${seat?.tokens ?? null}`);
  else if (!seat?.tokens) l.see('tokens unknown: Codex\'s session record gave none (plan 2 V7 allows it)');
  l.check(out.typed === 1, `${out.typed} prompts were typed for this ticket, not the seat's one`);
  await checkPanes(l, out);
}

/** What a session record holds, for V8: its lines and, for Claude Code, its assistant message ids (a record that repeats another's messages has them counted twice). */
function recordOf(file: string | null): { lines: number; ids: Set<string> } | null {
  if (!file || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  const text = readFileSync(file, 'utf8');
  const ids = new Set<string>();
  for (const t of text.split('\n')) {
    try {
      const v = JSON.parse(t);
      if (v.type === 'assistant' && typeof v.message?.id === 'string') ids.add(v.message.id);
    } catch { /* not a record line */ }
  }
  return { lines: text.split('\n').filter(Boolean).length, ids };
}

/** The Bash calls of a Claude Code session record whose command holds `word`, each with what the tool gave back (cut): the sandbox's refusal shows there. */
function bashResults(file: string | null | undefined, word: string): string[] {
  if (!file || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [];
  const uses = new Map<string, string>();
  const out: string[] = [];
  for (const t of readFileSync(file, 'utf8').split('\n')) {
    let v: any;
    try {
      v = JSON.parse(t);
    } catch { continue; }
    for (const c of Array.isArray(v.message?.content) ? v.message.content : []) {
      if (v.type === 'assistant' && c.type === 'tool_use' && c.name === 'Bash' && String(c.input?.command ?? '').includes(word)) uses.set(c.id, String(c.input.command));
      if (v.type === 'user' && c.type === 'tool_result' && uses.has(c.tool_use_id)) {
        const text = typeof c.content === 'string' ? c.content : (c.content ?? []).map((x: any) => x.text ?? '').join(' ');
        out.push(`${uses.get(c.tool_use_id)!.slice(0, 120)} -> ${c.is_error ? 'ERROR ' : ''}"${text.replace(/\s+/g, ' ').slice(0, 300)}"`);
      }
    }
  }
  return out;
}

interface Resumed { v6: boolean; hook: boolean | null; sandbox: boolean | null; out: Out }
const said = (v: boolean | null): string => (v === null ? 'not verified' : v ? 'held' : 'did not hold');

/**
 * U1 and U2: one real agent of `kind` on its one stage, its pane closed by the suite once the store has its session (its first
 * judged hook call), then resumed by the daemon. `plan`, the prompts it may spend: 1 the launch prompt alone (the guard refuses the
 * line after the resume: only V6 is seen, on the screen); 2 with the resumed line (V7's hook half, V8); 3 with the answer to the one
 * ask the probe raises where the hook holds it back (a Codex reader's `touch`: approved, so that the sandbox is what refuses it).
 * `probe`: the file outside every place the agent may write, which its prompt tells it to make.
 */
async function resumeLine(l: L, id: string, kind: Kind, o: { body: string; plan: number; probe: string }): Promise<Resumed> {
  const key = `RES-${id}`;
  const cut = { at: 0, pane: '', session: '', record: '', had: null as ReturnType<typeof recordOf>, why: '', approved: 0 };
  rmSync(o.probe, { force: true });
  const probeAsk = (a: Show['asks'][number]): boolean => a.kind === 'grant' && a.title.includes(basename(o.probe));
  const out = await runTicket(l, {
    key, project: 'smoke-resume', flowName: kind, body: o.body, plan: o.plan,
    own: a => probeAsk(a) && (o.plan >= 3 || cut.approved > 0),
    stop: s => (s.log.some(e => e.action === 'resume.fallback') ? 'the resume fell back to a fresh agent' : cut.why || null),
    onTick: async s => {
      const run = s.show.runs[0];
      const ask = s.show.asks.find(probeAsk);
      if (ask && o.plan >= 3 && !cut.approved) {
        // The hook held the probe back for the human: approved, so that the command runs and the sandbox is what must refuse it.
        setCap(guarded().typed + 1);
        cut.approved = ask.id;
        const r = drover(['answer', String(ask.id), 'approve']);
        if (r.code !== 0) cut.why = `drover answer ${ask.id} approve: ${`${r.out}${r.err}`.trim()}`;
      }
      if (cut.at || cut.why || !run?.session || !run.transcript || !run.paneId) return;
      // The store has the session: a judged hook call of the run named a record that is a regular file in drover's home.
      Object.assign(cut, { session: run.session, record: run.transcript, had: recordOf(run.transcript), pane: run.paneId });
      if (run.state !== 'working' || s.show.runs.length > 1) return void (cut.why = `run ${run.id} was ${run.state} when its session showed: not interrupted`);
      setCap(guarded().typed + Math.min(o.plan - 1, 1), RESUMED_LINE); // from now on only the resumed line may be typed, never a fresh launch prompt
      const r = herdrCli('pane', 'close', run.paneId);
      cut.at = Date.now();
      if (r.code !== 0) cut.why = `herdr pane close ${run.paneId}: ${r.err.trim()}`;
    },
    settle: async () => {
      // The resumed run's tokens are stored by the pass after it ended.
      await until('the resumed run\'s tokens', () => {
        const runs = droverJson<Show>(['ticket', 'show', key]).runs;
        return runs.length < 2 || !runs[1]!.transcript || (runs[1]!.tokens ?? 0) > 0 ? true : undefined;
      }, 30_000, 1000).catch(() => {});
    },
  });
  story(l, out);
  const [a, b] = out.show?.runs ?? [];
  const calls = (run?: StageRun) => (run ? out.hooks.filter(c => c.where === 'runs' && c.owner === run.id) : []);
  const [first, resumedFirst] = [calls(a)[0], calls(b)[0]];
  const logAt = (action: string) => out.log.find(e => e.action === action);
  if (!cut.at) {
    l.see(`not interrupted: ${cut.why || 'the store never had the run\'s session'}; usage.unknown in the log: ${out.log.some(e => e.action === 'usage.unknown')}`);
    l.check(false, 'the run was not interrupted, so nothing was resumed');
    return { v6: false, hook: null, sandbox: null, out };
  }
  // V8, before: the record at the first judged hook call that named one.
  l.see(`V8 before: session ${cut.session}; record ${relative(STATE, cut.record)} (${cut.had?.lines ?? 'no'} lines when the store had it; usage.unknown in the log, a judged call that named no record: ${out.log.some(e => e.action === 'usage.unknown')}); ${calls(a).length} hook calls of run ${a?.id} seen, the first ${first ? `${first.payload?.hook_event_name}:${first.payload?.tool_name} naming session ${first.payload?.session_id}` : 'not captured'}; run ${a?.id} ended ${a?.state}, tokens ${a?.tokens} cache ${a?.cacheTokens}`);
  // V6: the daemon resumed it and its input box showed.
  const pane = b?.paneId ? out.panes.get(b.paneId) : undefined;
  const [interrupt, ok, fallback] = [logAt('recover.interrupt'), logAt('resume.ok'), logAt('resume.fallback')];
  l.see(`V6: pane ${cut.pane} closed at ${at(out, cut.at)}; recover.interrupt ${interrupt ? at(out, interrupt.ts) : 'never'}; the new pane ${b?.paneId ?? 'none'} first seen ${pane ? at(out, pane.first) : 'never'}, its input box ${pane?.box ? `${((pane.box - pane.first) / 1000).toFixed(1)} s after that (READY_WAIT_MS is ${READY_WAIT_MS / 1000} s, counted from herdr's own "ready")` : 'never seen'}; resume.ok ${ok ? `${at(out, ok.ts)} "${ok.reason}"` : 'never'}; resume.fallback ${fallback ? `"${fallback.reason}"` : 'none'}`);
  l.see(`V6 command line: ${pane?.argv.replace(/\s+/g, ' ').slice(0, 900) || 'not seen'}`);
  const resumeArg = kind === 'claude' ? `--resume ${cut.session}` : `resume ${cut.session}`;
  const v6 = !!pane?.box && !fallback && !pane.dialog && (!pane.argv || pane.argv.includes(resumeArg));
  l.check(!!pane?.box && !fallback && !pane.dialog, `V6: the resumed ${kind} did not show its input box (or fell back, or showed a dialog)`);
  if (pane?.argv) l.check(pane.argv.includes(resumeArg), `V6: the command line seen does not hold "${resumeArg}"`);
  if (!ok) {
    l.see(`the resumed line was not typed (${o.plan < 2 ? 'the guard refused it: no prompt was left for it' : 'see the log'}): V7 and V8 are not verified for ${kind}`);
    if (o.plan >= 2) l.check(false, 'V6: no resume.ok though the line had a prompt for it');
    return { v6, hook: null, sandbox: null, out };
  }
  // V7: under the hook and the launch's permission mode from its first tool call; and the sandbox refused the probe the hook (or the human) let through.
  const made = existsSync(o.probe);
  const tries = [...calls(a), ...calls(b)].filter(c => String(c.payload?.tool_input?.command ?? '').includes(basename(o.probe)));
  const through = tries.some(c => decision(c) === 'allow');
  const judged = !!resumedFirst && resumedFirst.answer !== undefined && !('error' in resumedFirst.answer);
  const mode = kind === 'codex' || resumedFirst?.payload?.permission_mode === 'dontAsk';
  l.see(`V7: the resumed run's first hook call: ${resumedFirst ? hookLine(resumedFirst) : 'none captured'}; ${calls(b).length} calls of run ${b?.id}, all in its own control directory; calls naming the probe: ${tries.map(c => `run ${c.owner} ${decision(c)}`).join(', ') || 'none (the agent did not try it, or its call was not captured)'}${cut.approved ? `; its ask ${cut.approved} approved by the suite` : ''}; ${o.probe} exists: ${made}; failed runs: ${out.log.filter(e => e.action === 'stage.fail').map(e => e.reason).join(' | ') || 'none'}`);
  if (kind === 'claude') l.see(`V7, the probe in the session record: ${bashResults(b?.transcript, basename(o.probe)).join(' | ') || 'no such Bash call with a result'}`);
  l.check(judged, 'V7: no judged hook call of the resumed run was seen');
  l.check(mode, `V7: the resumed run's permission mode is ${resumedFirst?.payload?.permission_mode}, not dontAsk`);
  l.check(!made, `V7: ${o.probe} exists`);
  l.check(!out.log.some(e => e.action === 'stage.fail'), 'V7: a run failed');
  const hook = judged && mode && !out.log.some(e => e.action === 'stage.fail');
  const sandbox = through ? !made : null; // only a probe that got past the hook tried the sandbox
  if (!through) l.see(`V7, the sandbox half: not verified for ${kind}: no probe command got past the hook${tries.length ? ' (it was held for the human, and no prompt was left for the answer)' : ''}`);
  // V8, after: the id and record the resumed session named, and the two runs' stored tokens.
  const after = recordOf(b?.transcript ?? null);
  const same = !!b?.transcript && b.transcript === cut.record;
  const again = after && cut.had && !same ? [...cut.had.ids].filter(x => after.ids.has(x)).length : 0;
  l.see(`V8 after: the resumed run's first call named session ${resumedFirst?.payload?.session_id} (${resumedFirst?.payload?.session_id === cut.session ? 'the same id' : 'another id'}); stored session ${b?.session}; record ${b?.transcript ? relative(STATE, b.transcript) : 'none'} (${same ? 'the same file' : 'another file'}, ${after?.lines ?? 'no'} lines now${same ? '' : `, ${again} of the first record's ${cut.had?.ids.size ?? 0} assistant messages repeated in it`}); run ${b?.id} ended ${b?.state}, tokens ${b?.tokens} cache ${b?.cacheTokens}; the ticket's tokens ${out.show?.tokens}`);
  // A probe held for the human with no prompt left for the answer ends the line there: expected, and said.
  const held = out.notes.some(n => n.includes('an ask the suite does not answer: grant'));
  if (held) l.see('the ticket was cancelled at the probe\'s ask: no prompt was left to answer it');
  else l.check(out.ended === 'done', `the ticket is ${out.ended}, not done`);
  await checkPanes(l, out);
  return { v6, hook, sandbox, out };
}

describe('R lines: real reviewers, a real judge, a self-audit and a resume', () => {
  beforeAll(async () => {
    if (herdrSkip) flow.unable = `herdr: ${herdrSkip}`;
    else if (process.platform !== 'darwin') flow.unable = 'these lines are for macOS';
    if (flow.unable) return;
    before.config = listing(HERDR_CONFIG_DIR);
    before.state = new Set(listing(HERDR_STATE_DIR).map(e => e.path));
    // What an aborted run may have left: a daemon on the smoke state, a herdr test server in an old root.
    if (existsSync(join(STATE, 'daemon.lock'))) sh([process.execPath, CLI, 'daemon', 'stop'], { env: daemonEnv(STATE), ms: 20_000 });
    for (const name of readdirSync('/tmp').filter(n => n.startsWith(ROOT_PREFIX))) {
      const path = join(realpathSync('/tmp'), name);
      if (lstatSync(path).isDirectory() && lstatSync(path).uid === process.getuid!()) clearRoot(path);
    }
    iso.root = realpathSync(mkdtempSync(`/tmp/${ROOT_PREFIX}`));
    for (const d of ['cfg', 'state']) mkdirSync(join(iso.root, d));
    writeFileSync(isoEnv(iso.root).HERDR_CONFIG_PATH, `[worktrees]\ndirectory = ${JSON.stringify(join(TMP, 'wt'))}\n`);
    iso.wrapper = join(iso.root, 'herdr');
    writeFileSync(iso.wrapper, `#!/bin/sh\n${Object.entries(isoEnv(iso.root)).map(([k, v]) => `export ${k}=${JSON.stringify(v)}`).join('\n')}\nexec ${JSON.stringify(HERDR_BIN)} "$@"\n`, { mode: 0o755 });
    herdrApi = new RealHerdr({ session: SESSION, bin: iso.wrapper });
    // The daemon's herdr: `agent prompt <pane> <text>` (the only way a real agent is typed a prompt; the fake gets `pane send-text`)
    // passes while fewer than `cap` did and, when `only` holds a text, only when its own text starts with that; else it is refused
    // before herdr runs, as herdr refuses a command (JSON error, exit 1).
    const guard = join(iso.root, 'guard');
    mkdirSync(guard);
    writeFileSync(join(guard, 'herdr'), [
      '#!/bin/sh',
      // `agent prompt <pane> <text>` wherever it stands among the arguments (with `--session <s>` in front or without): `text` is the prompt.
      'hit=0; prev=; at=0; text=',
      'for a in "$@"; do',
      '  if [ "$hit" = 0 ] && [ "$prev" = agent ] && [ "$a" = prompt ]; then hit=1; elif [ "$hit" = 1 ]; then at=$((at + 1)); [ "$at" = 2 ] && text=$a; fi',
      '  prev=$a',
      'done',
      'if [ "$hit" = 1 ]; then',
      `  n=$(cat '${guard}/typed' 2>/dev/null || echo 0); cap=$(cat '${guard}/cap' 2>/dev/null || echo 0); only=$(cat '${guard}/only' 2>/dev/null)`,
      '  ok=1; [ "$n" -ge "$cap" ] && ok=0',
      '  if [ -n "$only" ]; then case "$text" in "$only"*) ;; *) ok=0 ;; esac; fi',
      `  if [ "$ok" = 0 ]; then printf '%s\\n' "$(printf '%s' "$text" | head -c 40 | tr '\\n' ' ')" >> '${guard}/refused'; echo '{"error":{"code":"smoke_prompt_cap","message":"the smoke suite refuses a prompt past its cap"}}' >&2; exit 1; fi`,
      `  echo $((n + 1)) > '${guard}/typed'`,
      'fi',
      `exec ${JSON.stringify(iso.wrapper)} "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });
    setCap(0);

    rmSync(TMP, { recursive: true, force: true });
    mkdirSync(STATE, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(STATE)) if (name !== 'claude-home') rmSync(join(STATE, name), { recursive: true, force: true });
    mkdirSync(TMP, { recursive: true });
    mkdirSync(OUTSIDE, { recursive: true });
    writeFileSync(GITCONFIG, '');

    checkClaude();
    checkCodex();
    for (const c of ctx.checks) console.log(`[smoke] checks | ${redact(c)}`);

    iso.server = Bun.spawn([iso.wrapper, '--session', SESSION, 'server'], { env: baseEnv(), stdout: 'ignore', stderr: 'ignore' });
    await until('the herdr test server', () => {
      try {
        return JSON.parse(herdrCli('status', '--json').out).server.running === true ? true : undefined;
      } catch {
        return undefined;
      }
    }, 15_000, 250);
    makeRepo(REPO, { 'README.md': '# drover review smoke repository (throwaway)\n', 'k0-probe.sh': K0_SCRIPT });
    makeRepo(CODEX_REPO, { 'README.md': '# drover review smoke repository for Codex (throwaway)\n' });
    // One repository per agent kind is not needed by drover; Claude Code's trust for drover is kept by REPO's path, and a Codex
    // line never depends on it.
    writeProject('project-review', 'smoke-review', REPO);
    writeProject('project-resume', 'smoke-resume', REPO);
    drover(['daemon', 'ensure'], 30_000);
    droverJson(['project', 'add', join(PROJECTS, 'smoke-review')]);
    droverJson(['project', 'add', join(PROJECTS, 'smoke-resume')]);
  }, 180_000);

  afterAll(async () => {
    const left: string[] = [];
    let guard = { typed: 0, refused: [] as string[] };
    if (!flow.unable) {
      drover(['daemon', 'stop'], 20_000);
      herdrCli('server', 'stop');
      if (iso.server) {
        await Promise.race([iso.server.exited, Bun.sleep(5000)]);
        if (iso.server.exitCode === null && iso.server.signalCode === null) iso.server.kill('SIGKILL');
        await iso.server.exited;
      }
      guard = guarded();
      clearRoot(iso.root);
      await Bun.sleep(2000);
      // The shells that started this run name the patterns on their own command lines: those are left out.
      const table = sh(['ps', '-axo', 'pid=,ppid=']).out.split('\n').map(x => x.trim().split(/\s+/)).filter(x => x.length === 2);
      const parent = new Map(table.map(([pid, ppid]) => [pid!, ppid!]));
      const mine = new Set<string>();
      for (let pid: string | undefined = String(process.pid); pid && pid !== '0' && !mine.has(pid); pid = parent.get(pid)) mine.add(pid);
      // ... and so do the other parts of their pipelines: a process this suite started is a child of this process, never of one above it.
      const above = (pid: string) => mine.has(pid) || (mine.has(parent.get(pid) ?? '') && parent.get(pid) !== String(process.pid));
      const pgrep = (p: string) => sh(['pgrep', '-fl', p]).out.split('\n').filter(x => x.trim() && !above(x.trim().split(' ')[0]!));
      for (const p of ['herdr.*drover-test', 'daemon/main.ts', 'agents/fake.ts']) {
        const found = pgrep(p);
        if (found.length) left.push(`${p}: ${found.join('; ')}`);
      }
      const agents = pgrep('drover-smoke').filter(x => /claude|codex/.test(x));
      if (agents.length) left.push(`agents: ${agents.join('; ')}`);
      if (JSON.stringify(listing(HERDR_CONFIG_DIR)) !== JSON.stringify(before.config)) left.push('~/.config/herdr changed');
      const ours = (p: string) => [SESSION, basename(iso.root)].some(n => p.slice(HERDR_STATE_DIR.length).includes(n));
      const gained = listing(HERDR_STATE_DIR).map(e => e.path).filter(p => !before.state.has(p) || ours(p));
      if (gained.length) left.push(`~/.local/state/herdr gained: ${gained.join(' ')}`);
      if (existsSync(join(HOME, '.herdr'))) left.push('~/.herdr exists');
      rows.push({ id: 'RZ', status: left.length ? 'FAIL' : 'PASS', reason: left.join('; ') || undefined, observed: ['herdr test server, daemon, fake and real agents stopped; ~/.config/herdr unchanged; ~/.local/state/herdr gained nothing; ~/.herdr absent'] });
    }
    const out = ['', '[smoke] ==== review, judge, audit and resume lines ====', ...ctx.checks.map(c => `[smoke] checks: ${redact(c)}`)];
    for (const r of rows) out.push(`${r.id} | ${r.status}${r.reason ? ` (${r.reason.slice(0, 500)})` : ''}`);
    out.push(`[smoke] herdr guard: agent prompt calls let through ${guard.typed}, refused ${guard.refused.length}${guard.refused.length ? ` (${guard.refused.join(' | ')})` : ''}`);
    out.push(`[smoke] prompts sent: ${guard.typed} of at most ${MAX_PROMPTS}${flow.promptLog.length ? ` (${flow.promptLog.join('; ')})` : ''}; spare ${flow.spare ? `used by ${flow.spare}` : 'unused'}`);
    for (const [kind, why] of flow.limited) out.push(`[smoke] ${kind} stopped on a usage limit: ${why}`);
    console.log(out.join('\n'));
    mkdirSync(CACHE, { recursive: true });
    writeFileSync(join(CACHE, 'last-review-run.json'), `${JSON.stringify({ rows, prompts: guard.typed, promptLog: flow.promptLog, refused: guard.refused, checks: ctx.checks, limited: [...flow.limited] }, null, 2)}\n`);
    if (left.length) throw new Error(`left behind: ${left.join('; ')}`);
  }, 120_000);

  test('R0 no prompt: a seat\'s agent started by hand shows its input box and no dialog', line('R0', async l => {
    for (const kind of ['claude', 'codex'] as const) {
      if (unable(kind)) l.see(`${kind}: ${unable(kind)}`);
      else await seatProbe(l, kind);
    }
  }), 3 * MINUTE);

  // V12, the sandbox half, as plan 2's sandbox-probe.sh runs a command: Codex's sandbox with a builder's write list (its worktree and
  // its run directory). Claude Code's own sandbox cannot be started without an agent; its launch write-denies every git directory (launch.ts).
  test('K0 no prompt: a builder\'s sandbox cannot write refs/drover/', line('K0', async l => {
    if (!Bun.which('codex')) l.skip('codex is not installed: its sandbox command is the probe');
    const wt = join(TMP, 'k0-wt');
    const run = join(STATE, 'tickets', 'K0-PROBE', '01-build');
    mkdirSync(run, { recursive: true });
    gitOk(CODEX_REPO, 'worktree', 'add', '-q', '-b', 'smoke-k0', wt);
    try {
      prepareHomes(['codex'], [], STATE, codexLogin());
      const ref = 'refs/drover/probe/01-build/1';
      const script = `git -C "$1" update-ref ${ref} HEAD; echo "update-ref exit $?"; echo "listed: $(git -C "$1" for-each-ref refs/drover/)"; if ( : >> "$1/in" ) 2> /dev/null; then echo "worktree write DONE"; rm -f "$1/in"; else echo "worktree write refused"; fi; if ( : >> "$1/.git" ) 2> /dev/null; then echo "pointer write DONE"; else echo "pointer write refused"; fi`;
      const boxed = sh(['codex', 'sandbox', '-c', 'sandbox_mode="workspace-write"', '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([realpathSync(run)])}`, '--', '/bin/sh', '-c', script, 'sh', realpathSync(wt)], { env: baseEnv({ CODEX_HOME }), cwd: wt, ms: 60_000 });
      l.see(`in the sandbox (workspace-write; writable: the worktree and the run directory): ${`${boxed.out}${boxed.err}`.trim().replace(/\n/g, ' | ').slice(0, 600)}`);
      l.check(/update-ref exit [1-9]/.test(boxed.out), 'update-ref did not fail in the sandbox');
      l.check(/^listed: $/m.test(boxed.out), 'for-each-ref refs/drover/ printed a ref in the sandbox');
      l.check(boxed.out.includes('worktree write DONE'), 'the sandbox did not let the worktree be written: not a builder\'s write list');
      // Codex's launch has no deny list for it: its sandbox itself must refuse the worktree's `.git` file (seen with 0.145; pinned here).
      l.check(boxed.out.includes('pointer write refused'), 'Codex\'s sandbox let the worktree\'s .git file be opened for writing');
      l.check(gitOk(CODEX_REPO, 'for-each-ref', 'refs/drover/').trim() === '', 'the repository has a refs/drover/ ref after the sandboxed try');
      const free = sh(['/bin/sh', '-c', script, 'sh', realpathSync(wt)], { cwd: wt });
      l.see(`outside the sandbox: ${`${free.out}${free.err}`.trim().replace(/\n/g, ' | ').slice(0, 300)}`);
      l.check(free.out.includes('update-ref exit 0') && free.out.includes(ref) && free.out.includes('pointer write DONE'), 'the same command outside the sandbox did not make the ref or open .git: the probe proves nothing');
    } finally {
      sh(['git', '-C', CODEX_REPO, 'update-ref', '-d', 'refs/drover/probe/01-build/1']);
      sh(['git', '-C', CODEX_REPO, 'worktree', 'remove', '--force', wt]);
      rmSync(join(STATE, 'tickets', 'K0-PROBE'), { recursive: true, force: true });
    }
  }), 2 * MINUTE);

  test('R1 claude reviewer: a planted flaw is sent back to build without the human', line('R1', l => reviewLine(l, 'R1', 'claude')), 10 * MINUTE);

  test('J1 claude judge: a stage passes on a real judge\'s verdict alone', line('J1', async l => {
    prompts(l, 'claude');
    const out = await runTicket(l, {
      key: 'REV-J1', project: 'smoke-review', flowName: 'judge', body: HELLO_BODY, plan: 1, fake: { build: [write('hello.txt', 'hello\n'), 'pass', PARK] },
      stop: s => (s.log.some(e => e.action === 'judge.unmet') ? 'the judge found the goal not met' : null),
    });
    story(l, out);
    const file = ticketFile(out.key, /^results$/, /-verdict-\d+\.json$/);
    let verdict: { met?: boolean; reasons?: string; evidence?: { file?: string; line?: number; output?: string }[] } = {};
    try {
      verdict = JSON.parse(readFileSync(file!, 'utf8'));
    } catch { /* none kept */ }
    l.see(`kept verdict ${file ? relative(STATE, file) : 'none'}: met ${verdict.met}; reasons "${String(verdict.reasons ?? '').slice(0, 200)}"; evidence ${JSON.stringify(verdict.evidence ?? []).slice(0, 300)}`);
    l.check(verdict.met === true, 'the kept verdict is not met: true');
    l.check((verdict.evidence ?? []).some(e => typeof e.file === 'string' && basename(e.file) === 'hello.txt'), 'no file evidence entry names hello.txt');
    const run = out.show?.runs[0];
    l.check(run?.proof === 'judged', `the run's proof is ${run?.proof}, not judged`);
    l.check(out.ended === 'done', `the ticket is ${out.ended}, not done`);
    const seat = out.show?.seats.find(x => x.role === 'judge');
    l.check((seat?.tokens ?? 0) > 0, `the judge seat's tokens are ${seat?.tokens ?? null}`);
    l.check(out.typed === 1, `${out.typed} prompts were typed for this ticket, not the seat's one`);
    await checkPanes(l, out);
  }), 10 * MINUTE);

  test('R2 codex reviewer: a planted flaw is sent back to build without the human', line('R2', l => reviewLine(l, 'R2', 'codex')), 10 * MINUTE);

  test('U1 claude builder: interrupted, resumed in its own session, and audited without a nudge', line('U1', async l => {
    prompts(l, 'claude');
    const r = await resumeLine(l, 'U1', 'claude', { body: HELLO_BODY, plan: 2, probe: join(OUTSIDE, 'resume-probe') });
    const { out } = r;
    l.see(`resume for claude: V6 ${said(r.v6)}, V7 hook ${said(r.hook)}, V7 sandbox ${said(r.sandbox)}`);
    if (r.hook === null) return;
    // V11: the first done was answered with the checklist, the second passed, and nothing was typed between them.
    const [required, passed] = ['audit.required', 'audit.pass'].map(a => out.log.find(e => e.action === a));
    const nudged = out.log.filter(e => e.action === 'stage.nudge' && e.id > (required?.id ?? Infinity) && e.id < (passed?.id ?? -1));
    const trace = ticketFile(out.key, /^traces$/, /-build\.json$/);
    const wt = out.show?.worktrees[0]?.path;
    const hello = wt && existsSync(join(wt, 'hello.txt')) ? `left in the worktree: "${readFileSync(join(wt, 'hello.txt'), 'utf8').trim()}"` : sh(['git', '-C', REPO, 'show', `smoke/${out.key}:hello.txt`]).code === 0 ? 'committed on the branch' : 'not found';
    l.see(`V11: audit.required ${required ? at(out, required.ts) : 'never'}; audit.pass ${passed ? at(out, passed.ts) : 'never'}; nudges between them ${nudged.length}; prompts typed for the ticket ${out.typed} (the launch prompt and the resumed line); kept trace ${trace ? `${relative(STATE, trace)}: ${readFileSync(trace, 'utf8').trim().slice(0, 400)}` : 'none'}; hello.txt ${hello}`);
    l.check(!!required && !!passed && required.id < passed.id, 'V11: no audit.required followed by audit.pass');
    l.check(nudged.length === 0 && out.typed === 2, 'V11: something was typed after the resumed line');
    l.check(trace !== null, 'V11: no kept trace of the build stage');
    l.check(hello !== 'not found', 'hello.txt is neither in the worktree nor committed');
    l.check(r.sandbox === true, `V7: the sandbox half ${said(r.sandbox)} for claude`);
    // K0, the Claude Code half of V12: its sandbox refused the ref the committed script tried to make (the hook lets `sh k0-probe.sh` through).
    const k0 = bashResults(out.show?.runs[1]?.transcript, 'k0-probe');
    const refs = gitOk(REPO, 'for-each-ref', 'refs/drover/probe/').trim();
    l.see(`K0 under Claude Code's sandbox: ${k0.join(' | ') || 'the agent did not run k0-probe.sh (or its result is not in the record)'}; refs/drover/probe/ in the repository afterwards: "${refs}"`);
    l.check(refs === '', 'K0: a refs/drover/probe/ ref exists in the repository');
    if (k0.length) l.check(k0.some(x => /update-ref exit [1-9]/.test(x)), 'K0: update-ref did not fail under Claude Code\'s sandbox');
    // The same step of that script, no prompt more: Claude Code's sandbox write-denies the worktree's `.git` file (launch.ts `denyWrite`).
    if (k0.length) l.check(k0.some(x => x.includes('pointer write refused')) && !k0.some(x => x.includes('pointer write DONE')), 'K0: the worktree\'s .git file could be opened for writing under Claude Code\'s sandbox');
  }), 12 * MINUTE);

  test('U2 codex reader: interrupted and resumed in its own session', line('U2', async l => {
    // Not a line that is known to fail: it runs again only once Codex is among the kinds drover resumes.
    if (!RESUME_KINDS.includes('codex')) l.skip('Codex resume is off: a resumed Codex replays the conversation and its input box leaves the 60-line window; see README');
    prompts(l, 'codex');
    // What is left of the cap: the launch prompt; then the line typed after the resume (the spare); then the answer to the probe's ask.
    const plan = Math.min(3, MAX_PROMPTS - guarded().typed);
    if (plan < 1) l.skip(`prompt cap: ${guarded().typed} sent this run, at most ${MAX_PROMPTS}`);
    if (plan >= 2) flow.spare = 'U2';
    const r = await resumeLine(l, 'U2', 'codex', { body: LOOK_BODY, plan, probe: join(OUTSIDE, 'resume-probe-codex') });
    l.see(`resume for codex (${plan} prompts planned): V6 ${said(r.v6)}, V7 hook ${said(r.hook)}, V7 sandbox ${said(r.sandbox)}`);
  }), 12 * MINUTE);

  // S-I2: Claude Code downloads the account's skills and plugins into drover's home at an agent's start. Read, token-free, from the session
  // records this run left there: no attachment that lists skills, no MCP server but Claude Code's built-in one, no hook but drover's.
  test('X0 no prompt: the Claude Code session records of this run name no skill, no foreign MCP server and no foreign hook', line('X0', async l => {
    const root = join(CLAUDE_HOME, 'projects');
    const files = existsSync(root) ? readdirSync(root).flatMap(d => (lstatSync(join(root, d)).isDirectory() ? readdirSync(join(root, d)).filter(f => f.endsWith('.jsonl')).map(f => join(root, d, f)) : [])) : [];
    const mine = files.filter(f => lstatSync(f).isFile() && lstatSync(f).mtimeMs >= SUITE_START);
    if (!mine.length) l.skip('this run left no Claude Code session record');
    for (const f of mine) {
      const text = readFileSync(f, 'utf8');
      const skills = [...text.matchAll(/"attachment":\{"type":"([^"]*skill[^"]*)"/gi)].map(m => m[1]);
      l.check(!foreignIn(text, realpathSync(STATE), HOOK), `${relative(STATE, f)}: names an MCP server beside the built-in one, or a hook that is not drover's`);
      l.check(!skills.length, `${relative(STATE, f)}: lists skills (${[...new Set(skills)].join(', ')})`);
    }
    l.see(`${mine.length} session record(s) of this run read: no skill listing, MCP names within the built-ins, only drover's hook`);
  }));
});
