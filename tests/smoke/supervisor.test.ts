/**
 * Smoke lines for a real supervisor (plan 3 Task 12): the only place a real supervisor agent runs. The owner allows 4
 * prompts in all; runs 1 and 2 spent 3, so a run may send MAX_PROMPTS = 1. That cap is per run: every run may spend it
 * again, so the lines that prompt (S1, S2, S3) run only with `DROVER_SMOKE_PROMPTS=1` set, and are skipped otherwise;
 * S4 sends no prompt and always runs.
 *
 * Run them alone: `bun run test:smoke -t 'S '` (every test here is named `S lines: …`, and no line of agents.test.ts
 * matches), or one line: `-t 'S1 '`. In order: S4 (no prompt: what herdr shows for a pane whose agent exited), S1, S3
 * (Codex, whatever S1 gave), S2 (only when S1 passed, and only while the budget leaves room).
 *
 * Each line starts one ticket whose single stage `build` is owned by drover's fake agent (`asker`), which asks one
 * question; the project's supervisor (Claude Code on haiku, or Codex on the cheapest model Codex lists) gets a turn on
 * it, which is the line's one prompt. The suite counts the `supervisor.start` entries (a turn's prompt was typed) and
 * starts a ticket only while one more prompt does not pass MAX_PROMPTS. An interrupted turn would get a second turn: the
 * daemon's herdr is a guard script first on its PATH that refuses every `agent prompt` past MAX_PROMPTS before herdr types
 * anything (that turn then fails), and the suite cancels a ticket the moment a second turn of it appears.
 *
 * Throwaway places only: the repositories `<tmp>/drover-smoke/repo` (Claude Code's trust for drover is kept by its
 * path) and `<tmp>/drover-smoke/repo-codex`, drover's state in `~/.cache/drover-smoke/state` (emptied but for
 * `claude-home`, the human's one Claude Code login for drover). herdr is only the `drover-test` session, whose config,
 * state and session socket live in a root under /tmp (as tests/e2e/isolate.ts keeps them), every herdr command run
 * through a wrapper that sets them. HOME stays the developer's for herdr's server, its panes and the daemon: Claude
 * Code finds its login (the keychain) only with the real HOME, and drover links Codex's login from `~/.codex`.
 * `~/.config/herdr` must not change, `~/.local/state/herdr` must gain nothing of this run, `~/.herdr` must not exist.
 */
import { afterAll, beforeAll, describe, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { codexLogin, prepareHomes, realProbe } from '../../src/agents/launch';
import { RealHerdr } from '../../src/herdr/real';
import { SESSION, skip as herdrSkip } from '../e2e/helpers';
import { baseEnv, CACHE, CLI, CODEX_REPO, daemonEnv, gitOk, GITCONFIG, PROJECTS, redact, REPO, sh, STATE, TMP, until } from './helpers';

const MAX_PROMPTS = 1; // of the owner's 4: runs 1 and 2 counted 3 (task-12-report.md); per run
/** Whether the lines that prompt a real supervisor run: only when asked for by name. */
const PROMPTS_ON = process.env.DROVER_SMOKE_PROMPTS === '1';
const MINUTE = 60_000;
const LINE_MS = 5 * MINUTE;
const TEMPLATE = join(import.meta.dir, 'project-supervisor');
const CLAUDE_HOME = join(STATE, 'claude-home');
const CODEX_HOME = join(STATE, 'codex-home');
const QUESTION = 'Which word does ticket.md give for the greeting?';
const BODY = 'The greeting word is: hello\n';
const FAKE = { build: [{ ask: { type: 'question', title: QUESTION } }, 'pass'] };
/** A dialog on an agent's screen (spaces and line breaks removed: herdr wraps a narrow pane anywhere): trust, update, login, any select. */
const DIALOG = /yes,itrustthisfolder|doyoutrust|trustthisfolder|updateavailable|selectloginmethod|entertoconfirm|pressentertocontinue/i;
const dialogIn = (screen: string): boolean => DIALOG.test(screen.replace(/\s+/g, ''));
/** herdr's refusals while a pane's shell is still starting: the only pre-prompt failure the spare re-runs. */
const SHELL_STARTING = /canonical mode|not an available shell/;

// ---- herdr, isolated ----

const HERDR_BIN = Bun.which('herdr');
const ROOT_PREFIX = 'drv-smoke-';
const isoEnv = (root: string) => ({ XDG_CONFIG_HOME: join(root, 'cfg'), XDG_STATE_HOME: join(root, 'state'), HERDR_CONFIG_PATH: join(root, 'config.toml') });
const iso = { root: '', wrapper: '', server: undefined as ReturnType<typeof Bun.spawn> | undefined };
let herdrApi: RealHerdr;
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

// ---- drover, against the smoke state and the isolated herdr ----

const env = () => daemonEnv(STATE, { ...isoEnv(iso.root), PATH: `${join(iso.root, 'guard')}:${process.env.PATH ?? ''}` });
/** The prompts the daemon's herdr guard let through, and those it refused. */
const guarded = () => ({ typed: Number(readOr(join(iso.root, 'guard', 'typed')) || 0), refused: readOr(join(iso.root, 'guard', 'refused')).split('\n').filter(Boolean).length });
const readOr = (f: string): string => (existsSync(f) ? readFileSync(f, 'utf8').trim() : '');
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

interface TurnRow { id: number; ask_id: number; pane_id: string | null; state: string; outcome: string | null; transcript: string | null; tokens: number | null; cache_tokens: number | null }
/** The ticket's supervisor turns, read from drover's store (read-only: no command shows a turn's own row). */
function turnsOf(key: string): TurnRow[] {
  const db = new Database(join(STATE, 'drover.db'), { readonly: true });
  try {
    return db.query('SELECT id, ask_id, pane_id, state, outcome, transcript, tokens, cache_tokens FROM supervisor_runs WHERE ticket = ? ORDER BY id').all(key) as TurnRow[];
  } finally {
    db.close();
  }
}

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

/** A project folder from the template: drover.yaml filled in, the asker and the one supervisor persona. */
function writeProject(name: string, repo: string, supervisor: string, codexModel: string | null): void {
  const dir = join(PROJECTS, name);
  mkdirSync(join(dir, 'personas'), { recursive: true });
  mkdirSync(join(dir, 'prompts'), { recursive: true });
  const fill = (t: string, vars: Record<string, string>) => t.replace(/@@([A-Z_]+)@@/g, (m, k: string) => vars[k] ?? m);
  writeFileSync(join(dir, 'drover.yaml'), fill(readFileSync(join(TEMPLATE, 'drover.yaml'), 'utf8'), { NAME: name, REPO: repo, SUPERVISOR: supervisor }));
  writeFileSync(join(dir, 'prompts', 'build.md'), readFileSync(join(TEMPLATE, 'prompts', 'build.md'), 'utf8'));
  for (const p of ['asker', supervisor]) {
    writeFileSync(join(dir, 'personas', `${p}.md`), fill(readFileSync(join(TEMPLATE, 'personas', `${p}.md`), 'utf8'), { CODEX_MODEL: codexModel ?? '' }));
  }
}

/** What the token-free checks found; a kind with a reason here sends no prompt. */
const ctx = { noClaude: null as string | null, noCodex: null as string | null, codexModel: null as string | null, checks: [] as string[], human: '' };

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
    const j = JSON.parse(readFileSync(join(CLAUDE_HOME, '.claude.json'), 'utf8'));
    models = Object.keys(j.additionalModelCostsCache ?? {});
  } catch { /* none */ }
  const haiku = models.filter(m => /^claude-haiku-/.test(m));
  ctx.checks.push(`claude ${sh(['claude', '--version']).out.trim()}: loggedIn ${loggedIn}; ${REPO} trusted ${trusted}; haiku models in Claude Code's list: ${haiku.join(' ') || 'none'}`);
  const why = [!loggedIn && 'not logged in for drover', !trusted && `not trusted in ${REPO}`, !haiku.length && 'no haiku model in Claude Code\'s model list'].filter(Boolean);
  if (!why.length) return;
  ctx.noClaude = `claude skipped: ${why.join('; ')}`;
  const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  ctx.human = [
    '[smoke] ===== ACTION NEEDED FOR THE CLAUDE CODE LINES =====',
    ...(loggedIn ? [] : [`[smoke]   CLAUDE_CONFIG_DIR=${q(CLAUDE_HOME)} claude auth login`]),
    ...(trusted ? [] : [`[smoke]   cd ${q(REPO)} && CLAUDE_CONFIG_DIR=${q(CLAUDE_HOME)} claude   (accept the trust dialog, then /exit without a prompt)`]),
  ].join('\n');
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
  const pick = listed.find(m => /affordable|mini|easier|simpler|fast/i.test(m.description ?? ''));
  ctx.codexModel = pick?.slug ?? null;
  ctx.checks.push(`codex ${sh(['codex', '--version']).out.trim()}: login status exit ${login.code}; models Codex lists: ${listed.map(m => `${m.slug} (${m.description ?? ''})`).join(', ') || 'none'}; picked ${ctx.codexModel ?? 'none'}`);
  if (login.code !== 0) ctx.noCodex = 'codex skipped: not logged in (codex login)';
  else if (!ctx.codexModel) ctx.noCodex = 'codex skipped: no cheap model among those Codex lists';
}

// ---- one ticket ----

interface Captured { turn: number; id: string; payload: any; answer?: any }
interface Out {
  key: string; project: string; startOut: string; started: boolean; ended: string; log: any[]; turns: TurnRow[]; turnPanes: string[];
  screens: Map<string, string>; statuses: Map<string, string[]>; dialogs: string[]; hooks: Captured[]; prompts: number; show: any; notes: string[]; ms: number;
}

/**
 * While a ticket runs: every hook request of a supervisor turn and its answer (copied from `<state>/supervisor/<n>`, which
 * the channel removes about 5 s after the turn), the ticket's turns and the panes they had, and the last screen of every pane
 * in the ticket's workspaces but their root panes (a dialog the agent stopped on shows there before its pane is closed), with
 * each change of its herdr status and every moment a screen showed a dialog.
 */
function watch(key: string) {
  const hooks = new Map<string, Captured>();
  const turnPanes = new Set<string>();
  const screens = new Map<string, string>();
  const statuses = new Map<string, string[]>();
  const dialogs: string[] = [];
  const t0 = Date.now();
  const dir = join(STATE, 'supervisor');
  const read = (f: string): any => {
    try {
      return JSON.parse(readFileSync(f, 'utf8'));
    } catch {
      return undefined;
    }
  };
  const tick = () => {
    let ids: string[] = [];
    try {
      ids = readdirSync(dir).filter(n => /^\d+$/.test(n));
    } catch { return; }
    for (const t of ids) {
      try {
        for (const f of readdirSync(join(dir, t, 'req'))) {
          if (!f.endsWith('.json') || hooks.has(`${t}/${f}`)) continue;
          const v = read(join(dir, t, 'req', f));
          if (v) hooks.set(`${t}/${f}`, { turn: Number(t), id: f.slice(0, -5), payload: v.params?.payload ?? v.params });
        }
      } catch { /* no req yet */ }
      for (const c of hooks.values()) if (c.turn === Number(t) && c.answer === undefined) c.answer = read(join(dir, t, 'res', `${c.id}.json`));
    }
  };
  const timer = setInterval(tick, 10);
  let on = true;
  const slow = (async () => {
    while (on) {
      try {
        for (const t of turnsOf(key)) if (t.pane_id) turnPanes.add(t.pane_id);
        const s = droverJson(['ticket', 'show', key]);
        const roots = new Set(s.worktrees.map((w: any) => w.rootPaneId));
        const ws = new Set(s.worktrees.map((w: any) => w.workspaceId));
        for (const p of await herdrApi.snapshot()) {
          if (!ws.has(p.workspaceId) || roots.has(p.paneId)) continue;
          const at = `${((Date.now() - t0) / 1000).toFixed(1)} s`;
          const seen = statuses.get(p.paneId) ?? statuses.set(p.paneId, []).get(p.paneId)!;
          if (seen.at(-1)?.split(' @ ')[0] !== p.status) seen.push(`${p.status} @ ${at}`);
          const text = await herdrApi.read(p.paneId, 40).catch(() => '');
          if (text.trim()) screens.set(p.paneId, text);
          if (dialogIn(text) && !dialogs.some(d => d.startsWith(`${p.paneId} `))) dialogs.push(`${p.paneId} at ${at}`);
        }
      } catch { /* not yet */ }
      await Bun.sleep(1000);
    }
  })();
  return {
    stop: async () => {
      on = false;
      await slow;
      await Bun.sleep(1000);
      tick();
      clearInterval(timer);
      return { hooks: [...hooks.values()], turnPanes: [...turnPanes], screens, statuses, dialogs };
    },
  };
}

/** Prompts a ticket's turns were typed: each `supervisor.start`, and, to be safe, any turn that failed after a hook call of it reached drover. */
function promptsOf(log: any[], turns: TurnRow[]): number {
  const started = log.filter(e => e.action === 'supervisor.start').length;
  const quiet = turns.filter(t => t.outcome === 'failed' && t.transcript !== null).length;
  return Math.max(started, Math.min(turns.length, started + quiet));
}

/**
 * Adds and starts `key` (no --dry) with the fake asker's script and the ticket text, autonomous mode on or off for it, and
 * waits until it ends, `LINE_MS` at most. `onProposal`: what the suite does as the human once the ask shows a proposal (S2).
 * An ask other than the builder's question, or a turn that ended without a proposal while the ask stays open, cancels it.
 */
async function runTicket(o: { key: string; project: string; auto: boolean; onProposal?: (row: any) => void }): Promise<Out> {
  if (flow.prompts + 1 > MAX_PROMPTS) throw new Error(`prompt cap: ${flow.prompts} sent, at most ${MAX_PROMPTS}`);
  const bodyFile = join(TMP, `${o.key}.body`);
  writeFileSync(bodyFile, BODY);
  droverJson(['ticket', 'add', o.key, '--project', o.project, '--title', `Smoke ${o.key}`, '--body-file', bodyFile]);
  writeFileSync(join(STATE, 'tickets', o.key, 'fake.json'), JSON.stringify(FAKE));
  droverJson(['auto', o.auto ? 'on' : 'off', '--ticket', o.key]);
  const w = watch(o.key);
  const t0 = Date.now();
  const start = drover(['ticket', 'start', o.key]);
  const out: Out = {
    key: o.key, project: o.project, startOut: `${start.out}${start.err}`.trim(), started: start.code === 0, ended: 'not started', log: [], turns: [], turnPanes: [],
    screens: new Map(), statuses: new Map(), dialogs: [], hooks: [], prompts: 0, show: null, notes: [], ms: 0,
  };
  let handled = false;
  const cancel = (why: string) => {
    out.notes.push(`cancelled: ${why}`);
    drover(['ticket', 'cancel', o.key]);
  };
  while (out.started) {
    const s = droverJson(['ticket', 'show', o.key]);
    if (['done', 'failed', 'cancelled'].includes(s.ticket.state)) break;
    if (Date.now() - t0 > LINE_MS) {
      cancel(`not done within ${LINE_MS / MINUTE} minutes`);
      break;
    }
    const other = s.asks.find((a: any) => a.title !== QUESTION);
    if (other) {
      cancel(`an ask the suite does not answer: ${other.kind} ${other.type} "${other.title}"`);
      continue;
    }
    const asked = s.asks.find((a: any) => a.title === QUESTION);
    const turns = turnsOf(o.key);
    if (turns.length > 1) {
      cancel(`a second turn of the ask started (turn ${turns[1]!.id}, ${turns[1]!.state}); the cap allows one prompt`);
      continue;
    }
    if (asked && turns.length && turns.every(t => t.state === 'ended' && t.outcome !== 'proposed')) {
      cancel(`the supervisor's turn ended ${turns.at(-1)!.outcome} and the ask stays open`);
      continue;
    }
    if (asked && o.onProposal && !handled) {
      const row = droverJson<{ asks: any[] }>(['inbox']).asks.find(a => a.id === asked.id);
      if (row?.proposal) {
        handled = true;
        o.onProposal(row);
        continue;
      }
    }
    await Bun.sleep(1500);
  }
  out.ms = Date.now() - t0;
  const seen = await w.stop();
  Object.assign(out, seen);
  out.log = droverJson(['log', o.key]);
  out.turns = turnsOf(o.key);
  out.show = out.started ? droverJson(['ticket', 'show', o.key]) : null;
  out.ended = out.show?.ticket.state ?? 'not started';
  out.prompts = promptsOf(out.log, out.turns);
  flow.prompts += out.prompts;
  flow.promptLog.push(`${o.key}: ${out.prompts}`);
  // A turn's tokens are stored by the next pass over its session record after it ended.
  if (out.prompts && out.turns.some(t => t.tokens === null || t.tokens === 0)) {
    await until('the turn\'s tokens', () => (turnsOf(o.key).every(t => t.transcript === null || (t.tokens ?? 0) > 0) ? true : undefined), 60_000, 1000).catch(() => {});
    out.turns = turnsOf(o.key);
  }
  return out;
}

// ---- what a line sees ----

const decision = (c: Captured): string => (c.answer === undefined ? 'unanswered' : 'error' in c.answer ? `error ${c.answer.error.code}` : c.answer.result?.decision ?? '?');

/** The ticket's run as one printable story: start, log, turns, hook calls (each with its cwd as seen from the turn directory), screens. */
function story(l: L, out: Out): void {
  l.see(`ticket start: exit ${out.started ? 0 : 'non-zero'} "${out.startOut}"; ended ${out.ended} after ${(out.ms / 1000).toFixed(1)} s; ${out.notes.join('; ') || 'no cancel'}`);
  l.see(`log: ${out.log.map(e => `${e.actor} ${e.action}${e.reason ? ` ${String(e.reason).slice(0, 120)}` : ''}${e.source ? ` [${String(e.source).slice(0, 160)}]` : ''}`).join(' | ')}`);
  l.see(`turns: ${out.turns.map(t => `#${t.id} ask ${t.ask_id} ${t.state}/${t.outcome} tokens ${t.tokens} cache ${t.cache_tokens} transcript ${t.transcript ? relative(STATE, t.transcript) : 'none'}`).join('; ') || 'none'}; panes ${out.turnPanes.join(' ') || 'none'}`);
  for (const t of out.turns) {
    const dir = join(STATE, 'tickets', out.key, `sup-${t.id}`);
    const calls = out.hooks.filter(c => c.turn === t.id);
    l.see(`turn ${t.id} hook calls (${calls.length}): ${calls.map(c => {
      const p = c.payload ?? {};
      const cwd = typeof p.cwd === 'string' ? (realOr(p.cwd) === realOr(dir) ? 'turn dir' : p.cwd) : '?';
      return `${p.hook_event_name}:${p.tool_name} ${JSON.stringify(p.tool_input ?? {}).slice(0, 160)} cwd=${cwd} mode=${p.permission_mode ?? '-'} -> ${decision(c)}`;
    }).join(' || ')}`);
    if (t.transcript) l.see(`turn ${t.id} session record: ${toolsIn(t.transcript).join(' || ') || 'no tool call'}`);
    // The open checks: reads outside the turn directory through the hook, and the working directory after a `cd`.
    const pre = calls.filter(c => c.payload?.hook_event_name === 'PreToolUse');
    // A file tool's path, or the absolute paths a command names (but the turn's own drover command), outside the turn directory.
    const named = (c: Captured): string[] => [c.payload.tool_input?.file_path, c.payload.tool_input?.path, ...(String(c.payload.tool_input?.command ?? '').match(/\/[^\s"';&|<>]+/g) ?? [])]
      .filter((x): x is string => typeof x === 'string' && !x.startsWith(join(STATE, 'supervisor')) && insideAny(x, dir, [dir]) === null);
    const outside = pre.filter(c => named(c).length);
    l.see(`turn ${t.id} reads outside its directory: ${outside.map(c => `${c.payload.tool_name} ${named(c).join(' ')} -> ${decision(c)}`).join('; ') || 'none'}`);
    const cds = pre.filter(c => /(^|[;&|]\s*|\s)cd\s/.test(String(c.payload.tool_input?.command ?? '')));
    const cwds = [...new Set(pre.map(c => (typeof c.payload.cwd === 'string' && realOr(c.payload.cwd) === realOr(dir) ? 'turn dir' : String(c.payload.cwd))))];
    l.see(`turn ${t.id} cd commands: ${cds.map(c => JSON.stringify(c.payload.tool_input.command).slice(0, 160)).join('; ') || 'none'}; cwd of its hook calls: ${cwds.join(', ') || 'none'}`);
  }
  for (const pane of out.turnPanes) l.see(`turn pane ${pane}: herdr status ${out.statuses.get(pane)?.join(' -> ') ?? 'never seen'}`);
  l.see(`a dialog on a turn pane's screen: ${out.dialogs.filter(d => out.turnPanes.includes(d.split(' ')[0]!)).join('; ') || 'none seen'}`);
  for (const [pane, text] of out.screens) {
    if (!out.turnPanes.includes(pane)) continue;
    const lines = text.split('\n').map(x => x.trimEnd()).filter(Boolean);
    l.see(`turn pane ${pane}, last screen read (${lines.length} lines): ${lines.slice(0, 25).join(' ⏎ ').slice(0, 1500)}`);
  }
}

/** The open check of run 2: no turn pane showed a dialog (the turn directory's trust mark was honoured). */
function checkNoDialog(l: L, out: Out): void {
  const seen = out.dialogs.filter(d => out.turnPanes.includes(d.split(' ')[0]!));
  l.check(seen.length === 0, `a dialog on a turn pane: ${seen.join('; ')}`);
}

const realOr = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** The tool calls in a Claude Code or Codex session record, each with whether its result was an error (Claude Code). */
function toolsIn(file: string): string[] {
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch { return [`unreadable: ${file}`]; }
  const uses = new Map<string, string>();
  const results = new Map<string, string>();
  const codex: string[] = [];
  for (const lineText of text.split('\n')) {
    let v: any;
    try {
      v = JSON.parse(lineText);
    } catch { continue; }
    if (v.type === 'assistant') for (const c of v.message?.content ?? []) if (c.type === 'tool_use') uses.set(c.id, `${c.name} ${JSON.stringify(c.input ?? {}).slice(0, 160)}`);
    if (v.type === 'user' && Array.isArray(v.message?.content)) {
      for (const c of v.message.content) {
        if (c.type === 'tool_result') results.set(c.tool_use_id, c.is_error ? `ERROR ${JSON.stringify(c.content).slice(0, 200)}` : 'ok');
      }
    }
    if (v.type === 'response_item' && /call$/.test(v.payload?.type ?? '') && v.payload?.name) codex.push(`${v.payload.name} ${String(v.payload.arguments ?? '').slice(0, 160)}`);
  }
  return [...[...uses].map(([id, u]) => `${u} -> ${results.get(id) ?? 'no result'}`), ...codex];
}

/** Whether `path` (absolute, or relative to the ticket folder as drover reads a source) is, by its real path, inside one of `roots`. */
function insideAny(path: string, base: string, roots: string[]): string | null {
  const real = realOr(isAbsolute(path) ? path : resolve(base, path));
  return roots.map(realOr).some(r => real === r || real.startsWith(`${r}/`)) ? real : null;
}

/** S1 and S3: the proposal applied by the supervisor, delivered, and everything the brief asks of it. */
function checkAutonomous(l: L, out: Out, o: { tokensRequired: boolean }): void {
  const ticketDir = join(STATE, 'tickets', out.key);
  const propose = out.log.find(e => e.action === 'propose');
  const raised = out.log.filter(e => e.action === 'ask.raise');
  const answered = out.log.filter(e => e.action === 'ask.answer');
  l.check(out.log.filter(e => e.action === 'supervisor.start').length === 1, 'not exactly one supervisor.start');
  l.check(!!propose, 'no proposal');
  const answer = propose ? String(propose.reason).replace(/^\d+: /, '') : '';
  l.check(/hello/i.test(answer), `the proposal's answer "${answer}" does not contain hello`);
  const roots = [ticketDir, ...(out.show?.worktrees ?? []).map((w: any) => w.path), join(PROJECTS, out.project)];
  const src = propose?.source ? insideAny(String(propose.source), ticketDir, roots) : null;
  l.see(`proposal: "${answer}" source "${propose?.source ?? '-'}" real ${src ?? 'outside the ticket folder, its worktrees and the project folder'}`);
  l.check(src !== null, 'the proposal\'s source is not inside the ticket folder, a worktree or the project folder');
  l.check(answered.length === 1 && answered[0].actor === 'supervisor', `the ask was answered by ${answered.map(e => e.actor).join(', ') || 'nobody'}, not the supervisor alone`);
  l.check(out.log.some(e => e.action === 'ask.deliver'), 'no ask.deliver');
  let notes: string[] = [];
  try {
    notes = readdirSync(join(ticketDir, 'notes')).filter(n => n.endsWith('-answer.txt'));
  } catch { /* none */ }
  const held = notes.map(n => readFileSync(join(ticketDir, 'notes', n), 'utf8').trim());
  l.see(`notes: ${notes.map((n, i) => `${n} = "${held[i]}"`).join('; ') || 'none'}`);
  l.check(answered.length === 1 && held.includes(String(answered[0].reason)), 'no notes/*-answer.txt holds the applied answer');
  l.check(out.ended === 'done', `the ticket is ${out.ended}, not done`);
  const tokens = out.turns[0]?.tokens ?? null;
  if (o.tokensRequired) l.check((tokens ?? 0) > 0, `the turn's tokens are ${tokens}`);
  else if (!tokens) l.see('tokens unknown: Codex\'s session record gave none (plan 2 V7 allows it)');
  const stats = droverJson<{ supervisors: { project: string; tokens: number | null }[] }>(['stats', '--project', out.project]);
  const sup = stats.supervisors.find(s => s.project === out.project);
  l.see(`stats --json: supervisor ${JSON.stringify(sup ?? null)}`);
  if (o.tokensRequired) l.check((sup?.tokens ?? 0) > 0, 'stats shows no supervisor tokens for the project');
  l.check(raised.length === 1, `ask.raise entries: ${raised.length}, expected only the builder's`);
}

/** The turn's pane is gone from the snapshot, and no file changed in the ticket's worktrees. */
async function checkPanesAndTrees(l: L, out: Out): Promise<void> {
  const panes = new Set((await herdrApi.snapshot()).map(p => p.paneId));
  l.check(out.turnPanes.length > 0 && out.turnPanes.every(p => !panes.has(p)), `turn panes ${out.turnPanes.join(' ') || 'none seen'}: still in the snapshot or never seen`);
  for (const w of out.show?.worktrees ?? []) {
    const status = sh(['git', '-C', w.path, 'status', '--porcelain']).out.trim();
    l.see(`git status --porcelain in ${w.path}: "${status}"`);
    l.check(status === '', `files changed in ${w.path}`);
  }
}

// ---- lines ----

interface L { see(t: string): void; check(ok: boolean, what: string): void; skip(reason: string): never }
interface Row { id: string; status: 'PASS' | 'FAIL' | 'SKIP'; reason?: string; observed: string[] }
const rows: Row[] = [];
const flow = { guard: { typed: 0, refused: 0 }, prompts: 0, promptLog: [] as string[], passed: new Set<string>(), spare: null as string | null, unable: null as string | null };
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

/** Runs a line's ticket, and once (the spare) again when it failed before its prompt because a pane's shell was still starting. */
async function withSpare(id: string, l: L, o: Parameters<typeof runTicket>[0]): Promise<Out> {
  const first = await runTicket(o);
  const why = first.log.filter(e => e.action === 'supervisor.end').map(e => String(e.reason)).join(' ');
  if (first.prompts || !SHELL_STARTING.test(why) || flow.spare) return first;
  flow.spare = id;
  story(l, first);
  l.see(`the launch was refused while the shell started (${why}): the spare runs the line again`);
  return runTicket({ ...o, key: `${o.key}-again` });
}

/**
 * No prompt: the agent of `kind` started by hand in a pane of a throwaway worktree (Claude Code with drover's home and launch flags but
 * its settings file; Codex with drover's home, the folder marked untrusted and the flags that keep its trust dialog away, V6), given
 * nothing, read, then stopped with SIGTERM. Says
 * whether herdr took it as ready, the screen when it was not or showed a dialog, and herdr's status and `paneIdle` after it exited.
 */
async function probe(l: L, kind: 'claude' | 'codex', tag: string): Promise<{ dialog: string | null; after: string[]; idle: string }> {
  const mark = `smoke-${tag}-probe`; // in the agent's command line (Claude Code's session name, Codex's --cd: the worktree's folder), for pkill
  const w = await herdrApi.createWorktree(kind === 'claude' ? REPO : CODEX_REPO, `smoke/${tag}-probe`);
  try {
    const env: Record<string, string> = kind === 'claude' ? { CLAUDE_CONFIG_DIR: CLAUDE_HOME, DISABLE_AUTOUPDATER: '1' } : { CODEX_HOME };
    // As every Codex launch of drover's: the folder marked untrusted in drover's config.toml, so Codex asks no trust question (V6).
    if (kind === 'codex') prepareHomes(['codex'], [realpathSync(w.path)], STATE, codexLogin());
    const pane = await herdrApi.splitPane(w.rootPaneId, { cwd: w.path, env });
    const status = async () => (await herdrApi.snapshot()).find(p => p.paneId === pane)?.status ?? 'gone';
    const args = kind === 'claude'
      ? ['--model', 'haiku', '--effort', 'low', '--name', `drover-${mark}`, '--permission-mode', 'dontAsk', '--setting-sources', 'user', '--strict-mcp-config', '--disable-slash-commands']
      : ['-m', ctx.codexModel ?? '', '-c', 'model_reasoning_effort="low"', '--sandbox', 'read-only', '--ask-for-approval', 'never', '--cd', w.path];
    const started = await herdrApi.startAgent(pane, kind, args).then(() => 'ready', e => `refused: ${(e as Error).message}`);
    await Bun.sleep(3000);
    const screen = await herdrApi.read(pane, 40);
    const shown = dialogIn(screen) || started !== 'ready';
    const lines = screen.split('\n').map(x => x.trimEnd()).filter(Boolean);
    l.see(`${kind} started by hand in ${w.path}, no prompt: herdr agent start ${started}; status ${await status()}; a dialog on screen: ${dialogIn(screen)}${shown ? `; screen: ${lines.join(' ⏎ ').slice(0, 1500)}` : ''}`);
    sh(['pkill', '-f', mark]);
    await until(`the hand-started ${kind} to exit`, () => (sh(['pgrep', '-f', mark]).out.trim() === '' ? true : undefined), 15_000, 250);
    const after: string[] = [];
    const t0 = Date.now();
    while (Date.now() - t0 < 10_000) {
      const now = await status();
      if (after.at(-1)?.split(' @ ')[0] !== now) after.push(`${now} @ ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      await Bun.sleep(500);
    }
    const idle = await herdrApi.paneIdle(pane).then(String, e => `throws: ${(e as Error).message}`);
    l.see(`after it exited (SIGTERM): herdr status ${after.join(' -> ')}; paneIdle ${idle}`);
    await herdrApi.closePane(pane);
    return { dialog: shown ? `herdr agent start ${started}${dialogIn(screen) ? ', a dialog on screen' : ''}` : null, after, idle };
  } finally {
    await herdrApi.removeWorktree(w.workspaceId).catch(e => l.see(`worktree remove: ${(e as Error).message}`));
  }
}

/** Before a line's prompt: the agent, started by hand, shows no dialog; else the line sends nothing (a finding for the human). */
async function noDialog(l: L, kind: 'claude' | 'codex', tag: string): Promise<void> {
  const p = await probe(l, kind, tag);
  if (p.dialog) l.skip(`no prompt sent: ${kind} started by hand showed a dialog (${p.dialog}); a turn's launch would meet it too`);
}

/** A line that would prompt without DROVER_SMOKE_PROMPTS=1, or could pass the run's prompt cap, is skipped, never started (the guard holds a second turn's prompt back). */
function budget(l: L): void {
  if (!PROMPTS_ON) l.skip('no prompt is sent unless DROVER_SMOKE_PROMPTS=1 is set');
  if (flow.prompts + 1 > MAX_PROMPTS) l.skip(`prompt cap: ${flow.prompts} sent this run, at most ${MAX_PROMPTS}`);
}

describe('S lines: a real supervisor', () => {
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
    // The daemon's herdr: `agent prompt` (the only way a real agent's prompt is typed; the fake gets `pane send-text`) passes
    // MAX_PROMPTS times in this run, then is refused before herdr runs, as herdr refuses a command (JSON error, exit 1).
    const guard = join(iso.root, 'guard');
    mkdirSync(guard);
    writeFileSync(join(guard, 'herdr'), [
      '#!/bin/sh',
      `if [ "$3" = agent ] && [ "$4" = prompt ]; then`,
      `  n=$(cat '${guard}/typed' 2>/dev/null || echo 0)`,
      `  if [ "$n" -ge ${MAX_PROMPTS} ]; then echo refused >> '${guard}/refused'; echo '{"error":{"code":"smoke_prompt_cap","message":"the smoke suite refuses a prompt past its cap"}}' >&2; exit 1; fi`,
      `  echo $((n + 1)) > '${guard}/typed'`,
      'fi',
      `exec ${JSON.stringify(iso.wrapper)} "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });

    rmSync(TMP, { recursive: true, force: true });
    mkdirSync(STATE, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(STATE)) if (name !== 'claude-home') rmSync(join(STATE, name), { recursive: true, force: true });
    mkdirSync(TMP, { recursive: true });
    writeFileSync(GITCONFIG, '');

    checkClaude();
    checkCodex();
    for (const c of ctx.checks) console.log(`[smoke] checks | ${redact(c)}`);
    if (ctx.human) console.log(ctx.human);

    iso.server = Bun.spawn([iso.wrapper, '--session', SESSION, 'server'], { env: baseEnv(), stdout: 'ignore', stderr: 'ignore' });
    await until('the herdr test server', () => {
      try {
        return JSON.parse(herdrCli('status', '--json').out).server.running === true ? true : undefined;
      } catch {
        return undefined;
      }
    }, 15_000, 250);
    makeRepo(REPO, { 'README.md': '# drover supervisor smoke repository (throwaway)\n' });
    makeRepo(CODEX_REPO, { 'README.md': '# drover supervisor smoke repository for Codex (throwaway)\n' });
    writeProject('sup-claude', REPO, 'dispatcher-claude', null);
    if (ctx.codexModel) writeProject('sup-codex', CODEX_REPO, 'dispatcher-codex', ctx.codexModel);
    drover(['daemon', 'ensure'], 30_000);
    droverJson(['project', 'add', join(PROJECTS, 'sup-claude')]);
    if (ctx.codexModel) droverJson(['project', 'add', join(PROJECTS, 'sup-codex')]);
  }, 180_000);

  afterAll(async () => {
    const left: string[] = [];
    if (!flow.unable) {
      drover(['daemon', 'stop'], 20_000);
      herdrCli('server', 'stop');
      if (iso.server) {
        await Promise.race([iso.server.exited, Bun.sleep(5000)]);
        if (iso.server.exitCode === null && iso.server.signalCode === null) iso.server.kill('SIGKILL');
        await iso.server.exited;
      }
      flow.guard = guarded();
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
      rows.push({ id: 'SZ', status: left.length ? 'FAIL' : 'PASS', reason: left.join('; ') || undefined, observed: ['herdr test server, daemon, fake and real agents stopped; ~/.config/herdr unchanged; ~/.local/state/herdr gained nothing; ~/.herdr absent'] });
    }
    const out = ['', '[smoke] ==== supervisor lines ====', ...ctx.checks.map(c => `[smoke] checks: ${redact(c)}`)];
    for (const r of rows) out.push(`${r.id} | ${r.status}${r.reason ? ` (${r.reason.slice(0, 400)})` : ''}`);
    out.push(`[smoke] herdr guard: agent prompt calls let through ${flow.guard.typed}, refused ${flow.guard.refused}`);
    out.push(`[smoke] prompts sent: ${flow.prompts} of at most ${MAX_PROMPTS}${flow.promptLog.length ? ` (${flow.promptLog.join('; ')})` : ''}; spare ${flow.spare ? `used by ${flow.spare}` : 'unused'}`);
    console.log(out.join('\n'));
    mkdirSync(CACHE, { recursive: true });
    writeFileSync(join(CACHE, 'last-supervisor-run.json'), `${JSON.stringify({ rows, prompts: flow.prompts, promptLog: flow.promptLog, checks: ctx.checks }, null, 2)}\n`);
    if (left.length) throw new Error(`left behind: ${left.join('; ')}`);
  }, 120_000);

  // No prompt: each agent started by hand and stopped; what herdr shows then is what the F2 fix (78769a2) ends a turn on.
  test('S4 no prompt: herdr\'s status of a pane whose agent exited', line('S4', async l => {
    for (const kind of ['claude', 'codex'] as const) {
      if (kind === 'claude' ? ctx.noClaude : ctx.noCodex) {
        l.see(`${kind}: ${kind === 'claude' ? ctx.noClaude : ctx.noCodex}`);
        continue;
      }
      const p = await probe(l, kind, `s4-${kind}`);
      l.check(p.after.at(-1)?.startsWith('none') === true, `${kind}: herdr's status of the pane is ${p.after.at(-1)}, not none: the F2 fix would wait for the 10-minute timeout`);
      l.check(p.idle === 'true', `${kind}: paneIdle is ${p.idle}, not true`);
    }
  }), 3 * MINUTE);

  test('S1 claude, autonomous: the supervisor answers from ticket.md and the ticket finishes', line('S1', async l => {
    if (ctx.noClaude) l.skip(ctx.noClaude);
    budget(l);
    await noDialog(l, 'claude', 's1');
    const out = await withSpare('S1', l, { key: 'SUP-S1', project: 'sup-claude', auto: true });
    story(l, out);
    checkNoDialog(l, out);
    checkAutonomous(l, out, { tokensRequired: true });
    await checkPanesAndTrees(l, out);
  }), 10 * MINUTE);

  test('S3 codex, autonomous: the Codex supervisor answers from ticket.md and the ticket finishes', line('S3', async l => {
    budget(l);
    if (ctx.noCodex) l.skip(ctx.noCodex);
    await noDialog(l, 'codex', 's3');
    const out = await withSpare('S3', l, { key: 'SUP-S3', project: 'sup-codex', auto: true });
    story(l, out);
    checkNoDialog(l, out);
    checkAutonomous(l, out, { tokensRequired: false });
    await checkPanesAndTrees(l, out);
  }), 10 * MINUTE);

  test('S2 claude, accept: the human accepts the open proposal', line('S2', async l => {
    if (rows.find(r => r.id === 'S1')?.status === 'FAIL') l.skip('S1 failed in this run');
    budget(l);
    await noDialog(l, 'claude', 's2');
    let accepted = '';
    const out = await withSpare('S2', l, {
      key: 'SUP-S2', project: 'sup-claude', auto: false,
      onProposal: row => {
        l.see(`inbox --json: ask ${row.id} proposal ${JSON.stringify(row.proposal)}`);
        l.check(row.proposal.sourceOk === true, 'the open proposal has sourceOk false');
        const r = drover(['accept', String(row.id), String(row.proposal.id)]);
        accepted = `drover accept ${row.id} ${row.proposal.id}: exit ${r.code} "${`${r.out}${r.err}`.trim()}"`;
        l.check(r.code === 0, 'drover accept did not exit 0');
      },
    });
    story(l, out);
    checkNoDialog(l, out);
    l.see(accepted || 'no proposal reached the inbox');
    const answered = out.log.filter(e => e.action === 'ask.answer');
    l.check(!!accepted, 'no proposal was accepted');
    l.check(answered.length === 1 && answered[0].actor === 'human', `the ask was answered by ${answered.map(e => e.actor).join(', ') || 'nobody'}, not the human`);
    const proposal = out.log.find(e => e.action === 'propose');
    l.see(`proposal: ${proposal ? `"${String(proposal.reason)}" [${proposal.source}]` : 'none'}; ask.answer: ${answered.map(e => `${e.actor} "${e.reason}" [${e.source}]`).join('; ') || 'none'}`);
    l.check(/^proposal \d+: /.test(String(answered[0]?.source ?? '')), 'the human\'s answer does not name the accepted proposal as its source');
    l.check(/hello/i.test(String(answered[0]?.reason ?? '')), 'the accepted answer does not contain hello');
    const ticketDir = join(STATE, 'tickets', out.key);
    let notes: string[] = [];
    try {
      notes = readdirSync(join(ticketDir, 'notes')).filter(n => n.endsWith('-answer.txt'));
    } catch { /* none */ }
    const held = notes.map(n => readFileSync(join(ticketDir, 'notes', n), 'utf8').trim());
    l.see(`delivery: ${out.log.filter(e => e.action === 'ask.deliver').length} ask.deliver; notes ${notes.map((n, i) => `${n} = "${held[i]}"`).join('; ') || 'none'}; herdr guard: ${guarded().typed} agent prompt let through (the turn's own), ${guarded().refused} refused`);
    l.check(out.log.some(e => e.action === 'ask.deliver') && held.includes(String(answered[0]?.reason)), 'the accepted answer was not delivered as a note file');
    l.check(guarded().typed === 1, 'an agent prompt other than the turn\'s own was typed');
    l.check(out.ended === 'done', `the ticket is ${out.ended}, not done`);
  }), 10 * MINUTE);
});
