import type { AgentKind } from '../types';

export type AgentStatus = 'working' | 'blocked' | 'done' | 'idle' | 'unknown' | 'none'; // none: pane exists, no agent in it
export interface PaneInfo { paneId: string; workspaceId: string; status: AgentStatus }

export class HerdrError extends Error {
  constructor(public code: 'not_running' | 'protocol_mismatch' | 'dirty' | 'failed', message: string) {
    super(message);
    this.name = 'HerdrError';
  }
}

export interface HerdrDriver {
  ensureReady(): Promise<void>; // throws HerdrError('not_running' | 'protocol_mismatch')
  createWorktree(repoPath: string, branch: string): Promise<{ path: string; workspaceId: string; rootPaneId: string }>;
  removeWorktree(workspaceId: string): Promise<void>; // throws HerdrError('dirty') when git refuses
  splitPane(paneId: string): Promise<string>; // returns the new pane id
  closePane(paneId: string): Promise<void>; // no error if already gone
  startAgent(paneId: string, kind: Exclude<AgentKind, 'fake'>, args: string[]): Promise<void>;
  runInPane(paneId: string, command: string): Promise<void>;
  prompt(paneId: string, text: string): Promise<void>;
  read(paneId: string, lines: number): Promise<string>;
  snapshot(): Promise<PaneInfo[]>; // every pane herdr has
  onChange(cb: () => void): void; // fired on any event and after events_lost
}
