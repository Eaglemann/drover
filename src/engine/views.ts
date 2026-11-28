/**
 * What the board, the inbox and `drover stats` show (spec sections 11 "Board and inbox pane" and 13
 * "Persona stats"), read from the store alone. Titles, bodies and proposals are agent-influenced text:
 * whatever prints them cleans them first (`plain`), and nothing here is typed into a pane.
 */
import { DEFAULT_LIMITS } from '../config/project';
import { LIVE_RUN_STATES, type Repo } from '../store/repo';
import type { Ask, Proof, Proposal, ProjectConfig, Ticket, TicketState } from '../types';
import { supervisorCap, supervisorOver, supervisorUsage } from './budget';
import { heldReason, limitsView } from './limits';
import { rememberable } from './grants';
import { agentsLive } from './seats';
import { rememberFailed } from './remember';

/** `*` agent working, `^` waiting on you, `~` watching its pull requests, `=` paused, `!` failed (spec section 11's legend); `z` limited: its agent's plan limit is hit (limits.ts). */
export type Mark = '*' | '^' | '~' | '=' | '!' | 'z' | ' ';
/** `rememberable`: approving it may also make a standing rule (grants.ts `rememberable`). */
export interface InboxRow extends Ask { mark: '^' | '!'; stageId: string | null; proposal: Pick<Proposal, 'id' | 'answer' | 'source' | 'sourceOk'> | null; rememberable: boolean }
/** `prs`: the links of the ticket's open pull requests; `seats`: its reviewers and judges that have not ended; `held`: the hold a queued ticket's next agent waits for (limits.ts), else null. */
export interface BoardTicket { key: string; title: string; stageId: string; mark: Mark; takenOver: boolean; auto: boolean | null; prs: string[]; seats: number; held: string | null; vaultFailed: boolean }
export interface ProjectView {
  name: string; active: number; maxActive: number; agents: number; maxAgents: number; auto: boolean;
  supervisor: { persona: string | null; working: boolean; over: boolean; tokens: number | null; cap: number };
  /** The stages of the tickets of the project's default flow (and of its one-off loops), which `tickets` are. */
  columns: string[];
  tickets: BoardTicket[];
  /** The unfinished tickets of every other flow, by flow, in the order of the flows' names: a row each under the columns, not in them. */
  flows: { name: string; tickets: BoardTicket[] }[];
  /** Reviews of someone else's pull request (tickets of kind `review`): a row of their own, not in the columns. `url`: the pull request's link, '' when none is stored. */
  reviews: { key: string; title: string; stageId: string; mark: Mark; takenOver: boolean; auto: boolean | null; url: string }[];
  inbox: InboxRow[];
  /** The holds on the agent kinds the project bills by subscription, then the near-limit warnings, as texts (limits.ts). */
  limits: string[];
}
export interface BoardView { projects: ProjectView[] }
export interface StatRow { persona: string; stage: string; runs: number; passes: number; rejects: number; attempts: number; tokens: number | null; ms: number; proof: Record<Proof, number> }
export interface SupervisorStat { project: string; turns: number; proposals: number; applied: number; tokens: number | null }

const OFF_BOARD: TicketState[] = ['new', 'done', 'cancelled'];

export function ticketMark(repo: Repo, ticket: Ticket): Mark {
  if (ticket.state === 'failed') return '!';
  if (ticket.state === 'paused') return '=';
  if (ticket.state === 'waiting_human') return '^';
  if (ticket.state === 'watching') return '~';
  if (ticket.state === 'limited') return 'z';
  return repo.runsFor(ticket.key).some(r => LIVE_RUN_STATES.includes(r.state)) ? '*' : ' ';
}

/** The open asks of every ticket (of `project`), in id order; the proposal is the ask's open one, if any. */
export function inboxRows(repo: Repo, project?: string): InboxRow[] {
  const tickets = new Set(repo.ticketRows(project).map(t => t.key));
  return repo.openAsks().filter(a => tickets.has(a.ticket)).map(a => {
    const p = repo.proposalFor(a.id);
    return {
      ...a, mark: a.kind === 'failed' ? '!' : '^',
      stageId: (a.runId === null ? null : repo.getRun(a.runId)?.stageId) ?? repo.getTicket(a.ticket)!.stageId,
      proposal: p?.state === 'open' ? { id: p.id, answer: p.answer, source: p.source, sourceOk: p.sourceOk } : null,
      rememberable: rememberable(repo, a),
    };
  });
}

/** The project's tickets with a config snapshot, in the order they started (their first run; none yet: last), then as added. */
function byStart(repo: Repo, tickets: Ticket[]): (Ticket & { config: ProjectConfig })[] {
  const at = (t: Ticket) => repo.runsFor(t.key)[0]?.startedAt ?? Infinity;
  return tickets.filter((t): t is Ticket & { config: ProjectConfig } => t.config !== null).sort((a, b) => at(a) - at(b));
}

/**
 * Whether the ticket runs another flow than its project's default one (`defaultFlow`: the one stored for the project): the board shows it
 * in a row of its flow, and `ticket list` names its flow. A ticket with no flow recorded (not started, or started before a start recorded
 * it; a loop, a review) does not, and neither does any ticket of a project with no default stored: its own flow is taken for it.
 */
export const otherFlow = (t: Ticket, defaultFlow: string | null): boolean => t.kind === 'ticket' && t.flow !== null && defaultFlow !== null && t.flow !== defaultFlow;

function projectView(repo: Repo, project: { name: string; auto: boolean; defaultFlow: string | null }, now: number): ProjectView {
  const all = repo.listTickets(project.name);
  const other = (t: Ticket): boolean => otherFlow(t, project.defaultFlow);
  const started = byStart(repo, all);
  const latest = started.at(-1)?.config;
  const limits = latest?.limits ?? DEFAULT_LIMITS; // until a ticket of the project has started
  const onBoard = all.filter(t => !OFF_BOARD.includes(t.state)).sort((a, b) => (a.queuedSeq ?? Infinity) - (b.queuedSeq ?? Infinity));
  const seats = repo.liveSeats();
  /** The hold a queued ticket waits for: the one on the kind of its next stage's agent. */
  const held = (t: Ticket): string | null => {
    const waits = t.state === 'queued' && !repo.runsFor(t.key).some(r => LIVE_RUN_STATES.includes(r.state)); // as `schedule` holds it: one with a live run only waits for a slot
    const owner = waits ? (t.config?.stages.find(s => s.id === t.stageId) ?? t.config?.stages[0])?.owner : undefined;
    const persona = owner === undefined ? undefined : t.config!.personas[owner];
    return persona ? heldReason(repo, t.config!, t.dry ? 'fake' : persona.agent, now) : null;
  };
  const row = (t: Ticket): BoardTicket => ({
    key: t.key, title: t.title, stageId: t.stageId ?? '', mark: ticketMark(repo, t), takenOver: t.takenOver, auto: t.auto,
    prs: repo.prsFor(t.key).flatMap(p => (p.state === 'open' && p.url !== null ? [p.url] : [])), seats: seats.filter(s => s.ticket === t.key).length, held: held(t), vaultFailed: rememberFailed(repo, t.key) !== null,
  });
  const hit = limitsView(repo, now);
  return {
    name: project.name,
    active: all.filter(t => t.state === 'active' && t.kind !== 'review').length, // as `max_active_tickets` is enforced: a review takes no ticket slot (schedule.ts `slotFree`)
    maxActive: limits.maxActiveTickets,
    agents: agentsLive(repo, project.name), // as `max_agents` is enforced
    maxAgents: limits.maxAgents,
    auto: project.auto,
    supervisor: {
      persona: latest?.supervisor ?? null,
      working: repo.liveTurns().some(t => t.project === project.name),
      over: supervisorOver(repo, project.name),
      tokens: supervisorUsage(repo, project.name)?.tokens ?? null,
      cap: supervisorCap(repo, project.name),
    },
    columns: [...new Set(started.filter(t => t.kind !== 'review' && !other(t)).flatMap(t => t.config.stages.map(s => s.id)))],
    tickets: onBoard.filter(t => t.kind !== 'review' && !other(t)).map(row),
    flows: [...new Set(onBoard.filter(other).map(t => t.flow!))].sort().map(name => ({ name, tickets: onBoard.filter(t => other(t) && t.flow === name).map(row) })),
    reviews: onBoard.filter(t => t.kind === 'review').map(t => ({
      key: t.key, title: t.title, stageId: t.stageId ?? '', mark: ticketMark(repo, t), takenOver: t.takenOver, auto: t.auto, url: repo.prsFor(t.key)[0]?.url ?? '',
    })),
    inbox: inboxRows(repo, project.name),
    limits: [...hit.holds.filter(h => !latest || latest.limits.billing[h.kind] === 'subscription').map(h => h.text), ...hit.warnings],
  };
}

export function boardView(repo: Repo, project?: string, now = Date.now()): BoardView {
  return { projects: repo.listProjects().filter(p => project === undefined || p.name === project).map(p => projectView(repo, p, now)) };
}

/**
 * Per persona and stage, over the runs that had a persona and the seats (reviewers and judges) of every run, each seat that was started
 * a run of its persona at its run's stage that passed when it ended `done`; and per project, its supervisor's turns.
 */
export function stats(repo: Repo, project?: string): { personas: StatRow[]; supervisors: SupervisorStat[] } {
  const rows = new Map<string, StatRow>();
  const rowOf = (persona: string, stage: string): StatRow => {
    const key = JSON.stringify([persona, stage]);
    return rows.get(key) ?? rows.set(key, { persona, stage, runs: 0, passes: 0, rejects: 0, attempts: 0, tokens: null, ms: 0, proof: { verified: 0, judged: 0, reported: 0 } }).get(key)!;
  };
  for (const t of repo.ticketRows(project)) {
    for (const r of repo.runsFor(t.key)) {
      for (const s of repo.seatsForRun(r.id)) {
        if (s.startedAt === null) continue; // never started (it waits for a slot, or was cancelled waiting): no run
        const row = rowOf(s.persona, r.stageId);
        row.runs++;
        if (s.outcome === 'done') row.passes++;
        if (s.outcome === 'done' && r.persona === null && r.state === 'passed' && r.proof !== null) row.proof[r.proof]++; // a panel's pass is its finished reviewers'
        if (s.tokens !== null) row.tokens = (row.tokens ?? 0) + s.tokens;
        if (s.endedAt !== null) row.ms += s.endedAt - s.startedAt;
      }
      if (r.persona === null) continue;
      const row = rowOf(r.persona, r.stageId);
      row.runs++;
      row.attempts += r.round;
      if (r.state === 'passed') row.passes++;
      if (r.state === 'rejected') row.rejects++;
      if (r.state === 'passed' && r.proof !== null) row.proof[r.proof]++;
      if (r.tokens !== null) row.tokens = (row.tokens ?? 0) + r.tokens;
      if (r.endedAt !== null) row.ms += r.endedAt - r.startedAt;
    }
  }
  const personas = [...rows.values()].sort((a, b) => a.persona.localeCompare(b.persona) || a.stage.localeCompare(b.stage));
  const supervisors = repo.listProjects().filter(p => project === undefined || p.name === project).map(p => {
    const proposals = repo.proposalsForProject(p.name);
    return {
      project: p.name, turns: repo.turnsForProject(p.name).length, proposals: proposals.length,
      applied: proposals.filter(x => x.state === 'applied').length, tokens: supervisorUsage(repo, p.name)?.tokens ?? null,
    };
  });
  return { personas, supervisors };
}
