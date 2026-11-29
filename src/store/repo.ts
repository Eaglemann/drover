import type { Database } from 'bun:sqlite';
import type { Actor, Ask, Audience, Grant, LimitHold, LimitKind, LogEntry, ProjectConfig, Proposal, PrRow, Rule, RunState, Seat, SeatState, Stage, StageRun, SupervisorRun, Ticket, TicketKind, TicketState, TurnState, Worktree } from '../types';

type Row = Record<string, any>;
/** `defaultFlow`: the project's default flow as its file named it when it was added or a ticket of it last started; null when neither has happened since the column came. */
type Project = { name: string; path: string; auto: boolean; supervisorTokens: number | null; defaultFlow: string | null };

// `state` is not among the columns a patch writes: only setTicketState and setRunState write it.
const TICKET_COLS = {
  project: 'project', title: 'title', stageId: 'stage_id', dry: 'dry', config: 'config_json',
  queuedSeq: 'queued_seq', budgetGrants: 'budget_grants', auto: 'auto', takenOver: 'taken_over', kind: 'kind', flow: 'flow',
};
const RUN_COLS = {
  ticket: 'ticket', stageId: 'stage_id', n: 'n', round: 'round', persona: 'persona', paneId: 'pane_id',
  proof: 'proof', summary: 'summary', lastOutput: 'last_output', startedAt: 'started_at', endedAt: 'ended_at',
  terminalId: 'terminal_id', gateAt: 'gate_at', stops: 'stops', stopCause: 'stop_cause', transcript: 'transcript',
  tokens: 'tokens', cacheTokens: 'cache_tokens',
  audit: 'audit_json', lastTrees: 'last_trees', session: 'session', limited: 'limited', limitUntil: 'limit_until',
};
const TURN_COLS = {
  project: 'project', ticket: 'ticket', askId: 'ask_id', persona: 'persona', paneId: 'pane_id', terminalId: 'terminal_id',
  outcome: 'outcome', transcript: 'transcript', tokens: 'tokens', cacheTokens: 'cache_tokens', startedAt: 'started_at', endedAt: 'ended_at',
};
const SEAT_COLS = {
  ticket: 'ticket', runId: 'run_id', role: 'role', persona: 'persona', try: 'try', round: 'round', paneId: 'pane_id', terminalId: 'terminal_id',
  outcome: 'outcome', transcript: 'transcript', tokens: 'tokens', cacheTokens: 'cache_tokens', startedAt: 'started_at', endedAt: 'ended_at',
};
const PROPOSAL_COLS = { state: 'state' };
const GRANT_COLS = { state: 'state', askId: 'ask_id' };
/** A run whose agent may still be at work: it has not ended and is not waiting at a gate. */
export const LIVE_RUN_STATES: readonly RunState[] = ['starting', 'working', 'checking'];
const LIVE = `state IN (${LIVE_RUN_STATES.map(s => `'${s}'`).join(',')})`;

/**
 * A ticket's config snapshot. One written before schema 4 has none of its fields, and reads as the ticket started: one flow
 * named `default`, resume on, every agent kind on a subscription, and no stage audited (a rule it did not start under).
 * Its `review` block, kept then as the file had it (`brief_prompt`), is no `ReviewConfig` and is dropped: nothing reads a ticket's.
 * One written before `drift.linters` reads with it true, as the linters ran by default from then on (engine/rules.ts).
 */
function snapshot(json: string): ProjectConfig {
  const c = { drift: { linters: true }, ...JSON.parse(json) };
  if (c.flows !== undefined) return c;
  const stages = c.stages.map((s: Stage) => ({ ...s, selfAudit: false }));
  return {
    ...c, review: undefined, stages, flows: { default: stages }, defaultFlow: 'default', resume: true,
    limits: { ...c.limits, billing: { claude: 'subscription', codex: 'subscription', fake: 'subscription' }, warnAt: 80, limitProbeMin: 30 },
  };
}
const toTicket = (r: Row): Ticket => ({
  key: r.key, project: r.project, title: r.title, state: r.state, stageId: r.stage_id,
  dry: !!r.dry, config: r.config_json === null ? null : snapshot(r.config_json), queuedSeq: r.queued_seq, budgetGrants: r.budget_grants,
  auto: r.auto === null ? null : !!r.auto, takenOver: !!r.taken_over, kind: r.kind, flow: r.flow,
});
const toRun = (r: Row): StageRun => ({
  id: r.id, ticket: r.ticket, stageId: r.stage_id, n: r.n, round: r.round, persona: r.persona, paneId: r.pane_id,
  state: r.state, proof: r.proof, summary: r.summary, lastOutput: r.last_output, startedAt: r.started_at, endedAt: r.ended_at,
  terminalId: r.terminal_id, gateAt: r.gate_at, stops: r.stops, stopCause: r.stop_cause, transcript: r.transcript,
  tokens: r.tokens, cacheTokens: r.cache_tokens,
  audit: r.audit_json === null ? null : JSON.parse(r.audit_json), lastTrees: r.last_trees, session: r.session, limited: r.limited, limitUntil: r.limit_until,
});
const toSeat = (r: Row): Seat => ({
  id: r.id, ticket: r.ticket, runId: r.run_id, role: r.role, persona: r.persona, try: r.try, round: r.round, paneId: r.pane_id, terminalId: r.terminal_id,
  state: r.state, outcome: r.outcome, transcript: r.transcript, tokens: r.tokens, cacheTokens: r.cache_tokens, startedAt: r.started_at, endedAt: r.ended_at,
});
const toPr = (r: Row): PrRow => ({
  ticket: r.ticket, repo: r.repo, branch: r.branch, remote: r.remote, remoteUrl: r.remote_url, state: r.state,
  url: r.url, number: r.number, head: r.head, seen: JSON.parse(r.seen_json),
});
const toHold = (r: Row): LimitHold => ({ kind: r.kind, since: r.since, resetsAt: r.resets_at, probeAt: r.probe_at, asked: !!r.asked });
const toTurn = (r: Row): SupervisorRun => ({
  id: r.id, project: r.project, ticket: r.ticket, askId: r.ask_id, persona: r.persona, paneId: r.pane_id, terminalId: r.terminal_id,
  state: r.state, outcome: r.outcome, transcript: r.transcript, tokens: r.tokens, cacheTokens: r.cache_tokens, startedAt: r.started_at, endedAt: r.ended_at,
});
const toProposal = (r: Row): Proposal => ({
  id: r.id, askId: r.ask_id, turnId: r.turn_id, answer: r.answer, source: r.source, sourceOk: !!r.source_ok, state: r.state,
});
const toProject = (r: Row): Project => ({ name: r.name, path: r.path, auto: !!r.auto, supervisorTokens: r.supervisor_tokens, defaultFlow: r.default_flow });
const toAsk = (r: Row): Ask => ({
  id: r.id, ticket: r.ticket, runId: r.run_id, type: r.type, title: r.title, body: r.body,
  options: JSON.parse(r.options_json), state: r.state, answer: r.answer, note: r.note, kind: r.kind, subject: r.subject,
  appliedAt: r.applied_at, deliveredAt: r.delivered_at, deferredAt: r.deferred_at, why: r.why, answeredAt: r.answered_at, audience: r.audience,
});
const toWorktree = (r: Row): Worktree => ({
  ticket: r.ticket, repo: r.repo, path: r.path, workspaceId: r.workspace_id, rootPaneId: r.root_pane_id,
  branch: r.branch, setupDone: !!r.setup_done, kept: !!r.kept,
});
const toGrant = (r: Row): Grant => ({
  id: r.id, ticket: r.ticket, runId: r.run_id, kind: r.kind, key: r.key, detail: r.detail, state: r.state, askId: r.ask_id,
});
const toRule = (r: Row): Rule => ({
  id: r.id, project: r.project, persona: r.persona, repo: r.repo, dir: r.dir, command: r.command, lifts: r.lifts, root: r.root, why: r.why, askId: r.ask_id, createdAt: r.created_at,
});

/** A patch that carries a `state` (a spread of a whole row, say) is a mistake: states go through setTicketState, setRunState and setSeatState. */
function refuseState(patch: object): void {
  if ('state' in patch) throw new Error('a patch cannot change the state; use engine/transitions.ts');
}

export class Repo {
  constructor(private db: Database) {}

  private one(sql: string, ...args: any[]): Row | null {
    return this.db.query(sql).get(...args) as Row | null;
  }
  private all(sql: string, ...args: any[]): Row[] {
    return this.db.query(sql).all(...args) as Row[];
  }
  private patch(table: string, idCol: string, id: string | number, cols: Record<string, string>, patch: Row): void {
    const keys = Object.keys(patch).filter(k => k in cols);
    if (!keys.length) return;
    const sets = keys.map(k => `${cols[k]} = ?`).join(', ');
    const vals = keys.map(k => k === 'config' || k === 'audit' ? (patch[k] === null ? null : JSON.stringify(patch[k]))
      : k === 'dry' || k === 'takenOver' || k === 'auto' ? (patch[k] === null ? null : +patch[k]) : patch[k]);
    this.db.query(`UPDATE ${table} SET ${sets} WHERE ${idCol} = ?`).run(...vals, id);
  }

  /** Runs `fn` as one transaction: every write in it happens, or none. */
  atomically(fn: () => void): void {
    this.db.transaction(fn)();
  }

  addProject(name: string, path: string): void {
    this.db.query('INSERT INTO projects (name, path) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET path = excluded.path').run(name, path);
  }
  getProject(name: string): Project | null {
    const r = this.one('SELECT * FROM projects WHERE name = ?', name);
    return r && toProject(r);
  }
  listProjects(): Project[] {
    return this.all('SELECT * FROM projects ORDER BY name').map(toProject);
  }
  setDefaultFlow(name: string, flow: string): void {
    this.db.query('UPDATE projects SET default_flow = ? WHERE name = ?').run(flow, name);
  }
  setProjectAuto(name: string, on: boolean): void {
    this.db.query('UPDATE projects SET auto = ? WHERE name = ?').run(+on, name);
  }
  setSupervisorTokens(name: string, n: number): void {
    this.db.query('UPDATE projects SET supervisor_tokens = ? WHERE name = ?').run(n, name);
  }

  /** Facts about this state directory itself, such as the herdr session it belongs to. */
  getMeta(key: string): string | null {
    return (this.one('SELECT value FROM meta WHERE key = ?', key)?.value as string | undefined) ?? null;
  }
  setMeta(key: string, value: string): void {
    this.db.query('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }
  deleteMeta(key: string): void {
    this.db.query('DELETE FROM meta WHERE key = ?').run(key);
  }

  insertTicket(t: Ticket): void {
    this.db.query('INSERT INTO tickets (key, project, title, state, stage_id, dry, config_json, created_at, queued_seq, budget_grants, auto, taken_over, kind, flow) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(t.key, t.project, t.title, t.state, t.stageId, +t.dry, t.config === null ? null : JSON.stringify(t.config), Date.now(), t.queuedSeq, t.budgetGrants,
        t.auto === null ? null : +t.auto, +t.takenOver, t.kind, t.flow);
  }
  getTicket(key: string): Ticket | null {
    const r = this.one('SELECT * FROM tickets WHERE key = ?', key);
    return r && toTicket(r);
  }
  listTickets(project?: string): Ticket[] {
    const rows = project === undefined
      ? this.all('SELECT * FROM tickets ORDER BY created_at, key')
      : this.all('SELECT * FROM tickets WHERE project = ? ORDER BY created_at, key', project);
    return rows.map(toTicket);
  }
  /** Every ticket's key, project, state, kind and queue place, oldest first, without parsing its config snapshot: for the scheduler's frequent reads. */
  ticketRows(project?: string): { key: string; project: string; state: TicketState; kind: TicketKind; queuedSeq: number | null }[] {
    const cols = 'key, project, state, kind, queued_seq AS queuedSeq';
    const rows = project === undefined
      ? this.all(`SELECT ${cols} FROM tickets ORDER BY created_at, key`)
      : this.all(`SELECT ${cols} FROM tickets WHERE project = ? ORDER BY created_at, key`, project);
    return rows as { key: string; project: string; state: TicketState; kind: TicketKind; queuedSeq: number | null }[];
  }
  updateTicket(key: string, patch: Omit<Partial<Ticket>, 'state'>): void {
    refuseState(patch);
    this.patch('tickets', 'key', key, TICKET_COLS, patch);
  }
  /** Writes the state and the patch in one statement. Only engine/transitions.ts calls it (and tests building a state). */
  setTicketState(key: string, state: TicketState, patch: Omit<Partial<Ticket>, 'state'> = {}): void {
    this.patch('tickets', 'key', key, { ...TICKET_COLS, state: 'state' }, { ...patch, state });
  }
  /** Puts the ticket last in the queue order (and at `stageId`, when given); its state is the caller's. */
  queueTicket(key: string, stageId?: string): void {
    const seq = '(SELECT COALESCE(MAX(queued_seq), 0) + 1 FROM tickets)';
    if (stageId === undefined) this.db.query(`UPDATE tickets SET queued_seq = ${seq} WHERE key = ?`).run(key);
    else this.db.query(`UPDATE tickets SET queued_seq = ${seq}, stage_id = ? WHERE key = ?`).run(stageId, key);
  }

  insertRun(r: Omit<StageRun, 'id'>): StageRun {
    const res = this.db.query(
      `INSERT INTO stage_runs (ticket, stage_id, n, round, persona, pane_id, state, proof, summary, last_output, started_at, ended_at,
         terminal_id, gate_at, stops, stop_cause, transcript, tokens, cache_tokens, audit_json, last_trees, session, limited, limit_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(r.ticket, r.stageId, r.n, r.round, r.persona, r.paneId, r.state, r.proof, r.summary, r.lastOutput, r.startedAt, r.endedAt,
      r.terminalId, r.gateAt, r.stops, r.stopCause, r.transcript, r.tokens, r.cacheTokens,
      r.audit === null ? null : JSON.stringify(r.audit), r.lastTrees, r.session, r.limited, r.limitUntil);
    return { ...r, id: Number(res.lastInsertRowid) };
  }
  getRun(id: number): StageRun | null {
    const r = this.one('SELECT * FROM stage_runs WHERE id = ?', id);
    return r && toRun(r);
  }
  updateRun(id: number, patch: Omit<Partial<StageRun>, 'state'>): void {
    refuseState(patch);
    this.patch('stage_runs', 'id', id, RUN_COLS, patch);
  }
  /** Writes the state and the patch in one statement. Only engine/transitions.ts calls it (and tests building a state). */
  setRunState(id: number, state: RunState, patch: Omit<Partial<StageRun>, 'state'> = {}): void {
    this.patch('stage_runs', 'id', id, { ...RUN_COLS, state: 'state' }, { ...patch, state });
  }
  /** Counts one more stop of the run, from the stored count, with its cause. */
  countStop(id: number, cause: string): void {
    this.db.query('UPDATE stage_runs SET stops = stops + 1, stop_cause = ? WHERE id = ?').run(cause, id);
  }
  runsFor(ticket: string): StageRun[] {
    return this.all('SELECT * FROM stage_runs WHERE ticket = ? ORDER BY id', ticket).map(toRun);
  }
  liveRuns(): StageRun[] {
    return this.all(`SELECT * FROM stage_runs WHERE ${LIVE} ORDER BY id`).map(toRun);
  }
  /** Failed runs whose `stopCause` is `cause` and that still name a pane. */
  failedWith(cause: string): StageRun[] {
    return this.all(`SELECT * FROM stage_runs WHERE state = 'failed' AND stop_cause = ? AND pane_id IS NOT NULL ORDER BY id`, cause).map(toRun);
  }

  /** `audience`: who the ask is for; none is engineering. */
  insertAsk(a: Omit<Ask, 'id' | 'state' | 'answer' | 'note' | 'appliedAt' | 'deliveredAt' | 'deferredAt' | 'why' | 'answeredAt' | 'audience'> & { audience?: Audience }): Ask {
    const audience = a.audience ?? 'engineering';
    const res = this.db.query(
      `INSERT INTO asks (ticket, run_id, type, title, body, options_json, state, created_at, kind, subject, audience) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
    ).run(a.ticket, a.runId, a.type, a.title, a.body, JSON.stringify(a.options), Date.now(), a.kind, a.subject, audience);
    return { ...a, id: Number(res.lastInsertRowid), state: 'open', answer: null, note: null, appliedAt: null, deliveredAt: null, deferredAt: null, why: null, answeredAt: null, audience };
  }
  getAsk(id: number): Ask | null {
    const r = this.one('SELECT * FROM asks WHERE id = ?', id);
    return r && toAsk(r);
  }
  openAsks(): Ask[] {
    return this.all(`SELECT * FROM asks WHERE state = 'open' ORDER BY id`).map(toAsk);
  }
  /** How many asks are open that were raised before `time` (wall clock, as `insertAsk` stamps them). */
  openAsksBefore(time: number): number {
    return Number(this.one(`SELECT COUNT(*) AS n FROM asks WHERE state = 'open' AND created_at < ?`, time)!.n);
  }
  asksFor(runId: number): Ask[] {
    return this.all('SELECT * FROM asks WHERE run_id = ? ORDER BY id', runId).map(toAsk);
  }
  /** Every ask of the ticket, with or without a run, oldest first. */
  asksForTicket(ticket: string): Ask[] {
    return this.all('SELECT * FROM asks WHERE ticket = ? ORDER BY id', ticket).map(toAsk);
  }
  lastAnsweredAsk(runId: number): Ask | null {
    const r = this.one(`SELECT * FROM asks WHERE run_id = ? AND state = 'answered' ORDER BY id DESC LIMIT 1`, runId);
    return r && toAsk(r);
  }
  /** `why`: the reason the human gave with the answer. */
  answerAsk(id: number, answer: string, note: string | null, why: string | null = null): void {
    this.db.query(`UPDATE asks SET state = 'answered', answer = ?, note = ?, why = ?, answered_at = ? WHERE id = ?`)
      .run(answer, note, why, Date.now(), id);
  }
  /** Records when the ask's answer was carried out, delivered to the agent, or deferred; `at` null clears that record. */
  markAsk(id: number, what: 'applied' | 'delivered' | 'deferred', at: number | null = Date.now()): void {
    this.db.query(`UPDATE asks SET ${what}_at = ? WHERE id = ?`).run(at, id);
  }

  upsertWorktree(w: Worktree): void {
    this.db.query(
      `INSERT INTO worktrees (ticket, repo, path, workspace_id, root_pane_id, branch, setup_done, kept) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ticket, repo) DO UPDATE SET path = excluded.path, workspace_id = excluded.workspace_id,
         root_pane_id = excluded.root_pane_id, branch = excluded.branch, setup_done = excluded.setup_done, kept = excluded.kept`,
    ).run(w.ticket, w.repo, w.path, w.workspaceId, w.rootPaneId, w.branch, +w.setupDone, +w.kept);
  }
  worktreesFor(ticket: string): Worktree[] {
    return this.all('SELECT * FROM worktrees WHERE ticket = ? ORDER BY repo', ticket).map(toWorktree);
  }
  deleteWorktree(ticket: string, repo: string): void {
    this.db.query('DELETE FROM worktrees WHERE ticket = ? AND repo = ?').run(ticket, repo);
  }

  insertTurn(t: Omit<SupervisorRun, 'id'>): SupervisorRun {
    const res = this.db.query(
      `INSERT INTO supervisor_runs (project, ticket, ask_id, persona, pane_id, terminal_id, state, outcome, transcript, tokens, cache_tokens, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(t.project, t.ticket, t.askId, t.persona, t.paneId, t.terminalId, t.state, t.outcome, t.transcript, t.tokens, t.cacheTokens, t.startedAt, t.endedAt);
    return { ...t, id: Number(res.lastInsertRowid) };
  }
  getTurn(id: number): SupervisorRun | null {
    const r = this.one('SELECT * FROM supervisor_runs WHERE id = ?', id);
    return r && toTurn(r);
  }
  updateTurn(id: number, patch: Omit<Partial<SupervisorRun>, 'state'>): void {
    refuseState(patch);
    this.patch('supervisor_runs', 'id', id, TURN_COLS, patch);
  }
  /** Writes the state and the patch in one statement. Only engine/transitions.ts calls it (and tests building a state). */
  setTurnState(id: number, state: TurnState, patch: Omit<Partial<SupervisorRun>, 'state'> = {}): void {
    this.patch('supervisor_runs', 'id', id, { ...TURN_COLS, state: 'state' }, { ...patch, state });
  }
  liveTurns(): SupervisorRun[] {
    return this.all(`SELECT * FROM supervisor_runs WHERE state IN ('starting', 'working') ORDER BY id`).map(toTurn);
  }
  /** Ended turns that still name a pane: its close is still to be done (supervisor.ts). */
  turnsWithPane(): SupervisorRun[] {
    return this.all(`SELECT * FROM supervisor_runs WHERE state = 'ended' AND pane_id IS NOT NULL ORDER BY id`).map(toTurn);
  }
  turnsForAsk(askId: number): SupervisorRun[] {
    return this.all('SELECT * FROM supervisor_runs WHERE ask_id = ? ORDER BY id', askId).map(toTurn);
  }
  turnsForProject(project: string): SupervisorRun[] {
    return this.all('SELECT * FROM supervisor_runs WHERE project = ? ORDER BY id', project).map(toTurn);
  }

  insertSeat(s: Omit<Seat, 'id'>): Seat {
    const res = this.db.query(
      `INSERT INTO seats (ticket, run_id, role, persona, try, round, pane_id, terminal_id, state, outcome, transcript, tokens, cache_tokens, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(s.ticket, s.runId, s.role, s.persona, s.try, s.round, s.paneId, s.terminalId, s.state, s.outcome, s.transcript, s.tokens, s.cacheTokens, s.startedAt, s.endedAt);
    return { ...s, id: Number(res.lastInsertRowid) };
  }
  getSeat(id: number): Seat | null {
    const r = this.one('SELECT * FROM seats WHERE id = ?', id);
    return r && toSeat(r);
  }
  updateSeat(id: number, patch: Omit<Partial<Seat>, 'state'>): void {
    refuseState(patch);
    this.patch('seats', 'id', id, SEAT_COLS, patch);
  }
  /** Writes the state and the patch in one statement. Only engine/transitions.ts calls it (and tests building a state). */
  setSeatState(id: number, state: SeatState, patch: Omit<Partial<Seat>, 'state'> = {}): void {
    this.patch('seats', 'id', id, { ...SEAT_COLS, state: 'state' }, { ...patch, state });
  }
  /** Seats that have not ended: queued, starting or working. */
  liveSeats(): Seat[] {
    return this.all(`SELECT * FROM seats WHERE state IN ('queued', 'starting', 'working') ORDER BY id`).map(toSeat);
  }
  /** Ended seats that still name a pane: its close is still to be done (seats.ts). */
  seatsWithPane(): Seat[] {
    return this.all(`SELECT * FROM seats WHERE state = 'ended' AND pane_id IS NOT NULL ORDER BY id`).map(toSeat);
  }
  seatsForRun(runId: number): Seat[] {
    return this.all('SELECT * FROM seats WHERE run_id = ? ORDER BY id', runId).map(toSeat);
  }
  seatsForTicket(ticket: string): Seat[] {
    return this.all('SELECT * FROM seats WHERE ticket = ? ORDER BY id', ticket).map(toSeat);
  }

  /** The pull request of one repo of the ticket: its row is written whole each time. */
  upsertPr(p: PrRow): void {
    this.db.query(
      `INSERT INTO prs (ticket, repo, branch, remote, remote_url, state, url, number, head, seen_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ticket, repo) DO UPDATE SET branch = excluded.branch, remote = excluded.remote, remote_url = excluded.remote_url, state = excluded.state,
         url = excluded.url, number = excluded.number, head = excluded.head, seen_json = excluded.seen_json, updated_at = excluded.updated_at`,
    ).run(p.ticket, p.repo, p.branch, p.remote, p.remoteUrl, p.state, p.url, p.number, p.head, JSON.stringify(p.seen), Date.now());
  }
  prsFor(ticket: string): PrRow[] {
    return this.all('SELECT * FROM prs WHERE ticket = ? ORDER BY repo', ticket).map(toPr);
  }
  prByUrl(url: string): PrRow[] {
    return this.all('SELECT * FROM prs WHERE url = ? ORDER BY ticket, repo', url).map(toPr);
  }

  /** The hold on one agent kind whose limit was hit: one row per kind, written whole each time. */
  setHold(h: LimitHold): void {
    this.db.query(`INSERT INTO limit_holds (kind, since, resets_at, probe_at, asked) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(kind) DO UPDATE SET since = excluded.since, resets_at = excluded.resets_at, probe_at = excluded.probe_at, asked = excluded.asked`)
      .run(h.kind, h.since, h.resetsAt, h.probeAt, +h.asked);
  }
  getHold(kind: LimitKind): LimitHold | null {
    const r = this.one('SELECT * FROM limit_holds WHERE kind = ?', kind);
    return r && toHold(r);
  }
  holds(): LimitHold[] {
    return this.all('SELECT * FROM limit_holds ORDER BY kind').map(toHold);
  }
  dropHold(kind: LimitKind): void {
    this.db.query('DELETE FROM limit_holds WHERE kind = ?').run(kind);
  }

  insertProposal(p: Omit<Proposal, 'id'>): Proposal {
    const res = this.db.query(
      'INSERT INTO proposals (ask_id, turn_id, answer, source, source_ok, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(p.askId, p.turnId, p.answer, p.source, +p.sourceOk, p.state, Date.now());
    return { ...p, id: Number(res.lastInsertRowid) };
  }
  /** The latest proposal for the ask. */
  proposalFor(askId: number): Proposal | null {
    const r = this.one('SELECT * FROM proposals WHERE ask_id = ? ORDER BY id DESC LIMIT 1', askId);
    return r && toProposal(r);
  }
  /** Every proposal of the project's supervisor turns, oldest first. */
  proposalsForProject(project: string): Proposal[] {
    return this.all('SELECT p.* FROM proposals p JOIN supervisor_runs t ON t.id = p.turn_id WHERE t.project = ? ORDER BY p.id', project).map(toProposal);
  }
  updateProposal(id: number, patch: Partial<Pick<Proposal, 'state'>>): void {
    this.patch('proposals', 'id', id, PROPOSAL_COLS, patch);
  }

  /** The workspace herdr opened for a repo's main checkout, with the terminal of its one pane then, remembered so it can be closed later. */
  recordMainWorkspace(repoPath: string, workspaceId: string, terminalId: string): void {
    this.db.query(`INSERT INTO main_workspaces (repo_path, workspace_id, terminal_id) VALUES (?, ?, ?)
      ON CONFLICT(repo_path) DO UPDATE SET workspace_id = excluded.workspace_id, terminal_id = excluded.terminal_id`).run(repoPath, workspaceId, terminalId);
  }
  mainWorkspaces(): { repoPath: string; workspaceId: string; terminalId: string }[] {
    return this.all('SELECT repo_path AS repoPath, workspace_id AS workspaceId, terminal_id AS terminalId FROM main_workspaces ORDER BY repo_path') as
      { repoPath: string; workspaceId: string; terminalId: string }[];
  }
  dropMainWorkspace(repoPath: string): void {
    this.db.query('DELETE FROM main_workspaces WHERE repo_path = ?').run(repoPath);
  }

  insertGrant(g: Omit<Grant, 'id'>): Grant {
    const res = this.db.query(
      'INSERT INTO grants (ticket, run_id, kind, key, detail, state, ask_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(g.ticket, g.runId, g.kind, g.key, g.detail, g.state, g.askId, Date.now());
    return { ...g, id: Number(res.lastInsertRowid) };
  }
  grantsForRun(runId: number): Grant[] {
    return this.all('SELECT * FROM grants WHERE run_id = ? ORDER BY id', runId).map(toGrant);
  }
  grantsForTicket(ticket: string): Grant[] {
    return this.all('SELECT * FROM grants WHERE ticket = ? ORDER BY id', ticket).map(toGrant);
  }
  updateGrant(id: number, patch: Partial<Pick<Grant, 'state' | 'askId'>>): void {
    this.patch('grants', 'id', id, GRANT_COLS, patch);
  }

  /** A standing rule; one already there with the same project, persona, repo, folder, command and lift is refused by the table. */
  insertRule(r: Omit<Rule, 'id' | 'createdAt'>): Rule {
    const createdAt = Date.now();
    const res = this.db.query('INSERT INTO rules (project, persona, repo, dir, command, lifts, root, why, ask_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(r.project, r.persona, r.repo, r.dir, r.command, r.lifts, r.root, r.why, r.askId, createdAt);
    return { ...r, id: Number(res.lastInsertRowid), createdAt };
  }
  rulesFor(project: string): Rule[] {
    return this.all('SELECT * FROM rules WHERE project = ? ORDER BY id', project).map(toRule);
  }
  getRule(id: number): Rule | null {
    const r = this.one('SELECT * FROM rules WHERE id = ?', id);
    return r && toRule(r);
  }
  deleteRule(id: number): void {
    this.db.query('DELETE FROM rules WHERE id = ?').run(id);
  }

  /** The decision log: written for people, never read to make a decision (the store's columns are). */
  log(e: { ticket: string | null; actor: Actor; action: string; reason?: string; source?: string }): void {
    this.db.query('INSERT INTO log (ts, ticket, actor, action, reason, source) VALUES (?, ?, ?, ?, ?, ?)')
      .run(Date.now(), e.ticket, e.actor, e.action, e.reason ?? null, e.source ?? null);
  }
  /** The ticket's entries, oldest first; `null` gives the entries that belong to no ticket. */
  logFor(ticket: string | null): LogEntry[] {
    return this.all('SELECT * FROM log WHERE ticket IS ? ORDER BY id', ticket) as LogEntry[];
  }
}
