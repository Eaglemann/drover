/**
 * The HerdrDriver over the installed herdr: commands through the herdr CLI, events over its socket.
 *
 * Recorded against herdr 0.9.5 (`herdr api schema --json`: protocol 22, schema_version 1) on 2026-11-19.
 * The installed binary wins wherever this differs from the plan or herdr's documentation.
 *
 * Protocol: 22, reported as `result.protocol` by `ping`, `result.snapshot.protocol` by `herdr api snapshot`
 * and `server.protocol` by `herdr status --json` (all the same number). `ensureReady()` reads
 * `herdr status --json`: herdr resolves the session's socket itself and pings it (`server.running`,
 * `server.protocol`, `server.socket`). Socket resolution is herdr's, not the plan's: `--session` beats
 * `HERDR_SOCKET_PATH`, then `HERDR_SESSION`, then the default; the config dir honours `XDG_CONFIG_HOME`.
 * A missing or refusing socket gives `running: false`.
 *
 * CLI (stdout is JSON `{id, result}` unless noted; errors are JSON `{"error":{code,message}}` on stderr with
 * exit 1, bad syntax exits 2). The driver also treats a JSON `error` on stdout as a failure, and a
 * missing `result` (or non-JSON stdout) where one is used as `failed: ... returned an unexpected answer`.
 * Text arguments are passed as one argv element and taken literally, even when they start with `-`
 * (checked: `pane run <pane> '--help; echo …'` types the whole string into the pane); a `--` separator
 * would be typed into the pane too, so none is used except for `agent start`, whose agent arguments
 * follow `--`.
 * - `worktree create --cwd <repo> --branch <b> --no-focus` (also --workspace, --base, --path, --label,
 *   --focus, --trust-repository) → `result.worktree.path`, `result.workspace.workspace_id`,
 *   `result.root_pane.pane_id`. The checkout goes under `[worktrees] directory` of herdr's config
 *   (default ~/.herdr/worktrees/<repo>/<branch>). herdr also opens a workspace for the main checkout,
 *   or reuses an open one; drover leaves it alone.
 * - `worktree remove --workspace <id>` (also --force, --trust-repository; force is never used) →
 *   `result.type: worktree_removed`, and the workspace closes. Dirty tree: `dirty_worktree_requires_force`
 *   (git's "contains modified or untracked files" message) → HerdrError('dirty'). Unknown workspace:
 *   `workspace_not_found` → resolves.
 * - `pane split <pane> --direction right --no-focus` (also --pane, --current, --ratio, --cwd, --env,
 *   --right-click, --focus) → `result.pane.pane_id`.
 * - `pane close <pane>` → `result.type: ok`; a missing pane is `pane_not_found` → resolves.
 * - `pane run <pane> <command>` sends the text and Enter, prints nothing. On macOS it rejects a line over
 *   the tty's 1024-byte canonical limit (`pane_send_failed`) when the foreground program reads in
 *   canonical mode; a shell prompt (raw mode) takes long lines.
 * - `agent start <name> --kind <k> --pane <pane> [--timeout <ms>] -- <args>`: the name must match
 *   [a-z][a-z0-9_-]{0,31} and be unique among live agents, so it is derived from the pane id. Returns
 *   `result.agent` once the agent is ready; default startup wait 30 s, so 25 s is passed to fail inside
 *   this driver's 30 s command timeout. Not exercised by tests: it would launch a real agent.
 * - `agent prompt <target> <text>` (also --wait, --until, --timeout; never waits here). Untrusted text is
 *   never typed into a pane without a recognised agent: `agent_not_found` (a plain pane, or a shell left
 *   after an agent exited), `agent_not_ready` (an agent herdr does not treat as a named supported agent,
 *   or one still starting) and `agent_blocked` all fail. `prompt(pane, text, { fake: true })` is for
 *   drover's fake agent, a plain program reading stdin: `text` is ignored and the fixed line
 *   FAKE_CONTINUE goes in with `pane send-text <pane> drover-continue` then `pane send-keys <pane> enter`
 *   (no canonical-limit check; a shell that reads it just reports command not found).
 * - `agent read <target> [--source --lines --format --ansi]` addresses agents; `read()` uses
 *   `pane read <pane> --source recent --lines <n>` instead, which works for any pane and prints plain text
 *   (ANSI stripped) plus a trailing newline; a missing pane is `pane_not_found`.
 * - `api snapshot` → `result.snapshot.panes[]` with `pane_id`, `workspace_id`, `agent_status`
 *   (idle | working | blocked | done | unknown) and `agent` (absent for a plain shell, whose
 *   `agent_status` is `unknown`): no `agent` maps to `none`.
 *
 * Events (socket, newline-delimited JSON, one request per connection): `events.subscribe` with
 * `subscriptions: [{type}]`. Lifecycle entries (`pane.created`, `pane.closed`, `pane.exited`,
 * `pane.agent_detected`, `workspace.created`, `workspace.closed`, …) take only `type`.
 * `pane.agent_status_changed` requires `pane_id` (optional `agent_status`); there is no unfiltered form,
 * and an entry for a pane that no longer exists rejects the whole request and closes the connection.
 * So the driver subscribes one agent-status entry per current pane and resubscribes on `pane_created`.
 * First line `{id, result: {type: subscription_started}}` (waited for 10 s, then reconnect); pushed lines are `{event, data}` with
 * `event` like `pane_closed` or `pane.agent_status_changed`. Every `pane.report_agent` also emits
 * `pane_agent_detected`. Falling behind gives `{id, error: {code: events_lost}}` and a closed connection
 * (from the docs; not observed).
 */
import { connect, type Socket } from 'node:net';
import type { AgentKind } from '../types';
import { type AgentStatus, FAKE_CONTINUE, type HerdrDriver, HerdrError, type PaneInfo } from './driver';

export const SUPPORTED_PROTOCOLS: number[] = [22];

const COMMAND_TIMEOUT_MS = 30_000;
const AGENT_START_TIMEOUT_MS = 25_000;
const BACKOFF_MIN_MS = 500;
const BACKOFF_MAX_MS = 10_000;
const LIFECYCLE = ['pane.created', 'pane.closed', 'pane.exited', 'pane.agent_detected', 'workspace.created', 'workspace.closed'];
const STATUSES = new Set<AgentStatus>(['working', 'blocked', 'done', 'idle', 'unknown']);

/** A failed herdr command; keeps herdr's own error code for the methods that map it. */
class CommandError extends HerdrError {
  constructor(readonly herdrCode: string | undefined, message: string) {
    super('failed', message);
  }
}
const isCode = (e: unknown, code: string) => e instanceof CommandError && e.herdrCode === code;

/**
 * What a command's stdout must be: `result` → JSON with a `result` object (returned); `status` → JSON
 * with a `server` object (returned); `text` → returned as is; `none` → ignored unless it is a JSON error.
 */
type Output = 'result' | 'status' | 'text' | 'none';

export class RealHerdr implements HerdrDriver {
  private supported = SUPPORTED_PROTOCOLS;
  private startTimeoutMs = 10_000; // from connecting to `subscription_started`
  private readonly session?: string;
  private readonly bin: string;
  private listeners: (() => void)[] = [];
  private events?: Socket;
  private generation = 0; // bumped whenever the current subscription is replaced or closed
  private backoff = BACKOFF_MIN_MS;
  private retry?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(opts: { session?: string; bin?: string } = {}) {
    this.session = opts.session || undefined;
    this.bin = opts.bin ?? 'herdr';
  }

  /** Runs `herdr [--session s] <args>` without a shell and checks its output against `output`. */
  private async herdr(args: string[], output: Output): Promise<any> {
    const label = `herdr ${args.slice(0, 2).join(' ')}`; // never the text arguments: they are untrusted and long
    let proc: ReturnType<typeof Bun.spawn<'ignore', 'pipe', 'pipe'>>;
    try {
      proc = Bun.spawn([this.bin, ...(this.session ? ['--session', this.session] : []), ...args],
        { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    } catch (e) {
      if ((e as { code?: string }).code === 'ENOENT') throw new HerdrError('not_running', `herdr is not installed (cannot run ${this.bin})`);
      throw new HerdrError('failed', `cannot run ${this.bin}: ${e instanceof Error ? e.message : String(e)}`);
    }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, COMMAND_TIMEOUT_MS);
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    if (timedOut) throw new HerdrError('failed', `${label} timed out`);
    if (code !== 0) {
      const body = parse(err)?.error;
      throw new CommandError(body?.code, body?.message ?? (err.trim() || `${label} exited with ${code}`));
    }
    if (output === 'text') return out;
    const json = parse(out);
    if (json?.error) throw new CommandError(json.error.code, json.error.message ?? `${label} failed`);
    if (output === 'none') return;
    const value = output === 'result' ? json?.result : json?.server;
    if (!value || typeof value !== 'object') throw new HerdrError('failed', `${label} returned an unexpected answer`);
    return value;
  }

  async ensureReady(): Promise<void> {
    const server = await this.herdr(['status', '--json'], 'status');
    if (!server.running) {
      throw new HerdrError('not_running', `herdr is not running (start it with: herdr${this.session ? ` --session ${this.session}` : ''})`);
    }
    if (!this.supported.includes(server.protocol)) {
      throw new HerdrError('protocol_mismatch',
        `herdr protocol ${server.protocol} is not supported by this drover (supports: ${this.supported.join(', ')})`);
    }
  }

  async createWorktree(repoPath: string, branch: string) {
    const label = 'herdr worktree create';
    const result = await this.herdr(['worktree', 'create', '--cwd', repoPath, '--branch', branch, '--no-focus'], 'result');
    return {
      path: text(result.worktree?.path, label), workspaceId: text(result.workspace?.workspace_id, label), rootPaneId: text(result.root_pane?.pane_id, label),
    };
  }

  async removeWorktree(workspaceId: string): Promise<void> {
    try {
      await this.herdr(['worktree', 'remove', '--workspace', workspaceId], 'none');
    } catch (e) {
      if (isCode(e, 'workspace_not_found')) return;
      if (isCode(e, 'dirty_worktree_requires_force')) throw new HerdrError('dirty', (e as Error).message);
      throw e;
    }
  }

  async splitPane(paneId: string): Promise<string> {
    const result = await this.herdr(['pane', 'split', paneId, '--direction', 'right', '--no-focus'], 'result');
    return text(result.pane?.pane_id, 'herdr pane split');
  }

  async closePane(paneId: string): Promise<void> {
    try {
      await this.herdr(['pane', 'close', paneId], 'none');
    } catch (e) {
      if (!isCode(e, 'pane_not_found')) throw e;
    }
  }

  async startAgent(paneId: string, kind: Exclude<AgentKind, 'fake'>, args: string[]): Promise<void> {
    const name = `drover-${paneId.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`.slice(0, 32);
    await this.herdr(['agent', 'start', name, '--kind', kind, '--pane', paneId, '--timeout', String(AGENT_START_TIMEOUT_MS), '--', ...args], 'none');
  }

  async runInPane(paneId: string, command: string): Promise<void> {
    await this.herdr(['pane', 'run', paneId, command], 'none');
  }

  async prompt(paneId: string, text: string, opts: { fake?: boolean } = {}): Promise<void> {
    if (!opts.fake) {
      await this.herdr(['agent', 'prompt', paneId, text], 'none');
      return;
    }
    // drover's fake agent is a plain program: it never gets `text`, only the fixed continue line.
    await this.herdr(['pane', 'send-text', paneId, FAKE_CONTINUE], 'none');
    await this.herdr(['pane', 'send-keys', paneId, 'enter'], 'none');
  }

  async read(paneId: string, lines: number): Promise<string> {
    const out: string = await this.herdr(['pane', 'read', paneId, '--source', 'recent', '--lines', String(lines)], 'text');
    return out.endsWith('\n') ? out.slice(0, -1) : out;
  }

  async snapshot(): Promise<PaneInfo[]> {
    const result = await this.herdr(['api', 'snapshot'], 'result');
    const panes = result.snapshot?.panes;
    if (!Array.isArray(panes)) throw new HerdrError('failed', 'herdr api snapshot returned an unexpected answer');
    return (panes as { pane_id: string; workspace_id: string; agent?: string | null; agent_status: string }[])
      .map(p => ({
        paneId: p.pane_id,
        workspaceId: p.workspace_id,
        status: !p.agent ? 'none' : STATUSES.has(p.agent_status as AgentStatus) ? p.agent_status as AgentStatus : 'unknown',
      }));
  }

  onChange(cb: () => void): void {
    this.listeners.push(cb);
    if (this.listeners.length === 1) this.subscribe();
  }

  /** Ends the event connection and stops reconnecting. */
  close(): void {
    this.closed = true;
    this.generation++;
    clearTimeout(this.retry);
    this.events?.destroy();
    this.events = undefined;
  }

  private fire(): void {
    for (const cb of this.listeners) cb();
  }

  /** Replaces the event connection; any failure while opening the new one goes to the reconnect path. */
  private subscribe(): void {
    if (this.closed) return;
    const gen = ++this.generation;
    clearTimeout(this.retry);
    this.events?.destroy();
    this.events = undefined;
    this.open(gen).catch(() => this.reconnect(gen));
  }

  /** Lifecycle events for everything, agent status for each pane that exists now. */
  private async open(gen: number): Promise<void> {
    const socketPath = (await this.herdr(['status', '--json'], 'status')).socket;
    if (typeof socketPath !== 'string' || !socketPath) throw new HerdrError('failed', 'herdr status gave no socket path');
    const panes = await this.snapshot();
    if (gen !== this.generation) return;
    const subscriptions = [
      ...LIFECYCLE.map(type => ({ type })),
      ...panes.map(p => ({ type: 'pane.agent_status_changed', pane_id: p.paneId })),
    ];
    const conn = connect(socketPath);
    this.events = conn;
    conn.setEncoding('utf8');
    const starting = setTimeout(() => conn.destroy(), this.startTimeoutMs); // no acknowledgement: reconnect
    let buf = '';
    conn.on('connect', () => conn.write(`${JSON.stringify({ id: 'drover-events', method: 'events.subscribe', params: { subscriptions } })}\n`));
    conn.on('data', (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) this.handle(gen, line, () => clearTimeout(starting));
      }
    });
    conn.on('error', () => {}); // 'close' follows
    conn.on('close', () => {
      clearTimeout(starting);
      this.reconnect(gen);
    });
  }

  private handle(gen: number, line: string, started: () => void): void {
    if (gen !== this.generation) return;
    const msg = parse(line);
    if (!msg) return;
    if (msg.error) { // events_lost, or the request was refused: the close handler reconnects
      this.events?.destroy();
      return;
    }
    if (msg.result?.type === 'subscription_started') {
      started();
      this.backoff = BACKOFF_MIN_MS;
    }
    this.fire(); // an event, or a fresh subscription after which the engine re-reads the snapshot
    if (msg.event === 'pane_created') this.subscribe(); // the new pane needs its own agent-status entry
  }

  private reconnect(gen: number): void {
    if (gen !== this.generation || this.closed) return;
    this.events?.destroy();
    this.events = undefined;
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
    this.retry = setTimeout(() => this.subscribe(), delay);
  }
}

function parse(s: string): any {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

function text(v: unknown, label: string): string {
  if (typeof v !== 'string' || !v) throw new HerdrError('failed', `${label} returned an unexpected answer`);
  return v;
}
