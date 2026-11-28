/**
 * Grants: what a human's answer lets a run do that the policy denied (sections 11 "Blocks" and 12).
 * The hook's decision records a pending grant for a denied action (daemon/agents.ts); the ask that
 * carries it is raised here, inside the engine's queue, and its answer is carried out here. A `once`
 * grant belongs to its run and allows its exact action one time; a `file` grant also widens the
 * ticket's approved scope (`widen`), which lasts for the ticket. Nothing but a human's answer to an
 * ask of kind `grant` makes a grant `granted`, and only for the grants the daemon put on that ask.
 */
import { real, ruleSpot } from '../policy/actions';
import { inRunDir } from '../policy/run-policy';
import { widen, widenProblem } from '../policy/scope';
import { LIVE_RUN_STATES, type Repo } from '../store/repo';
import type { Actor, Ask, Grant, Proposal, Rule } from '../types';
import { insertAsk, logApplied } from './asks';
import type { Core } from './core';
import { EngineError } from './errors';
import { cleanWhy, MAX_WHY } from './why';
import { ticketTo } from './transitions';
import { hasOpenAsk } from './recovery'; // a cycle: used only when called

/** What a grant's `detail` holds: the ask to raise for it (`title`, `body`), for a `file` grant what to widen, and the policy's denial (`reason`: none before plan 6). */
export interface GrantDetail { title?: string; body?: string; repo?: string; path?: string; category?: string; reason?: string }

export function detailOf(g: Grant): GrantDetail {
  try {
    const v: unknown = JSON.parse(g.detail);
    return typeof v === 'object' && v !== null ? v : {};
  } catch {
    return {};
  }
}

const waiting = (repo: Repo, runId: number): Grant[] => repo.grantsForRun(runId).filter(g => g.state === 'pending' && g.askId === null);
/** An important change the agent was told to ask about itself: no ask title of the daemon's (one taken over has it, daemon/agents.ts). */
const agentAsks = (g: Grant): boolean => detailOf(g).category !== undefined && detailOf(g).title === undefined;
/** The run's requests for important changes that no ask carries yet: its agent is to ask, saying why (`raise` in asks.ts). */
export const unasked = (repo: Repo, runId: number): Grant[] => waiting(repo, runId).filter(agentAsks);
/** The run's pending grants whose ask the daemon has still to raise (`raiseGrant` is queued, or was when a daemon stopped). */
export const unraised = (repo: Repo, runId: number): Grant[] => waiting(repo, runId).filter(g => !agentAsks(g));

/**
 * Text that is not drover's own, as an ask shows it: every line marked `| `. A line ends wherever the
 * CLI's body lines or its cleaning of a line would end one (CR, LF, CRLF, VT, FF, U+0085, U+2028,
 * U+2029), so no part of the text stands on a line without its mark.
 */
export const marked = (text: string): string => text.split(/\r\n|[\r\n\v\f\u0085\u2028\u2029]/).map(l => `| ${l}`).join('\n');

/** The line an agent's approve ask shows for a request it carries. */
export const requestLine = (g: Grant): string => {
  const d = detailOf(g);
  return `Requested: ${d.category}: ${d.repo}:${d.path}`;
};

/**
 * Raises the approve ask for a pending grant: the ticket waits on the human and the run's timers
 * stop, as for an agent's own ask. A paused ticket stays paused. A ticket has one open ask at a
 * time: a grant that finds one there, or whose run has ended or is being committed (its pane was closed for that: no agent waits on
 * the answer), or whose ticket is neither active nor paused, is dropped (`rejected`), and its action is asked about again when the
 * agent next tries it.
 */
export function raiseGrant(core: Core, runId: number, grantId: number, title: string, body: string): void {
  const { repo } = core.deps;
  const grant = unraised(repo, runId).find(g => g.id === grantId);
  if (!grant) return;
  const run = repo.getRun(runId)!;
  const ticket = core.ticket(run.ticket);
  const why = !LIVE_RUN_STATES.includes(run.state) ? 'its run has ended'
    : run.state === 'checking' && run.paneId === null ? 'its agent\'s pane was closed for its commit'
    : hasOpenAsk(repo, ticket.key) ? 'the ticket has an open ask'
    : ticket.state !== 'active' && ticket.state !== 'paused' ? `the ticket is ${ticket.state}` : null;
  if (why) {
    repo.updateGrant(grant.id, { state: 'rejected' });
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'grant.drop', reason: `grant ${grant.id}: ${why}` });
    return;
  }
  repo.atomically(() => {
    if (ticket.state === 'active') ticketTo(repo, ticket.key, 'waiting_human');
    const ask = insertAsk(core, { ticket: ticket.key, runId, type: 'approve', title, body, options: [], kind: 'grant', subject: String(grant.id) }, 'daemon');
    repo.updateGrant(grant.id, { askId: ask.id });
  });
  if (ticket.state === 'active') core.dropTimers(run.id); // once the ask is there: a failed raise leaves the run at work with its timers
}

/** Recovery: the asks a stopped daemon had queued and not raised, for the ticket's live runs; a grant of an ended run is dropped. */
export function raiseUnraised(core: Core, key: string): void {
  const { repo } = core.deps;
  for (const run of repo.runsFor(key)) {
    for (const g of unraised(repo, run.id)) {
      const d = detailOf(g);
      raiseGrant(core, run.id, g.id, d.title ?? '', d.body ?? '');
    }
  }
}

/**
 * Carries out the answer to a grant ask, from `answer` or from recovery: `approve` makes each of the
 * ask's pending grants `granted` and widens the scope for its `file` grants (an important change with
 * the ask's title as its why, when that can be one), `reject` makes each `rejected`. The grants and
 * the ask's `appliedAt` are written in one transaction, after the scope: carried out again after a
 * crash in between, widening adds nothing twice. On a paused ticket the answer is marked deferred:
 * the agent is told when the ticket is resumed. Telling the agent is the caller's.
 */
export function applyGrant(core: Core, ask: Ask): void {
  const { repo } = core.deps;
  const ids = (ask.subject ?? '').split(',').map(Number);
  const grants = repo.grantsForRun(ask.runId!).filter(g => ids.includes(g.id) && g.askId === ask.id && g.state === 'pending');
  const approved = ask.answer === 'approve';
  for (const g of approved ? grants.filter(g => g.kind === 'file') : []) {
    const { repo: name, path, category } = detailOf(g);
    if (name === undefined || path === undefined) continue;
    const why = category !== undefined && widenProblem({ path, why: ask.title }) === null ? ask.title : undefined;
    widen(core.deps, ask.ticket, { repo: name, path, category, why, reason: ask.why ?? undefined });
  }
  repo.atomically(() => {
    for (const g of grants) repo.updateGrant(g.id, { state: approved ? 'granted' : 'rejected' });
    if (repo.getTicket(ask.ticket)!.state === 'paused') repo.markAsk(ask.id, 'deferred');
    logApplied(repo, ask);
  });
}

/*
 * Standing rules (plan 6). The human's `--remember` on the approval of a grant ask makes one: the exact text of the one shell command the
 * ask carries, for the run's persona in the ticket's project, run from the same repo and folder (policy/evaluate.ts judges it). A rule
 * stands in only for what a missing power or the fence denied: so only such a denial is remembered, and only by the human's own answer.
 * It outlives the ticket in which the human read the command, and what the text runs may be files an agent wrote (`bun install` runs
 * package.json's scripts): `drover rules` lists them and `drover rules remove` drops one.
 */
export const MAX_RULES = 50;
export const NOT_REMEMBERED = {
  human: 'only the human makes a standing rule, with an answer of their own: no supervisor, autonomous answer or accepted proposal does.',
  kind: '--remember goes with the approval of a grant ask: no other ask makes a standing rule.',
  reject: '--remember goes with approve: a reject makes no standing rule.',
  several: 'this ask carries more than one grant, and a standing rule is made from an ask that carries one shell command. Approve it without --remember.',
  shell: 'a standing rule is for a shell command, and this grant is for a file or a tool. Approve it without --remember.',
  reason: 'a standing rule stands in only for a missing power or the scope fence, and this command was denied for something else (never-auto, an important change), which is asked about every time. Approve it without --remember.',
  outside: 'a standing rule names a folder in one of the ticket\'s worktrees, and this command did not run in one, or its ticket works in its run directory. Approve it without --remember.',
  full: `this project has ${MAX_RULES} standing rules, the most it may have: drover rules remove <id> --why <text> drops one. Or approve it without --remember.`,
};
export const RULE_WHY = `removing a standing rule needs your reason: drover rules remove <id> --why "<one line>", of 1 to ${MAX_WHY} characters.`;

/** A rule as the log and the evidence name it; `who`: with its persona (a removal is logged with no ticket). */
export const ruleLine = (r: Rule, who = false): string => `rule ${r.id} (ask ${r.askId}): ${who ? `${r.persona} ` : ''}${r.repo}:${r.dir}: ${r.command}`;

/** The one shell command a grant ask carries, from its grant's key (actions.ts `actionKey`: the real folder is its last line), or what keeps it from a rule. */
function shellGrant(repo: Repo, ask: Ask): { command: string; cwd: string } | 'several' | 'shell' | 'reason' {
  const ids = (ask.subject ?? '').split(',');
  if (ids.length !== 1) return 'several';
  const g = repo.grantsForRun(ask.runId!).find(g => g.id === Number(ids[0]) && g.askId === ask.id);
  const m = g && /^shell:([\s\S]*)\nin ("[^\n]*")$/.exec(g.key);
  if (!g || !m) return 'shell';
  const reason = detailOf(g).reason;
  return reason === 'power' || reason === 'fence' ? { command: m[1]!, cwd: JSON.parse(m[2]!) as string } : 'reason';
}

/** Whether approving `ask` may make a standing rule, as far as its grant shows (the board offers it): `ruleOf` says the rest. */
export const rememberable = (repo: Repo, ask: Ask): boolean => ask.kind === 'grant' && ask.runId !== null && typeof shellGrant(repo, ask) === 'object';

/**
 * The rule an approval with `--remember` makes, checked before the answer is recorded: a refusal (`NOT_REMEMBERED`) leaves the ask open.
 * Null when the same rule is there already. `why` is the answer's reason, cleaned (an approval of a grant ask has one: why.ts).
 */
export function ruleOf(core: Core, ask: Ask, answer: string, why: string | null, proposal: Proposal | undefined, actor: Actor): Omit<Rule, 'id' | 'createdAt'> | null {
  const { repo } = core.deps;
  const refuse = (text: string): never => { throw new EngineError('bad_answer', text); };
  if (actor !== 'human' || proposal !== undefined) refuse(NOT_REMEMBERED.human);
  if (ask.kind !== 'grant' || ask.runId === null) refuse(NOT_REMEMBERED.kind);
  if (answer !== 'approve') refuse(NOT_REMEMBERED.reject);
  const shell = shellGrant(repo, ask);
  if (typeof shell === 'string') return refuse(NOT_REMEMBERED[shell]);
  const ticket = core.ticket(ask.ticket);
  const { persona } = repo.getRun(ask.runId!)!;
  // A review's or a drift report's agent works in its run directory: its worktree is not the persona's own work, and gets no rule.
  const spot = inRunDir(ticket) ? null : ruleSpot(repo.worktreesFor(ticket.key).map(w => ({ repo: w.repo, path: real(w.path) })), shell.cwd);
  if (!spot || persona === null) return refuse(NOT_REMEMBERED.outside);
  const rule = { project: ticket.project, persona, ...spot, command: shell.command, why: why!, askId: ask.id };
  const rules = repo.rulesFor(ticket.project);
  if (rules.some(r => r.persona === rule.persona && r.repo === rule.repo && r.dir === rule.dir && r.command === rule.command)) return null;
  return rules.length >= MAX_RULES ? refuse(NOT_REMEMBERED.full) : rule;
}

/** The human's `drover rules remove`: the rule is gone at the next call judged, logged with the reason. */
export function removeRule(core: Core, id: number, why: string): void {
  const { repo } = core.deps;
  const reason = cleanWhy(why);
  if (reason === null) throw new EngineError('why_required', RULE_WHY);
  const rule = repo.getRule(id);
  if (!rule) throw new EngineError('unknown_rule', `no standing rule ${id}: drover rules lists them`);
  repo.atomically(() => {
    repo.deleteRule(id);
    repo.log({ ticket: null, actor: 'human', action: 'rule.remove', reason: ruleLine(rule, true), source: reason });
  });
}
