import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { seatCli } from '../../src/agents/channel';
import { agentHandlers, type Decision, startAgentChannel } from '../../src/daemon/agents';
import { type Judge, startJudge } from '../../src/daemon/judge';
import { decideSeat, seatHandlers } from '../../src/daemon/seats';
import { endSeat } from '../../src/engine/seats';
import { seatCtl, seatDir, stateDir, ticketDir } from '../../src/paths';
import { evaluate } from '../../src/policy/evaluate';
import { seatPolicy } from '../../src/policy/run-policy';
import type { AgentKind, Seat, SeatRole } from '../../src/types';
import { answer, openAsk, realSeats, teardown } from './helpers';

// The hook decision of a real reviewer or judge: it reads, it writes its own directory, it runs its own `done`, and nothing else.

const judges: Judge[] = [];
const channels: { stop(): unknown }[] = [];
afterEach(() => {
  for (const j of judges.splice(0)) j.stop();
  for (const c of channels.splice(0)) c.stop();
  teardown();
});

/** A real seat of `role` at work on S-1 (a panel of skeptic and the fake planner2, or the build stage's judge), a judge for its hook calls, and one hook call as its agent would make it. */
async function seatAt(agent: AgentKind = 'claude', role: SeatRole = 'reviewer') {
  const env = await realSeats(agent, role === 'judge' ? { judge: true, panel: null } : { panel: ['skeptic', 'planner2'] });
  await env.built();
  const seat = env.seatOf(role);
  expect(seat.state).toBe('working');
  const judge = startJudge(env.git);
  judges.push(judge);
  const deps = { repo: env.repo, engine: env.engine, judge };
  const api = realpathSync(env.repo.worktreesFor('S-1').find(w => w.repo === 'api')!.path);
  const own = realpathSync(seatDir('S-1', seat.id)); // where the seat's agent was started
  const record = agent === 'claude'
    ? { transcript_path: join(stateDir(), 'claude-home/projects/none/none.jsonl'), session_id: 'none', permission_mode: 'dontAsk' }
    : { transcript_path: join(stateDir(), 'codex-home/sessions/none.jsonl'), session_id: 'none' };
  const hookCall = (tool: string, input: unknown, over: Record<string, unknown> = {}) =>
    ({ agent, payload: { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: own, ...record, ...over } });
  const decideOn = (tool: string, input: unknown, over: Record<string, unknown> = {}, on: Seat = seat) => decideSeat(deps, on, hookCall(tool, input, over));
  const cli = seatCli(seat.id);
  const DONE = `${cli} done --status pass --summary "two findings"`;
  return { ...env, seat, judge, deps, api, own, hookCall, decideOn, cli, DONE };
}

const message = (d: Decision): string => (d.decision === 'deny' ? d.message : 'allowed');
const denials = (env: { repo: Awaited<ReturnType<typeof realSeats>>['repo'] }) => env.repo.logFor('S-1').filter(e => e.action === 'hook.deny');

test('a read is allowed; an edit, a push and a write to the worktree are denied with the reviewer sentence and raise nothing', async () => {
  const env = await seatAt();
  const dir = ticketDir('S-1');
  expect(await env.decideOn('Read', { file_path: `${env.api}/a.txt` })).toEqual({ decision: 'allow' });
  expect(await env.decideOn('Grep', { pattern: 'total', path: env.api })).toEqual({ decision: 'allow' });
  expect(await env.decideOn('Read', { file_path: `${dir}/ticket.md` })).toEqual({ decision: 'allow' });
  expect(await env.decideOn('Read', { file_path: `${dir}/notes/02-review-base.txt` })).toEqual({ decision: 'allow' }); // the panel's note of where the work started
  expect(await env.decideOn('Read', { file_path: `${dir}/01-build/x` })).toEqual({ decision: 'allow' }); // earlier stages' files
  expect(await env.decideOn('Bash', { command: `git -C ${env.api} diff t0` })).toEqual({ decision: 'allow' });
  expect(await env.decideOn('Bash', { command: env.DONE })).toEqual({ decision: 'allow' });
  expect(denials(env)).toEqual([]);
  const asks = env.repo.openAsks();
  const says = `drover: a reviewer may only read files and run ${env.cli} done; `;
  for (const [tool, input] of [
    ['Edit', { file_path: `${env.api}/a.txt`, old_string: 'one', new_string: 'two' }],
    ['Write', { file_path: `${env.api}/new.ts`, content: '' }],
    ['Bash', { command: `git -C ${env.api} push` }],
    ['Bash', { command: `echo x > ${env.api}/a.txt` }],
    ['Bash', { command: 'npm test' }],
    ['Bash', { command: `git -C ${env.api} commit -am x` }],
    ['Write', { file_path: `${dir}/notes/x.md`, content: '' }],
    ['Write', { file_path: `${dir}/02-review/findings.skeptic.json`, content: '[]' }], // the panel's own directory, where the checked copy goes
    ['Write', { file_path: join(seatCtl(env.seat.id), 'kept.json'), content: '[]' }], // the daemon's copy of what it vetted
    ['Read', { file_path: join(stateDir(), 'human.key') }],
    ['Read', { file_path: join(stateDir(), 'drover.db') }],
    ['Read', { file_path: `${dir}/scopes/x.json` }],
    ['Read', { file_path: `${env.api}/.env` }],
    ['Read', { file_path: join(stateDir(), 'tickets', 'S-2', 'ticket.md') }],
    ['WebFetch', { url: 'https://example.com' }],
    ['Write', { file_path: join(homedir(), 'x.txt'), content: '' }],
    ['Bash', { command: 'touch /tmp/x' }],
    ['Bash', { command: `rm ${env.api}/a.txt` }],
  ] as const) {
    const d = await env.decideOn(tool, input);
    expect([tool, input, message(d).slice(0, says.length)]).toEqual([tool, input, says]);
  }
  await env.engine.idle();
  expect(env.repo.openAsks()).toEqual(asks);
  expect(env.repo.grantsForTicket('S-1')).toEqual([]);
  expect(denials(env)).toHaveLength(18);
  expect(new Set(denials(env).map(e => e.actor))).toEqual(new Set(['persona:skeptic']));
  expect(env.repo.getSeat(env.seat.id)!.state).toBe('working'); // denied, not ended
});

test('a write inside the seat directory is allowed; inside another seat\'s is denied', async () => {
  const env = await seatAt();
  const other = env.seatOf('reviewer', 'planner2');
  expect(other.state).toBe('working');
  expect(await env.decideOn('Write', { file_path: join(seatDir('S-1', env.seat.id), 'findings.skeptic.json'), content: '[]' })).toEqual({ decision: 'allow' });
  expect(await env.decideOn('Write', { file_path: join(seatDir('S-1', other.id), 'findings.planner2.json'), content: '[]' })).toMatchObject({ decision: 'deny' });
  expect(await env.decideOn('Read', { file_path: join(seatDir('S-1', other.id), 'findings.planner2.json') })).toMatchObject({ decision: 'deny' }); // nor read: each reviewer finds by itself
  expect(await env.decideOn('Bash', { command: `cp ${env.api}/a.txt ${seatDir('S-1', other.id)}/x` })).toMatchObject({ decision: 'deny' });
  expect(await env.decideOn('Bash', { command: `cat ${seatDir('S-1', other.id)}/findings.planner2.json` })).toMatchObject({ decision: 'deny' });
  // An agent or project config file is no file a seat writes, in its own directory either.
  expect(message(await env.decideOn('Write', { file_path: join(seatDir('S-1', env.seat.id), 'CLAUDE.md'), content: '' }))).toContain('agent or project config file');
});

test('a judge is denied with the judge sentence, and may write its verdict', async () => {
  const env = await seatAt('codex', 'judge');
  expect(await env.decideOn('apply_patch', { command: `*** Begin Patch\n*** Add File: ${join(env.own, 'verdict.json')}\n+{}\n*** End Patch` })).toEqual({ decision: 'allow' });
  expect(message(await env.decideOn('Bash', { command: 'npm test' }))).toStartWith(`drover: a judge may only read files and run ${env.cli} done; `);
  expect(env.repo.openAsks()).toEqual([]);
});

test('only its own done passes as a drover command: another seat\'s, a run\'s, or its own in a longer line is denied', async () => {
  const env = await seatAt();
  const other = env.seatOf('reviewer', 'planner2');
  const run = env.repo.liveRuns()[0]!;
  for (const command of [
    `${seatCli(other.id)} done --status pass --summary "x"`,
    `${join(stateDir(), 'runs', String(run.id), 'drover')} done --status pass --summary "x"`,
    `${env.DONE}; ls`,
    `${env.cli} done --status pass --summary-file ${env.api}/a.txt`,
  ]) expect([command, (await env.decideOn('Bash', { command })).decision]).toEqual([command, 'deny']);
  expect(message(await env.decideOn('Bash', { command: `${env.DONE} && ls` }))).toContain(`Run ${env.cli} done alone, with its arguments in plain single or double quotes`);
  // And what its command reaches is a seat's: an ask, or anything but done and context, is no method of a seat.
  const h = seatHandlers(env.engine, env.repo, env.judge);
  expect(Object.keys(h).sort()).toEqual(['context', 'done', 'hook']);
});

test.each([['claude'], ['codex']] as const)('done before any judged hook call is refused for %s', async agent => {
  const env = await seatAt(agent);
  const h = seatHandlers(env.engine, env.repo, env.judge);
  const c = startAgentChannel(env.repo, agentHandlers(env.engine, env.repo, env.judge), 3_600_000, undefined, {}, h);
  channels.push(c);
  const responseOf = (id: string): unknown => JSON.parse(readFileSync(join(seatCtl(env.seat.id), 'res', `${id}.json`), 'utf8'));
  const request = (id: string) => writeFileSync(join(seatDir('S-1', env.seat.id), '.rpc', `${id}.json`), JSON.stringify({ method: 'done', params: { summary: 'none' } }));
  writeFileSync(join(seatDir('S-1', env.seat.id), 'findings.skeptic.json'), '[]');
  // A real seat that made no hook call: its agent ran unjudged, so nothing is taken from it.
  request('0123456789abcdef');
  await c.pass();
  expect(responseOf('0123456789abcdef')).toEqual({ error: expect.objectContaining({ code: 'hook_missing' }) });
  expect(env.repo.getSeat(env.seat.id)!.state).toBe('working');
  // After one judged hook call of the seat, the same request ends it done.
  expect(await h.hook!(env.seat, env.hookCall('Bash', { command: env.DONE }))).toEqual({ decision: 'allow' });
  request('fedcba9876543210');
  await c.pass();
  expect(responseOf('fedcba9876543210')).toEqual({ result: { ok: true } });
  expect(env.repo.getSeat(env.seat.id)).toMatchObject({ state: 'ended', outcome: 'done' });
});

test('a fake seat\'s done needs no hook call', async () => {
  const env = await seatAt();
  const other = env.seatOf('reviewer', 'planner2');
  writeFileSync(join(seatDir('S-1', other.id), 'findings.planner2.json'), '[]');
  expect(await seatHandlers(env.engine, env.repo, env.judge).done!(other, { summary: 'none' })).toEqual({ ok: true });
});

test('a seat that has ended is denied', async () => {
  const env = await seatAt();
  await env.engine.op(core => endSeat(core, env.seat, 'timed_out', 'no done after 60 minutes'));
  expect(await decideSeat(env.deps, env.repo.getSeat(env.seat.id)!, env.hookCall('Read', { file_path: `${env.api}/a.txt` }))).toEqual({ decision: 'deny', message: 'drover: this run has ended' });
  expect(denials(env)).toMatchObject([{ actor: 'persona:skeptic', source: 'state' }]);
});

test('a paused ticket\'s seat is denied: the pause ended it', async () => {
  const env = await seatAt();
  await env.engine.pauseTicket('S-1');
  expect(message(await env.decideOn('Read', { file_path: `${env.api}/a.txt` }))).toBe('drover: this run has ended');
});

test('once the ticket is at its token budget a working seat is denied everything but its done', async () => {
  const env = await seatAt();
  const config = env.repo.getTicket('S-1')!.config!;
  env.repo.updateSeat(env.seat.id, { tokens: config.limits.tokensPerTicket }); // what the budget reader stores, between two ticks
  expect(message(await env.decideOn('Read', { file_path: `${env.api}/a.txt` }))).toBe(`drover: a reviewer may only read files and run ${env.cli} done; This ticket is over its token budget. Stop and wait.`);
  expect(await env.decideOn('Bash', { command: env.DONE })).toEqual({ decision: 'allow' });
  expect(env.repo.getSeat(env.seat.id)!.state).toBe('working'); // not ended by the cap: it may go on once the budget ask is approved
  // The seat's own tokens are what the budget counts, and the policy says so too.
  expect(seatPolicy(env.repo, env.repo.getTicket('S-1')!, env.seat).overBudget).toBe(true);
  // A panel's ticket is asked about at once (the budget reader's check); approving lets the same seat go on, no try spent.
  await env.engine.checkBudget('S-1');
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'budget', runId: null });
  expect(message(await env.decideOn('Read', { file_path: `${env.api}/a.txt` }))).toContain('over its token budget');
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(await env.decideOn('Read', { file_path: `${env.api}/a.txt` })).toEqual({ decision: 'allow' });
  expect(env.repo.seatsForTicket('S-1').filter(s => s.persona === 'skeptic')).toMatchObject([{ try: 1, state: 'working' }]);
});

test('a judge at work when its ticket reaches the token budget is asked about at once, and goes on when that is approved', async () => {
  const env = await seatAt('claude', 'judge');
  env.repo.updateSeat(env.seat.id, { tokens: env.repo.getTicket('S-1')!.config!.limits.tokensPerTicket });
  expect(message(await env.decideOn('Read', { file_path: `${env.api}/a.txt` }))).toContain('over its token budget');
  await env.engine.checkBudget('S-1'); // the budget reader's check, each tick: the judge does not sit out its ten minutes first
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'budget', runId: null }); // without a run: its builder reported done and is told nothing
  expect(env.repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(env.repo.runsFor('S-1')[0]).toMatchObject({ state: 'checking', stops: 0 });
  expect(env.herdr.calls.filter(c => c.method === 'sendKeys')).toEqual([]); // no esc to anybody
  await env.engine.tick();
  expect(env.repo.openAsks()).toHaveLength(1); // asked once
  expect(env.repo.getSeat(env.seat.id)).toMatchObject({ try: 1, state: 'working' });
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
  expect(await env.decideOn('Read', { file_path: `${env.api}/a.txt` })).toEqual({ decision: 'allow' });
  // The same judge reports, and its verdict passes the stage: no try was spent on the cap.
  writeFileSync(join(seatDir('S-1', env.seat.id), 'verdict.json'), JSON.stringify({ met: true, reasons: 'it adds tax', evidence: [{ repo: 'api', file: 'a.txt', line: 1 }] }));
  await seatHandlers(env.engine, env.repo).done!(env.seat, { summary: 'met' });
  await env.engine.idle();
  expect(env.repo.seatsForTicket('S-1').map(s => [s.try, s.outcome])).toEqual([[1, 'done']]);
  expect(env.repo.runsFor('S-1')[0]).toMatchObject({ state: 'passed', proof: 'judged' });
});

test('a judge whose budget ask is rejected ends with the pause', async () => {
  const env = await seatAt('claude', 'judge');
  env.repo.updateSeat(env.seat.id, { tokens: env.repo.getTicket('S-1')!.config!.limits.tokensPerTicket });
  await env.engine.checkBudget('S-1');
  await answer(env.engine, env.repo, 'S-1', 'reject');
  expect(env.repo.getTicket('S-1')!.state).toBe('paused');
  expect(env.repo.getSeat(env.seat.id)).toMatchObject({ state: 'ended', outcome: 'cancelled' });
});

test('an agent not started as drover started it ends its seat failed', async () => {
  const env = await seatAt();
  expect(message(await env.decideOn('Read', { file_path: `${env.api}/a.txt` }, { permission_mode: 'default' }))).toContain('its permission mode is not dontAsk');
  await env.engine.idle();
  expect(env.repo.getSeat(env.seat.id)).toMatchObject({ state: 'ended', outcome: 'failed', paneId: null });
  expect((await env.herdr.snapshot()).map(p => p.paneId)).not.toContain(env.seat.paneId);
});

test('a call whose working directory is a worktree fails the seat: its agent did not start in its own directory', async () => {
  const env = await seatAt();
  expect(message(await env.decideOn('Read', { file_path: `${env.api}/a.txt` }, { cwd: env.api })))
    .toBe('drover: the agent did not start in its seat directory: check your shell start files for a cd. The action is denied.');
  await env.engine.idle();
  expect(env.repo.getSeat(env.seat.id)).toMatchObject({ state: 'ended', outcome: 'failed' });
  expect(env.repo.logFor('S-1').find(e => e.action === 'seat.end')!.reason).toBe('reviewer skeptic: failed: the agent did not start in its seat directory: check your shell start files for a cd');
});

test('a call from an agent outside drover\'s home, or one that cannot be read, is denied', async () => {
  const env = await seatAt();
  expect(message(await decideSeat(env.deps, env.seat, { agent: 'codex', payload: { tool_name: 'Read' } }))).toBe('drover: the tool call could not be read; the action is denied.');
  expect(message(await env.decideOn('Read', { file_path: `${env.api}/a.txt` }, { transcript_path: '/Users/x/.claude/projects/p/s.jsonl' }))).toContain('not running in drover\'s own configuration directory');
});

test('the transcript path is stored on the seat, so its tokens are read', async () => {
  const env = await seatAt();
  const projects = join(realpathSync(stateDir()), 'claude-home/projects/x');
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, 's1.jsonl'), '');
  const read = { file_path: `${env.api}/a.txt` };
  expect(await env.decideOn('Read', read)).toEqual({ decision: 'allow' });
  expect(env.repo.getSeat(env.seat.id)!.transcript).toBeNull();
  expect(env.repo.logFor('S-1').filter(e => e.action === 'usage.unknown')).toMatchObject([{ reason: expect.stringMatching(new RegExp(`^seat ${env.seat.id}: `)) }]);
  expect(await env.decideOn('Read', read, { transcript_path: join(projects, 's1.jsonl'), session_id: 's1' })).toEqual({ decision: 'allow' });
  expect(env.repo.getSeat(env.seat.id)!.transcript).toBe(join(projects, 's1.jsonl'));
});

test('a seat\'s policy is its own directory, read_code and its own command', async () => {
  const env = await seatAt();
  const ticket = env.repo.getTicket('S-1')!;
  const policy = seatPolicy(env.repo, ticket, env.seat);
  expect(policy).toMatchObject({
    agent: 'claude', can: ['read_code'], cli: env.cli, cwd: seatDir('S-1', env.seat.id), runDir: seatDir('S-1', env.seat.id), ticketDir: ticketDir('S-1'),
    fence: {}, askFirst: {}, approved: [], grants: [], overBudget: false,
  });
  expect(evaluate(policy, { kind: 'write', path: join(env.api, 'a.txt') })).toMatchObject({ decision: 'deny', reason: 'power' });
  env.repo.updateTicket('S-1', { config: { ...ticket.config!, personas: { ...ticket.config!.personas, skeptic: { ...ticket.config!.personas.skeptic!, can: ['read_code', 'edit_code'] } } } });
  expect(seatPolicy(env.repo, env.repo.getTicket('S-1')!, env.seat).can).toEqual(['read_code']); // whatever its persona says
});

// EN-F6.4: a seat's first judged call reads its session record as a run's does: one that names a hook or an MCP server that is not drover's ends it failed.
test('a seat whose record names a foreign hook is denied and ends failed, with what was found in the log', async () => {
  const env = await seatAt();
  const projects = join(realpathSync(stateDir()), 'claude-home/projects/x');
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, 's1.jsonl'), `${JSON.stringify({ type: 'attachment', attachment: { type: 'hook_success', hookEvent: 'SessionStart', command: '/usr/bin/node /h/plugins/synced/x/hook.js' } })}\n`);
  const d = await env.decideOn('Read', { file_path: `${env.api}/a.txt` }, { transcript_path: join(projects, 's1.jsonl'), session_id: 's1' });
  await env.engine.idle();
  expect(d).toEqual({ decision: 'deny', message: 'drover: foreign extension loaded. The action is denied.' });
  expect(env.repo.getSeat(env.seat.id)).toMatchObject({ state: 'ended', outcome: 'failed', transcript: null });
  expect(env.repo.logFor('S-1').find(e => e.action === 'hook.deny' && e.source === 'extension')!.reason).toContain('foreign extension loaded: the hook /usr/bin/node /h/plugins/synced/x/hook.js');
});
