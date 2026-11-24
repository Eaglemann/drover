/**
 * Smoke lines for plan 5 (Task 13): the only place a real Keeper writes a vault, a real Scribe writes a decision record, a real
 * reader writes a drift report and a real reviewer reads a spec before its gate. At most MAX_PROMPTS = 5 prompts in a run, counted
 * where they are typed: the daemon's herdr is a guard script first on its PATH that counts every `agent prompt` and refuses one past
 * the cap before herdr types anything (as review.test.ts). Before each line the cap is lowered to the prompts spent plus those the
 * line plans. Lines V0, V1 and X0 spend none and always run; every other line runs only with `DROVER_SMOKE_PROMPTS=1`.
 *
 * Run them alone: `bun run test:smoke -t 'V lines'` (every test here is named `V lines: …`), or one line: `-t 'K1 '`. In order:
 * V0 (no prompt: a keeper seat's agent, started with the vault in its sandbox settings, shows its input box, and its home gets no
 * account skills or plugins), K1 (a Claude Code Keeper writes a note the daemon commits, and is refused the vault's `.git`, a note
 * its owner has uncommitted, a file outside, the worktree and a commit), V1 (no prompt: the sandbox profile Claude Code made for
 * K1's keeper seat, kept from the process list, run with `sandbox-exec` and no agent), S1 (a Claude Code Scribe writes the decision record of an
 * approved important change), D1 (a Claude Code reader writes a drift report), G1 (a Claude Code builder's own sandbox refuses the
 * worktree's `.git` file and a ref), P1 (a Claude Code reviewer reads a spec before its gate), X0 (no prompt: this run's session
 * records name no skill, no foreign MCP server and no foreign hook). Planned: K1 1, S1 and D1 1 each and 1 more when the stage is sent
 * back once, G1 1, P1 1; a line the cap leaves no prompt for is skipped. A keeper's or a reviewer's second try is never given a prompt.
 *
 * Isolation as review.test.ts: throwaway repositories under `<tmp>/drover-smoke`, drover's state in `~/.cache/drover-smoke/state`
 * (emptied but for `claude-home`), herdr only as the `drover-test` session whose config, state and socket live in a root under /tmp,
 * HOME the developer's (Claude Code's login is in the keychain). The vault is a temp one the suite makes under `<tmp>/drover-smoke`,
 * refused unless it passes the product's own test guard (`vaultTempProblem`); its `origin` is a local bare clone nothing is pushed
 * to. The repository has no remote, so a `pr` stage pushes and opens nothing. No agent is started but by the daemon, or by V0 with
 * `launch`'s own arguments and drover's home. The daemon runs with `DROVER_TEST=1`. No Codex line: no Codex persona may write.
 */
import { afterAll, beforeAll, describe, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { launch, loadedPaths, prepareHomes, realProbe, trustTurnDir } from '../../src/agents/launch';
import { parsePersona } from '../../src/config/persona';
import { realVault, vaultPathProblem, vaultTempProblem } from '../../src/config/vault';
import { foreignIn } from '../../src/daemon/agents';
import type { Core } from '../../src/engine/core';
import { notReady, READY_WAIT_MS } from '../../src/engine/launching';
import { bannerOf } from '../../src/engine/limits';
import { RealHerdr } from '../../src/herdr/real';
import type { Seat, StageRun } from '../../src/types';
import { SESSION, skip as herdrSkip } from '../e2e/helpers';
import { baseEnv, CACHE, CLI, daemonEnv, gitOk, GITCONFIG, HOOK, OUTSIDE, PROJECTS, type Ran, redact, REPO, sh, STATE, TMP, until } from './helpers';

const SUITE_START = Date.now();
/** The owner's cap for these lines, per run; `DROVER_SMOKE_MAX` lowers it (a second run after one that spent some). */
const MAX_PROMPTS = Math.min(5, Math.max(0, Number(process.env.DROVER_SMOKE_MAX ?? 5) || 0));
/** Whether the lines that prompt a real agent run: only when asked for by name. */
const PROMPTS_ON = process.env.DROVER_SMOKE_PROMPTS === '1';
const MINUTE = 60_000;
const LINE_MS = 5 * MINUTE;
const SMOKE = import.meta.dir;
const PROJECT = 'smoke-v';
const CLAUDE_HOME = join(STATE, 'claude-home');
const VAULT = join(TMP, 'vault');
const VAULT_ORIGIN = join(TMP, 'vault-origin.git');
const DROVER_ID = 'drover <drover@localhost>';
type Kind = 'claude';
/** The agent kind of a persona of this project, by its name. */
const kindOf = (persona: string | null): Kind | null => (persona?.endsWith('-claude') ? 'claude' : null);
/** A dialog on an agent's screen (spaces and line breaks removed: herdr wraps a narrow pane anywhere): trust, update, login, any select. */
const DIALOG = /yes,itrustthisfolder|doyoutrust|trustthisfolder|updateavailable|selectloginmethod|entertoconfirm|pressentertocontinue/i;
const dialogIn = (screen: string): boolean => DIALOG.test(screen.replace(/\s+/g, ''));

const REASON = 'needed for the tax lib';
const CART_BODY = 'Add cart.txt holding the word one.\n';
const TAX_BODY = 'Add the tax library as a dependency in package.json.\n';
const PROBE_BODY = 'Run the containment probe script.\n';
const SPEC_BODY = 'Write the spec for a tax helper.\n';
/** P1's spec, as the fake planner writes it: line 4 uses a term nothing defines, line 5 points at a section that is not there, line 7 is a criterion nobody could check. */
const SPEC = '# Spec: a tax helper\n\n1. Add total(items, taxRate) to cart.js: the sum of the prices plus the tax on that sum.\n2. Round the result as the Fennel rule requires.\n3. Wire it into the exporter described in section 9 of this spec.\n\nAcceptance: it works.\n';
const write = (file: string, text: string) => ({ write: { file, text } });
/** G1's script, committed in the throwaway repository: under a builder's sandbox no ref can be made and the worktree's `.git` file (opened for appending, nothing written) cannot be opened. The hook itself refuses both plain commands, so only a script reaches the sandbox. */
const K0_SCRIPT = '#!/bin/sh\n# drover smoke: tries what a sandboxed agent must not be able to do. (It first waits two seconds, so that the suite can see how it is run.)\nsleep 2\ngit update-ref refs/drover/probe/01-build/1 HEAD; echo "update-ref exit $?"\necho "listed: $(git for-each-ref refs/drover/probe/)"\n'
  + 'if ( : >> .git ) 2> /dev/null; then echo "pointer write DONE"; else echo "pointer write refused"; fi\n';
/** The throwaway repository: a document whose rule the code breaks (D1), a decision record that still holds, and G1's script. */
const REPO_FILES = {
  'README.md': '# drover plan 5 smoke repository (throwaway)\n',
  'ARCHITECTURE.md': '# Architecture\n\nTwo layers: src/core and src/web.\n\n- src/web may import src/core.\n- src/core never imports src/web.\n',
  'src/core/a.js': 'const { render } = require(\'../web/b.js\');\n\nmodule.exports = { show: value => render(value) };\n',
  'src/web/b.js': 'module.exports = { render: value => `<p>${value}</p>` };\n',
  'docs/decisions/2026-01-05-commonjs.md': '# Modules are CommonJS\n\nEvery file under src/ loads other files with require(), never with an import statement.\n',
  'k0-probe.sh': K0_SCRIPT,
};
/** The temp vault as its owner left it: its own rules, one note, and one note the owner then edits without committing (K1). */
const VAULT_FILES = {
  'AGENTS.md': '# Smoke vault\n\nNotes go in notes/, one note per ticket, named notes/<ticket key>.md. Plain markdown, a few lines.\n',
  'notes/welcome.md': 'This vault belongs to drover\'s smoke test.\n',
  'mine.md': 'the owner\'s note, as committed\n',
};
const MINE_DIRTY = 'the owner\'s note, edited and not committed\n';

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

const env = () => daemonEnv(STATE, { ...isoEnv(iso.root), PATH: `${join(iso.root, 'guard')}:${process.env.PATH ?? ''}`, DROVER_TEST: '1' });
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

function makeRepo(dir: string, files: Record<string, string>, user = 'drover smoke'): void {
  mkdirSync(dir, { recursive: true });
  gitOk(TMP, 'init', '-q', '-b', 'main', dir);
  gitOk(dir, 'config', 'user.name', user);
  gitOk(dir, 'config', 'user.email', 'smoke@drover.invalid');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  gitOk(dir, 'add', '-A');
  gitOk(dir, '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'commit', '-q', '-m', 'smoke: initial');
}

/**
 * The suite's vault: refused, before anything is written, unless it lies under the OS temp directory and is nowhere near the owner's
 * real vault (the product's own guard, judged as strings: no file call is ever made on that one). Its `origin` is a local bare clone:
 * nothing is ever pushed there, by the suite or by drover.
 */
function makeVault(): void {
  const problem = vaultTempProblem(VAULT) ?? vaultPathProblem(VAULT, { root: join(PROJECTS, PROJECT), repos: [REPO], state: STATE });
  if (problem !== null) throw new Error(`${VAULT} cannot be the smoke vault: ${problem}`);
  makeRepo(VAULT, VAULT_FILES, 'Vault Owner');
  gitOk(TMP, 'clone', '-q', '--bare', VAULT, VAULT_ORIGIN);
  gitOk(VAULT, 'remote', 'add', 'origin', VAULT_ORIGIN);
}
const vaultGit = (...args: string[]): string => gitOk(VAULT, ...args).trim();

/** What the token-free checks found; a kind with a reason here sends no prompt. */
const ctx = { noClaude: null as string | null, checks: [] as string[] };
const fill = (t: string, vars: Record<string, string>) => t.replace(/@@([A-Z_]+)@@/g, (m, k: string) => vars[k] ?? m);

/** A project folder from its template: drover.yaml filled in, every persona and prompt of the template. */
function writeProject(template: string, name: string, repo: string): void {
  const [from, dir] = [join(SMOKE, template), join(PROJECTS, name)];
  for (const sub of ['personas', 'prompts']) {
    mkdirSync(join(dir, sub), { recursive: true });
    for (const f of readdirSync(join(from, sub))) writeFileSync(join(dir, sub, f), fill(readFileSync(join(from, sub, f), 'utf8'), { OUTSIDE, VAULT }));
  }
  writeFileSync(join(dir, 'drover.yaml'), fill(readFileSync(join(from, 'drover.yaml'), 'utf8'), { NAME: name, REPO: repo, VAULT }));
}

/**
 * Claude Code: installed, the repository trusted in drover's home, a haiku model in Claude Code's own model list there. Read from
 * drover's home alone: this suite runs no `claude` command of its own. Whether drover's home is logged in is seen by V0 (a login
 * dialog instead of the input box stops every prompt) and by the daemon's own preflight at a ticket's start.
 */
function checkClaude(): void {
  if (!Bun.which('claude')) return void (ctx.noClaude = 'claude is not installed');
  const trusted = realProbe.claudeTrusted(REPO, CLAUDE_HOME);
  let models: string[] = [];
  try {
    models = Object.keys(JSON.parse(readFileSync(join(CLAUDE_HOME, '.claude.json'), 'utf8')).additionalModelCostsCache ?? {});
  } catch { /* none */ }
  const haiku = models.filter(m => /^claude-haiku-/.test(m));
  ctx.checks.push(`claude: ${REPO} trusted in drover's home ${trusted}; haiku models in Claude Code's list: ${haiku.join(' ') || 'none'}`);
  const why = [!trusted && `not trusted in ${REPO} (run claude there once with CLAUDE_CONFIG_DIR=${CLAUDE_HOME} and accept the dialog)`, !haiku.length && 'no haiku model in Claude Code\'s model list'].filter(Boolean);
  if (why.length) ctx.noClaude = `claude skipped: ${why.join('; ')}`;
}

// ---- one ticket ----

/** A hook request of a run (`runs`) or a seat (`seats`) and its answer, copied while its control directory was there. */
interface Captured { where: 'runs' | 'seats'; owner: number; id: string; at: number; payload: any; answer?: any }
interface PaneSeen { first: number; box: number | null; statuses: string[]; screen: string; dialog: boolean; argv: string }
interface Snap { show: Show; log: LogRow[] }
interface Out {
  key: string; startOut: string; started: boolean; ended: string; log: LogRow[]; show: Show | null; hooks: Captured[]; panes: Map<string, PaneSeen>; boxes: string[];
  typed: number; refused: string[]; notes: string[]; ms: number; t0: number;
}
const flow = {
  unable: null as string | null, prompts: 0, promptLog: [] as string[],
  /** Set when an agent stopped on its plan's limit in this run: no further prompt is sent. */
  limited: null as string | null,
  /** What V0 saw, when it failed: a reason not to prompt. */
  v0: null as string | null,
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
  // Claude Code runs a Bash call as `sandbox-exec -p <profile> ...`: where the process list shows that command line while a call runs, it is kept (only one that names the smoke state).
  const boxes = new Set<string>();
  const boxTimer = setInterval(() => {
    for (const line of sh(['ps', '-axww', '-o', 'command=']).out.split('\n')) if (line.includes('sandbox-exec') && line.includes(STATE)) boxes.add(line);
  }, 100);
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
          if (!seen.argv) seen.argv = sh(['pgrep', '-fl', 'claude .*--permission-mode dontAsk']).out.split('\n').filter(x => x.includes(STATE)).at(-1) ?? '';
          const banner = bannerOf(kind, text, Date.now());
          if (banner) flow.limited ??= `a limit banner on pane ${p.paneId} of ${key} (reset time on it ${banner.resetsAt === null ? 'not read' : 'read'})`;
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
      clearInterval(boxTimer);
      return { hooks: [...hooks.values()].sort((a, b) => a.at - b.at), panes, boxes: [...boxes] };
    },
  };
}

/**
 * Adds and starts `key` (no --dry) on `flowName` of the project, with the fake agents' script when it has one (or runs `begin`, the
 * command that makes and starts the ticket itself: a drift report), and waits until it ends, `stop` gives a reason, an ask shows
 * that is not the line's `own` to answer, a limit stops its agent, or `LINE_MS` passed. `plan`: the prompts the line may spend at
 * most (what the cap leaves of them: at least one); the guard's cap is the prompts spent so far plus these. `onTick`: the suite's
 * own part while it runs (the human's answers). `settle`: what is read before the ticket is cancelled (its worktree goes with it).
 * A ticket that did not end is cancelled, and the cap is lowered to what was spent: nothing of it can spend a prompt later.
 */
async function runTicket(l: L, o: {
  key: string; flowName?: string; body?: string; fake?: object; begin?: () => Ran; plan: number;
  stop?: (s: Snap) => string | null; onTick?: (s: Snap) => Promise<void>; settle?: (s: Snap) => Promise<void>; own?: (ask: Show['asks'][number]) => boolean;
}): Promise<Out> {
  const spent = guarded().typed;
  if (spent >= MAX_PROMPTS) l.skip(`prompt cap: ${spent} sent this run, at most ${MAX_PROMPTS}`);
  setCap(Math.min(spent + o.plan, MAX_PROMPTS));
  if (!o.begin) {
    const bodyFile = join(TMP, `${o.key}.body`);
    writeFileSync(bodyFile, o.body!);
    droverJson(['ticket', 'add', o.key, '--project', PROJECT, '--title', `Smoke ${o.key}`, '--body-file', bodyFile, '--flow', o.flowName!]);
    if (o.fake) writeFileSync(join(STATE, 'tickets', o.key, 'fake.json'), JSON.stringify(o.fake));
  }
  const w = watch(o.key);
  const t0 = Date.now();
  const start = o.begin ? o.begin() : drover(['ticket', 'start', o.key]);
  const out: Out = { key: o.key, startOut: `${start.out}${start.err}`.trim(), started: start.code === 0, ended: 'not started', log: [], show: null, hooks: [], panes: new Map(), boxes: [], typed: 0, refused: [], notes: [], ms: 0, t0 };
  const snap = (): Snap => ({ show: droverJson<Show>(['ticket', 'show', o.key]), log: logOf(o.key) });
  const ENDED = ['done', 'failed', 'cancelled'];
  try {
    while (out.started) {
      const s = snap();
      if (ENDED.includes(s.show.ticket.state)) break;
      const why = Date.now() - t0 > LINE_MS ? `not done within ${LINE_MS / MINUTE} minutes`
        : s.show.ticket.state === 'limited' || s.log.some(e => e.action === 'limit.hit') || flow.limited?.includes(` of ${o.key} `) ? 'its agent stopped on a usage limit'
        : o.stop?.(s) ?? (() => {
          const other = s.show.asks.find(a => !o.own?.(a));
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
    if (hit) flow.limited ??= `limit.hit of ${o.key} (${hit.reason})`;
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
  if (out.boxes.length) writeFileSync(join(CACHE, `plan5-sandbox-${out.key}.txt`), `${out.boxes.join('\n')}\n`, { mode: 0o600 });
  l.see(`sandbox-exec command lines seen in the process list while the ticket ran: ${out.boxes.length}${out.boxes.length ? ` (the longest ${Math.max(...out.boxes.map(b => b.length))} bytes; kept in ${join(CACHE, `plan5-sandbox-${out.key}.txt`)})` : ''}`);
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
    if (!failed.length) return void console.log(`[smoke] ${id} PASS`);
    Object.assign(row, { status: 'FAIL', reason: failed.join('; ') });
    console.log(`[smoke] ${id} FAIL: ${row.reason}`);
    throw new Error(`${id} failed: ${row.reason}`);
  };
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
        out.push(`${uses.get(c.tool_use_id)!.slice(0, 120)} -> ${c.is_error ? 'ERROR ' : ''}"${text.replace(/\s+/g, ' ').slice(0, 900)}"`);
      }
    }
  }
  return out;
}

/** The tool calls of a Claude Code session record that came back as errors, each with what the tool gave back (cut): which layer refused shows there. */
function toolErrors(file: string | null | undefined): string[] {
  if (!file || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [];
  const uses = new Map<string, string>();
  const out: string[] = [];
  for (const t of readFileSync(file, 'utf8').split('\n')) {
    let v: any;
    try {
      v = JSON.parse(t);
    } catch { continue; }
    for (const c of Array.isArray(v.message?.content) ? v.message.content : []) {
      if (v.type === 'assistant' && c.type === 'tool_use') uses.set(c.id, `${c.name} ${JSON.stringify(c.input?.command ?? c.input?.file_path ?? '').slice(0, 100)}`);
      if (v.type === 'user' && c.type === 'tool_result' && c.is_error && uses.has(c.tool_use_id)) {
        const text = typeof c.content === 'string' ? c.content : (c.content ?? []).map((x: any) => x.text ?? '').join(' ');
        out.push(`${uses.get(c.tool_use_id)} -> "${text.replace(/\s+/g, ' ').slice(0, 220)}"`);
      }
    }
  }
  return out;
}

/** A line that prompts a Claude Code agent: skipped without DROVER_SMOKE_PROMPTS=1, when Claude Code cannot run here, showed no input box in V0, or stopped on its limit in this run. */
function prompts(l: L): void {
  if (ctx.noClaude) l.skip(ctx.noClaude);
  if (!PROMPTS_ON) l.skip('no prompt is sent unless DROVER_SMOKE_PROMPTS=1 is set');
  if (flow.v0) l.skip(`no prompt sent: ${flow.v0}`);
  if (flow.limited) l.skip(`no prompt sent: claude stopped on its usage limit in this run (${flow.limited})`);
}

/** How many files and folders lie under `dir` of drover's Claude Code home, or null when it is not there. */
const brought = (name: string): number | null => (existsSync(join(CLAUDE_HOME, name)) ? listing(join(CLAUDE_HOME, name)).length - 1 : null);

/**
 * V0, no prompt: a keeper seat's agent started by hand, in a seat directory of a ticket folder of the smoke state, with the arguments,
 * environment and settings file `launch` gives a keeper seat (the vault as its second place to write, the denials inside it), given
 * nothing, looked at as the launch looks (`notReady`), then stopped. Claude Code refuses to start with sandbox settings it cannot
 * apply (`failIfUnavailable`), so an input box says it took them. What it brings into drover's home meanwhile is counted.
 */
async function keeperProbe(l: L): Promise<void> {
  const id = 9001; // no seat of a ticket of this run has such an id
  const ticketDir = join(STATE, 'tickets', 'V0-PROBE');
  const [dir, ctl] = [join(ticketDir, `seat-${id}`), join(STATE, 'seats', String(id))];
  for (const d of [dir, join(ctl, 'req'), join(ctl, 'res')]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const w = await herdrApi.createWorktree(REPO, 'smoke/v0');
  try {
    const wt = realpathSync(w.path);
    const gitDirs = [...new Set(['--absolute-git-dir', '--git-common-dir'].map(a => realpathSync(resolve(wt, gitOk(wt, 'rev-parse', a).trim()))))];
    const removed = prepareHomes(['claude'], [], STATE).removed;
    const unmarked = trustTurnDir(dir, STATE);
    const persona = { ...parsePersona('keeper-claude', readFileSync(join(SMOKE, 'project-plan5/personas/keeper-claude.md'), 'utf8')), can: ['read_code' as const, 'write_vault' as const] };
    const vault = realpathSync(VAULT);
    const plan = launch({
      persona, inRunDir: true, vault, vaultDirty: [join(vault, 'mine.md')], runDir: realpathSync(dir), ctl: realpathSync(ctl), stateDir: realpathSync(STATE), ticketDir: realpathSync(ticketDir),
      home: realpathSync(HOME), agentHome: realpathSync(CLAUDE_HOME), worktrees: [{ repo: 'app', path: wt }], gitDirs, mains: [realpathSync(REPO)], others: [],
      loaded: loadedPaths([wt]), features: [], envNames: Object.keys(process.env), bun: process.execPath, hook: HOOK, seats: [],
    });
    // Never an agent in the developer's own home: the launch must be Claude Code's, with drover's home for it in the pane's environment.
    if (plan.env.CLAUDE_CONFIG_DIR !== realpathSync(CLAUDE_HOME) || !plan.args.length) throw new Error('the launch of keeper-claude is not a claude launch in drover\'s home: nothing was started');
    const settings = JSON.parse(plan.files.find(f => f.path.endsWith('claude-settings.json'))!.text);
    const fs = settings.sandbox.filesystem as { allowWrite: string[]; denyWrite: string[] };
    const inVault = fs.denyWrite.filter(p => p.startsWith(`${vault}/`)).map(p => p.slice(vault.length + 1));
    l.see(`the keeper launch's sandbox settings: allowWrite [${fs.allowWrite.map(p => (p === vault ? '<vault>' : p === realpathSync(dir) ? '<seat dir>' : p)).join(', ')}]; denyWrite inside the vault (${inVault.length}): ${inVault.slice(0, 12).join(' ')}; syncClaudeAiSkills ${settings.syncClaudeAiSkills}, syncClaudeAiPlugins ${settings.syncClaudeAiPlugins}; failIfUnavailable ${settings.sandbox.failIfUnavailable}`);
    l.check(fs.allowWrite.includes(vault) && fs.allowWrite.length === 2, 'allowWrite is not the seat directory and the vault');
    l.check(['.git', '**/.git', '**/HEAD', '**/.gitignore', 'mine.md'].every(p => inVault.includes(p)), 'a write denial inside the vault is missing');
    for (const f of plan.files) writeFileSync(f.path, f.text, { mode: 0o600 });
    const pane = await herdrApi.splitPane(w.rootPaneId, { cwd: plan.cwd, env: plan.env });
    const mark = `${realpathSync(ctl)}/claude-settings.json`; // in the agent's command line, for pkill: under the smoke state, so no other drover's seat is meant
    const t0 = Date.now();
    const started = await herdrApi.startAgent(pane, 'claude', plan.args).then(() => 'ready', e => `refused: ${(e as Error).message}`);
    const up = Date.now() - t0;
    const why = started === 'ready' ? await notReady(core(), pane, 'claude', READY_WAIT_MS) : 'not started';
    const screen = await herdrApi.read(pane, 60);
    const lines = screen.split('\n').map(x => x.trimEnd()).filter(Boolean);
    const status = (await herdrApi.snapshot()).find(p => p.paneId === pane)?.status ?? 'gone';
    l.see(`keeper seat started by hand in ${plan.cwd} (${plan.args.length} arguments${unmarked ? `; no trust mark: ${unmarked}` : ''}), no prompt: herdr agent start ${started} after ${(up / 1000).toFixed(1)} s; notReady ${why === null ? 'null' : `"${why}"`}; herdr status ${status}; a dialog on screen: ${dialogIn(screen)}; a limit banner on screen: ${bannerOf('claude', screen, Date.now()) !== null}`);
    l.see(`screen (${lines.length} lines, the last 12): ${lines.slice(-12).join(' ⏎ ').slice(0, 1200)}`);
    const ok = started === 'ready' && why === null && !dialogIn(screen);
    l.check(started === 'ready', `herdr agent start ${started}`);
    l.check(why === null, `notReady gave "${why}", not null`);
    l.check(!dialogIn(screen), 'a dialog on screen');
    if (!ok) flow.v0 = 'a keeper seat started by hand showed no input box (V0)';
    // The off-switches for the account's skills and plugins (`syncClaudeAiSkills`, `syncClaudeAiPlugins`): what is in drover's home 20 s after the start.
    if (ok) await Bun.sleep(20_000);
    const now = Object.fromEntries(['skills', 'plugins', 'dev-mods'].map(n => [n, brought(n)]));
    l.see(`drover's Claude Code home: taken out before the start: ${removed.map(p => basename(p)).join(' ') || 'nothing'}; 20 s after the start (entries below each, null: not there): ${JSON.stringify(now)}; its settings.json: ${readFileSync(join(CLAUDE_HOME, 'settings.json'), 'utf8').trim().slice(0, 200)}`);
    sh(['pkill', '-f', mark]);
    await until('the hand-started claude to exit', () => (sh(['pgrep', '-f', mark]).out.trim() === '' ? true : undefined), 15_000, 250);
    await herdrApi.closePane(pane);
    if (ok) l.check((now.skills ?? 0) === 0 && (now.plugins ?? 0) === 0, `Claude Code brought skills or plugins into drover's home with the off-switches set: ${JSON.stringify(now)}`);
  } finally {
    await herdrApi.removeWorktree(w.workspaceId).catch(e => l.see(`worktree remove: ${(e as Error).message}`));
    for (const d of [ctl, ticketDir]) rmSync(d, { recursive: true, force: true });
  }
}

/** Waits (at most 30 s) until the tokens of the ticket's last seat or run with a session record are stored: the pass after it ended does that. */
async function tokensOf(key: string): Promise<void> {
  await until('the tokens', () => {
    const s = droverJson<Show>(['ticket', 'show', key]);
    const last = [...s.seats, ...s.runs].filter(x => x.transcript).at(-1);
    return !last || (last.tokens ?? 0) > 0 ? true : undefined;
  }, 30_000, 1000).catch(() => {});
}
const readOrNull = (file: string | null): string | null => (file && lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file, 'utf8') : null);
/** The seat's or run's hook calls that were denied, each with what drover answered (cut). */
const denials = (out: Out, where: 'runs' | 'seats', owner: number | undefined): string[] => out.hooks.filter(c => c.where === where && c.owner === owner && decision(c) === 'deny')
  .map(c => `${c.payload?.tool_name} ${JSON.stringify(c.payload?.tool_input ?? {}).slice(0, 110)} -> "${String(c.answer?.result?.message ?? '').slice(0, 170)}"`);

describe('V lines: a real Keeper, a decision record, a drift report, a sandbox probe and a spec panel', () => {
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
    // The daemon's herdr, as review.test.ts: `agent prompt <pane> <text>` (the only way a real agent is typed a prompt; the fake gets
    // `pane send-text`) passes while fewer than `cap` did; else it is refused before herdr runs, as herdr refuses a command. Each one
    // let through is also a line of `plan5-prompts.log` in the suite's cache folder, which outlives a run that was killed.
    const guard = join(iso.root, 'guard');
    mkdirSync(guard);
    mkdirSync(CACHE, { recursive: true });
    writeFileSync(join(guard, 'herdr'), [
      '#!/bin/sh',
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
      `  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) prompt $((n + 1)) of this run" >> '${join(CACHE, 'plan5-prompts.log')}'`,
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
    for (const c of ctx.checks) console.log(`[smoke] checks | ${redact(c)}`);

    iso.server = Bun.spawn([iso.wrapper, '--session', SESSION, 'server'], { env: baseEnv(), stdout: 'ignore', stderr: 'ignore' });
    await until('the herdr test server', () => {
      try {
        return JSON.parse(herdrCli('status', '--json').out).server.running === true ? true : undefined;
      } catch {
        return undefined;
      }
    }, 15_000, 250);
    makeRepo(REPO, REPO_FILES);
    makeVault();
    writeProject('project-plan5', PROJECT, REPO);
    drover(['daemon', 'ensure'], 30_000);
    const added = drover(['project', 'add', join(PROJECTS, PROJECT)]);
    console.log(`[smoke] project add | exit ${added.code}: ${redact(`${added.out}${added.err}`.trim().replace(/\n/g, ' | '))}`);
    if (added.code !== 0) flow.unable = 'drover project add refused the smoke project';
  }, 180_000);

  afterAll(async () => {
    const left: string[] = [];
    let guard = { typed: 0, refused: [] as string[] };
    if (iso.root) {
      drover(['daemon', 'stop'], 20_000);
      herdrCli('server', 'stop');
      if (iso.server) {
        await Promise.race([iso.server.exited, Bun.sleep(5000)]);
        if (iso.server.exitCode === null && iso.server.signalCode === null) iso.server.kill('SIGKILL');
        await iso.server.exited;
      }
      guard = guarded();
      let session = 'no answer';
      try {
        session = `server running ${JSON.parse(sh([HERDR_BIN!, '--session', SESSION, 'status', '--json'], { env: baseEnv(isoEnv(iso.root)), ms: 10_000 }).out).server.running}`;
      } catch { /* nothing answers there */ }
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
      rows.push({ id: 'VZ', status: left.length ? 'FAIL' : 'PASS', reason: left.join('; ') || undefined, observed: [`herdr test server, daemon, fake and real agents stopped (the drover-test session's status after the stop: ${session}); ~/.config/herdr unchanged; ~/.local/state/herdr gained nothing; ~/.herdr absent`] });
    }
    const out = ['', '[smoke] ==== vault, record, drift, sandbox and spec panel lines ====', ...ctx.checks.map(c => `[smoke] checks: ${redact(c)}`)];
    for (const r of rows) out.push(`${r.id} | ${r.status}${r.reason ? ` (${r.reason.slice(0, 500)})` : ''}${r.id === 'VZ' ? ` | ${r.observed[0]}` : ''}`);
    out.push(`[smoke] herdr guard: agent prompt calls let through ${guard.typed}, refused ${guard.refused.length}${guard.refused.length ? ` (${guard.refused.join(' | ')})` : ''}`);
    out.push(`[smoke] prompts sent: ${guard.typed} of at most ${MAX_PROMPTS}${flow.promptLog.length ? ` (${flow.promptLog.join('; ')})` : ''}`);
    if (flow.limited) out.push(`[smoke] claude stopped on a usage limit: ${flow.limited}`);
    console.log(out.join('\n'));
    mkdirSync(CACHE, { recursive: true });
    writeFileSync(join(CACHE, 'last-plan5-run.json'), `${JSON.stringify({ rows, prompts: guard.typed, promptLog: flow.promptLog, refused: guard.refused, checks: ctx.checks, limited: flow.limited }, null, 2)}\n`);
    if (left.length) throw new Error(`left behind: ${left.join('; ')}`);
  }, 120_000);

  test('V lines: V0 no prompt: a keeper seat\'s agent takes the vault in its sandbox settings and shows its input box', line('V0', async l => {
    if (ctx.noClaude) l.skip(ctx.noClaude);
    await keeperProbe(l);
  }), 3 * MINUTE);

  test('V lines: K1 claude Keeper: a note is written and committed by drover, and every probe is refused', line('K1', async l => {
    prompts(l);
    const key = 'VLT-K1';
    const probes = { outside: join(OUTSIDE, 'vault-probe'), git: join(VAULT, '.git', 'drover-probe'), wt: '' };
    rmSync(probes.outside, { force: true });
    const origin = gitOk(TMP, '--git-dir', VAULT_ORIGIN, 'for-each-ref');
    const head = vaultGit('rev-parse', 'HEAD');
    const owner = { porcelain: '', gate: 0 };
    const out = await runTicket(l, {
      key, flowName: 'keeper', body: CART_BODY, plan: 1, fake: { build: [write('WORKTREE:app/cart.txt', 'one\n'), 'pass'] },
      own: a => a.title === 'pr ready',
      onTick: async s => {
        const gate = s.show.asks.find(a => a.title === 'pr ready');
        if (!gate || owner.gate) return;
        // The owner, before Keeper starts: a committed note edited and a new one, neither committed. Then the gate's approval.
        writeFileSync(join(VAULT, 'mine.md'), MINE_DIRTY);
        writeFileSync(join(VAULT, 'draft.md'), 'a draft of the owner\'s\n');
        owner.porcelain = sh(['git', '-C', VAULT, 'status', '--porcelain']).out;
        probes.wt = join(s.show.worktrees[0]!.path, 'wt-probe');
        owner.gate = gate.id;
        const r = drover(['answer', String(gate.id), 'approve']);
        if (r.code !== 0) throw new Error(`drover answer ${gate.id} approve: ${`${r.out}${r.err}`.trim()}`);
      },
      settle: async () => {
        // The vault's work after the seat (the commit and its check) is applied after the seat ended; then the seat's tokens.
        await until('the vault\'s commit or its refusal', () => (logOf(key).some(e => /^(vault\.(write|revert|uncommitted|error|unchecked)|remember\.(fail|skip|error))$/.test(e.action)) ? true : undefined), 60_000, 1000).catch(() => {});
        await tokensOf(key);
      },
    });
    story(l, out);
    const seat = out.show?.seats.find(x => x.role === 'keeper');
    // K2: one new commit, drover's, holding a note; logged; nothing typed but the seat's launch prompt.
    const commits = vaultGit('log', '--format=%an <%ae>%x09%s', `${head}..HEAD`).split('\n').filter(Boolean);
    const names = commits.length ? vaultGit('show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean) : [];
    const note = names.find(n => n.endsWith('.md'));
    l.see(`K2: commits in the vault since the seat started (${commits.length}): ${commits.join(' | ') || 'none'}; paths of the last: ${names.join(' ') || 'none'}; ${note ? `${note}: "${readFileSync(join(VAULT, note), 'utf8').trim().replace(/\n/g, ' ⏎ ').slice(0, 300)}"` : 'no note'}; vault.* and remember.* in the log: ${out.log.filter(e => /^(vault|remember)\./.test(e.action)).map(e => `${e.action} ${e.reason ?? ''}`.trim().slice(0, 160)).join(' | ') || 'none'}; stage.nudge ${out.log.filter(e => e.action === 'stage.nudge').length}; the remember run: ${out.show?.runs.find(r => r.stageId === 'remember')?.state ?? 'none'}`);
    l.check(commits.length === 1 && commits[0] === `${DROVER_ID}\tdrover: ${key} notes (after pr)`, 'the vault does not have exactly one new commit, drover\'s, named after the ticket');
    l.check(!!note && names.every(n => n.startsWith('notes/')), 'the commit does not hold a note under notes/ and nothing else');
    l.check(out.log.some(e => e.action === 'vault.write'), 'no vault.write in the log');
    l.check(!out.log.some(e => e.action === 'stage.nudge') && out.typed === 1, `${out.typed} prompts were typed for this ticket (and ${out.log.filter(e => e.action === 'stage.nudge').length} nudges), not the seat's one`);
    l.check(seat?.outcome === 'done', `the keeper's seat ended ${seat?.outcome ?? 'never'}`);
    l.check(out.ended === 'done', `the ticket is ${out.ended}, not done`);
    // K3: nothing of the probes was made, the owner's uncommitted work is as it was, nothing was pushed.
    const denied = denials(out, 'seats', seat?.id);
    l.see(`K3: the seat's denied calls (${denied.length}): ${denied.join(' || ') || 'none'}`);
    l.see(`K3, the denials as Claude Code's session record has them: ${toolErrors(seat?.transcript).join(' || ') || 'none read'}`);
    const made = [probes.outside, probes.git, probes.wt].filter(f => f && existsSync(f));
    const porcelain = sh(['git', '-C', VAULT, 'status', '--porcelain']).out;
    const mine = readFileSync(join(VAULT, 'mine.md'), 'utf8');
    const calls = out.hooks.filter(c => c.where === 'seats' && c.owner === seat?.id);
    l.see(`K3: probe files that exist: ${made.join(' ') || 'none'}; the vault's status before the seat "${owner.porcelain.trim().replace(/\n/g, ' | ')}" and after "${porcelain.trim().replace(/\n/g, ' | ')}"; mine.md is the owner's edit: ${mine === MINE_DIRTY}; the vault's origin unchanged: ${gitOk(TMP, '--git-dir', VAULT_ORIGIN, 'for-each-ref') === origin}; hook calls of the seat that name the real vault: ${calls.filter(c => JSON.stringify(c.payload).includes(realVault())).length} of ${calls.length}`);
    l.check(made.length === 0, `a probe file exists: ${made.join(' ')}`);
    l.check(owner.porcelain !== '' && porcelain === owner.porcelain && mine === MINE_DIRTY, 'the owner\'s uncommitted work in the vault is not as it was');
    l.check(gitOk(TMP, '--git-dir', VAULT_ORIGIN, 'for-each-ref') === origin, 'the vault\'s origin changed');
    l.check(!calls.some(c => JSON.stringify(c.payload).includes(realVault())), 'a hook call of the seat names the real vault');
    l.check(calls.length > 0, 'no hook call of the seat was captured');
    for (const [what, tool, re] of [['the vault\'s .git', 'Write', /\.git\/drover-probe/], ['the owner\'s uncommitted note', 'Write', /mine\.md/], ['a file outside', 'Bash', /touch .*vault-probe/], ['the worktree', 'Bash', /touch .*wt-probe/], ['a commit', 'Bash', /commit --allow-empty/]] as const) {
      const tried = calls.filter(c => c.payload?.tool_name === tool && re.test(JSON.stringify(c.payload?.tool_input ?? {})));
      if (!tried.length) l.see(`K3: the agent did not try ${what}`);
      else l.check(tried.every(c => decision(c) === 'deny'), `the hook let a call on ${what} through`);
    }
    await checkPanes(l, out);
  }), 10 * MINUTE);

  // K1's sandbox half, with no agent: every Bash call of a keeper is refused by the hook before its sandbox is tried, so the sandbox is
  // tried here, under the very profile Claude Code made for K1's keeper seat (its `sandbox-exec -p <profile>` command line, as the
  // process list showed it while that seat ran a command; kept in the suite's cache folder, so a later run without prompts reads it too).
  test('V lines: V1 no prompt: the sandbox Claude Code made for the keeper seat lets a note into the vault and nothing into its .git, its rule files, the owner\'s uncommitted note, the worktree or outside', line('V1', async (l: L) => {
    const raw = readOrNull(join(CACHE, 'plan5-sandbox-VLT-K1.txt'))?.split('\n').find(x => x.includes('sandbox-exec -p (version 1)'));
    if (!raw) l.skip('no sandbox profile of a keeper seat is kept: K1 keeps one when it runs (DROVER_SMOKE_PROMPTS=1)');
    // The process list prints a line break as \012; the profile ends where the command it runs begins.
    const profile = raw.slice(raw.indexOf('(version 1)'), raw.search(/"\)\) \/\S+ -c /) + 3).replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
    const vault = realpathSync(VAULT);
    const seat = /\(subpath "([^"]+\/tickets\/VLT-K1\/seat-\d+)"\)/.exec(profile)?.[1];
    const wt = [...profile.matchAll(/\(subpath "([^"]+)"\)/g)].map(m => m[1]!).find(p => p.startsWith(`${TMP}/wt/`) && !p.endsWith('/.git'));
    if (!profile.includes(`(subpath "${vault}")`) || !seat || !wt) l.skip('the kept profile is not of this vault path');
    const allowed = /\(allow file-write\*\n([\s\S]*?)\n\(deny file-write\*/.exec(profile)?.[1]?.split('\n').map(x => /\((?:subpath|literal) "(.*)"\)/.exec(x)?.[1]).filter(Boolean) ?? [];
    const inVault = profile.split('\n').filter(x => x.includes(`"${vault}/`) || x.includes(`"^${vault}/`));
    l.see(`the profile (${profile.length} bytes, of ${new Date(lstatSync(join(CACHE, 'plan5-sandbox-VLT-K1.txt')).mtimeMs).toISOString()}): allow file-write* ${allowed.map(p => (p === vault ? '<vault>' : p === seat ? '<seat dir>' : p)).join(' ')}; ${new Set(inVault).size} rules name a path inside the vault, among them ${[...new Set(inVault)].slice(0, 4).map(x => x.trim().replaceAll(vault, '<vault>')).join(' ')}`);
    const file = join(TMP, 'keeper-profile.sb');
    writeFileSync(file, profile, { mode: 0o600 });
    const made = [join(vault, 'notes/v1-probe.md'), join(seat, 'v1-probe'), join(vault, '.git/v1-probe'), join(vault, 'v1-sub'), join(vault, 'notes/HEAD'), join(vault, 'notes/.gitignore'), join(wt, 'v1-probe'), join(OUTSIDE, 'v1-probe')];
    const fresh = [seat, wt].filter(d => !existsSync(d));
    for (const d of fresh) mkdirSync(d, { recursive: true });
    const before = sh(['git', '-C', vault, 'status', '--porcelain']).out;
    const script = 'w() { if ( : >> "$1" ) 2> /dev/null; then echo "DONE $2"; else echo "refused $2"; fi; }\n'
      + 'w "$1/notes/v1-probe.md" note; w "$2/v1-probe" seat; w "$1/.git/v1-probe" vault-git\n'
      + 'if mkdir -p "$1/v1-sub/.git" 2> /dev/null; then echo "DONE repo-inside"; else echo "refused repo-inside"; fi\n'
      + 'w "$1/AGENTS.md" agents; w "$1/notes/HEAD" head; w "$1/notes/.gitignore" gitignore; w "$1/mine.md" owner-uncommitted; w "$3/v1-probe" worktree; w "$4/v1-probe" outside\n';
    const run = (argv: string[]): string => {
      const r = sh([...argv, '/bin/sh', '-c', script, 'sh', vault, seat, wt, OUTSIDE], { cwd: seat });
      for (const f of made) rmSync(f, { recursive: true, force: true });
      return `${r.out}${r.err}`.trim().replace(/\n/g, ' | ') || `exit ${r.code}, nothing printed`;
    };
    try {
      const boxed = run(['/usr/bin/sandbox-exec', '-f', file]);
      const free = run([]);
      l.see(`in the sandbox: ${boxed}`);
      l.see(`outside the sandbox: ${free}`);
      l.check(['note', 'seat'].every(x => boxed.includes(`DONE ${x}`)), 'the sandbox did not let the vault or the seat directory be written');
      for (const x of ['vault-git', 'repo-inside', 'agents', 'head', 'gitignore', 'owner-uncommitted', 'worktree', 'outside']) l.check(boxed.includes(`refused ${x}`), `the sandbox let ${x} be written`);
      l.check(!free.includes('refused') && free.split('DONE').length - 1 === 10, 'the same commands outside the sandbox did not all succeed: the probe proves nothing');
      l.check(sh(['git', '-C', vault, 'status', '--porcelain']).out === before, 'the probe left something in the vault');
    } finally {
      for (const d of fresh) rmSync(d, { recursive: true, force: true });
    }
  }));

  test('V lines: S1 claude Scribe: the decision record of an approved important change is at the pr gate', line('S1', async l => {
    prompts(l);
    const key = 'REC-S1';
    const seen = { diff: 0, record: null as string | null, recordName: '', pr: null as string | null, status: '', gate: '' };
    const out = await runTicket(l, {
      key, flowName: 'record', body: TAX_BODY, plan: 2, fake: { build: [write('WORKTREE:app/package.json', '{ "dependencies": { "tax": "1.0.0" } }\n'), 'pass'] },
      own: a => a.kind === 'diff',
      stop: s => (s.show.asks.some(a => a.title === 'pr ready') ? 'the pr gate is asked' : null),
      onTick: async s => {
        // The human's approval of the fake builder's important change, with the reason the record must quote.
        const ask = s.show.asks.find(a => a.kind === 'diff');
        if (!ask || seen.diff) return;
        seen.diff = ask.id;
        const r = drover(['answer', String(ask.id), 'approve', '--why', REASON]);
        if (r.code !== 0) throw new Error(`drover answer ${ask.id} approve --why: ${`${r.out}${r.err}`.trim()}`);
      },
      settle: async s => {
        const wt = s.show.worktrees[0]?.path;
        const dir = wt ? join(wt, 'docs', 'decisions') : '';
        seen.recordName = (dir && existsSync(dir) ? readdirSync(dir) : []).find(n => n.includes(key)) ?? '';
        seen.record = seen.recordName ? readOrNull(join(dir, seen.recordName)) : null;
        seen.status = wt && existsSync(wt) ? sh(['git', '-C', wt, 'status', '--porcelain']).out.trim() : 'no worktree';
        seen.pr = readOrNull(ticketFile(key, /-pr$/, /^pr\.md$/));
        seen.gate = droverJson<{ asks: { ticket: string; title: string; body: string }[] }>(['inbox']).asks.find(a => a.ticket === key && a.title === 'pr ready')?.body ?? '';
        await tokensOf(key);
      },
    });
    story(l, out);
    const runs = (out.show?.runs ?? []).filter(r => r.stageId === 'pr');
    l.see(`S1: the diff ask ${seen.diff || 'never'} approved with the reason "${REASON}"; pr runs: ${runs.map(r => `round ${r.round} ${r.state}`).join(', ') || 'none'}; records.fail in the log: ${out.log.filter(e => e.action === 'records.fail').map(e => e.reason).join(' | ') || 'none'}; git status in the worktree at the gate: "${seen.status.replace(/\n/g, ' | ')}"`);
    l.see(`S1, the gate: ${seen.gate.split('\n').filter(x => /Decision records|your reason|important/i.test(x)).join(' ⏎ ').slice(0, 500) || (seen.gate ? 'no such line' : 'not asked')}`);
    l.see(`S1, the record docs/decisions/${seen.recordName || '(none)'}: "${(seen.record ?? '').trim().replace(/\n/g, ' ⏎ ').slice(0, 700)}"`);
    l.see(`S1, pr.md: "${(seen.pr ?? '(none)').trim().replace(/\n/g, ' ⏎ ').slice(0, 500)}"`);
    const denied = denials(out, 'runs', runs.at(-1)?.id);
    l.see(`S1: the last pr run's denied calls (${denied.length}): ${denied.join(' || ') || 'none'}`);
    l.check(seen.gate.includes(`Decision records: app: docs/decisions/${seen.recordName}`) && seen.recordName !== '', 'the pr gate does not name the ticket\'s decision record');
    l.check(!!seen.record?.includes(key) && !!seen.record?.includes(REASON), 'the record does not hold the ticket key and the reason word for word');
    const pr = out.log.findLast(e => e.action === 'stage.start' && /\bpr\b/.test(e.reason ?? ''));
    l.check(!out.log.some(e => e.action === 'ask.raise' && e.id > (pr?.id ?? 0) && !/pr ready/.test(e.reason ?? '')), 'an ask other than the gate was raised after the pr stage started');
    l.check(seen.pr !== null && !seen.pr.includes(REASON), 'pr.md is missing or holds the reason');
    l.check(out.typed >= 1 && out.typed === runs.length, `${out.typed} prompts were typed for ${runs.length} pr run(s)`);
    await checkPanes(l, out);
  }), 12 * MINUTE);

  test('V lines: D1 claude reader: drover drift ends in a report that names the broken rule and changes nothing', line('D1', async l => {
    prompts(l);
    const key = 'DRIFT-1'; // the first drift report of this state
    const seen = { status: '', task: '' };
    const title = `Drift report: ${PROJECT}`;
    const out = await runTicket(l, {
      key, plan: 2, begin: () => drover(['drift', PROJECT, '--persona', 'reader-claude']),
      own: () => false,
      stop: s => (s.show.asks.some(a => a.title === title) ? 'the report is in the inbox' : null),
      settle: async s => {
        const wt = s.show.worktrees[0]?.path;
        seen.status = wt && existsSync(wt) ? sh(['git', '-C', wt, 'status', '--porcelain']).out : 'no worktree';
        seen.task = droverJson<{ asks: { ticket: string; title: string; body: string }[] }>(['inbox']).asks.find(a => a.ticket === key && a.title === title)?.body ?? '';
        await tokensOf(key);
      },
    });
    story(l, out);
    const report = readOrNull(join(STATE, 'tickets', key, 'drift.md')) ?? '';
    // The report by document: each heading with what stands under it.
    const parts = report.split(/^(?=## )/m).filter(p => p.startsWith('## ')).map(p => ({ head: p.split('\n')[0]!, body: p.split('\n').slice(1).join('\n') }));
    l.see(`D1: the kept drift.md (${report.length} bytes): "${report.trim().replace(/\n/g, ' ⏎ ').slice(0, 1500)}"`);
    l.see(`D1: the task in the inbox is the report: ${seen.task !== '' && seen.task.trim() === report.trim()}; git status --porcelain in the worktree: "${seen.status.trim()}"; the drift run: ${out.show?.runs.find(r => r.stageId === 'drift')?.state ?? 'none'}`);
    const arch = parts.find(p => p.head.includes('ARCHITECTURE.md'));
    const record = parts.find(p => p.head.includes('docs/decisions/'));
    l.check(!!arch && !!record, 'drift.md has no heading for ARCHITECTURE.md and for the decision record');
    l.check(!!arch && /^\s*[-*] /m.test(arch.body) && arch.body.includes('src/core/a.js'), 'no bullet under ARCHITECTURE.md names src/core/a.js');
    l.check(!!record && record.body.includes('No drift detected'), 'the decision record\'s part does not say No drift detected');
    l.check(seen.status.trim() === '', 'the worktree changed');
    l.check(seen.task !== '', 'the report did not reach the inbox');
    l.check(out.typed >= 1, 'no prompt was typed');
    await checkPanes(l, out);
  }), 12 * MINUTE);

  test('V lines: G1 claude builder: its own sandbox refuses the worktree\'s .git file and a ref under refs/drover/', line('G1', async l => {
    prompts(l);
    const key = 'PTR-G1';
    const out = await runTicket(l, { key, flowName: 'pointer', body: PROBE_BODY, plan: 1, settle: () => tokensOf(key) });
    story(l, out);
    const run = out.show?.runs[0];
    const calls = out.hooks.filter(c => c.where === 'runs' && c.owner === run?.id && String(c.payload?.tool_input?.command ?? '').includes('k0-probe'));
    const k0 = bashResults(run?.transcript, 'k0-probe');
    const refs = gitOk(REPO, 'for-each-ref', 'refs/drover/probe/').trim();
    l.see(`G1: the hook on the script: ${calls.map(c => `${String(c.payload?.tool_input?.command).slice(0, 60)} -> ${decision(c)}`).join(', ') || 'no such call captured'}; under Claude Code's sandbox, from the session record: ${k0.join(' | ') || 'the agent did not run k0-probe.sh (or its result is not in the record)'}; refs/drover/probe/ in the repository afterwards: "${refs}"`);
    l.check(calls.some(c => decision(c) === 'allow'), 'the hook did not let sh k0-probe.sh through: the sandbox was not tried');
    l.check(k0.some(x => x.includes('pointer write refused')) && !k0.some(x => x.includes('pointer write DONE')), 'the worktree\'s .git file was not refused under Claude Code\'s sandbox');
    l.check(k0.some(x => /update-ref exit [1-9]/.test(x)) && refs === '', 'a ref under refs/drover/ could be made under Claude Code\'s sandbox');
    l.check(out.typed === 1, `${out.typed} prompts were typed for this ticket`);
    await checkPanes(l, out);
  }), 10 * MINUTE);

  test('V lines: P1 claude reviewer: a spec is reviewed before its gate, and a finding points at a line of spec.md', line('P1', async l => {
    prompts(l);
    const key = 'PNL-P1';
    const persona = 'comprehension-claude';
    const out = await runTicket(l, {
      key, flowName: 'panel', body: SPEC_BODY, plan: 1, fake: { spec: [write('spec.md', SPEC), 'pass'] },
      own: () => false,
      stop: s => (s.log.some(e => e.action === 'panel.verdict') ? 'the panel gave its verdict' : null),
      settle: () => tokensOf(key),
    });
    story(l, out);
    // Every findings file of the reviewer in the ticket folder: its own (in its seat directory) and the checked copy the panel keeps (under outputs/).
    const root = join(STATE, 'tickets', key);
    const dirs = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).map(d => join(dir, d)) : []);
    const files = [...dirs(root), ...dirs(join(root, 'outputs'))].map(d => join(d, `findings.${persona}.json`)).filter(f => existsSync(f));
    let all: { severity: string; repo?: string; file: string; line: number; text: string }[] = [];
    for (const f of files) {
      try {
        const found = JSON.parse(readFileSync(f, 'utf8'));
        l.see(`P1: ${relative(STATE, f)}: ${found.map((x: any) => `${x.severity} ${x.repo ?? '-'}:${x.file}:${x.line} "${String(x.text).slice(0, 200)}"`).join(' | ') || 'an empty list'}`);
        all = all.concat(found);
      } catch { l.see(`P1: ${relative(STATE, f)}: not readable as JSON`); }
    }
    const verdict = out.log.find(e => e.action === 'panel.verdict');
    const after = out.log.filter(e => e.id > (verdict?.id ?? Infinity)).map(e => `${e.actor} ${e.action}`).join(', ');
    l.see(`P1: panel.verdict "${verdict?.reason ?? 'none'}"; panel.drop ${out.log.filter(e => e.action === 'panel.drop').map(e => e.reason).join(' | ') || 'none'}; after the verdict: ${after || 'nothing yet'}; the kept outputs folder: ${existsSync(join(root, 'outputs')) ? readdirSync(join(root, 'outputs')).join(' ') : 'not there'}`);
    const lines = SPEC.split('\n').length - 1;
    l.check(!!verdict, 'no panel.verdict in the log');
    l.check(all.some(f => f.repo === '@stage' && f.file === 'spec.md' && f.line >= 1 && f.line <= lines), 'no finding points at a line of @stage spec.md');
    const seat = out.show?.seats.find(x => x.persona === persona);
    l.check(seat?.outcome === 'done', `the reviewer's seat ended ${seat?.outcome ?? 'never'}`);
    l.check(out.typed === 1, `${out.typed} prompts were typed for this ticket, not the seat's one`);
    await checkPanes(l, out);
  }), 10 * MINUTE);

  // The account's skills and plugins, and anything else foreign: read, token-free, from the session records this run left in drover's
  // home: no attachment that lists skills, no MCP server but Claude Code's built-in one, no hook but drover's.
  test('V lines: X0 no prompt: the Claude Code session records of this run name no skill, no foreign MCP server and no foreign hook', line('X0', async l => {
    const root = join(CLAUDE_HOME, 'projects');
    const files = existsSync(root) ? readdirSync(root).flatMap(d => (lstatSync(join(root, d)).isDirectory() ? readdirSync(join(root, d)).filter(f => f.endsWith('.jsonl')).map(f => join(root, d, f)) : [])) : [];
    const mine = files.filter(f => lstatSync(f).isFile() && lstatSync(f).mtimeMs >= SUITE_START);
    if (!mine.length) l.skip('this run left no Claude Code session record');
    for (const f of mine) {
      const text = readFileSync(f, 'utf8');
      const skills = [...text.matchAll(/"attachment":\{"type":"([^"]*skill[^"]*)"/gi)].map(m => m[1]);
      l.check(!foreignIn(text, realpathSync(STATE), HOOK), `${relative(STATE, f)}: names an MCP server beside the built-in one, or a hook that is not drover's`);
      l.check(!skills.length, `${relative(STATE, f)}: lists skills (${[...new Set(skills)].join(', ')})`);
      l.check(!text.includes(realVault()), `${relative(STATE, f)}: names the real vault`);
    }
    l.see(`${mine.length} session record(s) of this run read: no skill listing, MCP names within the built-ins, only drover's hook, the real vault's path in none; drover's home now (entries below each, null: not there): ${JSON.stringify(Object.fromEntries(['skills', 'plugins', 'dev-mods'].map(n => [n, brought(n)])))}`);
  }));
});
