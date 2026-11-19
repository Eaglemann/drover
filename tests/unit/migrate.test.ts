import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/store/db';
import { Repo } from '../../src/store/repo';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmpFile = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'drover-migrate-'));
  dirs.push(dir);
  return join(dir, 'drover.db');
};

const v1 = (file: string): Database => {
  const db = new Database(file);
  db.exec(readFileSync('tests/fixtures/schema-v1.sql', 'utf8'));
  return db;
};

const STOP = JSON.stringify(['more rounds', 'take over', 'cancel']);

/** A plan 1 store: one ticket, three runs, five asks, and the log entries that carried their state. */
function seedV1(file: string): void {
  const db = v1(file);
  db.run(`INSERT INTO tickets (key, project, title, state, stage_id, dry, config_json, created_at) VALUES ('S-1', 'shop', 't', 'waiting_human', 'test', 0, NULL, 1)`);
  for (const repo of ['api', 'web']) {
    db.run(`INSERT INTO worktrees (ticket, repo, path, workspace_id, root_pane_id, branch, setup_done) VALUES ('S-1', ?, ?, 'w1', 'w1:p1', 'drover/S-1', 1)`, [repo, `/wt/${repo}`]);
  }
  const run = `INSERT INTO stage_runs (id, ticket, stage_id, n, round, persona, pane_id, state, proof, summary, last_output, started_at, ended_at) VALUES (?, 'S-1', ?, ?, 1, ?, NULL, ?, NULL, NULL, NULL, 1, NULL)`;
  db.run(run, [1, 'spec', 1, 'planner', 'passed']);
  db.run(run, [2, 'build', 2, 'maker', 'working']);
  db.run(run, [3, 'test', 3, null, 'waiting_gate']);
  const ask = `INSERT INTO asks (id, ticket, run_id, type, title, body, options_json, state, answer, note, created_at, answered_at) VALUES (?, 'S-1', ?, ?, ?, '', ?, ?, ?, NULL, 1, NULL)`;
  db.run(ask, [1, 1, 'approve', 'spec ready', '[]', 'answered', 'approve']);
  db.run(ask, [2, 2, 'choice', 'build stopped: timed out', STOP, 'open', null]);
  db.run(ask, [3, null, 'approve', 'worktree for web is missing', '[]', 'open', null]);
  db.run(ask, [4, 2, 'question', 'which db?', '[]', 'answered', 'sqlite']);
  db.run(ask, [5, 3, 'task', 'test to do', '[]', 'open', null]);
  const entries: [number, string, string][] = [
    [1700000000100, 'ticket.queue', 'spec'],
    [1700000000200, 'stage.start', 'spec run 1'],
    [1700000000400, 'gate.wait', 'spec'],
    [1700000000500, 'ask.apply', '1'],
    [1700000000550, 'stage.start', 'build run 2'],
    [1700000000560, 'stage.stop', 'no progress'],
    [1700000000570, 'ticket.queue', 'build'],          // log id 7
    [1700000000580, 'stage.stop', 'timed out'],
    [1700000000700, 'ask.defer', '4'],
    [1700000000710, 'ask.deliver', '40'],               // another ask's id: not ask 4's
    [1700000000800, 'recover.ask', '3:web'],
    [1700000000810, 'worktree.keep', 'api: dirty'],
    [1700000000900, 'stage.start', 'test run 3'],
  ];
  for (const [ts, action, reason] of entries) {
    db.run(`INSERT INTO log (ts, ticket, actor, action, reason, source) VALUES (?, 'S-1', 'daemon', ?, ?, NULL)`, [ts, action, reason]);
  }
  db.close();
}

const dump = (db: Database) =>
  ['tickets', 'stage_runs', 'asks', 'worktrees', 'log', 'grants'].map(t => db.query(`SELECT * FROM ${t} ORDER BY rowid`).all());

test('a fresh store is version 2', () => expect(openDb(':memory:').query('PRAGMA user_version').get()).toEqual({ user_version: 2 }));

test('a version 1 store is migrated and keeps its rows', () => {
  const file = tmpFile(); seedV1(file);
  const db = openDb(file);
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 2 });
  const r = new Repo(db);
  expect(r.getTicket('S-1')).toMatchObject({ title: 't', state: 'waiting_human', queuedSeq: 7, budgetGrants: 0 });
  expect(r.getAsk(1)).toMatchObject({ kind: 'gate', subject: null, appliedAt: 1700000000500, answer: 'approve' });
  expect(r.getAsk(2)).toMatchObject({ kind: 'stopped_stage', appliedAt: null, state: 'open' });
  expect(r.getAsk(3)).toMatchObject({ kind: 'missing_worktree', subject: 'web' });
  expect(r.getAsk(4)).toMatchObject({ kind: 'agent', deferredAt: 1700000000700, deliveredAt: null });
  expect(r.getAsk(5)!.kind).toBe('human_stage');
  expect(r.getRun(1)).toMatchObject({ gateAt: 1700000000400, stops: 0, persona: 'planner' });
  expect(r.getRun(2)).toMatchObject({ gateAt: null, stops: 2, stopCause: 'timed out' });
  expect(r.getRun(3)).toMatchObject({ gateAt: null, stops: 0, stopCause: null, terminalId: null, tokens: null });
  expect(r.getRun(1)!.stopCause).toBeNull();
  expect(r.worktreesFor('S-1').map(w => [w.repo, w.kept])).toEqual([['api', true], ['web', false]]);
  expect(r.logFor('S-1').length).toBe(13);
  expect(r.grantsForTicket('S-1')).toEqual([]);
});

test('an agent approve ask before the gate on the same run stays the agent\'s', () => {
  const file = tmpFile();
  const db = v1(file);
  db.run(`INSERT INTO tickets (key, project, title, state, stage_id, dry, config_json, created_at) VALUES ('S-1', 'shop', 't', 'waiting_human', 'spec', 0, NULL, 1)`);
  db.run(`INSERT INTO stage_runs (id, ticket, stage_id, n, round, persona, pane_id, state, proof, summary, last_output, started_at, ended_at) VALUES (1, 'S-1', 'spec', 1, 1, 'planner', NULL, 'waiting_gate', NULL, NULL, NULL, 1, NULL)`);
  const ask = `INSERT INTO asks (id, ticket, run_id, type, title, body, options_json, state, answer, note, created_at, answered_at) VALUES (?, 'S-1', 1, 'approve', ?, '', '[]', ?, ?, NULL, 1, NULL)`;
  db.run(ask, [1, 'may I drop the table?', 'answered', 'approve']);
  db.run(ask, [2, 'spec ready', 'open', null]);
  for (const [action, reason] of [['stage.start', 'spec run 1'], ['ask.deliver', '1'], ['gate.wait', 'spec']]) {
    db.run(`INSERT INTO log (ts, ticket, actor, action, reason, source) VALUES (5, 'S-1', 'daemon', ?, ?, NULL)`, [action!, reason!]);
  }
  db.close();
  const r = new Repo(openDb(file));
  expect(r.getAsk(1)).toMatchObject({ kind: 'agent', deliveredAt: 5 });
  expect(r.getAsk(2)!.kind).toBe('gate');
});

test('migrating twice changes nothing', () => {
  const file = tmpFile(); seedV1(file);
  const first = openDb(file); const before = dump(first); first.close();
  const again = openDb(file);
  expect(dump(again)).toEqual(before);
  expect(again.query('PRAGMA user_version').get()).toEqual({ user_version: 2 });
});

test('a failed migration leaves version 1 untouched', () => {
  const file = tmpFile(); seedV1(file);
  const db = new Database(file); db.run('DROP TABLE log'); db.close();
  expect(() => openDb(file)).toThrow();
  const after = new Database(file);
  expect(after.query('PRAGMA user_version').get()).toEqual({ user_version: 1 });
  const cols = (after.query('PRAGMA table_info(asks)').all() as { name: string }[]).map(c => c.name);
  expect(cols).not.toContain('kind');
  expect(after.query(`SELECT name FROM sqlite_master WHERE name = 'grants'`).get()).toBeNull();
});

test('a newer store is refused', () => {
  const file = tmpFile(); const db = new Database(file); db.run('PRAGMA user_version = 3'); db.close();
  expect(() => openDb(file)).toThrow('this drover state was written by a newer drover (schema 3); this one reads up to 2');
});
