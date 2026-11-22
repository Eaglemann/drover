/**
 * What the board, the inbox and `drover stats` show (spec sections 11 "Board and inbox pane" and 13
 * "Persona stats"), read from the store alone. Titles, bodies and proposals are agent-influenced text:
 * whatever prints them cleans them first (`plain`), and nothing here is typed into a pane.
 */
import { DEFAULT_LIMITS } from '../config/project';
import { LIVE_RUN_STATES, type Repo } from '../store/repo';
import type { Ask, Proof, Proposal, ProjectConfig, Ticket, TicketState } from '../types';
import { supervisorCap, supervisorOver, supervisorUsage } from './budget';

/** `*` agent working, `^` waiting on you, `~` watching its pull requests, `=` paused, `!` failed (spec section 11's legend). */
export type Mark = '*' | '^' | '~' | '=' | '!' | ' ';
export interface InboxRow extends Ask { mark: '^' | '!'; stageId: string | null; proposal: Pick<Proposal, 'id' | 'answer' | 'source' | 'sourceOk'> | null }
export interface ProjectView {
  name: string; active: number; maxActive: number; agents: number; maxAgents: number; auto: boolean;
  supervisor: { persona: string | null; working: boolean; over: boolean; tokens: number | null; cap: number };
  columns: string[]; tickets: { key: string; title: string; stageId: string; mark: Mark; takenOver: boolean; auto: boolean | null }[]; inbox: InboxRow[];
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
    };
  });
}

/** The project's tickets with a config snapshot, in the order they started (their first run; none yet: last), then as added. */
function byStart(repo: Repo, tickets: Ticket[]): (Ticket & { config: ProjectConfig })[] {
  const at = (t: Ticket) => repo.runsFor(t.key)[0]?.startedAt ?? Infinity;
  return tickets.filter((t): t is Ticket & { config: ProjectConfig } => t.config !== null).sort((a, b) => at(a) - at(b));
}

function projectView(repo: Repo, project: { name: string; auto: boolean }): ProjectView {
  const all = repo.listTickets(project.name);
  const started = byStart(repo, all);
  const latest = started.at(-1)?.config;
  const limits = latest?.limits ?? DEFAULT_LIMITS; // until a ticket of the project has started
  const active = new Set(all.filter(t => t.state === 'active').map(t => t.key));
  const onBoard = all.filter(t => !OFF_BOARD.includes(t.state)).sort((a, b) => (a.queuedSeq ?? Infinity) - (b.queuedSeq ?? Infinity));
  return {
    name: project.name,
    active: active.size,
    maxActive: limits.maxActiveTickets,
    agents: repo.liveRuns().filter(r => r.persona !== null && active.has(r.ticket)).length, // as `max_agents` is enforced (schedule.ts `slotFree`)
    maxAgents: limits.maxAgents,
    auto: project.auto,
    supervisor: {
      persona: latest?.supervisor ?? null,
      working: repo.liveTurns().some(t => t.project === project.name),
      over: supervisorOver(repo, project.name),
      tokens: supervisorUsage(repo, project.name)?.tokens ?? null,
      cap: supervisorCap(repo, project.name),
    },
    columns: [...new Set(started.flatMap(t => t.config.stages.map(s => s.id)))],
    tickets: onBoard.map(t => ({ key: t.key, title: t.title, stageId: t.stageId ?? '', mark: ticketMark(repo, t), takenOver: t.takenOver, auto: t.auto })),
    inbox: inboxRows(repo, project.name),
  };
}

export function boardView(repo: Repo, project?: string): BoardView {
  return { projects: repo.listProjects().filter(p => project === undefined || p.name === project).map(p => projectView(repo, p)) };
}

/** Per persona and stage, over the runs that had a persona; and per project, its supervisor's turns. */
export function stats(repo: Repo, project?: string): { personas: StatRow[]; supervisors: SupervisorStat[] } {
  const rows = new Map<string, StatRow>();
  for (const t of repo.ticketRows(project)) {
    for (const r of repo.runsFor(t.key)) {
      if (r.persona === null) continue;
      const key = JSON.stringify([r.persona, r.stageId]);
      const row = rows.get(key) ?? rows.set(key, {
        persona: r.persona, stage: r.stageId, runs: 0, passes: 0, rejects: 0, attempts: 0, tokens: null, ms: 0, proof: { verified: 0, judged: 0, reported: 0 },
      }).get(key)!;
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
