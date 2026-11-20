import { afterEach, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import type { UsageReader } from '../../src/agents/usage';
import { budgetReader, supervisorCap, supervisorOver, supervisorUsage, ticketUsage } from '../../src/engine/budget';
import { propose } from '../../src/engine/proposals';
import { atStage, liveRun, realSupervisor, teardown, withSupervisor } from './helpers';

afterEach(teardown);

/** A reader that says what `next` holds for every record, read to its end. */
function reader(next: { tokens: number; cache: number }) {
  const reads: string[] = [];
  return { reads, next, reader: { read: (_agent: string, path: string) => (reads.push(path), { ...next, behind: false }) } as unknown as UsageReader };
}

/** S-1 at build with the fake dispatcher as its supervisor, under a supervisor cap of `cap` tokens. */
const capped = (cap: number) => atStage('S-1', 'build', undefined, { ...withSupervisor(), limits: { supervisor_tokens: cap } });

test('turn tokens count for the project, never the ticket', async () => {
  const env = await realSupervisor();
  const ask = await env.raise();
  const turn = env.repo.turnsForAsk(ask.id)[0]!;
  env.repo.updateTurn(turn.id, { transcript: '/records/turn.jsonl' });
  const r = reader({ tokens: 500, cache: 40 });
  const budget = budgetReader(env.repo, env.engine, r.reader);
  await budget.refresh();
  expect(env.repo.getTurn(turn.id)).toMatchObject({ tokens: 500, cacheTokens: 40 });
  expect(supervisorUsage(env.repo, 'shop')).toEqual({ tokens: 500, cache: 40 });
  expect(ticketUsage(env.repo, 'S-1')).toBeNull(); // the build run is fake: its ticket's usage stays unknown
  r.next.tokens = 300; // a record read again from its start: never less than stored
  await budget.refresh();
  expect(env.repo.getTurn(turn.id)!.tokens).toBe(500);
  // An ended turn is read once more, then no longer.
  await env.engine.op(core => propose(core, turn.id, { askId: ask.id, none: true }));
  r.next.tokens = 700;
  await budget.refresh();
  expect(env.repo.getTurn(turn.id)!.tokens).toBe(700);
  const reads = r.reads.length;
  r.next.tokens = 900;
  await budget.refresh();
  expect(r.reads).toHaveLength(reads);
  expect(env.repo.getTurn(turn.id)!.tokens).toBe(700);
});

test('at the cap no turn starts and the live one ends over_budget', async () => {
  const env = await capped(1000);
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  const turn = env.repo.liveTurns()[0]!;
  env.repo.updateTurn(turn.id, { tokens: 1000 }); // what the budget reader stores
  expect(supervisorOver(env.repo, 'shop')).toBe(true);
  await env.engine.tick();
  expect(env.repo.getTurn(turn.id)).toMatchObject({ state: 'ended', outcome: 'over_budget' });
  expect(env.repo.logFor('S-1').find(e => e.action === 'supervisor.end')!.reason).toBe('over_budget: shop: 1,000 of 1,000 tokens');
  expect((await env.herdr.snapshot()).some(p => p.paneId === turn.paneId)).toBe(false);
  expect(env.repo.getAsk(ask.id)!.state).toBe('open'); // the ask waits for the human
  await env.engine.tick();
  expect(env.repo.turnsForAsk(ask.id)).toHaveLength(1);
  const said = env.repo.logFor(null).filter(e => e.action === 'supervisor.over_budget');
  expect(said).toMatchObject([{ actor: 'daemon', ticket: null, reason: 'shop: 1,000 of 1,000 tokens' }]);
});

test('an ask raised at the cap gets no turn, said once', async () => {
  const env = await capped(1000);
  const first = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  await env.engine.op(core => propose(core, env.repo.liveTurns()[0]!.id, { askId: first.id, none: true }));
  env.repo.updateTurn(env.repo.turnsForAsk(first.id)[0]!.id, { tokens: 1000 }); // a finished turn holds 1000
  await env.engine.answerAsk(first.id, { answer: 'jobs' });
  await env.engine.idle();
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which store?' });
  await env.engine.tick();
  expect(env.repo.turnsForAsk(ask.id)).toEqual([]);
  expect(env.repo.logFor(null).filter(e => e.action === 'supervisor.over_budget').map(e => e.reason)).toEqual(['shop: 1,000 of 1,000 tokens']);
});

test('project add again raises the cap', async () => {
  const env = await capped(1000);
  expect(supervisorCap(env.repo, 'shop')).toBe(1000);
  const first = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  env.repo.updateTurn(env.repo.liveTurns()[0]!.id, { tokens: 1000 });
  await env.engine.tick(); // ended over_budget
  await env.engine.answerAsk(first.id, { answer: 'jobs' });
  await env.engine.idle();
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which store?' });
  expect(env.repo.turnsForAsk(ask.id)).toEqual([]);
  const file = join(env.projectRoot, 'drover.yaml');
  const yaml = parse(readFileSync(file, 'utf8'));
  writeFileSync(file, stringify({ ...yaml, limits: { ...yaml.limits, supervisor_tokens: 5000 } }));
  await env.engine.addProject(env.projectRoot);
  expect(supervisorCap(env.repo, 'shop')).toBe(5000);
  expect(env.repo.turnsForAsk(ask.id)).toMatchObject([{ state: 'working' }]); // the next ask gets a turn
  // Over the cap once more: said again, as a new crossing.
  env.repo.updateTurn(env.repo.liveTurns()[0]!.id, { tokens: 4000 });
  await env.engine.tick();
  expect(env.repo.logFor(null).filter(e => e.action === 'supervisor.over_budget').map(e => e.reason))
    .toEqual(['shop: 1,000 of 1,000 tokens', 'shop: 5,000 of 5,000 tokens']);
});

test('a fake supervisor has unknown usage and no cap', async () => {
  const env = await capped(1);
  const first = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  const turn = env.repo.liveTurns()[0]!;
  const r = reader({ tokens: 10, cache: 0 });
  await budgetReader(env.repo, env.engine, r.reader).refresh();
  expect(r.reads).toEqual([]); // the fake agent keeps no session record
  expect(supervisorUsage(env.repo, 'shop')).toBeNull();
  expect(supervisorOver(env.repo, 'shop')).toBe(false);
  await env.engine.op(core => propose(core, turn.id, { askId: first.id, none: true }));
  await env.engine.answerAsk(first.id, { answer: 'jobs' });
  await env.engine.idle();
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which store?' });
  expect(env.repo.turnsForAsk(ask.id)).toMatchObject([{ state: 'working' }]);
  expect(env.repo.logFor(null).filter(e => e.action === 'supervisor.over_budget')).toEqual([]);
});
