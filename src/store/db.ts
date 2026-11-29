import { Database } from 'bun:sqlite';

export const SCHEMA_VERSION = 7;

const SUPERVISOR_TABLES = `
CREATE TABLE supervisor_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, ticket TEXT NOT NULL, ask_id INTEGER NOT NULL, persona TEXT NOT NULL,
  pane_id TEXT, terminal_id TEXT, state TEXT NOT NULL, outcome TEXT, transcript TEXT, tokens INTEGER, cache_tokens INTEGER,
  started_at INTEGER NOT NULL, ended_at INTEGER
);
CREATE INDEX idx_turns_ask ON supervisor_runs (ask_id);
CREATE TABLE proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ask_id INTEGER NOT NULL, turn_id INTEGER NOT NULL, answer TEXT NOT NULL,
  source TEXT NOT NULL, source_ok INTEGER NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX idx_proposals_ask ON proposals (ask_id);
CREATE INDEX idx_turns_project ON supervisor_runs (project);
CREATE TABLE main_workspaces (repo_path TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, terminal_id TEXT NOT NULL);
`;

const REVIEW_TABLES = `
CREATE TABLE seats (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT NOT NULL, run_id INTEGER NOT NULL, role TEXT NOT NULL, persona TEXT NOT NULL,
  try INTEGER NOT NULL, round INTEGER NOT NULL, pane_id TEXT, terminal_id TEXT, state TEXT NOT NULL, outcome TEXT, transcript TEXT,
  tokens INTEGER, cache_tokens INTEGER, started_at INTEGER, ended_at INTEGER
);
CREATE INDEX idx_seats_run ON seats (run_id);
CREATE TABLE prs (
  ticket TEXT NOT NULL, repo TEXT NOT NULL, branch TEXT NOT NULL, remote TEXT NOT NULL, remote_url TEXT, state TEXT NOT NULL,
  url TEXT, number INTEGER, head TEXT, seen_json TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (ticket, repo)
);
CREATE TABLE limit_holds (kind TEXT PRIMARY KEY, since INTEGER NOT NULL, resets_at INTEGER, probe_at INTEGER, asked INTEGER NOT NULL DEFAULT 0);
`;

const RULES_TABLE = `
CREATE TABLE rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, persona TEXT NOT NULL, repo TEXT NOT NULL, dir TEXT NOT NULL,
  command TEXT NOT NULL, lifts TEXT NOT NULL, root TEXT NOT NULL, why TEXT NOT NULL, ask_id INTEGER NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE (project, persona, repo, dir, command, lifts)
);
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (name TEXT PRIMARY KEY, path TEXT NOT NULL, auto INTEGER NOT NULL DEFAULT 0, supervisor_tokens INTEGER, default_flow TEXT);
CREATE TABLE IF NOT EXISTS tickets (
  key TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL,
  stage_id TEXT, dry INTEGER NOT NULL, config_json TEXT, created_at INTEGER NOT NULL,
  queued_seq INTEGER, budget_grants INTEGER NOT NULL DEFAULT 0, auto INTEGER, taken_over INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'ticket', flow TEXT
);
CREATE TABLE IF NOT EXISTS stage_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT NOT NULL, stage_id TEXT NOT NULL, n INTEGER NOT NULL,
  round INTEGER NOT NULL, persona TEXT, pane_id TEXT, state TEXT NOT NULL, proof TEXT, summary TEXT,
  last_output TEXT, started_at INTEGER NOT NULL, ended_at INTEGER,
  terminal_id TEXT, gate_at INTEGER, stops INTEGER NOT NULL DEFAULT 0, stop_cause TEXT,
  transcript TEXT, tokens INTEGER, cache_tokens INTEGER,
  audit_json TEXT, last_trees TEXT, session TEXT, limited INTEGER NOT NULL DEFAULT 0, limit_until INTEGER
);
CREATE TABLE IF NOT EXISTS asks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT NOT NULL, run_id INTEGER, type TEXT NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL, options_json TEXT NOT NULL, state TEXT NOT NULL,
  answer TEXT, note TEXT, created_at INTEGER NOT NULL, answered_at INTEGER,
  kind TEXT NOT NULL DEFAULT 'agent', subject TEXT, applied_at INTEGER, delivered_at INTEGER, deferred_at INTEGER, why TEXT,
  audience TEXT NOT NULL DEFAULT 'engineering'
);
CREATE TABLE IF NOT EXISTS worktrees (
  ticket TEXT NOT NULL, repo TEXT NOT NULL, path TEXT NOT NULL, workspace_id TEXT NOT NULL,
  root_pane_id TEXT NOT NULL, branch TEXT NOT NULL, setup_done INTEGER NOT NULL,
  kept INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ticket, repo)
);
CREATE TABLE IF NOT EXISTS log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, ticket TEXT, actor TEXT NOT NULL,
  action TEXT NOT NULL, reason TEXT, source TEXT
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT NOT NULL, run_id INTEGER NOT NULL, kind TEXT NOT NULL,
  key TEXT NOT NULL, detail TEXT NOT NULL, state TEXT NOT NULL, ask_id INTEGER, created_at INTEGER NOT NULL
);
${SUPERVISOR_TABLES}${REVIEW_TABLES}${RULES_TABLE}
CREATE INDEX IF NOT EXISTS idx_log_ticket_action ON log (ticket, action);
CREATE INDEX IF NOT EXISTS idx_runs_ticket ON stage_runs (ticket);
CREATE INDEX IF NOT EXISTS idx_asks_run ON asks (run_id);
CREATE INDEX IF NOT EXISTS idx_asks_ticket_state ON asks (ticket, state);
CREATE INDEX IF NOT EXISTS idx_grants_run ON grants (run_id, state);
`;

type Entry = { id: number; ts: number; ticket: string; action: string; reason: string | null };

/**
 * Version 1 kept some state only in log entries (see `Repo.log`); version 2 has columns for it,
 * filled here from those entries. A run's entries are those after its `stage.start` and before the
 * ticket's next one.
 */
function toV2(db: Database): void {
  db.exec(`
ALTER TABLE tickets ADD COLUMN queued_seq INTEGER;
ALTER TABLE tickets ADD COLUMN budget_grants INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stage_runs ADD COLUMN terminal_id TEXT;
ALTER TABLE stage_runs ADD COLUMN gate_at INTEGER;
ALTER TABLE stage_runs ADD COLUMN stops INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stage_runs ADD COLUMN stop_cause TEXT;
ALTER TABLE stage_runs ADD COLUMN transcript TEXT;
ALTER TABLE stage_runs ADD COLUMN tokens INTEGER;
ALTER TABLE stage_runs ADD COLUMN cache_tokens INTEGER;
ALTER TABLE asks ADD COLUMN kind TEXT NOT NULL DEFAULT 'agent';
ALTER TABLE asks ADD COLUMN subject TEXT;
ALTER TABLE asks ADD COLUMN applied_at INTEGER;
ALTER TABLE asks ADD COLUMN delivered_at INTEGER;
ALTER TABLE asks ADD COLUMN deferred_at INTEGER;
ALTER TABLE worktrees ADD COLUMN kept INTEGER NOT NULL DEFAULT 0;
CREATE TABLE grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT NOT NULL, run_id INTEGER NOT NULL, kind TEXT NOT NULL,
  key TEXT NOT NULL, detail TEXT NOT NULL, state TEXT NOT NULL, ask_id INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX idx_grants_run ON grants (run_id, state);
`);
  const entries = db.query('SELECT id, ts, ticket, action, reason FROM log WHERE ticket IS NOT NULL ORDER BY id').all() as Entry[];
  const of = (ticket: string, action: string) => entries.filter(e => e.ticket === ticket && e.action === action);

  for (const { key } of db.query('SELECT key FROM tickets').all() as { key: string }[]) {
    db.query('UPDATE tickets SET queued_seq = ? WHERE key = ?').run(of(key, 'ticket.queue').at(-1)?.id ?? null, key);
  }

  const runs = db.query('SELECT id, ticket, stage_id, n, persona FROM stage_runs').all() as
    { id: number; ticket: string; stage_id: string; n: number; persona: string | null }[];
  const reachedGate = new Set<number>();
  for (const run of runs) {
    const starts = of(run.ticket, 'stage.start');
    const start = starts.filter(e => e.reason === `${run.stage_id} run ${run.n}`).at(-1);
    if (!start) continue;
    const end = starts.find(e => e.id > start.id)?.id ?? Infinity;
    const own = entries.filter(e => e.ticket === run.ticket && e.id > start.id && e.id < end);
    const gate = own.filter(e => e.action === 'gate.wait' && e.reason === run.stage_id).at(-1);
    const stops = own.filter(e => e.action === 'stage.stop' || e.action === 'recover.stop');
    const last = stops.at(-1);
    const cause = !last ? null : last.action === 'recover.stop' ? 'interrupted' : last.reason;
    if (gate) reachedGate.add(run.id);
    db.query('UPDATE stage_runs SET gate_at = ?, stops = ?, stop_cause = ? WHERE id = ?').run(gate?.ts ?? null, stops.length, cause, run.id);
  }

  const asks = db.query('SELECT id, ticket, run_id, type, options_json FROM asks ORDER BY id').all() as
    { id: number; ticket: string; run_id: number | null; type: string; options_json: string }[];
  const lastAsk = new Map(asks.filter(a => a.run_id !== null).map(a => [a.run_id!, a.id]));
  const stopOptions = JSON.stringify(['more rounds', 'take over', 'cancel']);
  for (const ask of asks) {
    const tsOf = (action: string) => of(ask.ticket, action).filter(e => e.reason === String(ask.id)).at(-1)?.ts ?? null;
    const recover = of(ask.ticket, 'recover.ask').find(e => e.reason?.startsWith(`${ask.id}:`));
    const run = runs.find(r => r.id === ask.run_id);
    // A gate's ask is the last one on its run and never delivered (as `gateAsk` in recovery.ts): an agent's
    // own approve may come before it, or be the last one when the daemon stopped before the gate's ask was stored.
    const kind = recover ? 'missing_worktree'
      : ask.type === 'task' && run && run.persona === null ? 'human_stage'
      : ask.type === 'approve' && run && reachedGate.has(run.id) && lastAsk.get(run.id) === ask.id && tsOf('ask.deliver') === null ? 'gate'
      : ask.type === 'choice' && JSON.stringify(JSON.parse(ask.options_json)) === stopOptions ? 'stopped_stage'
      : 'agent';
    const subject = recover ? recover.reason!.slice(`${ask.id}:`.length) : null;
    db.query('UPDATE asks SET kind = ?, subject = ?, applied_at = ?, delivered_at = ?, deferred_at = ? WHERE id = ?')
      .run(kind, subject, tsOf('ask.apply'), tsOf('ask.deliver'), tsOf('ask.defer'), ask.id);
  }

  for (const wt of db.query('SELECT ticket, repo FROM worktrees').all() as { ticket: string; repo: string }[]) {
    const kept = of(wt.ticket, 'worktree.keep').some(e => e.reason?.startsWith(`${wt.repo}:`));
    db.query('UPDATE worktrees SET kept = ? WHERE ticket = ? AND repo = ?').run(+kept, wt.ticket, wt.repo);
  }
}

/** Version 3 adds autonomous mode and take over, the supervisor's turns and proposals, and the main-checkout workspaces. */
function toV3(db: Database): void {
  db.exec(`
ALTER TABLE projects ADD COLUMN auto INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN supervisor_tokens INTEGER;
ALTER TABLE tickets ADD COLUMN auto INTEGER;
ALTER TABLE tickets ADD COLUMN taken_over INTEGER NOT NULL DEFAULT 0;
${SUPERVISOR_TABLES}`);
}

/**
 * Version 4 adds a ticket's kind and flow, seats, pull request rows, limit holds, and a run's audit, last trees, session and limit
 * columns. A ticket that has started (it has a config snapshot) started in the one flow there was: `default`. A project's default flow
 * is not known until it is added again or a ticket of it starts.
 */
function toV4(db: Database): void {
  db.exec(`
ALTER TABLE tickets ADD COLUMN kind TEXT NOT NULL DEFAULT 'ticket';
ALTER TABLE tickets ADD COLUMN flow TEXT;
UPDATE tickets SET flow = 'default' WHERE config_json IS NOT NULL;
ALTER TABLE projects ADD COLUMN default_flow TEXT;
ALTER TABLE stage_runs ADD COLUMN audit_json TEXT;
ALTER TABLE stage_runs ADD COLUMN last_trees TEXT;
ALTER TABLE stage_runs ADD COLUMN session TEXT;
ALTER TABLE stage_runs ADD COLUMN limited INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stage_runs ADD COLUMN limit_until INTEGER;
${REVIEW_TABLES}`);
}

/** Version 5 adds the reason the human gave with an answer. */
function toV5(db: Database): void {
  db.exec('ALTER TABLE asks ADD COLUMN why TEXT');
}

/** Version 6 adds the human's standing rules for shell commands. */
function toV6(db: Database): void {
  db.exec(RULES_TABLE);
}

/** Version 7 adds who an ask is for; every ask from before is engineering. */
function toV7(db: Database): void {
  db.exec(`ALTER TABLE asks ADD COLUMN audience TEXT NOT NULL DEFAULT 'engineering'`);
}

const MIGRATIONS: Record<number, (db: Database) => void> = { 1: toV2, 2: toV3, 3: toV4, 4: toV5, 5: toV6, 6: toV7 };

/**
 * Opens the store: a new one gets the current schema, an older one is migrated in one transaction,
 * and one written by a newer drover is refused before anything is read or changed.
 */
export function openDb(path: string): Database {
  const db = new Database(path);
  const { user_version: version } = db.query('PRAGMA user_version').get() as { user_version: number };
  if (version > SCHEMA_VERSION) {
    db.close();
    throw new Error(`this drover state was written by a newer drover (schema ${version}); this one reads up to ${SCHEMA_VERSION}`);
  }
  db.run('PRAGMA journal_mode=WAL');
  const fresh = !db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tickets'`).get();
  if (!fresh && version === SCHEMA_VERSION) return db;
  try {
    db.transaction(() => {
      if (fresh) db.exec(SCHEMA);
      else for (let v = version; v < SCHEMA_VERSION; v++) {
        const migrate = MIGRATIONS[v];
        if (!migrate) throw new Error(`this drover state has schema ${v}, which no migration reads; this one reads 1 to ${SCHEMA_VERSION}`);
        migrate(db);
      }
      db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    })();
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}
