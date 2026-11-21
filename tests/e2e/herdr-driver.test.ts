import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { samePath } from '../../src/engine/ownership';
import { RealHerdr } from '../../src/herdr/real';
import * as e2e from './helpers';
import { clearSession, exited, herdr, herdrConfig, noneLeft, type Server, SERVER_PATTERN, SESSION, skip, timed, waitFor } from './helpers';

if (skip) console.log(`skipping the herdr driver e2e tests: ${skip}`);

const git = ['git', '-c', 'user.name=test', '-c', 'user.email=test@example.com'];
let root = '';
let repo = '';
let server: Server | undefined;
const drivers: RealHerdr[] = [];

/** Waits until the pane shows `text`; a fresh pane's shell can take a few seconds to start and run typed-ahead input. */
async function waitForText(h: RealHerdr, pane: string, text: string): Promise<void> {
  try {
    await waitFor(async () => (await h.read(pane, 20)).includes(text), 15000);
  } catch {
    throw new Error(`pane ${pane} never showed ${JSON.stringify(text)}; it shows:\n${await h.read(pane, 20)}`);
  }
}

async function startServer(): Promise<void> {
  server = await e2e.startServer(join(root, 'config.toml'));
}

async function stopServer(): Promise<void> {
  await e2e.stopServer(server);
}

function driver(): RealHerdr {
  const h = new RealHerdr({ session: SESSION });
  drivers.push(h);
  return h;
}

describe.skipIf(Boolean(skip))('herdr driver', () => {
  let h: RealHerdr;

  // Hook budgets: each synchronous command is bounded at 10 s, the server start at 10 s, its stop at about 15 s.
  beforeAll(() => timed('herdr-driver beforeAll', async () => {
    root = mkdtempSync(join(tmpdir(), 'drover-herdr-'));
    herdrConfig(root);
    clearSession(); // leftovers from an aborted run
    await startServer();
    repo = join(root, 'repo');
    for (const cmd of [['git', 'init', '-q', '-b', 'main', repo], [...git, '-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init']]) {
      expect(Bun.spawnSync(cmd, { timeout: 10_000 }).exitCode).toBe(0);
    }
    h = driver();
  }), 60_000);

  afterAll(() => timed('herdr-driver afterAll', async () => {
    try {
      for (const d of drivers) d.close();
      await stopServer();
    } finally {
      herdr('session', 'delete', SESSION);
      if (root) rmSync(root, { recursive: true, force: true });
    }
    if (server) expect(exited(server)).toBe(true);
    await noneLeft(SERVER_PATTERN);
  }), 60_000);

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
    expect(snap.find(p => p.paneId === pane)).toMatchObject({ paneId: pane, workspaceId: wt.workspaceId, status: 'none' });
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

  // ---- what herdr does with ids, paths and existing checkouts: the facts recorded in src/herdr/real.ts ----

  const wsClose = (workspaceId: string) => herdr('workspace', 'close', workspaceId);

  test('the snapshot gives each pane its workspace checkout path and a terminal id', async () => {
    const wt = await h.createWorktree(repo, 'feat/t-10');
    const plain = JSON.parse(herdr('workspace', 'create', '--cwd', root, '--no-focus')).result.workspace.workspace_id as string;
    try {
      const snap = await h.snapshot();
      const pane = snap.find(p => p.paneId === wt.rootPaneId)!;
      expect(realpathSync(pane.workspacePath!)).toBe(realpathSync(wt.path)); // herdr's spelling differs: /var/..//x and /private/var/x
      expect(pane.terminalId).toMatch(/^term_/);
      // A workspace not opened for a git checkout has no worktree entry: the driver reports ''.
      expect(snap.find(p => p.workspaceId === plain)!.workspacePath).toBe('');
    } finally {
      wsClose(plain);
      await h.removeWorktree(wt.workspaceId);
    }
  }, 30000);

  test('closing the root pane leaves the workspace to its other panes; closing the last pane closes it', async () => {
    const wt = await h.createWorktree(repo, 'feat/t-11');
    try {
      const other = await h.splitPane(wt.rootPaneId);
      await h.closePane(wt.rootPaneId);
      expect((await h.snapshot()).filter(p => p.workspaceId === wt.workspaceId).map(p => p.paneId)).toEqual([other]);
      expect(await h.splitPane(other)).not.toBe(wt.rootPaneId);
      for (const p of (await h.snapshot()).filter(p => p.workspaceId === wt.workspaceId)) await h.closePane(p.paneId);
      expect((await h.snapshot()).some(p => p.workspaceId === wt.workspaceId)).toBe(false);
      expect(existsSync(wt.path)).toBe(true); // the checkout stays on disk
    } finally {
      const again = await h.openWorktree(wt.path);
      await h.removeWorktree(again.workspaceId);
    }
  }, 30000);

  test('a closed workspace leaves its checkout: create refuses it, open adopts it, and open again returns the same workspace', async () => {
    const wt = await h.createWorktree(repo, 'feat/t-12');
    wsClose(wt.workspaceId);
    expect((await h.snapshot()).some(p => p.workspaceId === wt.workspaceId)).toBe(false);
    expect(existsSync(wt.path)).toBe(true);
    await expect(h.createWorktree(repo, 'feat/t-12')).rejects.toMatchObject({ code: 'failed', message: expect.stringContaining('already exists') });
    const opened = await h.openWorktree(wt.path);
    try {
      expect(realpathSync(opened.path)).toBe(realpathSync(wt.path));
      expect(opened.workspaceId).not.toBe(wt.workspaceId); // a new workspace, with a new id
      expect(await h.openWorktree(wt.path)).toMatchObject({ workspaceId: opened.workspaceId, rootPaneId: opened.rootPaneId });
      await expect(h.openWorktree(join(root, 'wt', 'no-such-checkout'))).rejects.toMatchObject({ code: 'failed', message: 'worktree path not found' });
    } finally {
      await h.removeWorktree(opened.workspaceId);
    }
    // The checkout removed and the branch kept: create works again on that branch.
    const recreated = await h.createWorktree(repo, 'feat/t-12');
    expect(existsSync(recreated.path)).toBe(true);
    await h.removeWorktree(recreated.workspaceId);
  }, 30000);

  test('ids are not reused while the server runs; a restart keeps pane ids on new terminals and hands a closed workspace id to the next workspace', async () => {
    const keep = await h.createWorktree(repo, 'feat/t-13');
    const closedPane = await h.splitPane(keep.rootPaneId);
    await h.closePane(closedPane);
    const nextPane = await h.splitPane(keep.rootPaneId);
    expect(nextPane).not.toBe(closedPane); // not reused while the server runs
    await h.closePane(nextPane);
    const gone = await h.createWorktree(repo, 'feat/t-14');
    wsClose(gone.workspaceId); // as a user closing it: the checkout stays
    const later = await h.createWorktree(repo, 'feat/t-15');
    expect(later.workspaceId).not.toBe(gone.workspaceId); // not reused while the server runs (ids are not decimal: w9 is followed by wA)
    await h.removeWorktree(later.workspaceId);
    const before = (await h.snapshot()).find(p => p.paneId === keep.rootPaneId)!;

    await stopServer();
    await startServer();

    const after = (await h.snapshot()).find(p => p.paneId === keep.rootPaneId)!;
    expect(after.workspaceId).toBe(before.workspaceId); // the session is restored: same workspace and pane ids
    expect(realpathSync(after.workspacePath!)).toBe(realpathSync(keep.path));
    expect(after.terminalId).not.toBe(before.terminalId); // but a new terminal: whatever ran in the pane is gone
    // After a clean stop the pane counter of a restored workspace goes on where it was.
    expect([closedPane, nextPane]).not.toContain(await h.splitPane(keep.rootPaneId));
    // The workspace counter starts again above the restored workspaces: the next workspace gets the id
    // the closed one had, for another checkout. Only its path tells the two apart.
    const stranger = await h.createWorktree(repo, 'feat/t-17');
    expect(stranger.workspaceId).toBe(gone.workspaceId);
    const pane = (await h.snapshot()).find(p => p.workspaceId === gone.workspaceId)!;
    expect(realpathSync(pane.workspacePath!)).toBe(realpathSync(stranger.path));
    expect(realpathSync(pane.workspacePath!)).not.toBe(realpathSync(gone.path));
    await h.removeWorktree(stranger.workspaceId);
    await h.removeWorktree((await h.openWorktree(gone.path)).workspaceId);
    await h.removeWorktree(keep.workspaceId);
  }, 60000);

  test('onChange resubscribes after herdr restarts and onReconnect says so; close() stops it', async () => {
    const watcher = driver();
    let n = 0;
    let reconnects = 0;
    watcher.onChange(() => n++);
    watcher.onReconnect(() => reconnects++);
    await waitFor(() => n > 0);
    const wt0 = await h.createWorktree(repo, 'feat/t-16'); // a new pane: the driver replaces its own subscription
    await h.removeWorktree(wt0.workspaceId);
    await Bun.sleep(500);
    expect(reconnects).toBe(0); // which is not a reconnect
    await stopServer();
    n = 0;
    await startServer();
    await waitFor(() => n > 0, 15000); // reconnected and told the engine to re-read
    await waitFor(() => reconnects === 1, 5000);
    watcher.close();
    await Bun.sleep(300);
    const after = n;
    const wt = await h.createWorktree(repo, 'feat/t-7');
    await h.removeWorktree(wt.workspaceId);
    await Bun.sleep(500);
    expect(n).toBe(after);
  }, 30000);
});

/*
 * herdr keeps its plugin registry in its config folder, which follows XDG_CONFIG_HOME (H1 in the
 * plan): this block runs its own server of the session with XDG_CONFIG_HOME, HERDR_CONFIG_PATH and
 * HOME all inside its temp folder, through a wrapper that sets them for every herdr command (Bun's
 * spawn does not see changes to process.env), so nothing is ever linked into the developer's herdr.
 * The folder is under /tmp: the session's socket inside it must fit in 104 bytes. The server is never
 * restarted here: herdr runs a linked plugin's startup command when its server starts.
 */
describe.skipIf(Boolean(skip))('herdr driver: focus, workspaces and plugins', () => {
  let iso = '';
  let wrapper = '';
  let proc: Server | undefined;
  let h: RealHerdr;
  const ih = (...args: string[]) => e2e.run([wrapper, '--session', SESSION, ...args]);
  const userRegistry = () => {
    const file = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'herdr', 'plugins.json');
    return existsSync(file) ? { size: statSync(file).size, mtime: statSync(file).mtimeMs } : null;
  };

  beforeAll(() => timed('herdr-driver plugins beforeAll', async () => {
    iso = realpathSync(mkdtempSync('/tmp/drover-hp-'));
    for (const d of ['cfg', 'home']) mkdirSync(join(iso, d));
    herdrConfig(iso);
    wrapper = join(iso, 'herdr');
    const env = { XDG_CONFIG_HOME: join(iso, 'cfg'), HERDR_CONFIG_PATH: join(iso, 'config.toml'), HOME: join(iso, 'home') };
    writeFileSync(wrapper, `#!/bin/sh\n${Object.entries(env).map(([k, v]) => `export ${k}=${JSON.stringify(v)}`).join('\n')}\nexec ${JSON.stringify(e2e.bin)} "$@"\n`, { mode: 0o755 });
    proc = Bun.spawn([wrapper, '--session', SESSION, 'server'], { stdout: 'ignore', stderr: 'ignore' });
    await waitFor(() => {
      try {
        return JSON.parse(ih('status', '--json')).server.running === true;
      } catch {
        return false;
      }
    }, 10_000, 'the isolated herdr server');
    for (const cmd of [['git', 'init', '-q', '-b', 'main', join(iso, 'repo')], [...git, '-C', join(iso, 'repo'), 'commit', '-q', '--allow-empty', '-m', 'init']]) {
      expect(Bun.spawnSync(cmd, { timeout: 10_000 }).exitCode).toBe(0);
    }
    h = new RealHerdr({ session: SESSION, bin: wrapper });
  }), 60_000);

  afterAll(() => timed('herdr-driver plugins afterAll', async () => {
    try {
      h?.close();
      ih('server', 'stop');
      if (proc) {
        await Promise.race([proc.exited, Bun.sleep(5000)]);
        if (!exited(proc)) proc.kill('SIGKILL');
        await proc.exited;
      }
    } finally {
      if (iso) rmSync(iso, { recursive: true, force: true });
    }
    await noneLeft(SERVER_PATTERN);
  }), 60_000);

  test('focusPane, closeWorkspace and plugin link against the test server', async () => {
    const registry = userRegistry();
    const repoDir = join(iso, 'repo');
    const wt = await h.createWorktree(repoDir, 'feat/p-1');
    // herdr opened a workspace for the main checkout too: the one drover closes when it opened it (worktrees.ts)
    const main = (await h.snapshot()).find(p => p.workspacePath && samePath(p.workspacePath, repoDir));
    expect(main).toBeDefined();
    const split = await h.splitPane(wt.rootPaneId);
    await h.focusPane(split);
    expect(JSON.parse(ih('pane', 'get', split)).result.pane.focused).toBe(true);
    await expect(h.focusPane('w999:p1')).rejects.toMatchObject({ code: 'failed', message: 'pane w999:p1 not found' });
    // what runs in a pane: only its shell, then a program typed into it
    await waitFor(() => h.paneIdle(split), 15000, 'the shell alone in the new pane');
    await h.runInPane(split, 'sleep 60');
    await waitFor(async () => !(await h.paneIdle(split)), 15000, 'sleep in the foreground');
    await expect(h.paneIdle('w999:p1')).rejects.toMatchObject({ code: 'failed' });

    // drover's own manifest, as herdr reads it; linking runs none of its commands
    expect(await h.linkPlugin(resolve(import.meta.dir, '../..'))).toEqual({ pluginId: 'drover', warnings: [] });
    const scratch = join(iso, 'plugin');
    mkdirSync(scratch);
    writeFileSync(join(scratch, 'herdr-plugin.toml'), [
      'id = "drover-e2e"', 'name = "drover-e2e"', 'version = "0.0.1"', 'min_herdr_version = "0.9.5"', 'platforms = ["macos", "linux"]',
      '[[panes]]', 'id = "board"', 'title = "e2e"', 'placement = "split"', 'command = ["/bin/sh", "-c", "sleep 60"]',
    ].join('\n'));
    expect(await h.linkPlugin(scratch)).toEqual({ pluginId: 'drover-e2e', warnings: [] });
    expect(existsSync(join(iso, 'cfg', 'herdr', 'plugins.json'))).toBe(true); // the registry is the isolated one
    expect(userRegistry()).toEqual(registry);
    expect(await h.plugins()).toEqual([
      { pluginId: 'drover', name: 'drover', panes: ['board'] }, { pluginId: 'drover-e2e', name: 'drover-e2e', panes: ['board'] },
    ]);
    const beside = await h.openPluginPane('drover-e2e', 'board', { targetPaneId: wt.rootPaneId, placement: 'split' });
    const tab = await h.openPluginPane('drover-e2e', 'board', { workspaceId: wt.workspaceId, placement: 'tab' });
    const snap = await h.snapshot();
    expect([beside, tab].map(id => snap.find(p => p.paneId === id)?.workspaceId)).toEqual([wt.workspaceId, wt.workspaceId]);
    await expect(h.openPluginPane('nope', 'board', { placement: 'tab' })).rejects.toMatchObject({ code: 'failed', message: 'plugin not found' });

    // herdr keeps a main checkout's workspace while a worktree workspace is linked to it; drover never closes the group
    expect(main!.terminalId).toBeTruthy(); // recorded with it by drover, checked again before a close
    await waitFor(() => h.paneIdle(main!.paneId), 15000, 'the main checkout pane at its shell');
    await expect(h.closeWorkspace(main!.workspaceId)).rejects.toMatchObject({ code: 'in_use', message: expect.stringContaining('linked worktree workspaces') });
    await h.removeWorktree(wt.workspaceId);
    await h.closeWorkspace(main!.workspaceId);
    expect((await h.snapshot()).some(p => p.workspaceId === main!.workspaceId)).toBe(false);
    expect(existsSync(join(repoDir, '.git'))).toBe(true); // the checkout stays
    await h.closeWorkspace(main!.workspaceId); // already gone: resolves
  }, 30000);
});
