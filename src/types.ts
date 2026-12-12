export type AgentKind = 'claude' | 'codex' | 'opencode' | 'cursor' | 'fake';
export type Power = 'read_code' | 'edit_code' | 'edit_docs' | 'write_vault' | 'run_tests'
  | 'commit' | 'comment' | 'reject_stage' | 'nudge_agent' | 'restart_agent' | 'pause_ticket';
export type TicketKind = 'ticket' | 'loop' | 'review' | 'drift';
export type TicketState = 'new' | 'queued' | 'active' | 'waiting_human' | 'paused' | 'done' | 'cancelled' | 'failed' | 'watching' | 'limited';
export type RunState = 'starting' | 'working' | 'checking' | 'waiting_gate' | 'passed' | 'rejected' | 'failed' | 'interrupted';
export type AskType = 'approve' | 'question' | 'task' | 'choice';
export type AskKind = 'agent' | 'gate' | 'human_stage' | 'stopped_stage' | 'missing_worktree'
  | 'reject_limit' | 'failed' | 'grant' | 'diff' | 'budget' | 'block' | 'reviewer' | 'pr' | 'script' | 'note' | 'limit' | 'vault';
/** Who an ask is for: a label only (drover has one human), shown so its owner can pass the question on. */
export type Audience = 'product' | 'design' | 'engineering';
export const AUDIENCES: readonly Audience[] = ['product', 'design', 'engineering'];
export type Proof = 'verified' | 'judged' | 'reported';
export type Actor = 'human' | 'supervisor' | 'daemon' | `persona:${string}`;

export interface Persona { name: string; agent: AgentKind; model?: string; effort?: string; can: Power[]; prompt: string }
export interface Stage {
  id: string; owner?: string; owners?: string[]; keeper?: string; prompt?: string; instructions?: string; script?: string;
  check?: Record<string, string>; goal?: string; judge?: string; gate?: 'human';
  /** Who the stage's gate or human task is for; none (and in a snapshot from before) is engineering. */
  audience?: Audience;
  onReject?: string; maxAttempts: number; timeoutMin: number; selfAudit: boolean;
  /** Read-only reviewers of the stage's own output, seated before its gate, and what they are told (engine/stage-panel.ts). */
  panel?: string[]; panelPrompt?: string;
}
export interface ReviewConfig { owners: string[]; prompt?: string; brief: string; briefPrompt?: string; remember?: string }
export type Billing = 'subscription' | 'api';
export type LimitKind = 'claude' | 'codex' | 'fake';
export interface ProjectConfig {
  name: string; root: string; repos: Record<string, string>; branch: string;
  limits: { maxActiveTickets: number; maxAgents: number; tokensPerTicket: number; supervisorTokens: number;
    billing: Record<LimitKind, Billing>; warnAt: number; limitProbeMin: number };
  setup?: string; neverAuto: string[]; askFirst: Record<string, string[]>; supervisor?: string;
  stages: Stage[]; review?: ReviewConfig; vault?: { path: string; mcp?: string };   // vault.path: absolute
  /** `trusted_git_programs`: the commands of the git config that git starts by itself and the human vouches for (engine/repo-config.ts); none in an older snapshot. */
  trustedGitPrograms?: string[];
  /** `drift.linters`: whether the daemon runs a repo's dependency linter after a stage that edits code (engine/rules.ts); a snapshot from before reads as true. */
  drift: { linters: boolean };
  /** `notifications`: whether herdr is told when a ticket needs the human or is done; a snapshot from before reads as true. */
  notifications?: boolean;
  flows: Record<string, Stage[]>; defaultFlow: string; resume: boolean;   // stages: the default flow's, or the one flow of a ticket's snapshot
  personas: Record<string, Persona>; prompts: Record<string, string>;   // prompts: file path -> contents
}
export interface Ticket { key: string; project: string; title: string; state: TicketState; stageId: string | null; dry: boolean; config: ProjectConfig | null;
  queuedSeq: number | null; budgetGrants: number; auto: boolean | null; takenOver: boolean; kind: TicketKind; flow: string | null }
export interface StageRun { id: number; ticket: string; stageId: string; n: number; round: number; persona: string | null;
  paneId: string | null; state: RunState; proof: Proof | null; summary: string | null; lastOutput: string | null; startedAt: number; endedAt: number | null;
  terminalId: string | null; gateAt: number | null; stops: number; stopCause: string | null;
  transcript: string | null; tokens: number | null; cacheTokens: number | null;
  audit: { trees: string; trace: string } | null; lastTrees: string | null; session: string | null; limited: number; limitUntil: number | null }
export interface Ask { id: number; ticket: string; runId: number | null; type: AskType; title: string; body: string;
  options: string[]; state: 'open' | 'answered'; answer: string | null; note: string | null; kind: AskKind; subject: string | null;
  appliedAt: number | null; deliveredAt: number | null; deferredAt: number | null; why: string | null; answeredAt: number | null; audience: Audience }
export type TurnState = 'starting' | 'working' | 'ended';
export type TurnOutcome = 'proposed' | 'declined' | 'timed_out' | 'interrupted' | 'superseded' | 'over_budget' | 'paused' | 'restarted' | 'failed' | 'limited';
export interface SupervisorRun { id: number; project: string; ticket: string; askId: number; persona: string; paneId: string | null; terminalId: string | null;
  state: TurnState; outcome: TurnOutcome | null; transcript: string | null; tokens: number | null; cacheTokens: number | null; startedAt: number; endedAt: number | null }
export interface Proposal { id: number; askId: number; turnId: number; answer: string; source: string; sourceOk: boolean; state: 'open' | 'applied' | 'superseded' }
export type SeatRole = 'reviewer' | 'judge' | 'keeper';
export type SeatState = 'queued' | 'starting' | 'working' | 'ended';
export type SeatOutcome = 'done' | 'timed_out' | 'interrupted' | 'failed' | 'cancelled' | 'waived' | 'limited';
export interface Seat { id: number; ticket: string; runId: number; role: SeatRole; persona: string; try: number; round: number;
  paneId: string | null; terminalId: string | null; state: SeatState; outcome: SeatOutcome | null;
  transcript: string | null; tokens: number | null; cacheTokens: number | null; startedAt: number | null; endedAt: number | null }
export type PrRowState = 'new' | 'pushing' | 'pushed' | 'opening' | 'open' | 'unsure' | 'merged' | 'closed' | 'reviewing';
export interface PrRow { ticket: string; repo: string; branch: string; remote: string; remoteUrl: string | null; state: PrRowState;
  url: string | null; number: number | null; head: string | null; seen: { comments: string[]; failedHead: string | null } }
export interface Finding { severity: 'blocking' | 'raise' | 'nit'; repo: string; file: string; line: number; text: string }
export interface Criterion { id: string; text: string }
export interface LimitHold { kind: LimitKind; since: number; resetsAt: number | null; probeAt: number | null; asked: boolean }
export interface Worktree { ticket: string; repo: string; path: string; workspaceId: string; rootPaneId: string; branch: string; setupDone: boolean; kept: boolean }
export interface Grant { id: number; ticket: string; runId: number; kind: 'once' | 'file'; key: string; detail: string;
  state: 'pending' | 'granted' | 'used' | 'rejected'; askId: number | null }
/**
 * A standing rule (engine/grants.ts): one exact shell command text, for one persona of one project, run from `dir` (from the top of the
 * worktree of `repo`, `.` at the top). `lifts`: what it stands in for, the denial it was made from: one of `RULE_POWERS` (a rule an
 * earlier drover kept for `fence`, `edit_code` or `edit_docs` never applies). `root`: the project's folder, by real path, when it was
 * made; it applies only while the project is there.
 */
export interface Rule { id: number; project: string; persona: string; repo: string; dir: string; command: string; lifts: string; root: string; why: string; askId: number; createdAt: number }
/** The powers a standing rule stands in for: those whose command writes no tracked file. A write outside them is the diff check's to ask about. */
export const RULE_POWERS: readonly string[] = ['run_tests', 'read_code'];
export interface LogEntry { id: number; ts: number; ticket: string | null; actor: Actor; action: string; reason: string | null; source: string | null }
