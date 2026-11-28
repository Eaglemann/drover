import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardView } from '../../src/engine/views';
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

test('a fresh store is version 6', () => expect(openDb(':memory:').query('PRAGMA user_version').get()).toEqual({ user_version: 6 }));

test('a version 1 store goes through every migration and keeps its rows', () => {
  const file = tmpFile(); seedV1(file);
  const db = openDb(file);
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 6 });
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

/** A v1 store with ticket S-1 and the given runs ([id, stage, n, persona]), asks ([id, runId, type, answer]) and log entries. */
function seedSmall(file: string, runs: [number, string, number, string | null][], asks: [number, number, string, string | null][], entries: [string, string][]): void {
  const db = v1(file);
  db.run(`INSERT INTO tickets (key, project, title, state, stage_id, dry, config_json, created_at) VALUES ('S-1', 'shop', 't', 'waiting_human', NULL, 0, NULL, 1)`);
  for (const [id, stage, n, persona] of runs) {
    db.run(`INSERT INTO stage_runs (id, ticket, stage_id, n, round, persona, pane_id, state, proof, summary, last_output, started_at, ended_at) VALUES (?, 'S-1', ?, ?, 1, ?, NULL, 'working', NULL, NULL, NULL, 1, NULL)`, [id, stage, n, persona]);
  }
  for (const [id, runId, type, answer] of asks) {
    db.run(`INSERT INTO asks (id, ticket, run_id, type, title, body, options_json, state, answer, note, created_at, answered_at) VALUES (?, 'S-1', ?, ?, 'x', '', '[]', ?, ?, NULL, 1, NULL)`, [id, runId, type, answer === null ? 'open' : 'answered', answer]);
  }
  for (const [action, reason] of entries) {
    db.run(`INSERT INTO log (ts, ticket, actor, action, reason, source) VALUES (5, 'S-1', 'daemon', ?, ?, NULL)`, [action, reason]);
  }
  db.close();
}

test('an agent\'s own approve on a run that reached its gate stays the agent\'s', () => {
  const file = tmpFile();
  seedSmall(file,
    [[1, 'spec', 1, 'planner'], [2, 'build', 2, 'maker']],
    // Run 1: the agent's approve, delivered, then the gate's own ask. Run 2: the agent's approve, delivered,
    // is the run's last ask: the daemon stopped after gate.wait and before the gate's ask was stored.
    [[1, 1, 'approve', 'approve'], [2, 1, 'approve', null], [3, 2, 'approve', 'approve']],
    [['stage.start', 'spec run 1'], ['ask.deliver', '1'], ['gate.wait', 'spec'],
     ['stage.start', 'build run 2'], ['ask.deliver', '3'], ['gate.wait', 'build']]);
  const r = new Repo(openDb(file));
  expect(r.getAsk(1)).toMatchObject({ kind: 'agent', deliveredAt: 5 });
  expect(r.getAsk(2)!.kind).toBe('gate');
  expect(r.getAsk(3)).toMatchObject({ kind: 'agent', deliveredAt: 5, appliedAt: null });
  expect(r.getRun(2)!.gateAt).toBe(5);
});

test('a run\'s entries end where the ticket\'s next run starts', () => {
  const file = tmpFile();
  seedSmall(file,
    [[1, 'build', 1, 'maker'], [2, 'build', 2, 'maker'], [3, 'review', 3, 'critic']],
    [[1, 1, 'approve', 'approve'], [2, 2, 'approve', null]],
    // Run 1 stops twice, the second time by recovery, and is restarted; only run 2 reaches its gate.
    [['stage.start', 'build run 1'], ['stage.stop', 'no progress'], ['recover.stop', 'run 1: daemon restarted'],
     ['stage.start', 'build run 2'], ['gate.wait', 'build'],
     ['stage.start', 'review run 3'], ['stage.stop', 'timed out']]);
  const r = new Repo(openDb(file));
  expect(r.getRun(1)).toMatchObject({ gateAt: null, stops: 2, stopCause: 'interrupted' });
  expect(r.getRun(2)).toMatchObject({ gateAt: 5, stops: 0, stopCause: null });
  expect(r.getRun(3)).toMatchObject({ gateAt: null, stops: 1, stopCause: 'timed out' });
  expect(r.getAsk(1)!.kind).toBe('agent');
  expect(r.getAsk(2)!.kind).toBe('gate');
});

test('queueTicket on a migrated store comes after the migrated tickets', () => {
  const file = tmpFile(); seedV1(file);
  const r = new Repo(openDb(file));
  r.insertTicket({ key: 'S-2', project: 'shop', title: 't', state: 'new', stageId: null, dry: false, config: null, queuedSeq: null, budgetGrants: 0, auto: null, takenOver: false, kind: 'ticket', flow: null });
  r.queueTicket('S-2');
  expect(r.getTicket('S-2')!.queuedSeq).toBeGreaterThan(r.getTicket('S-1')!.queuedSeq!);
});

test('a store at version 0 with tables is refused with a clear message', () => {
  const file = tmpFile();
  const db = v1(file); db.run('PRAGMA user_version = 0'); db.close();
  expect(() => openDb(file)).toThrow('this drover state has schema 0, which no migration reads');
  const after = new Database(file);
  expect(after.query('PRAGMA user_version').get()).toEqual({ user_version: 0 });
});

test('migrating twice changes nothing', () => {
  const file = tmpFile(); seedV1(file);
  const first = openDb(file); const before = dump(first); first.close();
  const again = openDb(file);
  expect(dump(again)).toEqual(before);
  expect(again.query('PRAGMA user_version').get()).toEqual({ user_version: 6 });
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

test('a newer store is refused and left as it was', () => {
  const file = tmpFile(); const db = new Database(file); db.run('PRAGMA user_version = 7'); db.close();
  expect(() => openDb(file)).toThrow('written by a newer drover (schema 7)');
  expect(new Database(file).query('PRAGMA user_version').get()).toEqual({ user_version: 7 });
});

const v2 = (file: string): Database => {
  const db = new Database(file);
  db.exec(readFileSync('tests/fixtures/schema-v2.sql', 'utf8'));
  db.run('PRAGMA user_version = 2');
  return db;
};

function seedV2(file: string): void {
  const db = v2(file);
  db.run(`INSERT INTO projects (name, path) VALUES ('shop', '/p')`);
  db.run(`INSERT INTO tickets (key, project, title, state, stage_id, dry, config_json, created_at, queued_seq, budget_grants) VALUES ('S-1', 'shop', 't', 'active', 'build', 0, NULL, 1, 3, 1)`);
  db.run(`INSERT INTO stage_runs (id, ticket, stage_id, n, round, persona, state, started_at) VALUES (1, 'S-1', 'build', 1, 1, 'maker', 'working', 1)`);
  db.run(`INSERT INTO asks (id, ticket, run_id, type, title, body, options_json, state, created_at) VALUES (1, 'S-1', 1, 'question', 'which db?', '', '[]', 'open', 1)`);
  db.run(`INSERT INTO grants (id, ticket, run_id, kind, key, detail, state, ask_id, created_at) VALUES (1, 'S-1', 1, 'once', 'shell:ls', '{}', 'granted', NULL, 1)`);
  db.run(`INSERT INTO worktrees (ticket, repo, path, workspace_id, root_pane_id, branch, setup_done, kept) VALUES ('S-1', 'api', '/wt/api', 'w1', 'w1:p1', 'drover/S-1', 1, 0)`);
  db.run(`INSERT INTO log (ts, ticket, actor, action, reason, source) VALUES (5, 'S-1', 'daemon', 'stage.start', 'build run 1', NULL)`);
  db.run(`INSERT INTO meta (key, value) VALUES ('herdr_session', 'drover-test')`);
  db.close();
}

test('a version 2 store is migrated and keeps its rows', () => {
  const file = tmpFile(); seedV2(file);
  const db = openDb(file);
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 6 });
  const r = new Repo(db);
  expect(r.getProject('shop')).toEqual({ name: 'shop', path: '/p', auto: false, supervisorTokens: null, defaultFlow: null });
  expect(r.getTicket('S-1')).toMatchObject({ state: 'active', auto: null, takenOver: false, queuedSeq: 3, budgetGrants: 1 });
  expect(r.openAsks().length).toBe(1);
  expect(r.getRun(1)).toMatchObject({ persona: 'maker', state: 'working' });
  expect(r.liveTurns()).toEqual([]);
  expect(r.mainWorkspaces()).toEqual([]);
  expect(r.grantsForTicket('S-1')).toMatchObject([{ id: 1, runId: 1, kind: 'once', key: 'shell:ls', state: 'granted' }]);
  expect(r.worktreesFor('S-1')).toMatchObject([{ repo: 'api', path: '/wt/api', branch: 'drover/S-1', setupDone: true, kept: false }]);
  expect(r.logFor('S-1')).toMatchObject([{ action: 'stage.start', reason: 'build run 1' }]);
  expect(r.getMeta('herdr_session')).toBe('drover-test');
});

test('a version 2 store migrates to main_workspaces with terminal_id', () => {
  const file = tmpFile(); seedV2(file);
  const db = openDb(file);
  expect((db.query('PRAGMA table_info(main_workspaces)').all() as { name: string }[]).map(c => c.name)).toEqual(['repo_path', 'workspace_id', 'terminal_id']);
  const r = new Repo(db);
  r.recordMainWorkspace('/r/api', 'w3', 'term_7');
  expect(r.mainWorkspaces()).toEqual([{ repoPath: '/r/api', workspaceId: 'w3', terminalId: 'term_7' }]);
  // The supervisor's tables come with the indexes `supervise` and the board read them by, as in a new store.
  const indexes = (db.query(`SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_proposals_ask', 'idx_turns_project', 'idx_turns_ask') ORDER BY name`).all() as { name: string }[]).map(i => i.name);
  expect(indexes).toEqual(['idx_proposals_ask', 'idx_turns_ask', 'idx_turns_project']);
});

test('a failed version 2 migration leaves version 2 untouched', () => {
  const file = tmpFile(); seedV2(file);
  const db = new Database(file); db.run('ALTER TABLE tickets ADD COLUMN auto INTEGER'); db.close();
  expect(() => openDb(file)).toThrow();
  const after = new Database(file);
  expect(after.query('PRAGMA user_version').get()).toEqual({ user_version: 2 });
  expect(after.query(`SELECT name FROM sqlite_master WHERE name = 'proposals'`).get()).toBeNull();
  expect((after.query('PRAGMA table_info(projects)').all() as { name: string }[]).map(c => c.name)).toEqual(['name', 'path']);
});

const v3 = (file: string): Database => {
  const db = new Database(file);
  db.exec(readFileSync('tests/fixtures/schema-v3.sql', 'utf8'));
  db.run('PRAGMA user_version = 3');
  return db;
};

/** A snapshot as plan 3 wrote it: none of schema 4's config fields. */
const V3_CONFIG = {
  name: 'shop', root: '/p', repos: { api: '/p/api' }, branch: 'feat/{key}-{slug}',
  limits: { maxActiveTickets: 5, maxAgents: 8, tokensPerTicket: 2000000, supervisorTokens: 2000000 },
  neverAuto: [], askFirst: {}, prompts: {},
  personas: {
    planner: { name: 'planner', agent: 'fake', can: ['read_code', 'edit_docs'], prompt: '' },
    minimalist: { name: 'minimalist', agent: 'fake', can: ['read_code', 'edit_code'], prompt: '' },
  },
  stages: [{ id: 'intake', owner: 'planner', maxAttempts: 3, timeoutMin: 60 }, { id: 'build', owner: 'minimalist', maxAttempts: 3, timeoutMin: 60 }],
};

/** A plan 3 store: a project, S-1 active with a config snapshot, S-2 new without one, a run, an open ask, a turn, a proposal, a main workspace. */
function seedV3(file: string): void {
  const db = v3(file);
  db.run(`INSERT INTO projects (name, path, auto, supervisor_tokens) VALUES ('shop', '/p', 1, 500)`);
  const ticket = `INSERT INTO tickets (key, project, title, state, stage_id, dry, config_json, created_at, queued_seq, budget_grants, auto, taken_over) VALUES (?, 'shop', 't', ?, ?, 0, ?, ?, ?, 0, NULL, 0)`;
  db.run(ticket, ['S-1', 'active', 'build', JSON.stringify(V3_CONFIG), 1, 3]);
  db.run(ticket, ['S-2', 'new', null, null, 2, null]);
  db.run(`INSERT INTO stage_runs (id, ticket, stage_id, n, round, persona, state, started_at, tokens) VALUES (1, 'S-1', 'build', 1, 1, 'minimalist', 'working', 1, 40)`);
  db.run(`INSERT INTO asks (id, ticket, run_id, type, title, body, options_json, state, created_at) VALUES (1, 'S-1', 1, 'question', 'which db?', '', '[]', 'open', 1)`);
  db.run(`INSERT INTO supervisor_runs (id, project, ticket, ask_id, persona, state, outcome, started_at, ended_at) VALUES (1, 'shop', 'S-1', 1, 'dispatcher', 'ended', 'proposed', 1, 2)`);
  db.run(`INSERT INTO proposals (id, ask_id, turn_id, answer, source, source_ok, state, created_at) VALUES (1, 1, 1, 'sqlite', 'spec.md', 1, 'open', 2)`);
  db.run(`INSERT INTO main_workspaces (repo_path, workspace_id, terminal_id) VALUES ('/p/api', 'w3', 'term_7')`);
  db.close();
}

test('a version 3 store is migrated and keeps its rows', () => {
  const file = tmpFile(); seedV3(file);
  const db = openDb(file);
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 6 });
  const r = new Repo(db);
  expect(r.getTicket('S-1')).toMatchObject({ state: 'active', kind: 'ticket', flow: 'default', stageId: 'build', queuedSeq: 3 });
  expect(r.getTicket('S-2')).toMatchObject({ state: 'new', kind: 'ticket', flow: null });
  expect(r.liveSeats()).toEqual([]); expect(r.prsFor('S-1')).toEqual([]); expect(r.holds()).toEqual([]);
  expect(r.openAsks().length).toBe(1); expect(r.proposalFor(1)).not.toBeNull();
  expect(r.getRun(1)).toMatchObject({ persona: 'minimalist', state: 'working', tokens: 40, audit: null, lastTrees: null, session: null, limited: 0, limitUntil: null });
  // No default flow is known for a project of before: the board takes each ticket's own flow for it, so none is in a flow row.
  expect(r.getProject('shop')).toEqual({ name: 'shop', path: '/p', auto: true, supervisorTokens: 500, defaultFlow: null });
  expect(boardView(r).projects[0]).toMatchObject({ tickets: [{ key: 'S-1' }], flows: [] });
  expect(r.getTurn(1)).toMatchObject({ state: 'ended', outcome: 'proposed' });
  expect(r.mainWorkspaces()).toEqual([{ repoPath: '/p/api', workspaceId: 'w3', terminalId: 'term_7' }]);
});

test('a migrated store has the tables, columns and index of a new one', () => {
  const file = tmpFile(); seedV3(file);
  const shape = (db: Database) => ['tickets', 'stage_runs', 'seats', 'prs', 'limit_holds'].map(t =>
    (db.query(`PRAGMA table_info(${t})`).all() as { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }[])
      .map(c => [c.name, c.type, c.notnull, c.dflt_value, c.pk]).sort());
  const migrated = openDb(file);
  expect(shape(migrated)).toEqual(shape(openDb(':memory:')));
  expect(migrated.query(`SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = 'idx_seats_run'`).get()).toEqual({ tbl_name: 'seats' });
});

test('a snapshot written before this plan reads with the new fields filled', () => {
  const file = tmpFile(); seedV3(file);
  const r = new Repo(openDb(file));
  const c = r.getTicket('S-1')!.config!;
  expect(c.stages.map(s => s.id)).toEqual(['intake', 'build']);
  expect(c.flows).toEqual({ default: c.stages }); expect(c.defaultFlow).toBe('default'); expect(c.resume).toBe(true);
  expect(c.limits).toMatchObject({ maxAgents: 8, billing: { claude: 'subscription', codex: 'subscription', fake: 'subscription' }, warnAt: 80, limitProbeMin: 30 });
  expect(c.stages.every(s => s.selfAudit === false)).toBe(true);
  expect(r.listTickets().find(t => t.key === 'S-1')!.config).toEqual(c);
});

test('a snapshot written before this plan reads with drift.linters true', () => { // plan 5, P22
  const file = tmpFile(); seedV3(file);
  const r = new Repo(openDb(file));
  expect(r.getTicket('S-1')!.config!.drift).toEqual({ linters: true });
  expect(r.listTickets().find(t => t.key === 'S-1')!.config!.drift).toEqual({ linters: true });
  // A plan 4 snapshot too (it has its flows, and no drift), and one that says false keeps it.
  const { drift: _, ...plan4 } = { ...r.getTicket('S-1')!.config!, drift: undefined };
  r.updateTicket('S-1', { config: plan4 as never });
  expect(r.getTicket('S-1')!.config).toEqual({ ...plan4, drift: { linters: true } } as never);
  r.updateTicket('S-1', { config: { ...r.getTicket('S-1')!.config!, drift: { linters: false } } });
  expect(r.getTicket('S-1')!.config!.drift).toEqual({ linters: false });
});

test('a failed version 3 migration leaves version 3 untouched', () => {
  const file = tmpFile(); seedV3(file);
  const db = new Database(file); db.run('ALTER TABLE stage_runs ADD COLUMN session TEXT'); db.close();
  expect(() => openDb(file)).toThrow();
  const after = new Database(file);
  expect(after.query('PRAGMA user_version').get()).toEqual({ user_version: 3 });
  expect(after.query(`SELECT name FROM sqlite_master WHERE name = 'seats'`).get()).toBeNull();
  expect((after.query('PRAGMA table_info(tickets)').all() as { name: string }[]).map(c => c.name)).not.toContain('kind');
});

test('a version 1 store goes through all four migrations', () => {
  const file = tmpFile();
  const seed = v1(file);
  seed.run(`INSERT INTO projects (name, path) VALUES ('shop', '/p')`);
  seed.run(`INSERT INTO tickets (key, project, title, state, stage_id, dry, config_json, created_at) VALUES ('T-1', 'shop', 't', 'new', NULL, 0, NULL, 1)`);
  seed.close();
  const db = openDb(file);
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 6 });
  const r = new Repo(db);
  expect(r.getTicket('T-1')).toMatchObject({ state: 'new', kind: 'ticket', flow: null, auto: null, takenOver: false });
  expect(r.liveTurns()).toEqual([]); expect(r.liveSeats()).toEqual([]);
});

const v4 = (file: string): Database => {
  const db = new Database(file);
  db.exec(readFileSync('tests/fixtures/schema-v4.sql', 'utf8'));
  db.run('PRAGMA user_version = 4');
  return db;
};

/** A plan 4 store: a project, S-1 active with a config snapshot, a run, a seat, a pr row, a limit hold, an answered gate ask and an open grant ask. */
function seedV4(file: string): void {
  const db = v4(file);
  db.run(`INSERT INTO projects (name, path, auto, supervisor_tokens, default_flow) VALUES ('shop', '/p', 0, NULL, 'default')`);
  db.run(`INSERT INTO tickets (key, project, title, state, stage_id, dry, config_json, created_at, kind, flow) VALUES ('S-1', 'shop', 't', 'active', 'build', 0, ?, 1, 'ticket', 'default')`, [JSON.stringify(V3_CONFIG)]);
  db.run(`INSERT INTO stage_runs (id, ticket, stage_id, n, round, persona, state, started_at) VALUES (1, 'S-1', 'build', 1, 1, 'minimalist', 'working', 1)`);
  db.run(`INSERT INTO seats (id, ticket, run_id, role, persona, try, round, state, started_at) VALUES (1, 'S-1', 1, 'reviewer', 'skeptic', 1, 1, 'working', 1)`);
  db.run(`INSERT INTO prs (ticket, repo, branch, remote, state, seen_json, updated_at) VALUES ('S-1', 'api', 'feat/S-1', 'origin', 'new', '{"comments":[],"failedHead":null}', 1)`);
  db.run(`INSERT INTO limit_holds (kind, since) VALUES ('claude', 1)`);
  const ask = `INSERT INTO asks (id, ticket, run_id, type, title, body, options_json, state, answer, note, created_at, answered_at, kind) VALUES (?, 'S-1', 1, 'approve', ?, '', '[]', ?, ?, ?, 1, ?, ?)`;
  db.run(ask, [1, 'spec ready', 'answered', 'approve', 'ok', 1000, 'gate']);
  db.run(ask, [2, 'may I change the schema?', 'open', null, null, null, 'grant']);
  db.close();
}

test('a version 4 store is migrated and keeps its rows', () => {
  const file = tmpFile(); seedV4(file);
  const db = openDb(file);
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 6 });
  const r = new Repo(db);
  expect(r.getAsk(1)).toMatchObject({ state: 'answered', answer: 'approve', note: 'ok', why: null, answeredAt: 1000 });
  expect(r.openAsks().map(a => [a.kind, a.why])).toEqual([['grant', null]]);
  expect(r.liveSeats().length).toBe(1); expect(r.prsFor('S-1').length).toBe(1); expect(r.holds().length).toBe(1);
  expect(r.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'build', flow: 'default' });
  expect(r.getRun(1)).toMatchObject({ persona: 'minimalist', state: 'working' });
});

test('a migrated version 4 store has the asks columns of a new one', () => {
  const file = tmpFile(); seedV4(file);
  const shape = (db: Database) => (db.query('PRAGMA table_info(asks)').all() as { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }[])
    .map(c => [c.name, c.type, c.notnull, c.dflt_value, c.pk]).sort();
  expect(shape(openDb(file))).toEqual(shape(openDb(':memory:')));
});

test('the version 4 fixture is the schema as it was: it has no why', () => {
  const db = v4(tmpFile());
  expect((db.query('PRAGMA table_info(asks)').all() as { name: string }[]).map(c => c.name)).not.toContain('why');
});

test('a failed version 4 migration leaves version 4 untouched', () => {
  const file = tmpFile(); seedV4(file);
  const db = new Database(file); db.run('ALTER TABLE asks ADD COLUMN why TEXT'); db.close();
  expect(() => openDb(file)).toThrow();
  expect(new Database(file).query('PRAGMA user_version').get()).toEqual({ user_version: 4 });
});
