import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentKind } from '../types';
import { type AgentStatus, type HerdrDriver, HerdrError, isKey, type PaneInfo } from './driver';

export class MockHerdr implements HerdrDriver {
  calls: { method: string; args: unknown[] }[] = [];
  private panes = new Map<string, PaneInfo>();
  private paths = new Map<string, string>(); // workspace id -> its checkout
  private nextTerminal = 1;
  private reconnectListeners: (() => void)[] = [];
  socket = '/mock/herdr.sock';
  private log = new Map<string, { prompts: string[]; commands: string[]; lines: string[] }>();
  private nextWorkspace = 1;
  private nextPane = new Map<string, number>();
  private dirty = new Set<string>();
  private dirs: string[] = [];
  private listeners: (() => void)[] = [];
  private failures = new Map<string, Error>();
  private pluginList: { pluginId: string; name: string; panes: string[] }[] = [];
  private busy = new Set<string>(); // panes running something besides their shell

  private record(method: string, args: unknown[]) {
    this.calls.push({ method, args });
    const failure = this.failures.get(method);
    if (failure) {
      this.failures.delete(method);
      throw failure;
    }
  }

  private history(paneId: string) {
    let h = this.log.get(paneId);
    if (!h) this.log.set(paneId, (h = { prompts: [], commands: [], lines: [] }));
    return h;
  }

  private addPane(workspaceId: string): string {
    const n = (this.nextPane.get(workspaceId) ?? 0) + 1;
    this.nextPane.set(workspaceId, n);
    const paneId = `${workspaceId}:p${n}`;
    this.panes.set(paneId, { paneId, workspaceId, status: 'none', terminalId: `term_${this.nextTerminal++}` });
    return paneId;
  }

  private pane(paneId: string): PaneInfo {
    const p = this.panes.get(paneId);
    if (!p) throw new HerdrError('failed', `unknown pane ${paneId}`);
    return p;
  }

  async ensureReady(): Promise<void> {
    this.record('ensureReady', []);
  }

  async createWorktree(repoPath: string, branch: string, label?: string) {
    this.record('createWorktree', label === undefined ? [repoPath, branch] : [repoPath, branch, label]);
    const open = (p: string) => [...this.paths].some(([id, x]) => x === p && [...this.panes.values()].some(q => q.workspaceId === id));
    if (this.opensMainCheckout && !open(repoPath)) this.workspace(repoPath);
    const path = mkdtempSync(join(tmpdir(), 'drover-mock-wt-'));
    this.dirs.push(path);
    return this.workspace(path);
  }

  private workspace(path: string) {
    const workspaceId = `w${this.nextWorkspace++}`;
    this.paths.set(workspaceId, path);
    return { path, workspaceId, rootPaneId: this.addPane(workspaceId) };
  }

  async openWorktree(path: string, repoPath?: string) {
    this.record('openWorktree', repoPath === undefined ? [path] : [path, repoPath]);
    if (!existsSync(path)) throw new HerdrError('failed', 'worktree path not found');
    for (const [workspaceId, p] of this.paths) {
      const pane = [...this.panes.values()].find(x => x.workspaceId === workspaceId);
      if (p === path && pane) return { path, workspaceId, rootPaneId: pane.paneId };
    }
    return this.workspace(path);
  }

  async removeWorktree(workspaceId: string): Promise<void> {
    this.record('removeWorktree', [workspaceId]);
    if (this.dirty.has(this.paths.get(workspaceId) ?? workspaceId)) throw new HerdrError('dirty', `workspace ${workspaceId} has uncommitted changes`);
    if (![...this.panes.values()].some(p => p.workspaceId === workspaceId)) return; // unknown workspace
    for (const [id, p] of this.panes) if (p.workspaceId === workspaceId) this.panes.delete(id);
    const path = this.paths.get(workspaceId);
    if (path && this.dirs.includes(path)) rmSync(path, { recursive: true, force: true }); // the checkout goes with it
  }

  async splitPane(paneId: string, opts?: { cwd?: string; env?: Record<string, string> }): Promise<string> {
    this.record('splitPane', opts ? [paneId, opts] : [paneId]);
    return this.addPane(this.pane(paneId).workspaceId);
  }

  async closePane(paneId: string): Promise<void> {
    this.record('closePane', [paneId]);
    this.panes.delete(paneId);
  }

  /** What a started agent draws, as Claude Code and Codex draw their input boxes (engine/launching.ts `INPUT_BOX`); a test may clear it. */
  startScreen: Partial<Record<AgentKind, string>> = {
    claude: '╭───╮\n│ > │\n╰───╯\n  ⏵⏵ don\'t ask on (shift+tab to cycle)', codex: '│ >_ OpenAI Codex (v0.145.0) │\n│ model: gpt /model to change │\n› Explain this codebase',
  };

  async startAgent(paneId: string, kind: Exclude<AgentKind, 'fake'>, args: string[]): Promise<void> {
    this.record('startAgent', [paneId, kind, args]);
    this.pane(paneId).status = 'idle';
    const drawn = this.startScreen[kind];
    if (drawn !== undefined) this.history(paneId).lines.push(drawn);
  }

  async runInPane(paneId: string, command: string): Promise<void> {
    this.record('runInPane', [paneId, command]);
    this.pane(paneId);
    const h = this.history(paneId);
    h.commands.push(command);
    h.lines.push(command);
  }

  async prompt(paneId: string, text: string, opts?: { fake?: boolean }): Promise<void> {
    this.record('prompt', opts === undefined ? [paneId, text] : [paneId, text, opts]);
    // As herdr's `agent prompt` does, before any input is sent; the fake agent's line goes to the pane.
    if (!opts?.fake && this.pane(paneId).status === 'blocked') throw new HerdrError('agent_blocked', `agent ${paneId} is blocked`);
    const h = this.history(paneId);
    h.prompts.push(text);
    h.lines.push(text);
  }

  async sendKeys(paneId: string, keys: string[]): Promise<void> {
    this.record('sendKeys', [paneId, keys]);
    this.pane(paneId);
    if (!keys.every(isKey)) throw new HerdrError('failed', 'not a key drover sends');
  }

  async read(paneId: string, lines: number): Promise<string> {
    this.record('read', [paneId, lines]);
    this.pane(paneId);
    return this.history(paneId).lines.slice(-lines).join('\n');
  }

  async snapshot(): Promise<PaneInfo[]> {
    this.record('snapshot', []);
    return [...this.panes.values()].map(p => ({ ...p, workspacePath: this.paths.get(p.workspaceId) ?? '' }));
  }

  onChange(cb: () => void): void {
    this.record('onChange', [cb]);
    this.listeners.push(cb);
  }

  onReconnect(cb: () => void): void {
    this.reconnectListeners.push(cb);
  }

  async socketPath(): Promise<string> {
    this.record('socketPath', []);
    return this.socket;
  }

  async focusPane(paneId: string): Promise<void> {
    this.record('focusPane', [paneId]);
    this.pane(paneId);
  }

  async paneIdle(paneId: string): Promise<boolean> {
    this.record('paneIdle', [paneId]);
    this.pane(paneId);
    return !this.busy.has(paneId);
  }

  async renamePane(paneId: string, label: string): Promise<void> {
    this.record('renamePane', [paneId, label]);
  }

  async renameWorkspace(workspaceId: string, label: string): Promise<void> {
    this.record('renameWorkspace', [workspaceId, label]);
  }

  async focusWorkspace(workspaceId: string): Promise<void> {
    this.record('focusWorkspace', [workspaceId]);
  }

  async notify(title: string, body: string | null, sound: 'none' | 'done' | 'request'): Promise<void> {
    this.record('notify', [title, body, sound]);
  }

  async closeWorkspace(workspaceId: string): Promise<void> {
    this.record('closeWorkspace', [workspaceId]);
    this.closeWorkspaceByUser(workspaceId);
  }

  /** Links the plugin whose manifest is in `dir`. */
  async linkPlugin(dir: string): Promise<{ pluginId: string; warnings: string[] }> {
    this.record('linkPlugin', [dir]);
    const m = Bun.TOML.parse(readFileSync(join(dir, 'herdr-plugin.toml'), 'utf8')) as { id: string; panes?: { id: string }[] };
    this.addPlugin(m.id, (m.panes ?? []).map(p => p.id));
    return { pluginId: m.id, warnings: [] };
  }

  async plugins(): Promise<{ pluginId: string; name: string; panes: string[] }[]> {
    this.record('plugins', []);
    return this.pluginList.map(p => ({ ...p, panes: [...p.panes] }));
  }

  async openPluginPane(pluginId: string, entrypoint: string, opts: { targetPaneId?: string; workspaceId?: string; cwd?: string; placement: 'split' | 'tab' }): Promise<string> {
    this.record('openPluginPane', [pluginId, entrypoint, opts]);
    if (!this.pluginList.some(p => p.pluginId === pluginId && p.panes.includes(entrypoint))) throw new HerdrError('failed', 'plugin not found');
    const workspaceId = opts.targetPaneId ? this.pane(opts.targetPaneId).workspaceId : opts.workspaceId ?? [...this.panes.values()][0]?.workspaceId;
    if (!workspaceId || ![...this.panes.values()].some(p => p.workspaceId === workspaceId)) throw new HerdrError('failed', 'no workspace to open the pane in');
    return this.addPane(workspaceId);
  }

  // test controls
  /** As herdr's `worktree create` does, `createWorktree` also opens a workspace for the main checkout, unless one is open for it. */
  opensMainCheckout = false;
  addPlugin(pluginId: string, panes: string[]) {
    this.pluginList = [...this.pluginList.filter(p => p.pluginId !== pluginId), { pluginId, name: pluginId, panes }];
  }
  /** The pane runs something besides its shell (a program the human started in it): `paneIdle` says false. */
  setBusy(paneId: string, busy = true) {
    if (busy) this.busy.add(paneId);
    else this.busy.delete(paneId);
  }
  setStatus(paneId: string, status: AgentStatus) {
    this.pane(paneId).status = status;
  }
  /** What the program in the pane printed: `read` returns it after what was typed into the pane before. */
  show(paneId: string, text: string) {
    this.history(paneId).lines.push(text);
  }
  /** The program in the pane redrew its whole screen as `text`: what it showed before is gone from `read`. */
  redraw(paneId: string, text: string) {
    this.history(paneId).lines = [text];
  }
  killPane(paneId: string) {
    this.panes.delete(paneId);
  }
  /** Closes a workspace as a user would in herdr: its panes go, the checkout stays on disk. Not recorded. */
  closeWorkspaceByUser(workspaceId: string) {
    for (const [id, p] of this.panes) if (p.workspaceId === workspaceId) this.panes.delete(id);
  }
  /**
   * herdr reused an id: `paneId` (gone or not) is now a pane of another workspace, a stranger's by
   * default. Returns that workspace's id.
   */
  recyclePane(paneId: string, workspaceId = `w${this.nextWorkspace++}`): string {
    if (!this.paths.has(workspaceId)) this.paths.set(workspaceId, '/somewhere/else');
    this.panes.set(paneId, { paneId, workspaceId, status: 'none', terminalId: `term_${this.nextTerminal++}` });
    return workspaceId;
  }
  /** herdr reused a workspace id: it now names a workspace opened for `path`, with one pane. */
  recycleWorkspace(workspaceId: string, path = '/somewhere/else'): string {
    this.closeWorkspaceByUser(workspaceId);
    this.paths.set(workspaceId, path);
    return this.addPane(workspaceId);
  }
  /** herdr restarted: every pane is back under its id on a new terminal, whatever ran in it is gone, and the event connection returns. */
  restart() {
    for (const p of this.panes.values()) {
      p.terminalId = `term_${this.nextTerminal++}`;
      p.status = 'none';
    }
    for (const cb of this.reconnectListeners) cb();
  }
  /** The next call of `method` is recorded, then rejects once with `error`. */
  failNext(method: string, error: Error = new HerdrError('failed', `${method} failed (injected)`)) {
    this.failures.set(method, error);
  }
  /** The checkout the workspace is open for has uncommitted changes: it stays so under whatever workspace opens it later. */
  markDirty(workspaceId: string, dirty = true) {
    const path = this.paths.get(workspaceId) ?? workspaceId;
    if (dirty) this.dirty.add(path);
    else this.dirty.delete(path);
  }
  prompts(paneId: string): string[] {
    return [...this.history(paneId).prompts];
  }
  commands(paneId: string): string[] {
    return [...this.history(paneId).commands];
  }
  fire() {
    for (const cb of this.listeners) cb();
  }
  cleanup() {
    for (const d of this.dirs) rmSync(d, { recursive: true, force: true });
    this.dirs = [];
  }
}
