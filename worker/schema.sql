-- Esquema do D1 (o Worker também cria tudo sozinho na primeira execução).
-- Use este arquivo apenas se quiser aplicar manualmente: npx wrangler d1 execute mc-panel --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip TEXT,
  user_agent TEXT
);

CREATE TABLE IF NOT EXISTS login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip TEXT NOT NULL,
  at INTEGER NOT NULL,
  ok INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_attempts_ip ON login_attempts(ip, at);

CREATE TABLE IF NOT EXISTS panel_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  desired TEXT NOT NULL DEFAULT 'stopped',
  state TEXT NOT NULL DEFAULT 'stopped',
  codespace_name TEXT,
  codespace_state TEXT,
  agent_url TEXT,
  last_heartbeat_at INTEGER,
  last_event_id TEXT,
  last_error TEXT,
  stop_reason TEXT,
  stop_requested_at INTEGER,
  pending_action TEXT,
  action_deadline INTEGER,
  players INTEGER NOT NULL DEFAULT 0,
  max_players INTEGER,
  server_state TEXT,
  peak_players INTEGER NOT NULL DEFAULT 0,
  auto_restarts INTEGER NOT NULL DEFAULT 0,
  woken_by TEXT,
  desired_changed_at INTEGER,
  desired_changed_by TEXT,
  repo_id INTEGER,
  last_github_check_at INTEGER,
  totp_secret TEXT,
  totp_pending TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO panel_state (id, updated_at) VALUES (1, 0);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT,
  action TEXT NOT NULL,
  detail TEXT,
  ip TEXT
);

CREATE TABLE IF NOT EXISTS sessions_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  codespace_name TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  end_reason TEXT,
  peak_players INTEGER NOT NULL DEFAULT 0,
  woken_by TEXT
);
