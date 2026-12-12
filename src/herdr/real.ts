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
 *   or reuses an open one (the snapshot shows it with that `checkout_path`); one it opened for drover
 *   is closed when nothing else runs in it (engine/worktrees.ts). When the checkout directory already exists (its
 *   workspace was closed, which leaves the checkout and the branch) herdr passes on git's refusal:
 *   `worktree_create_failed`, "fatal: '<path>' already exists". When only the branch exists (the
 *   checkout was removed) create works and checks that branch out.
 * - `worktree open --path <checkout> --no-focus` (also --workspace, --cwd, --branch, --label, --focus,
 *   --trust-repository) opens a workspace for a checkout that exists → the same `result` shape as
 *   create, plus `already_open`: when a workspace is open for that checkout it is returned
 *   (`already_open: true`) and nothing is created. A path that is not a checkout: `worktree_not_found`.
 *   With no workspace active in the session and neither `--workspace` nor `--cwd` it is refused ("workspace_id or cwd
 *   is required when no workspace is active", seen in the e2e run of a review, whose worktree drover makes itself):
 *   `--cwd <the repo's main checkout>` is passed where the caller knows it.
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
 *   this driver's 30 s command timeout. Not exercised by tests: it would launch a real agent. herdr types
 *   the agent's command line into the pane's shell, and while that shell is still starting (before its
 *   prompt, the terminal in canonical mode) it refuses a line over 1024 bytes: "input contains a 3249-byte
 *   line but the terminal is in canonical mode with a 1024-byte limit; wait for the shell prompt and retry"
 *   (seen in the smoke run, a Codex launch). Nothing in herdr tells when a pane's shell is at its prompt
 *   (`pane get`, `pane process-info` and the API schema give no such state; the shell is the foreground
 *   process both while it starts and at its prompt), so `startAgent` retries after a growing pause (250 ms
 *   doubling, cap 2 s) for up to 15 s. herdr has a second refusal for the same cause, seen in smoke run 6:
 *   `agent target pane <id> is not an available shell`; it is retried the same way. Any other refusal fails at once.
 * - `agent prompt <target> <text>` (also --wait, --until, --timeout; never waits here). Untrusted text is
 *   never typed into a pane without a recognised agent: `agent_not_found` (a plain pane, or a shell left
 *   after an agent exited), `agent_not_ready` (an agent herdr does not treat as a named supported agent,
 *   or one still starting) and `agent_blocked` all fail. `prompt(pane, text, { fake: true })` is for
 *   drover's fake agent, a plain program reading stdin: `text` is ignored and the fixed line
 *   FAKE_CONTINUE goes in with `pane send-text <pane> drover-continue` then `pane send-keys <pane> enter`
 *   (no canonical-limit check; a shell that reads it just reports command not found).
 * - `agent send-keys <target> <key>...`: "Send key presses to an agent". On key names its help says only
 *   "Use esc as the canonical Escape key name; escape is also accepted": it names no other key, does not
 *   say what an unknown name does (refused, or typed as text: V12 in the plan), and says nothing about a
 *   blocked agent (V11; `agent prompt`'s help says a prompt to one is refused with `agent_blocked`
 *   before any input is sent, which `prompt` maps to HerdrError('agent_blocked')). `pane send-keys
 *   <pane_id> <key>...` ("Send key presses to a pane") has the same note. Seen by hand: every argument
 *   after the target is a key, `--` included (`send-keys <t> --` reaches the server, while `send-keys
 *   <t>` alone is a usage error), and so are `--help` and `-x`; so no `--` separator is used.
 *   `sendKeys` sends only keys that pass `isKey` (driver.ts), none of which starts with `-`, as they
 *   are spelt there: only `esc` is named by herdr's help; that herdr knows the others is V12.
 * - `agent read <target> [--source --lines --format --ansi]` addresses agents; `read()` uses
 *   `pane read <pane> --source recent --lines <n>` instead, which works for any pane and prints plain text
 *   (ANSI stripped) plus a trailing newline; a missing pane is `pane_not_found`.
 * - `api snapshot` → `result.snapshot.panes[]` with `pane_id`, `workspace_id`, `terminal_id`,
 *   `agent_status` (idle | working | blocked | done | unknown) and `agent` (absent for a plain shell,
 *   whose `agent_status` is `unknown`): no `agent` maps to `none`. `result.snapshot.workspaces[]` has
 *   `workspace_id`, `label` and, for a workspace opened for a git checkout, `worktree.checkout_path`; panes
 *   have a `label` too (both only once named); a
 *   workspace made with `workspace create --cwd <plain dir>` has no `worktree`. herdr does not spell
 *   paths one way: create answers `/var/folders/x/T//d/wt/repo/b` and the snapshot may say that or
 *   `/private/var/folders/x/T/d/wt/repo/b` for the same checkout, so paths are compared by real path.
 * - `status --json` has `server.socket`, `server.session`, `server.running`, `server.protocol` and
 *   versions; no pid and no start time, so nothing there tells one server process from the next.
 * - `workspace close <workspace_id>` → `result.type: ok`; the checkout stays on disk. Unlike the other
 *   commands it prints its error on stdout (exit 1), so a failed command's error is read from stderr,
 *   else from stdout, except for a command whose stdout is text (`pane read`: pane output, never taken
 *   as herdr's message). Unknown workspace: `workspace_not_found` → resolves. A main checkout's
 *   workspace with a worktree workspace still linked to it is refused (`workspace_group_close_required`,
 *   "use --group (close_group=true in the API) to close the group") → HerdrError('in_use'): drover never
 *   closes a group.
 * - `pane process-info --pane <id>` → `result.process_info` with `shell_pid`,
 *   `foreground_process_group_id` and `foreground_processes[] {pid, name, argv, cmdline, cwd}`. A shell
 *   at its prompt: the group and the one process are the shell (`-zsh`); with `sleep 300` typed in,
 *   the foreground is that `sleep`'s group. Errors go to stderr (`pane_not_found`). `paneIdle` is true
 *   only when the shell alone is in the foreground; a job sent to the background is not seen.
 *   (Isolated `drover-test` server, 2026-11-21.)
 * - `pane focus` focuses only a neighbour (`--direction left|right|up|down`, `--pane`, `--current`):
 *   no CLI form takes a pane id (H5), so `focusPane` sends the socket request `pane.focus {pane_id}`
 *   (answer `pane_info`; unknown pane `pane_not_found`). (`herdr pane focus --help`, `herdr workspace
 *   close --help`, `herdr api schema --json`; 2026-11-21.)
 *
 * Socket requests (`request()`): `{id, method, params}` on a connection of its own, the first line
 * back is the answer, 30 s limit like a CLI command. Used for `pane.focus`, `pane.rename {pane_id, label}`,
 * `workspace.rename {workspace_id, label}`, `workspace.focus {workspace_id}`, `notification.show
 * {title, body, sound}` (sound: none | done | request; checked against `herdr api schema --json`) and these plugin requests
 * (the binary also has a `herdr plugin ...` CLI that `herdr --help` does not list; drover uses the
 * requests). Recorded 2026-11-21 against a `drover-test` server started with `XDG_CONFIG_HOME`,
 * `HERDR_CONFIG_PATH` and `HOME` all under one /tmp folder, every herdr command run with the same
 * three, and `~/.config/herdr` listed (names, sizes, mtimes) before and after: identical, `~/.herdr`
 * absent. Checked again by tests/e2e/herdr-driver.test.ts.
 * - H1: the plugin registry is `$XDG_CONFIG_HOME/herdr/plugins.json` (with `plugins/config/<id>/`)
 *   of the server; plugin state goes to `$HOME/.local/state/herdr/plugins/<id>`. The session socket
 *   follows `XDG_CONFIG_HOME` too (`<config>/herdr/sessions/<session>/herdr.sock`), so a client needs
 *   the server's environment to find it, and a server whose socket path would pass 104 bytes does not
 *   start ("local socket name length exceeds capacity of sun_path"): a macOS /var/folders temp dir is too long.
 * - `plugin.link {path}` (absolute; a relative one is read from the server's cwd) → `result.plugin`:
 *   `plugin_id` is the manifest's `id`, a required key (without it: `plugin_manifest_parse_failed`,
 *   "missing field `id`"); `warnings[]` only when there are some ("unknown event 'x'", "manifest does
 *   not declare platforms; platform support unknown"). No manifest: `plugin_manifest_not_found`.
 *   Linking runs none of the plugin's commands; its `startup` commands run when the server starts,
 *   with the plugin root as working directory and the server's environment plus `HERDR_PLUGIN_*`
 *   (seen with a scratch manifest on a restart; drover's own is Task 11's H2).
 * - `plugin.list {}` → `result.plugins[]`, each as `plugin.link` reports it; `panes[].id` are the entrypoints.
 * - `plugin.pane.open {plugin_id, entrypoint, placement, target_pane_id?, workspace_id?, cwd?}` →
 *   `result.plugin_pane.pane.pane_id`; the pane starts in the plugin root unless `cwd` is given.
 *   `split` with `target_pane_id` opens beside that pane, `tab` with `workspace_id` a tab in that
 *   workspace; without them herdr took the active pane or workspace (M14: `workspace_id` is not
 *   required for a tab; drover passes the human's). Unknown plugin: `plugin_not_found`.
 * - Every pane's shell has `HERDR_PANE_ID` and `HERDR_WORKSPACE_ID` (and `HERDR_TAB_ID`,
 *   `HERDR_SOCKET_PATH`, `HERDR_SESSION`); so does a plugin action's command, for the focused pane,
 *   with `HERDR_PLUGIN_ACTION_ID` and the rest of `HERDR_PLUGIN_*`.
 * - `plugin.action.invoke` finds an action by `action_id` with `plugin_id`, or by `<plugin>.<action>` alone.
 * - H4 (`herdr --default-config`, `herdr --skill`, `herdr config check` on a scratch config.toml):
 *   `[[keys.command]]` takes `type = "shell" | "pane" | "popup" | "plugin_action"` (config check:
 *   "expected one of `shell`, `pane`, `popup`, `plugin_action`"); `command` is required and no other
 *   key names a plugin (`plugin`, `plugin_id`: "unknown config key"), so the action goes in `command`
 *   (`drover.board`). That a bound key fires was not observed: no client is attached in tests.
 *
 * Ids (checked by tests/e2e/herdr-driver.test.ts unless marked "seen by hand"):
 * - Workspace ids are `w1` … `w9`, `wA`, … (not decimal); pane ids `<workspace>:p<n>`.
 * - While one server runs no id is handed out twice: closing pane `w2:p2` and splitting again gives
 *   `w2:p3`; closing workspace `w3` and creating another gives `w4`.
 * - Closing a workspace's root pane leaves the workspace to its other panes; closing its last pane
 *   closes the workspace. Either way the checkout stays on disk.
 * - The session survives a server restart: `server stop` and a new `herdr server` bring back every
 *   workspace and pane under the same ids, each pane on a new terminal (`terminal_id` changes) with a
 *   fresh shell; what ran in the panes is gone. The pane counter of a restored workspace goes on
 *   where it was. The workspace counter does not: it starts above the restored workspaces, so a
 *   workspace closed before the restart gives its id to the next one created, for another checkout
 *   (`w3` closed, restart, create → `w3` again with a different `checkout_path`).
 * - Terminal ids do not repeat across server restarts: they are `term_`, a hex number that reads as the
 *   microseconds since 1970 at the terminal's creation, then a sequence digit (`term_660d3a3e381b31`, `…38a012`).
 *   Seen by hand on the isolated `drover-test` server (herdr 0.9.5, 2026-11-22): two workspaces and a
 *   split, three starts in a row, every pane on a new id each start, none of the 12 ids twice, and a
 *   workspace created after the third start on another new one. So a recorded terminal id names only
 *   the terminal it was recorded for, and the main-workspace close (engine/worktrees.ts) needs no
 *   marker beyond it, the workspace id and the checkout path.
 * - Seen by hand, not in a test (it depends on when herdr last saved the session): after the server
 *   was killed with SIGKILL it restored an older state, without a workspace opened shortly before,
 *   and a split then returned a pane id (`w4:p3`) that had been used and closed before the kill.
 * So an id drover recorded can later name something else. drover therefore treats a pane as its own
 * only when the snapshot shows it in a workspace recorded for the ticket whose checkout path is the
 * recorded worktree's (engine/ownership.ts), and a run's pane as gone when its terminal changed.
 * The event connection breaks when the server stops; `onReconnect` reports its return.
 *
 * Events (socket, newline-delimited JSON, one request per connection): `events.subscribe` with
 * `subscriptions: [{type}]`. Lifecycle entries (`pane.created`, `pane.closed`, `pane.exited`,
 * `pane.agent_detected`, `workspace.created`, `workspace.closed`, …) take only `type`.
 * `pane.agent_status_changed` requires `pane_id` (optional `agent_status`); there is no unfiltered form,
 * and an entry for a pane that no longer exists rejects the whole request and closes the connection.
 * So the driver subscribes one agent-status entry per current pane and resubscribes on `pane_created`
 * (once for a burst, at most every 250 ms: each resubscription runs `status` and `api snapshot`).
 * First line `{id, result: {type: subscription_started}}` (waited for 10 s, then reconnect); pushed lines are `{event, data}` with
 * `event` like `pane_closed` or `pane.agent_status_changed`. Every `pane.report_agent` also emits
 * `pane_agent_detected`. Falling behind gives `{id, error: {code: events_lost}}` and a closed connection
 * (from the docs; not observed).
 */
import { connect, type Socket } from 'node:net';
import type { AgentKind } from '../types';
import { type AgentStatus, FAKE_CONTINUE, type HerdrDriver, HerdrError, isKey, type PaneInfo, type WorktreeInfo } from './driver';

export const SUPPORTED_PROTOCOLS: number[] = [22];

const COMMAND_TIMEOUT_MS = 30_000;
const AGENT_START_TIMEOUT_MS = 25_000;
// herdr's two refusals of `agent start` while the pane's login shell is still starting: a long line typed to a shell not yet at its prompt, and no shell available yet
const SHELL_STARTING = /terminal is in canonical mode|is not an available shell/;
const RESTART_AGENT_MAX_MS = 2000; // cap of the doubling pause between `agent start` attempts
const BACKOFF_MIN_MS = 500;
const BACKOFF_MAX_MS = 10_000;
const RESUBSCRIBE_MIN_MS = 250; // new panes come in bursts; each resubscription costs two herdr commands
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
  private restartAgentMs = 250; // first pause before another `agent start` after a refusal for a starting shell; doubles up to RESTART_AGENT_MAX_MS
  private restartAgentTotalMs = 15_000; // after this long from the first attempt, the last refusal is final
  private readonly session?: string;
  private readonly bin: string;
  private listeners: (() => void)[] = [];
  private reconnectListeners: (() => void)[] = [];
  private up = false; // a subscription started and its connection has not broken since (replacing it does not count)
  private lost = false; // a connection that had started broke, and no subscription has started since
  private events?: Socket;
  private generation = 0; // bumped whenever the current subscription is replaced or closed
  private backoff = BACKOFF_MIN_MS;
  private retry?: ReturnType<typeof setTimeout>;
  private resub?: ReturnType<typeof setTimeout>; // a resubscription that is due
  private subscribedAt = 0;
  private closed = false;
  private requestTimeoutMs = COMMAND_TIMEOUT_MS;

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
      // `workspace close` prints its error on stdout; a command whose stdout is text (pane output) never gives its error from there
      const body = (parse(err) ?? (output === 'text' ? undefined : parse(out)))?.error;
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

  /**
   * One socket request `{id, method, params}` on a connection of its own, for what the CLI does not
   * offer: the first line back is the answer, its `result` returned; an `error` fails with herdr's
   * message (its code kept for the methods that map it).
   */
  private async request(method: string, params: object): Promise<any> {
    const socket = await this.socketPath();
    const line = await new Promise<string>((done, fail) => {
      const conn = connect(socket);
      let buf = '';
      const timer = setTimeout(() => { conn.destroy(); fail(new HerdrError('failed', `herdr ${method} timed out`)); }, this.requestTimeoutMs);
      const end = (f: () => void) => { clearTimeout(timer); conn.destroy(); f(); };
      conn.setEncoding('utf8');
      conn.on('connect', () => conn.write(`${JSON.stringify({ id: 'drover', method, params })}\n`));
      conn.on('data', (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl >= 0) end(() => done(buf.slice(0, nl)));
      });
      conn.on('error', e => end(() => fail(new HerdrError('failed', `cannot reach herdr for ${method}: ${e.message}`))));
      conn.on('close', () => end(() => fail(new HerdrError('failed', `herdr closed the connection before answering ${method}`))));
    });
    const json = parse(line);
    if (json?.error) throw new CommandError(json.error.code, json.error.message ?? `herdr ${method} failed`);
    if (!json?.result || typeof json.result !== 'object') throw new HerdrError('failed', `herdr ${method} returned an unexpected answer`);
    return json.result;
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

  async createWorktree(repoPath: string, branch: string, label?: string): Promise<WorktreeInfo> {
    return worktree(await this.herdr(['worktree', 'create', '--cwd', repoPath, '--branch', branch, '--no-focus', ...(label === undefined ? [] : ['--label', label])], 'result'), 'herdr worktree create');
  }

  async openWorktree(path: string, repoPath?: string): Promise<WorktreeInfo> {
    return worktree(await this.herdr(['worktree', 'open', '--path', path, ...(repoPath === undefined ? [] : ['--cwd', repoPath]), '--no-focus'], 'result'), 'herdr worktree open');
  }

  async socketPath(): Promise<string> {
    const socket = (await this.herdr(['status', '--json'], 'status')).socket;
    if (typeof socket !== 'string' || !socket) throw new HerdrError('failed', 'herdr status gave no socket path');
    return socket;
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

  async splitPane(paneId: string, opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<string> {
    const env = Object.entries(opts.env ?? {}).flatMap(([name, value]) => ['--env', `${name}=${value}`]);
    const result = await this.herdr(['pane', 'split', paneId, '--direction', 'right', '--no-focus', ...(opts.cwd === undefined ? [] : ['--cwd', opts.cwd]), ...env], 'result');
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
    const start = () => this.herdr(['agent', 'start', name, '--kind', kind, '--pane', paneId, '--timeout', String(AGENT_START_TIMEOUT_MS), '--', ...args], 'none');
    const began = Date.now();
    for (let pause = this.restartAgentMs; ; pause = Math.min(pause * 2, RESTART_AGENT_MAX_MS)) {
      try {
        return await start();
      } catch (e) {
        if (!(e instanceof CommandError && SHELL_STARTING.test(e.message)) || Date.now() - began + pause > this.restartAgentTotalMs) throw e;
      }
      await Bun.sleep(pause); // the shell was still starting: herdr says to wait for its prompt and retry
    }
  }

  async runInPane(paneId: string, command: string): Promise<void> {
    await this.herdr(['pane', 'run', paneId, command], 'none');
  }

  async prompt(paneId: string, text: string, opts: { fake?: boolean } = {}): Promise<void> {
    if (!opts.fake) {
      try {
        await this.herdr(['agent', 'prompt', paneId, text], 'none');
      } catch (e) {
        if (isCode(e, 'agent_blocked')) throw new HerdrError('agent_blocked', (e as Error).message);
        throw e;
      }
      return;
    }
    // drover's fake agent is a plain program: it never gets `text`, only the fixed continue line.
    await this.herdr(['pane', 'send-text', paneId, FAKE_CONTINUE], 'none');
    await this.herdr(['pane', 'send-keys', paneId, 'enter'], 'none');
  }

  async sendKeys(paneId: string, keys: string[]): Promise<void> {
    if (!keys.length || !keys.every(isKey)) throw new HerdrError('failed', 'not a key drover sends');
    await this.herdr(['agent', 'send-keys', paneId, ...keys], 'none');
  }

  async read(paneId: string, lines: number): Promise<string> {
    const out: string = await this.herdr(['pane', 'read', paneId, '--source', 'recent', '--lines', String(lines)], 'text');
    return out.endsWith('\n') ? out.slice(0, -1) : out;
  }

  async snapshot(): Promise<PaneInfo[]> {
    const result = await this.herdr(['api', 'snapshot'], 'result');
    const panes = result.snapshot?.panes;
    if (!Array.isArray(panes)) throw new HerdrError('failed', 'herdr api snapshot returned an unexpected answer');
    // A workspace herdr lists without a worktree was not opened for a checkout: its path is ''.
    const workspaces: { workspace_id: string; label?: string; worktree?: { checkout_path?: string } }[] | undefined =
      Array.isArray(result.snapshot.workspaces) ? result.snapshot.workspaces : undefined;
    const paths = workspaces && new Map(workspaces.map(w => [w.workspace_id, typeof w.worktree?.checkout_path === 'string' ? w.worktree.checkout_path : '']));
    const workspaceLabels = new Map((workspaces ?? []).flatMap(w => typeof w.label === 'string' ? [[w.workspace_id, w.label] as const] : []));
    return (panes as { pane_id: string; workspace_id: string; terminal_id?: string; label?: string; agent?: string | null; agent_status: string }[])
      .map(p => {
        const pane: PaneInfo = {
          paneId: p.pane_id,
          workspaceId: p.workspace_id,
          status: !p.agent ? 'none' : STATUSES.has(p.agent_status as AgentStatus) ? p.agent_status as AgentStatus : 'unknown',
        };
        if (paths) pane.workspacePath = paths.get(p.workspace_id) ?? '';
        if (typeof p.terminal_id === 'string') pane.terminalId = p.terminal_id;
        if (typeof p.label === 'string') pane.label = p.label;
        const workspaceLabel = workspaceLabels.get(p.workspace_id);
        if (workspaceLabel !== undefined) pane.workspaceLabel = workspaceLabel;
        return pane;
      });
  }

  async focusPane(paneId: string): Promise<void> {
    await this.request('pane.focus', { pane_id: paneId });
  }

  async renamePane(paneId: string, label: string): Promise<void> {
    await this.request('pane.rename', { pane_id: paneId, label });
  }

  async renameWorkspace(workspaceId: string, label: string): Promise<void> {
    await this.request('workspace.rename', { workspace_id: workspaceId, label });
  }

  async focusWorkspace(workspaceId: string): Promise<void> {
    await this.request('workspace.focus', { workspace_id: workspaceId });
  }

  async notify(title: string, body: string | null, sound: 'none' | 'done' | 'request'): Promise<void> {
    await this.request('notification.show', { title, body, sound });
  }

  async closeWorkspace(workspaceId: string): Promise<void> {
    try {
      await this.herdr(['workspace', 'close', workspaceId], 'none');
    } catch (e) {
      if (isCode(e, 'workspace_group_close_required')) throw new HerdrError('in_use', (e as Error).message);
      if (!isCode(e, 'workspace_not_found')) throw e;
    }
  }

  async paneIdle(paneId: string): Promise<boolean> {
    const info = (await this.herdr(['pane', 'process-info', '--pane', paneId], 'result')).process_info;
    const fg: { pid?: unknown }[] | undefined = Array.isArray(info?.foreground_processes) ? info.foreground_processes : undefined;
    if (typeof info?.shell_pid !== 'number' || !fg) throw new HerdrError('failed', 'herdr pane process-info returned an unexpected answer');
    return fg.length > 0 && info.foreground_process_group_id === info.shell_pid && fg.every(p => p.pid === info.shell_pid);
  }

  async linkPlugin(dir: string): Promise<{ pluginId: string; warnings: string[] }> {
    const plugin = (await this.request('plugin.link', { path: dir })).plugin;
    const warnings: unknown[] = Array.isArray(plugin?.warnings) ? plugin.warnings : [];
    return { pluginId: text(plugin?.plugin_id, 'herdr plugin.link'), warnings: warnings.map(String) };
  }

  async plugins(): Promise<{ pluginId: string; name: string; panes: string[] }[]> {
    const plugins = (await this.request('plugin.list', {})).plugins;
    if (!Array.isArray(plugins)) throw new HerdrError('failed', 'herdr plugin.list returned an unexpected answer');
    return plugins.map((p: { plugin_id: string; name: string; panes?: { id: string }[] }) => ({
      pluginId: p.plugin_id, name: p.name, panes: (p.panes ?? []).map(x => x.id),
    }));
  }

  async openPluginPane(pluginId: string, entrypoint: string, opts: { targetPaneId?: string; workspaceId?: string; cwd?: string; placement: 'split' | 'tab' }): Promise<string> {
    const result = await this.request('plugin.pane.open', {
      plugin_id: pluginId, entrypoint, placement: opts.placement,
      ...(opts.targetPaneId === undefined ? {} : { target_pane_id: opts.targetPaneId }),
      ...(opts.workspaceId === undefined ? {} : { workspace_id: opts.workspaceId }),
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
    });
    return text(result.plugin_pane?.pane?.pane_id, 'herdr plugin.pane.open');
  }

  onChange(cb: () => void): void {
    this.listeners.push(cb);
    if (this.listeners.length === 1) this.subscribe();
  }

  onReconnect(cb: () => void): void {
    this.reconnectListeners.push(cb);
  }

  /** Ends the event connection and stops reconnecting. */
  close(): void {
    this.closed = true;
    this.generation++;
    clearTimeout(this.retry);
    clearTimeout(this.resub);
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
    this.subscribedAt = Date.now();
    clearTimeout(this.resub);
    this.resub = undefined;
    clearTimeout(this.retry);
    this.events?.destroy();
    this.events = undefined;
    this.open(gen).catch(() => this.reconnect(gen));
  }

  /** Lifecycle events for everything, agent status for each pane that exists now. */
  private async open(gen: number): Promise<void> {
    const socketPath = await this.socketPath();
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
    const sub = { started: false, refused: false };
    let buf = '';
    conn.on('connect', () => conn.write(`${JSON.stringify({ id: 'drover-events', method: 'events.subscribe', params: { subscriptions } })}\n`));
    conn.on('data', (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) this.handle(gen, line, sub, () => clearTimeout(starting));
      }
    });
    conn.on('error', () => {}); // 'close' follows
    conn.on('close', () => {
      clearTimeout(starting);
      this.reconnect(gen, sub.refused);
    });
  }

  /**
   * One line of the event connection. An error before `subscription_started` is a refused request (a
   * listed pane closed in between): subscribed again, nothing was lost. An error after it
   * (`events_lost`) breaks the connection like a close does.
   */
  private handle(gen: number, line: string, sub: { started: boolean; refused: boolean }, started: () => void): void {
    if (gen !== this.generation) return;
    const msg = parse(line);
    if (!msg) return;
    if (msg.error) { // the close handler subscribes again
      sub.refused = !sub.started;
      this.events?.destroy();
      return;
    }
    if (msg.result?.type === 'subscription_started') {
      sub.started = true;
      this.up = true;
      started();
      this.backoff = BACKOFF_MIN_MS;
      if (this.lost) { // back after a break, not after replacing our own subscription: herdr may have restarted
        this.lost = false;
        for (const cb of this.reconnectListeners) cb();
      }
    }
    this.fire(); // an event, or a fresh subscription after which the engine re-reads the snapshot
    if (msg.event === 'pane_created') this.resubscribe(); // the new pane needs its own agent-status entry
  }

  /** Replaces the subscription so that it covers the panes there are now: once for a burst of new panes, at most every 250 ms. */
  private resubscribe(): void {
    if (this.resub || this.closed) return;
    const wait = Math.max(0, this.subscribedAt + RESUBSCRIBE_MIN_MS - Date.now());
    this.resub = setTimeout(() => {
      this.resub = undefined;
      this.subscribe();
    }, wait);
  }

  /**
   * The current connection closed, or could not be opened: subscribe again after the backoff. Only a
   * break after a subscription had started, and not a refused request, makes the next start a
   * reconnect (`lost`): herdr may have restarted in between.
   */
  private reconnect(gen: number, refused = false): void {
    if (gen !== this.generation || this.closed) return;
    if (this.up && !refused) {
      this.up = false;
      this.lost = true;
    }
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

/** What `worktree create` and `worktree open` answer with. */
function worktree(result: any, label: string): WorktreeInfo {
  return {
    path: text(result.worktree?.path, label), workspaceId: text(result.workspace?.workspace_id, label), rootPaneId: text(result.root_pane?.pane_id, label),
  };
}

function text(v: unknown, label: string): string {
  if (typeof v !== 'string' || !v) throw new HerdrError('failed', `${label} returned an unexpected answer`);
  return v;
}
