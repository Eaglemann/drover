import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { turnCli, turnDir } from '../../src/agents/channel';
import type { Decision } from '../../src/daemon/agents';
import { type Judge, startJudge } from '../../src/daemon/judge';
import { decideTurn, turnHandlers } from '../../src/daemon/turns';
import { askFile } from '../../src/engine/folder';
import { stateDir, ticketDir } from '../../src/paths';
import type { AgentKind, SupervisorRun } from '../../src/types';
import { realSupervisor, teardown } from './helpers';

const judges: Judge[] = [];
const home = process.env.HOME;
const temps: string[] = [];
afterEach(() => {
  for (const j of judges.splice(0)) j.stop();
  process.env.HOME = home;
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  teardown();
});

/** A real supervisor's working turn on S-1's question, a judge, and one hook call of it as its agent would make it. */
async function turnAt(agent: AgentKind = 'claude') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'drover-home-')));
  temps.push(dir);
  mkdirSync(join(dir, '.codex'));
  writeFileSync(join(dir, '.codex', 'auth.json'), '{}'); // for drover's Codex home to link to
  process.env.HOME = dir;
  const env = await realSupervisor(agent);
  const ask = await env.raise();
  const turn = env.repo.turnsForAsk(ask.id)[0]!;
  expect(turn.state).toBe('working');
  const judge = startJudge(env.git);
  judges.push(judge);
  const deps = { repo: env.repo, engine: env.engine, judge };
  const api = realpathSync(env.repo.worktreesFor('S-1').find(w => w.repo === 'api')!.path);
  const own = realpathSync(turnDir('S-1', turn.id)); // where the turn's agent was started
  const record = agent === 'claude'
    ? { transcript_path: join(stateDir(), 'claude-home/projects/none/none.jsonl'), session_id: 'none', permission_mode: 'dontAsk' }
    : { transcript_path: join(stateDir(), 'codex-home/sessions/none.jsonl'), session_id: 'none' };
  const hookCall = (tool: string, input: unknown, over: Record<string, unknown> = {}) =>
    ({ agent, payload: { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: own, ...record, ...over } });
  const decideOn = (tool: string, input: unknown, over: Record<string, unknown> = {}, on: SupervisorRun = turn) => decideTurn(deps, on, hookCall(tool, input, over));
  return { ...env, ask, turn, judge, deps, api, own, hookCall, decideOn };
}

const message = (d: Decision): string => (d.decision === 'deny' ? d.message : 'allowed');

test('reads in the ticket and the project are allowed', async () => {
  const env = await turnAt();
  expect(await env.decideOn('Read', { file_path: `${ticketDir('S-1')}/ticket.md` })).toEqual({ decision: 'allow' });
  expect(await env.decideOn('Read', { file_path: join(env.repo.getTicket('S-1')!.config!.root, 'drover.yaml') })).toEqual({ decision: 'allow' });
  expect(await env.decideOn('Grep', { pattern: 'queue', path: env.api })).toEqual({ decision: 'allow' });
  expect(await env.decideOn('Bash', { command: `git -C ${env.api} log --oneline` })).toEqual({ decision: 'allow' });
  expect(await env.decideOn('Bash', { command: `${turnCli(env.turn.id)} propose ${env.ask.id} --answer "jobs" --source "ticket.md"` })).toEqual({ decision: 'allow' });
  expect(env.repo.logFor('S-1').filter(e => e.action === 'hook.deny')).toEqual([]);
});

test('a turn may read its ask file and the ticket\'s earlier run files', async () => {
  const env = await turnAt();
  expect(await env.decideOn('Read', { file_path: askFile('S-1', env.ask.id) })).toEqual({ decision: 'allow' });
  expect(await env.decideOn('Read', { file_path: `${ticketDir('S-1')}/01-build/x` })).toEqual({ decision: 'allow' });
});

test.each([
  ['Write', { file_path: 'API/src/a.ts', content: '' }], ['Bash', { command: 'npm test' }],
  ['Read', { file_path: 'STATE/tickets/S-2/ticket.md' }], ['Read', { file_path: 'STATE/human.key' }],
  ['Read', { file_path: 'TICKET/scopes/x.json' }], ['Write', { file_path: 'TICKET/notes/x.md', content: '' }],
])('%s %j is denied with no ask and no grant', async (tool, input) => {
  const env = await turnAt();
  const asks = env.repo.openAsks();
  const fill = (v: string) => v.replace('API', env.api).replace('STATE', stateDir()).replace('TICKET', ticketDir('S-1'));
  const given = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, fill(v)]));
  const d = await env.decideOn(tool, given);
  await env.engine.idle();
  expect(message(d)).toStartWith(`drover: the supervisor may only read files and run ${turnCli(env.turn.id)} propose; `);
  expect(env.repo.openAsks()).toEqual(asks);
  expect(env.repo.grantsForTicket('S-1')).toEqual([]);
  expect(env.repo.logFor('S-1').filter(e => e.action === 'hook.deny')).toMatchObject([{ actor: 'supervisor' }]);
  expect(env.repo.getTurn(env.turn.id)!.state).toBe('working'); // denied, not ended
});

test('a denial names exactly the commands the turn may run', async () => {
  const env = await turnAt();
  const cli = turnCli(env.turn.id);
  const config = env.repo.getTicket('S-1')!.config!;
  const dispatcher = config.personas.dispatcher!;
  env.repo.updateTicket('S-1', { config: { ...config, personas: { ...config.personas, dispatcher: { ...dispatcher, can: ['read_code', 'pause_ticket', 'restart_agent'] } } } });
  // On a question: pause, and no restart, which is only for a timed-out stop.
  expect(message(await env.decideOn('Bash', { command: 'npm test' }))).toStartWith(`drover: the supervisor may only read files and run ${cli} propose or ${cli} pause; `);
});

test('a turn that is not at work is denied', async () => {
  const env = await turnAt();
  await env.engine.answerAsk(env.ask.id, { answer: 'jobs' }); // the human answered: the turn is superseded
  expect(env.repo.getTurn(env.turn.id)!.state).toBe('ended');
  expect(message(await env.decideOn('Read', { file_path: `${ticketDir('S-1')}/ticket.md` }))).toBe('drover: this supervisor run has ended');
});

test('an agent not started as drover started it ends its turn failed', async () => {
  const env = await turnAt();
  expect(message(await env.decideOn('Read', { file_path: `${ticketDir('S-1')}/ticket.md` }, { permission_mode: 'default' }))).toContain('its permission mode is not dontAsk');
  await env.engine.idle();
  expect(env.repo.getTurn(env.turn.id)).toMatchObject({ state: 'ended', outcome: 'failed' });
  expect(env.repo.getAsk(env.ask.id)!.state).toBe('open');
  expect(message(await env.decideOn('Read', { file_path: 'x' }, { payload: 'bad' }))).toBe('drover: this supervisor run has ended');
});

test('a call whose working directory is a worktree fails the turn: its agent did not start in its own directory', async () => {
  const env = await turnAt();
  expect(message(await env.decideOn('Read', { file_path: `${ticketDir('S-1')}/ticket.md` }, { cwd: env.api })))
    .toBe('drover: the agent did not start in its supervisor directory: check your shell start files for a cd. The action is denied.');
  await env.engine.idle();
  expect(env.repo.getTurn(env.turn.id)).toMatchObject({ state: 'ended', outcome: 'failed' });
  expect(env.repo.logFor('S-1').find(e => e.action === 'supervisor.end')!.reason).toBe('failed: the agent did not start in its supervisor directory: check your shell start files for a cd');
  expect(env.repo.getAsk(env.ask.id)!.state).toBe('open');
});

test('a mis-shaped propose is told to run propose alone', async () => {
  const env = await turnAt();
  expect(message(await env.decideOn('Bash', { command: `${turnCli(env.turn.id)} propose ${env.ask.id} --none; ls` })))
    .toContain(`Run ${turnCli(env.turn.id)} propose alone, with its arguments in plain single or double quotes`);
});

test('once the project\'s supervisor is at its cap, every call of the turn is denied and its ask stays open', async () => {
  const env = await turnAt();
  env.repo.setSupervisorTokens('shop', 100);
  env.repo.updateTurn(env.turn.id, { tokens: 100 }); // what the budget reader stores, between two ticks
  const read = { file_path: `${ticketDir('S-1')}/ticket.md` };
  expect(message(await env.decideOn('Read', read))).toBe('drover: the supervisor\'s token budget for this project is spent; the action is denied. Stop here.');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'hook.deny')).toMatchObject([{ actor: 'supervisor', source: 'budget' }]);
  expect(env.repo.getAsk(env.ask.id)!.state).toBe('open');
  await env.engine.tick();
  expect(env.repo.getTurn(env.turn.id)).toMatchObject({ state: 'ended', outcome: 'over_budget' });
  expect(env.repo.getAsk(env.ask.id)!.state).toBe('open');
});

test('a call that cannot be read is denied', async () => {
  const env = await turnAt();
  expect(message(await decideTurn(env.deps, env.turn, { agent: 'codex', payload: { tool_name: 'Read' } }))).toBe('drover: the tool call could not be read; the action is denied.');
});

test.each([['claude'], ['codex']] as const)('a %s propose before any judged hook call is refused', async agent => {
  const env = await turnAt(agent);
  const h = turnHandlers(env.engine, env.repo, env.judge);
  const propose = () => h.propose!(env.turn, { askId: env.ask.id, answer: 'jobs', source: 'ticket.md' }) as Promise<unknown>;
  await expect((async () => propose())()).rejects.toMatchObject({ code: 'hook_missing' });
  expect(env.repo.proposalFor(env.ask.id)).toBeNull();
  expect(await h.hook!(env.turn, env.hookCall('Bash', { command: `${turnCli(env.turn.id)} propose ${env.ask.id} --answer "jobs" --source "ticket.md"` }))).toEqual({ decision: 'allow' });
  expect(await propose()).toMatchObject({ askId: env.ask.id, answer: 'jobs' });
});

test('the transcript path is stored on the turn', async () => {
  const env = await turnAt();
  const projects = join(realpathSync(stateDir()), 'claude-home/projects/x');
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, 's1.jsonl'), '');
  const read = { file_path: `${ticketDir('S-1')}/ticket.md` };
  expect(await env.decideOn('Read', read)).toEqual({ decision: 'allow' });
  expect(env.repo.getTurn(env.turn.id)!.transcript).toBeNull();
  // Until then its usage is unknown, said once.
  expect(env.repo.logFor('S-1').filter(e => e.action === 'usage.unknown')).toMatchObject([{ reason: expect.stringMatching(new RegExp(`^supervisor run ${env.turn.id}: `)) }]);
  expect(await env.decideOn('Read', read, { transcript_path: join(projects, 's1.jsonl'), session_id: 's1' })).toEqual({ decision: 'allow' });
  expect(env.repo.getTurn(env.turn.id)!.transcript).toBe(join(projects, 's1.jsonl'));
  writeFileSync(join(projects, 's2.jsonl'), '');
  await env.decideOn('Read', read, { transcript_path: join(projects, 's2.jsonl'), session_id: 's2' });
  expect(env.repo.getTurn(env.turn.id)!.transcript).toBe(join(projects, 's1.jsonl')); // once per turn
  expect(env.repo.logFor('S-1').filter(e => e.action === 'usage.unknown')).toHaveLength(1);
});

// EN-F6.4: a turn's first judged call reads its session record as a run's does: one that names a hook or an MCP server that is not drover's ends it failed.
test('a turn whose record names a foreign hook is denied and ends failed, with what was found in the log', async () => {
  const env = await turnAt();
  const projects = join(realpathSync(stateDir()), 'claude-home/projects/x');
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, 's1.jsonl'), `${JSON.stringify({ type: 'attachment', attachment: { type: 'hook_success', hookEvent: 'SessionStart', command: '/usr/bin/node /h/plugins/synced/x/hook.js' } })}\n`);
  const d = await env.decideOn('Read', { file_path: `${ticketDir('S-1')}/ticket.md` }, { transcript_path: join(projects, 's1.jsonl'), session_id: 's1' });
  await env.engine.idle();
  expect(d).toEqual({ decision: 'deny', message: 'drover: foreign extension loaded. The action is denied.' });
  expect(env.repo.getTurn(env.turn.id)).toMatchObject({ state: 'ended', outcome: 'failed', transcript: null });
  expect(env.repo.logFor('S-1').find(e => e.action === 'hook.deny' && e.source === 'extension')!.reason).toContain('foreign extension loaded: the hook /usr/bin/node /h/plugins/synced/x/hook.js');
});
