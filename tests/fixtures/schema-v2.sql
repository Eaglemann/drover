CREATE TABLE IF NOT EXISTS projects (name TEXT PRIMARY KEY, path TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tickets (
  key TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL,
  stage_id TEXT, dry INTEGER NOT NULL, config_json TEXT, created_at INTEGER NOT NULL,
  queued_seq INTEGER, budget_grants INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS stage_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT NOT NULL, stage_id TEXT NOT NULL, n INTEGER NOT NULL,
  round INTEGER NOT NULL, persona TEXT, pane_id TEXT, state TEXT NOT NULL, proof TEXT, summary TEXT,
  last_output TEXT, started_at INTEGER NOT NULL, ended_at INTEGER,
  terminal_id TEXT, gate_at INTEGER, stops INTEGER NOT NULL DEFAULT 0, stop_cause TEXT,
  transcript TEXT, tokens INTEGER, cache_tokens INTEGER
);
CREATE TABLE IF NOT EXISTS asks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT NOT NULL, run_id INTEGER, type TEXT NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL, options_json TEXT NOT NULL, state TEXT NOT NULL,
  answer TEXT, note TEXT, created_at INTEGER NOT NULL, answered_at INTEGER,
  kind TEXT NOT NULL DEFAULT 'agent', subject TEXT, applied_at INTEGER, delivered_at INTEGER, deferred_at INTEGER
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
CREATE INDEX IF NOT EXISTS idx_log_ticket_action ON log (ticket, action);
CREATE INDEX IF NOT EXISTS idx_runs_ticket ON stage_runs (ticket);
CREATE INDEX IF NOT EXISTS idx_asks_run ON asks (run_id);
CREATE INDEX IF NOT EXISTS idx_asks_ticket_state ON asks (ticket, state);
CREATE INDEX IF NOT EXISTS idx_grants_run ON grants (run_id, state);
