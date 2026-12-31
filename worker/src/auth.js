// Autenticação do dono: senha (PBKDF2), sessão em cookie, TOTP opcional e bloqueio por tentativas.
import { ensureSchema, getAppSettings } from './db.js';
import { audit } from './db.js';
import {
  HttpError,
  clientIp,
  generateTotpSecret,
  getCookie,
  hashPassword,
  json,
  nowSec,
  randomToken,
  readJson,
  sha256Hex,
  timingSafeEqualStr,
  totpUri,
  verifyPassword,
  verifyTotp,
} from './util.js';

export const SESSION_COOKIE = 'mc_session';
const SESSION_TTL = 30 * 24 * 3600; // 30 dias
const MAX_FAILS = 8;
const FAIL_WINDOW = 900; // 15 minutos

function isHttps(request) {
  try {
    return new URL(request.url).protocol === 'https:';
  } catch {
    return true;
  }
}

function sessionCookie(request, token, maxAge) {
  const secure = isHttps(request) ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function clearCookie(request) {
  return sessionCookie(request, '', 0);
}

export function csrfCheck(request) {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
  if (request.headers.get('X-Requested-With') !== 'mcpanel') {
    throw new HttpError(403, 'Requisição bloqueada (proteção CSRF): cabeçalho X-Requested-With ausente.');
  }
  const origin = request.headers.get('Origin');
  if (origin) {
    let ok = false;
    try {
      ok = new URL(origin).host === new URL(request.url).host;
    } catch {
      ok = false;
    }
    if (!ok) throw new HttpError(403, 'Requisição bloqueada (proteção CSRF): origem não permitida.');
  }
}

export async function ensureUser(env) {
  await ensureSchema(env);
  let user = await env.DB.prepare('SELECT * FROM users WHERE id = 1').first();
  if (user) return user;
  const username = String(env.OWNER_USERNAME || 'admin').trim().slice(0, 64) || 'admin';
  const password = String(env.OWNER_PASSWORD || '').trim();
  if (!password) {
    throw new HttpError(
      503,
      'Painel não configurado: defina o segredo OWNER_PASSWORD no Worker (npx wrangler secret put OWNER_PASSWORD).',
    );
  }
  if (password.length < 8) {
    throw new HttpError(503, 'OWNER_PASSWORD precisa ter pelo menos 8 caracteres.');
  }
  const hash = await hashPassword(password);
  await env.DB.prepare(
    'INSERT OR IGNORE INTO users (id, username, password_hash, updated_at) VALUES (1, ?, ?, ?)',
  )
    .bind(username, hash, nowSec())
    .run();
  user = await env.DB.prepare('SELECT * FROM users WHERE id = 1').first();
  return user;
}

export async function createSession(env, request, username) {
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const now = nowSec();
  await env.DB.prepare(
    'INSERT INTO auth_sessions (token_hash, created_at, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?)',
  )
    .bind(tokenHash, now, now + SESSION_TTL, clientIp(request).slice(0, 80), String(request.headers.get('User-Agent') || '').slice(0, 200))
    .run();
  return { token, username, maxAge: SESSION_TTL };
}

export async function getSession(env, request) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare('SELECT * FROM auth_sessions WHERE token_hash = ?').bind(hash).first();
  if (!row) return null;
  if (row.expires_at <= nowSec()) {
    await env.DB.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').bind(hash).run();
    return null;
  }
  const user = await env.DB.prepare('SELECT id, username, totp_enabled FROM users WHERE id = 1').first();
  if (!user) return null;
  return { ...row, token, username: user.username, totp_enabled: !!user.totp_enabled };
}

export async function requireAuth(env, request) {
  await ensureSchema(env);
  const session = await getSession(env, request);
  if (!session) throw new HttpError(401, 'Faça login para continuar.');
  return session;
}

export async function me(env, request) {
  await ensureSchema(env);
  const settings = await getAppSettings(env);
  const panelTitle = settings.panel_title || env.PANEL_TITLE || 'Painel do Servidor';
  const session = await getSession(env, request);
  if (session) {
    return json({ authenticated: true, username: session.username, totp_enabled: !!session.totp_enabled, panel_title: panelTitle });
  }
  const hasUser = !!(await env.DB.prepare('SELECT id FROM users WHERE id = 1').first());
  return json({ authenticated: false, username: null, totp_enabled: false, configured: hasUser || !!env.OWNER_PASSWORD, panel_title: panelTitle });
}

export async function login(env, request) {
  const ip = clientIp(request);
  const body = await readJson(request, 8192);
  const username = String(body.username || '').trim().slice(0, 80);
  const password = String(body.password || '');
  const totp = String(body.totp || '').replace(/\s+/g, '');

  const user = await ensureUser(env);
  const now = nowSec();

  // Bloqueio por excesso de tentativas falhas do mesmo IP.
  const fails = await env.DB.prepare(
    'SELECT COUNT(*) AS n, MIN(at) AS first_at FROM login_attempts WHERE ip = ? AND ok = 0 AND at > ?',
  )
    .bind(ip, now - FAIL_WINDOW)
    .first();
  if ((fails?.n || 0) >= MAX_FAILS) {
    const retry = Math.max(5, FAIL_WINDOW - (now - (fails.first_at || now)));
    throw new HttpError(429, `Muitas tentativas de login. Tente novamente em ${Math.ceil(retry / 60)} minuto(s).`);
  }

  const record = async (ok, detail = '') => {
    try {
      await env.DB.prepare('INSERT INTO login_attempts (ip, at, ok) VALUES (?, ?, ?)').bind(ip, now, ok ? 1 : 0).run();
    } catch {
      // ignora
    }
    await audit(env, request, username || 'desconhecido', ok ? 'login_ok' : 'login_falhou', detail, ip);
  };

  const userOk = timingSafeEqualStr(username, user.username);
  const passOk = password.length > 0 && (await verifyPassword(password, user.password_hash));
  if (!userOk || !passOk) {
    await record(false, 'usuário ou senha inválidos');
    throw new HttpError(401, 'Usuário ou senha inválidos.');
  }

  if (user.totp_enabled && user.totp_secret) {
    if (!totp) {
      await record(false, 'código 2FA ausente');
      throw new HttpError(401, 'Informe o código do autenticador.', { totp_required: true });
    }
    const totpOk = await verifyTotp(user.totp_secret, totp, 1);
    if (!totpOk) {
      await record(false, 'código 2FA inválido');
      throw new HttpError(401, 'Código do autenticador inválido.', { totp_required: true });
    }
  }

  await env.DB.prepare('DELETE FROM login_attempts WHERE ip = ? AND ok = 0').bind(ip).run();
  const sess = await createSession(env, request, user.username);
  await record(true, '');
  return json(
    { ok: true, username: sess.username, totp_enabled: !!user.totp_enabled },
    200,
    { 'Set-Cookie': sessionCookie(request, sess.token, sess.maxAge) },
  );
}

export async function logout(env, request) {
  const token = getCookie(request, SESSION_COOKIE);
  if (token) {
    const hash = await sha256Hex(token);
    const row = await env.DB.prepare('SELECT token_hash FROM auth_sessions WHERE token_hash = ?').bind(hash).first();
    if (row) {
      await env.DB.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').bind(hash).run();
      await audit(env, request, 'dono', 'logout', '');
    }
  }
  return json({ ok: true }, 200, { 'Set-Cookie': clearCookie(request) });
}

export async function changePassword(env, request, session) {
  const body = await readJson(request, 4096);
  const current = String(body.current_password || '');
  const next = String(body.new_password || '');
  if (next.length < 8) throw new HttpError(400, 'A nova senha precisa ter pelo menos 8 caracteres.');
  if (next.length > 200) throw new HttpError(400, 'Senha longa demais.');
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = 1').first();
  if (!(await verifyPassword(current, user.password_hash))) {
    throw new HttpError(403, 'Senha atual incorreta.');
  }
  const hash = await hashPassword(next);
  await env.DB.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = 1').bind(hash, nowSec()).run();
  // Invalida todas as sessões e emite uma nova para este dispositivo.
  await env.DB.prepare('DELETE FROM auth_sessions').run();
  const sess = await createSession(env, request, user.username);
  await audit(env, request, user.username, 'senha_alterada', 'sessões antigas encerradas');
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(request, sess.token, sess.maxAge) });
}

export async function totpSetup(env, request, session) {
  const secret = generateTotpSecret();
  const user = await env.DB.prepare('SELECT username FROM users WHERE id = 1').first();
  await env.DB.prepare('UPDATE panel_state SET totp_pending = ?, updated_at = ? WHERE id = 1').bind(secret, nowSec()).run();
  await audit(env, request, session.username, 'totp_setup', 'segredo gerado (ainda não ativado)');
  return json({ ok: true, secret, uri: totpUri('MC Panel', user.username, secret) });
}

export async function totpEnable(env, request, session) {
  const body = await readJson(request, 2048);
  const code = String(body.code || '');
  const st = await env.DB.prepare('SELECT totp_pending FROM panel_state WHERE id = 1').first();
  if (!st || !st.totp_pending) throw new HttpError(409, 'Gere um novo QR Code/segredo primeiro.');
  if (!(await verifyTotp(st.totp_pending, code, 1))) throw new HttpError(400, 'Código inválido. Confira o horário do celular e tente de novo.');
  await env.DB.prepare(
    'UPDATE panel_state SET totp_secret = totp_pending, totp_pending = NULL, totp_enabled = 1, updated_at = ? WHERE id = 1',
  )
    .bind(nowSec())
    .run();
  await audit(env, request, session.username, 'totp_ativado', '');
  return json({ ok: true, totp_enabled: true });
}

export async function totpDisable(env, request, session) {
  const body = await readJson(request, 2048);
  const password = String(body.password || '');
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = 1').first();
  if (!(await verifyPassword(password, user.password_hash))) throw new HttpError(403, 'Senha incorreta.');
  await env.DB.prepare(
    'UPDATE panel_state SET totp_secret = NULL, totp_pending = NULL, totp_enabled = 0, updated_at = ? WHERE id = 1',
  )
    .bind(nowSec())
    .run();
  await audit(env, request, session.username, 'totp_desativado', '');
  return json({ ok: true, totp_enabled: false });
}
