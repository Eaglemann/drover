import type { AgentKind } from '../types';

export type AgentStatus = 'working' | 'blocked' | 'done' | 'idle' | 'unknown' | 'none'; // none: pane exists, no agent in it
/**
 * One pane of the snapshot. `workspacePath` is the checkout its workspace was opened for, as herdr
 * spells it (compare with `samePath`): '' when herdr reports the workspace without one, undefined
 * when the driver cannot tell. `terminalId` names the terminal in the pane: herdr restores pane ids
 * after a restart, on new terminals.
 */
export interface PaneInfo { paneId: string; workspaceId: string; status: AgentStatus; workspacePath?: string; terminalId?: string }
export interface WorktreeInfo { path: string; workspaceId: string; rootPaneId: string }

/** The only line sent to drover's fake agent in place of a prompt; harmless if a shell reads it. */
export const FAKE_CONTINUE = 'drover-continue';

export class HerdrError extends Error {
  constructor(public code: 'not_running' | 'protocol_mismatch' | 'dirty' | 'failed', message: string) {
    super(message);
    this.name = 'HerdrError';
  }
}

export interface HerdrDriver {
  ensureReady(): Promise<void>; // throws HerdrError('not_running' | 'protocol_mismatch')
  createWorktree(repoPath: string, branch: string): Promise<WorktreeInfo>;
  openWorktree(path: string): Promise<WorktreeInfo>; // a workspace for a checkout that exists; the one already open for it, if any
  removeWorktree(workspaceId: string): Promise<void>; // throws HerdrError('dirty') when git refuses
  splitPane(paneId: string): Promise<string>; // returns the new pane id
  closePane(paneId: string): Promise<void>; // no error if already gone
  startAgent(paneId: string, kind: Exclude<AgentKind, 'fake'>, args: string[]): Promise<void>;
  runInPane(paneId: string, command: string): Promise<void>;
  // To a recognised agent only. With `fake` (the pane runs drover's fake agent) `text` is ignored and
  // FAKE_CONTINUE plus Enter is sent instead: untrusted text is never typed into a plain program.
  prompt(paneId: string, text: string, opts?: { fake?: boolean }): Promise<void>;
  // To a recognised agent only: herdr's key names (`enter`, `esc`, `y`, ...), each pressed in turn; never text.
  sendKeys(paneId: string, keys: string[]): Promise<void>;
  read(paneId: string, lines: number): Promise<string>;
  snapshot(): Promise<PaneInfo[]>; // every pane herdr has
  onChange(cb: () => void): void; // fired on any event and after events_lost
  onReconnect(cb: () => void): void; // fired when the event connection was lost and is back: herdr may have restarted
  socketPath(): Promise<string>; // the socket of the herdr session this driver talks to
}
