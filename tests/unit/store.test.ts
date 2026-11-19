import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/store/db';
import { Repo } from '../../src/store/repo';

const repo = () => new Repo(openDb(':memory:'));
const ticket = { key: 'SHOP-1', project: 'shop', title: 't', state: 'new', stageId: null, dry: false, config: null } as const;

test('ticket round trip keeps config snapshot as JSON', () => {
  const r = repo();
  r.insertTicket({ ...ticket, config: { name: 'shop' } as any });
  expect(r.getTicket('SHOP-1')!.config!.name).toBe('shop');
  r.updateTicket('SHOP-1', { state: 'queued' });
  expect(r.getTicket('SHOP-1')!.state).toBe('queued');
});
test('duplicate ticket key throws', () => {
  const r = repo(); r.insertTicket(ticket);
  expect(() => r.insertTicket(ticket)).toThrow();
});
test('runByPane returns only live runs', () => {
  const r = repo(); r.insertTicket(ticket);
  const run = r.insertRun({ ticket: 'SHOP-1', stageId: 'build', n: 1, round: 1, persona: 'm', paneId: 'w1:p2', state: 'working', proof: null, summary: null, lastOutput: null, startedAt: 1, endedAt: null });
  expect(r.runByPane('w1:p2')!.id).toBe(run.id);
  r.updateRun(run.id, { state: 'passed' });
  expect(r.runByPane('w1:p2')).toBeNull();
});
test('asks open then answered', () => {
  const r = repo(); r.insertTicket(ticket);
  const a = r.insertAsk({ ticket: 'SHOP-1', runId: null, type: 'choice', title: 'x', body: '', options: ['a', 'b'] });
  expect(r.openAsks().length).toBe(1);
  r.answerAsk(a.id, 'a', 'because');
  expect(r.openAsks().length).toBe(0);
  expect(r.getAsk(a.id)!.note).toBe('because');
});
test('log is append-only and ordered', () => {
  const r = repo();
  r.log({ ticket: 'SHOP-1', actor: 'daemon', action: 'start' });
  r.log({ ticket: 'SHOP-1', actor: 'human', action: 'pause', reason: 'lunch' });
  expect(r.logFor('SHOP-1').map(e => e.action)).toEqual(['start', 'pause']);
});
test('openDb twice on one file is harmless', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drover-'));
  try {
    const f = join(dir, 'store.db');
    openDb(f).close(); expect(() => openDb(f).close()).not.toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
