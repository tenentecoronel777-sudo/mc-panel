// Acesso ao D1: esquema (criado de forma preguiçosa), estado do painel, auditoria e ajustes.
import { nowSec } from './util.js';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    username TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS login_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip TEXT NOT NULL,
    at INTEGER NOT NULL,
    ok INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_login_attempts_ip ON login_attempts(ip, at)`,
  `CREATE TABLE IF NOT EXISTS panel_state (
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
    pending_payload TEXT,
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
  )`,
  `INSERT OR IGNORE INTO panel_state (id, updated_at) VALUES (1, 0)`,
  `CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    actor TEXT,
    action TEXT NOT NULL,
    detail TEXT,
    ip TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS sessions_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    codespace_name TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    end_reason TEXT,
    peak_players INTEGER NOT NULL DEFAULT 0,
    woken_by TEXT
  )`,
];

let schemaPromise = null;

export async function ensureSchema(env) {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql)));
      // Migração: colunas adicionadas depois da criação inicial da tabela
      for (const sql of [
        'ALTER TABLE panel_state ADD COLUMN pending_payload TEXT',
        'ALTER TABLE panel_state ADD COLUMN port_public_at INTEGER',
      ]) {
        try {
          await env.DB.prepare(sql).run();
        } catch {
          // Coluna já existe, ignora
        }
      }
    })().catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}

const STATE_COLUMNS = new Set([
  'desired', 'state', 'codespace_name', 'codespace_state', 'agent_url', 'last_heartbeat_at',
  'last_event_id', 'last_error', 'stop_reason', 'stop_requested_at', 'pending_action', 'pending_payload', 'action_deadline', 'players', 'port_public_at',
  'max_players', 'server_state', 'peak_players', 'auto_restarts', 'woken_by', 'desired_changed_at',
  'desired_changed_by', 'repo_id', 'last_github_check_at', 'totp_secret', 'totp_pending',
  'totp_enabled', 'updated_at',
]);

export async function getState(env) {
  await ensureSchema(env);
  return env.DB.prepare('SELECT * FROM panel_state WHERE id = 1').first();
}

export async function setState(env, patch) {
  const keys = Object.keys(patch).filter((k) => STATE_COLUMNS.has(k));
  if (!keys.length) return;
  const sets = [];
  const values = [];
  for (const k of keys) {
    sets.push(`${k} = ?`);
    values.push(patch[k] === undefined ? null : patch[k]);
  }
  if (!keys.includes('updated_at')) {
    sets.push('updated_at = ?');
    values.push(nowSec());
  }
  await env.DB.prepare(`UPDATE panel_state SET ${sets.join(', ')} WHERE id = 1`).bind(...values).run();
}

export async function audit(env, request, actor, action, detail = '', ip = null) {
  try {
    const at = nowSec();
    const addr = ip || (request && request.headers.get('CF-Connecting-IP')) || '';
    await env.DB.prepare('INSERT INTO audit_log (at, actor, action, detail, ip) VALUES (?, ?, ?, ?, ?)')
      .bind(at, actor || 'sistema', String(action).slice(0, 80), String(detail ?? '').slice(0, 500), String(addr).slice(0, 80))
      .run();
  } catch {
    // auditoria nunca deve derrubar a requisição
  }
}

export async function getAppSettings(env) {
  await ensureSchema(env);
  const res = await env.DB.prepare('SELECT key, value FROM app_settings').all();
  const out = {};
  for (const row of res.results || []) out[row.key] = row.value;
  return out;
}

export async function setAppSetting(env, key, value) {
  await env.DB.prepare(
    'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).bind(key, String(value), nowSec()).run();
}
