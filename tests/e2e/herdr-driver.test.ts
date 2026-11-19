import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RealHerdr } from '../../src/herdr/real';

// Runs against a headless herdr server for the named session `drover-test`, never the default session.
// The server gets its own config file so worktrees land under the temp dir, not in ~/.herdr/worktrees.
const SESSION = 'drover-test';
const bin = Bun.which('herdr');
const version = bin ? /(\d+)\.(\d+)\.\d+/.exec(Bun.spawnSync([bin, '--version']).stdout.toString()) : null;
const skip = !bin ? 'herdr is not installed'
  : !version ? 'cannot read the herdr version'
  : Number(version[1]) === 0 && Number(version[2]) < 9 ? `herdr ${version[0]} is older than 0.9`
  : '';
if (skip) console.log(`skipping the herdr driver e2e tests: ${skip}`);

const git = ['git', '-c', 'user.name=test', '-c', 'user.email=test@example.com'];
let root = '';
let repo = '';
let server: ReturnType<typeof Bun.spawn> | undefined;
const drivers: RealHerdr[] = [];

/** Runs `herdr --session drover-test <args>` and returns stdout. */
function herdr(...args: string[]): string {
  return Bun.spawnSync([bin!, '--session', SESSION, ...args]).stdout.toString();
}

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error('timed out waiting for condition');
    await Bun.sleep(50);
  }
}

/** Waits until the pane shows `text`; a fresh pane's shell can take a few seconds to start and run typed-ahead input. */
async function waitForText(h: RealHerdr, pane: string, text: string): Promise<void> {
  try {
    await waitFor(async () => (await h.read(pane, 20)).includes(text), 15000);
  } catch {
    throw new Error(`pane ${pane} never showed ${JSON.stringify(text)}; it shows:\n${await h.read(pane, 20)}`);
  }
}

const running = () => JSON.parse(herdr('status', '--json')).server.running === true;

async function startServer(): Promise<void> {
  server = Bun.spawn([bin!, '--session', SESSION, 'server'], {
    env: { ...process.env, HERDR_CONFIG_PATH: join(root, 'config.toml') }, stdout: 'ignore', stderr: 'ignore',
  });
  await waitFor(running, 10000);
}

async function stopServer(): Promise<void> {
  herdr('server', 'stop');
  if (!server) return;
  await Promise.race([server.exited, Bun.sleep(5000)]);
  if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
  await server.exited;
}

function driver(): RealHerdr {
  const h = new RealHerdr({ session: SESSION });
  drivers.push(h);
  return h;
}

describe.skipIf(Boolean(skip))('herdr driver', () => {
  let h: RealHerdr;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'drover-herdr-'));
    writeFileSync(join(root, 'config.toml'), `[worktrees]\ndirectory = ${JSON.stringify(join(root, 'wt'))}\n`);
    herdr('server', 'stop'); // leftovers from an aborted run
    herdr('session', 'delete', SESSION);
    await startServer();
    repo = join(root, 'repo');
    for (const cmd of [['git', 'init', '-q', '-b', 'main', repo], [...git, '-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init']]) {
      expect(Bun.spawnSync(cmd).exitCode).toBe(0);
    }
    h = driver();
  }, 20000);

  afterAll(async () => {
    for (const d of drivers) d.close();
    await stopServer();
    herdr('session', 'delete', SESSION);
    if (root) rmSync(root, { recursive: true, force: true });
    const left = Bun.spawnSync(['pgrep', '-f', `herdr --session ${SESSION} server`]).stdout.toString().trim();
    expect(left).toBe('');
  }, 20000);

  test('ensureReady passes on a supported server', async () => {
    await h.ensureReady();
  });

  test('ensureReady refuses an unsupported protocol', async () => {
    const odd = new RealHerdr({ session: SESSION });
    (odd as any).supported = [-1];
    await expect(odd.ensureReady()).rejects.toMatchObject({
      code: 'protocol_mismatch', message: expect.stringMatching(/^herdr protocol \d+ is not supported by this drover \(supports: -1\)$/),
    });
  });

  test('ensureReady says not_running when the socket is absent', async () => {
    await expect(new RealHerdr({ session: 'no-such-session-xyz' }).ensureReady()).rejects.toMatchObject({
      code: 'not_running', message: 'herdr is not running (start it with: herdr --session no-such-session-xyz)',
    });
  });

  test('worktree, split, run, read, close', async () => {
    const wt = await h.createWorktree(repo, 'feat/t-1');
    expect(existsSync(wt.path)).toBe(true);
    expect(wt.path.startsWith(join(root, 'wt'))).toBe(true);
    const pane = await h.splitPane(wt.rootPaneId);
    expect(pane).not.toBe(wt.rootPaneId);
    await h.runInPane(pane, 'echo drover-marker-$((6*7))'); // the sum appears only if Enter ran the line
    await waitForText(h, pane, 'drover-marker-42');
    const snap = await h.snapshot();
    expect(snap.find(p => p.paneId === pane)).toEqual({ paneId: pane, workspaceId: wt.workspaceId, status: 'none' });
    await h.closePane(pane);
    await h.closePane(pane);
    expect((await h.snapshot()).some(p => p.paneId === pane)).toBe(false);
    await h.removeWorktree(wt.workspaceId);
    expect(existsSync(wt.path)).toBe(false);
    expect((await h.snapshot()).some(p => p.workspaceId === wt.workspaceId)).toBe(false);
    await h.removeWorktree(wt.workspaceId); // unknown workspace resolves
  }, 30000);

  test('removeWorktree on a dirty tree rejects with dirty', async () => {
    const wt = await h.createWorktree(repo, 'feat/t-2');
    writeFileSync(join(wt.path, 'untracked.txt'), 'dirt');
    await expect(h.removeWorktree(wt.workspaceId)).rejects.toMatchObject({ code: 'dirty' });
    expect(existsSync(wt.path)).toBe(true);
    rmSync(join(wt.path, 'untracked.txt'));
    await h.removeWorktree(wt.workspaceId);
    expect(existsSync(wt.path)).toBe(false);
  }, 30000);

  test('errors from herdr come back as failed with its message', async () => {
    await expect(h.splitPane('w999:p1')).rejects.toMatchObject({ code: 'failed', message: 'pane not found' });
    await expect(h.read('w999:p1', 5)).rejects.toMatchObject({ code: 'failed', message: 'pane w999:p1 not found' });
  });

  /** A worktree whose root pane's shell has started and runs input. */
  async function readyWorktree(branch: string) {
    const wt = await h.createWorktree(repo, branch);
    await h.runInPane(wt.rootPaneId, 'echo ready-$((1+1))');
    await waitForText(h, wt.rootPaneId, 'ready-2');
    return wt;
  }

  test('prompt to a plain shell pane fails and types nothing', async () => {
    const wt = await readyWorktree('feat/t-3');
    try {
      await expect(h.prompt(wt.rootPaneId, 'echo SHOULD-NOT-RUN-$((40+2))')).rejects.toMatchObject({ code: 'failed' });
      await Bun.sleep(1000);
      expect(await h.read(wt.rootPaneId, 20)).not.toContain('SHOULD-NOT-RUN');
    } finally {
      await h.removeWorktree(wt.workspaceId);
    }
  }, 30000);

  test('prompt with fake sends drover-continue and Enter, never the text', async () => {
    const wt = await readyWorktree('feat/t-8');
    const marker = join(root, 'should-not-exist');
    try {
      await h.runInPane(wt.rootPaneId, '/bin/cat');
      await waitForText(h, wt.rootPaneId, '/bin/cat');
      await h.prompt(wt.rootPaneId, `ignored $(touch ${marker})`, { fake: true });
      await waitForText(h, wt.rootPaneId, 'drover-continue');
      const shown = await h.read(wt.rootPaneId, 20);
      expect(shown).not.toContain('ignored');
      expect(existsSync(marker)).toBe(false);
    } finally {
      await h.removeWorktree(wt.workspaceId);
    }
  }, 30000);

  test('runInPane passes text that starts with dashes to the pane, not to herdr', async () => {
    const wt = await readyWorktree('feat/t-9');
    try {
      await h.runInPane(wt.rootPaneId, '--help; echo dash-$((1+1))'); // herdr would print its usage if it parsed the flag
      await waitForText(h, wt.rootPaneId, 'dash-2');
    } finally {
      await h.removeWorktree(wt.workspaceId);
    }
  }, 30000);

  test('snapshot reports the agent status herdr has for a pane', async () => {
    const wt = await h.createWorktree(repo, 'feat/t-4');
    try {
      await h.runInPane(wt.rootPaneId, 'sleep 30'); // herdr keeps a reported agent only while a process holds the pane
      await waitForText(h, wt.rootPaneId, 'sleep 30');
      herdr('pane', 'report-agent', wt.rootPaneId, '--source', 'custom:drover-test', '--agent', 'fakebot', '--state', 'blocked');
      await waitFor(async () => (await h.snapshot()).find(p => p.paneId === wt.rootPaneId)?.status === 'blocked');
    } finally {
      await h.removeWorktree(wt.workspaceId);
    }
  }, 30000);

  test('onChange fires when a pane closes', async () => {
    const wt = await h.createWorktree(repo, 'feat/t-5');
    const pane = await h.splitPane(wt.rootPaneId);
    const watcher = driver();
    let n = 0;
    watcher.onChange(() => n++);
    try {
      await waitFor(() => n > 0); // subscribed
      await Bun.sleep(300);
      n = 0;
      await h.closePane(pane);
      await waitFor(() => n > 0);
    } finally {
      watcher.close();
      await h.removeWorktree(wt.workspaceId);
    }
  }, 30000);

  test('onChange follows agent status on a pane created after subscribing', async () => {
    const watcher = driver();
    let n = 0;
    watcher.onChange(() => n++);
    await waitFor(() => n > 0);
    const wt = await h.createWorktree(repo, 'feat/t-6');
    try {
      await h.runInPane(wt.rootPaneId, 'sleep 30');
      await waitForText(h, wt.rootPaneId, 'sleep 30');
      herdr('pane', 'report-agent', wt.rootPaneId, '--source', 'custom:drover-test', '--agent', 'fakebot', '--state', 'working');
      await waitFor(async () => (await h.snapshot()).find(p => p.paneId === wt.rootPaneId)?.status === 'working');
      await Bun.sleep(500); // let the resubscribe and the agent-detected event settle
      n = 0;
      // same agent, new status: only the per-pane pane.agent_status_changed entry reports this
      herdr('pane', 'report-agent', wt.rootPaneId, '--source', 'custom:drover-test', '--agent', 'fakebot', '--state', 'blocked');
      await waitFor(() => n > 0);
    } finally {
      watcher.close();
      await h.removeWorktree(wt.workspaceId);
    }
  }, 30000);

  test('onChange resubscribes after herdr restarts, and close() stops it', async () => {
    const watcher = driver();
    let n = 0;
    watcher.onChange(() => n++);
    await waitFor(() => n > 0);
    await stopServer();
    n = 0;
    await startServer();
    await waitFor(() => n > 0, 15000); // reconnected and told the engine to re-read
    watcher.close();
    await Bun.sleep(300);
    const after = n;
    const wt = await h.createWorktree(repo, 'feat/t-7');
    await h.removeWorktree(wt.workspaceId);
    await Bun.sleep(500);
    expect(n).toBe(after);
  }, 30000);
});
