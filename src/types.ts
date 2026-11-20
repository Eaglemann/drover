export type AgentKind = 'claude' | 'codex' | 'opencode' | 'cursor' | 'fake';
export type Power = 'read_code' | 'edit_code' | 'edit_docs' | 'write_vault' | 'run_tests'
  | 'commit' | 'comment' | 'reject_stage' | 'nudge_agent' | 'restart_agent' | 'pause_ticket';
export type TicketState = 'new' | 'queued' | 'active' | 'waiting_human' | 'paused' | 'done' | 'cancelled' | 'failed';
export type RunState = 'starting' | 'working' | 'checking' | 'waiting_gate' | 'passed' | 'rejected' | 'failed' | 'interrupted';
export type AskType = 'approve' | 'question' | 'task' | 'choice';
export type AskKind = 'agent' | 'gate' | 'human_stage' | 'stopped_stage' | 'missing_worktree'
  | 'reject_limit' | 'failed' | 'grant' | 'diff' | 'budget' | 'block';
export type Proof = 'verified' | 'judged' | 'reported';
export type Actor = 'human' | 'supervisor' | 'daemon' | `persona:${string}`;

export interface Persona { name: string; agent: AgentKind; model?: string; effort?: string; can: Power[]; prompt: string }
export interface Stage {
  id: string; owner?: string; owners?: string[]; prompt?: string; instructions?: string; script?: string;
  check?: Record<string, string>; goal?: string; judge?: string; gate?: 'human';
  onReject?: string; maxAttempts: number; timeoutMin: number;
}
export interface ProjectConfig {
  name: string; root: string; repos: Record<string, string>; branch: string;
  limits: { maxActiveTickets: number; maxAgents: number; tokensPerTicket: number; supervisorTokens: number };
  setup?: string; neverAuto: string[]; askFirst: Record<string, string[]>; supervisor?: string;
  stages: Stage[]; review?: unknown; vault?: { path: string; mcp?: string };
  personas: Record<string, Persona>; prompts: Record<string, string>;   // prompts: file path -> contents
}
export interface Ticket { key: string; project: string; title: string; state: TicketState; stageId: string | null; dry: boolean; config: ProjectConfig | null;
  queuedSeq: number | null; budgetGrants: number; auto: boolean | null; takenOver: boolean }
export interface StageRun { id: number; ticket: string; stageId: string; n: number; round: number; persona: string | null;
  paneId: string | null; state: RunState; proof: Proof | null; summary: string | null; lastOutput: string | null; startedAt: number; endedAt: number | null;
  terminalId: string | null; gateAt: number | null; stops: number; stopCause: string | null;
  transcript: string | null; tokens: number | null; cacheTokens: number | null }
export interface Ask { id: number; ticket: string; runId: number | null; type: AskType; title: string; body: string;
  options: string[]; state: 'open' | 'answered'; answer: string | null; note: string | null; kind: AskKind; subject: string | null;
  appliedAt: number | null; deliveredAt: number | null; deferredAt: number | null }
export type TurnState = 'starting' | 'working' | 'ended';
export type TurnOutcome = 'proposed' | 'declined' | 'timed_out' | 'interrupted' | 'superseded' | 'over_budget' | 'paused' | 'restarted' | 'failed';
export interface SupervisorRun { id: number; project: string; ticket: string; askId: number; persona: string; paneId: string | null; terminalId: string | null;
  state: TurnState; outcome: TurnOutcome | null; transcript: string | null; tokens: number | null; cacheTokens: number | null; startedAt: number; endedAt: number | null }
export interface Proposal { id: number; askId: number; turnId: number; answer: string; source: string; sourceOk: boolean; state: 'open' | 'applied' | 'superseded' }
export interface Worktree { ticket: string; repo: string; path: string; workspaceId: string; rootPaneId: string; branch: string; setupDone: boolean; kept: boolean }
export interface Grant { id: number; ticket: string; runId: number; kind: 'once' | 'file'; key: string; detail: string;
  state: 'pending' | 'granted' | 'used' | 'rejected'; askId: number | null }
export interface LogEntry { id: number; ts: number; ticket: string | null; actor: Actor; action: string; reason: string | null; source: string | null }
