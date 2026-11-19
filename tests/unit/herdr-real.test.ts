import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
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

/** A fake herdr: a stub binary answering `status --json` and `api snapshot`, and a socket that acknowledges subscriptions. */
async function fakeHerdr(panes: string[]) {
  const dir = mkdtempSync('/tmp/drv-');
  const socket = join(dir, 'h.sock');
  const snap = join(dir, 'snapshot.json');
  const setPanes = (ids: string[]) => writeFileSync(snap, JSON.stringify({ result: { snapshot: {
    panes: ids.map(id => ({ pane_id: id, workspace_id: id.split(':')[0], agent_status: 'unknown' })),
  } } }));
  setPanes(panes);
  const bin = join(dir, 'herdr');
  writeFileSync(bin, `#!/bin/sh
case "$*" in
  *status*) echo '${JSON.stringify({ server: { running: true, protocol: 22, socket } })}' ;;
  *snapshot*) cat '${snap}' ;;
esac
`);
  chmodSync(bin, 0o755);
  const requests: { id: string; params: { subscriptions: object[] } }[] = [];
  const conns: Socket[] = [];
  const server = createServer(c => {
    conns.push(c);
    c.setEncoding('utf8');
    c.on('data', (d: string) => {
      for (const line of d.split('\n').filter(Boolean)) {
        const req = JSON.parse(line);
        requests.push(req);
        c.write(`${JSON.stringify({ id: req.id, result: { type: 'subscription_started' } })}\n`);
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
  return { h, requests, setPanes, push: (msg: object) => conns.at(-1)!.write(`${JSON.stringify(msg)}\n`), drop: () => conns.at(-1)!.destroy() };
}

test('onChange subscribes to lifecycle events and to the agent status of every pane, and resubscribes when a pane appears', async () => {
  const f = await fakeHerdr(['w1:p1']);
  let n = 0;
  f.h.onChange(() => n++);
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
});

test('events_lost and a dropped connection reconnect with backoff and fire after resubscribing; close() stops it', async () => {
  const f = await fakeHerdr(['w1:p1']);
  let n = 0;
  f.h.onChange(() => n++);
  await waitFor(() => n === 1);
  const lost = Date.now();
  f.push({ id: 'drover-events', error: { code: 'events_lost', message: 'events lost' } });
  await waitFor(() => f.requests.length === 2 && n === 2);
  expect(Date.now() - lost).toBeGreaterThanOrEqual(450); // first backoff step is 0.5 s
  f.drop();
  await waitFor(() => f.requests.length === 3 && n === 3);
  f.h.close();
  f.drop();
  await Bun.sleep(600);
  expect(f.requests.length).toBe(3);
  expect(n).toBe(3);
});
