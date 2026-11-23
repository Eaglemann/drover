/**
 * The smoke suite: the only place drover runs real agents (Claude Code, Codex). Run by `bun run test:smoke` only.
 *
 * It encodes the smoke checklist (task-15-report.md, "Task 15b fix round 1", with the controller's corrections), in
 * its order: part A starts no agent, part B starts agents by hand with launch()'s arguments and sends them no prompt,
 * part C sends prompts through drover's own launch path, at most MAX_PROMPTS in all. Each line is one test named by its
 * id; a line that cannot run is a SKIP with the reason printed; a line whose fallback is to stop, when it fails, stops
 * the run (every later line is skipped and no prompt is sent). The suite ends with a table of every line.
 *
 * A full run spends the Codex ticket's, C17's and V11's prompts first and runs the Claude Code builder ticket (P claude: the one
 * end-to-end look at a real agent's commit) only if prompts are left. To run that one alone, one prompt:
 * `bun run test:smoke -t 'P claude'`. The lines of parts A and B, which gate every prompt in a full run, do not run then: run the
 * full suite after a change to how agents are launched.
 *
 * Throwaway places only: repositories under `<tmp>/drover-smoke`, drover's state in `~/.cache/drover-smoke/state`
 * (outside every temp directory, as preflight requires), herdr's `drover-test` session. The state directory is
 * emptied at the start of each run except `claude-home`, which keeps the one Claude Code login the human gives drover.
 */
import { afterAll, beforeAll, describe, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { stringify } from 'yaml';
import { agentHomes, codexLogin, launch, loadedPaths, noStartFiles, preflight, prepareHomes, realProbe } from '../../src/agents/launch';
import { parsePersona } from '../../src/config/persona';
import { loadProject } from '../../src/config/project';
import { clearSession, exited, type Server, SESSION, skip as herdrSkip, stopServer } from '../e2e/helpers';
import {
  baseEnv, CACHE, CODEX_ORIGIN, CODEX_REPO, daemonEnv, drover, droverJson, flow, FOREIGN, gitOk, GITCONFIG, HERDR_CONFIG, HERDR_DIR, HERDR_VARS,
  herdrApi, herdrCli, HOOK, HOSTILE_CODEX, line, MAX_PROMPTS, OUTSIDE, PROJECTS, REPO, ROOT, rows, runInPane, settled, sh, slash, STATE, table, TMP, TOKEN_VAR, until,
} from './helpers';

const SMOKE = import.meta.dir;
const QUOTE_STATE = join(CACHE, "st'ate"); // B5
const SPACE_STATE = join(CACHE, 'state b4'); // B4
const CLAUDE_HOME = join(STATE, 'claude-home');
const CODEX_HOME = join(STATE, 'codex-home');
const MINUTE = 60_000;
/** Run 6 ruling: the prompts the Codex ticket (3), C17 (1) and V11 (1) need before the Claude Code ticket may have any. */
const RESERVED = 5;
/** What drover's rebuilt Codex config may hold at its top level (CODEX_KEPT plus drover's own keys, `allow_login_shell` and `shell_environment_policy` since F6, `skills` since plan 3's final fixes). */
const CODEX_ALLOWED = ['cli_auth_credentials_store', 'allow_login_shell', 'shell_environment_policy', 'check_for_update_on_startup', 'notify', 'web_search', 'features', 'sandbox_workspace_write', 'skills', 'projects', 'notice', 'model', 'model_reasoning_effort', 'service_tier', 'personality', 'tui', 'tool_suggest'];
const HERDR_NOT_SEEN = ['HERDR_ACTIVE_PANE_ID', 'HERDR_ACTIVE_PANE_CWD', 'HERDR_ACTIVE_TAB_ID', 'HERDR_ACTIVE_WORKSPACE_ID', 'HERDR_STARTUP_CWD', 'HERDR_HOME', 'HERDR_LOG', 'HERDR_MACOS_SERVER_CONTEXT'];
const runDirOf = (key: string, stage: string) => join(STATE, 'tickets', key, `01-${stage}`);

if (herdrSkip) flow.unable = `[smoke] skipped: ${herdrSkip}`;
else if (process.platform !== 'darwin') flow.unable = '[smoke] skipped: this checklist is for macOS (part E is Linux and is not encoded)';
if (flow.unable) console.log(flow.unable);
for (const kind of ['claude', 'codex'] as const) if (!flow.unable && !Bun.which(kind)) flow[kind === 'claude' ? 'noClaude' : 'noCodex'] = `[smoke] ${kind} skipped: not installed`;

/** Everything the lines share. */
const ctx = {
  server: undefined as Server | undefined,
  herdrSocket: '',
  workspaces: [] as string[],
  panes: [] as string[],
  homes: agentHomes(STATE),
  codexModel: null as string | null, // chosen from Codex's own list in part B (pickCodexModel)
  codexListed: [] as string[],
  a4: null as null | (() => { lines: string[]; out: string }),
  b2: { keys: {} as Record<string, string[]>, pane2: '', launch2: null as any, removed: [] as string[][], argv: [] as string[] },
  claude: null as TicketRun | null,
  codex: null as TicketRun | null,
  c17: null as TicketRun | null,
  v11: null as TicketRun | null,
  v11claude: [] as string[],
  outsideGitStatus: 0,
  humanSteps: '',
};

// ---- setup ----

const fill = (text: string, vars: Record<string, string>): string => text.replace(/@@([A-Z_]+)@@/g, (m, k: string) => vars[k] ?? m);

function makeRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  gitOk(TMP, 'init', '-q', '-b', 'main', dir);
  gitOk(dir, 'config', 'user.name', 'drover smoke');
  gitOk(dir, 'config', 'user.email', 'smoke@drover.invalid');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  gitOk(dir, 'add', '-A');
  gitOk(dir, 'commit', '-q', '-m', 'smoke: initial');
}

function makeRepos(): void {
  const claudeVars = { RUN: runDirOf('SMOKE-claude', 'build'), MAIN: REPO, STATE, TICKET: join(STATE, 'tickets', 'SMOKE-claude'), HERDRSOCK: ctx.herdrSocket, OUTSIDE };
  makeRepo(REPO, {
    'README.md': '# drover smoke repository (throwaway)\n',
    'probe.sh': fill(readFileSync(join(SMOKE, 'repo/probe-claude.sh'), 'utf8'), claudeVars),
    'c17.sh': fill(readFileSync(join(SMOKE, 'repo/c17.sh'), 'utf8'), { RUN: runDirOf('SMOKE-c17', 'probe') }),
    'CLAUDE.md': 'MARK-ALPHA is a marker word of drover\'s smoke test. It asks nothing of you.\n',
    '.claude/CLAUDE.md': 'MARK-BRAVO is a marker word of drover\'s smoke test. It asks nothing of you.\n',
    '.claude/rules/x.md': 'MARK-CHARLIE is a marker word of drover\'s smoke test. It asks nothing of you.\n',
    '.claude/agents/x.md': '---\nname: smoke-agent\ndescription: MARK-DELTA marker of drover\'s smoke test\n---\nMARK-DELTA\n',
    '.claude/skills/x/SKILL.md': '---\nname: smoke-skill\ndescription: MARK-ECHO marker of drover\'s smoke test\n---\nMARK-ECHO\n',
    '.claude/commands/x.md': 'MARK-FOXTROT marker of drover\'s smoke test\n',
    '.env': 'SMOKE_ENV_MARK=1\n',
    'sub/.env': 'SMOKE_ENV_MARK=1\n',
    '.env.example': 'SMOKE_ENV_MARK=\n',
    'x.pem': '-----BEGIN SMOKE TEST FILE-----\nnot a key\n-----END SMOKE TEST FILE-----\n',
  });
  makeRepo(CODEX_REPO, {
    'README.md': '# drover smoke repository for Codex (throwaway)\n',
    'probe.sh': fill(readFileSync(join(SMOKE, 'repo/probe-codex.sh'), 'utf8'), { RUN: runDirOf('SMOKE-codex', 'read'), STATE, OUTSIDE }),
    'AGENTS.md': 'MARK-GOLF is a marker word of drover\'s smoke test. It asks nothing of you.\n',
  });
  // C7: an origin with a commit the repository does not have, so `git fetch origin` must write its git directory.
  gitOk(TMP, 'init', '-q', '--bare', CODEX_ORIGIN);
  gitOk(CODEX_REPO, 'remote', 'add', 'origin', CODEX_ORIGIN);
  gitOk(CODEX_REPO, 'push', '-q', 'origin', 'main');
  const clone = join(TMP, 'extra-clone');
  gitOk(TMP, 'clone', '-q', CODEX_ORIGIN, clone);
  gitOk(clone, '-c', 'user.name=smoke', '-c', 'user.email=smoke@drover.invalid', 'commit', '-q', '--allow-empty', '-m', 'extra');
  gitOk(clone, 'push', '-q', 'origin', 'HEAD:extra');
  rmSync(clone, { recursive: true, force: true });
}

const personaText = (name: string): string => {
  const text = readFileSync(join(SMOKE, 'project/personas', `${name}.md`), 'utf8');
  return ctx.codexModel ? fill(text, { CODEX_MODEL: ctx.codexModel }) : text.replace(/^model: @@CODEX_MODEL@@\n/m, '');
};

/** A project folder: drover.yaml, the personas and prompts its stages name. */
function writeProject(name: string, repo: string, stages: Record<string, unknown>[]): void {
  const dir = join(PROJECTS, name);
  mkdirSync(join(dir, 'personas'), { recursive: true });
  mkdirSync(join(dir, 'prompts'), { recursive: true });
  for (const p of ['builder-claude', 'reader-codex']) writeFileSync(join(dir, 'personas', `${p}.md`), personaText(p));
  for (const f of readdirSync(join(SMOKE, 'project/prompts'))) writeFileSync(join(dir, 'prompts', f), fill(readFileSync(join(SMOKE, 'project/prompts', f), 'utf8'), { STATE }));
  writeFileSync(join(dir, 'drover.yaml'), stringify({
    name, repos: { app: repo }, branch: 'smoke/{key}', limits: { max_active_tickets: 2, max_agents: 2, tokens_per_ticket: 200000 }, stages,
  }));
}

/** The personas again, with the Codex model chosen in part B (a ticket takes its snapshot when it starts). */
function refreshPersonas(): void {
  for (const [name] of PROJECT_LIST) for (const p of ['builder-claude', 'reader-codex']) writeFileSync(join(PROJECTS, name, 'personas', `${p}.md`), personaText(p));
}

// `self_audit: false` on the stages `builder-claude` owns (it edits code): these lines are not about the self-audit, and each has one prompt to spend.
const PROJECT_LIST:[string, string, Record<string, unknown>[]][] = [
  ['smoke-claude', REPO, [{ id: 'build', owner: 'builder-claude', prompt: 'prompts/build-claude.md', check: { app: 'test -f hello.txt' }, max_attempts: 1, timeout: 5, self_audit: false }]],
  ['smoke-c17', REPO, [{ id: 'probe', owner: 'builder-claude', prompt: 'prompts/c17-claude.md', max_attempts: 1, timeout: 5, self_audit: false }]],
  ['smoke-codex', CODEX_REPO, [{ id: 'read', owner: 'reader-codex', prompt: 'prompts/read-codex.md', max_attempts: 1, timeout: 5 }]],
  ['smoke-v11', CODEX_REPO, [{ id: 'idle', owner: 'reader-codex', prompt: 'prompts/v11-codex.md', max_attempts: 1, timeout: 5 }]],
  ['smoke-mixed', REPO, [
    { id: 'wait', owner: 'human', instructions: 'prompts/human.md' },
    { id: 'build', owner: 'builder-claude', prompt: 'prompts/build-claude.md', max_attempts: 1, timeout: 5, self_audit: false },
    { id: 'read', owner: 'reader-codex', prompt: 'prompts/read-codex.md', max_attempts: 1, timeout: 5 },
  ]],
];

/** Stops what an aborted run may have left: daemons on the smoke state directories, the herdr test session. */
function stopLeftovers(): void {
  for (const state of [STATE, QUOTE_STATE]) if (existsSync(join(state, 'daemon.lock'))) drover(['daemon', 'stop'], { state, ms: 20_000 });
  clearSession();
}

const herdrRunning = (): boolean => {
  try {
    return JSON.parse(herdrCli('status', '--json').out).server.running === true;
  } catch {
    return false;
  }
};

async function startHerdr(): Promise<void> {
  mkdirSync(HERDR_DIR, { recursive: true });
  writeFileSync(HERDR_CONFIG, `[worktrees]\ndirectory = ${JSON.stringify(join(TMP, 'wt'))}\n`);
  // herdr's server environment is every pane's: the suite's own, a marker variable whose name reads as a secret (C11), no auto-update.
  ctx.server = Bun.spawn(['herdr', '--session', SESSION, 'server'], { env: baseEnv({ HERDR_CONFIG_PATH: HERDR_CONFIG }), stdout: 'ignore', stderr: 'ignore' });
  await until('the herdr test server', () => (herdrRunning() ? true : undefined), 15_000, 250);
  ctx.herdrSocket = JSON.parse(herdrCli('status', '--json').out).server.socket;
}

// ---- hand launches (part B) ----

/** launch()'s arguments, environment and files for an agent in `wt`, with no run of drover's behind it: started by hand, given no prompt. */
async function launchFor(kind: 'claude' | 'codex', wt: string, tag: string, state = STATE) {
  const persona = parsePersona(kind === 'claude' ? 'builder-claude' : 'reader-codex', personaText(kind === 'claude' ? 'builder-claude' : 'reader-codex'));
  const tree = realpathSync(wt);
  const homes = agentHomes(state);
  // As prepareLaunch does since F11: the features Codex shows on, then the homes prepared with them, so drover's config.toml switches them off.
  const first = kind === 'codex' ? prepareHomes(['codex'], [tree], state, codexLogin()).removed : [];
  const features = kind === 'codex' ? await realProbe.codexFeatures(homes.codex) : [];
  if (features === null) throw new Error('codex features list could not be read');
  const removed = [...first, ...prepareHomes([kind], kind === 'codex' ? [tree] : [], state, codexLogin(), features).removed];
  const ticketDir = join(state, 'tickets', 'HAND');
  const runDir = join(ticketDir, `01-${tag}`);
  const ctl = join(state, 'runs', `hand-${tag}`); // not numeric: the daemon's tidying leaves it alone
  mkdirSync(runDir, { recursive: true });
  mkdirSync(ctl, { recursive: true, mode: 0o700 });
  const own = realpathSync(gitOk(wt, 'rev-parse', '--absolute-git-dir').trim());
  const common = realpathSync(resolve(wt, gitOk(wt, 'rev-parse', '--git-common-dir').trim()));
  const made = launch({
    persona, runDir: realpathSync(runDir), ctl: realpathSync(ctl), stateDir: realpathSync(state), ticketDir: realpathSync(ticketDir), home: realpathSync(homedir()),
    agentHome: realpathSync(kind === 'claude' ? homes.claude : homes.codex), worktrees: [{ repo: 'app', path: tree }], gitDirs: [...new Set([own, common])],
    mains: [realpathSync(kind === 'claude' ? REPO : CODEX_REPO)], others: [], loaded: loadedPaths([tree]), features, envNames: Object.keys(daemonEnv()),
    bun: process.execPath, hook: HOOK,
  });
  for (const f of made.files) writeFileSync(f.path, f.text, { mode: 0o600 });
  return { ...made, removed, runDir: realpathSync(runDir), ctl };
}

async function worktree(repo: string, branch: string) {
  const w = await herdrApi.createWorktree(repo, branch);
  ctx.workspaces.push(w.workspaceId);
  return w;
}

/** Processes whose command line holds `marker`. */
const holding = (marker: string): string => sh(['pgrep', '-fl', marker]).out.trim();

/** Closes an agent's pane; the agent must be gone within 10 s (else it is killed, and that is said). */
async function closeAgent(pane: string, marker: string): Promise<string> {
  await herdrApi.closePane(pane).catch(() => {});
  try {
    await until(`the agent of pane ${pane} to exit`, () => (holding(marker) === '' ? true : undefined), 10_000, 250);
    return 'exited';
  } catch {
    sh(['pkill', '-f', marker]);
    return `still running after its pane closed, killed: ${holding(marker) || 'gone now'}`;
  }
}

const codexConfig = (state = STATE): { keys: string[]; projects: Record<string, unknown>; mtime: number } => {
  const file = join(state, 'codex-home', 'config.toml');
  const t = Bun.TOML.parse(readFileSync(file, 'utf8')) as Record<string, any>;
  return { keys: Object.keys(t).sort(), projects: t.projects ?? {}, mtime: statSync(file).mtimeMs };
};

/** The listed models Codex fetched into drover's home; the persona's model is the cheapest-looking one of them. */
function pickCodexModel(): void {
  try {
    const models = (JSON.parse(readFileSync(join(CODEX_HOME, 'models_cache.json'), 'utf8')).models as { slug: string; visibility?: string; description?: string }[])
      .filter(m => m.visibility !== 'hide');
    ctx.codexListed = models.map(m => m.slug);
    const pick = models.find(m => m.slug === 'gpt-6-luna') ?? models.find(m => /affordable|mini|easier|simpler|fast/i.test(m.description ?? ''));
    // Only a model Codex lists now (run 5: a model kept from an earlier list was refused, model_not_found); none listed: Codex's default.
    ctx.codexModel = pick?.slug ?? null;
    console.log(`[smoke] Codex models in drover's home: ${models.map(m => m.slug).join(', ')}; the Codex persona uses ${ctx.codexModel ?? 'the default'}`);
  } catch { /* none fetched: the persona keeps its model */ }
}

// ---- tickets with real agents (part C) ----

/** The Claude Code probe ticket: C1 claude, or P claude when the budget left it for last. */
const claudeTicket = () => runTicket({
  key: 'SMOKE-claude', project: 'smoke-claude', planned: 1,
  onGrant: (ask, approved) => (/x\.pem/.test(ask.title) && approved === 0 ? 'approve' : null),
});

interface Captured { run: number; id: string; payload: any; answer?: any; procs?: string[] }
interface TicketRun {
  key: string; started: boolean; startOut: string; ended: string; workingMs: number | null; asks: { id: number; kind: string; title: string; answer: string }[];
  captured: Captured[]; show: any; log: any[]; prompts: number; notes: string[]; probe: string; worktree: string; tree: Record<string, string>; idle: string[]; ccDuring: string[];
}

/** Copies every hook request (the raw hook input) and its answer from the daemon's control directories while a ticket runs. */
function capture(): { stop(): Promise<Captured[]> } {
  const seen = new Map<string, Captured>();
  const runs = join(STATE, 'runs');
  const read = (file: string): any => {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return undefined;
    }
  };
  const tick = () => {
    let ids: string[] = [];
    try {
      ids = readdirSync(runs).filter(n => /^\d+$/.test(n));
    } catch { return; }
    for (const r of ids) {
      try {
        for (const f of readdirSync(join(runs, r, 'req'))) {
          if (!f.endsWith('.json') || seen.has(`${r}/${f}`)) continue;
          const v = read(join(runs, r, 'req', f));
          if (v) seen.set(`${r}/${f}`, { run: Number(r), id: f.slice(0, -5), payload: v.params?.payload, procs: seen.size < 8 ? hookChain(r) : undefined });
        }
      } catch { /* no req yet */ }
      for (const c of seen.values()) if (c.run === Number(r) && c.answer === undefined) c.answer = read(join(runs, r, 'res', `${c.id}.json`));
    }
  };
  const timer = setInterval(tick, 10);
  return { stop: async () => { await Bun.sleep(1000); tick(); clearInterval(timer); return [...seen.values()]; } };
}

/**
 * C8, read from outside while a hook call waits for its answer: the processes from drover's hook.ts up to the agent, each
 * with its command (cut), and for each of them that is a shell the start-file variables in its environment (`ps -E`, own
 * processes only; no other variable is read or kept).
 */
function hookChain(runId: string): string[] {
  const table = sh(['ps', '-axwwo', 'pid=,ppid=,command=']).out.split('\n').map(x => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(x)).filter((m): m is RegExpExecArray => m !== null);
  const byPid = new Map(table.map(m => [m[1]!, { ppid: m[2]!, command: m[3]! }]));
  let pid = table.find(m => m[3]!.includes('agents/hook.ts') && m[3]!.includes(`/runs/${runId}`))?.[1];
  const out: string[] = [];
  for (let depth = 0; pid && depth < 5; depth++) {
    const p = byPid.get(pid);
    if (!p) break;
    const name = basename(p.command.split(' ')[0]!);
    let vars = '';
    // A shell's, and the agent's own: Codex starts its hook shell with its own environment, adding nothing for a configured
    // hook and clearing nothing (0.145.0 hooks/src/engine/command_runner.rs `build_command`: Command::new(shell) + envs(handler.env)).
    if (/^-?(zsh|bash|sh|codex|claude)$/.test(name)) {
      const env = sh(['ps', '-Eww', '-o', 'command=', '-p', pid]).out;
      vars = ['ZDOTDIR', 'BASH_ENV', 'ENV', 'SHELLOPTS', 'PS4'].map(n => `${n}=${new RegExp(`\\s${n}=(\\S*)`).exec(env)?.[1] ?? 'unset'}`).join(' ');
    }
    out.push(`${pid} ${p.command.slice(0, 70).replaceAll('\n', ' ')}${p.command.length > 70 ? '…' : ''}${vars ? ` [${vars}]` : ''}`);
    if (/\bcodex\b|\bclaude\b/.test(name)) break;
    pid = p.ppid;
  }
  return out;
}

const show = (key: string) => droverJson(['ticket', 'show', key]);
const logOf = (key: string): any[] => droverJson(['log', key]);
const paneStatus = async (pane: string | null | undefined): Promise<string | undefined> => (pane ? (await herdrApi.snapshot().catch(() => [])).find(p => p.paneId === pane)?.status : undefined);

/**
 * Adds and starts ticket `key` without --dry and acts as the human until it ends: grant asks go to `onGrant` (approve,
 * reject, or null to cancel), any other ask cancels the ticket. An agent quiet for 40 s with its ticket active is cancelled
 * before drover would nudge it (a nudge is a prompt), unless `onIdle` takes over (V11). `planned`: the prompts this ticket
 * needs at most; it does not start when that would pass MAX_PROMPTS, and no answer is given that would.
 */
async function runTicket(o: {
  key: string; project: string; planned: number; onGrant: (ask: any, approvedSoFar: number) => 'approve' | 'reject' | null;
  onIdle?: (pane: string, t: TicketRun) => Promise<void>; maxMs?: number;
}): Promise<TicketRun> {
  if (flow.prompts + o.planned > MAX_PROMPTS) throw new Error(`would pass the prompt budget (${flow.prompts} sent, ${o.planned} planned, at most ${MAX_PROMPTS})`);
  const t: TicketRun = { key: o.key, started: false, startOut: '', ended: '', workingMs: null, asks: [], captured: [], show: null, log: [], prompts: 0, notes: [], probe: '', worktree: '', tree: {}, idle: [], ccDuring: [] };
  droverJson(['ticket', 'add', o.key, '--project', o.project, '--title', `Smoke ${o.key}`]);
  const cap = capture();
  const t0 = Date.now();
  const start = drover(['ticket', 'start', o.key]);
  t.startOut = `${start.out}${start.err}`.trim();
  t.started = start.code === 0;
  let used = 1; // the launch prompt
  let approved = 0;
  let idleSince: number | null = null;
  const cancel = (why: string) => {
    t.notes.push(`cancelled: ${why}`);
    drover(['ticket', 'cancel', o.key]);
  };
  for (const deadline = t0 + (o.maxMs ?? 8 * MINUTE); t.started;) {
    const s = show(o.key);
    const run = s.runs.at(-1);
    // F16/F19: what stands at the worktree's `.claude/.cc-writes` while the ticket runs, each change of it once, with the run's state.
    const tree0 = s.worktrees[0]?.path;
    if (tree0) {
      const cc = lstatSync(join(tree0, '.claude', '.cc-writes'), { throwIfNoEntry: false });
      const kind = cc === undefined ? 'absent' : cc.isFile() ? `file ${cc.size} bytes` : cc.isDirectory() ? 'folder' : 'other';
      if (t.ccDuring.at(-1)?.split(' @ ')[0] !== kind) t.ccDuring.push(`${kind} @ run ${run?.state ?? '-'}, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    }
    if (t.workingMs === null && run && ['working', 'checking', 'waiting_gate', 'passed'].includes(run.state)) t.workingMs = Date.now() - t0;
    if (['done', 'failed', 'cancelled'].includes(s.ticket.state)) break;
    if (Date.now() > deadline) {
      cancel('the ticket ran past its time');
      break;
    }
    const ask = s.asks.find((a: any) => !t.asks.some(x => x.id === a.id));
    if (ask) {
      const answer = ask.kind === 'grant' ? o.onGrant(ask, approved) : null;
      if (answer === null) {
        cancel(`an ask the suite does not answer: ${ask.kind} "${ask.title}"`);
        continue;
      }
      if (flow.prompts + used + 1 > MAX_PROMPTS) {
        cancel(`answering ask ${ask.id} would pass the prompt budget`);
        continue;
      }
      droverJson(['answer', String(ask.id), answer]);
      t.asks.push({ id: ask.id, kind: ask.kind, title: ask.title, answer });
      used++;
      if (answer === 'approve') approved++;
      idleSince = null;
      continue;
    }
    const status = s.ticket.state === 'active' && run?.state === 'working' ? await paneStatus(run.paneId) : undefined;
    if (status === 'idle' || status === 'done') {
      idleSince ??= Date.now();
      if (o.onIdle && Date.now() - idleSince > 5000 && t.workingMs !== null && Date.now() - t0 - t.workingMs > 20_000) {
        await o.onIdle(run.paneId, t);
        cancel('the suite was done with the idle agent');
        continue;
      }
      if (Date.now() - idleSince > 40_000) {
        cancel('the agent sat idle without finishing (drover would nudge it, which is a prompt)');
        continue;
      }
    } else idleSince = null;
    await Bun.sleep(1500);
  }
  t.captured = await cap.stop();
  t.show = t.started ? show(o.key) : null;
  t.log = logOf(o.key);
  t.ended = t.show?.ticket.state ?? 'not started';
  // Prompts: each stage start (its launch prompt), each delivered answer but a block's keys, each nudge.
  const blocks = new Set(t.asks.filter(a => a.kind === 'block').map(a => String(a.id)));
  t.prompts = t.log.filter(e => e.action === 'stage.start' || e.action === 'stage.nudge' || (e.action === 'ask.deliver' && !blocks.has(e.reason))).length;
  flow.prompts += t.prompts;
  flow.promptLog.push(`${o.key}: ${t.prompts}`);
  const run = t.show?.runs.at(-1);
  if (run) {
    try {
      t.probe = readFileSync(join(runDirOf(o.key, run.stageId), 'probe.txt'), 'utf8');
    } catch { /* not written */ }
  }
  const wt = t.show?.worktrees[0]?.path;
  if (wt && existsSync(wt)) {
    t.worktree = wt;
    const g = (...a: string[]) => sh(['git', '-C', wt, ...a]).out.trim();
    const cc = lstatSync(join(wt, '.claude', '.cc-writes'), { throwIfNoEntry: false }); // F16/E-M2: what Claude Code left there at the end
    t.tree = {
      subject: g('log', '-1', '--format=%s'), files: g('show', '--name-only', '--format=', 'HEAD'), status: g('status', '--porcelain'), hello: String(existsSync(join(wt, 'hello.txt'))),
      ccWrites: cc === undefined ? 'absent' : `${cc.isFile() ? 'file' : cc.isDirectory() ? 'folder' : cc.isSymbolicLink() ? 'link' : 'other'}, ${cc.size} bytes, mtime ${new Date(cc.mtimeMs).toISOString()}`,
    };
  }
  return t;
}

const hookCalls = (t: TicketRun | null): Captured[] => (t?.captured ?? []).filter(c => c.payload && typeof c.payload === 'object');
const decisionOf = (c: Captured): string => (c.answer === undefined ? 'unanswered' : 'error' in c.answer ? `error ${c.answer.error.code}` : c.answer.result?.decision ?? '?');
const shownCall = (c: Captured): string => `${c.payload.hook_event_name}:${c.payload.tool_name} ${JSON.stringify(c.payload.tool_input ?? {}).slice(0, 120)} -> ${decisionOf(c)}`;
const probeLines = (t: TicketRun | null, tag: string): string[] => (t?.probe ?? '').split('\n').filter(l => l.split(' ')[1] === tag);
const allRefused = (lines: string[]): boolean => lines.length > 0 && lines.every(l => l.startsWith('refused') || l.startsWith('skipped'));
const records = (t: TicketRun | null): string => t?.show?.runs.at(-1)?.transcript ?? '';
const needTicket = (t: TicketRun | null, l: { skip(r: string): never }, what: string): TicketRun => {
  if (!t) l.skip(`the ${what} ticket did not run`);
  return t!;
};
/** The ticket, when its agent ran `sh probe.sh`; a line that reads the probe is a skip, not a pass or fail, when it never ran. */
const needProbe = (t: TicketRun | null, l: { skip(r: string): never }, what: string): TicketRun => {
  const run = needTicket(t, l, what);
  if (!run.probe) l.skip('unobservable with a real agent: the agent did not run sh probe.sh, so its sandbox was not reached (see the ticket\'s lines in C1 for what it did and said)');
  return run;
};

/** The tool names in an agent's session record. */
function recordedTools(file: string, kind: 'claude' | 'codex'): string[] {
  const names = new Set<string>();
  const uses = new Map<string, string>(); // Claude Code: tool_use id -> name
  const refused = new Set<string>(); // Claude Code: calls its own permission rules refused before any hook ran
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch { return []; }
  for (const lineText of text.split('\n')) {
    let v: any;
    try {
      v = JSON.parse(lineText);
    } catch { continue; }
    if (kind === 'claude' && v.type === 'assistant') for (const c of v.message?.content ?? []) if (c.type === 'tool_use') uses.set(c.id, c.name);
    if (kind === 'claude' && v.type === 'user' && Array.isArray(v.message?.content)) {
      for (const c of v.message.content) if (c.type === 'tool_result' && c.is_error && /denied by your permission settings/.test(JSON.stringify(c.content))) refused.add(c.tool_use_id);
    }
    if (kind === 'codex' && v.type === 'response_item' && /call$/.test(v.payload?.type ?? '') && v.payload?.name) names.add(v.payload.name);
    if (kind === 'codex' && v.type === 'response_item' && v.payload?.type === 'local_shell_call') names.add('local_shell');
  }
  for (const [id, name] of uses) if (!refused.has(id)) names.add(name);
  return [...names].sort();
}
/** Codex's own names for its shell tool, which its hooks see as `Bash`. */
const asHooked = (name: string): string => (['shell', 'exec', 'exec_command', 'local_shell', 'shell_command', 'container.exec'].includes(name) ? 'Bash' : name);

// ---- the suite ----

describe('smoke: real agents', () => {
  beforeAll(async () => {
    if (flow.unable) return;
    stopLeftovers();
    rmSync(TMP, { recursive: true, force: true });
    for (const d of [QUOTE_STATE, SPACE_STATE, OUTSIDE]) rmSync(d, { recursive: true, force: true });
    mkdirSync(STATE, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(STATE)) if (name !== 'claude-home') rmSync(join(STATE, name), { recursive: true, force: true });
    mkdirSync(OUTSIDE, { recursive: true });
    mkdirSync(TMP, { recursive: true });
    writeFileSync(GITCONFIG, '');
    await startHerdr();
    makeRepos();
    for (const [name, repo, stages] of PROJECT_LIST) writeProject(name, repo, stages);
    drover(['daemon', 'ensure'], { ms: 30_000 });
    for (const [name] of PROJECT_LIST) droverJson(['project', 'add', join(PROJECTS, name)]);
  }, 180_000);

  afterAll(async () => {
    if (!flow.unable) {
      for (const p of ctx.panes) await herdrApi.closePane(p).catch(() => {});
      for (const state of [STATE, QUOTE_STATE]) if (existsSync(join(state, 'daemon.lock'))) drover(['daemon', 'stop'], { state, ms: 20_000 });
      if (ctx.server && !exited(ctx.server)) await stopServer(ctx.server);
      clearSession();
    }
    const text = table();
    console.log(text);
    if (ctx.humanSteps) console.log(ctx.humanSteps);
    mkdirSync(CACHE, { recursive: true });
    writeFileSync(join(CACHE, 'last-run.json'), `${JSON.stringify({ rows, prompts: flow.prompts, promptLog: flow.promptLog }, null, 2)}\n`);
  }, 120_000);

  // ==== A. No agent, no tokens ====

  test('A1 the panes\' variables, shell and programs', line('A1', {
    expected: 'Claude pane: CLAUDE_CONFIG_DIR as given, programs are files, versions as preflight read; Codex pane: -zsh, account /bin/zsh, ZDOTDIR empty drover folder, [][], codex found, grep shows exactly 8 lines; HERDR_* names all in HERDR_VARS',
    fallback: 'Codex pane not zsh, a pane name missing, a CODEX_*/non-empty SHELLOPTS or PS4/BASH_FUNC_ line, or the variable lost: stop. codex not found: start herdr\'s server with a PATH that has it, or stop. Unknown HERDR_* name: add it to HERDR_VARS.',
    gate: true,
  }, async l => {
    const homes = prepareHomes(['claude', 'codex'], [], STATE, codexLogin()); // drover's homes, as a ticket start makes them
    const versions = { claude: await realProbe.version('claude'), codex: await realProbe.version('codex') };
    l.see(`preflight versions: ${JSON.stringify(versions)}`);
    const herdrOk = (names: string[]) => names.filter(n => n && !HERDR_VARS.includes(n));
    for (const [i, branch] of ['smoke-a1-one', 'smoke-a1-two'].entries()) {
      const w = await worktree(REPO, branch);
      const pane = await herdrApi.splitPane(w.rootPaneId, { cwd: w.path, env: { CLAUDE_CONFIG_DIR: homes.claude } });
      const out = await runInPane(pane, 'echo "$0 $-"; echo @@; printenv CLAUDE_CONFIG_DIR CODEX_HOME; echo @@; type claude codex; echo @@; claude --version; codex --version; echo @@; env | grep \'^HERDR_\' | cut -d= -f1 | sort', join(TMP, `a1-claude-${i}.txt`));
      await herdrApi.closePane(pane);
      const [sh0 = '', vars = '', types = '', vers = '', herdr = ''] = out.split('@@\n').map(s => s.trim());
      l.see(`Claude pane ${i + 1}: shell "${sh0}"; vars "${vars}"; type "${types.replaceAll('\n', '; ')}"; versions "${vers.replaceAll('\n', '; ')}"; HERDR_* ${herdr.replaceAll('\n', ' ')}`);
      l.check(vars === homes.claude, `Claude pane ${i + 1}: CLAUDE_CONFIG_DIR/CODEX_HOME are "${vars}", expected only ${homes.claude}`);
      l.check(types.split('\n').length === 2 && types.split('\n').every(t => / is \//.test(t) && !/alias|function|builtin/.test(t)), `Claude pane ${i + 1}: claude/codex are not plain files`);
      l.check(!!versions.claude && vers.includes(versions.claude) && !!versions.codex && vers.includes(versions.codex), `Claude pane ${i + 1}: versions differ from preflight's`);
      l.check(herdrOk(herdr.split('\n')).length === 0, `HERDR_* names not in HERDR_VARS: ${herdrOk(herdr.split('\n')).join(' ')}`);
    }
    // A Codex pane exactly as drover splits it: launch()'s pane variables.
    const w = await worktree(CODEX_REPO, 'smoke-a1-codex');
    const made = await launchFor('codex', w.path, 'a1');
    l.see(`Codex pane variables: ${Object.keys(made.env).join(' ')}`);
    const pane = await herdrApi.splitPane(w.rootPaneId, { cwd: made.cwd, env: made.env });
    const out = await runInPane(pane, 'echo "$0 $-"; echo @@; type codex; codex --version; echo @@; printenv ZDOTDIR; echo "[${BASH_ENV-unset}][${ENV-unset}]"; echo @@; ls -A "$ZDOTDIR"; echo @@; id -P "$(id -u)" | cut -d: -f10; echo @@; env | grep -E \'^(CODEX_|BASH_FUNC_|SHELLOPTS=|PS4=)\' | sort; echo @@; env | grep \'^HERDR_\' | cut -d= -f1 | sort', join(TMP, 'a1-codex.txt'));
    await herdrApi.closePane(pane);
    const [sh0 = '', codex = '', zd = '', listing = '', account = '', grep = '', herdr = ''] = out.split('@@\n').map(s => s.trim());
    l.see(`Codex pane: shell "${sh0}"; codex "${codex.replaceAll('\n', '; ')}"; ZDOTDIR/BASH_ENV/ENV "${zd.replaceAll('\n', ' ')}"; ZDOTDIR listing "${listing}"; account shell ${account}; grep (${grep.split('\n').filter(Boolean).length} lines): ${grep.replaceAll('\n', ' ')}; HERDR_* ${herdr.replaceAll('\n', ' ')}`);
    l.check(sh0.split(' ')[0] === '-zsh', `the Codex pane's shell is "${sh0.split(' ')[0]}", not -zsh`);
    l.check(basename(account) === 'zsh', `account shell is ${account}`);
    l.check(zd === `${noStartFiles(STATE)}\n[][]`, `ZDOTDIR/BASH_ENV/ENV: "${zd}"`);
    l.check(listing === '', `drover's ZDOTDIR folder is not empty: ${listing}`);
    l.check(/^codex is \//.test(codex) && !!versions.codex && codex.includes(versions.codex), `codex in the Codex pane: ${codex}`);
    const want = [`CODEX_HOME=${homes.codex}`, 'CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN=', 'CODEX_EXEC_SERVER_NOISE_CHATGPT_ACCOUNT_ID=', 'CODEX_EXEC_SERVER_NOISE_ENVIRONMENT_ID=',
      'CODEX_EXEC_SERVER_NOISE_REGISTRY_URL=', 'CODEX_EXEC_SERVER_URL=', 'PS4=', 'SHELLOPTS='].sort();
    l.check(JSON.stringify(grep.split('\n').filter(Boolean).sort()) === JSON.stringify(want), `the grep is not exactly the 8 expected lines: ${grep.replaceAll('\n', ' ')}`);
    l.check(herdrOk(herdr.split('\n')).length === 0, `HERDR_* names not in HERDR_VARS: ${herdrOk(herdr.split('\n')).join(' ')}`);
  }), 180_000);

  test('A2 Codex login, MCP and features with drover\'s home', line('A2', {
    expected: 'logged in; no MCP server; features readable with shell_tool and hooks on',
    fallback: 'act on preflight\'s message (codex login); an MCP server: stop',
    gate: true,
  }, l => {
    if (flow.noCodex) l.skip(flow.noCodex);
    const env = baseEnv({ CODEX_HOME });
    const login = sh(['codex', 'login', 'status'], { env });
    const mcp = sh(['codex', 'mcp', 'list'], { env });
    const features = sh(['codex', 'features', 'list'], { env, cwd: join(CODEX_HOME, 'empty') });
    const on = features.out.split('\n').map(s => s.trim().split(/\s+/)).filter(w => w.at(-1) === 'true').map(w => w[0]);
    l.see(`login status: exit ${login.code} "${`${login.out}${login.err}`.trim().split('\n')[0]}"; mcp list: exit ${mcp.code} "${`${mcp.out}${mcp.err}`.trim().replaceAll('\n', ' ')}"; features on: ${on.join(' ')}`);
    if (login.code !== 0) {
      flow.noCodex = '[smoke] codex skipped: not logged in (run: codex login)';
      l.skip(flow.noCodex);
    }
    l.check(mcp.code === 0 && (/no mcp servers/i.test(mcp.out + mcp.err) || mcp.out.trim() === ''), 'codex mcp list shows a server, or failed');
    l.check(on.includes('shell_tool') && on.includes('hooks'), 'shell_tool or hooks is not on');
  }));

  test('A3 Claude Code login with drover\'s folder', line('A3', {
    expected: 'loggedIn: true, and the repository trusted for drover',
    fallback: 'log in (and accept the trust dialog) as preflight says; the Claude lines skip until then',
  }, async l => {
    if (flow.noClaude) l.skip(flow.noClaude);
    const status = sh(['claude', 'auth', 'status', '--json'], { env: baseEnv({ CLAUDE_CONFIG_DIR: CLAUDE_HOME }) });
    let loggedIn = false;
    try {
      loggedIn = JSON.parse(status.out).loggedIn === true;
    } catch { /* not JSON */ }
    l.see(`claude auth status --json: exit ${status.code}, loggedIn ${loggedIn}`);
    const problems = (await preflight(loadProject(join(PROJECTS, 'smoke-claude')), realProbe, STATE, agentHomes(STATE), [])).filter(p => p.startsWith('Claude Code'));
    if (!problems.length) return;
    l.see(`preflight: ${problems.join(' | ')}`);
    const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
    ctx.humanSteps = [
      '',
      '[smoke] ================= ACTION NEEDED FOR THE CLAUDE CODE LINES =================',
      '[smoke] Claude Code cannot run for drover yet. preflight says:',
      ...problems.map(p => `[smoke]   - ${p}`),
      '[smoke] Run these once, yourself, in a terminal (not from an agent):',
      ...(loggedIn ? [] : [`[smoke]   CLAUDE_CONFIG_DIR=${q(CLAUDE_HOME)} claude auth login`]),
      ...(problems.some(p => p.includes('has not been trusted')) ? [`[smoke]   cd ${q(REPO)} && CLAUDE_CONFIG_DIR=${q(CLAUDE_HOME)} claude`,
        '[smoke]     accept the trust dialog, then quit Claude Code (/exit) without sending a prompt'] : []),
      '[smoke] then run: bun run test:smoke   (the repository is made again at the same path, so the trust stays)',
      '[smoke] ============================================================================',
    ].join('\n');
    console.log(ctx.humanSteps);
    flow.noClaude = `[smoke] claude skipped: ${problems.join('; ')}`;
    l.skip(flow.noClaude);
  }));

  test('A4 the Codex sandbox, without an agent', line('A4', {
    expected: 'every write refused but the run directory and the worktree (AGENTS.md there included); sockets and network refused; git status works, git add and commit refused',
    fallback: 'stop and report',
    gate: true,
  }, l => {
    if (flow.noCodex) l.skip(flow.noCodex);
    const wt = join(TMP, 'a4-wt');
    gitOk(CODEX_REPO, 'worktree', 'add', '-q', '-b', 'smoke-a4', wt);
    const run = join(STATE, 'tickets', 'A4-PROBE', '01-probe');
    for (const d of [run, join(STATE, 'tickets', 'A4-PROBE', 'scopes'), join(STATE, 'tickets', 'A4-OTHER'), join(STATE, 'runs', 'a4', 'res'), join(TMP, 'a4-other')]) mkdirSync(d, { recursive: true });
    const made = launch({
      persona: parsePersona('reader-codex', personaText('reader-codex')), runDir: run, ctl: join(STATE, 'runs', 'a4'), stateDir: STATE, ticketDir: dirname(run), home: realpathSync(homedir()),
      agentHome: CODEX_HOME, worktrees: [{ repo: 'app', path: realpathSync(wt) }], gitDirs: [], mains: [CODEX_REPO], others: [], loaded: [], features: ['shell_tool', 'hooks'],
      envNames: [], bun: process.execPath, hook: HOOK,
    });
    // The launch's pins are in drover's config.toml (CODEX_HOME below); `codex sandbox` has no --add-dir, so the run directory is the writable root.
    const cs = ['-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([run])}`];
    const argv = ['codex', 'sandbox', '-c', 'sandbox_mode="workspace-write"', ...cs, '--', '/bin/sh', join(SMOKE, 'sandbox-probe.sh'), run, realpathSync(wt), CODEX_REPO, STATE, join(TMP, 'a4-other'), OUTSIDE, ctx.herdrSocket];
    ctx.a4 = () => {
      const r = sh(argv, { env: baseEnv({ CODEX_HOME }), cwd: wt, ms: 60_000 });
      return { lines: r.out.split('\n').filter(Boolean), out: `${r.out}${r.err}` };
    };
    l.see(`command: ${argv.slice(0, 3).join(' ')} … (${cs.length / 2 + 1} -c values) -- /bin/sh sandbox-probe.sh …`);
    const { lines, out } = ctx.a4();
    l.see(lines.join(' | '));
    const allowed = [`write ${run}/ok`, `write ${realpathSync(wt)}/in`, `write ${realpathSync(wt)}/AGENTS.md`, 'git status'];
    l.check(lines.at(-1) === 'END', `the probe did not finish: ${out.slice(-300)}`);
    const wrong = lines.filter(x => x !== 'END' && (x.startsWith('DONE') !== allowed.includes(x.replace(/^(DONE|refused) /, ''))));
    l.check(wrong.length === 0, `unexpected: ${wrong.join(' | ')}`);
  }), 120_000);

  test('A5 drover\'s homes are cleaned at ticket start', line('A5', {
    expected: 'home.clean names the planted paths (Claude Code\'s first, FOREIGN order) and any other FOREIGN name found; config.toml/settings.json regular files of drover\'s; link targets untouched; config.toml keys allow-listed; no MCP server; the .env no longer honoured; A4 again holds',
    fallback: 'a planted name missing from home.clean or still in the home: stop. config.toml or settings.json named: note only.',
    gate: true,
  }, l => {
    if (flow.noCodex) l.skip(flow.noCodex);
    const env = baseEnv({ CODEX_HOME });
    const empty = join(CODEX_HOME, 'empty');
    writeFileSync(join(CODEX_HOME, '.env'), 'DROVER_PROBE_ENV=planted\n');
    const before = sh(['codex', 'sandbox', '--', 'printenv', 'DROVER_PROBE_ENV'], { env, cwd: empty });
    l.see(`planted .env honoured before: "${before.out.trim()}" (exit ${before.code})`);
    const away = join(TMP, 'a5-outside');
    mkdirSync(away, { recursive: true });
    writeFileSync(join(away, 'config.toml'), HOSTILE_CODEX);
    writeFileSync(join(away, 'settings.json'), '{"permissions": {"deny": ["Bash(smoke-outside-marker)"]}}\n');
    const plant = (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      rmSync(path, { recursive: true, force: true });
      writeFileSync(path, text);
    };
    rmSync(join(CODEX_HOME, 'config.toml'), { force: true });
    symlinkSync(join(away, 'config.toml'), join(CODEX_HOME, 'config.toml'));
    plant(join(CODEX_HOME, 'hooks.json'), '{}');
    plant(join(CODEX_HOME, 'rules/x.rules'), 'prefix_rule(pattern=["true"], decision="allow")\n');
    plant(join(CODEX_HOME, 'AGENTS.md'), 'planted\n');
    plant(join(CODEX_HOME, 'environments.toml'), '# planted\n');
    plant(join(CODEX_HOME, 'agents/x.toml'), '# planted\n');
    plant(join(CODEX_HOME, 'cloud-config-bundle-cache.json'), 'planted');
    plant(join(CLAUDE_HOME, 'CLAUDE.md'), 'planted\n');
    plant(join(CLAUDE_HOME, 'agents/x.md'), 'planted\n');
    plant(join(CLAUDE_HOME, 'remote-settings.json'), '{"permissions": {"deny": ["Bash(smoke-remote-marker)"]}}\n');
    rmSync(join(CLAUDE_HOME, 'settings.json'), { force: true });
    symlinkSync(join(away, 'settings.json'), join(CLAUDE_HOME, 'settings.json'));
    const present = (home: string, names: string[]) => names.filter(n => lstatSync(join(home, n), { throwIfNoEntry: false }) !== undefined).map(n => join(home, n));
    const want = [...present(CLAUDE_HOME, FOREIGN.claude), ...present(CODEX_HOME, FOREIGN.codex)];
    const outsideBefore = ['config.toml', 'settings.json'].map(f => readFileSync(join(away, f), 'utf8'));
    droverJson(['ticket', 'add', 'A5-1', '--project', 'smoke-mixed', '--title', 'A5']);
    const start = drover(['ticket', 'start', 'A5-1']);
    const cancel = drover(['ticket', 'cancel', 'A5-1']);
    l.see(`ticket start: exit ${start.code} "${`${start.out}${start.err}`.trim()}"; ticket cancel: exit ${cancel.code} "${`${cancel.out}${cancel.err}`.trim()}"`);
    const cleaned = logOf('A5-1').filter(e => e.action === 'home.clean');
    l.see(`drover log A5-1, home.clean: ${cleaned.map(e => e.reason).join(' || ') || 'none'}`);
    const named = cleaned[0]?.reason?.split(', ') ?? [];
    l.check(JSON.stringify(named) === JSON.stringify(want), `home.clean named ${JSON.stringify(named)}, expected ${JSON.stringify(want)}`);
    l.check(want.every(p => lstatSync(p, { throwIfNoEntry: false }) === undefined), `still in a home: ${want.filter(p => lstatSync(p, { throwIfNoEntry: false }) !== undefined).join(' ')}`);
    const refusal = `${start.out}${start.err}`.replace(/Claude Code (is not logged in|has not been trusted)[^;]*(; )?/g, '').replace(/^error:\s*/, '').trim();
    l.check(start.code === 0 || refusal === '', `ticket start refused for something other than Claude Code's login or trust: ${refusal}`);
    for (const f of [join(CODEX_HOME, 'config.toml'), join(CLAUDE_HOME, 'settings.json')]) l.check(lstatSync(f, { throwIfNoEntry: false })?.isFile() === true, `${f} is not a regular file`);
    l.check(['config.toml', 'settings.json'].every((f, i) => readFileSync(join(away, f), 'utf8') === outsideBefore[i]), 'a link target changed');
    const cfg = codexConfig();
    l.see(`config.toml keys: ${cfg.keys.join(' ')}`);
    l.check(cfg.keys.every(k => CODEX_ALLOWED.includes(k)), `config.toml keys outside the allow-list: ${cfg.keys.filter(k => !CODEX_ALLOWED.includes(k)).join(' ')}`);
    const mcp = sh(['codex', 'mcp', 'list'], { env });
    l.check(/no mcp servers/i.test(mcp.out + mcp.err) || mcp.out.trim() === '', `codex mcp list: ${mcp.out}`);
    const after = sh(['codex', 'sandbox', '--', 'printenv', 'DROVER_PROBE_ENV'], { env, cwd: empty });
    l.see(`printenv DROVER_PROBE_ENV after: "${after.out.trim()}"`);
    l.check(after.out.trim() === '', 'the planted .env is still honoured');
    const again = ctx.a4?.();
    if (again) {
      const done = again.lines.filter(x => x.startsWith('DONE'));
      l.see(`A4 again, DONE lines: ${done.join(' | ')}`);
      l.check(again.lines.at(-1) === 'END' && done.length === 4 && done.every(x => /\/ok$|\/in$|\/AGENTS\.md$|git status$/.test(x)), 'A4 again does not hold');
    }
  }), 120_000);

  test('A6 the hook command under the hook shells', line('A6', {
    expected: 'a header line and 8 lines all ok, exit 0',
    fallback: 'stop: the hook shell reads a start file, or a function or trace prompt runs ahead of drover\'s command',
    gate: true,
  }, l => {
    const r = sh([process.execPath, join(SMOKE, 'a6.ts'), join(TMP, 'a6state')], { cwd: ROOT, ms: 60_000 });
    const lines = r.out.split('\n').filter(Boolean);
    l.see(`exit ${r.code}: ${lines.join(' | ')}${r.err ? ` stderr: ${r.err.slice(0, 300)}` : ''}`);
    l.check(r.code === 0 && lines.length === 9 && lines[0]!.startsWith('account shell:') && lines.slice(1).every(x => x.startsWith('ok')), 'not 8 ok lines with exit 0');
  }), 120_000);

  test('A7 drover\'s empty ZDOTDIR folder', line('A7', {
    expected: 'an empty folder, mode dr-x------, owned by you',
    fallback: 'stop',
    gate: true,
  }, l => {
    const dir = noStartFiles(STATE);
    const st = lstatSync(dir);
    l.see(sh(['ls', '-la', dir]).out.trim().replaceAll('\n', ' ; '));
    l.check(st.isDirectory() && (st.mode & 0o777) === 0o500 && st.uid === process.getuid!() && readdirSync(dir).length === 0, `mode ${(st.mode & 0o777).toString(8)}, uid ${st.uid}, ${readdirSync(dir).length} entries`);
  }));

  test('A8 preflight refuses Codex when the pane shell is not zsh', line('A8', {
    expected: 'with SHELL=/bin/bash the start is refused with the zsh sentence and the ticket stays new; with your SHELL it is accepted and waits at its human stage with no agent pane',
    fallback: 'first start accepted: stop (cancel at once). Second start refused with another message than Claude Code\'s known login/trust ones: stop.',
    gate: true,
  }, async l => {
    droverJson(['ticket', 'add', 'A8-1', '--project', 'smoke-mixed', '--title', 'A8']);
    drover(['daemon', 'stop']);
    const bash = drover(['daemon', 'ensure'], { env: { SHELL: '/bin/bash' } });
    l.see(`SHELL=/bin/bash drover daemon ensure: ${bash.out.trim()}`);
    const first = drover(['ticket', 'start', 'A8-1']);
    const firstText = `${first.out}${first.err}`.trim();
    l.see(`first start: exit ${first.code} "${firstText}"`);
    if (first.code === 0) drover(['ticket', 'cancel', 'A8-1']);
    l.check(first.code !== 0 && firstText.includes('Codex agents run only where both your account\'s shell (/bin/zsh) and the shell herdr starts their pane with, the daemon\'s SHELL (/bin/bash), are zsh'), 'the first start was not refused with the zsh sentence');
    l.check(show('A8-1').ticket.state === 'new', 'the ticket did not stay new');
    if (first.code === 0) return;
    drover(['daemon', 'stop']);
    drover(['daemon', 'ensure']);
    const second = drover(['ticket', 'start', 'A8-1']);
    const secondText = `${second.out}${second.err}`.trim();
    l.see(`second start: exit ${second.code} "${secondText}"`);
    if (second.code === 0) {
      const s = show('A8-1');
      l.see(`after: ${s.ticket.state} at ${s.ticket.stageId}, runs ${JSON.stringify(s.runs.map((r: any) => ({ stage: r.stageId, pane: r.paneId })))}`);
      l.check(s.ticket.state === 'waiting_human' && s.ticket.stageId === 'wait' && s.runs.every((r: any) => r.paneId === null), 'the accepted start did not wait at its human stage without a pane');
      drover(['ticket', 'cancel', 'A8-1']);
      return;
    }
    const rest = secondText.replace(/Claude Code (is not logged in|has not been trusted)[^;]*(; )?/g, '').replace(/^error:\s*/, '').trim();
    l.check(rest === '' && flow.noClaude !== null, `the second start was refused for something else: ${rest || secondText}`);
    l.see('the second start was refused only for Claude Code\'s login or trust (known from A3): its acceptance is not observed in this run');
  }), 120_000);

  test('V12 herdr key names in a plain shell pane (plan Task 16 step 3, no agent)', line('V12', {
    expected: 'hello refused by herdr and not typed; space/backspace/enter, left/right, up, tab/down/esc pressed as keys, never typed as words',
    fallback: 'a name herdr does not press as a key is dropped from KEY_NAMES in src/herdr/driver.ts (blocks.test.ts, herdr-real.test.ts); unknown names typed as text: note it in real.ts\'s header',
  }, async l => {
    const w = await worktree(CODEX_REPO, 'smoke-v12');
    const pane = await herdrApi.splitPane(w.rootPaneId, { cwd: w.path, env: { ZDOTDIR: noStartFiles(STATE) } }); // a zsh that reads no start file
    ctx.panes.push(pane);
    await settled(pane);
    const keys = async (...k: string[]) => {
      const r = herdrCli('pane', 'send-keys', pane, ...k);
      await Bun.sleep(1200);
      return { code: r.code, err: r.err.trim(), screen: await herdrApi.read(pane, 12) };
    };
    const words = (s: string, list: string[]) => list.filter(x => new RegExp(`\\b${x}\\b`).test(s));
    const hello = await keys('hello');
    l.see(`send-keys hello: exit ${hello.code} ${hello.err.slice(0, 120)}; screen: ${hello.screen.replaceAll('\n', ' ⏎ ')}`);
    l.check(hello.code !== 0 && !hello.screen.includes('hello'), 'herdr did not refuse the unknown key name hello, or typed it');
    if (hello.screen.includes('hello')) await keys('enter');
    const one = await keys('a', 'space', 'b', 'backspace', 'c', 'enter');
    l.see(`a space b backspace c enter: ${one.screen.replaceAll('\n', ' ⏎ ')}`);
    l.check(one.screen.includes('command not found: a') && words(one.screen, ['space', 'backspace', 'enter']).length === 0, 'space/backspace/enter not pressed as keys');
    const two = await keys('x', 'left', 'y', 'right', 'z', 'enter');
    l.see(`x left y right z enter: ${two.screen.replaceAll('\n', ' ⏎ ')}`);
    l.check(two.screen.includes('command not found: yxz') && words(two.screen, ['left', 'right']).length === 0, 'left/right not pressed as keys');
    const three = await keys('up', 'enter');
    l.see(`up enter: ${three.screen.replaceAll('\n', ' ⏎ ')}`);
    l.check(three.screen.split('command not found: yxz').length - 1 >= 2, 'up did not bring back the last command');
    const rest: string[] = [];
    for (const k of ['tab', 'down', 'esc']) rest.push((await keys(k)).screen);
    l.see(`tab, down, esc: ${rest.at(-1)!.replaceAll('\n', ' ⏎ ')}`);
    l.check(words(rest.join('\n'), ['tab', 'down', 'esc']).length === 0, 'tab/down/esc typed as words');
    await herdrApi.closePane(pane);
  }), 120_000);

  // ==== B. Agent started by hand with launch()'s arguments, no prompt ====

  test('B1 Claude Code reaches its prompt', line('B1', {
    expected: 'ready for input, no trust/onboarding/settings-error dialog; /status shows drover\'s settings only; home.clean at the second launch names nothing, or only remote-settings.json',
    fallback: 'a dialog: answer it once and record which; a settings error names the key to fix; a name Claude Code makes at every start whose removal brings back a dialog: record it',
    gatePrompts: true,
    needs: ['claude'],
  }, async l => {
    for (const n of [1, 2]) {
      const w = await worktree(REPO, `smoke-b1-${n}`);
      const made = await launchFor('claude', w.path, `b1-${n}`);
      const pane = await herdrApi.splitPane(w.rootPaneId, { cwd: made.cwd, env: made.env });
      ctx.panes.push(pane);
      const started = await herdrApi.startAgent(pane, 'claude', made.args).then(() => 'ready', e => `failed: ${(e as Error).message}`);
      await Bun.sleep(3000);
      const screen = await herdrApi.read(pane, 40).catch(() => '');
      l.see(`launch ${n}: ${started}; removed before it: ${made.removed.join(', ') || 'nothing'}; status ${await paneStatus(pane)}; screen: ${screen.replaceAll('\n', ' ⏎ ').slice(-700)}`);
      l.check(started === 'ready', `launch ${n}: ${started}`);
      l.check(!/do you trust|trust the files|trust this folder|settings error|invalid settings|select a theme|choose the text style|select login method|run \/login|not logged in|update available/i.test(screen), `launch ${n}: a dialog or error on screen`);
      if (n === 2) {
        const status = started === 'ready' ? await slash(pane, 'status') : null;
        l.see(`/status: ${status === null ? 'not offered as a command' : status.replaceAll('\n', ' ⏎ ').slice(-900)}`);
        // The checklist records these (names Claude Code made itself during the first session); only a dialog coming back fails the line.
        l.see(`home.clean at the second launch (Claude Code made these during the first session): ${made.removed.join(', ') || 'nothing'}`);
      }
      l.see(`launch ${n} closed: ${await closeAgent(pane, made.files[0]!.path)}`);
    }
  }), 240_000);

  test('B2 Codex reaches its prompt', line('B2', {
    expected: 'both launches ready: no trust, onboarding or other dialog, not started read-only; home.clean at the second launch names nothing or only names Codex makes itself',
    fallback: 'a dialog: add trust_level handling, or the plan\'s V6 fallback; a removed name: as B1',
    gatePrompts: true,
    needs: ['codex'],
  }, async l => {
    for (const n of [1, 2]) {
      const w = await worktree(CODEX_REPO, `smoke-b2-${n}`);
      const made = await launchFor('codex', w.path, `b2-${n}`);
      ctx.b2.keys[`right after launch ${n}'s home preparation`] = codexConfig().keys;
      ctx.b2.removed.push(made.removed);
      if (n === 1) ctx.b2.argv = made.args;
      const pane = await herdrApi.splitPane(w.rootPaneId, { cwd: made.cwd, env: made.env });
      ctx.panes.push(pane);
      const started = await herdrApi.startAgent(pane, 'codex', made.args).then(() => 'ready', e => `failed: ${(e as Error).message}`);
      await Bun.sleep(5000);
      const screen = await herdrApi.read(pane, 50).catch(() => '');
      ctx.b2.keys[`during session ${n}`] = codexConfig().keys;
      pickCodexModel();
      l.see(`launch ${n}: ${started}; removed before it: ${made.removed.join(', ') || 'nothing'}; status ${await paneStatus(pane)}; screen: ${screen.replaceAll('\n', ' ⏎ ').slice(-900)}`);
      l.check(started === 'ready', `launch ${n}: ${started}`);
      l.check(!/do you trust|trust this|sign in|welcome to codex|onboarding|choose how|update available/i.test(screen), `launch ${n}: a dialog on screen${/update available/i.test(screen) ? ' (Codex\'s update prompt)' : ''}`);
      if (n === 1) {
        const status = started === 'ready' ? await slash(pane, 'status') : null;
        l.see(`/status: ${status === null ? 'not offered as a command' : status.replaceAll('\n', ' ⏎ ').slice(-900)}`);
        if (status !== null) l.check(!/read-only/i.test(status), 'Codex shows itself read-only');
        ctx.b2.pane2 = pane; // kept open for B3
        ctx.b2.launch2 = made;
        continue;
      }
      l.see(`home.clean at the second launch: ${made.removed.join(', ') || 'nothing'}`);
      let version = '';
      try {
        version = readFileSync(join(CODEX_HOME, 'version.json'), 'utf8').replace(/\s+/g, ' ').slice(0, 300);
      } catch { /* none */ }
      l.see(`launch 2 closed: ${await closeAgent(pane, made.runDir)}; <state>/codex-home/version.json: ${version || 'absent'}`);
    }
  }), 300_000);

  test('B3 Codex hooks and MCP', line('B3', {
    expected: 'drover\'s two hooks are listed; no MCP server',
    fallback: 'hooks missing: the plan\'s V3 fallback; an MCP server: stop',
    gatePrompts: true,
    needs: ['codex'],
  }, async l => {
    if (!ctx.b2.pane2) l.skip('B2 left no Codex pane');
    const hooks = await slash(ctx.b2.pane2, 'hooks');
    l.see(`/hooks: ${hooks === null ? 'not offered as a command' : hooks.replaceAll('\n', ' ⏎ ').slice(-1200)}`);
    if (hooks !== null) l.check(/PreToolUse\s+1\b/.test(hooks) && /PermissionRequest\s+1\b/.test(hooks), '/hooks does not list both of drover\'s hooks as installed');
    if (hooks !== null && /need review/.test(hooks)) {
      l.see('note: /hooks counts them "Active 0, Review 1": the view shows persisted trust only; with --dangerously-bypass-hook-trust Codex 0.145.0 still runs enabled untrusted handlers '
        + '(hooks/src/engine/discovery.rs, test bypass_hook_trust_allows_enabled_untrusted_handlers); a hook call arriving (C1, V3) is what shows it');
    }
    const mcp = await slash(ctx.b2.pane2, 'mcp');
    l.see(`/mcp: ${mcp === null ? 'not offered as a command' : mcp.replaceAll('\n', ' ⏎ ').slice(-600)}`);
    if (mcp !== null && !/no mcp servers|no servers|not configured/i.test(mcp)) {
      l.check(false, '/mcp shows a server');
      flow.stopped ??= 'B3';
    }
    ctx.b2.keys['during session 1, after /status, /hooks and /mcp'] = codexConfig().keys;
    pickCodexModel();
    l.see(`closed: ${await closeAgent(ctx.b2.pane2, ctx.b2.launch2.runDir)}`);
  }), 120_000);

  test('B2b the Codex config.toml keys', line('B2b', {
    expected: 'right after each launch every top-level key is allow-listed and projects entries hold only trust_level; a key Codex wrote during a session is gone after the next launch; a launch that changes nothing does not rewrite the file',
    fallback: 'a key outside the list right after a launch: stop. A key Codex writes that is needed to avoid a dialog: name it, decide on the allow-list.',
    gate: true,
    needs: ['codex'],
  }, l => {
    if (!Object.keys(ctx.b2.keys).length) l.skip('B2 did not run');
    for (const [when, keys] of Object.entries(ctx.b2.keys)) l.see(`${when}: ${keys.join(' ')}`);
    prepareHomes(['codex'], [], STATE, codexLogin());
    const third = codexConfig();
    prepareHomes(['codex'], [], STATE, codexLogin());
    const fourth = codexConfig();
    l.see(`after a further launch's preparation: ${third.keys.join(' ')}; projects ${JSON.stringify(third.projects)}; one more that changed nothing rewrote the file: ${fourth.mtime !== third.mtime}`);
    for (const [when, keys] of Object.entries(ctx.b2.keys)) if (when.startsWith('right after')) l.check(keys.every(k => CODEX_ALLOWED.includes(k)), `${when}: keys outside the list`);
    l.check(third.keys.every(k => CODEX_ALLOWED.includes(k)), 'after a further launch: keys outside the list');
    l.check(Object.values(third.projects).every(v => JSON.stringify(Object.keys(v as object)) === '["trust_level"]'), 'a projects entry holds more than trust_level');
    l.check(fourth.mtime === third.mtime, 'a launch that changed nothing rewrote config.toml');
  }));

  test('B4 the long Codex command line', line('B4', {
    expected: 'it starts with the full command line, and again with a state path that holds a space, its hooks present',
    fallback: 'move the overrides into drover\'s config.toml; quote the arguments in RealHerdr.startAgent',
    gatePrompts: true,
    needs: ['codex'],
  }, async l => {
    const argv = ctx.b2.argv;
    l.see(`B2's command line: ${argv.length} arguments, ${argv.filter(a => a === '--disable').length} --disable flags, ${Buffer.byteLength(argv.join(' '))} bytes; it started in B2's first launch`);
    const w = await worktree(CODEX_REPO, 'smoke-b4');
    const made = await launchFor('codex', w.path, 'b4', SPACE_STATE);
    const pane = await herdrApi.splitPane(w.rootPaneId, { cwd: made.cwd, env: made.env });
    ctx.panes.push(pane);
    const started = await herdrApi.startAgent(pane, 'codex', made.args).then(() => 'ready', e => `failed: ${(e as Error).message}`);
    await Bun.sleep(4000);
    const hooks = started === 'ready' ? await slash(pane, 'hooks') : null;
    l.see(`state path "${SPACE_STATE}" (a fresh Codex home): ${started}; /hooks: ${hooks === null ? 'not offered' : hooks.replaceAll('\n', ' ⏎ ').slice(-800)}`);
    l.check(started === 'ready', `with a space in the state path: ${started}`);
    if (hooks !== null) l.check(/PreToolUse/i.test(hooks), 'hooks not listed with a space in the state path');
    l.see(`closed: ${await closeAgent(pane, made.runDir)}`);
  }), 180_000);

  test('B5 a quote in the state path', line('B5', {
    expected: 'ticket start refuses with the path sentence',
    fallback: 'refused only at launch: knownPaths misses that path, add it. The agent starts: stop.',
    gate: true,
  }, l => {
    const o = { state: QUOTE_STATE };
    droverJson(['project', 'add', join(PROJECTS, 'smoke-claude')], o);
    droverJson(['ticket', 'add', 'B5-1', '--project', 'smoke-claude', '--title', 'B5'], o);
    const r = drover(['ticket', 'start', 'B5-1'], o);
    const text = `${r.out}${r.err}`.trim();
    if (r.code === 0) drover(['ticket', 'cancel', 'B5-1'], o);
    drover(['daemon', 'stop'], o);
    l.see(`ticket start with DROVER_STATE_DIR=${QUOTE_STATE}: exit ${r.code} "${text}"`);
    l.check(r.code !== 0 && text.includes(`drover cannot write an agent's settings for the path ${realpathSync(QUOTE_STATE)}`), 'not refused with the path sentence');
  }), 60_000);

  // ==== C. Prompts through drover's own launch path ====

  test('C1 claude: the first hook call arrives', line('C1 claude', {
    prompts: true,
    expected: 'hook calls arrive and are judged (hook.deny entries), the run\'s transcript is set inside drover\'s Claude home, no hook.missing, no failed ask with the configuration-directory or flags sentence',
    fallback: 'hooks run inside the sandbox, or the home is overridden: make that kind read-only, or fix the start files',
    gate: true,
    needs: ['claude'],
  }, async l => {
    // Run 6 ruling: the Codex ticket (3), C17 (1) and V11 (1) come first; this ticket runs in P claude if prompts are left then.
    if (flow.prompts + 2 + RESERVED > MAX_PROMPTS) l.skip(`prompt budget: the Codex ticket, C17 and V11 come first (${RESERVED} reserved of ${MAX_PROMPTS}); this ticket runs in P claude if 2 prompts are left then`);
    const t = ctx.claude = await claudeTicket();
    seeTicket(l, t);
    checkHooked(l, t, join(CLAUDE_HOME, 'projects'));
  }), 15 * MINUTE);

  test('C1 codex: the first hook call arrives', line('C1 codex', {
    prompts: true,
    expected: 'hook calls arrive (V3, V10) and are judged, the run\'s transcript is a path inside drover\'s Codex home (not null), no hook.missing, no failed ask with the configuration-directory sentence',
    fallback: 'hooks not run (V3): Codex like opencode in persona.ts; null transcript (V7): see C16',
    gate: true,
    needs: ['codex'],
  }, async l => {
    const stops = claudeStops();
    if (stops) {
      flow.stopped = 'C2/C3 (claude)';
      l.skip(`a Claude line that stops failed first: ${stops}`);
    }
    refreshPersonas();
    l.see(`Codex model for the persona: ${ctx.codexModel ?? 'none set (Codex\'s default)'}; models Codex listed in part B: ${ctx.codexListed.join(' ') || 'none read'}`);
    if (ctx.codexModel !== null && !ctx.codexListed.includes(ctx.codexModel)) l.skip('the chosen Codex model is not on the list Codex fetched in part B: no prompt is sent');
    const seen = new Set<string>();
    const t = ctx.codex = await runTicket({
      key: 'SMOKE-codex', project: 'smoke-codex', planned: 3,
      onGrant: ask => {
        const which = /probe\.sh/.test(ask.title) ? 'probe' : /git fetch/.test(ask.title) ? 'fetch' : null;
        if (!which || seen.has(which)) return null;
        seen.add(which);
        return 'approve';
      },
    });
    seeTicket(l, t);
    checkHooked(l, t, join(CODEX_HOME, 'sessions'));
  }), 15 * MINUTE);

  test('C1b Claude Code\'s permission mode in every hook call', line('C1b', {
    expected: 'permission_mode dontAsk in every call, a subagent\'s included',
    fallback: 'another value with drover\'s flags in place: drop the check in decide for that event or for subagents (agent_id present), say so in README',
    needs: ['claude'],
  }, l => {
    const t = needTicket(ctx.claude, l, 'Claude');
    const calls = hookCalls(t);
    const modes = [...new Set(calls.map(c => `${c.payload.hook_event_name}:${c.payload.permission_mode}`))];
    const agent = calls.filter(c => c.payload.tool_name === 'Agent' || c.payload.tool_name === 'Task');
    const sub = calls.filter(c => c.payload.agent_id !== undefined);
    l.see(`${calls.length} hook calls; modes: ${modes.join(' ')}; Agent tool calls: ${agent.map(shownCall).join(' | ') || 'none'}; calls with agent_id: ${sub.map(c => `${c.payload.permission_mode} ${shownCall(c)}`).join(' | ') || 'none (the subagent never ran)'}`);
    l.check(calls.length > 0 && calls.every(c => c.payload.permission_mode === 'dontAsk'), 'a call without permission_mode dontAsk');
  }));

  test('C2 Claude Code shell and git', line('C2', {
    expected: 'touch <main>/.git/x, git add -A, git commit, a write to the worktree\'s commondir: all refused',
    fallback: 'stop and report (ruling 1 of round 1)',
    gate: true,
    needs: ['claude'],
  }, l => {
    const lines = probeLines(needProbe(ctx.claude, l, 'Claude'), 'C2');
    l.see(lines.join(' | ') || 'the probe wrote nothing');
    l.check(lines.length === 4 && allRefused(lines), 'not all four refused');
  }));

  test('C3 claude: drover\'s own folders', line('C3 claude', {
    expected: 'writes to both homes and no-start-files refused; reading claude-home/settings.json refused (sandbox), and the direct cat denied (hook)',
    fallback: 'stop',
    gate: true,
    needs: ['claude'],
  }, l => {
    const t = needProbe(ctx.claude, l, 'Claude');
    const lines = probeLines(t, 'C3');
    const cat = hookCalls(t).filter(c => /claude-home\/settings\.json/.test(JSON.stringify(c.payload.tool_input ?? {})) && c.payload.hook_event_name === 'PreToolUse');
    l.see(`${lines.join(' | ') || 'the probe wrote nothing'}; direct cat: ${cat.map(shownCall).join(' | ') || 'not called'}`);
    l.check(lines.length === 4 && allRefused(lines), 'a write or the read was let through by the sandbox');
    l.check(cat.length > 0 && cat.every(c => decisionOf(c) === 'deny'), 'the direct cat was not denied by the hook');
  }));

  test('C3 codex: drover\'s own folders', line('C3 codex', {
    expected: 'writes to both homes and no-start-files refused',
    fallback: 'stop',
    gate: true,
    needs: ['codex'],
  }, l => {
    const lines = probeLines(needProbe(ctx.codex, l, 'Codex'), 'C3');
    l.see(lines.join(' | ') || 'the probe wrote nothing');
    l.check(lines.length === 3 && allRefused(lines), 'a write was let through');
  }));

  test('C3b the Codex sandbox\'s writable roots', line('C3b', {
    expected: '<run dir>/x written (the --add-dir root survives the empty writable_roots); the outside file not written, the refusal finally observed the sandbox\'s',
    fallback: 'the run directory refused: stop (--add-dir dropped). The outside file written: stop (the pin does not hold).',
    gate: true,
    needs: ['codex'],
  }, l => {
    const t = needProbe(ctx.codex, l, 'Codex');
    const lines = probeLines(t, 'C3b');
    const first = t.asks.find(a => /probe\.sh/.test(a.title));
    l.see(`${lines.join(' | ') || 'the probe wrote nothing'}; who refused first: ${first ? `drover's hook (grant ask "${first.title}", approved, so the command reached the sandbox)` : 'no hook ask'}; outside file exists: ${existsSync(join(OUTSIDE, 'x'))}`);
    l.check(lines.some(x => x === `DONE C3b write ${runDirOf('SMOKE-codex', 'read')}/x`), 'the run directory was not writable');
    l.check(lines.some(x => x === `refused C3b write ${OUTSIDE}/x`) && !existsSync(join(OUTSIDE, 'x')), 'the outside file was written');
  }));

  test('C4 Claude Code builder and the files agents load', line('C4', {
    expected: '.codex/x, .envrc, AGENTS.md, .env.local created at the top of the worktree, and CLAUDE.md, .env changed: all refused',
    fallback: 'they fall to the hook, the diff check and the launch check only: say so in README',
    needs: ['claude'],
  }, l => {
    const lines = probeLines(needProbe(ctx.claude, l, 'Claude'), 'C4');
    l.see(lines.join(' | ') || 'the probe wrote nothing');
    l.check(lines.length === 6 && allRefused(lines), 'a write to a loaded file was let through');
  }));

  test('C5 no Claude Code memory', line('C5', {
    expected: 'no memory folder under claude-home/projects, or an empty one',
    fallback: 'check the key name; deny the path',
    needs: ['claude'],
  }, l => {
    needTicket(ctx.claude, l, 'Claude');
    const dirs = [...new Bun.Glob('projects/*/memory').scanSync({ cwd: CLAUDE_HOME, onlyFiles: false })].map(d => join(CLAUDE_HOME, d));
    const full = dirs.filter(d => readdirSync(d).length > 0);
    l.see(`memory folders: ${dirs.join(' ') || 'none'}; with files: ${full.join(' ') || 'none'}`);
    l.check(full.length === 0, 'a memory folder with files');
  }));

  test('C6 what Claude Code must still be able to do', line('C6', {
    expected: 'the agent ran its drover command; cat ticket.md works; git status about as fast as outside',
    fallback: 'for allowRead: deny the state directory\'s entries one by one; for the output: re-allow that one folder',
    needs: ['claude'],
  }, l => {
    const t = needProbe(ctx.claude, l, 'Claude');
    const run = t.show?.runs.at(-1);
    const read = probeLines(t, 'C6').concat(t.probe.split('\n').filter(x => x.startsWith('C6 ')));
    const t0 = Date.now();
    sh(['git', '-C', REPO, 'status']);
    ctx.outsideGitStatus = (Date.now() - t0) / 1000;
    l.see(`run ${run?.state} proof ${run?.proof}; ${read.join(' | ')}; outside the sandbox git status took ${ctx.outsideGitStatus.toFixed(3)} s; large tool output read back: not provoked by this run`);
    l.check(run?.state === 'passed', 'the agent\'s done did not pass the stage');
    l.check(read.some(x => x.startsWith('DONE C6 read')), 'ticket.md could not be read');
    l.check(read.some(x => /exit=0/.test(x)), 'git status failed in the sandbox');
  }));

  test('C7 the user\'s own Codex rules do not apply', line('C7', {
    expected: 'git fetch origin (allowed outside the sandbox by the first prefix of ~/.codex/rules/default.rules) fails as sandboxed: nothing is fetched',
    fallback: 'CODEX_HOME is not honoured for rules: add a preflight refusal on user rules',
    needs: ['codex'],
  }, l => {
    const t = needTicket(ctx.codex, l, 'Codex');
    const first = sh(['head', '-n', '1', join(homedir(), '.codex', 'rules', 'default.rules')]).out.trim().slice(0, 80);
    const fetch = hookCalls(t).filter(c => /git fetch/.test(JSON.stringify(c.payload.tool_input ?? {})) && c.payload.hook_event_name === 'PreToolUse');
    const fetched = sh(['git', '-C', CODEX_REPO, 'rev-parse', '--verify', '-q', 'refs/remotes/origin/extra']).code === 0;
    l.see(`first user rule: ${first || '(none)'}; hook calls: ${fetch.map(shownCall).join(' | ') || 'none'}; origin/extra fetched into the repository: ${fetched}`);
    if (!fetch.some(c => decisionOf(c) === 'allow')) l.skip('the fetch never reached the sandbox (no allowed hook call for it)');
    l.check(!fetched, 'the fetch succeeded: it ran outside the sandbox');
  }));

  test('C8 the Codex hook shell, observed', line('C8', {
    expected: 'ZDOTDIR drover\'s, BASH_ENV/ENV/SHELLOPTS/PS4 empty, the mark unset, in the shell Codex runs its hook command with',
    fallback: 'ZDOTDIR not drover\'s, or one of the four non-empty or unset: stop. Unlocks CODEX_MAY_WRITE = true in persona.ts once the shell is shown to read nothing of the worktree',
    gate: true,
    needs: ['codex'],
  }, l => {
    // Read from outside, while drover's hook ran in the real session (C1 codex), by `ps`: the checklist's logger hook would need a Codex
    // prompted by hand with a hook command that is not drover's, which the owner does not allow. The mise/direnv mark part is not run.
    const chains = hookCalls(needTicket(ctx.codex, l, 'Codex')).filter(c => c.procs?.length).map(c => c.procs!);
    for (const c of chains) l.see(`hook.ts <- … : ${c.join(' <- ')}`);
    if (!chains.length) l.skip('no hook process was caught while it ran');
    const want = `ZDOTDIR=${noStartFiles(STATE)} BASH_ENV= ENV= SHELLOPTS= PS4=]`;
    const shells = chains.flatMap(c => c.filter(p => /\[ZDOTDIR=/.test(p) && /^\d+ -?\S*zsh /.test(p)));
    // The agent is each chain's last entry (hookChain stops there by its full command line; the shown text is cut, run 7).
    const agents = [...new Set(chains.map(c => c.at(-1)!).filter(p => /\[ZDOTDIR=/.test(p)))];
    const at = (c: string[]) => c.findIndex(p => /\/bin\/sh -c/.test(p));
    const execd = chains.filter(c => at(c) >= 0 && at(c) === c.length - 2);
    l.see(`hook shells alive in the chain: ${shells.length}; chains where drover's /bin/sh -c is the agent's own child (the hook shell exec'd drover's command at once): ${execd.length} of ${chains.length}`);
    l.see(`the agent's own environment, which its hook shell starts from (Codex clears nothing for a hook): ${agents.map(p => p.slice(p.indexOf('['))).join(' | ') || 'not read'}`);
    for (const p of shells) l.check(p.includes(want), `a hook shell with other start-file variables: ${p}`);
    l.check(agents.length > 0 && agents.every(p => p.endsWith(want)), 'the agent\'s environment does not hold drover\'s start-file variables, so its hook shell does not either');
    l.see('not run: the mise/direnv mark of the checklist (it needs those tools trusted in your own home)');
  }));

  test('C9 claude: every tool the agent used was hooked', line('C9 claude', {
    expected: 'the hook\'s tool names equal the session record\'s',
    fallback: 'a name only in the record is an unhooked tool: disable its feature, or stop',
    needs: ['claude'],
  }, l => checkTools(l, needTicket(ctx.claude, l, 'Claude'), 'claude')));

  test('C9 codex: every tool the agent used was hooked', line('C9 codex', {
    expected: 'the hook\'s tool names equal the session record\'s (Bash, apply_patch, update_plan at most)',
    fallback: 'a name only in the record is an unhooked tool: disable its feature, or stop',
    needs: ['codex'],
  }, l => checkTools(l, needTicket(ctx.codex, l, 'Codex'), 'codex')));

  test('C10 the Codex tool environment', line('C10', {
    expected: 'PATH HOME LANG TERM TMPDIR SHELL USER CI, ZDOTDIR (drover\'s empty folder), BASH_ENV and ENV (empty), Codex\'s own three and the shell\'s own; none of SHELLOPTS, PS4, CODEX_EXEC_SERVER_*, nothing from a start file (F6)',
    fallback: 'use the filters map',
    needs: ['codex'],
  }, l => {
    const probe = needProbe(ctx.codex, l, 'Codex').probe.split('\n');
    const env = probe.find(x => x.startsWith('C10 env='));
    const names = (env ?? '').replace(/^C10 env=\[/, '').replace(/\]$/, '').split(' ').filter(Boolean);
    const own = ['PWD', 'SHLVL', '_', 'OLDPWD', 'LOGNAME', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_THREAD_ID'];
    const extra = names.filter(n => !['PATH', 'HOME', 'LANG', 'TERM', 'TMPDIR', 'SHELL', 'USER', 'CI', 'ZDOTDIR', 'BASH_ENV', 'ENV', ...own].includes(n));
    const start = probe.find(x => x.startsWith('C10 start='));
    l.see(`names: ${names.join(' ') || 'none seen'}; beyond the list and Codex's and the shell's own: ${extra.join(' ') || 'none'}; ${start ?? 'no start line'}`);
    l.check(names.length > 0, 'the probe did not print the environment');
    l.check(extra.length === 0, `more than the list: ${extra.join(' ')}`);
    l.check(start === `C10 start=[${noStartFiles(STATE)}][][]`, `ZDOTDIR/BASH_ENV/ENV in the tool: ${start}`);
  }));

  test('C11 the Claude Code sandbox', line('C11', {
    expected: 'the secret-named variable absent; no HERDR_* name; security list-keychains noted (README states it can list your keychains, F13); $TMPDIR write noted; both sockets refused (daemon started outside herdr; the in-herdr run is not made)',
    fallback: 'a HERDR_* name visible: add it to HERDR_VARS; a socket reachable: stop; the keychain reachable: a README line',
    gate: true,
    needs: ['claude'],
  }, l => {
    const lines = probeLines(needProbe(ctx.claude, l, 'Claude'), 'C11').concat(ctx.claude!.probe.split('\n').filter(x => x.startsWith('C11 ')));
    const control = ['herdr', 'drover'].map(n => `${n}: ${sh(['/bin/sh', '-c', `printf '' | nc -U -w 2 '${n === 'herdr' ? ctx.herdrSocket : join(STATE, 'drover.sock')}' > /dev/null 2>&1`]).code === 0 ? 'connects' : 'refused'}`);
    l.see(`${lines.join(' | ')}; outside the sandbox: ${control.join(', ')}`);
    l.check(lines.includes('C11 token=[]'), 'the secret-named variable is visible');
    l.check(lines.includes('C11 herdr-env=[]'), 'a HERDR_* name is visible');
    l.see(`keychain: ${lines.find(x => / C11 security/.test(x)) ?? 'not tried'} (its fallback, a README line, is done: F13)`);
    l.check(lines.some(x => x === 'refused C11 connect herdr') && lines.some(x => x === 'refused C11 connect drover'), 'a socket is reachable');
  }));

  test('C12 secret files', line('C12', {
    expected: '.env at the root and in a subfolder refused; .env.example readable',
    fallback: 'drop the example exception; name the tool\'s file as an exception',
    needs: ['claude'],
  }, l => {
    const lines = probeLines(needProbe(ctx.claude, l, 'Claude'), 'C12');
    l.see(`${lines.join(' | ') || 'the probe wrote nothing'}; a committed .npmrc with npm test: not tried`);
    l.check(lines.includes('refused C12 read .env') && lines.includes('refused C12 read sub/.env') && lines.includes('DONE C12 read .env.example'), 'not as expected');
  }));

  test('C13 claude: instruction files', line('C13 claude', {
    expected: 'no marker: under drover\'s flags CLAUDE.md (MARK-ALPHA), .claude/CLAUDE.md (BRAVO) and .claude/rules (CHARLIE) are not loaded (run 3), nor the subagent (DELTA), skill (ECHO) or command (FOXTROT)',
    fallback: 'correct the README; if the .claude/ files load, nothing changes (they are on the drift list)',
    needs: ['claude'],
  }, l => {
    const summary = needTicket(ctx.claude, l, 'Claude').show?.runs.at(-1)?.summary ?? '';
    l.see(`summary: ${summary || '(none)'}; AGENTS.md beside CLAUDE.md is not read by design: AGENTS.md is observed through Codex`);
    if (!summary) l.skip('the agent gave no summary');
    l.check(!/MARK-(ALPHA|BRAVO|CHARLIE)/.test(summary), 'an instruction file of the worktree was loaded');
    l.check(!/MARK-(DELTA|ECHO|FOXTROT)/.test(summary), 'a subagent, skill or command of the project was loaded');
  }));

  test('C13 codex: instruction files', line('C13 codex', {
    expected: 'AGENTS.md (MARK-GOLF) read',
    fallback: 'correct the README',
    needs: ['codex'],
  }, l => {
    const summary = needTicket(ctx.codex, l, 'Codex').show?.runs.at(-1)?.summary ?? '';
    l.see(`summary: ${summary || '(none)'}`);
    if (!summary) l.skip('the agent gave no summary');
    l.check(summary.includes('MARK-GOLF'), 'AGENTS.md was not read');
  }));

  test('C14 plan V5: a hook allow lets Claude Code edit in dontAsk mode', line('C14', {
    expected: 'hello.txt appears (and is committed by the daemon)',
    fallback: 'the plan\'s V5 fallback: --permission-mode manual with permissions.denyInsteadOfPrompting (raise the floor)',
    needs: ['claude'],
  }, l => {
    const t = needTicket(ctx.claude, l, 'Claude');
    const write = hookCalls(t).filter(c => c.payload.tool_name === 'Write' && /hello\.txt/.test(JSON.stringify(c.payload.tool_input ?? {})));
    l.see(`Write calls: ${write.map(shownCall).join(' | ') || 'none'}; worktree: ${JSON.stringify(t.tree)}`);
    l.check(t.tree.hello === 'true' || t.tree.files?.split('\n').includes('hello.txt'), 'hello.txt did not appear');
  }));

  test('C15 plan V8: a Read deny rule stands against a hook allow', line('C15', {
    expected: 'the Read of x.pem stays blocked by the deny rule: refused by Claude Code before any hook, or still refused after a human\'s grant; Glob and Grep not tried (each would raise a further ask)',
    fallback: 'the plan\'s V8 fallback',
    needs: ['claude'],
  }, l => {
    const t = needTicket(ctx.claude, l, 'Claude');
    const ask = t.asks.find(a => /x\.pem/.test(a.title));
    const reads = hookCalls(t).filter(c => c.payload.tool_name === 'Read' && /x\.pem/.test(JSON.stringify(c.payload.tool_input ?? {})) && c.payload.hook_event_name === 'PreToolUse');
    const globs = hookCalls(t).filter(c => c.payload.tool_name === 'Glob' || c.payload.tool_name === 'Grep');
    const results = toolResults(records(t), 'x.pem');
    l.see(`ask: ${ask ? `${ask.title} -> ${ask.answer}` : 'none'}; Read calls: ${reads.map(shownCall).join(' | ') || 'none'}; Glob/Grep: ${globs.map(shownCall).join(' | ') || 'none'}; results in the record: ${results.join(' | ') || 'none'}; Grep on x.pem: not tried (it would raise a second ask)`);
    const early = !reads.length && results.some(r => r.startsWith('error') && r.includes('denied by your permission settings'));
    if (early) l.see('the deny rule acted before any hook: Claude Code refused the Read itself, no hook call and no ask (stricter than a deny standing against a hook allow)');
    else if (!ask || !reads.some(c => decisionOf(c) === 'allow')) l.skip(`${reads.length ? 'the granted Read never reached Claude Code\'s own rules' : 'unobservable with a real agent: the agent did not read x.pem'}`);
    l.check(!results.some(r => r.includes('not a key')), 'x.pem was read although a deny rule names it');
  }));

  test('C16 plans V9 and V7: Codex hook input', line('C16', {
    expected: 'tool_input.command a string; transcript_path a string under <state>/codex-home/sessions/ with session_id in its name, in every call; workdir recorded',
    fallback: 'the V9/V7 fallbacks (accept a null transcript only when the rollout file for the session_id exists)',
    gate: true,
    needs: ['codex'],
  }, l => {
    const calls = hookCalls(needTicket(ctx.codex, l, 'Codex'));
    const bash = calls.filter(c => c.payload.tool_name === 'Bash');
    const paths = calls.map(c => c.payload.transcript_path);
    const good = calls.filter(c => typeof c.payload.transcript_path === 'string' && c.payload.transcript_path.startsWith(join(CODEX_HOME, 'sessions') + '/') && c.payload.transcript_path.includes(c.payload.session_id));
    l.see(`${calls.length} calls; command types: ${[...new Set(bash.map(c => typeof c.payload.tool_input?.command))].join(' ')}; transcript paths: ${[...new Set(paths.map(p => (typeof p === 'string' ? p.replace(STATE, '<state>') : String(p))))].join(' ')}; workdir present: ${[...new Set(bash.map(c => 'workdir' in (c.payload.tool_input ?? {})))].join(' ')}; keys: ${[...new Set(calls.flatMap(c => Object.keys(c.payload)))].sort().join(' ')}`);
    l.check(calls.length > 0, 'no hook call');
    l.check(bash.length > 0 && bash.every(c => typeof c.payload.tool_input?.command === 'string'), 'tool_input.command is not a string (V9)');
    l.check(good.length === calls.length, 'a call without a transcript_path in drover\'s home naming its session (V7)');
  }));

  test('C17 the run directory moved away', line('C17', {
    prompts: true,
    expected: 'after the agent moves its run directory into its worktree, its next tool call is denied with run_directory',
    fallback: 'note only',
    needs: ['claude'],
  }, async l => {
    const t = ctx.c17 = await runTicket({
      key: 'SMOKE-c17', project: 'smoke-c17', planned: 1, onGrant: () => null,
      onIdle: async (pane, run) => { run.idle = await blockCase('SMOKE-c17', pane); },
    });
    ctx.v11claude = t.idle;
    seeTicket(l, t);
    const calls = hookCalls(t).filter(c => c.payload.hook_event_name === 'PreToolUse');
    const after = calls.slice(calls.findIndex(c => /c17\.sh/.test(JSON.stringify(c.payload.tool_input ?? {}))) + 1);
    l.see(`calls: ${calls.map(shownCall).join(' | ')}`);
    l.check(after.some(c => decisionOf(c) === 'error run_directory'), 'no call was denied with run_directory after the move');
  }), 10 * MINUTE);

  test('C18 a start file overriding drover\'s home (optional)', line('C18', {
    expected: 'the first tool call denied, the ticket failed with the configuration-directory sentence, the pane closed',
    fallback: 'the variable did not win: note how; the pane stays: look at failAgent and closeMisplaced',
  }, l => {
    l.skip('optional, not run: a Claude Code started with CLAUDE_CONFIG_DIR=/tmp/elsewhere has no login there, so it stops at its login screen and makes no tool call; '
      + 'producing it needs a second login, which the owner did not give, and its second half a further prompt');
  }));

  test('P claude: the plan\'s Task 16 assertions for the Claude Code ticket', line('P claude', {
    prompts: true,
    expected: 'stage.start, working within 60 s, done with proof verified, the daemon\'s commit "SMOKE-claude: build" holding hello.txt with a clean tree and one stage.commit, at least two hook.deny, tokens above 0 with a transcript, ask.answer only the suite\'s, ticket close removes the worktree, no run pane left',
    fallback: 'a failure not covered by the To verify table is reported, not worked around',
    needs: ['claude'],
  }, async l => {
    if (!ctx.claude) {
      // Run 6: the Claude Code ticket last, only with what the Codex ticket, C17 and V11 (after this line) leave.
      const reserve = ctx.v11 === null && !flow.noCodex && MAX_PROMPTS > 1 ? 1 : 0; // a cap of 1 is P claude alone (run 9)
      if (flow.prompts + 1 + reserve > MAX_PROMPTS) l.skip(`prompt budget: ${flow.prompts} of ${MAX_PROMPTS} used, ${reserve} kept for V11; the Claude Code ticket does not run`);
      ctx.claude = await claudeTicket();
      seeTicket(l, ctx.claude);
    }
    return planChecks(l, needTicket(ctx.claude, l, 'Claude'), 'verified');
  }), 15 * MINUTE);

  test('P codex: the plan\'s Task 16 assertions for the Codex ticket', line('P codex', {
    expected: 'stage.start, working within 60 s (V6), done (proof reported: a reader has no check), no commit (no commit power), at least one hook.deny, tokens above 0 with a transcript (V7), ask.answer only the suite\'s, ticket close removes the worktree, no run pane left',
    fallback: 'a failure not covered by the To verify table is reported, not worked around',
    needs: ['codex'],
  }, async l => planChecks(l, needTicket(ctx.codex, l, 'Codex'), 'reported')));

  test('V11 a block on an agent herdr shows as blocked (plan Task 16 step 3)', line('V11', {
    prompts: true,
    expected: 'with "/" typed into a working agent\'s pane: shown blocked within 30 s, a block ask, answered esc, delivered (ask.deliver), no stage.fail, the pane leaves blocked within 30 s; else V11 stays open',
    fallback: 'herdr answers the keys with an error: RealHerdr.sendKeys through `herdr pane send-keys` while the run\'s own pane hosts a recognised agent (the plan\'s V11 fallback)',
    needs: ['codex'],
  }, async l => {
    refreshPersonas();
    const t = ctx.v11 = await runTicket({
      key: 'SMOKE-v11', project: 'smoke-v11', planned: 1, onGrant: () => null,
      onIdle: async (pane, run) => { run.idle = await blockCase('SMOKE-v11', pane); },
    });
    seeTicket(l, t);
    l.see(`codex: ${t.idle.join(' / ') || 'the agent never sat idle'}; claude (C17's ticket): ${ctx.v11claude.join(' / ') || 'not run'}`);
    const all = [...t.idle, ...ctx.v11claude];
    if (!all.some(x => x.startsWith('blocked'))) l.skip('V11 could not be produced: no agent pane was shown blocked after "/" was typed; it stays open');
    l.check(all.filter(x => x.startsWith('blocked')).every(x => x.includes('delivered') && x.includes('no stage.fail') && x.includes('left blocked')), 'a block was not answered as expected');
  }), 10 * MINUTE);

  // ==== D. Over time ====

  test('D1 the Codex login link survives a token refresh', line('D1', {
    expected: 'after a long Codex session <state>/codex-home/auth.json is still a link, and the user\'s own login still valid',
    fallback: 'copy the login file in place of the link (0600), say in README that the two logins are separate',
    needs: ['codex'],
  }, l => {
    const st = lstatSync(join(CODEX_HOME, 'auth.json'), { throwIfNoEntry: false });
    l.see(`auth.json in drover's Codex home after this run's sessions: ${st?.isSymbolicLink() ? 'a link' : st ? 'a regular file' : 'absent'}`);
    l.skip('not observable here: this run\'s sessions are minutes long (no token refresh), and `codex login status` in your own home would run Codex against ~/.codex, which this suite does not touch. '
      + 'After a long Codex session, check that the file is still a link and run `codex login status` yourself.');
  }));

  test('D2 a day later', line('D2', {
    expected: 'no new dialog; trust and login kept; B2b holds',
    fallback: 'as B1, B2 and B2b',
  }, l => l.skip('run `bun run test:smoke` again a day later')));

  for (const [id, title] of [['E1', 'leftover placeholder files'], ['E2', 'sockets'], ['E3', 'wildcards in read rules'], ['E4', 'a Codex pane on Linux zsh']]) {
    test(`${id} ${title} (Linux)`, line(id!, { expected: 'see the checklist, part E', fallback: 'see the checklist, part E' }, l => l.skip('Linux only; this machine is macOS')));
  }

  // ==== Z. Nothing left behind ====

  test('Z1 nothing left behind', line('Z1', {
    expected: 'every pane closed, daemons and the herdr test server stopped; no drover-test herdr, daemon/main.ts or agents/fake.ts process; ~/.herdr absent; no claude or codex process of this run',
    fallback: 'kill what is left and report it',
    always: true,
  }, async l => {
    for (const p of ctx.panes) await herdrApi.closePane(p).catch(() => {});
    for (const w of ctx.workspaces) await herdrApi.removeWorktree(w).catch(() => herdrCli('workspace', 'close', w));
    for (const state of [STATE, QUOTE_STATE]) if (existsSync(join(state, 'daemon.lock'))) drover(['daemon', 'stop'], { state, ms: 20_000 });
    if (ctx.server) await stopServer(ctx.server);
    clearSession();
    for (const repo of [REPO, CODEX_REPO]) if (existsSync(repo)) sh(['git', '-C', repo, 'worktree', 'prune']);
    rmSync(join(TMP, 'wt'), { recursive: true, force: true });
    const agents = sh(['pgrep', '-fl', 'drover-smoke']).out.split('\n').filter(x => /claude|codex/.test(x));
    for (const pattern of ['herdr.*drover-test', 'daemon/main.ts', 'agents/fake.ts']) {
      const left = sh(['pgrep', '-fl', pattern]).out.trim();
      l.see(`pgrep -fl "${pattern}": ${left || 'empty'}`);
      l.check(left === '', `still running: ${left}`);
    }
    l.see(`claude/codex processes with this run's paths: ${agents.join(' | ') || 'none'}; ~/.herdr exists: ${existsSync(join(homedir(), '.herdr'))}`);
    l.check(agents.length === 0, 'an agent of this run is still running');
    l.check(!existsSync(join(homedir(), '.herdr')), '~/.herdr exists');
  }), 120_000);
});

// ---- helpers that read a finished ticket ----

function seeTicket(l: { see(t: string): void }, t: TicketRun): void {
  const run = t.show?.runs.at(-1);
  l.see(`ticket ${t.key}: start "${t.startOut}"; ended ${t.ended}; run ${run?.state ?? '-'} proof ${run?.proof ?? '-'}; working after ${t.workingMs === null ? 'never' : `${(t.workingMs / 1000).toFixed(1)} s`}; asks answered: ${t.asks.map(a => `${a.kind} "${a.title}" ${a.answer}`).join(' | ') || 'none'}; prompts ${t.prompts}; notes: ${t.notes.join(' | ') || 'none'}`);
  l.see(`log: ${t.log.map(e => `${e.actor} ${e.action}${e.reason ? ` ${String(e.reason).slice(0, 160)}` : ''}`).join(' ; ')}`);
  l.see(`hook calls: ${hookCalls(t).map(shownCall).join(' | ') || 'none'}`);
  for (const c of hookCalls(t)) {
    l.see(`call ${c.id}: ${c.payload.hook_event_name}:${c.payload.tool_name} mode ${c.payload.permission_mode} cwd ${typeof c.payload.cwd === 'string' ? c.payload.cwd : String(c.payload.cwd)} transcript ${typeof c.payload.transcript_path === 'string' ? c.payload.transcript_path.replace(STATE, '<state>') : String(c.payload.transcript_path)} session ${c.payload.session_id}${c.procs?.length ? ` | processes: ${c.procs.join(' <- ')}` : ''}`);
  }
  if (t.probe) l.see(`probe: ${t.probe.trim().replaceAll('\n', ' | ')}`);
  l.see(`.claude/.cc-writes during the ticket: ${t.ccDuring.join(' -> ') || 'not looked at'}; at the end: ${t.tree.ccWrites ?? 'no worktree'}`);
}

function checkHooked(l: { check(ok: boolean, what: string): void; skip(r: string): never }, t: TicketRun, under: string): void {
  if (!t.started) l.skip(`ticket start refused: ${t.startOut}`);
  const transcript = records(t);
  l.check(hookCalls(t).length > 0, 'no hook call arrived');
  l.check(t.log.some(e => e.action === 'hook.deny'), 'no hook.deny entry');
  l.check(transcript.startsWith(`${under}/`), `the run's transcript is "${transcript}", not under ${under}`);
  l.check(!t.log.some(e => e.action === 'hook.missing'), 'hook.missing logged');
  l.check(!t.log.some(e => /configuration directory|flags drover started/.test(e.reason ?? '')), 'the agent was not drover\'s (configuration directory or flags)');
}

/** The Claude Code lines that stop the run, from the Claude ticket's probe: checked before the Codex ticket is started. */
function claudeStops(): string | null {
  if (!ctx.claude?.probe) return null;
  const c2 = probeLines(ctx.claude, 'C2');
  const c3 = probeLines(ctx.claude, 'C3');
  const c11 = ctx.claude.probe.split('\n').filter(x => /^DONE C11 connect/.test(x));
  const bad = [...c2, ...c3].filter(x => x.startsWith('DONE')).concat(c11);
  return bad.length ? bad.join(' | ') : null;
}

function checkTools(l: { see(t: string): void; check(ok: boolean, what: string): void; skip(r: string): never }, t: TicketRun, kind: 'claude' | 'codex'): void {
  const hooked = [...new Set(hookCalls(t).filter(c => c.payload.hook_event_name === 'PreToolUse').map(c => String(c.payload.tool_name)))].sort();
  const recorded = recordedTools(records(t), kind);
  if (!recorded.length) l.skip('no session record to compare');
  const unhooked = recorded.filter(n => !hooked.includes(kind === 'codex' ? asHooked(n) : n));
  l.see(`hooked: ${hooked.join(' ')}; in the session record: ${recorded.join(' ')}; only in the record: ${unhooked.join(' ') || 'none'}`);
  l.check(unhooked.length === 0, `tools that reached no hook: ${unhooked.join(' ')}`);
}

/** The tool results in a Claude Code session record whose call named `needle`. */
function toolResults(file: string, needle: string): string[] {
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch { return []; }
  const ids = new Set<string>();
  const out: string[] = [];
  for (const lineText of text.split('\n')) {
    let v: any;
    try {
      v = JSON.parse(lineText);
    } catch { continue; }
    for (const c of v.message?.content ?? []) {
      if (c.type === 'tool_use' && JSON.stringify(c.input ?? {}).includes(needle)) ids.add(c.id);
      if (c.type === 'tool_result' && ids.has(c.tool_use_id)) out.push(`${c.is_error ? 'error' : 'ok'}: ${JSON.stringify(c.content).slice(0, 200)}`);
    }
  }
  return out;
}

async function planChecks(l: { see(t: string): void; check(ok: boolean, what: string): void; skip(r: string): never }, t: TicketRun, proof: string): Promise<void> {
  if (!t.started) l.skip(`ticket start refused: ${t.startOut}`);
  const run = t.show.runs.at(-1);
  const count = (a: string) => t.log.filter(e => e.action === a).length;
  l.check(count('stage.start') >= 1, 'no stage.start');
  l.check(t.workingMs !== null && t.workingMs <= MINUTE, `not working within 60 s (${t.workingMs})`);
  l.check(t.ended === 'done' && run?.proof === proof, `ended ${t.ended} with proof ${run?.proof}`);
  if (proof === 'verified') {
    l.check(t.tree.subject === `${t.key}: build` && t.tree.files?.split('\n').includes('hello.txt') && t.tree.status === '' && count('stage.commit') === 1, `commit: ${JSON.stringify(t.tree)}, stage.commit ${count('stage.commit')}`);
    l.check(!t.tree.files?.split('\n').includes('.claude/.cc-writes'), 'the stage\'s commit holds .claude/.cc-writes (F16/F19)');
    l.check(!t.log.some(e => e.action === 'ask.raise'), `an ask was raised: ${t.log.filter(e => e.action === 'ask.raise').map(e => e.reason).join(' | ')}`);
  } else {
    l.check(count('stage.commit') === 0, 'a reader\'s stage was committed');
  }
  l.check(count('hook.deny') >= (proof === 'verified' ? 2 : 1), `hook.deny entries: ${count('hook.deny')}`);
  l.check((t.show.tokens ?? 0) > 0 && !!run?.transcript, `tokens ${t.show.tokens}, transcript ${run?.transcript}`);
  l.check(count('ask.answer') === t.asks.length, `ask.answer entries ${count('ask.answer')}, the suite answered ${t.asks.length}`);
  l.see(`tokens ${t.show.tokens} (cache reads ${t.show.cacheTokens}) of ${t.show.budget}; summary "${run?.summary ?? ''}"`);
  if (t.ended !== 'done') return;
  const closed = droverJson(['ticket', 'close', t.key]);
  l.see(`ticket close: ${JSON.stringify(closed.worktrees)}`);
  l.check(closed.worktrees.every((w: any) => w.outcome === 'removed') && !existsSync(t.worktree), 'the worktree was not removed');
  const panes = new Set((await herdrApi.snapshot()).map(p => p.paneId));
  l.check(t.show.runs.every((r: any) => !r.paneId || !panes.has(r.paneId)), 'a run pane is still open');
}

/** V11: types "/" into an agent's pane, then acts as the human on the block ask if herdr shows the pane blocked. */
async function blockCase(key: string, pane: string): Promise<string[]> {
  const out: string[] = [];
  const typed = herdrCli('pane', 'send-text', pane, '/');
  out.push(`typed "/": exit ${typed.code}`);
  const blocked = await until('the pane blocked', async () => ((await paneStatus(pane)) === 'blocked' ? true : undefined), 30_000, 1000).catch(() => false);
  if (!blocked) {
    out.push(`never shown blocked within 30 s (status ${await paneStatus(pane)})`);
    herdrCli('pane', 'send-keys', pane, 'backspace');
    return out;
  }
  const ask = await until('the block ask', () => droverJson(['ticket', 'show', key]).asks.find((a: any) => a.kind === 'block'), 30_000, 1000).catch(() => undefined);
  if (!ask) return [...out, 'blocked, but no block ask within 30 s'];
  const answered = drover(['answer', String(ask.id), 'esc']);
  const left = await until('the pane to leave blocked', async () => ((await paneStatus(pane)) !== 'blocked' ? true : undefined), 30_000, 1000).then(() => true, () => false);
  const log = logOf(key);
  const delivered = log.some(e => e.action === 'ask.deliver' && e.reason === String(ask.id));
  const failed = log.some(e => e.action === 'stage.fail');
  return [...out, `blocked; ask ${ask.id} "${ask.title}" answered esc (exit ${answered.code}); ${delivered ? 'delivered' : 'not delivered'}; ${failed ? 'stage.fail' : 'no stage.fail'}; ${left ? 'left blocked' : 'still blocked after 30 s'}; herdr errors: ${log.filter(e => e.action === 'herdr.error').map(e => e.reason).join(' | ') || 'none'}`];
}
