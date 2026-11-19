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
 * exit 1, bad syntax exits 2). Text arguments are passed as one argv element and taken literally, even
 * when they start with `-`; a `--` separator would be typed into the pane, so none is used except for
 * `agent start`, whose agent arguments follow `--`.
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
 * - `agent prompt <target> <text>` (also --wait, --until, --timeout; never waits here). A pane without an
 *   agent gives `agent_not_found`; then the text goes in as `pane send-text <pane> <text>` followed by
 *   `pane send-keys <pane> enter` (literal text with no canonical-limit check, so a long prompt is not
 *   rejected outright). `agent_not_ready` (an agent herdr does not treat as a named supported agent, or
 *   one still starting) and `agent_blocked` are failures, not fallbacks.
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
 * First line `{id, result: {type: subscription_started}}`; pushed lines are `{event, data}` with
 * `event` like `pane_closed` or `pane.agent_status_changed`. Every `pane.report_agent` also emits
 * `pane_agent_detected`. Falling behind gives `{id, error: {code: events_lost}}` and a closed connection
 * (from the docs; not observed).
 */
import { connect, type Socket } from 'node:net';
import type { AgentKind } from '../types';
import { type AgentStatus, type HerdrDriver, HerdrError, type PaneInfo } from './driver';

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

export class RealHerdr implements HerdrDriver {
  private supported = SUPPORTED_PROTOCOLS;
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

  /** Runs `herdr [--session s] <args>` without a shell; returns stdout as text, or parsed as JSON. */
  private async herdr(args: string[], text = false): Promise<any> {
    const label = `herdr ${args.slice(0, 2).join(' ')}`; // never the text arguments: they are untrusted and long
    let proc: ReturnType<typeof Bun.spawn<'ignore', 'pipe', 'pipe'>>;
    try {
      proc = Bun.spawn([this.bin, ...(this.session ? ['--session', this.session] : []), ...args],
        { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    } catch {
      throw new HerdrError('not_running', `herdr is not installed (cannot run ${this.bin})`);
    }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, COMMAND_TIMEOUT_MS);
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    if (timedOut) throw new HerdrError('failed', `${label} timed out`);
    if (code !== 0) {
      let body: { code?: string; message?: string } | undefined;
      try { body = JSON.parse(err).error; } catch { /* plain text */ }
      throw new CommandError(body?.code, body?.message ?? (err.trim() || `${label} exited with ${code}`));
    }
    if (text || !out.trim()) return out;
    try {
      return JSON.parse(out);
    } catch {
      throw new HerdrError('failed', `${label} printed something that is not JSON`);
    }
  }

  async ensureReady(): Promise<void> {
    const { server } = await this.herdr(['status', '--json']);
    if (!server?.running) {
      throw new HerdrError('not_running', `herdr is not running (start it with: herdr${this.session ? ` --session ${this.session}` : ''})`);
    }
    if (!this.supported.includes(server.protocol)) {
      throw new HerdrError('protocol_mismatch',
        `herdr protocol ${server.protocol} is not supported by this drover (supports: ${this.supported.join(', ')})`);
    }
  }

  async createWorktree(repoPath: string, branch: string) {
    const { result } = await this.herdr(['worktree', 'create', '--cwd', repoPath, '--branch', branch, '--no-focus']);
    return { path: result.worktree.path, workspaceId: result.workspace.workspace_id, rootPaneId: result.root_pane.pane_id };
  }

  async removeWorktree(workspaceId: string): Promise<void> {
    try {
      await this.herdr(['worktree', 'remove', '--workspace', workspaceId]);
    } catch (e) {
      if (isCode(e, 'workspace_not_found')) return;
      if (isCode(e, 'dirty_worktree_requires_force')) throw new HerdrError('dirty', (e as Error).message);
      throw e;
    }
  }

  async splitPane(paneId: string): Promise<string> {
    const { result } = await this.herdr(['pane', 'split', paneId, '--direction', 'right', '--no-focus']);
    return result.pane.pane_id;
  }

  async closePane(paneId: string): Promise<void> {
    try {
      await this.herdr(['pane', 'close', paneId]);
    } catch (e) {
      if (!isCode(e, 'pane_not_found')) throw e;
    }
  }

  async startAgent(paneId: string, kind: Exclude<AgentKind, 'fake'>, args: string[]): Promise<void> {
    const name = `drover-${paneId.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`.slice(0, 32);
    await this.herdr(['agent', 'start', name, '--kind', kind, '--pane', paneId, '--timeout', String(AGENT_START_TIMEOUT_MS), '--', ...args]);
  }

  async runInPane(paneId: string, command: string): Promise<void> {
    await this.herdr(['pane', 'run', paneId, command]);
  }

  async prompt(paneId: string, text: string): Promise<void> {
    try {
      await this.herdr(['agent', 'prompt', paneId, text]);
    } catch (e) {
      if (!isCode(e, 'agent_not_found')) throw e;
      await this.herdr(['pane', 'send-text', paneId, text]);
      await this.herdr(['pane', 'send-keys', paneId, 'enter']);
    }
  }

  async read(paneId: string, lines: number): Promise<string> {
    const out: string = await this.herdr(['pane', 'read', paneId, '--source', 'recent', '--lines', String(lines)], true);
    return out.endsWith('\n') ? out.slice(0, -1) : out;
  }

  async snapshot(): Promise<PaneInfo[]> {
    const { result } = await this.herdr(['api', 'snapshot']);
    return (result.snapshot.panes as { pane_id: string; workspace_id: string; agent?: string | null; agent_status: string }[])
      .map(p => ({
        paneId: p.pane_id,
        workspaceId: p.workspace_id,
        status: !p.agent ? 'none' : STATUSES.has(p.agent_status as AgentStatus) ? p.agent_status as AgentStatus : 'unknown',
      }));
  }

  onChange(cb: () => void): void {
    this.listeners.push(cb);
    if (this.listeners.length === 1) void this.subscribe();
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

  /** Replaces the event connection: lifecycle events for everything, agent status for each pane that exists now. */
  private async subscribe(): Promise<void> {
    if (this.closed) return;
    const gen = ++this.generation;
    clearTimeout(this.retry);
    this.events?.destroy();
    this.events = undefined;
    let socketPath: string;
    let panes: PaneInfo[];
    try {
      socketPath = (await this.herdr(['status', '--json'])).server.socket;
      panes = await this.snapshot();
    } catch {
      return this.reconnect(gen);
    }
    if (gen !== this.generation) return;
    const subscriptions = [
      ...LIFECYCLE.map(type => ({ type })),
      ...panes.map(p => ({ type: 'pane.agent_status_changed', pane_id: p.paneId })),
    ];
    const conn = connect(socketPath);
    this.events = conn;
    conn.setEncoding('utf8');
    let buf = '';
    conn.on('connect', () => conn.write(`${JSON.stringify({ id: 'drover-events', method: 'events.subscribe', params: { subscriptions } })}\n`));
    conn.on('data', (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) this.handle(gen, line);
      }
    });
    conn.on('error', () => {}); // 'close' follows
    conn.on('close', () => this.reconnect(gen));
  }

  private handle(gen: number, line: string): void {
    if (gen !== this.generation) return;
    let msg: { result?: { type?: string }; error?: unknown; event?: string };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.error) { // events_lost, or the request was refused: the close handler reconnects
      this.events?.destroy();
      return;
    }
    if (msg.result?.type === 'subscription_started') this.backoff = BACKOFF_MIN_MS;
    this.fire(); // an event, or a fresh subscription after which the engine re-reads the snapshot
    if (msg.event === 'pane_created') void this.subscribe(); // the new pane needs its own agent-status entry
  }

  private reconnect(gen: number): void {
    if (gen !== this.generation || this.closed) return;
    this.events = undefined;
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
    this.retry = setTimeout(() => void this.subscribe(), delay);
  }
}
