import type { AgentKind } from '../types';

export type AgentStatus = 'working' | 'blocked' | 'done' | 'idle' | 'unknown' | 'none'; // none: pane exists, no agent in it
/**
 * One pane of the snapshot. `workspacePath` is the checkout its workspace was opened for, as herdr
 * spells it (compare with `samePath`): '' when herdr reports the workspace without one, undefined
 * when the driver cannot tell. `terminalId` names the terminal in the pane: herdr restores pane ids
 * after a restart, on new terminals. `label` is the pane's name in herdr and `workspaceLabel` its workspace's,
 * each only when herdr sends one.
 */
export interface PaneInfo { paneId: string; workspaceId: string; status: AgentStatus; workspacePath?: string; terminalId?: string; label?: string; workspaceLabel?: string }
export interface WorktreeInfo { path: string; workspaceId: string; rootPaneId: string }

/** The only line sent to drover's fake agent in place of a prompt; harmless if a shell reads it. */
export const FAKE_CONTINUE = 'drover-continue';

/**
 * The keys drover presses in an agent's pane, the only ones a block ask's answer may name: one letter
 * or digit, or one of these names, matched exactly. No chord, no modifier, nothing that starts with `-`.
 */
export const KEY_NAMES = ['enter', 'esc', 'tab', 'space', 'backspace', 'up', 'down', 'left', 'right'] as const;
export const isKey = (k: string): boolean => /^[A-Za-z0-9]$/.test(k) || (KEY_NAMES as readonly string[]).includes(k);

/**
 * `agent_blocked`: herdr refused a prompt because the agent is blocked, before any input was sent.
 * `in_use`: herdr refused to close a main checkout's workspace while a worktree workspace is linked to it.
 */
export class HerdrError extends Error {
  constructor(public code: 'not_running' | 'protocol_mismatch' | 'dirty' | 'agent_blocked' | 'in_use' | 'failed', message: string) {
    super(message);
    this.name = 'HerdrError';
  }
}

export interface HerdrDriver {
  ensureReady(): Promise<void>; // throws HerdrError('not_running' | 'protocol_mismatch')
  createWorktree(repoPath: string, branch: string, label?: string): Promise<WorktreeInfo>; // `label`: the workspace's name in herdr
  openWorktree(path: string, repoPath?: string): Promise<WorktreeInfo>; // a workspace for a checkout that exists; the one already open for it, if any. `repoPath`: its repository's main checkout
  removeWorktree(workspaceId: string): Promise<void>; // throws HerdrError('dirty') when git refuses
  splitPane(paneId: string, opts?: { cwd?: string; env?: Record<string, string> }): Promise<string>; // returns the new pane id; `cwd`: where its shell starts; `env`: variables set for it
  closePane(paneId: string): Promise<void>; // no error if already gone
  startAgent(paneId: string, kind: Exclude<AgentKind, 'fake'>, args: string[]): Promise<void>;
  runInPane(paneId: string, command: string): Promise<void>;
  // To a recognised agent only. With `fake` (the pane runs drover's fake agent) `text` is ignored and
  // FAKE_CONTINUE plus Enter is sent instead: untrusted text is never typed into a plain program.
  // Throws HerdrError('agent_blocked') when herdr refuses it because the agent is blocked.
  prompt(paneId: string, text: string, opts?: { fake?: boolean }): Promise<void>;
  // To a recognised agent only: keys that pass `isKey`, each pressed in turn; never text.
  sendKeys(paneId: string, keys: string[]): Promise<void>;
  read(paneId: string, lines: number): Promise<string>;
  snapshot(): Promise<PaneInfo[]>; // every pane herdr has
  onChange(cb: () => void): void; // fired on any event and after events_lost
  onReconnect(cb: () => void): void; // fired when the event connection was lost and is back: herdr may have restarted
  socketPath(): Promise<string>; // the socket of the herdr session this driver talks to
  focusPane(paneId: string): Promise<void>;
  renamePane(paneId: string, label: string): Promise<void>; // the pane's label in herdr
  renameWorkspace(workspaceId: string, label: string): Promise<void>; // the workspace's label in herdr
  focusWorkspace(workspaceId: string): Promise<void>; // makes it herdr's active workspace
  notify(title: string, body: string | null, sound: 'none' | 'done' | 'request'): Promise<void>; // a herdr notification
  closeWorkspace(workspaceId: string): Promise<void>; // no error if already gone; the checkout stays on disk; HerdrError('in_use') when herdr keeps it for a linked worktree workspace
  paneIdle(paneId: string): Promise<boolean>; // whether the pane runs nothing but its shell (only the shell in the foreground); throws when herdr cannot tell
  linkPlugin(dir: string): Promise<{ pluginId: string; warnings: string[] }>; // `dir`: absolute, holds herdr-plugin.toml
  plugins(): Promise<{ pluginId: string; name: string; panes: string[] }[]>; // panes: entrypoint ids
  // Split and zoomed plugin panes need `targetPaneId`; a tab opens in `workspaceId`, else in herdr's active workspace. Returns the new pane id.
  openPluginPane(pluginId: string, entrypoint: string, opts: { targetPaneId?: string; workspaceId?: string; cwd?: string; placement: 'split' | 'tab' }): Promise<string>;
}
