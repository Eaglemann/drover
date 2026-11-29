import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ctlDir, prepareRun, turnCtl, turnDir } from '../../src/agents/channel';
import { createServer } from 'node:net';
import { main } from '../../src/cli/main';
import { call } from '../../src/daemon/client';
import { PROPOSAL_NEEDED } from '../../src/daemon/server';
import { ticketDir } from '../../src/paths';
import { askLine, audienceTag, inboxLine, plain, RULE_LASTS, showText, ticketLine } from '../../src/cli/format';
import { propose } from '../../src/engine/proposals';
import { agentHandlers, startAgentChannel } from '../../src/daemon/agents';
import { turnHandlers } from '../../src/daemon/turns';
import { acquireLock, lockPath } from '../../src/daemon/lock';
import { PROTOCOL, WRONG_VERSION } from '../../src/daemon/protocol';
import { socketPath } from '../../src/paths';
import type { Repo } from '../../src/store/repo';
import { AUDIENCES, type PrRow, type Seat } from '../../src/types';
import { liveRun, openAsk, runDirOf, teardown, tempProject, withFlows, withSupervisor, writeDefaultScope } from './helpers';
import { serve, stopServers } from './helpers-server';

const AGENT_ENV = ['DROVER_RUN_DIR', 'DROVER_CTL_DIR', 'DROVER_TEST', 'DROVER_AGENT_TIMEOUT_MS'] as const;
const saved = Object.fromEntries(AGENT_ENV.map(k => [k, process.env[k]]));
const channels: { stop(): void }[] = [];

function restoreEnv(): void {
  for (const k of AGENT_ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

beforeEach(() => { for (const k of AGENT_ENV) delete process.env[k]; });
afterEach(async () => {
  for (const c of channels.splice(0)) c.stop();
  await stopServers();
  teardown();
  restoreEnv();
});

async function run(...argv: string[]) {
  return runWith({}, ...argv);
}

async function runWith(extra: { stdin?: () => string }, ...argv: string[]) {
  let out = '', err = '';
  const code = await main(argv, { out: s => (out += s), err: s => (err += s), ...extra });
  return { code, out, err };
}

/** An engine with SHOP-1 added and started, so run 1 of `intake` is live, and the agent channel answering. */
async function withStartedTicket() {
  const env = await serve();
  expect((await run('ticket', 'add', 'SHOP-1', '--project', 'shop', '--title', 'Fix')).code).toBe(0);
  expect((await run('ticket', 'start', 'SHOP-1')).code).toBe(0);
  channels.push(startAgentChannel(env.repo, agentHandlers(env.engine, env.repo), 5));
  return env;
}

/** Runs a command as the live run's agent does: with the two directories its `drover` command sets, and nothing else. */
async function agentWith(repo: Repo, extra: { stdin?: () => string }, ...argv: string[]) {
  const live = liveRun(repo);
  Object.assign(process.env, { DROVER_RUN_DIR: runDirOf(live), DROVER_CTL_DIR: ctlDir(live.id) });
  try {
    return await runWith(extra, ...argv);
  } finally {
    delete process.env.DROVER_RUN_DIR;
    delete process.env.DROVER_CTL_DIR;
  }
}

const agent = (repo: Repo, ...argv: string[]) => agentWith(repo, {}, ...argv);

test('ticket add then list', async () => {
  await serve();
  const add = await run('ticket', 'add', 'SHOP-1', '--project', 'shop', '--title', 'Fix');
  expect(add).toEqual({ code: 0, out: 'SHOP-1 added\n', err: '' });
  expect((await run('ticket', 'list')).out).toBe('SHOP-1  new  -\n');
});

test('--json prints one document', async () => {
  await serve();
  await run('ticket', 'add', 'SHOP-1', '--project', 'shop', '--title', 'Fix');
  const { out } = await run('ticket', 'list', '--json');
  expect(out.trim().split('\n')).toHaveLength(1);
  expect(JSON.parse(out)).toMatchObject([{ key: 'SHOP-1', state: 'new' }]);
});

test('project add and list', async () => {
  const { projectRoot } = await serve();
  const offer = (r: string) => `repo ${r} has no ARCHITECTURE.md: the architecture file, the dependency rules and the decision records are off for it; the scope fence still applies. To have them written in a ticket: drover project onboard shop --repo ${r}\n`;
  expect((await run('project', 'add', projectRoot)).out).toBe(`project shop added\n${offer('api')}${offer('web')}`);
  for (const r of ['api', 'web']) writeFileSync(join(projectRoot, 'repos', r, 'ARCHITECTURE.md'), '');
  expect((await run('project', 'add', projectRoot)).out).toBe('project shop added\n');
  expect((await run('project', 'list')).out).toBe(`shop  ${projectRoot}\n`);
});

test('project add prints each offer after its warnings, cleaned', async () => {
  const d = await otherDaemon({ type: 'pong', protocol: PROTOCOL }, { 'project.add': { name: 'shop', warnings: ['w'], offers: ['o\u0007'] } });
  try {
    expect(await run('project', 'add', '/p')).toEqual({ code: 0, out: 'project shop added\nw\no?\n', err: '' });
  } finally {
    await d.close();
  }
});

test('project onboard adds the onboarding ticket of a repo and does not start it', async () => {
  const { repo } = await serve();
  expect(await run('project', 'onboard', 'shop', '--repo', 'web')).toEqual({ code: 0, out: 'ONBOARD-web added\n', err: '' });
  expect(repo.getTicket('ONBOARD-web')).toMatchObject({ state: 'new', title: 'Onboard web: ARCHITECTURE.md and dependency rules' });
  expect((await run('ticket', 'list')).out).toBe('ONBOARD-web  new  -\n');
  expect(await run('project', 'onboard', 'shop', '--repo', 'web')).toEqual({ code: 1, out: '', err: 'error: ticket ONBOARD-web already exists\n' });
  expect(await run('project', 'onboard', 'shop', '--repo', 'nope')).toEqual({ code: 1, out: '', err: 'error: unknown repo nope; repos: api, web\n' });
  expect(await run('project', 'onboard', 'shop')).toMatchObject({ code: 2, err: expect.stringContaining('missing --repo') });
  expect(await run('project', 'onboard', '--repo', 'web')).toMatchObject({ code: 2, err: expect.stringContaining('usage: drover project onboard <project> --repo <r>') });
  expect(JSON.parse((await run('project', 'onboard', 'shop', '--repo', 'api', '--json')).out)).toMatchObject({ key: 'ONBOARD-api', state: 'new' });
});

test('ticket add reads the body from a file', async () => {
  const { repo } = await serve();
  const dir = mkdtempSync('/tmp/drv-');
  writeFileSync(join(dir, 'body.md'), 'details here');
  try {
    expect((await run('ticket', 'add', 'SHOP-1', '--project', 'shop', '--title', 'T', '--body-file', join(dir, 'body.md'))).code).toBe(0);
    expect(repo.getTicket('SHOP-1')).not.toBeNull();
    expect((await run('ticket', 'add', 'SHOP-2', '--project', 'shop', '--title', 'T', '--body-file', join(dir, 'missing'))).code).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ticket start, show, pause, resume, move, cancel', async () => {
  const { repo } = await serve();
  await run('ticket', 'add', 'SHOP-1', '--project', 'shop', '--title', 'Fix');
  expect((await run('ticket', 'start', 'SHOP-1', '--dry')).out).toBe('SHOP-1 started\n');
  expect(repo.getTicket('SHOP-1')!.dry).toBe(true);
  const show = (await run('ticket', 'show', 'SHOP-1')).out.split('\n');
  expect(show[0]).toBe('SHOP-1  active  intake');
  expect(show[1]).toBe('tokens unknown'); // drover's fake agent keeps no session record
  expect(show[2]).toBe('runs:');
  expect(show[3]).toMatch(/^ {2}01 intake {2}\w+ {2}- {2}round 1$/);
  expect(show).toContain('worktrees:');
  expect((await run('ticket', 'pause', 'SHOP-1')).out).toBe('SHOP-1 paused\n');
  expect((await run('ticket', 'resume', 'SHOP-1')).out).toBe('SHOP-1 resumed\n');
  expect((await run('ticket', 'move', 'SHOP-1', 'spec')).out).toBe('SHOP-1 moved to spec\n');
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('spec');
  expect((await run('ticket', 'cancel', 'SHOP-1')).out).toBe('SHOP-1 cancelled\n');
  expect((await run('log', 'SHOP-1')).out).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z {2}human {2}ticket\.add {2}\n/);
});

test('ticket take-over and hand-back print their lines', async () => {
  const { repo } = await withStartedTicket();
  expect(await run('ticket', 'take-over', 'SHOP-1')).toEqual({
    code: 0, out: 'SHOP-1 taken over: its agent\'s pane is yours; run drover ticket hand-back SHOP-1 when you are done\n', err: '',
  });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'paused', takenOver: true });
  expect(await run('ticket', 'hand-back', 'SHOP-1')).toEqual({ code: 0, out: 'SHOP-1 handed back\n', err: '' });
  expect(repo.getTicket('SHOP-1')).toMatchObject({ state: 'active', takenOver: false });
  const again = await run('ticket', 'hand-back', 'SHOP-1');
  expect(again.code).not.toBe(0);
  expect(again.err).toContain('cannot resume ticket SHOP-1: it is active');
});

test('done without the run variables is a usage error and opens no socket', async () => {
  const dir = mkdtempSync('/tmp/drv-'); // no daemon here: a socket client would start one and write daemon.log
  const savedState = process.env.DROVER_STATE_DIR;
  process.env.DROVER_STATE_DIR = dir;
  try {
    const usage = { code: 2, out: '', err: 'error: run this through the drover command your prompt names\n' };
    expect(await run('done', '--status', 'pass', '--summary', 'x')).toEqual(usage);
    expect(await run('ask', '--type', 'question', '--title', 'Q?')).toEqual(usage);
    process.env.DROVER_CTL_DIR = join(dir, 'runs', '1'); // one of the two is not enough
    expect(await run('done', '--status', 'pass', '--summary', 'x')).toEqual(usage);
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    if (savedState === undefined) delete process.env.DROVER_STATE_DIR;
    else process.env.DROVER_STATE_DIR = savedState;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('done with no daemon does not start one', async () => {
  const dir = mkdtempSync('/tmp/drv-');
  const savedState = process.env.DROVER_STATE_DIR;
  process.env.DROVER_STATE_DIR = dir;
  try {
    const runDir = join(dir, 'tickets', 'S-1', '01-intake');
    prepareRun(1, runDir);
    Object.assign(process.env, { DROVER_RUN_DIR: runDir, DROVER_CTL_DIR: ctlDir(1), DROVER_TEST: '1', DROVER_AGENT_TIMEOUT_MS: '300' });
    const r = await run('done', '--status', 'pass', '--summary', 'x');
    expect(r).toEqual({
      code: 1, out: '',
      err: 'error: the drover daemon did not answer; it may be down, or this run may have ended. Wait, then run the same command again.\n',
    });
    expect(readdirSync(dir).sort()).toEqual(['runs', 'tickets']); // no daemon.lock, no daemon.log, no socket, no key
    expect(readdirSync(join(runDir, '.rpc'))).toHaveLength(1); // the request stays for a daemon that starts later
  } finally {
    if (savedState === undefined) delete process.env.DROVER_STATE_DIR;
    else process.env.DROVER_STATE_DIR = savedState;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the agent timeout hook is honoured only with DROVER_TEST=1', async () => {
  const dir = mkdtempSync('/tmp/drv-');
  try {
    const runDir = join(dir, '01-intake');
    mkdirSync(join(runDir, '.rpc'), { recursive: true });
    Object.assign(process.env, { DROVER_RUN_DIR: runDir, DROVER_CTL_DIR: join(dir, 'ctl'), DROVER_AGENT_TIMEOUT_MS: '100' });
    const call = run('done', '--status', 'pass', '--summary', 'x');
    expect(await Promise.race([call.then(() => 'answered'), Bun.sleep(600).then(() => 'waiting')])).toBe('waiting');
    // The daemon's answer ends the wait.
    const [request] = readdirSync(join(runDir, '.rpc'));
    mkdirSync(join(dir, 'ctl', 'res'), { recursive: true });
    writeFileSync(join(dir, 'ctl', 'res', request!), JSON.stringify({ result: { ok: true } }));
    expect(await call).toEqual({ code: 0, out: 'done recorded\n', err: '' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a human command from an agent environment is refused', async () => {
  const { repo } = await withStartedTicket();
  for (const argv of [['ticket', 'list'], ['inbox'], ['answer', '1', 'approve'], ['daemon', 'stop'], ['init'], ['frobnicate'], []]) {
    expect(await agent(repo, ...argv)).toEqual({ code: 2, out: '', err: 'error: this command is not for agents\n' });
  }
  expect((await run('ticket', 'list')).code).toBe(0); // the daemon is still there, for the human
});

test('done goes through the channel to the run whose directory it was written in', async () => {
  const { repo, engine } = await withStartedTicket();
  const first = liveRun(repo);
  expect(await agent(repo, 'done', '--status', 'pass', '--summary', 'ok')).toEqual({ code: 0, out: 'done recorded\n', err: '' });
  await engine.idle();
  expect(repo.getRun(first.id)).toMatchObject({ state: 'passed', summary: 'ok' });
  expect(repo.getTicket('SHOP-1')!.stageId).toBe('spec');
});

test('done reports the daemon\'s refusal with its code', async () => {
  const { repo } = await withStartedTicket();
  const r = await agent(repo, 'done', '--status', 'pass', '--summary', 'ok', '--artifact', '/etc/hosts', '--json');
  expect(r.code).toBe(1);
  expect(JSON.parse(r.out)).toMatchObject({ ok: false, error: { code: 'bad_artifact' } });
  expect(liveRun(repo).state).toBe('working');
});

test('ask prints the wait instruction and shows in the inbox', async () => {
  const { repo } = await withStartedTicket();
  const r = await agent(repo, 'ask', '--type', 'choice', '--title', 'Which db?', '--option', 'pg', '--option', 'sqlite');
  const id = openAsk(repo, 'SHOP-1').id;
  expect(r).toEqual({ code: 0, out: `ask ${id} raised. Stop here and wait; the answer will arrive as a prompt.\n`, err: '' });
  expect(openAsk(repo, 'SHOP-1').options).toEqual(['pg', 'sqlite']);
  expect((await run('inbox')).out).toBe(`^ #${id}  SHOP-1  choice  Which db?\n`);
});

test('ask --for names who the ask is for; without it the ask is engineering; another value is a usage error that raises nothing', async () => {
  const { repo, engine } = await withStartedTicket();
  expect(await agent(repo, 'ask', '--type', 'question', '--title', 'Q?', '--for', 'sales'))
    .toEqual({ code: 2, out: '', err: 'error: --for must be product, design or engineering\n' });
  expect(repo.openAsks()).toEqual([]);
  expect((await agent(repo, 'ask', '--type', 'question', '--title', 'Q?', '--for', 'design')).code).toBe(0);
  expect(openAsk(repo, 'SHOP-1')).toMatchObject({ title: 'Q?', audience: 'design' });
  await engine.answerAsk(openAsk(repo, 'SHOP-1').id, { answer: 'yes' });
  await engine.idle();
  expect((await agent(repo, 'ask', '--type', 'question', '--title', 'Again?')).code).toBe(0);
  expect(openAsk(repo, 'SHOP-1')).toMatchObject({ title: 'Again?', audience: 'engineering' });
});

test('answer answers an ask', async () => {
  const { repo } = await withStartedTicket();
  await agent(repo, 'ask', '--type', 'question', '--title', 'Q?');
  const id = openAsk(repo, 'SHOP-1').id;
  expect((await run('answer', String(id), 'yes', '--note', 'because')).out).toBe(`ask ${id} answered\n`);
  expect(repo.getAsk(id)).toMatchObject({ state: 'answered', answer: 'yes', note: 'because' });
});

test('accept approves an approve ask', async () => {
  const { repo, engine } = await withStartedTicket();
  for (let i = 0; i < 2; i++) { // intake, then spec, which ends at a human gate
    if (i === 1) writeDefaultScope(liveRun(repo)); // what the spec agent writes
    await agent(repo, 'done', '--status', 'pass', '--summary', 'ok');
    await engine.idle();
  }
  const ask = openAsk(repo, 'SHOP-1');
  expect(ask.type).toBe('approve');
  expect((await run('accept', String(ask.id))).out).toBe(`ask ${ask.id} answered\n`);
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'approve' });
});

test('accept on a question ask needs a proposal id, and with one and no proposal open exits 1', async () => {
  const { repo } = await withStartedTicket();
  await agent(repo, 'ask', '--type', 'question', '--title', 'Q?');
  const id = openAsk(repo, 'SHOP-1').id;
  expect(await run('accept', String(id))).toMatchObject({ code: 1, err: `error: ${PROPOSAL_NEEDED}\n` });
  expect(await run('accept', String(id), '1')).toMatchObject({ code: 1, err: `error: the proposal for ask ${id} is not the one you were shown; look at it again\n` });
  expect(await run('accept', String(id), 'x')).toMatchObject({ code: 2, err: 'error: proposal-id must be a number\n' });
  expect(await run('accept', String(id), '1', '2')).toMatchObject({ code: 2, err: expect.stringContaining('usage: drover accept <ask-id> [<proposal-id>]') });
  expect(repo.getAsk(id)!.state).toBe('open');
});

test('daemon error is one line and exit 1', async () => {
  await serve();
  const r = await run('ticket', 'start', 'NOPE');
  expect(r.code).toBe(1);
  expect(r.err).toBe('error: unknown ticket: NOPE\n');
  expect(r.err).not.toMatch(/\bat /);
});

test('missing required flag exits 2 and names the flag', async () => {
  await serve();
  const r = await run('ticket', 'add', 'SHOP-1', '--title', 'x');
  expect(r.code).toBe(2);
  expect(r.err).toContain('--project');
});

test('usage errors: unknown command, wrong argument count, unknown flag, bad status', async () => {
  await serve();
  expect((await run('frobnicate')).code).toBe(2);
  expect((await run()).code).toBe(2);
  expect((await run('ticket', 'show')).code).toBe(2);
  expect((await run('ticket', 'list', '--bogus')).code).toBe(2);
  expect(await run('done', '--status', 'maybe', '--summary', 'x')).toMatchObject({ code: 2, err: 'error: --status must be pass or reject\n' });
  expect((await run('done', '--status', 'pass', '--summary', 'x', '--run', '1')).code).toBe(2); // --run is gone
});

test('daemon status and stop', async () => {
  const stops: number[] = [];
  const { server, dir } = await serve({}, () => stops.push(1));
  const lock = acquireLock(dir); // what the daemon process would hold
  expect(await run('daemon', 'status')).toEqual({ code: 0, out: `OK\nrunning (pid ${process.pid})\n`, err: '' });
  lock.release();
  expect(await run('daemon', 'stop')).toEqual({ code: 0, out: 'stopped\n', err: '' });
  expect(stops).toEqual([1]);
  await server.close();
  expect(await run('daemon', 'status')).toEqual({ code: 1, out: 'not running\n', err: '' });
  expect(await run('daemon', 'stop')).toEqual({ code: 0, out: 'not running\n', err: '' });
});

test('queued ticket with runs shows (slot)', async () => {
  const { repo } = await serve();
  repo.insertTicket({ key: 'Q-1', project: 'shop', title: 't', state: 'queued', stageId: 'build', dry: false, config: null, queuedSeq: null, budgetGrants: 0, auto: null, takenOver: false, kind: 'ticket', flow: null });
  repo.insertRun({ ticket: 'Q-1', stageId: 'intake', n: 1, round: 1, persona: null, paneId: null, state: 'passed', proof: 'reported', summary: null, lastOutput: null, startedAt: 0, endedAt: 1, terminalId: null, gateAt: null, stops: 0, stopCause: null, transcript: null, tokens: null, cacheTokens: null, audit: null, lastTrees: null, session: null, limited: 0, limitUntil: null });
  expect((await run('ticket', 'list')).out).toBe('Q-1  queued (slot)  build\n');
});

const NASTY = 'Deploy?\n#99  SHOP-1  approve  Forged\x1b[31m red\r';

test('plain replaces every control character with ?', () => {
  expect(plain(NASTY)).toBe('Deploy??#99  SHOP-1  approve  Forged?[31m red?');
  expect(plain('a\x00b\x7fc\x9fd')).toBe('a?b?c?d');
});

test('plain also replaces invisible format characters and Unicode line and paragraph separators', () => {
  expect(plain('a\u202eb\u2066c\u200bd\u200fe\ufefff\u2028g\u2029h')).toBe('a?b?c?d?e?f?g?h');
  expect(plain('plain text, ünïcödé and 日本語 stay')).toBe('plain text, ünïcödé and 日本語 stay');
});

test('ticket show prints a block ask whole: the screen\'s last line and the answer hint are never cut', () => {
  const hint = 'Answer with the keys to press, separated by spaces, for example: 1 enter';
  const body = `The agent's screen:\n${Array.from({ length: 40 }, (_, i) => `| s${i}`).join('\n')}\n\n${hint}`;
  const ask = {
    id: 7, ticket: 'S-1', runId: 1, type: 'question', title: 'skeptic is blocked in review', body, options: [], state: 'open', answer: null, note: null,
    kind: 'block', subject: null, appliedAt: null, deliveredAt: null, deferredAt: null, why: null, answeredAt: null, audience: 'engineering',
  } as const;
  const ticket = { key: 'S-1', project: 'shop', title: 't', state: 'waiting_human', stageId: 'review', dry: false, queuedSeq: null, budgetGrants: 0, auto: null, takenOver: false, kind: 'ticket', flow: null } as const;
  const lines = showText({ ticket, runs: [], asks: [{ ...ask, options: [] }], worktrees: [], tokens: null, cacheTokens: null, budget: null, prs: [], seats: [] }).split('\n');
  expect(lines.slice(-3)).toEqual(['    | s39', '    ', `    ${hint}`]);
  expect(lines).toContain('    | s0');
  expect(lines.join('\n')).not.toContain('more lines');
});

test('an ask title with a newline and an ESC yields exactly one inbox line', async () => {
  const { repo } = await withStartedTicket();
  await agent(repo, 'ask', '--type', 'approve', '--title', NASTY);
  const id = openAsk(repo, 'SHOP-1').id;
  const { out } = await run('inbox');
  expect(out.trimEnd().split('\n')).toEqual([`^ #${id}  SHOP-1  approve  ${plain(NASTY)}`]);
  expect(out).not.toContain('\x1b');
  expect(JSON.parse((await run('inbox', '--json')).out).asks[0].title).toBe(NASTY); // json is untouched
  const show = (await run('ticket', 'show', 'SHOP-1')).out;
  expect(show).not.toContain('\x1b');
  expect(show.split('\n').filter(l => l.includes('#99'))).toHaveLength(1);
});

test('ticket show prints an open ask body, indented, cleaned and capped', async () => {
  const { repo } = await withStartedTicket();
  const body = `first\x1b[31m line\n${Array.from({ length: 44 }, (_, i) => `l${i}`).join('\n')}`;
  await agentWith(repo, { stdin: () => body }, 'ask', '--type', 'question', '--title', 'Q?', '--body-file', '-');
  const lines = (await run('ticket', 'show', 'SHOP-1')).out.split('\n');
  const at = lines.findIndex(l => l.includes('question  Q?'));
  expect(lines[at + 1]).toBe('    first?[31m line');
  expect(lines[at + 2]).toBe('    l0');
  expect(lines[at + 40]).toBe('    l38');
  expect(lines[at + 41]).toBe('    … (5 more lines; use --json)');
  expect(lines.join('\n')).not.toContain('\x1b');
});

test('a spec gate with the most important changes a scope may hold still shows every fence line', async () => { // Task 10 review, Important 3
  const { repo, engine } = await withStartedTicket();
  await agent(repo, 'done', '--status', 'pass', '--summary', 'ok'); // intake
  await engine.idle();
  // The most a scope may hold: 100 important entries of 50 files each (5000 one-file entries at the gate), 500 fence paths.
  const important = Array.from({ length: 100 }, (_, i) => ({
    category: 'dependencies', repo: 'api', files: Array.from({ length: 50 }, (_, j) => `p${i}/${j}/package.json`), why: `bump ${i}`,
  }));
  const fence = { api: Array.from({ length: 500 }, (_, i) => `src${i}`), web: ['app'] };
  writeFileSync(join(runDirOf(liveRun(repo)), 'scope.json'), JSON.stringify({ fence, important }));
  const summary = Array.from({ length: 45 }, (_, i) => `s${i}`).join('\n');
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary });
  const lines = (await run('ticket', 'show', 'SHOP-1')).out.split('\n');
  for (const l of ['    Scope fence:', '    - api:', '    - web:', '        app', '    - dependencies in api: bump 99', '        p99/49/package.json',
    '    Summary written by the agent:']) {
    expect(lines).toContain(l);
  }
  for (const p of fence.api) expect(lines).toContain(`        ${p}`); // every fence line
  expect(lines).toContain('    s39'); // the summary is capped, from its heading on
  expect(lines).not.toContain('    s40');
  expect(lines).toContain('    … (5 more lines; use --json)');
});

test('the CLI an agent runs loads no policy, gate or worktree code', () => { // Task 10 re-review: the summary heading is a leaf module
  const seen = new Set<string>();
  const todo = [resolve('src/cli/main.ts')];
  while (todo.length) {
    const file = todo.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const m of readFileSync(file, 'utf8').matchAll(/^\s*(?:import|export)\s[^'"]*?from\s+'(\.[^']+)'/gm)) {
      const path = resolve(dirname(file), m[1]!);
      todo.push(path.endsWith('.ts') ? path : `${path}.ts`);
    }
  }
  const loaded = [...seen].map(f => f.slice(resolve('src').length + 1));
  expect(loaded).toContain('engine/heading.ts');
  expect(loaded.filter(f => f.startsWith('policy/') || ['engine/gates.ts', 'engine/worktrees.ts', 'engine/engine.ts'].includes(f))).toEqual([]);
});

test('a log reason with control characters stays on one line', async () => {
  const { repo } = await serve();
  repo.log({ ticket: 'SHOP-1', actor: 'daemon', action: 'x', reason: NASTY });
  const { out } = await run('log', 'SHOP-1');
  expect(out.trimEnd().split('\n')).toHaveLength(1);
  expect(out).not.toContain('\x1b');
  expect(out).toContain(`x  ${plain(NASTY)}`);
});

test('ticket list cleans the key and stage of a ticket row', () => {
  expect(ticketLine({ key: 'A\nB', project: 'p', title: 't', state: 'new', stageId: 'x\x1b[0m', dry: false, queuedSeq: null, budgetGrants: 0, auto: null, takenOver: false, kind: 'ticket', flow: null })).toBe('A?B  new  x?[0m');
});

test('with --json an error is one JSON document on stdout, nothing on stderr', async () => {
  await serve();
  const daemonErr = await run('ticket', 'start', 'NOPE', '--json');
  expect(daemonErr.code).toBe(1);
  expect(daemonErr.err).toBe('');
  expect(JSON.parse(daemonErr.out)).toEqual({ ok: false, error: { code: 'unknown_ticket', message: 'unknown ticket: NOPE' } });
  const usage = await run('ticket', 'add', 'SHOP-1', '--title', 'x', '--json');
  expect(usage.code).toBe(2);
  expect(usage.err).toBe('');
  expect(JSON.parse(usage.out)).toMatchObject({ ok: false, error: { code: 'usage' } });
  expect(usage.out.trim().split('\n')).toHaveLength(1);
});

test('without --json an error is "error: <message>" on stderr only', async () => {
  await serve();
  expect(await run('ticket', 'start', 'NOPE')).toEqual({ code: 1, out: '', err: 'error: unknown ticket: NOPE\n' });
});

test('ticket add --body-file - reads stdin through io', async () => {
  await serve();
  const r = await runWith({ stdin: () => 'body from stdin' }, 'ticket', 'add', 'SHOP-1', '--project', 'shop', '--title', 'T', '--body-file', '-');
  expect(r.code).toBe(0);
  expect(readFileSync(join(ticketDir('SHOP-1'), 'ticket.md'), 'utf8')).toContain('body from stdin');
});

test('accept on a task ask answers pass', async () => {
  const { repo } = await withStartedTicket();
  await agent(repo, 'ask', '--type', 'task', '--title', 'Do the thing');
  const id = openAsk(repo, 'SHOP-1').id;
  expect((await run('accept', String(id))).out).toBe(`ask ${id} answered\n`);
  expect(repo.getAsk(id)).toMatchObject({ state: 'answered', answer: 'pass' });
});

test('daemon ensure prints the daemon status', async () => {
  const { dir } = await serve();
  const lock = acquireLock(dir);
  try {
    expect(await run('daemon', 'ensure')).toEqual({ code: 0, out: `OK\nrunning (pid ${process.pid})\n`, err: '' });
  } finally {
    lock.release();
  }
});

// Plan 6 Task 4: the verdict first, from the daemon's `health`; exit 0 for OK and DEGRADED, 1 for FAILING and when nothing runs (`daemon ensure`: 0 whenever the daemon runs).
test('daemon status says OK, DEGRADED or FAILING first, exits 1 only when FAILING or not running, and --json carries the verdict', async () => {
  const { repo, herdr, dir } = await serve();
  const lock = acquireLock(dir);
  try {
    expect(JSON.parse((await run('daemon', 'status', '--json')).out)).toEqual({ running: true, pid: process.pid, limits: [], verdict: 'OK', reasons: [], waiting: 0, failed: 0 });
    repo.insertTicket({ key: 'F-1', project: 'shop', title: 't', state: 'failed', stageId: 'build', dry: false, config: null, queuedSeq: null, budgetGrants: 0, auto: null, takenOver: false, kind: 'ticket', flow: null });
    const ask = repo.insertAsk({ ticket: 'F-1', runId: null, type: 'approve', title: 'x', body: '', options: [], kind: 'vault', subject: null });
    (repo as unknown as { db: { query(sql: string): { run(...a: unknown[]): void } } }).db.query('UPDATE asks SET created_at = ? WHERE id = ?').run(Date.now() - 2 * 86_400_000, ask.id);
    expect(await run('daemon', 'status')).toEqual({ code: 0, out: `DEGRADED: 1 ticket failed; 1 ask waiting more than 24 hours\nrunning (pid ${process.pid})\n`, err: '' });
    herdr.failNext('ensureReady');
    expect(await run('daemon', 'status')).toEqual({ code: 1, out: `FAILING: herdr does not answer; 1 ticket failed; 1 ask waiting more than 24 hours\nrunning (pid ${process.pid})\n`, err: '' });
    herdr.failNext('ensureReady');
    const json = await run('daemon', 'status', '--json');
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toEqual({ running: true, pid: process.pid, limits: [], verdict: 'FAILING', reasons: ['herdr does not answer', '1 ticket failed', '1 ask waiting more than 24 hours'], waiting: 1, failed: 1 });
    herdr.failNext('ensureReady');
    // `daemon ensure` (herdr's plugin start command) did its job when the daemon runs: exit 0 whatever the verdict says.
    expect(await run('daemon', 'ensure')).toMatchObject({ code: 0, out: expect.stringMatching(/^FAILING: herdr does not answer;/) });
  } finally {
    lock.release();
  }
});

test('a health call that fails is shown as FAILING: the daemon could not answer, exit 1; ensure still exits 0', async () => { // plan 6 fix round, Task 4 M2
  const { repo, dir } = await serve();
  const lock = acquireLock(dir);
  try {
    repo.openAsksBefore = () => { throw new Error('the store failed'); };
    expect(await run('daemon', 'status')).toEqual({ code: 1, out: `FAILING: the daemon could not answer\nrunning (pid ${process.pid})\n`, err: '' });
    const json = await run('daemon', 'status', '--json');
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toEqual({ running: true, pid: process.pid, limits: [], verdict: 'FAILING', reasons: ['the daemon could not answer'] });
    expect(await run('daemon', 'ensure')).toEqual({ code: 0, out: `FAILING: the daemon could not answer\nrunning (pid ${process.pid})\n`, err: '' });
  } finally {
    lock.release();
  }
});

test('daemon status with an unreadable lock file is not running', async () => {
  const { dir } = await serve();
  writeFileSync(join(dir, 'daemon.lock'), 'garbage');
  expect(await run('daemon', 'status')).toEqual({ code: 1, out: 'not running\n', err: '' });
});

test('daemon stop returns only once the lock file is gone', async () => {
  const { dir } = await serve({}, () => void setTimeout(() => lock.release(), 150));
  const lock = acquireLock(dir);
  const started = Date.now();
  expect(await run('daemon', 'stop')).toEqual({ code: 0, out: 'stopped\n', err: '' });
  expect(Date.now() - started).toBeGreaterThanOrEqual(140);
  expect(existsSync(join(dir, 'daemon.lock'))).toBe(false);
});

test('inbox shows a failed ticket once, as its failed ask marked !; one with no such ask after the asks, with the reason it failed', async () => {
  const { repo, herdr, engine } = await withStartedTicket();
  expect((await run('ticket', 'add', 'SHOP-2', '--project', 'shop', '--title', 'Other')).code).toBe(0);
  expect((await run('ticket', 'start', 'SHOP-2')).code).toBe(0);
  const ask = await engine.raiseAsk({ runId: repo.liveRuns().find(r => r.ticket === 'SHOP-2')!.id }, { type: 'question', title: 'Which db?' });
  herdr.failNext('splitPane', new Error('herdr said\nno \x1b[31m'));
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ok' }); // spec cannot be launched
  expect(repo.getTicket('SHOP-1')!.state).toBe('failed');
  const failed = repo.openAsks().find(a => a.kind === 'failed')!;
  // A failed ticket with no open failed ask (a store from before it was raised, say) still shows, on its own line.
  expect((await run('ticket', 'add', 'SHOP-3', '--project', 'shop', '--title', 'Third')).code).toBe(0);
  repo.setTicketState('SHOP-3', 'failed', { stageId: 'build' });
  repo.log({ ticket: 'SHOP-3', actor: 'daemon', action: 'ticket.fail', reason: 'herdr said\nno \x1b[31m' });
  expect((await run('inbox')).out).toBe(`^ #${ask.id}  SHOP-2  question  Which db?\n! #${failed.id}  SHOP-1  choice  SHOP-1 failed\n!  SHOP-3  failed  herdr said?no ?[31m\n`);
  const json = JSON.parse((await run('inbox', '--json')).out);
  expect(json.asks.map((a: { id: number; mark: string }) => [a.id, a.mark])).toEqual([[ask.id, '^'], [failed.id, '!']]);
  expect(json.failed).toEqual([{ key: 'SHOP-3', stageId: 'build', reason: 'herdr said\nno \x1b[31m' }]);
  expect((await run('ticket', 'list')).out).toContain('SHOP-1  failed  spec');
});

test('inbox prints marks and proposals', async () => {
  const env = await serve({ ...withSupervisor(), stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: '' });
  await env.engine.startTicket('S-1');
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  const turn = env.repo.liveTurns()[0]!;
  await env.engine.op(core => propose(core, turn.id, { askId: ask.id, answer: 'the job queue', source: 'ticket.md' }));
  const p = env.repo.proposalFor(ask.id)!;
  expect((await run('inbox')).out).toContain(`^ #${ask.id}  S-1  question  Which queue?  proposed #${p.id}: the job queue`);
  expect(JSON.parse((await run('inbox', '--json')).out).asks[0]).toMatchObject({ id: ask.id, mark: '^', proposal: { id: p.id, answer: 'the job queue', sourceOk: true } });
});

test('an inbox line cuts a proposal to 60 characters and says when its source was not found', () => {
  const row = { id: 3, ticket: 'S-1', type: 'question', title: 'Which \x1b[31mqueue?', mark: '^', audience: 'engineering' } as const;
  const long = 'x'.repeat(70);
  expect(inboxLine({ ...row, proposal: { id: 8, answer: long, sourceOk: false } }))
    .toBe(`^ #3  S-1  question  Which ?[31mqueue?  proposed #8 (no source): ${'x'.repeat(59)}…`);
  expect(inboxLine({ ...row, proposal: { id: 9, answer: 'x'.repeat(60), sourceOk: true } })).toBe(`^ #3  S-1  question  Which ?[31mqueue?  proposed #9: ${'x'.repeat(60)}`);
  expect(inboxLine({ ...row, proposal: null })).toBe('^ #3  S-1  question  Which ?[31mqueue?');
});

test('an inbox line and an ask line tag a product or a design ask before its title; an engineering one is as it always was', () => { // luumo flow, Task 2
  expect(AUDIENCES.map(audienceTag)).toEqual(['[product] ', '[design] ', '']);
  const row = { id: 3, ticket: 'S-1', type: 'question', title: 'Which market?', mark: '^', proposal: null } as const;
  expect(AUDIENCES.map(audience => inboxLine({ ...row, audience })))
    .toEqual(['^ #3  S-1  question  [product] Which market?', '^ #3  S-1  question  [design] Which market?', '^ #3  S-1  question  Which market?']);
  expect(inboxLine({ ...row, audience: 'product', proposal: { id: 9, answer: 'the EU', sourceOk: true } })).toBe('^ #3  S-1  question  [product] Which market?  proposed #9: the EU');
  const ask = {
    id: 3, ticket: 'S-1', runId: 1, type: 'question', title: 'Which market?', body: '', options: [], state: 'open', answer: null, note: null,
    kind: 'agent', subject: null, appliedAt: null, deliveredAt: null, deferredAt: null, why: null, answeredAt: null,
  } as const;
  expect(AUDIENCES.map(audience => askLine({ ...ask, options: [], audience })))
    .toEqual(['#3  S-1  question  [product] Which market?', '#3  S-1  question  [design] Which market?', '#3  S-1  question  Which market?']);
});

test('inbox --for lists that audience\'s open asks only, each with its body, and no failed ticket; it reads the field, never the title', async () => { // luumo flow, Task 2
  const { repo } = await withStartedTicket();
  const runId = liveRun(repo).id;
  const raise = (title: string, body: string, audience?: 'product' | 'design') =>
    repo.insertAsk({ ticket: 'SHOP-1', runId, type: 'question', title, body, options: [], kind: 'agent', subject: null, audience });
  const p = raise('Which market?', 'EU or US?\nBoth, later.\x1b[31m', 'product');
  const d = raise('Cards or rows?', 'For the list page.', 'design');
  const e = raise('Which db?', 'pg or sqlite');
  const forged = raise('[product] Ship it?', ''); // an engineering ask whose title looks like a tag (Review Focus 5)
  expect((await run('ticket', 'add', 'SHOP-3', '--project', 'shop', '--title', 'Third')).code).toBe(0);
  repo.setTicketState('SHOP-3', 'failed', { stageId: 'build' });
  repo.log({ ticket: 'SHOP-3', actor: 'daemon', action: 'ticket.fail', reason: 'gone' });
  expect((await run('inbox')).out).toBe([
    `^ #${p.id}  SHOP-1  question  [product] Which market?`, `^ #${d.id}  SHOP-1  question  [design] Cards or rows?`,
    `^ #${e.id}  SHOP-1  question  Which db?`, `^ #${forged.id}  SHOP-1  question  [product] Ship it?`, '!  SHOP-3  failed  gone', '',
  ].join('\n'));
  expect((await run('inbox', '--for', 'product')).out).toBe(`^ #${p.id}  SHOP-1  question  [product] Which market?\n    EU or US?\n    Both, later.?[31m\n`);
  expect((await run('inbox', '--for', 'design')).out).toBe(`^ #${d.id}  SHOP-1  question  [design] Cards or rows?\n    For the list page.\n`);
  expect((await run('inbox', '--for', 'engineering')).out).toBe(`^ #${e.id}  SHOP-1  question  Which db?\n    pg or sqlite\n^ #${forged.id}  SHOP-1  question  [product] Ship it?\n`);
  const json = JSON.parse((await run('inbox', '--json', '--for', 'product')).out);
  expect(json.asks.map((a: { id: number }) => a.id)).toEqual([p.id]);
  expect(json.asks[0]).toMatchObject({ audience: 'product', body: 'EU or US?\nBoth, later.\x1b[31m' });
  expect(JSON.parse((await run('inbox', '--json', '--for', 'engineering')).out).asks.map((a: { id: number }) => a.id)).toEqual([e.id, forged.id]);
  expect(await run('inbox', '--for', 'sales')).toEqual({ code: 2, out: '', err: 'error: --for must be product, design or engineering\n' });
});

test('stats prints a row per persona and stage, then each project\'s supervisor', async () => {
  const { repo, engine } = await serve();
  await engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: '' });
  const insert = (stageId: string, persona: string, state: 'passed' | 'rejected', tokens: number | null, ms: number) => repo.insertRun({
    ticket: 'S-1', stageId, n: repo.runsFor('S-1').length + 1, round: 1, persona, paneId: null, state, proof: state === 'passed' ? 'verified' : null, summary: null,
    lastOutput: null, startedAt: 0, endedAt: ms, terminalId: null, gateAt: null, stops: 0, stopCause: null, transcript: null, tokens, cacheTokens: null, audit: null, lastTrees: null, session: null, limited: 0, limitUntil: null,
  });
  insert('build', 'minimalist', 'passed', 1_204_331, 3_720_000);
  insert('review', 'skeptic', 'rejected', null, 90_000);
  repo.insertTurn({ project: 'shop', ticket: 'S-1', askId: 1, persona: 'dispatcher', paneId: null, terminalId: null, state: 'ended', outcome: 'declined',
    transcript: null, tokens: 1500, cacheTokens: 0, startedAt: 0, endedAt: 1 });
  expect((await run('stats')).out).toBe([
    'persona     stage   runs  passes  rejects  attempts  tokens     time',
    'minimalist  build   1     1       0        1         1,204,331  1h 02m',
    'skeptic     review  1     0       1        1         unknown    0h 01m',
    'supervisor shop: 1 turns, 0 proposals, 0 applied, 1,500 tokens',
    '',
  ].join('\n'));
  expect((await run('stats', '--project', 'other')).out).toBe('');
  expect(JSON.parse((await run('stats', '--json')).out)).toMatchObject({ personas: [{ persona: 'minimalist' }, { persona: 'skeptic' }], supervisors: [{ project: 'shop', tokens: 1500 }] });
});

test('ticket close removes the clean worktrees of a finished ticket, keeps dirty ones and says so', async () => {
  const { repo, herdr } = await withStartedTicket();
  const [api, web] = repo.worktreesFor('SHOP-1');
  expect(await run('ticket', 'close', 'SHOP-1')).toMatchObject({ code: 1, err: 'error: cannot close ticket SHOP-1: it is active\n' });
  repo.setRunState(liveRun(repo).id, 'passed', { endedAt: 0 });
  repo.setTicketState('SHOP-1', 'done');
  herdr.markDirty(web!.workspaceId);
  const first = await run('ticket', 'close', 'SHOP-1');
  expect(first).toEqual({ code: 0, err: '', out: `SHOP-1 closed\n  api  removed\n  web  kept: it has uncommitted changes (${web!.path})\n` });
  expect(herdr.calls.filter(c => c.method === 'removeWorktree').map(c => c.args[0])).toEqual([api!.workspaceId, web!.workspaceId]);
  expect(repo.getTicket('SHOP-1')!.state).toBe('done'); // the ticket stays as it is
  expect(repo.worktreesFor('SHOP-1').map(w => w.repo)).toEqual(['web']);
  herdr.markDirty(web!.workspaceId, false);
  expect(JSON.parse((await run('ticket', 'close', 'SHOP-1', '--json')).out)).toEqual({ worktrees: [{ repo: 'web', path: web!.path, outcome: 'removed' }] });
  expect((await run('ticket', 'close', 'SHOP-1')).out).toBe('SHOP-1 closed\n  no worktrees left\n');
  expect(repo.logFor('SHOP-1').filter(e => e.action === 'ticket.close')).toHaveLength(3);
});

test('propose, as a supervisor turn runs it: one answer with its source, or none', async () => {
  const env = await serve(withSupervisor());
  expect((await run('ticket', 'add', 'SHOP-1', '--project', 'shop', '--title', 'Fix')).code).toBe(0);
  expect((await run('ticket', 'start', 'SHOP-1')).code).toBe(0);
  channels.push(startAgentChannel(env.repo, agentHandlers(env.engine, env.repo), 5, undefined, turnHandlers(env.engine, env.repo)));
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  const turn = env.repo.liveTurns()[0]!;
  Object.assign(process.env, { DROVER_RUN_DIR: turnDir('SHOP-1', turn.id), DROVER_CTL_DIR: turnCtl(turn.id) });
  expect(await run('propose', String(ask.id), '--none', '--answer', 'x')).toMatchObject({ code: 2, err: 'error: give --answer and --source, or --none\n' });
  expect(await run('propose', String(ask.id), '--answer', 'x')).toMatchObject({ code: 2, err: 'error: give --answer and --source, or --none\n' });
  expect(await run('ticket', 'list')).toMatchObject({ code: 2, err: 'error: this command is not for agents\n' });
  expect(await run('propose', String(ask.id), '--answer', 'the job queue', '--source', 'ticket.md')).toEqual({ code: 0, out: `proposal for ask ${ask.id} recorded\n`, err: '' });
  expect(env.repo.proposalFor(ask.id)).toMatchObject({ answer: 'the job queue', source: 'ticket.md', sourceOk: true });
});

test('propose --none prints that there is no proposal', async () => {
  const env = await serve(withSupervisor());
  expect((await run('ticket', 'add', 'SHOP-1', '--project', 'shop', '--title', 'Fix')).code).toBe(0);
  expect((await run('ticket', 'start', 'SHOP-1')).code).toBe(0);
  channels.push(startAgentChannel(env.repo, agentHandlers(env.engine, env.repo), 5, undefined, turnHandlers(env.engine, env.repo)));
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  const turn = env.repo.liveTurns()[0]!;
  Object.assign(process.env, { DROVER_RUN_DIR: turnDir('SHOP-1', turn.id), DROVER_CTL_DIR: turnCtl(turn.id) });
  expect(await run('propose', String(ask.id), '--none')).toEqual({ code: 0, out: `no proposal for ask ${ask.id}\n`, err: '' });
  expect(env.repo.getTurn(turn.id)!.outcome).toBe('declined');
});

test('plugin link prints the id and each warning; board --open opens the board pane where herdr says the human is', async () => {
  const { herdr } = await serve();
  const saved = [process.env.HERDR_PANE_ID, process.env.HERDR_WORKSPACE_ID];
  delete process.env.HERDR_PANE_ID;
  delete process.env.HERDR_WORKSPACE_ID;
  try {
    expect(await run('board', 'x')).toMatchObject({ code: 2, err: expect.stringContaining('usage: drover board [--project <p>] | board --open') });
    expect(await run('board', '--open')).toMatchObject({ code: 1, err: 'error: the drover plugin is not linked to herdr; run drover plugin link\n' });
    expect(await run('plugin', 'link')).toEqual({ code: 0, out: 'drover plugin linked to herdr as drover\n', err: '' });
    expect(herdr.calls.find(c => c.method === 'linkPlugin')!.args).toEqual([resolve(import.meta.dir, '../..')]); // the drover checkout, where its manifest is
    herdr.linkPlugin = async () => ({ pluginId: 'drover', warnings: ['unknown event \'x\'', 'another'] });
    expect((await run('plugin', 'link')).out).toBe('drover plugin linked to herdr as drover\nunknown event \'x\'\nanother\n');

    const w = await herdr.createWorktree('/r', 'b');
    process.env.HERDR_PANE_ID = w.rootPaneId;
    process.env.HERDR_WORKSPACE_ID = w.workspaceId;
    expect(await run('board', '--open')).toEqual({ code: 0, out: 'board pane opened\n', err: '' });
    delete process.env.HERDR_PANE_ID;
    expect((await run('board', '--open')).code).toBe(0);
    delete process.env.HERDR_WORKSPACE_ID;
    expect((await run('board', '--open')).code).toBe(0);
    expect(herdr.calls.filter(c => c.method === 'openPluginPane').map(c => c.args)).toEqual([
      ['drover', 'board', { targetPaneId: w.rootPaneId, placement: 'split' }],
      ['drover', 'board', { workspaceId: w.workspaceId, placement: 'tab' }],
      ['drover', 'board', { placement: 'tab' }],
    ]);
  } finally {
    for (const [k, v] of [['HERDR_PANE_ID', saved[0]], ['HERDR_WORKSPACE_ID', saved[1]]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('loop without --persona or --repo is a usage error', async () => {
  const { repo } = await serve();
  for (const argv of [['loop', 'x', '--until', 'true', '--repo', 'api'], ['loop', 'x', '--until', 'true', '--persona', 'minimalist'], ['loop', '--until', 'true', '--persona', 'minimalist', '--repo', 'api'],
    ['loop', 'x', '--until', 'true', '--persona', 'minimalist', '--repo', 'api', '--rounds', 'many']]) {
    const r = await run(...argv);
    expect(r).toMatchObject({ code: 2, out: '' });
    expect(r.err).toContain('usage: drover loop');
  }
  expect(repo.listTickets()).toEqual([]); // the daemon was not asked for anything
  expect(repo.getMeta('loop_seq')).toBeNull();
});

test('loop prints the key and the bound', async () => {
  const { repo } = await serve();
  expect(await run('loop', 'make it green', '--until', 'true', '--persona', 'minimalist', '--repo', 'api', '--rounds', '4', '--dry'))
    .toEqual({ code: 0, out: 'LOOP-1 started: looping on api for at most 4 rounds\n', err: '' });
  expect(repo.getTicket('LOOP-1')).toMatchObject({ kind: 'loop', dry: true, title: 'make it green' });
  expect(repo.getTicket('LOOP-1')!.config!.stages[0]).toMatchObject({ check: { api: 'true' }, maxAttempts: 4 });
  // Without --rounds the bound is the default; --paths is a comma list; --json gives the key and the bound.
  const r = await run('loop', 'make it small', '--judge', 'skeptic', '--persona', 'minimalist', '--repo', 'api', '--project', 'shop', '--paths', 'src/cart,test', '--json');
  expect(JSON.parse(r.out)).toEqual({ key: 'LOOP-2', repo: 'api', rounds: 10 });
  expect(readFileSync(join(ticketDir('LOOP-2'), 'scope.json'), 'utf8')).toContain('"src/cart"');
});

test('what the daemon refuses of a loop is an error with its code, not a usage error', async () => {
  const { repo } = await serve();
  const r = await run('loop', 'x', '--until', 'true', '--persona', 'minimalist', '--repo', 'api', '--rounds', '0', '--json');
  expect(r.code).toBe(1);
  expect(JSON.parse(r.out)).toEqual({ ok: false, error: { code: 'bad_loop', message: '--rounds must be a whole number from 1 to 50' } });
  expect(repo.listTickets()).toEqual([]);
});

test('a loop with a real agent starts only when the preflight finds nothing, on the loop\'s own personas; --dry needs none', async () => {
  const { repo, projectRoot } = await serve();
  // A real agent the loop does not use is not asked about: the fixture's other personas are no part of this ticket.
  writeFileSync(`${projectRoot}/personas/planner.md`, '---\nagent: codex\ncan: [read_code]\n---\nYou plan.\n');
  expect((await run('loop', 'x', '--until', 'true', '--persona', 'minimalist', '--repo', 'api')).code).toBe(0);
  writeFileSync(`${projectRoot}/personas/builder.md`, '---\nagent: claude\ncan: [read_code, edit_code]\n---\nYou build.\n');
  const r = await run('loop', 'x', '--until', 'true', '--persona', 'builder', '--repo', 'api', '--json');
  expect(r.code).toBe(1);
  const { error } = JSON.parse(r.out);
  expect(error.code).toBe('preflight_failed');
  expect(error.message).toContain(`Claude Code has not been trusted in ${projectRoot}/repos/api for drover`);
  expect(error.message).not.toContain('repos/web'); // the loop's one repo
  expect(repo.listTickets().map(t => t.key)).toEqual(['LOOP-1']);
  expect(existsSync(ticketDir('LOOP-2'))).toBe(false);
  expect((await run('loop', 'x', '--until', 'true', '--persona', 'builder', '--repo', 'api', '--dry')).out).toBe('LOOP-2 started: looping on api for at most 10 rounds\n');
});

test('drover drift sends drift.start and prints the ticket', async () => { // plan 5, Task 11
  const d = await otherDaemon({ type: 'pong', protocol: PROTOCOL }, { 'drift.start': { key: 'DRIFT-1', repos: ['api'] } });
  try {
    expect(await run('drift', 'shop', '--repo', 'api', '--dry')).toEqual({ code: 0, out: 'DRIFT-1 started: api\n', err: '' });
    expect(d.asks.at(-1)).toEqual({ project: 'shop', repo: 'api', dry: true });
    await run('drift', 'shop', '--persona', 'skeptic');
    expect(d.asks.at(-1)).toEqual({ project: 'shop', persona: 'skeptic', dry: false });
    expect((await run('drift')).err).toContain('usage: drover drift <project> [--repo <r>] [--persona <p>] [--dry]');
  } finally {
    await d.close();
  }
  // from a real daemon: the ticket is made, on the repos that have a document; a refusal is an error with its code
  const { repo, projectRoot } = await serve();
  writeFileSync(`${projectRoot}/personas/standards.md`, '---\nagent: claude\ncan: [read_code]\n---\nYou read.\n');
  const none = await run('drift', 'shop', '--dry', '--json');
  expect(none.code).toBe(1);
  expect(JSON.parse(none.out)).toMatchObject({ ok: false, error: { code: 'nothing_to_compare' } });
  writeFileSync(`${projectRoot}/repos/api/ARCHITECTURE.md`, '# api\n');
  expect(await run('drift', 'shop', '--dry')).toEqual({ code: 0, out: 'DRIFT-1 started: api\n', err: '' });
  expect(repo.getTicket('DRIFT-1')).toMatchObject({ kind: 'drift', dry: true, title: 'Drift report: shop' });
  expect(ticketLine(repo.getTicket('DRIFT-1')!)).toEndWith('  drift');
  // a real reader starts only when the preflight finds nothing, on the drift ticket's own config
  const real = await run('drift', 'shop', '--json');
  expect(real.code).toBe(1);
  expect(JSON.parse(real.out).error.code).toBe('preflight_failed');
  expect(repo.listTickets().map(t => t.key)).toEqual(['DRIFT-1']);
  expect(JSON.parse((await run('drift', 'shop', '--persona', 'skeptic', '--json')).out)).toEqual({ key: 'DRIFT-2', repos: ['api'] }); // the fixture's fake skeptic
  mkdirSync(`${projectRoot}/repos/web/docs/decisions`, { recursive: true }); // a second repo with a document: both are named
  expect(await run('drift', 'shop', '--dry')).toEqual({ code: 0, out: 'DRIFT-3 started: api, web\n', err: '' });
});

test('a drift report whose project changed between its check and its start is refused, a dry one too', async () => { // Task 11 review, M8
  const { repo, projectRoot } = await serve();
  writeFileSync(`${projectRoot}/personas/standards.md`, '---\nagent: fake\ncan: [read_code]\n---\nYou read.\n');
  writeFileSync(`${projectRoot}/repos/api/ARCHITECTURE.md`, '# api\n');
  // The first read is the server's, outside the engine's queue; the project's file changes before the start reads it again in the queue.
  const getProject = repo.getProject.bind(repo);
  let reads = 0;
  repo.getProject = name => {
    if (++reads === 2) writeFileSync(`${projectRoot}/personas/standards.md`, '---\nagent: fake\ncan: [read_code]\n---\nYou read otherwise.\n');
    return getProject(name);
  };
  const r = await run('drift', 'shop', '--dry', '--json');
  expect(r.code).toBe(1);
  expect(JSON.parse(r.out).error).toMatchObject({ code: 'preflight_failed', message: 'the project changed while it was being checked; start the drift report again' });
  expect(repo.listTickets()).toEqual([]);
  expect(JSON.parse((await run('drift', 'shop', '--dry', '--json')).out)).toEqual({ key: 'DRIFT-1', repos: ['api'] }); // unchanged between the two reads: started
});

test('review --dry is a usage error', async () => {
  const { repo, pr } = await serve();
  const r = await run('review', 'https://github.com/acme/api/pull/17', '--dry');
  expect(r).toMatchObject({ code: 2, out: '' });
  expect(r.err).toContain('drover review has no dry form');
  expect(pr.calls).toEqual([]); // the daemon was not asked for anything
  expect(repo.listTickets()).toEqual([]);
  expect((await run('review')).code).toBe(2);
});

const PR_URL = 'https://github.com/acme/api/pull/17';

/** A served engine whose shop project has a `review` block (`brief`: the persona that writes it), its api origin `acme/api`, and pull request 17 open there. */
async function reviewable(brief = 'planner') {
  const env = await serve();
  const file = join(env.projectRoot, 'drover.yaml');
  writeFileSync(`${env.projectRoot}/personas/scribe.md`, '---\nagent: claude\ncan: [read_code]\n---\nYou write briefs.\n');
  writeFileSync(file, `${readFileSync(file, 'utf8')}review:\n  owners: [skeptic]\n  brief: ${brief}\n`);
  const main = join(env.projectRoot, 'repos/api');
  env.pr.remotes[main] = 'https://github.com/acme/api.git';
  env.pr.prs[PR_URL] = {
    url: PR_URL, number: 17, state: 'open', draft: false, title: 'Add cart', body: '', head: 'a1b2c3d4e5f6'.padEnd(40, '0'), headRef: 'feat/cart', baseRef: 'main',
    checks: 'none', failing: [], comments: [], additions: 1, deletions: 0, files: [],
  };
  const changes = env.git.changes;
  env.git.changes = async (co, from, to) => (co.path === main ? [{ path: 'src/cart.ts', status: 'M' }] : changes(co, from, to));
  return env;
}

test('review prints the key, the pull request and its head; what the daemon refuses is an error with its code', async () => {
  const { repo, pr } = await reviewable();
  expect(await run('review', PR_URL)).toEqual({ code: 0, out: 'api-pr-17 started: reviewing acme/api#17 at a1b2c3d4e5f6\n', err: '' });
  expect(repo.getTicket('api-pr-17')).toMatchObject({ kind: 'review', dry: false, title: 'api#17: Add cart' });
  expect(pr.calls.map(c => c.method).filter(m => m !== 'remoteUrl')).toEqual(['view', 'fetchHead', 'mergeBase', 'branchAt']);
  for (const [link, code] of [[PR_URL, 'review_open'], ['https://github.com/other/thing/pull/1', 'unknown_repo'], ['https://github.com/acme/api/pull/17/files', 'bad_pr_url']] as const) {
    const r = await run('review', link, '--json');
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).error.code).toBe(code);
  }
  expect(repo.listTickets().map(t => t.key)).toEqual(['api-pr-17']);
});

test('a review with a real agent starts only when the preflight finds nothing', async () => {
  const { repo, projectRoot } = await reviewable('scribe'); // the brief's persona runs Claude Code, which the stand-in machine has not trusted there
  const r = await run('review', PR_URL, '--json');
  expect(r.code).toBe(1);
  const { error } = JSON.parse(r.out);
  expect(error.code).toBe('preflight_failed');
  expect(error.message).toContain(`Claude Code has not been trusted in ${projectRoot}/repos/api for drover`);
  expect(error.message).not.toContain('repos/web'); // the review's one repo
  expect(repo.listTickets()).toEqual([]);
  expect(existsSync(ticketDir('api-pr-17'))).toBe(false);
});

test('a loop reads each registered project once to find its repo, and its own project once more when it starts', async () => {
  const { engine, repo } = await serve();
  const other = tempProject({ name: 'other', repos: { docs: 'repos/docs' }, stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  await engine.addProject(other);
  const paths: string[] = [];
  const getProject = repo.getProject.bind(repo), listProjects = repo.listProjects.bind(repo);
  repo.listProjects = () => (paths.push('all'), listProjects());
  repo.getProject = name => (paths.push(name), getProject(name));
  expect((await run('loop', 'x', '--until', 'true', '--persona', 'minimalist', '--repo', 'docs')).out).toBe('LOOP-1 started: looping on docs for at most 10 rounds\n');
  expect(paths.filter(p => p === 'all')).toHaveLength(1); // the search, for the preflight
  expect(paths.filter(p => p === 'other')).toHaveLength(1); // the start, in the queue: the project found
  expect(repo.getTicket('LOOP-1')!.project).toBe('other');
});

const pull = (ticket: string, url: string | null, state: PrRow['state'] = 'open', repo = 'api'): PrRow =>
  ({ ticket, repo, branch: 'b', remote: 'origin', remoteUrl: null, state, url, number: 1, head: null, seen: { comments: [], failedHead: null } });

test('ticket.pr types only the viewer command with a parsed link', async () => {
  const env = await withStartedTicket();
  const { repo, herdr, probe } = env;
  const noAuto = { autoStart: false };
  const since = (n: number, ...methods: string[]) => herdr.calls.slice(n).filter(c => methods.includes(c.method)).map(c => [c.method, ...c.args]);
  const boardPane = (await herdr.openWorktree(env.projectRoot)).rootPaneId; // a pane herdr has that is none of the ticket's
  const root = repo.worktreesFor('SHOP-1')[0]!.rootPaneId;
  let before = herdr.calls.length;
  // No pull request stored, and a stored link that is not one: refused, nothing split, nothing typed.
  await expect(call('ticket.pr', { key: 'SHOP-1', pane: boardPane }, noAuto)).rejects.toMatchObject({ code: 'bad_state', message: 'ticket SHOP-1 has no pull request link drover can open' });
  for (const url of ['https://github.com/acme/api/pull/1; rm -rf ~', 'https://github.com/acme/api/pull/1\nrm -rf ~', 'https://github.com/acme/$(id)/pull/1', 'http://github.com/acme/api/pull/1', 'https://github.com/acme/api/pull/1/files',
    'https://github.com.evil.io/acme/api/pull/1', 'https://github.com/acme/../pull/1', '--web']) {
    repo.upsertPr(pull('SHOP-1', url));
    await expect(call('ticket.pr', { key: 'SHOP-1', pane: boardPane }, noAuto)).rejects.toMatchObject({ code: 'bad_state', message: 'ticket SHOP-1 has no pull request link drover can open' });
  }
  expect(since(before, 'splitPane', 'runInPane', 'startAgent', 'prompt', 'openPluginPane')).toEqual([]);
  await expect(call('ticket.pr', { key: 'NOPE-1' }, noAuto)).rejects.toMatchObject({ code: 'unknown_ticket' });
  await expect(call('ticket.pr', { key: 'SHOP-1', pane: 7 }, noAuto)).rejects.toMatchObject({ code: 'bad_params' });

  // A good one, no gzg on the daemon's PATH: gh's own viewer, in a pane split off the board's, started in the human's home, not in a worktree.
  repo.upsertPr(pull('SHOP-1', 'https://github.com/acme/api/pull/1'));
  const asked: string[] = [];
  probe.which = bin => (asked.push(bin), null);
  const { paneId } = await call<{ paneId: string }>('ticket.pr', { key: 'SHOP-1', pane: boardPane }, noAuto);
  expect(since(before, 'splitPane', 'runInPane')).toEqual([['splitPane', boardPane, { cwd: homedir() }], ['runInPane', paneId, 'gh pr view https://github.com/acme/api/pull/1']]);
  expect(asked).toEqual(['gzg']);

  // gzg installed: ghzinga on the files tab.
  before = herdr.calls.length;
  probe.which = bin => `/usr/local/bin/${bin}`;
  const second = await call<{ paneId: string }>('ticket.pr', { key: 'SHOP-1', pane: boardPane }, noAuto);
  expect(since(before, 'splitPane', 'runInPane')).toEqual([['splitPane', boardPane, { cwd: homedir() }], ['runInPane', second.paneId, 'gzg https://github.com/acme/api/pull/1 --tab files']]);

  // No pane in the request, or one herdr does not show (a board that is gone, or a made-up id): split from the ticket's root pane.
  for (const params of [{ key: 'SHOP-1' }, { key: 'SHOP-1', pane: 'w99:p1' }, { key: 'SHOP-1', pane: '; rm -rf ~' }]) {
    before = herdr.calls.length;
    const r = await call<{ paneId: string }>('ticket.pr', params, noAuto);
    expect(since(before, 'splitPane', 'runInPane')).toEqual([['splitPane', root, { cwd: homedir() }], ['runInPane', r.paneId, 'gzg https://github.com/acme/api/pull/1 --tab files']]);
  }

  // The first open pull request is the one opened, as the board offered it: not a merged one before it, not a row without a link.
  repo.upsertPr(pull('SHOP-1', 'https://github.com/acme/api/pull/1', 'merged'));
  repo.upsertPr(pull('SHOP-1', null, 'pushed', 'docs'));
  repo.upsertPr(pull('SHOP-1', 'https://github.com/acme/web/pull/22', 'open', 'web'));
  repo.upsertPr(pull('SHOP-1', 'https://github.com/acme/zed/pull/3', 'open', 'zed'));
  before = herdr.calls.length;
  await call('ticket.pr', { key: 'SHOP-1' }, noAuto);
  expect(since(before, 'runInPane').map(c => c[2])).toEqual(['gzg https://github.com/acme/web/pull/22 --tab files']);
  // None open (all merged or closed, or a review's row): the first with a link.
  repo.upsertPr(pull('SHOP-1', 'https://github.com/acme/web/pull/22', 'closed', 'web'));
  repo.upsertPr(pull('SHOP-1', 'https://github.com/acme/zed/pull/3', 'reviewing', 'zed'));
  before = herdr.calls.length;
  await call('ticket.pr', { key: 'SHOP-1' }, noAuto);
  expect(since(before, 'runInPane').map(c => c[2])).toEqual(['gzg https://github.com/acme/api/pull/1 --tab files']);

  // Neither the board's pane nor a worktree of the ticket in herdr: nowhere to open it.
  for (const wt of repo.worktreesFor('SHOP-1')) await herdr.removeWorktree(wt.workspaceId);
  before = herdr.calls.length;
  await expect(call('ticket.pr', { key: 'SHOP-1' }, noAuto)).rejects.toMatchObject({ code: 'bad_state', message: 'ticket SHOP-1 has no pane in herdr to open its pull request beside' });
  expect(since(before, 'splitPane', 'runInPane')).toEqual([]);
  expect((await call<{ paneId: string }>('ticket.pr', { key: 'SHOP-1', pane: boardPane }, noAuto)).paneId).toStartWith(boardPane.split(':')[0]!); // beside the board it still opens
});

test('ticket show gives the kind, the pull requests and the reviewers and judges; ticket list says a kind that is not ticket', async () => {
  const { repo } = await withStartedTicket();
  expect((await run('ticket', 'list')).out).toBe('SHOP-1  active  intake\n');
  expect((await run('loop', 'x', '--until', 'true', '--persona', 'minimalist', '--repo', 'api', '--dry')).code).toBe(0);
  expect((await run('ticket', 'list')).out).toBe('SHOP-1  active  intake\nLOOP-1  active  loop  loop\n');
  expect((await run('ticket', 'show', 'LOOP-1')).out).toStartWith('LOOP-1  active  loop  loop\n');
  expect(JSON.parse((await run('ticket', 'show', 'LOOP-1', '--json')).out)).toMatchObject({ kind: 'loop', prs: [], seats: [] });
  const seat: Omit<Seat, 'id'> = { ticket: 'SHOP-1', runId: liveRun(repo).id, role: 'judge', persona: 'skep\x1btic', try: 2, round: 1, paneId: null, terminalId: null, state: 'ended', outcome: 'timed_out', transcript: null, tokens: 5, cacheTokens: 0, startedAt: 0, endedAt: 1 };
  repo.insertSeat(seat);
  repo.insertSeat({ ...seat, persona: 'security', role: 'reviewer', try: 1, outcome: 'done' });
  repo.upsertPr(pull('SHOP-1', 'https://github.com/acme/api/pull/1'));
  repo.upsertPr(pull('SHOP-1', null, 'pushed', 'web'));
  const shown = JSON.parse((await run('ticket', 'show', 'SHOP-1', '--json')).out);
  expect(shown).toMatchObject({ kind: 'ticket', prs: [{ repo: 'api', state: 'open', url: 'https://github.com/acme/api/pull/1' }, { repo: 'web', state: 'pushed', url: null }], seats: [{ persona: 'skep\x1btic', outcome: 'timed_out' }, { persona: 'security', outcome: 'done' }] });
  const text = (await run('ticket', 'show', 'SHOP-1')).out;
  expect(text).toContain('pull requests:\n  api  open  https://github.com/acme/api/pull/1\n  web  pushed  -\nruns:\n');
  expect(text).toContain('reviewers and judges:\n  judge skep?tic  timed_out  try 2\n  reviewer security  done  try 1\n');
  expect(text).not.toContain('\x1b');
  expect(ticketLine({ key: 'api-pr-17', project: 'p', title: 't', state: 'active', stageId: 'brief', dry: false, queuedSeq: 1, budgetGrants: 0, auto: null, takenOver: false, kind: 'review', flow: null })).toBe('api-pr-17  active  brief  review');
});

/** A stand-in for a daemon of another version on a state directory of its own: `pong` is what its `ping` answers; every other method answers what `answers` holds for it, else `{ ok: true }`. */
async function otherDaemon(pong: object, answers: Record<string, unknown> = {}) {
  const dir = mkdtempSync('/tmp/drv-old-');
  const had = process.env.DROVER_STATE_DIR;
  process.env.DROVER_STATE_DIR = dir;
  const asked: string[] = [];
  const asks: unknown[] = []; // the params of each request, in order
  const server = createServer(conn => {
    conn.setEncoding('utf8');
    conn.on('data', (line: string) => {
      const req = JSON.parse(line);
      asked.push(req.method);
      conn.write(`${JSON.stringify({ id: req.id, result: req.method === 'ping' ? pong : answers[req.method] ?? { ok: true } })}\n`);
      asks.push(req.params);
    });
  });
  await new Promise<void>(r => server.listen(socketPath(), r));
  const close = async () => {
    await new Promise(r => server.close(r));
    rmSync(dir, { recursive: true, force: true });
    if (had === undefined) delete process.env.DROVER_STATE_DIR;
    else process.env.DROVER_STATE_DIR = had;
  };
  return { dir, asked, asks, close };
}

test.each([
  ['a ping without the field', { type: 'pong' }],
  ['an older number', { type: 'pong', protocol: PROTOCOL - 1 }],
  ['a newer number', { type: 'pong', protocol: PROTOCOL + 1 }],
  ['a field that is no number', { type: 'pong', protocol: String(PROTOCOL) }],
])('a daemon from another version is told apart before anything is asked of it: %s', async (_, pong) => {
  const d = await otherDaemon(pong);
  try {
    for (const argv of [['ticket', 'list'], ['inbox'], ['ticket', 'show', 'S-1'], ['ticket', 'cancel', 'S-1'], ['stats']]) {
      expect(await run(...argv)).toEqual({ code: 1, out: '', err: `error: ${WRONG_VERSION}\n` });
    }
    expect(JSON.parse((await run('ticket', 'list', '--json')).out)).toEqual({ ok: false, error: { code: 'wrong_version', message: WRONG_VERSION } });
    expect(new Set(d.asked)).toEqual(new Set(['ping'])); // nothing but the question was sent: no command reached a daemon that may read it differently
    await expect(call('board', {}, { autoStart: false })).rejects.toMatchObject({ code: 'wrong_version', message: WRONG_VERSION });
    // What gets you out of it still works: status and ensure say what runs there, stop stops it.
    writeFileSync(lockPath(d.dir), String(process.pid));
    expect(await run('daemon', 'status')).toEqual({ code: 0, out: `running (pid ${process.pid})\n`, err: '' });
    expect(await run('daemon', 'ensure')).toEqual({ code: 0, out: `running (pid ${process.pid})\n`, err: '' });
    rmSync(lockPath(d.dir));
    expect(await run('daemon', 'stop')).toEqual({ code: 0, out: 'stopped\n', err: '' });
    expect(d.asked.at(-1)).toBe('daemon.stop');
  } finally {
    await d.close();
  }
});

test('the daemon\'s version is asked once per daemon, and again when another one runs there', async () => {
  const d = await otherDaemon({ type: 'pong', protocol: PROTOCOL });
  try {
    writeFileSync(lockPath(d.dir), '4242');
    for (let i = 0; i < 3; i++) await call('board', {}, { autoStart: false });
    expect(d.asked).toEqual(['ping', 'board', 'board', 'board']);
    writeFileSync(lockPath(d.dir), '4243'); // restarted: another process holds the lock
    await call('board', {}, { autoStart: false });
    expect(d.asked.slice(4)).toEqual(['ping', 'board']);
  } finally {
    await d.close();
  }
});

test('ticket show --evidence prints the evidence, cleaned', async () => { // plan 5, Task 4
  const evidence = '# Evidence: S-1\nx\u0007y\n\u202ez\u001b[31m\n';
  const d = await otherDaemon({ type: 'pong', protocol: PROTOCOL }, { 'ticket.show': { evidence } });
  try {
    expect(await run('ticket', 'show', 'S-1', '--evidence')).toEqual({ code: 0, out: '# Evidence: S-1\nx?y\n?z?[31m\n', err: '' });
    expect(d.asks.at(-1)).toEqual({ key: 'S-1', evidence: true });
    const json = await run('ticket', 'show', 'S-1', '--evidence', '--json');
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toEqual({ evidence });
  } finally {
    await d.close();
  }
  // from a real daemon: computed then, and nothing else in the answer
  const env = await withStartedTicket();
  const shown = await run('ticket', 'show', 'SHOP-1', '--evidence');
  expect(shown.code).toBe(0);
  expect(shown.out).toStartWith('# Evidence: SHOP-1\nWritten by the drover daemon from its store. No agent can change this file.\n');
  expect(shown.out).toContain('### 01-intake: working, proof none, planner, round 1, tokens unknown\n');
  expect(existsSync(join(ticketDir('SHOP-1'), 'evidence.md'))).toBe(false); // asking writes nothing
  expect(Object.keys(JSON.parse((await run('ticket', 'show', 'SHOP-1', '--evidence', '--json')).out))).toEqual(['evidence']);
  expect(Object.keys(JSON.parse((await run('ticket', 'show', 'SHOP-1', '--json')).out))).not.toContain('evidence');
  expect(env.repo.getTicket('SHOP-1')!.state).toBe('active');
  expect(PROTOCOL).toBeGreaterThanOrEqual(9); // `evidence` came with 9
});

test('ticket show prints an answer that has no pull requests or seats in it', () => {
  const ticket = { key: 'S-1', project: 'shop', title: 't', state: 'active', stageId: 'build', dry: false, queuedSeq: null, budgetGrants: 0, auto: null, takenOver: false, kind: 'ticket', flow: null } as const;
  expect(showText({ ticket, runs: [], asks: [], worktrees: [], tokens: null, cacheTokens: null, budget: null })).toBe('S-1  active  build\ntokens unknown');
});

test('ticket add --flow and ticket start --flow reach the daemon; an unknown flow is a usage error', async () => {
  const { repo } = await serve(withFlows());
  expect((await run('ticket', 'add', 'B-1', '--project', 'shop', '--title', 'x', '--flow', 'bug')).code).toBe(0);
  expect(repo.getTicket('B-1')).toMatchObject({ state: 'new', flow: 'bug' });
  expect(await run('ticket', 'start', 'B-1', '--flow', 'nope')).toEqual({ code: 2, out: '', err: 'error: unknown flow nope; flows: feature, bug\n' });
  expect(await run('ticket', 'add', 'X-1', '--project', 'shop', '--title', 'x', '--flow', 'nope')).toEqual({ code: 2, out: '', err: 'error: unknown flow nope; flows: feature, bug\n' });
  expect(repo.getTicket('X-1')).toBeNull();
  const json = await run('ticket', 'start', 'B-1', '--flow', 'nope', '--json');
  expect(json.code).toBe(2);
  expect(JSON.parse(json.out)).toEqual({ ok: false, error: { code: 'unknown_flow', message: 'unknown flow nope; flows: feature, bug' } });
  expect(repo.getTicket('B-1')).toMatchObject({ state: 'new', flow: 'bug' });
  expect((await run('ticket', 'start', 'B-1', '--flow', 'feature', '--dry')).code).toBe(0);
  expect(repo.getTicket('B-1')).toMatchObject({ state: 'active', flow: 'feature', stageId: 'intake', dry: true });
  expect(await run('ticket', 'start', 'B-1', '--flow', 'bug')).toEqual({ code: 1, out: '', err: 'error: ticket B-1 is active, not new\n' }); // after start the flow is fixed
  expect(repo.getTicket('B-1')!.flow).toBe('feature');
});

test('ticket list and ticket show name a flow other than the project\'s default, as the board does', async () => {
  const env = await serve(withFlows());
  await env.engine.addProject(tempProject({ name: 'blog' })); // a project of top-level stages: its one flow is `default`
  await run('ticket', 'add', 'B-1', '--project', 'shop', '--title', 'x', '--flow', 'bug');
  await run('ticket', 'add', 'B-2', '--project', 'shop', '--title', 'x', '--flow', 'bug');
  await run('ticket', 'add', 'F-1', '--project', 'shop', '--title', 'x');
  await run('ticket', 'add', 'P-1', '--project', 'blog', '--title', 'x');
  for (const key of ['B-1', 'F-1', 'P-1']) expect((await run('ticket', 'start', key, '--dry')).code).toBe(0);
  const rows = async () => (await run('ticket', 'list')).out;
  const inRows = async () => (await call<{ projects: { name: string; flows: { tickets: { key: string }[] }[] }[] }>('board', {}, { autoStart: false }))
    .projects.flatMap(p => p.flows.flatMap(f => f.tickets.map(t => t.key)));
  expect(await rows()).toMatch(/^B-1 .* flow bug$/m);
  expect(await rows()).toBe('B-1  active  build  flow bug\nB-2  new  -  flow bug\nF-1  active  intake\nP-1  active  intake\n');
  expect(await inRows()).toEqual(['B-1']); // B-2 is not started: off the board
  expect((await run('ticket', 'show', 'B-1')).out).toStartWith('B-1  active  build  flow bug\n');
  expect((await run('ticket', 'show', 'F-1')).out).toStartWith('F-1  active  intake\n');
  expect(JSON.parse((await run('ticket', 'show', 'P-1', '--json')).out).ticket).toMatchObject({ flow: 'default', otherFlow: false });
  expect(JSON.parse((await run('ticket', 'show', 'B-1', '--json')).out).ticket).toMatchObject({ flow: 'bug', otherFlow: true });
  // The project's default becomes `bug` (stored at the next start): both say so at once.
  const file = join(env.projectRoot, 'drover.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace('default_flow: feature', 'default_flow: bug'));
  expect((await run('ticket', 'start', 'B-2', '--dry')).code).toBe(0);
  expect(await rows()).toBe('B-1  active  build\nB-2  active  build\nF-1  active  intake  flow feature\nP-1  active  intake\n');
  expect(await inRows()).toEqual(['F-1']);
  const row = { key: 'B\n2', project: 'p', title: 't', state: 'active', stageId: 'build', dry: false, queuedSeq: 1, budgetGrants: 0, auto: null, takenOver: false, kind: 'ticket', flow: 'b\x1bug' } as const;
  expect(ticketLine({ ...row, otherFlow: true })).toBe('B?2  active  build  flow b?ug');
  expect(ticketLine({ ...row, otherFlow: false })).toBe('B?2  active  build');
  expect(ticketLine(row)).toBe('B?2  active  build'); // an answer that does not say
});

// ---- kept rounds and reject notes (Task A3) ----

/** S-1 on one gated editing stage, its agent's pass rejected at the gate once per tree of `trees`: that many kept rounds. Ends at the open gate of the next run. */
async function rejectedAtGate(trees: number) {
  const env = await serve({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', gate: 'human' }], repos: { api: 'repos/api' } });
  expect((await run('ticket', 'add', 'S-1', '--project', 'shop', '--title', 'Fix')).code).toBe(0);
  expect((await run('ticket', 'start', 'S-1', '--dry')).code).toBe(0);
  const api = env.repo.worktreesFor('S-1')[0]!;
  writeFileSync(join(api.path, 'a.txt'), 'one\n');
  const report = async () => {
    env.git.edit(api.path, [{ path: 'a.txt', status: 'M', sha: `s${env.git.calls.length}` }]);
    await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'built' });
    await env.engine.idle();
  };
  for (let i = 0; i < trees; i++) {
    await report();
    expect((await run('answer', String(openAsk(env.repo, 'S-1').id), 'reject')).code).toBe(0);
    await env.engine.idle();
  }
  await report();
  return { ...env, api };
}

test('answer --notes-file sends the file\'s text; a symlink or a file over 64 KiB is a usage error', async () => {
  const env = await rejectedAtGate(0);
  const dir = mkdtempSync('/tmp/drv-notes-');
  try {
    const [notesPath, linkPath, bigPath, emptyPath] = ['notes.txt', 'link.txt', 'big.txt', 'empty.txt'].map(f => join(dir, f));
    writeFileSync(notesPath!, 'api:a.txt:1 x\nthe naming is off\n');
    Bun.spawnSync(['ln', '-s', notesPath!, linkPath!]);
    writeFileSync(bigPath!, 'x'.repeat(64 * 1024 + 1));
    writeFileSync(emptyPath!, ' \n');
    const id = String(openAsk(env.repo, 'S-1').id);
    const refused = { code: 2, out: '', err: 'error: --notes-file must name a regular file with text in it, of at most 64 KiB\n' };
    for (const bad of [linkPath!, bigPath!, emptyPath!, join(dir, 'none.txt'), dir]) expect(await run('answer', id, 'reject', '--notes-file', bad)).toEqual(refused);
    expect(env.repo.getAsk(Number(id))!.state).toBe('open');
    expect(await run('answer', id, 'approve', '--notes-file', notesPath!)).toMatchObject({ code: 1, err: 'error: notes go with a reject of a gate or of a human stage\n' });
    expect(await run('answer', id, 'reject', '--note', 'again', '--notes-file', notesPath!)).toEqual({ code: 0, out: `ask ${id} answered\n`, err: '' });
    await env.engine.idle();
    expect(env.repo.getAsk(Number(id))).toMatchObject({ state: 'answered', answer: 'reject', note: 'again' });
    expect(JSON.parse(readFileSync(join(ticketDir('S-1'), 'reject.human.json'), 'utf8'))).toEqual({
      findings: [{ severity: 'blocking', repo: 'api', file: 'a.txt', line: 1, text: 'x' }], notes: ['the naming is off'] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ticket diff prints each repo\'s rounds and the diff with control characters made visible', async () => {
  const env = await rejectedAtGate(3);
  env.git.diffTrees = async () => ({ text: '+a\u001b[31m\tb\u009b‮\n', cut: false });
  const last = await run('ticket', 'diff', 'S-1');
  expect(last).toEqual({ code: 0, out: 'api: 02-build round 1 -> 03-build round 1\n+a?[31m\tb??\n', err: '' });
  env.git.diffTrees = async () => ({ text: '+a\n', cut: true });
  expect((await run('ticket', 'diff', 'S-1', '--stage', 'build', '--rounds', '1..3')).out).toBe('api: 01-build round 1 -> 03-build round 1\n+a\n(cut at 256 KiB)\n');
  expect(JSON.parse((await run('ticket', 'diff', 'S-1', '--json')).out)).toMatchObject([{ repo: 'api', text: '+a\n', cut: true, fromRound: '02-build round 1' }]);
  for (const rounds of ['2', '1..', '..2', '1-2', '1..2..3', 'a..b', '1.5..2']) {
    expect(await run('ticket', 'diff', 'S-1', '--rounds', rounds)).toMatchObject({ code: 2, out: '', err: expect.stringContaining('--rounds must be <a>..<b>') }); // a..b is required
  }
  expect(await run('ticket', 'diff', 'S-1', '--rounds', '1..9')).toMatchObject({ code: 1, err: 'error: ticket S-1 has kept rounds 1 to 3\n' });
  expect(await run('ticket', 'diff', 'S-1', '--stage', 'review')).toMatchObject({ code: 1, err: 'error: ticket S-1 has fewer than two kept rounds\n' });
  expect((await run('ticket', 'diff')).code).toBe(2);
});

test('drover limits lists holds; limits clear names a kind; daemon status shows them', async () => {
  const { repo, dir } = await serve();
  const lock = acquireLock(dir);
  expect(await run('limits')).toEqual({ code: 0, out: 'no limit is in effect\n', err: '' });
  expect(await run('daemon', 'status')).toEqual({ code: 0, out: `OK\nrunning (pid ${process.pid})\n`, err: '' });
  const now = new Date();
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 14, 10).getTime(); // 14:10 tomorrow, local
  repo.setHold({ kind: 'claude', since: Date.now(), resetsAt: at, probeAt: null, asked: false });
  repo.setMeta('limit_warned_codex', JSON.stringify({ used: 83, minutes: 300, resetsAt: at }));
  expect((await run('ticket', 'add', 'S-1', '--project', 'shop', '--title', 'T')).code).toBe(0);
  expect((await run('ticket', 'start', 'S-1', '--dry')).code).toBe(0);
  repo.setTicketState('S-1', 'limited');
  const listed = await run('limits');
  expect(listed.code).toBe(0);
  expect(listed.out).toBe(`claude limit, resets 14:10\ncodex 5h 83% resets 14:10\nlimited: S-1 (run ${liveRun(repo).id}, fake)\n`);
  expect(JSON.parse((await run('limits', '--json')).out)).toMatchObject({ holds: [{ kind: 'claude', text: 'claude limit, resets 14:10' }], limited: [{ ticket: 'S-1', kind: 'fake' }], warnings: ['codex 5h 83% resets 14:10'] });
  expect(await run('daemon', 'status')).toEqual({ code: 0, out: `DEGRADED: claude held by a limit\nrunning (pid ${process.pid}); claude limit, resets 14:10; codex 5h 83% resets 14:10\n`, err: '' });
  expect(await run('limits', 'clear', 'gpt')).toMatchObject({ code: 2, err: expect.stringContaining('claude, codex or fake') });
  expect(repo.getHold('claude')).not.toBeNull();
  expect(await run('limits', 'clear', 'claude')).toEqual({ code: 0, out: 'claude limit cleared\n', err: '' });
  expect(repo.getHold('claude')).toBeNull();
  expect(repo.logFor(null).some(e => e.action === 'limit.clear' && e.actor === 'human' && e.reason === 'claude')).toBe(true);
  lock.release();
});

test('answer --why sends the reason, and a missing one is a usage error', async () => {
  const { repo, engine } = await withStartedTicket();
  const live = liveRun(repo);
  const WHY_REQUIRED = 'This approval needs your reason: drover answer <ask-id> approve --why "<one line>". It is kept with the approval.';
  const BAD_WHY = 'a reason is one line of 1 to 300 characters, and goes with approve on an approve ask';
  // An action the hook denied, as the daemon records and raises it: approving it needs a reason.
  const grant = repo.insertGrant({ ticket: 'SHOP-1', runId: live.id, kind: 'once', key: 'shell:git push', detail: '{}', state: 'pending', askId: null });
  await engine.raiseGrantAsk(live.id, grant.id, 'push: x', 'body');
  const ask = openAsk(repo, 'SHOP-1');
  expect(ask.kind).toBe('grant');
  const id = String(ask.id);
  expect(await run('answer', id, 'approve')).toEqual({ code: 2, out: '', err: `error: ${WHY_REQUIRED}\n` });
  expect(await run('accept', id)).toEqual({ code: 2, out: '', err: `error: ${WHY_REQUIRED}\n` });
  const json = await run('answer', id, 'approve', '--json');
  expect(json.code).toBe(2);
  expect(JSON.parse(json.out)).toEqual({ ok: false, error: { code: 'why_required', message: WHY_REQUIRED } });
  for (const why of ['', '  ', 'x'.repeat(301)]) expect(await run('answer', id, 'approve', '--why', why)).toEqual({ code: 1, out: '', err: `error: ${BAD_WHY}\n` });
  expect(await run('answer', id, 'reject', '--why', 'no')).toEqual({ code: 1, out: '', err: `error: ${BAD_WHY}\n` });
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'open', why: null });
  expect(await run('answer', id, 'approve', '--why', 'it is\tadditive')).toEqual({ code: 0, out: `ask ${id} answered\n`, err: '' });
  await engine.idle();
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'answered', answer: 'approve', why: 'it is additive' });
  expect(repo.logFor('SHOP-1').findLast(e => e.action === 'ask.answer')).toMatchObject({ reason: 'approve', source: 'it is additive' });
  expect((await run('answer')).err).toContain('usage: drover answer <ask-id> <answer> [--note <text>] [--notes-file <f>] [--why <text>]');
});

test('a kept rule is printed as stored: quotes and backslashes as JSON, and no character that prints as ?', async () => { // final fix wave, N2
  const { repo, engine } = await withStartedTicket();
  const live = liveRun(repo);
  const api = realpathSync(repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!.path);
  const command = 'echo "a\\b" é 漢';
  const grant = repo.insertGrant({ ticket: 'SHOP-1', runId: live.id, kind: 'once', key: `shell:${command}\nin ${JSON.stringify(api)}`, detail: JSON.stringify({ reason: 'power', power: 'run_tests' }), state: 'pending', askId: null });
  await engine.raiseGrantAsk(live.id, grant.id, 'x', 'body');
  const id = String(openAsk(repo, 'SHOP-1').id);
  const out = (await run('answer', id, 'approve', '--why', 'w', '--remember')).out;
  await engine.idle();
  const rule = repo.rulesFor('shop')[0]!;
  expect(rule.command).toBe(command);
  const line = out.split('\n')[1]!;
  expect(line).toBe(`standing rule ${rule.id} kept: planner api:. ${JSON.stringify(command)}, standing in for run_tests`);
  expect(plain(line)).toBe(line);
  expect(JSON.parse(line.slice(line.indexOf('"'), line.lastIndexOf('"') + 1))).toBe(command); // read back, it is the text kept
});

test('answer --remember makes a standing rule of a shell grant and prints it whole; drover rules lists them and rules remove drops one, with a reason', async () => { // plan 6, Task 2; fix round A1, A2, A5, A6
  const { repo, engine, projectRoot } = await withStartedTicket();
  const live = liveRun(repo);
  const api = realpathSync(repo.worktreesFor('SHOP-1').find(w => w.repo === 'api')!.path);
  const asked = async (command: string) => {
    const grant = repo.insertGrant({ ticket: 'SHOP-1', runId: live.id, kind: 'once', key: `shell:${command}\nin ${JSON.stringify(api)}`, detail: JSON.stringify({ reason: 'power', power: 'run_tests' }), state: 'pending', askId: null });
    await engine.raiseGrantAsk(live.id, grant.id, `outside powers (run_tests): ${command}`, 'body');
    return String(openAsk(repo, 'SHOP-1').id);
  };
  const id = await asked('bun  install');
  const usage = (await run('answer')).err;
  expect(usage).toContain('[--why <text>] [--remember]');
  expect(usage).toContain(RULE_LASTS); // what remembering means, where it is offered
  await expect(call('ask.answer', { id: Number(id), answer: 'approve', why: 'x', remember: 'yes' }, { autoStart: false })).rejects.toMatchObject({ message: 'remember must be true or false' });
  const answered = await run('answer', id, 'approve', '--why', 'it\tinstalls', '--remember');
  await engine.idle();
  const rule = repo.rulesFor('shop')[0]!;
  expect(answered).toEqual({ code: 0, out: `ask ${id} answered\nstanding rule ${rule.id} kept: planner api:. "bun  install", standing in for run_tests\n${RULE_LASTS}\n`, err: '' });
  expect(rule).toMatchObject({ persona: 'planner', repo: 'api', dir: '.', command: 'bun  install', lifts: 'run_tests', root: realpathSync(projectRoot), why: 'it installs', askId: Number(id) });
  // Asked again, and remembered again: the answer says it was kept already, and keeps no second one.
  const again = await asked('bun  install');
  expect(JSON.parse((await run('answer', again, 'approve', '--why', 'again', '--remember', '--json')).out)).toEqual({
    ok: true, rule: { id: rule.id, persona: 'planner', repo: 'api', dir: '.', command: 'bun  install', lifts: 'run_tests', kept: 'already' },
  });
  await engine.idle();
  const once = await asked('bun test');
  expect(await run('answer', once, 'approve', '--why', 'once')).toEqual({ code: 0, out: `ask ${once} answered\n`, err: '' }); // no --remember: nothing more said
  await engine.idle();
  const line = `${rule.id} shop planner api:. "bun  install" (run_tests): it installs`;
  expect(await run('rules')).toEqual({ code: 0, out: `${line}\n`, err: '' });
  expect(await run('rules', '--project', 'shop')).toEqual({ code: 0, out: `${line}\n`, err: '' });
  const row = { id: rule.id, persona: 'planner', repo: 'api', dir: '.', command: 'bun  install', lifts: 'run_tests', root: realpathSync(projectRoot), applies: true, why: 'it installs', createdAt: rule.createdAt };
  expect(JSON.parse((await run('rules', '--project', 'shop', '--json')).out)).toEqual({ rules: [{ project: 'shop', ...row }] });
  expect(await call('rules.list', { project: 'shop' }, { autoStart: false })).toEqual({ rules: [row] });
  // The project's name at another folder: the rule is listed as not applying.
  const elsewhere = tempProject();
  repo.addProject('shop', elsewhere);
  expect(await run('rules')).toEqual({ code: 0, out: `${line}  [not applying: shop is not at ${realpathSync(projectRoot)} now]\n`, err: '' });
  repo.addProject('shop', projectRoot);
  // A rule an earlier drover kept for the fence or an edit power stands in for nothing now (F1): listed as not applying, with why.
  const fence = repo.insertRule({ project: 'shop', persona: 'planner', repo: 'api', dir: '.', command: 'echo x > a.ts', lifts: 'fence', root: realpathSync(projectRoot), why: 'old', askId: 1 });
  expect((await run('rules')).out).toBe(`${line}\n${fence.id} shop planner api:. "echo x > a.ts" (fence): old  [not applying: a standing rule stands in only for run_tests or read_code now]\n`);
  repo.deleteRule(fence.id);
  expect(await run('rules', 'remove', String(rule.id))).toMatchObject({ code: 2, err: expect.stringContaining('missing --why') });
  expect(await run('rules', 'remove', String(rule.id), '--why', ' ')).toMatchObject({ code: 2, err: expect.stringContaining('removing a standing rule needs your reason') });
  expect(await run('rules', 'remove', String(rule.id + 1), '--why', 'gone')).toMatchObject({ code: 1, err: expect.stringContaining(`no standing rule ${rule.id + 1}`) });
  expect(await run('rules', 'remove', String(rule.id), '--why', 'not any more')).toEqual({ code: 0, out: `rule ${rule.id} removed\n`, err: '' });
  expect(repo.rulesFor('shop')).toEqual([]);
  expect(await run('rules')).toEqual({ code: 0, out: 'no standing rules\n', err: '' });
});
