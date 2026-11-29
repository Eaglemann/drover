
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
  kind TEXT NOT NULL DEFAULT 'agent', subject TEXT, applied_at INTEGER, delivered_at INTEGER, deferred_at INTEGER, why TEXT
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

CREATE TABLE rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, persona TEXT NOT NULL, repo TEXT NOT NULL, dir TEXT NOT NULL,
  command TEXT NOT NULL, lifts TEXT NOT NULL, root TEXT NOT NULL, why TEXT NOT NULL, ask_id INTEGER NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE (project, persona, repo, dir, command, lifts)
);

CREATE INDEX IF NOT EXISTS idx_log_ticket_action ON log (ticket, action);
CREATE INDEX IF NOT EXISTS idx_runs_ticket ON stage_runs (ticket);
CREATE INDEX IF NOT EXISTS idx_asks_run ON asks (run_id);
CREATE INDEX IF NOT EXISTS idx_asks_ticket_state ON asks (ticket, state);
CREATE INDEX IF NOT EXISTS idx_grants_run ON grants (run_id, state);
