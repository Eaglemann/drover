import { readdirSync, rmSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  type AgentMethod, type AgentRequest, type AgentResponse, answered, channelOk, ctlDir, pending, pendingHooks, respond, runsDir, seatCtl, seatDir, seatsDir, turnCtl, turnDir,
  turnsDir,
} from '../agents/channel';
import { HOOK_LIMIT_MS } from '../agents/hook';
import { agentHomes, HOOK, MISPLACED } from '../agents/launch';
import { fakeRun, openRun } from '../engine/control';
import { overBudget } from '../engine/budget';
import type { Engine } from '../engine/engine';
import { plain } from '../cli/format';
import { EngineError, message } from '../engine/errors';
import { ownDir, readRegular, runPath } from '../engine/folder';
import { resumeFallback, UUID } from '../engine/resume';
import { type GrantDetail, marked, ruleLine, unasked, unraised } from '../engine/grants';
import { recordRepos } from '../engine/records';
import { keeperResult } from '../engine/remember';
import { orderedWorktrees } from '../engine/worktrees';
import { stateDir, ticketDir } from '../paths';
import { realNearest } from '../policy/actions';
import type { RunPolicy } from '../policy/evaluate';
import { inRunDir, policyFor, ruleApplies } from '../policy/run-policy';
import { readApproved, widenProblem } from '../policy/scope';
import { LIVE_RUN_STATES, type Repo } from '../store/repo';
import { type AgentKind, AUDIENCES, type Seat, type StageRun, type SupervisorRun, type Ticket } from '../types';
import { type Judge, type Judged, JUDGE_DEADLINE_MS } from './judge';
import type { SeatHandler } from './seats';
import { bad, BadParams, optStr, type Params, str } from './server';
import type { TurnHandler } from './turns';
import { hasOpenAsk } from '../engine/recovery';

const oneOf = <T extends string>(p: Params, name: string, values: readonly T[]): T =>
  (values as readonly unknown[]).includes(p[name]) ? p[name] as T : bad(name, `one of ${values.join(', ')}`);
const optStrings = (p: Params, name: string): string[] | undefined => {
  const v = p[name];
  if (v === undefined) return undefined;
  return Array.isArray(v) && v.every(x => typeof x === 'string') ? v as string[] : bad(name, 'a list of strings');
};

/** Carries out one request of `run`: the run is the one whose directory the request was written in. */
export type Handler = (run: StageRun, params: Params) => unknown | Promise<unknown>;

export type Decision = { decision: 'allow' } | { decision: 'deny'; message: string };
export interface HookDeps { repo: Repo; engine: Pick<Engine, 'raiseGrantAsk' | 'failAgent' | 'op'>; judge: Judge }

const WAIT = 'wait for the answer to the ask already raised for this run. Do nothing else until you are told.';
const PAUSED = 'this ticket is paused by a human; the action is denied. Do nothing until you are told.';
const NOT_LIVE = 'this stage run is not at work; the action is denied. Do nothing until you are told.';
const LIMITED = 'this needs a human\'s approval, and none is asked for while this ticket waits for its agent\'s usage limit to reset. The action is denied.';
export const UNREADABLE = 'the tool call could not be read; the action is denied.';
const NOT_JUDGED = 'the request could not be judged in time; write the command plainly. The action is denied.';
const STUCK = 'the daemon could not judge this call: an earlier policy check of this run is still stuck. The action is denied.';
const JAMMED = 'the daemon cannot judge tool calls right now: too many policy checks are stuck. The action is denied.';
const BUSY = 'the policy check is busy; the action is denied. Try the same call again.';
const TOO_LONG = 'this needs a human\'s approval, and it is too long to show a human whole. Do it in shorter commands, each at most 60 lines and 4 KiB.';
const BAD_NAME = 'this needs a human\'s approval, and drover cannot record an approval for a file name like this one (too long, a control character, or a space at either end). Use another name.';
const TOO_MANY = 'too many important changes are waiting for an ask. Raise the ask for them first, as you were told, then stop and wait.';
const SPENT = 'the approval for this action was used by another call. Try it again; it will be asked about.';
const RULE_GONE = 'the standing rule for this action was removed, or stopped applying, while it was judged. Try it again; it will be asked about.';
const NOT_RESUMED = 'this resumed session named no record of its own; a fresh agent takes over. The action is denied.';
const UNWIRED = 'no tool call of this stage run has reached drover\'s check yet, so nothing is taken from it. Run the same command again.';
/** A Claude Code agent whose permission mode is not the one drover started it with. */
export const REWRAPPED = 'the agent is not running with the flags drover started it with (its permission mode is not dontAsk): check for an alias, function or wrapper script named claude that changes its arguments';
/** An agent whose working directory is not in the ticket's worktrees: its sandbox's write root is where it started. */
export const ASTRAY = 'the agent did not start in the ticket\'s worktree: check your shell start files for a cd';
const MAX_SHOWN = 4096;
const MAX_SHOWN_LINES = 60;
const MAX_TITLE = 200;
const MAX_UNASKED = 20;
const MAX_QUEUED = 16; // hook calls of one run waiting for their turn; one over is denied
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const unknownUsage = new WeakMap<Repo, Set<string>>(); // per store: runs (`r<id>`) and turns (`t<id>`) whose usage was logged as unknown
/** What the agent is told of a call that was not judged (judge.ts). */
export const UNJUDGED: Record<'busy' | 'stuck' | 'jammed' | 'time' | 'error', string> = { busy: BUSY, stuck: STUCK, jammed: JAMMED, time: NOT_JUDGED, error: NOT_JUDGED };

/** A hook call that may be judged: its agent's input, the tool it names, and the folder its agent's session records must lie in. */
export interface Screened { agent: 'claude' | 'codex'; payload: Record<string, unknown>; tool: string; records: string }

/**
 * What `decide` and `decideTurn` (turns.ts) check of a hook call of an agent of `kind` before it is
 * judged: the request's shape and agent kind (`unreadable` when wrong), and that the agent is the one
 * drover started (`misfit`, with the reason and what showed it): its session record in drover's home,
 * Claude Code's permission mode, a working directory in one of `dirs` (a stage run's: the ticket's
 * worktrees; a turn's: its own directory), else `astray`.
 */
export function screen(kind: AgentKind, dirs: string[], params: Params, astray = ASTRAY): Screened | { unreadable: true } | { misfit: string; source: string } {
  const payload = params.payload as Record<string, unknown> | null;
  if ((kind !== 'claude' && kind !== 'codex') || params.agent !== kind || typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { unreadable: true };
  }
  const agent = kind;
  const tool = typeof payload.tool_name === 'string' ? payload.tool_name : '';
  // The agent keeps its session record in its home. One kept elsewhere, or none named, means the agent is not in drover's home (a variable or
  // an alias of the user's shell overrode what was set on the pane), and so not in drover's settings. Codex creates its record before it asks a
  // hook, so an interactive session in drover's home names one too. The path is compared as written, never opened.
  const records = agent === 'claude' ? join(agentHomes().claude, 'projects') : join(agentHomes().codex, 'sessions');
  const given = payload.transcript_path;
  const inHome = typeof given === 'string' && isAbsolute(given) && [records, realNearest(records)].some(dir => resolve(given).startsWith(`${dir}/`));
  if (!inHome) return { misfit: MISPLACED, source: 'home' };
  // Claude Code says its permission mode in every hook call: drover starts it in `dontAsk`; any other was set by what stands between herdr and it.
  if (agent === 'claude' && payload.permission_mode !== 'dontAsk') return { misfit: REWRAPPED, source: 'mode' };
  // Claude Code's sandbox writes its working directory, and Codex's its workspace root: a `cd` in the user's shell start files would have
  // moved that out of `dirs` (to the home folder, say). Compared as written, against each as stored and by its real path.
  const cwd = payload.cwd;
  const trees = dirs.flatMap(d => [d, realNearest(d)]);
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || !trees.some(dir => resolve(cwd) === dir || resolve(cwd).startsWith(`${dir}/`))) return { misfit: astray, source: 'cwd' };
  return { agent, payload, tool, records };
}

/** The MCP servers Claude Code itself brings into every session (2.1.330: its built-in `cc-plugin-easel`), as the smoke run's records name them. */
const BUILT_IN_MCP = ['easel'];
const MAX_RECORD = 16 * 1024 * 1024; // of a session record at its run's first judged call
const FOREIGN = 'foreign extension loaded';
const MAX_FOREIGN = 200; // characters of what a record named, in a log line and an ask

/**
 * What a Claude Code session record (`record`, its text) names that drover did not start that session with, in a few words; null when
 * nothing. A record of Claude Code 2.1.330 says it in lines whose `attachment` has a `type`: `mcp_instructions_delta` (`addedNames`: the
 * MCP servers the session was told of), `deferred_tools_delta` (`pendingMcpServers`: those still connecting), `agent_listing_delta`
 * (`addedTypes`, with the record's own `builtInTypes` and `builtInPluginTypes`: a plugin's agent is in neither), and one `hook_...` per
 * hook that ran, with its `command`. Foreign: an MCP name beside `BUILT_IN_MCP`, a pending MCP server, an agent type that is not
 * built in, a hook that is no command, and a hook whose command is not drover's hook program `hook` started from a control directory
 * under `state`. Any of these lines in a shape other than that one is foreign too: what cannot be read is not taken for nothing.
 * A record holds no listing of skills (none is written in a session started with `--disable-slash-commands`), so skills are not judged
 * here, and a hook that first runs on the very call that is being judged is not in the record yet.
 */
export function foreignIn(record: string, state: string, hook: string): string | null {
  const ours = `/usr/bin/env -i /bin/sh -c cd '${state}/`;
  const names = (v: unknown): string[] | null => (Array.isArray(v) && v.every(n => typeof n === 'string') ? v : null);
  for (const line of record.split('\n')) {
    if (!line.includes('"attachment"')) continue;
    let a: Record<string, unknown> | null;
    try {
      a = JSON.parse(line).attachment;
    } catch {
      continue;
    }
    if (!a || typeof a !== 'object' || typeof a.type !== 'string') continue;
    if (a.type === 'mcp_instructions_delta') {
      const added = names(a.addedNames);
      if (!added) return 'an MCP server list of an unknown shape';
      const other = added.find(n => !BUILT_IN_MCP.includes(n));
      if (other !== undefined) return `the MCP server ${other}`;
    }
    if (a.type === 'deferred_tools_delta') {
      const pending = names(a.pendingMcpServers);
      if (!pending) return 'a pending MCP server list of an unknown shape';
      if (pending.length) return `the pending MCP server ${pending[0]}`;
    }
    if (a.type === 'agent_listing_delta') {
      const [added, builtIn] = [names(a.addedTypes), names(a.builtInTypes)];
      if (!added || !builtIn) return 'an agent listing of an unknown shape';
      const other = added.find(t => !builtIn.includes(t) && !(names(a!.builtInPluginTypes) ?? []).includes(t));
      if (other !== undefined) return `the agent type ${other}`;
    }
    if (a.type.startsWith('hook_')) {
      if (typeof a.command !== 'string') return `a hook that is no command (${a.type} ${typeof a.hookName === 'string' ? a.hookName : ''})`.replace(' )', ')');
      if (!(a.command.startsWith(ours) && a.command.includes(` '${hook}' `))) return `the hook ${a.command}`;
    }
  }
  return null;
}

/**
 * At the first judged call of a Claude Code run, seat or turn that names its session record (`stored` null, `found` the record): why
 * that agent must not go on, as `FOREIGN` and what `foreignIn` named, cleaned and cut; null when nothing is foreign. A record that is
 * no regular file of at most `MAX_RECORD` cannot be looked through, and counts as foreign. The reason is for the log and the human's
 * ask: the agent is told `FOREIGN_DENIED` and nothing of it.
 */
export function foreignRecord(s: Screened, stored: string | null, found: string | null): string | null {
  if (s.agent !== 'claude' || stored !== null || found === null) return null;
  const record = readRegular(found, MAX_RECORD);
  const what = record === null ? `its session record is no regular file of at most ${MAX_RECORD / 1024 / 1024} MiB` : foreignIn(record, realNearest(stateDir()), HOOK);
  return what === null ? null : `${FOREIGN}: ${plain([...what].slice(0, MAX_FOREIGN).join(''))}`;
}
export const FOREIGN_DENIED = `${FOREIGN}. The action is denied.`;

/**
 * Judges a screened call under `policy`, off this thread (judge.ts), with the ticket's folder for its
 * secret files and its main checkouts; the session record is looked for only while none is stored.
 * `id` keeps the judge's workers apart per caller. Nothing here follows a path the agent gave.
 */
export function judgeCall(deps: HookDeps, id: number, s: Screened, policy: RunPolicy, ticket: Ticket, stored: string | null): Promise<Judged> {
  const mains = Object.fromEntries(deps.repo.worktreesFor(ticket.key).map(w => [w.path, ticket.config!.repos[w.repo]!]));
  const transcript = stored === null ? { path: s.payload.transcript_path, session: s.payload.session_id, under: s.records } : undefined;
  return deps.judge.judge(id, { agent: s.agent, tool: s.tool, input: s.payload.tool_input, cwd: s.payload.cwd, policy, owner: ticketDir(ticket.key), transcript, mains });
}

/**
 * The session record a judged call found, stored once (`store`) while none is; else said once per caller
 * (`key`) and daemon: its tokens stay unknown, and its budget does not apply, until a call names one.
 */
export function keepTranscript(repo: Repo, who: { key: string; label: string; ticket: string }, s: Screened, found: string | null, stored: string | null, store: (path: string) => void): void {
  if (stored !== null) return;
  if (found !== null) return store(found);
  if (unknownUsage.get(repo)?.has(who.key)) return;
  unknownUsage.set(repo, (unknownUsage.get(repo) ?? new Set()).add(who.key));
  repo.log({ ticket: who.ticket, actor: 'daemon', action: 'usage.unknown', reason: `${who.label}: the hook named no ${s.agent} session record of its own session under ${s.records}` });
}

/**
 * What a grant ask shows of the call: the tool and exactly the action an approval covers (the grant's
 * key), every line marked `| ` (`marked`) so nothing in it passes for drover's own text; null when that is more
 * than a human can be shown whole. The text is the agent's: it goes into the ask, never to a pane.
 */
function shown(tool: string, key: string): string | null {
  const text = marked(`tool: ${tool.slice(0, 80)}\n${key}`);
  return text.split('\n').length > MAX_SHOWN_LINES || Buffer.byteLength(text) > MAX_SHOWN ? null : text;
}

/**
 * The decision on one hook call of `run`. The policy is built here from the store; the call is
 * judged off this thread, within a deadline (judge.ts); what the verdict changes (a grant spent, a
 * request recorded, an ask queued) is written here, after the run and its ticket were read again, in
 * one synchronous step. One call of a run is decided at a time (`agentHandlers`), so no two calls
 * spend one grant. Only `allow` lets the action run, and only the policy or a human's grant for
 * exactly that action gives it. A call that cannot be decided is denied: no such run at work, a
 * ticket that is neither active nor waiting on its human (paused included, unless a human has taken
 * it over: then the calls are judged as on an active ticket, the human driving the agent; a limited ticket's are judged so too), an
 * unreadable request, a judge that is late, failed, busy or stuck. A ticket at its token budget
 * (budget.ts) is denied everything but its run's own drover command, from the stored total alone.
 *
 * A denial a human could lift records a pending grant: for a never-auto action, one outside the
 * persona's powers or outside the fence, the engine is asked to raise its approve ask (queued, not
 * awaited) and the agent is told to wait; for an important change (`ask_first`) the agent is told to
 * raise the ask itself, saying why, except while the ticket is taken over: its `ask` is refused then
 * (control.ts), so the daemon raises that ask too. An ask raised on a paused ticket leaves it paused,
 * and its answer is told at the hand back. While the ticket has an open ask, or one is on its way,
 * nothing more is recorded and the agent is told to wait. Messages to the agent are fixed sentences with
 * values the daemon built, and may quote the agent's own command or path back.
 */
export async function decide(deps: HookDeps, called: StageRun, params: Params): Promise<Decision> {
  const { repo } = deps;
  const live = () => {
    const run = repo.getRun(called.id);
    const ticket = run && repo.getTicket(run.ticket);
    const persona = ticket?.config?.personas[run!.persona ?? ''];
    // A limited ticket's run is judged as an active one's: an agent parked by mistake (limits.ts) works on, and its `done` or `ask`, once it is taken, makes its ticket active again.
    const atWork = ticket?.state === 'active' || ticket?.state === 'limited' || ticket?.state === 'waiting_human' || (ticket?.state === 'paused' && ticket.takenOver);
    return run && ticket && persona && LIVE_RUN_STATES.includes(run.state) && atWork ? { run, ticket, persona } : null;
  };
  const denied = (text: string, reason: string, source: string): Decision => {
    repo.log({ ticket: called.ticket, actor: `persona:${called.persona}`, action: 'hook.deny', reason: reason.slice(0, 300), source });
    return { decision: 'deny', message: `drover: ${text}` };
  };
  const notLive = (): Decision => denied(repo.getTicket(called.ticket)?.state === 'paused' ? PAUSED : NOT_LIVE, `run ${called.id}`, 'state');

  const at = live();
  if (!at) return notLive();
  // An agent that is not what drover started: nothing of it is allowed, and the run fails with the reason (its pane is closed: engine.ts).
  const misfit = (reason: string, source: string): Decision => {
    void deps.engine.failAgent(called.id, reason).catch(e => console.error(`drover: failing run ${called.id} failed: ${message(e)}`));
    return denied(`${reason}. The action is denied.`, `run ${called.id}`, source);
  };
  // Where drover started it: in one of the ticket's worktrees, or, for a review of someone else's pull request, in its run directory.
  const s = screen(at.persona.agent, inRunDir(at.ticket) ? [runPath(at.ticket.key, at.run.n, at.run.stageId)] : repo.worktreesFor(at.ticket.key).map(w => w.path), params);
  if ('unreadable' in s) return denied(UNREADABLE, `run ${called.id}`, 'request');
  if ('misfit' in s) return misfit(s.misfit, s.source);
  const { tool } = s;
  // The stored token total (budget.ts), and an over-budget ask still open: only a human's answer lifts it.
  const over = overBudget(repo, at.ticket) || repo.openAsks().some(a => a.ticket === at.ticket.key && a.kind === 'budget');
  // A seat of the run that has not ended, while the run is `checking`: its judge is queued or reads the worktrees now. What it reads is
  // not to be swapped under it (the trees are compared only where its seat starts and where its verdict is applied), so the run's own
  // agent gets nothing but its drover command until the verdict is in. Read from the store at each call: no state of its own.
  const reviewed = at.run.state === 'checking' && repo.seatsForRun(at.run.id).some(seat => seat.state !== 'ended');
  const base = { ...policyFor(deps, at.ticket, at.run, over), reviewed };
  const judged = await judgeCall(deps, at.run.id, s, base, at.ticket, at.run.transcript);

  // The store may have changed while the call was judged: everything below reads it again and writes in one step.
  const now = live();
  if (!now) return notLive();
  const { run, ticket } = now;
  if ('failed' in judged) return denied(UNJUDGED[judged.failed], tool, judged.failed);
  // A resumed run not heard from yet (a session, no record: resume.ts) whose first call names no regular record of its own under the home:
  // nothing of it is allowed, and a fresh agent takes its place.
  if (run.session !== null && run.transcript === null && judged.transcript === null) {
    void deps.engine.op(core => resumeFallback(core, ticket, run, 'its first hook call named no session record of its own')).catch(e => console.error(`drover: the fallback of run ${run.id} failed: ${message(e)}`));
    return denied(NOT_RESUMED, `run ${run.id}`, 'resume');
  }
  // The first call that names the run's record: what that record says the session was started with (`foreignIn`). The run fails as a
  // misfit does, with what was found in the log and in the human's ask; the agent is told only that it is denied.
  const foreign = foreignRecord(s, run.transcript, judged.transcript);
  if (foreign !== null) {
    void deps.engine.failAgent(called.id, foreign).catch(e => console.error(`drover: failing run ${called.id} failed: ${message(e)}`));
    return denied(FOREIGN_DENIED, `run ${called.id}: ${foreign.slice(FOREIGN.length + 2)}`, 'extension');
  }
  // With the record, once per run, the session id the call gave, when it is a UUID: what a later interruption may resume. A resumed
  // session that came back under another id is stored under that one.
  const session = typeof s.payload.session_id === 'string' && UUID.test(s.payload.session_id) ? s.payload.session_id : null;
  keepTranscript(repo, { key: `r${run.id}`, label: `run ${run.id}`, ticket: ticket.key }, s, judged.transcript, run.transcript, path => repo.updateRun(run.id, { transcript: path, session }));
  const v = judged.verdict;
  if (v.decision === 'allow') {
    const granted = repo.grantsForRun(run.id).filter(g => g.state === 'granted');
    const spent = judged.uses.map(key => granted.find(g => g.key === key));
    if (spent.includes(undefined)) return denied(SPENT, tool, 'grant');
    // A standing rule allows the call only while it stands and applies, for this run (run-policy.ts `ruleApplies`): one removed or moved since
    // the call was judged allows nothing. Each use is logged, under the run.
    const rules = (judged.rules ?? []).map(id => repo.getRule(id));
    if (rules.some(r => r === null || r.project !== ticket.project || r.persona !== run.persona || !ruleApplies(repo, r))) return denied(RULE_GONE, tool, 'rule');
    repo.atomically(() => {
      spent.forEach(g => repo.updateGrant(g!.id, { state: 'used' }));
      for (const r of rules) repo.log({ ticket: ticket.key, actor: 'daemon', action: 'rule.used', reason: ruleLine(r!), source: r!.why });
    });
    return { decision: 'allow' };
  }
  if (v.reason === 'hard') return denied(v.message, tool, 'hard');
  if ((ticket.state !== 'active' && ticket.state !== 'limited' && !ticket.takenOver) || hasOpenAsk(repo, ticket.key) || unraised(repo, run.id).length) return denied(WAIT, v.key, v.reason);
  const insert = (kind: 'once' | 'file', detail: GrantDetail) =>
    repo.insertGrant({ ticket: ticket.key, runId: run.id, kind, key: v.key, detail: JSON.stringify(detail), state: 'pending', askId: null });

  if (v.reason === 'ask_first' && !ticket.takenOver) {
    if (widenProblem({ path: v.path })) return denied(BAD_NAME, v.key, v.reason);
    const waiting = unasked(repo, run.id);
    if (!waiting.some(g => g.key === v.key)) {
      if (waiting.length >= MAX_UNASKED) return denied(TOO_MANY, v.key, v.reason);
      insert('file', { repo: v.repo, path: v.path, category: v.category });
    }
    return denied(`${v.repo}:${v.path} is an important change (${v.category}) that the approved spec did not declare. Raise the ask yourself and say why: `
      + `${base.cli} ask --type approve --title "${v.category}: ${v.path}" --body-file <a file holding your reason>. Then stop and wait.`, v.key, v.reason);
  }
  if (ticket.state === 'limited') return denied(LIMITED, v.key, v.reason); // no ask is raised on a limited ticket; an important change is asked for by the agent itself, above
  // An important change while a human has taken over: the agent's own ask is refused (control.ts), so the daemon raises it, as for a fence.
  const important = v.reason === 'ask_first' ? v.category : undefined;
  const file = (v.reason === 'fence' || v.reason === 'ask_first') && v.repo !== null ? { repo: v.repo, path: v.path } : null;
  if (file && widenProblem(file)) return denied(BAD_NAME, v.key, v.reason);
  const tried = shown(tool, v.key);
  if (tried === null) return denied(TOO_LONG, v.key, v.reason);
  const whole = [...(v.reason === 'ask_first' ? `${v.category}: ${v.path}` : v.title).replace(UNPRINTABLE, ' ')];
  const title = whole.length > MAX_TITLE ? `${whole.slice(0, MAX_TITLE - 1).join('')}…` : whole.join(''); // cut between code points, and said to be cut
  // A command's grant is the command itself: what else it writes is not judged when it runs on that grant (the diff check still is).
  const grants = file ? `Approve adds this to the ticket's scope fence${important ? ` as an important change (${important})` : ''}, for the rest of the ticket: ${file.repo}:${file.path}`
    + (v.key.startsWith('shell:') ? ', and allows exactly this command once, in this stage run.' : '')
    : 'Approve allows exactly this action once, in this stage run.';
  const taken = important ? ' A human has taken over this ticket.' : '';
  const body = `${run.persona} in ${run.stageId} tried this, and was denied.${taken} ${grants}\n${tried}`;
  // `reason`, and `power` for one outside the powers: what a standing rule may be made of, and what it stands in for (grants.ts `ruleFrom`)
  const grant = insert(file ? 'file' : 'once', { title, body, ...file, category: important, reason: v.reason, ...(v.reason === 'power' ? { power: v.power } : {}) });
  void deps.engine.raiseGrantAsk(run.id, grant.id, title, body).catch(e => {
    // No ask will come: the grant must not stay on its way, or the run is told to wait for good.
    try {
      repo.updateGrant(grant.id, { state: 'rejected' });
      repo.log({ ticket: ticket.key, actor: 'daemon', action: 'grant.drop', reason: `grant ${grant.id}: its ask could not be raised: ${message(e)}` });
    } catch (again) {
      console.error(`drover: grant ${grant.id} could not be dropped after its ask failed: ${message(again)}`); // the store failed too
    }
  });
  return denied(`this needs a human's approval, and an ask was raised: "${title}". Stop here and wait; you will be told the answer.`, v.key, v.reason);
}

/** What the daemon does for `done`, `ask`, `context` and `hook`. Nothing in `params` names a run, a ticket or a pane. */
export function agentHandlers(engine: Engine, repo: Repo, judge?: Judge): Partial<Record<AgentMethod, Handler>> {
  const turns = new Map<number, { last: Promise<unknown>; queued: number }>(); // per run: its hook calls, decided one at a time
  const hook: Handler = (run, p) => {
    const turn = turns.get(run.id) ?? { last: Promise.resolve(), queued: 0 };
    turns.set(run.id, turn);
    if (turn.queued >= MAX_QUEUED) return { decision: 'deny', message: `drover: ${BUSY}` };
    turn.queued++;
    const taken = Date.now();
    // A call whose hook has given up waiting is not decided: nobody reads its answer, and it must spend no grant and raise no ask.
    const decision = turn.last.then((): Decision | Promise<Decision> => {
      // Decided only when its answer can still be read: judging may take its whole deadline.
      if (Date.now() - taken + JUDGE_DEADLINE_MS < HOOK_LIMIT_MS) return decide({ repo, engine, judge: judge! }, run, p).finally(() => {
        judged.add(run.id);
        engine.hookMissing(run, true); // heard again: a stop of this run is no longer for a missing hook
      });
      repo.log({ ticket: run.ticket, actor: 'daemon', action: 'hook.drop', reason: `run ${run.id}: its hook gave up while the call waited its turn` });
      return { decision: 'deny', message: `drover: ${BUSY}` };
    });
    turn.last = decision.catch(() => {}).then(() => {
      if (--turn.queued === 0) turns.delete(run.id);
    });
    return decision;
  };
  /**
   * A Claude Code or Codex run is heard only once a hook call of it was judged: its own `drover` call
   * is a shell command and passes the hook first, so a wired agent always has one. One without was
   * started with its hook lost (an argument mangled on the way, hooks switched off by a setting
   * drover cannot override), and every tool call of it ran unjudged: its `done` and `ask` are refused,
   * said once (`hook.missing`), and the stage stops for the human when its timer runs out (engine.ts).
   *
   * What counts as judged: a call this daemon decided (kept in memory), or the run's stored
   * `transcript`, which only a judged hook call sets. So a `done` that waited through a daemon restart
   * is carried out when the run has its transcript; one of a run without (its hook named no session
   * record) is refused once, with a sentence that says to run it again, and taken then, its hook call first.
   */
  const judged = new Set<number>();
  const wired = (run: StageRun): void => {
    const ticket = repo.getTicket(run.ticket);
    const kind = ticket?.config?.personas[run.persona ?? '']?.agent;
    if (!judge || !ticket || (kind !== 'claude' && kind !== 'codex') || fakeRun(ticket, run.persona!) || judged.has(run.id) || run.transcript !== null) return;
    engine.hookMissing(run);
    throw new EngineError('hook_missing', UNWIRED);
  };
  return {
    ...(judge ? { hook } : {}), // without a judge no hook call is decided: each gets an error, which the hook prints as a denial
    done: async (run, p) => {
      wired(run);
      await engine.agentDone({ runId: run.id }, {
        status: oneOf(p, 'status', ['pass', 'reject']), summary: str(p, 'summary'), artifact: optStr(p, 'artifact'),
      });
      return { ok: true };
    },
    ask: (run, p) => {
      wired(run);
      return engine.raiseAsk({ runId: run.id }, {
        type: oneOf(p, 'type', ['approve', 'question', 'task', 'choice']), title: str(p, 'title'),
        body: optStr(p, 'body'), options: optStrings(p, 'options'), audience: p.audience === undefined ? undefined : oneOf(p, 'audience', AUDIENCES),
      });
    },
    context: run => ({
      ticket: run.ticket, stageId: run.stageId, runDir: runPath(run.ticket, run.n, run.stageId), ticketDir: ticketDir(run.ticket),
      worktrees: orderedWorktrees(repo, repo.getTicket(run.ticket)!).map(w => ({ repo: w.repo, path: w.path })), kind: repo.getTicket(run.ticket)!.kind,
      criteria: (readApproved(run.ticket)?.criteria ?? []).map(c => c.id), // the approved acceptance criteria's ids: what a self-audit's trace must hold (engine/audit.ts)
      records: recordRepos(repo.getTicket(run.ticket)!, run), // the repos a pr run's decision records are asked for (engine/records.ts)
    }),
  };
}

const KEEP_MS = 5000;

/** One live caller of the channel: a stage run, a supervisor turn or a seat, with its directory, its control directory and its handlers. */
interface Caller { key: string; ticket: string; label: string; dir: string; ctl: string; handler(method: string): ((params: Params) => unknown) | undefined }

/**
 * The daemon side of the agent channel. Every `intervalMs` a pass takes each live run that has a
 * persona, each live supervisor turn (its `turnDir` and `turnCtl`, with `turns` for handlers) and each
 * seat that is starting or at work (its `seatDir` and `seatCtl`, with `seats` for handlers),
 * lists the requests in its directory and answers each once: a request being handled
 * (kept here, by caller and request id, so no run's requests stand in another's way) or already answered
 * is skipped, and nothing in the run directory is changed. A pass never waits for the handlers of an
 * earlier one, so a slow request delays no other. A run whose directory or `.rpc` is not its own real
 * directory is answered nothing from there, and that is logged once (`channel.refused`). A method
 * the caller has no handler for (`done` from a turn, `propose` from a run, `ask` from a seat) is `unknown_method`.
 *
 * Hook calls come another way, from `req` in the run's control directory, which only the hook (outside
 * the sandbox) can write: `hook` is taken only from there, and nothing else is. A `hook` request found
 * in `.rpc` was written from inside the sandbox: it is refused, logged once per run (`channel.planted`).
 * While the run directory is not a directory of its own at its place (a link, moved away, gone), every
 * hook call is refused, which the hook prints as a denial: the policy would judge paths against it.
 *
 * A pass also removes the control directory of every run, turn and seat that ended, whichever way, `keepMs` after it
 * was first seen ended (its command reads its last answer meanwhile) and never while a request of
 * it is being handled. A run waiting at a gate keeps its own: its artifact is still to be recorded. An ended
 * seat keeps its own while its run is open: what its vetter read is kept there for the settler (engine/seats.ts); a keeper seat
 * also until its vault work was applied (engine/remember.ts).
 *
 * `stop()` ends the polling and resolves once the handlers in flight have answered.
 */
export function startAgentChannel(
  repo: Repo, handlers: Partial<Record<AgentMethod, Handler>>, intervalMs = 100, keepMs = KEEP_MS, turns: Partial<Record<AgentMethod, TurnHandler>> = {},
  seats: Partial<Record<AgentMethod, SeatHandler>> = {},
): { stop(): Promise<void>; pass(): Promise<void> } {
  const refused = new Set<string>(); // callers already logged as `channel.refused`
  const busy = new Map<string, Promise<void>>(); // `<caller key>/<request id>` being handled
  const ended = new Map<string, number>(); // caller key -> when its control directory was first seen without a live run or turn
  const unremoved = new Set<string>(); // control directories whose removal failed, logged once

  const planted = new Set<string>(); // callers already logged as `channel.planted`

  /** `hooked`: the request lay in the control directory's `req`; `whole`: the run directory is its own real directory. */
  async function answer(who: Caller, id: string, request: AgentRequest | null, digest: string | null, hooked: boolean, whole = true): Promise<void> {
    const fail = (code: string, text: string): AgentResponse => ({ error: { code, message: text } });
    const handler = request ? who.handler(request.method) : undefined;
    let response: AgentResponse;
    if (!request) response = fail('bad_request', 'a request must be a JSON object {method, params}');
    else if ((request.method === 'hook') !== hooked) {
      response = fail('forbidden', hooked ? 'only hook calls are taken from here' : 'a hook call is not taken from the run directory');
      if (!hooked && !planted.has(who.key)) repo.log({ ticket: who.ticket, actor: 'daemon', action: 'channel.planted', reason: `${who.label}: a hook request lay in its run directory; refused` });
      if (!hooked) planted.add(who.key);
    } else if (!whole) response = fail('run_directory', 'the run directory is not a directory of its own');
    else if (!handler) response = fail('unknown_method', 'unknown method');
    else {
      try {
        response = { result: await handler(request.params) };
      } catch (e) {
        if (e instanceof BadParams) response = fail('bad_params', e.message);
        else if (e instanceof EngineError) response = fail(e.code, e.message);
        else {
          console.error(e instanceof Error ? e.stack : e);
          response = fail('internal', 'internal error (see daemon.log)');
        }
      }
    }
    // A hook's answer carries the digest of the text that was read and judged (`agentCall`, bound); `done` and `ask` answers are as they were.
    respond(who.ctl, id, response, request?.method === 'hook' && 'result' in response ? digest : null);
  }

  /** Removes what ended runs (or turns: `prefix` t; seats: s) left in `root`; see above. `keep`: the id is live, or must keep its directory. */
  function tidy(root: string, prefix: string, keep: (id: number) => boolean): void {
    const now = Date.now();
    for (const name of readdirSync(root)) {
      if (!/^\d+$/.test(name)) continue;
      const id = Number(name);
      const key = `${prefix}${id}`;
      const inFlight = [...busy.keys()].some(k => k.startsWith(`${key}/`));
      if (keep(id) || inFlight) {
        ended.delete(key);
        continue;
      }
      const since = ended.get(key) ?? now;
      ended.set(key, since);
      if (now - since < keepMs) continue;
      try {
        rmSync(join(root, name), { recursive: true, force: true });
        ended.delete(key);
      } catch (e) {
        // One that cannot be removed holds up none of the others, and is said once.
        if (!unremoved.has(key)) console.error(`drover: removing ${join(root, name)} failed: ${message(e)}`);
        unremoved.add(key);
      }
    }
  }

  const of = <T>(table: Partial<Record<AgentMethod, T>>, method: string): T | undefined => (Object.hasOwn(table, method) ? table[method as AgentMethod] : undefined);
  const runCaller = (run: StageRun): Caller => ({
    key: `r${run.id}`, ticket: run.ticket, label: `run ${run.id}`, ctl: ctlDir(run.id),
    dir: runPath(run.ticket, run.n, run.stageId), // never created here: a directory replaced by a file is refused, not an error
    handler: method => {
      const h = of(handlers, method);
      return h && (params => h(run, params));
    },
  });
  const turnCaller = (turn: SupervisorRun): Caller => ({
    key: `t${turn.id}`, ticket: turn.ticket, label: `supervisor run ${turn.id}`, ctl: turnCtl(turn.id), dir: turnDir(turn.ticket, turn.id),
    handler: method => {
      const h = of(turns, method);
      return h && (params => h(turn, params));
    },
  });
  const seatCaller = (seat: Seat): Caller => ({
    key: `s${seat.id}`, ticket: seat.ticket, label: `seat ${seat.id}`, ctl: seatCtl(seat.id), dir: seatDir(seat.ticket, seat.id),
    handler: method => {
      const h = of(seats, method);
      return h && (params => h(seat, params));
    },
  });

  async function pass(): Promise<void> {
    const jobs: Promise<void>[] = [];
    const runs = repo.liveRuns();
    const live = repo.liveTurns();
    const seated = repo.liveSeats().filter(s => s.state !== 'queued'); // a queued seat has no directory yet
    const callers = [...runs.filter(r => r.persona !== null).map(runCaller), ...live.map(turnCaller), ...seated.map(seatCaller)];
    for (const who of callers) {
      try {
        const { dir, ctl } = who;
        const take = (id: string, request: AgentRequest | null, digest: string | null, hooked: boolean): void => {
          const key = `${who.key}/${id}`;
          // An answer that could not be written leaves its request marked: it was carried out, and is not again.
          const job = answer(who, id, request, digest, hooked, ownDir(dir))
            .then(() => void busy.delete(key), e => console.error(`drover: answering a request of ${who.label} failed: ${message(e)}`));
          busy.set(key, job);
          jobs.push(job);
        };
        const skip = (id: string): boolean => busy.has(`${who.key}/${id}`) || answered(ctl, id);
        for (const { id, request, digest } of pendingHooks(ctl, skip)) take(id, request, digest, true);
        if (!channelOk(dir)) {
          if (!refused.has(who.key)) repo.log({ ticket: who.ticket, actor: 'daemon', action: 'channel.refused', reason: `${who.label}: ${dir} or its .rpc is not a directory of its own` });
          refused.add(who.key);
          continue;
        }
        for (const { id, request, digest } of pending(dir, skip)) take(id, request, digest, false);
      } catch (e) {
        console.error(`drover: the agent channel of ${who.label} failed: ${message(e)}`); // one run's trouble stops no other's
      }
    }
    const liveRuns = new Set(runs.map(r => r.id));
    const liveTurns = new Set(live.map(t => t.id));
    const seatKept = (id: number): boolean => {
      const seat = repo.getSeat(id);
      // A keeper seat's holds what its vault work goes on from (`vault.json`, `vault-step`): kept until that work was applied, whatever became of its run.
      return seat !== null && (seat.state !== 'ended' || openRun(repo, seat.ticket)?.id === seat.runId || (seat.role === 'keeper' && keeperResult(seat) === undefined));
    };
    for (const [root, prefix, keep] of [
      [runsDir(), 'r', (id: number) => liveRuns.has(id) || repo.getRun(id)?.state === 'waiting_gate'],
      [turnsDir(), 't', (id: number) => liveTurns.has(id)],
      [seatsDir(), 's', seatKept],
    ] as const) {
      try {
        tidy(root, prefix, keep);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`drover: tidying control directories failed: ${message(e)}`); // ENOENT: none yet
      }
    }
    await Promise.all(jobs);
  }

  const timer = setInterval(() => void pass().catch(e => console.error('drover: an agent channel pass failed:', e)), intervalMs);
  return {
    stop: async () => {
      clearInterval(timer);
      await Promise.all(busy.values());
    },
    pass,
  };
}
