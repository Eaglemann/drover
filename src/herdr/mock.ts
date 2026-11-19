import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentKind } from '../types';
import { type AgentStatus, type HerdrDriver, HerdrError, type PaneInfo } from './driver';

export class MockHerdr implements HerdrDriver {
  calls: { method: string; args: unknown[] }[] = [];
  private panes = new Map<string, PaneInfo>();
  private log = new Map<string, { prompts: string[]; commands: string[]; lines: string[] }>();
  private nextWorkspace = 1;
  private nextPane = new Map<string, number>();
  private dirty = new Set<string>();
  private dirs: string[] = [];
  private listeners: (() => void)[] = [];
  private failures = new Map<string, Error>();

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
    this.panes.set(paneId, { paneId, workspaceId, status: 'none' });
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

  async createWorktree(repoPath: string, branch: string) {
    this.record('createWorktree', [repoPath, branch]);
    const path = mkdtempSync(join(tmpdir(), 'drover-mock-wt-'));
    this.dirs.push(path);
    const workspaceId = `w${this.nextWorkspace++}`;
    return { path, workspaceId, rootPaneId: this.addPane(workspaceId) };
  }

  async removeWorktree(workspaceId: string): Promise<void> {
    this.record('removeWorktree', [workspaceId]);
    if (this.dirty.has(workspaceId)) throw new HerdrError('dirty', `workspace ${workspaceId} has uncommitted changes`);
    for (const [id, p] of this.panes) if (p.workspaceId === workspaceId) this.panes.delete(id);
  }

  async splitPane(paneId: string): Promise<string> {
    this.record('splitPane', [paneId]);
    return this.addPane(this.pane(paneId).workspaceId);
  }

  async closePane(paneId: string): Promise<void> {
    this.record('closePane', [paneId]);
    this.panes.delete(paneId);
  }

  async startAgent(paneId: string, kind: Exclude<AgentKind, 'fake'>, args: string[]): Promise<void> {
    this.record('startAgent', [paneId, kind, args]);
    this.pane(paneId).status = 'idle';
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
    this.pane(paneId);
    const h = this.history(paneId);
    h.prompts.push(text);
    h.lines.push(text);
  }

  async read(paneId: string, lines: number): Promise<string> {
    this.record('read', [paneId, lines]);
    return this.history(paneId).lines.slice(-lines).join('\n');
  }

  async snapshot(): Promise<PaneInfo[]> {
    this.record('snapshot', []);
    return [...this.panes.values()].map(p => ({ ...p }));
  }

  onChange(cb: () => void): void {
    this.record('onChange', [cb]);
    this.listeners.push(cb);
  }

  // test controls
  setStatus(paneId: string, status: AgentStatus) {
    this.pane(paneId).status = status;
  }
  killPane(paneId: string) {
    this.panes.delete(paneId);
  }
  /** The next call of `method` is recorded, then rejects once with `error`. */
  failNext(method: string, error: Error = new HerdrError('failed', `${method} failed (injected)`)) {
    this.failures.set(method, error);
  }
  markDirty(workspaceId: string) {
    this.dirty.add(workspaceId);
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
