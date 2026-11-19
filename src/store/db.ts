import { Database } from 'bun:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (name TEXT PRIMARY KEY, path TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tickets (
  key TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL,
  stage_id TEXT, dry INTEGER NOT NULL, config_json TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS stage_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT NOT NULL, stage_id TEXT NOT NULL, n INTEGER NOT NULL,
  round INTEGER NOT NULL, persona TEXT, pane_id TEXT, state TEXT NOT NULL, proof TEXT, summary TEXT,
  last_output TEXT, started_at INTEGER NOT NULL, ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS asks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT NOT NULL, run_id INTEGER, type TEXT NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL, options_json TEXT NOT NULL, state TEXT NOT NULL,
  answer TEXT, note TEXT, created_at INTEGER NOT NULL, answered_at INTEGER
);
CREATE TABLE IF NOT EXISTS worktrees (
  ticket TEXT NOT NULL, repo TEXT NOT NULL, path TEXT NOT NULL, workspace_id TEXT NOT NULL,
  root_pane_id TEXT NOT NULL, branch TEXT NOT NULL, setup_done INTEGER NOT NULL,
  PRIMARY KEY (ticket, repo)
);
CREATE TABLE IF NOT EXISTS log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, ticket TEXT, actor TEXT NOT NULL,
  action TEXT NOT NULL, reason TEXT, source TEXT
);
PRAGMA user_version = 1;
`;

export function openDb(path: string): Database {
  const db = new Database(path);
  db.run('PRAGMA journal_mode=WAL');
  db.exec(SCHEMA);
  return db;
}
