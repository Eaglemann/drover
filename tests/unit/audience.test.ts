import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../../src/engine/engine';
import { FakePr } from '../../src/pr/fake';
import { openDb } from '../../src/store/db';
import { Repo } from '../../src/store/repo';
import { AUDIENCES, type Stage } from '../../src/types';
import { answer, atStage, checks, fakeGit, liveRun, openAsk, started, teardown, withScriptStage } from './helpers';

const temps: string[] = [];
afterEach(() => {
  teardown();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function storeFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'drover-v6-'));
  temps.push(dir);
  return join(dir, 'drover.db');
}

type Env = Awaited<ReturnType<typeof started>>;

/** A new engine on the same store and herdr, as a restarted daemon has, reconciled. */
async function restarted(env: Env, repo: Repo = env.repo): Promise<Engine> {
  await env.engine.idle();
  const engine = new Engine({ repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: d => `fake --run-dir ${d}`, pr: new FakePr(), git: fakeGit(repo) });
  await engine.reconcile();
  await engine.idle();
  return engine;
}

/** A gated stage for design, a human stage for product, then a gated stage that names no audience. */
const AUDIENCED = { stages: [
  { id: 'plan', owner: 'planner', prompt: 'prompts/intake.md', gate: 'human', audience: 'design' },
  { id: 'test', owner: 'human', instructions: 'prompts/manual-test.md', audience: 'product' },
  { id: 'review', owner: 'skeptic', prompt: 'prompts/review.md', gate: 'human' },
] };

async function pass(env: Env): Promise<void> {
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'ok' });
  await env.engine.idle();
}

// ---- the store ----

test('the three audiences, in order', () => expect(AUDIENCES).toEqual(['product', 'design', 'engineering']));

test('an ask stored without an audience is engineering; one stored with one keeps it', () => {
  const repo = new Repo(openDb(':memory:'));
  const a = { ticket: 'S-1', runId: null, type: 'question' as const, title: 'q', body: '', options: [], kind: 'agent' as const, subject: null };
  const none = repo.insertAsk(a);
  expect(none.audience).toBe('engineering');
  expect(repo.getAsk(none.id)!.audience).toBe('engineering');
  for (const audience of AUDIENCES) {
    const made = repo.insertAsk({ ...a, audience });
    expect(made.audience).toBe(audience);
    expect(repo.getAsk(made.id)!.audience).toBe(audience);
  }
});

test('a v6 store with a ticket in flight opens under v7: its open ask reads engineering and is answered as before', async () => {
  const env = await started('S-1');
  await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  const file = storeFile();
  writeFileSync(file, (env.repo as unknown as { db: Database }).db.serialize());
  const v6 = new Database(file);
  v6.run('ALTER TABLE asks DROP COLUMN audience');
  v6.run('PRAGMA user_version = 6');
  const columns = (db: Database) => (db.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[])
    .map(t => [t.name, (db.query(`PRAGMA table_info(${t.name})`).all() as { name: string }[]).map(c => c.name)]);
  const fixture = new Database(':memory:');
  fixture.exec(readFileSync('tests/fixtures/schema-v6.sql', 'utf8'));
  expect(columns(v6)).toEqual(columns(fixture)); // it is schema 6, table by table
  v6.close();

  const repo = new Repo(openDb(file));
  expect(openAsk(repo, 'S-1')).toMatchObject({ title: 'Which queue?', kind: 'agent', audience: 'engineering' });
  const engine = await restarted(env, repo);
  expect(repo.getTicket('S-1')!.state).toBe('waiting_human');
  await answer(engine, repo, 'S-1', 'the job queue');
  expect(repo.getTicket('S-1')!.state).toBe('active');
  expect(repo.openAsks()).toEqual([]);
});

test('a version 6 store is migrated to 7: each ask reads engineering, and asks has the columns of a new store', () => {
  const file = storeFile();
  const db = new Database(file);
  db.exec(readFileSync('tests/fixtures/schema-v6.sql', 'utf8'));
  const ask = `INSERT INTO asks (ticket, run_id, type, title, body, options_json, state, created_at, kind) VALUES ('S-1', 1, ?, ?, '', '[]', ?, 1, ?)`;
  db.run(ask, ['question', 'q', 'open', 'agent']);
  db.run(ask, ['approve', 'spec ready', 'answered', 'gate']);
  db.run('PRAGMA user_version = 6');
  db.close();
  const migrated = openDb(file);
  expect(migrated.query('PRAGMA user_version').get()).toEqual({ user_version: 7 });
  const r = new Repo(migrated);
  expect([r.getAsk(1), r.getAsk(2)].map(a => [a!.title, a!.audience])).toEqual([['q', 'engineering'], ['spec ready', 'engineering']]);
  const shape = (d: Database) => (d.query('PRAGMA table_info(asks)').all() as { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }[])
    .map(c => [c.name, c.type, c.notnull, c.dflt_value, c.pk]).sort();
  expect(shape(migrated)).toEqual(shape(openDb(':memory:')));
  expect(shape(migrated)).toContainEqual(['audience', 'TEXT', 1, "'engineering'", 0]);
});

test('a failed version 6 migration leaves version 6 untouched', () => {
  const file = storeFile();
  const db = new Database(file);
  db.exec(readFileSync('tests/fixtures/schema-v6.sql', 'utf8'));
  db.run('ALTER TABLE asks ADD COLUMN audience INTEGER'); // in the way of the migration
  db.run('PRAGMA user_version = 6');
  db.close();
  expect(() => openDb(file)).toThrow('duplicate column name: audience');
  expect(new Database(file).query('PRAGMA user_version').get()).toEqual({ user_version: 6 });
});

// ---- who an ask is for ----

test.each(AUDIENCES)('an agent ask for %s is stored for it', async audience => {
  const env = await started('S-1');
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'q', audience });
  expect(ask).toMatchObject({ kind: 'agent', audience });
  expect(openAsk(env.repo, 'S-1').audience).toBe(audience);
});

test('an agent ask that names no audience is engineering', async () => {
  const env = await started('S-1');
  expect(await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'choice', title: 'c', options: ['a', 'b'] })).toMatchObject({ audience: 'engineering' });
});

test('a gate and a human task take their stage\'s audience; a gate that names none is engineering', async () => {
  const env = await started('S-1', AUDIENCED);
  await pass(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate', title: 'plan ready', audience: 'design' });
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'human_stage', title: 'test to do', audience: 'product' });
  await answer(env.engine, env.repo, 'S-1', 'pass');
  await pass(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate', title: 'review ready', audience: 'engineering' });
});

test('a script stage\'s human gate takes its stage\'s audience', async () => {
  const { repo } = await atStage('S-1', 'notify', checks(), withScriptStage('scripts/ok.ts', { gate: 'human', audience: 'product' }));
  expect(openAsk(repo, 'S-1')).toMatchObject({ kind: 'gate', title: 'notify ready', audience: 'product' });
});

test('after a restart, a gate or a human task raised again takes its stage\'s audience', async () => {
  const env = await started('S-1', AUDIENCED);
  const run = liveRun(env.repo);
  env.repo.setRunState(run.id, 'waiting_gate', { proof: 'reported', summary: 'ok', endedAt: 0 }); // passed; died before its gate ask was stored
  let engine = await restarted(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ runId: run.id, kind: 'gate', audience: 'design' });
  await answer(engine, env.repo, 'S-1', 'approve');
  const task = openAsk(env.repo, 'S-1');
  expect(task).toMatchObject({ kind: 'human_stage', audience: 'product' });
  env.repo.answerAsk(task.id, 'superseded', null); // as if never stored: no usable ask on the run
  engine = await restarted({ ...env, engine });
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ runId: task.runId, kind: 'human_stage', title: 'test to do', audience: 'product' });
});

test('a ticket whose snapshot is from before the audience reaches its gate and its task as engineering', async () => {
  const env = await started('S-1', AUDIENCED);
  const config = env.repo.getTicket('S-1')!.config!;
  const strip = (stages: Stage[]) => stages.map(({ audience: _, ...s }) => s);
  env.repo.updateTicket('S-1', { config: { ...config, stages: strip(config.stages), flows: Object.fromEntries(Object.entries(config.flows).map(([n, s]) => [n, strip(s)])) } });
  expect(JSON.stringify(env.repo.getTicket('S-1')!.config)).not.toContain('audience');
  await pass(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'gate', audience: 'engineering' });
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ kind: 'human_stage', audience: 'engineering' });
});
