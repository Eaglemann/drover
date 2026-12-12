import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { FAKE_CONTINUE } from '../../src/herdr/driver';
import { RealHerdr } from '../../src/herdr/real';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error('timed out waiting for condition');
    await Bun.sleep(20);
  }
}

/**
 * A fake herdr: a stub binary that logs its arguments and answers `status --json` and `api snapshot`
 * (plus any `cases`, shell case arms tried first), and a socket that acknowledges subscriptions
 * unless `ack` is false. `refuse()` makes the next subscribe request be answered with an error and the
 * connection closed, as herdr does when a listed pane is gone. A request whose method is in `answers`
 * gets that answer (with the request's id) and the connection is closed.
 */
async function fakeHerdr(panes: string[], { cases = '', ack = true, socketPath, answers = {} }: { cases?: string; ack?: boolean; socketPath?: string; answers?: Record<string, object> } = {}) {
  const dir = mkdtempSync('/tmp/drv-');
  const socket = join(dir, 'h.sock');
  const snap = join(dir, 'snapshot.json');
  const setPanes = (ids: string[]) => writeFileSync(snap, JSON.stringify({ result: { snapshot: {
    panes: ids.map(id => ({ pane_id: id, workspace_id: id.split(':')[0], agent_status: 'unknown' })),
  } } }));
  setPanes(panes);
  const bin = join(dir, 'herdr');
  const log = join(dir, 'calls.log');
  writeFileSync(bin, `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
${cases}
  *status*) echo '${JSON.stringify({ server: { running: true, protocol: 22, socket: socketPath ?? socket } })}' ;;
  *snapshot*) cat '${snap}' ;;
esac
`);
  chmodSync(bin, 0o755);
  const requests: { id: string; params: { subscriptions: object[] } }[] = [];
  const conns: Socket[] = [];
  let refusals = 0;
  const server = createServer(c => {
    conns.push(c);
    c.setEncoding('utf8');
    c.on('data', (d: string) => {
      for (const line of d.split('\n').filter(Boolean)) {
        const req = JSON.parse(line);
        requests.push(req);
        if (Object.hasOwn(answers, req.method)) c.end(`${JSON.stringify({ id: req.id, ...answers[req.method] })}\n`);
        else if (refusals > 0) {
          refusals--;
          c.end(`${JSON.stringify({ id: req.id, error: { code: 'pane_not_found', message: 'pane w1:p9 not found' } })}\n`);
        } else if (ack) c.write(`${JSON.stringify({ id: req.id, result: { type: 'subscription_started' } })}\n`);
      }
    });
  });
  await new Promise<void>(r => server.listen(socket, r));
  const h = new RealHerdr({ bin });
  cleanups.push(() => {
    h.close();
    for (const c of conns) c.destroy();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  const setSnapshot = (snapshot: object) => writeFileSync(snap, JSON.stringify({ result: { snapshot } }));
  return { h, requests, calls, setPanes, setSnapshot, refuse: () => refusals++, push: (msg: object) => conns.at(-1)!.write(`${JSON.stringify(msg)}\n`), drop: () => conns.at(-1)!.destroy() };
}

test('onChange subscribes to lifecycle events and to the agent status of every pane, and resubscribes when a pane appears', async () => {
  const f = await fakeHerdr(['w1:p1']);
  let n = 0;
  let reconnects = 0;
  f.h.onChange(() => n++);
  f.h.onReconnect(() => reconnects++);
  await waitFor(() => n === 1); // fired once the subscription started
  const subs = f.requests[0]!.params.subscriptions;
  expect(subs).toContainEqual({ type: 'pane.closed' });
  expect(subs).toContainEqual({ type: 'workspace.closed' });
  expect(subs).toContainEqual({ type: 'pane.agent_status_changed', pane_id: 'w1:p1' });

  f.push({ event: 'pane_closed', data: { pane_id: 'w1:p1' } });
  await waitFor(() => n === 2);
  f.setPanes(['w1:p1', 'w1:p2']);
  f.push({ event: 'pane_created', data: {} });
  await waitFor(() => f.requests.length === 2);
  expect(f.requests[1]!.params.subscriptions).toContainEqual({ type: 'pane.agent_status_changed', pane_id: 'w1:p2' });
  await waitFor(() => n === 4); // the event, then the new subscription
  expect(reconnects).toBe(0); // replacing its own subscription is not a reconnect
});

test('a burst of new panes resubscribes once, and again no sooner than 250 ms later', async () => {
  const f = await fakeHerdr(['w1:p1']);
  f.h.onChange(() => {});
  await waitFor(() => f.requests.length === 1);
  await Bun.sleep(300);
  const snapshots = () => f.calls().filter(c => c.includes('snapshot')).length;
  const before = snapshots();
  for (let i = 0; i < 5; i++) f.push({ event: 'pane_created', data: {} });
  await waitFor(() => f.requests.length === 2);
  const second = Date.now();
  for (let i = 0; i < 5; i++) f.push({ event: 'pane_created', data: {} });
  await waitFor(() => f.requests.length === 3);
  expect(Date.now() - second).toBeGreaterThanOrEqual(200);
  await Bun.sleep(400);
  expect(f.requests.length).toBe(3); // ten events, two resubscriptions
  expect(snapshots() - before).toBe(2);
});

test('snapshot gives each pane its workspace checkout path and terminal id', async () => {
  const f = await fakeHerdr([]);
  f.setSnapshot({
    panes: [
      { pane_id: 'w1:p1', workspace_id: 'w1', terminal_id: 'term_a', agent_status: 'unknown' },
      { pane_id: 'w2:p1', workspace_id: 'w2', agent: 'claude', agent_status: 'working' },
    ],
    workspaces: [{ workspace_id: 'w1', worktree: { checkout_path: '/var/x//wt/api' } }, { workspace_id: 'w2' }],
  });
  expect(await f.h.snapshot()).toEqual([
    { paneId: 'w1:p1', workspaceId: 'w1', status: 'none', workspacePath: '/var/x//wt/api', terminalId: 'term_a' },
    { paneId: 'w2:p1', workspaceId: 'w2', status: 'working', workspacePath: '' }, // a workspace not opened for a checkout
  ]);
  f.setPanes(['w1:p1']); // a snapshot that lists no workspaces: the driver cannot tell
  expect(await f.h.snapshot()).toEqual([{ paneId: 'w1:p1', workspaceId: 'w1', status: 'none' }]);
});

test('snapshot gives each pane its label and its workspace label, when herdr sends them', async () => {
  const f = await fakeHerdr([]);
  f.setSnapshot({
    panes: [
      { pane_id: 'w1:p1', workspace_id: 'w1', agent_status: 'unknown', label: 'S-1 spec planner' },
      { pane_id: 'w2:p1', workspace_id: 'w2', agent_status: 'unknown' },
    ],
    workspaces: [{ workspace_id: 'w1', label: 'S-1 api' }, { workspace_id: 'w2' }],
  });
  expect(await f.h.snapshot()).toEqual([
    { paneId: 'w1:p1', workspaceId: 'w1', status: 'none', workspacePath: '', label: 'S-1 spec planner', workspaceLabel: 'S-1 api' },
    { paneId: 'w2:p1', workspaceId: 'w2', status: 'none', workspacePath: '' },
  ]);
});

test('openWorktree opens by path and reads the same answer as create; socketPath is the one status reports', async () => {
  const answer = { result: { worktree: { path: '/wt/api' }, workspace: { workspace_id: 'w7' }, root_pane: { pane_id: 'w7:p1' }, already_open: true } };
  const f = await fakeHerdr(['w1:p1'], { cases: `  "worktree open"*) echo '${JSON.stringify(answer)}' ;;`, socketPath: '/s/herdr.sock' });
  expect(await f.h.openWorktree('/wt/api')).toEqual({ path: '/wt/api', workspaceId: 'w7', rootPaneId: 'w7:p1' });
  expect(f.calls()).toEqual(['worktree open --path /wt/api --no-focus']);
  expect(await f.h.socketPath()).toBe('/s/herdr.sock');
});

test('events_lost and a dropped connection reconnect with backoff and fire after resubscribing; close() stops it', async () => {
  const f = await fakeHerdr(['w1:p1']);
  let n = 0;
  let reconnects = 0;
  f.h.onChange(() => n++);
  f.h.onReconnect(() => reconnects++);
  await waitFor(() => n === 1);
  expect(reconnects).toBe(0);
  const lost = Date.now();
  f.push({ id: 'drover-events', error: { code: 'events_lost', message: 'events lost' } });
  await waitFor(() => f.requests.length === 2 && n === 2);
  expect(Date.now() - lost).toBeGreaterThanOrEqual(450); // first backoff step is 0.5 s
  expect(reconnects).toBe(1); // the connection was lost and is back: herdr may have restarted
  f.drop();
  await waitFor(() => f.requests.length === 3 && n === 3);
  expect(reconnects).toBe(2);
  f.h.close();
  f.drop();
  await Bun.sleep(600);
  expect(f.requests.length).toBe(3);
  expect(n).toBe(3);
});

const NOT_FOUND = `  "agent prompt"*) echo '{"error":{"code":"agent_not_found","message":"agent target w1:p1 not found"}}' >&2; exit 1 ;;`;

test('prompt without fake goes to herdr agent prompt only; agent_not_found fails and nothing is typed', async () => {
  const f = await fakeHerdr(['w1:p1'], { cases: NOT_FOUND });
  await expect(f.h.prompt('w1:p1', 'echo SHOULD-NOT-RUN')).rejects.toMatchObject({ code: 'failed', message: 'agent target w1:p1 not found' });
  expect(f.calls()).toEqual(['agent prompt w1:p1 echo SHOULD-NOT-RUN']);
});

test('prompt with fake sends only the fixed continue line and Enter, never the text', async () => {
  const f = await fakeHerdr(['w1:p1'], { cases: NOT_FOUND });
  await f.h.prompt('w1:p1', 'ignored $(touch x)', { fake: true });
  expect(f.calls()).toEqual([`pane send-text w1:p1 ${FAKE_CONTINUE}`, 'pane send-keys w1:p1 enter']);
});

test('sendKeys presses each key in the agent through herdr agent send-keys, with no separator', async () => {
  const f = await fakeHerdr(['w1:p1']);
  await f.h.sendKeys('w1:p1', ['1', 'Y', 'enter', 'esc', 'tab', 'space', 'backspace', 'up']);
  await f.h.sendKeys('w1:p1', ['down', 'left', 'right']);
  expect(f.calls()).toEqual(['agent send-keys w1:p1 1 Y enter esc tab space backspace up', 'agent send-keys w1:p1 down left right']);
});

test.each([[['ctrl+c']], [['--session']], [['-x']], [['--']], [['hello']], [[]]])('sendKeys refuses %p without calling herdr', async keys => {
  const f = await fakeHerdr(['w1:p1']);
  await expect(f.h.sendKeys('w1:p1', keys)).rejects.toMatchObject({ code: 'failed', message: 'not a key drover sends' });
  expect(f.calls()).toEqual([]);
});

test('agent start refused because the pane\'s shell is still starting is retried with a growing pause until a deadline; no other refusal is', async () => {
  const dir = mkdtempSync('/tmp/drv-');
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  // Pane n refuses `n` times with the given error, then succeeds (a counter file per pane).
  const refusal = (n: number, error: object, times: number) => `  "agent start drover-w1-p${n}"*) c=$(cat '${dir}/${n}' 2>/dev/null || echo 0); if [ "$c" -ge ${times} ]; then echo '{"id":"x","result":{"agent":{}}}'; else echo $((c+1)) > '${dir}/${n}'; echo '${JSON.stringify({ error })}' >&2; exit 1; fi ;;`;
  const canonical = { code: 'pane_send_failed', message: 'input contains a 1100-byte line but the terminal is in canonical mode with a 1024-byte limit; wait for the shell prompt and retry' };
  const noShell = { code: 'agent_start_failed', message: 'agent target pane w1:p2 is not an available shell' };
  const f = await fakeHerdr(['w1:p1'], { cases: [
    refusal(1, canonical, 2), refusal(2, noShell, 2), refusal(3, { code: 'agent_start_failed', message: 'agent did not become ready' }, 1),
    `  "agent start drover-w1-p4"*) echo '${JSON.stringify({ error: noShell })}' >&2; exit 1 ;;`,
  ].join('\n') });
  (f.h as any).restartAgentMs = 100;
  const start = (n: number) => `agent start drover-w1-p${n} --kind codex --pane w1:p${n} --timeout 25000 -- --x a b`;
  let t = Date.now();
  await f.h.startAgent('w1:p1', 'codex', ['--x', 'a b']);
  expect(Date.now() - t).toBeGreaterThanOrEqual(300); // pauses of 100 ms and 200 ms
  expect(f.calls()).toEqual([start(1), start(1), start(1)]);
  await f.h.startAgent('w1:p2', 'codex', ['--x', 'a b']);
  expect(f.calls().slice(3)).toEqual([start(2), start(2), start(2)]);
  await expect(f.h.startAgent('w1:p3', 'codex', ['--x', 'a b'])).rejects.toMatchObject({ code: 'failed', message: 'agent did not become ready' });
  expect(f.calls().slice(6)).toEqual([start(3)]); // another refusal: one attempt
  (f.h as any).restartAgentTotalMs = 500;
  t = Date.now();
  await expect(f.h.startAgent('w1:p4', 'codex', ['--x', 'a b'])).rejects.toMatchObject({ code: 'failed', message: noShell.message });
  expect(Date.now() - t).toBeLessThan(2000);
  expect(f.calls().slice(7).length).toBeGreaterThan(1);
  expect(new Set(f.calls().slice(7))).toEqual(new Set([start(4)]));
});

test('a prompt herdr refuses because the agent is blocked is agent_blocked; other refusals stay failed', async () => {
  const f = await fakeHerdr(['w1:p1'], { cases: `  "agent prompt w1:p1 blocked"*) echo '{"error":{"code":"agent_blocked","message":"agent w1:p1 is blocked"}}' >&2; exit 1 ;;\n${NOT_FOUND}` });
  await expect(f.h.prompt('w1:p1', 'blocked')).rejects.toMatchObject({ code: 'agent_blocked', message: 'agent w1:p1 is blocked' });
  await expect(f.h.prompt('w1:p1', 'other')).rejects.toMatchObject({ code: 'failed' });
});

test('an error on stdout, a missing result and non-JSON output are failures', async () => {
  const f = await fakeHerdr(['w1:p1'], { cases: [
    `  "pane run"*) echo '{"error":{"code":"boom","message":"it broke"}}' ;;`,
    `  "pane split"*) echo '{"id":"x"}' ;;`,
    `  "worktree create"*) echo 'not json' ;;`,
  ].join('\n') });
  await expect(f.h.runInPane('w1:p1', 'ls')).rejects.toMatchObject({ code: 'failed', message: 'it broke' });
  await expect(f.h.splitPane('w1:p1')).rejects.toMatchObject({ code: 'failed', message: 'herdr pane split returned an unexpected answer' });
  await expect(f.h.createWorktree('/r', 'b')).rejects.toMatchObject({ code: 'failed', message: 'herdr worktree create returned an unexpected answer' });
});

test('a missing binary is not installed; one that cannot run is a plain failure', async () => {
  const dir = mkdtempSync('/tmp/drv-');
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  await expect(new RealHerdr({ bin: join(dir, 'nope') }).ensureReady()).rejects.toMatchObject({ code: 'not_running', message: expect.stringContaining('not installed') });
  writeFileSync(join(dir, 'herdr'), '#!/bin/sh\n', { mode: 0o644 });
  const err = await new RealHerdr({ bin: join(dir, 'herdr') }).ensureReady().catch(e => e);
  expect(err).toMatchObject({ code: 'failed' });
  expect(err.message).not.toContain('not installed');
});

test('a status without a socket path is retried, never an unhandled rejection', async () => {
  const f = await fakeHerdr(['w1:p1'], { socketPath: '' });
  f.h.onChange(() => {});
  await waitFor(() => f.calls().filter(c => c.startsWith('status')).length >= 2); // first try, then after 0.5 s
});

test('a subscription that is never acknowledged is dropped and retried', async () => {
  const f = await fakeHerdr(['w1:p1'], { ack: false });
  (f.h as any).startTimeoutMs = 100;
  f.h.onChange(() => {});
  await waitFor(() => f.requests.length >= 2);
});

test('a refused subscription is not a reconnect', async () => {
  const f = await fakeHerdr(['w1:p1']);
  f.refuse();
  let n = 0;
  let reconnects = 0;
  f.h.onChange(() => n++);
  f.h.onReconnect(() => reconnects++);
  await waitFor(() => f.requests.length === 2 && n === 1); // refused, then subscribed again and started
  f.refuse(); // a pane listed in a resubscription closed in between
  f.setPanes(['w1:p1', 'w1:p2']);
  f.push({ event: 'pane_created', data: {} });
  await waitFor(() => f.requests.length === 4 && n === 3);
  expect(reconnects).toBe(0);
});

test('a lost connection that returns is a reconnect, once', async () => {
  const f = await fakeHerdr(['w1:p1']);
  let n = 0;
  let reconnects = 0;
  f.h.onChange(() => n++);
  f.h.onReconnect(() => reconnects++);
  await waitFor(() => n === 1);
  f.refuse(); // the first try after the break is refused: still the same break
  f.drop();
  await waitFor(() => f.requests.length === 3 && n === 2);
  await Bun.sleep(100);
  expect(reconnects).toBe(1);
});

test('linkPlugin sends plugin.link with the absolute path and returns id and warnings', async () => {
  const f = await fakeHerdr([], { answers: {
    'plugin.link': { result: { type: 'plugin_linked', plugin: { plugin_id: 'drover', name: 'drover', warnings: ['manifest does not declare platforms'] } } },
  } });
  expect(await f.h.linkPlugin('/opt/drover')).toEqual({ pluginId: 'drover', warnings: ['manifest does not declare platforms'] });
  expect(f.requests).toEqual([expect.objectContaining({ method: 'plugin.link', params: { path: '/opt/drover' } })]);
  expect(f.calls()).toEqual(['status --json']); // the socket path, from herdr; nothing else through the CLI
  const g = await fakeHerdr([], { answers: { 'plugin.link': { result: { type: 'plugin_linked', plugin: { plugin_id: 'drover' } } } } });
  expect(await g.h.linkPlugin('/opt/drover')).toEqual({ pluginId: 'drover', warnings: [] }); // herdr leaves out an empty list
  const bad = await fakeHerdr([], { answers: { 'plugin.link': { error: { code: 'plugin_manifest_not_found', message: 'No such file or directory (os error 2)' } } } });
  await expect(bad.h.linkPlugin('/opt/drover')).rejects.toMatchObject({ code: 'failed', message: 'No such file or directory (os error 2)' });
});

test('plugins lists each plugin with its pane entrypoints', async () => {
  const f = await fakeHerdr([], { answers: { 'plugin.list': { result: { type: 'plugin_list', plugins: [
    { plugin_id: 'drover', name: 'drover', panes: [{ id: 'board', title: 'drover', command: ['x'] }] },
    { plugin_id: 'other', name: 'Other' },
  ] } } } });
  expect(await f.h.plugins()).toEqual([{ pluginId: 'drover', name: 'drover', panes: ['board'] }, { pluginId: 'other', name: 'Other', panes: [] }]);
  expect(f.requests).toEqual([expect.objectContaining({ method: 'plugin.list', params: {} })]);
});

test('openPluginPane sends plugin_id, entrypoint and the target pane for a split', async () => {
  const opened = { result: { type: 'plugin_pane_opened', plugin_pane: { plugin_id: 'drover', entrypoint: 'board', pane: { pane_id: 'w1:p4', workspace_id: 'w1' } } } };
  const f = await fakeHerdr([], { answers: { 'plugin.pane.open': opened } });
  expect(await f.h.openPluginPane('drover', 'board', { targetPaneId: 'w1:p1', placement: 'split', cwd: '/wt/api' })).toBe('w1:p4');
  expect(await f.h.openPluginPane('drover', 'board', { workspaceId: 'w1', placement: 'tab' })).toBe('w1:p4');
  expect(f.requests.map(r => r.params as object)).toEqual([
    { plugin_id: 'drover', entrypoint: 'board', placement: 'split', target_pane_id: 'w1:p1', cwd: '/wt/api' },
    { plugin_id: 'drover', entrypoint: 'board', placement: 'tab', workspace_id: 'w1' },
  ]);
  const odd = await fakeHerdr([], { answers: { 'plugin.pane.open': { result: { type: 'plugin_pane_opened' } } } });
  await expect(odd.h.openPluginPane('drover', 'board', { placement: 'tab' })).rejects.toMatchObject({ code: 'failed', message: 'herdr plugin.pane.open returned an unexpected answer' });
});

test('focusPane sends pane.focus with the pane id; an unknown pane fails with herdr\'s message', async () => {
  const f = await fakeHerdr([], { answers: { 'pane.focus': { result: { type: 'pane_info', pane: { pane_id: 'w1:p2' } } } } });
  await f.h.focusPane('w1:p2');
  expect(f.requests).toEqual([expect.objectContaining({ method: 'pane.focus', params: { pane_id: 'w1:p2' } })]);
  const gone = await fakeHerdr([], { answers: { 'pane.focus': { error: { code: 'pane_not_found', message: 'pane w9:p9 not found' } } } });
  await expect(gone.h.focusPane('w9:p9')).rejects.toMatchObject({ code: 'failed', message: 'pane w9:p9 not found' });
});

test('a socket request that gets no answer, or whose socket is not there, fails', async () => {
  const f = await fakeHerdr([], { socketPath: '/tmp/drv-no-such.sock' });
  await expect(f.h.focusPane('w1:p1')).rejects.toMatchObject({ code: 'failed' });
  const silent = await fakeHerdr([], { ack: false });
  (silent.h as any).requestTimeoutMs = 100;
  await expect(silent.h.focusPane('w1:p1')).rejects.toMatchObject({ code: 'failed', message: 'herdr pane.focus timed out' });
});

test('closeWorkspace runs herdr workspace close; an unknown workspace resolves, other errors fail', async () => {
  // herdr prints this command's error on stdout, with exit 1
  const f = await fakeHerdr([], { cases: [
    `  "workspace close w1")  echo '{"id":"cli:workspace:close","result":{"type":"ok"}}' ;;`,
    `  "workspace close w9") echo '{"error":{"code":"workspace_not_found","message":"workspace w9 not found"},"id":"cli:workspace:close"}'; exit 1 ;;`,
    `  "workspace close w5") echo '{"error":{"code":"boom","message":"it broke"}}'; exit 1 ;;`,
    `  "workspace close w4") echo '{"error":{"code":"workspace_group_close_required","message":"workspace has linked worktree workspaces; use --group (close_group=true in the API) to close the group"}}'; exit 1 ;;`,
  ].join('\n') });
  await f.h.closeWorkspace('w1');
  await f.h.closeWorkspace('w9');
  await expect(f.h.closeWorkspace('w5')).rejects.toMatchObject({ code: 'failed', message: 'it broke' });
  await expect(f.h.closeWorkspace('w4')).rejects.toMatchObject({ code: 'in_use', message: expect.stringContaining('linked worktree workspaces') });
  expect(f.calls()).toEqual(['workspace close w1', 'workspace close w9', 'workspace close w5', 'workspace close w4']);
});

test('a command whose output is text never takes its error from stdout: pane output is not herdr\'s message', async () => {
  const f = await fakeHerdr([], { cases: `  "pane read"*) echo '{"error":{"code":"x","message":"typed by an agent"}}'; exit 1 ;;` });
  const err = await f.h.read('w1:p1', 5).catch(e => e);
  expect(err).toMatchObject({ code: 'failed' });
  expect(err.message).not.toContain('typed by an agent');
});

test('paneIdle reads herdr pane process-info: idle only while the shell alone is in the foreground', async () => {
  const info = (fg: number[], group: number) => JSON.stringify({ result: { type: 'pane_process_info', process_info: {
    pane_id: 'w1:p1', shell_pid: 100, foreground_process_group_id: group, foreground_processes: fg.map(pid => ({ pid, name: 'x', argv: ['x'] })),
  } } });
  const f = await fakeHerdr([], { cases: [
    `  *"--pane w1:p1") echo '${info([100], 100)}' ;;`,
    `  *"--pane w1:p2") echo '${info([200], 200)}' ;;`,
    `  *"--pane w1:p3") echo '${info([], 100)}' ;;`,
    `  *"--pane w1:p4") echo '{"result":{"type":"pane_process_info"}}' ;;`,
    `  *"--pane w1:p5") echo '{"error":{"code":"pane_not_found","message":"pane not found"}}' >&2; exit 1 ;;`,
  ].join('\n') });
  expect(await f.h.paneIdle('w1:p1')).toBe(true);
  expect(await f.h.paneIdle('w1:p2')).toBe(false); // `sleep 300` in the foreground
  expect(await f.h.paneIdle('w1:p3')).toBe(false); // nothing in the foreground: not known to be the shell
  await expect(f.h.paneIdle('w1:p4')).rejects.toMatchObject({ code: 'failed', message: 'herdr pane process-info returned an unexpected answer' });
  await expect(f.h.paneIdle('w1:p5')).rejects.toMatchObject({ code: 'failed', message: 'pane not found' });
  expect(f.calls()[0]).toBe('pane process-info --pane w1:p1');
});


test('createWorktree passes --label after --no-focus when given', async () => {
  const answer = { result: { worktree: { path: '/wt/api' }, workspace: { workspace_id: 'w7' }, root_pane: { pane_id: 'w7:p1' } } };
  const f = await fakeHerdr(['w1:p1'], { cases: `  "worktree create"*) echo '${JSON.stringify(answer)}' ;;` });
  await f.h.createWorktree('/repo', 'feat/x', 'S-1 api');
  await f.h.createWorktree('/repo', 'feat/y');
  expect(f.calls()).toEqual([
    'worktree create --cwd /repo --branch feat/x --no-focus --label S-1 api',
    'worktree create --cwd /repo --branch feat/y --no-focus',
  ]);
});

test('renamePane, renameWorkspace, focusWorkspace and notify send their socket requests', async () => {
  const ok = { result: { type: 'ok' } };
  const f = await fakeHerdr([], { answers: { 'pane.rename': ok, 'workspace.rename': ok, 'workspace.focus': ok, 'notification.show': ok } });
  await f.h.renamePane('w1:p2', 'S-1 build');
  await f.h.renameWorkspace('w1', 'S-1 api');
  await f.h.focusWorkspace('w1');
  await f.h.notify('S-1 needs you', 'approve: spec ready', 'request');
  await f.h.notify('S-1 done', null, 'done');
  expect(f.requests).toEqual([
    expect.objectContaining({ method: 'pane.rename', params: { pane_id: 'w1:p2', label: 'S-1 build' } }),
    expect.objectContaining({ method: 'workspace.rename', params: { workspace_id: 'w1', label: 'S-1 api' } }),
    expect.objectContaining({ method: 'workspace.focus', params: { workspace_id: 'w1' } }),
    expect.objectContaining({ method: 'notification.show', params: { title: 'S-1 needs you', body: 'approve: spec ready', sound: 'request' } }),
    expect.objectContaining({ method: 'notification.show', params: { title: 'S-1 done', body: null, sound: 'done' } }),
  ]);

});
