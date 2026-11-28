import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { stillOwn } from './own';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { call } from '../../src/daemon/client';
import { pidAlive, readLockPid } from '../../src/daemon/lock';
import { samePath } from '../../src/engine/ownership';
import { RealHerdr } from '../../src/herdr/real';
import type { Ask, StageRun, Ticket, TicketState, Worktree } from '../../src/types';
import { writeTempProject } from '../unit/helpers-config';
import { HERDR, isolated, ROOT } from './isolate';
import {
  exited, herdr, inNewPane, noneLeft, readPane, type Server, SERVER_PATTERN, SESSION, skip, startServer, stopServer, timed, waitFor, waitForPane,
} from './helpers';

// Plan 3 end to end on a real herdr server (session drover-test): supervisor turns with the fake agent,
// the board in a herdr pane, take over, the diff pane, main-checkout workspaces and the plugin.
if (skip) console.log(`skipping the board e2e tests: ${skip}`);

const DROVER = resolve(import.meta.dir, '../..');
const MAIN = join(DROVER, 'src/daemon/main.ts');
const CLI = join(DROVER, 'src/cli/main.ts');
const BOARD = `'${process.execPath}' --no-env-file --config=/dev/null '${CLI}' board --project shop`;
const git = ['git', '-c', 'user.name=test', '-c', 'user.email=test@example.com'];
const SAVED = ['DROVER_STATE_DIR', 'DROVER_HERDR_SESSION'] as const;
const savedEnv = Object.fromEntries(SAVED.map(k => [k, process.env[k]]));

let state = ''; // drover state dir, short: the socket path is limited
let shop = '';
let yard = '';
let dock = '';
let server: Server | undefined;
let daemon: ReturnType<typeof Bun.spawn> | undefined;
const keys: string[] = [];
const h = new RealHerdr({ session: SESSION, bin: HERDR });

// Through the guard a world's requests pass (own.ts): a body of this file that outlived it must not reach the daemon of the file that runs next.
const rpc = async <T = any>(method: string, params: object = {}, timeoutMs?: number): Promise<T> => { // async: a refusal is a rejection, which `stopDaemon` survives
  stillOwn(state);
  return call<T>(method, params, { autoStart: false, timeoutMs });
};
const serverEnv = () => ({ DROVER_STATE_DIR: state, DROVER_HERDR_SESSION: SESSION });

/** Polls `fn` every 200 ms until it returns something other than undefined. */
async function until<T>(what: string, fn: () => Promise<T | undefined>, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms / 1000} s waiting for ${what}`);
    await Bun.sleep(200);
  }
}

type Row = Ask & { proposal: { id: number; answer: string; source: string; sourceOk: boolean } | null };
type LogRow = { actor: string; action: string; reason: string | null; source: string | null };
const show = (key: string) => rpc<{ ticket: Ticket; runs: StageRun[]; worktrees: Worktree[] }>('ticket.show', { key });
const logOf = (key: string) => rpc<LogRow[]>('log', { ticket: key });
const asksOf = async (key: string) => (await rpc<Row[]>('inbox')).filter(a => a.ticket === key);
const whenAsked = (key: string, title: string | RegExp, ms?: number) =>
  until(`ask ${title} on ${key}`, async () => (await asksOf(key)).find(a => (typeof title === 'string' ? a.title === title : title.test(a.title))), ms);

/** Answers each approve and task ask of the ticket as a human would until it is done; any other ask fails the test. */
async function finish(key: string, ms = 120_000): Promise<void> {
  await until(`${key} to be done`, async () => {
    for (const ask of await asksOf(key)) {
      if (ask.type !== 'approve' && ask.type !== 'task') throw new Error(`unexpected ask on ${key}: ${ask.type} ${ask.title}`);
      await rpc('ask.answer', { id: ask.id, answer: ask.type === 'task' ? 'pass' : 'approve' });
    }
    const { ticket } = await show(key);
    if (ticket.state === 'failed' || ticket.state === 'cancelled') throw new Error(`${key} is ${ticket.state}`);
    return ticket.state === 'done' ? true : undefined;
  }, ms);
}

async function waitForState(key: string, want: TicketState, ms = 60_000): Promise<void> {
  await until(`${key} to be ${want}`, async () => ((await show(key)).ticket.state === want ? true : undefined), ms);
}

async function addTicket(key: string, script: object, project = 'shop'): Promise<void> {
  keys.push(key);
  await rpc('ticket.add', { project, key, title: `Board ${key}` });
  writeFileSync(join(state, 'tickets', key, 'fake.json'), JSON.stringify(script));
  await rpc('ticket.start', { key, dry: true });
}

/** On failure, prints the daemon's log and the drover log of every ticket started so far. */
async function explained(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    const log = join(state, 'daemon.log');
    console.error(`--- daemon.log (tail) ---\n${existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(-40).join('\n') : '(none)'}`);
    for (const key of keys) {
      const entries = await logOf(key).catch(() => []);
      console.error(`--- ${key} ---\n${entries.map(l => `${l.actor} ${l.action} ${l.reason ?? ''}`).join('\n')}`);
    }
    throw e;
  }
}

/** The fixture project in a temp dir, with real git repos, named `name`; `extra` replaces top-level keys of drover.yaml. */
function makeProject(name: string, extra: Record<string, unknown> = {}): string {
  const dir = writeTempProject({ name, ...extra });
  for (const repo of ['api', 'web']) {
    const at = join(dir, 'repos', repo);
    const local = [['user.name', 'test'], ['user.email', 'test@example.com']].map(([k, v]) => ['git', '-C', at, 'config', k!, v!]);
    for (const cmd of [['git', 'init', '-q', '-b', 'main', at], ...local, [...git, '-C', at, 'commit', '-q', '--allow-empty', '-m', 'init']]) {
      if (Bun.spawnSync(cmd, { timeout: 5000, env: isolated() }).exitCode !== 0) throw new Error(`${cmd.join(' ')} failed`);
    }
  }
  return dir;
}

/** Starts a daemon on the state dir, its output appended to daemon.log, and waits until it answers. */
async function startDaemon(): Promise<void> {
  const log = openSync(join(state, 'daemon.log'), 'a');
  daemon = Bun.spawn([process.execPath, MAIN], { env: isolated(serverEnv()), stdout: log, stderr: log });
  closeSync(log);
  await waitFor(() => existsSync(join(state, 'drover.sock')), 10_000, 'the daemon socket');
  await waitFor(async () => rpc('ping', {}, 1000).then(() => true, () => false), 5000, 'the daemon');
}

/** Stops whichever daemon holds the state dir's lock (the test's, or one herdr's startup command started); kills it after 10 s. */
async function stopDaemon(): Promise<void> {
  const pid = readLockPid(state);
  await rpc('daemon.stop', {}, 5000).catch(() => {});
  if (Number.isNaN(pid)) return;
  await waitFor(() => !pidAlive(pid), 10_000, 'the daemon to exit').catch(() => process.kill(pid, 'SIGKILL'));
  if (daemon) await daemon.exited;
}

/** Every pane in the ticket's workspaces is the root pane of one of its worktrees: no run's pane and no supervisor turn's is left. */
async function onlyRootPanes(key: string): Promise<void> {
  const { worktrees } = await show(key);
  const ws = new Set(worktrees.map(w => w.workspaceId));
  const roots = worktrees.map(w => w.rootPaneId).sort();
  await waitFor(async () => (await h.snapshot()).filter(p => ws.has(p.workspaceId)).map(p => p.paneId).sort().join() === roots.join(), 15_000,
    `only the root panes of ${key}'s worktrees`);
}

/** The terminal device of the pane's shell, as `stty -f`/`-F` takes it. */
function ttyOf(pane: string): string {
  const pid = JSON.parse(herdr('pane', 'process-info', '--pane', pane)).result.process_info.shell_pid;
  return `/dev/${Bun.spawnSync(['ps', '-o', 'tty=', '-p', String(pid)]).stdout.toString().trim()}`;
}

const QUESTION = { build: [{ ask: { type: 'question', title: 'Which queue?' } }, 'pass'] };
const PROPOSES = { '@supervisor': [{ propose: { answer: 'the job queue', source: 'ticket.md' } }] };

describe.skipIf(Boolean(skip))('board, supervisor and plugin', () => {
  // Budget: server start 10 s, git 12 x 5 s, daemon 15 s, project.add 3 x 5 s: about 100 s at worst.
  beforeAll(() => timed('board beforeAll', async () => {
    state = mkdtempSync(join(tmpdir(), 'drv-'));
    server = await startServer(serverEnv()); // the board's pane and the plugin's commands get the test's state dir from it
    shop = makeProject('shop', { supervisor: 'dispatcher' });
    yard = makeProject('yard');
    dock = makeProject('dock', { setup: 'scripts/setup.sh' });
    writeFileSync(join(dock, 'scripts', 'setup.sh'), 'echo installed > left.txt\n'); // as an install leaves files git does not track
    Object.assign(process.env, serverEnv());
    await startDaemon();
    for (const path of [shop, yard, dock]) await rpc('project.add', { path }, 15_000);
  }), 120_000);

  // Budget: daemon stop about 10 s, server stop about 15 s, session delete 10 s, leftover polls 3 x 5 s.
  afterAll(() => timed('board afterAll', async () => {
    try {
      try {
        await stopDaemon();
      } finally {
        h.close();
        herdr('plugin', 'unlink', 'drover'); // the registry is the suite's: no later server start may run drover's startup
        await stopServer(server);
      }
    } finally {
      herdr('session', 'delete', SESSION);
      for (const d of [state, shop, yard, dock]) if (d) rmSync(d, { recursive: true, force: true });
      for (const k of SAVED) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
    if (server) expect(exited(server)).toBe(true);
    await noneLeft(SERVER_PATTERN);
    await noneLeft('agents/fake.ts --run');
    await noneLeft('daemon/main.ts');
    await noneLeft('cli/main.ts board');
  }), 90_000);

  // Budget: to the gate 60 s, the supervisor's answer and the rest 120 s.
  test('autonomous dry run: the fake supervisor answers the builder\'s question from ticket.md and the ticket finishes', () => explained(async () => {
    await rpc('auto.set', { project: 'shop', on: true });
    try {
      await addTicket('AU-1', { ...QUESTION, ...PROPOSES });
      const gate = await whenAsked('AU-1', 'spec ready');
      await rpc('ask.answer', { id: gate.id, answer: 'approve' });
      await whenAsked('AU-1', 'test to do', 120_000); // the question was answered, and not by the human
      await finish('AU-1');
    } finally {
      await rpc('auto.set', { project: 'shop', on: false });
    }
    const log = await logOf('AU-1');
    expect(log.filter(l => l.action === 'supervisor.start')).toHaveLength(1);
    expect(log.filter(l => l.action === 'propose').map(l => [l.actor, l.reason!.replace(/^\d+: /, '')])).toEqual([['supervisor', 'the job queue']]);
    const answers = log.filter(l => l.action === 'ask.answer');
    expect(answers.filter(l => l.reason === 'the job queue').map(l => l.actor)).toEqual(['supervisor']);
    expect(answers.filter(l => l.actor === 'human').map(l => l.reason)).toEqual(['approve', 'pass', 'approve']); // spec gate, test stage, pr gate
    expect((await show('AU-1')).runs.filter(r => r.stageId === 'build').map(r => r.state)).toEqual(['passed']);
    await onlyRootPanes('AU-1');
  }), 180_000);

  // Budget: to the proposal 60 s, the board's waits about 60 s, finishing 60 s.
  test('the board in a herdr pane shows the ask, redraws on resize, takes a paste as text, accepts the proposal with enter and gives the terminal back on q', () => explained(async () => {
    await addTicket('BO-1', { ...QUESTION, ...PROPOSES });
    await rpc('ask.answer', { id: (await whenAsked('BO-1', 'spec ready')).id, answer: 'approve' });
    const held = async () => (await logOf('BO-1')).filter(l => l.action === 'proposal.hold').map(l => l.reason);
    await until('the proposal on BO-1 held', async () => ((await held()).length ? true : undefined), 60_000);
    expect(await held()).toEqual(['autonomous mode is off']);
    const question = (await asksOf('BO-1')).find(a => a.title === 'Which queue?')!;
    expect(question.proposal).toMatchObject({ answer: 'the job queue', source: 'ticket.md', sourceOk: true });

    const paneId = await inNewPane(ROOT, BOARD);
    await waitForPane(paneId, ['+ BOARD - shop', 'proposed: the job queue']);
    // herdr's headless server does not resize a pane's terminal when its layout changes (no client is attached): the test sets the size itself
    const tty = ttyOf(paneId);
    expect(Bun.spawnSync(['stty', process.platform === 'darwin' ? '-f' : '-F', tty, 'cols', '90', 'rows', '30']).exitCode).toBe(0);
    await waitFor(() => readPane(paneId).split('\n').some(l => l.startsWith('+ BOARD - shop') && l.trimEnd().length === 90), 10_000, 'the board redrawn 90 wide');

    // One key per read: keys that reach the board in one read are taken as a paste (app.ts), so each is sent once the last one shows.
    herdr('pane', 'send-keys', paneId, 'tab'); // the inbox
    await waitForPane(paneId, ['tab board']);
    herdr('pane', 'send-keys', paneId, 'enter'); // its first row's proposal
    await until('the question to be answered', async () => ((await asksOf('BO-1')).some(a => a.id === question.id) ? undefined : true), 15_000);
    const answer = (await logOf('BO-1')).filter(l => l.action === 'ask.answer' && l.reason === 'the job queue');
    expect(answer).toEqual([expect.objectContaining({ actor: 'human', source: `proposal ${question.proposal!.id}: ${question.proposal!.source}` })]);

    // herdr's send-text types its text as it is: it adds no paste markers of its own, so the test sends them as a terminal would
    const test = await whenAsked('BO-1', 'test to do');
    await waitForPane(paneId, ['^ BO-1 task']);
    herdr('pane', 'send-text', paneId, 'r');
    await waitForPane(paneId, [`fail ask ${test.id}, note:`]);
    herdr('pane', 'send-text', paneId, '\x1b[200~looks\nfine\x1b[201~'); // a bracketed paste: its line break is a space in the note
    await waitForPane(paneId, [`fail ask ${test.id}, note: looks fine`]);
    expect((await asksOf('BO-1')).map(a => a.id)).toEqual([test.id]);
    herdr('pane', 'send-keys', paneId, 'esc');
    await waitFor(() => !readPane(paneId).includes('note: looks fine'), 15_000, 'the note input to close');

    herdr('pane', 'send-text', paneId, 'q');
    await waitFor(() => !readPane(paneId).includes('+ BOARD -'), 15_000, 'the board to clear its screen');
    herdr('pane', 'run', paneId, 'stty -a | tr " " "\\n" | grep -x -e icanon -e echo | tr "\\n" " "; echo tty-$((3+4))');
    await waitForPane(paneId, ['icanon echo tty-7']); // the shell runs a line again, the terminal cooked and echoing
    expect((await asksOf('BO-1')).map(a => a.id)).toEqual([test.id]); // nothing the board read was sent
    await finish('BO-1', 60_000);
  }), 180_000);

  // Budget: to the question 60 s, the board's waits about 60 s, finishing 60 s.
  test('take over from the board, then hand back, and the ticket finishes', () => explained(async () => {
    await addTicket('TO-1', QUESTION); // the supervisor proposes nothing
    await rpc('ask.answer', { id: (await whenAsked('TO-1', 'spec ready')).id, answer: 'approve' });
    const question = await whenAsked('TO-1', 'Which queue?');
    await waitForState('TO-1', 'waiting_human');
    const board = await rpc<{ projects: { name: string; tickets: { key: string }[] }[] }>('board', { project: 'shop' });
    expect(board.projects[0]!.tickets.map(t => t.key)).toEqual(['TO-1']); // the board's first row, where it starts
    const paneId = await inNewPane(ROOT, BOARD);
    await waitForPane(paneId, ['+ BOARD - shop', 'TO-1 ^']); // on the board, selected: the only ticket there
    herdr('pane', 'send-text', paneId, 't');
    await until('TO-1 taken over', async () => ((await show('TO-1')).ticket.takenOver ? true : undefined), 15_000);
    expect((await show('TO-1')).ticket.state).toBe('paused');
    await waitForPane(paneId, ['TO-1 =']);
    herdr('pane', 'send-text', paneId, 't');
    await until('TO-1 handed back', async () => ((await show('TO-1')).ticket.takenOver ? undefined : true), 15_000);
    await waitForState('TO-1', 'waiting_human'); // its question is still open
    await rpc('ask.answer', { id: question.id, answer: 'the job queue' });
    await finish('TO-1', 60_000);
    herdr('pane', 'send-text', paneId, 'q');
    const log = (await logOf('TO-1')).filter(l => ['ticket.takeover', 'ticket.resume'].includes(l.action));
    expect(log.map(l => `${l.actor} ${l.action}`)).toEqual(['human ticket.takeover', 'human ticket.resume']);
    await onlyRootPanes('TO-1');
  }), 180_000);

  // Budget: to the gate 30 s, to the question 30 s, the diff 30 s, finishing 60 s.
  test('the diff pane shows what the stage changed in a real worktree, and a file untracked at its base is not shown as deleted', () => explained(async () => {
    await addTicket('DF-1', { build: [{ write: { file: 'WORKTREE:api/fixed.txt', text: 'x' } }, { ask: { type: 'question', title: 'Diff ready?' } }, 'pass'] }, 'dock');
    await rpc('ask.answer', { id: (await whenAsked('DF-1', 'spec ready', 30_000)).id, answer: 'approve' });
    const question = await whenAsked('DF-1', 'Diff ready?', 30_000); // build ran after the setup, which left left.txt untracked in its base
    const api = (await show('DF-1')).worktrees.find(w => w.repo === 'api')!;
    expect(readFileSync(join(api.path, 'left.txt'), 'utf8')).toBe('installed\n');
    const { paneId } = await rpc<{ paneId: string }>('ticket.diff', { key: 'DF-1' });
    await waitForPane(paneId, ['+++ b/fixed.txt'], 15_000, 'recent-unwrapped'); // the pane may be narrow: its lines are read whole
    herdr('pane', 'run', paneId, 'echo diff-end-$((2+3))'); // the shell runs it once the diff's command has ended: all its output is there
    const shown = await waitForPane(paneId, ['diff-end-5'], 15_000, 'recent-unwrapped');
    expect(shown).toContain('+++ b/fixed.txt');
    expect(shown).toContain('new file mode');
    expect(shown).not.toContain('left.txt');
    expect(shown).not.toContain('deleted file');
    herdr('pane', 'close', paneId); // drover does not record the diff pane: the human closes it
    await rpc('ask.answer', { id: question.id, answer: 'go on' });
    await finish('DF-1', 60_000);
  }), 180_000);

  // Budget: finishing 120 s, the close 30 s.
  test('ticket close closes the main-checkout workspace herdr opened for it, and keeps one the test opened itself', () => explained(async () => {
    const [api, web] = ['api', 'web'].map(r => join(yard, 'repos', r));
    const mine = JSON.parse(herdr('worktree', 'open', '--path', web!, '--cwd', web!, '--no-focus')).result.workspace.workspace_id as string;
    const mainOf = async (repo: string) => (await h.snapshot()).filter(p => p.workspacePath && samePath(p.workspacePath, repo)).map(p => p.workspaceId);
    expect(await mainOf(web!)).toEqual([mine]);
    await addTicket('YA-1', { build: [{ write: { file: 'WORKTREE:api/fixed.txt', text: 'x' } }, 'pass'] }, 'yard');
    await finish('YA-1');
    const opened = await mainOf(api!);
    expect(opened).toHaveLength(1); // herdr opened it with the api worktree
    expect(await mainOf(web!)).toEqual([mine]); // and reused the test's for web
    const closed = await rpc<{ worktrees: { repo: string; outcome: string }[] }>('ticket.close', { key: 'YA-1' }, 30_000);
    expect(closed.worktrees.map(w => `${w.repo} ${w.outcome}`)).toEqual(['api removed', 'web removed']);
    expect(await mainOf(api!)).toEqual([]);
    expect(await mainOf(web!)).toEqual([mine]);
    expect(existsSync(join(api!, '.git'))).toBe(true);
  }), 180_000);

  // Budget: daemon stop 10 s, server restart 30 s, the startup's daemon 20 s, the board pane 15 s.
  test('plugin: link, the startup command starts the daemon, and the board pane opens', () => explained(async () => {
    try {
      expect(await rpc('plugin.link')).toEqual({ pluginId: 'drover', warnings: [] });
      expect((await h.plugins()).find(p => p.pluginId === 'drover')).toEqual({ pluginId: 'drover', name: 'drover', panes: ['board'] });
      await stopDaemon();
      await stopServer(server);
      server = await startServer(serverEnv()); // herdr runs drover's startup command, `daemon ensure`, in the plugin root (H2)
      await waitFor(async () => rpc('ping', {}, 1000).then(() => true, () => false), 20_000, 'the daemon the startup command started');
      const status = Bun.spawnSync([process.execPath, '--no-env-file', '--config=/dev/null', CLI, 'daemon', 'status', '--json'], { env: isolated(serverEnv()), timeout: 10_000 });
      expect(JSON.parse(status.stdout.toString())).toEqual({ running: true, pid: readLockPid(state), limits: [], verdict: 'OK', reasons: [], waiting: 0, failed: 0 }); // no limit hold and no warning (Task A4); herdr answers (plan 6 Task 4)
      expect(readLockPid(state)).not.toBe(daemon!.pid);
      const { workspace, root_pane: root } = JSON.parse(herdr('workspace', 'create', '--cwd', ROOT, '--no-focus')).result;
      const { paneId } = await rpc<{ paneId: string }>('board.open', { pane: root.pane_id });
      expect((await h.snapshot()).find(p => p.paneId === paneId)?.workspaceId).toBe(workspace.workspace_id);
      await waitForPane(paneId, ['+ BOARD - ']); // what the plugin pane draws reads like a plain pane's (H3)
      herdr('pane', 'send-text', paneId, 'q');
      herdr('plugin', 'unlink', 'drover');
      expect(await h.plugins()).toEqual([]);
    } finally {
      herdr('plugin', 'unlink', 'drover');
    }
  }), 180_000);
});
