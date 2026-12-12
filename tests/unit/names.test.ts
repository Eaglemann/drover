import { afterEach, expect, test } from 'bun:test';
import { cut, notifies, quietly, runLabel, seatLabel, turnLabel, workspaceLabel } from '../../src/engine/names';
import type { Core } from '../../src/engine/core';
import type { Ticket } from '../../src/types';
import { setup, teardown } from './helpers';

afterEach(teardown);

test('labels name the ticket, the stage and who runs', () => {
  expect(workspaceLabel('DEMO-1', 'api')).toBe('DEMO-1 api');
  expect(runLabel('DEMO-1', 'build', 'minimalist')).toBe('DEMO-1 build minimalist');
  expect(seatLabel('DEMO-1', 'review', 'reviewer', 'security')).toBe('DEMO-1 review reviewer security');
  expect(turnLabel('DEMO-1')).toBe('DEMO-1 supervisor');
});

test('a label is cleaned and cut to 60 cells', () => {
  const label = runLabel('DEMO-1', 'b\x1b[31muild', 'x'.repeat(100));
  expect(label).not.toContain('\x1b');
  expect(Bun.stringWidth(label)).toBe(60);
  expect(label.endsWith('…')).toBe(true);
});

test('cut leaves a text that fits unchanged, with no padding', () => {
  expect(cut('abc', 10)).toBe('abc');
});

test('quietly logs a herdr refusal and does not throw', async () => {
  const { engine, repo } = await setup();
  const core = (engine as unknown as { core: Core }).core;
  await quietly(core, null, 'pane.rename', async () => { throw new Error('no'); });
  expect(repo.logFor(null).at(-1)).toMatchObject({ action: 'herdr.error', reason: 'pane.rename: no' });
});

test('notifications are on unless the project turns them off, and on for an older snapshot', () => {
  expect(notifies({ config: { notifications: false } } as Ticket)).toBe(false);
  expect(notifies({ config: {} } as Ticket)).toBe(true);
  expect(notifies({ config: null } as Ticket)).toBe(true);
});
