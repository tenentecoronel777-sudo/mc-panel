// Worker do painel: API do dono, proxy autenticado para o agente e endpoints internos do agente.
import {
  changePassword,
  csrfCheck,
  login,
  logout,
  me,
  requireAuth,
  totpDisable,
  totpEnable,
  totpSetup,
} from './auth.js';
import { agentJson, agentRequest, tryAgentStatus } from './agent.js';
import { audit, ensureSchema, getAppSettings, getState, setAppSetting, setState } from './db.js';
import {
  deriveAddresses,
  handleAgentEvent,
  handleHeartbeat,
  limits,
  publicState,
  reconcile,
} from './lifecycle.js';
import {
  HttpError,
  envInt,
  json,
  makeCmdPayload,
  nowSec,
  readBytes,
  readJson,
  timingSafeEqualStr,
} from './util.js';

const VERSION = '1.0.0';
const MAX_MOD_BYTES = 30 * 1024 * 1024;
const MAX_ICON_BYTES = 512 * 1024;

function errorResponse(err) {
  if (err instanceof HttpError) {
    return json({ error: err.message, ...(err.extra || {}) }, err.status);
  }
  const message = err && err.message ? err.message : String(err);
  console.error('Erro no painel:', message, err && err.stack);
  return json({ error: `Erro interno no painel: ${message}` }, 500);
}

function isAgentOffline(err) {
  return err instanceof HttpError && err.extra && err.extra.code === 'agent_unreachable';
}

async function forwardJson(env, st, agentPath, method = 'GET', body = undefined, timeoutMs = 20000) {
  const opts = { method, timeoutMs };
  if (body !== undefined) {
    opts.body = JSON.stringify(body);
    opts.headers = { 'Content-Type': 'application/json' };
  }
  return agentJson(env, st, agentPath, opts);
}

async function streamAgentResponse(env, st, agentPath, headers = {}, timeoutMs = 60000) {
  const res = await agentRequest(env, st, agentPath, { timeoutMs });
  const out = new Headers();
  out.set('Content-Type', res.headers.get('Content-Type') || 'application/octet-stream');
  out.set('Cache-Control', 'no-store');
  out.set('X-Content-Type-Options', 'nosniff');
  const disp = res.headers.get('Content-Disposition');
  if (disp) out.set('Content-Disposition', disp);
  for (const [k, v] of Object.entries(headers)) out.set(k, v);
  return new Response(res.body, { status: 200, headers: out });
}

// ------------------------------- rotas públicas -------------------------------
async function buildStatus(env, st) {
  const now = nowSec();
  const agent = await tryAgentStatus(env, st, 6500);
  const settings = await getAppSettings(env);
  const heartbeatAge = st.last_heartbeat_at ? Math.max(0, now - st.last_heartbeat_at) : null;
  return {
    state: publicState(st),
    online: !!agent,
    agent,
    heartbeat_age: heartbeatAge,
    codespace: st.codespace_name ? { name: st.codespace_name, state: st.codespace_state || null } : null,
    limits: (agent && agent.limits) || limits(env),
    addresses: deriveAddresses(env, settings),
    playit: agent ? agent.playit || null : null,
    panel: {
      title: settings.panel_title || env.PANEL_TITLE || 'Painel do Servidor',
      version: VERSION,
      server: (agent && agent.agent) || null,
    },
  };
}

// ------------------------------- API do dono -------------------------------
async function apiRoute(request, env, ctx, url) {
  const method = request.method.toUpperCase();
  let path = url.pathname.replace(/\/+$/, '') || '/';
  if (!path.startsWith('/api')) path = `/api${path}`;
  const route = path.slice(4) || '/';
  const q = url.searchParams;

  try {
    await ensureSchema(env);

    // ----- sem autenticação -----
    if (route === '/health') return json({ ok: true, service: 'mc-panel', version: VERSION });
    if (route === '/me' && method === 'GET') return await me(env, request);
    if (route === '/login' && method === 'POST') {
      csrfCheck(request);
      return await login(env, request);
    }
    if (route === '/logout' && method === 'POST') {
      csrfCheck(request);
      return await logout(env, request);
    }

    // ----- autenticação + CSRF -----
    if (method !== 'GET' && method !== 'HEAD') csrfCheck(request);
    const session = await requireAuth(env, request);

    // ----- status -----
    if (route === '/status' && method === 'GET') {
      try {
        await reconcile(env, { force: false });
      } catch {
        // nunca deixa a falha de reconciliação derrubar o status
      }
      const st = await getState(env);
      return json(await buildStatus(env, st));
    }

    // ----- energia -----
    if (route === '/power' && method === 'POST') {
      const body = await readJson(request, 4096);
      const action = String(body.action || '').toLowerCase();
      const st = await getState(env);
      const now = nowSec();

      if (action === 'start') {
        if (st.desired === 'running' && ['starting_codespace', 'booting', 'running'].includes(st.state)) {
          return json({ ok: true, already: true, state: publicState(st) });
        }
        await setState(env, {
          desired: 'running',
          state: 'starting_codespace',
          pending_action: 'start',
          pending_payload: makeCmdPayload('start'),
          stop_reason: null,
          last_error: null,
          stop_requested_at: null,
          last_heartbeat_at: null,
          players: 0,
          desired_changed_at: now,
          desired_changed_by: 'painel',
          woken_by: 'painel',
        });
        await audit(env, request, session.username, 'power_start', '');
        const fresh = await reconcile(env, { force: true });
        return json({ ok: true, state: publicState(fresh) });
      }

      if (action === 'stop') {
        if (st.desired === 'stopped' && st.state === 'stopped') {
          return json({ ok: true, already: true, state: publicState(st) });
        }
        // Phone home: define comando 'stop'. O agente executa via heartbeat.
        await setState(env, {
          desired: 'stopped',
          state: 'stopping',
          pending_action: 'stop',
          pending_payload: makeCmdPayload('stop'),
          stop_requested_at: now,
          stop_reason: 'manual',
          desired_changed_at: now,
          desired_changed_by: 'painel',
          last_error: null,
        });
        await audit(env, request, session.username, 'power_stop', 'phone-home');
        ctx.waitUntil(reconcile(env, { force: true }).catch(() => {}));
        return json({ ok: true, state: publicState(await getState(env)) });
      }

      if (action === 'restart') {
        if (st.desired !== 'running' || st.state === 'stopped') {
          throw new HttpError(409, 'O servidor não está ligado. Use Iniciar.');
        }
        // Phone home: define comando 'restart'. O agente executa via heartbeat.
        // Não altera server_state: o servidor continua rodando até o agente buscar o comando.
        await setState(env, {
          state: 'booting',
          pending_action: 'restart',
          pending_payload: makeCmdPayload('restart'),
          stop_reason: null,
          last_error: null,
          players: 0,
          desired_changed_at: now,
          desired_changed_by: 'painel',
        });
        await audit(env, request, session.username, 'power_restart', '');
        ctx.waitUntil(reconcile(env, { force: false }).catch(() => {}));
        return json({ ok: true });
      }
      throw new HttpError(400, 'Ação inválida (use start, stop ou restart).');
    }

    const st = await getState(env);

    // ----- console / chat / jogadores -----
    if (route === '/console' && method === 'GET') {
      const lines = Math.max(1, Math.min(2000, parseInt(q.get('lines') || '300', 10) || 300));
      if (st.state === 'stopped' && st.desired !== 'running') {
        return json({ lines: [], offline: true, server_state: 'stopped', error: 'O servidor está desligado.' });
      }
      try {
        return json(await forwardJson(env, st, `/console?lines=${lines}`, 'GET', undefined, 12000));
      } catch (err) {
        if (isAgentOffline(err) || (err instanceof HttpError && err.extra && err.extra.code === 'agent_error')) {
          return json({
            lines: [],
            offline: true,
            server_state: st.server_state || 'stopped',
            restart_required: false,
            error: 'Sem conexão com o agente do servidor. Se o servidor estiver iniciando, aguarde alguns segundos.',
          });
        }
        throw err;
      }
    }

    if (route === '/console' && method === 'POST') {
      const body = await readJson(request, 8192);
      const command = String(body.command || '').trim();
      if (!command) throw new HttpError(400, 'Comando vazio.');
      if (command.length > 1000 || /[\r\n]/.test(command)) throw new HttpError(400, 'Comando inválido.');
      const out = await forwardJson(env, st, '/console', 'POST', { command }, 15000);
      await audit(env, request, session.username, 'console', command.slice(0, 200));
      if (command === 'stop') {
        await setState(env, {
          desired: 'stopped',
          state: 'stopping',
          pending_action: 'stop',
          pending_payload: makeCmdPayload('stop'),
          stop_requested_at: nowSec(),
          stop_reason: 'console',
          desired_changed_at: nowSec(),
          desired_changed_by: 'console',
        });
        ctx.waitUntil(reconcile(env, { force: true }).catch(() => {}));
      }
      return json(out);
    }

    if (route === '/chat' && method === 'POST') {
      const body = await readJson(request, 4096);
      const message = String(body.message || '').replace(/[\r\n]+/g, ' ').trim();
      if (!message) throw new HttpError(400, 'Mensagem vazia.');
      if (message.length > 256) throw new HttpError(400, 'Mensagem longa demais (máx. 256).');
      const out = await forwardJson(env, st, '/chat', 'POST', { message }, 10000);
      await audit(env, request, session.username, 'chat', message.slice(0, 200));
      return json(out);
    }

    if (route === '/players' && method === 'GET') {
      return json(await forwardJson(env, st, '/players', 'GET', undefined, 12000));
    }

    // ----- arquivos -----
    if (route === '/files' && method === 'GET') {
      const p = q.get('path') || '';
      return json(await forwardJson(env, st, `/files?path=${encodeURIComponent(p)}`, 'GET', undefined, 15000));
    }
    if (route === '/files/read' && method === 'GET') {
      const p = q.get('path') || '';
      return json(await forwardJson(env, st, `/files/read?path=${encodeURIComponent(p)}`, 'GET', undefined, 15000));
    }
    if (route === '/files/write' && method === 'POST') {
      const body = await readJson(request, 1024 * 1024);
      const out = await forwardJson(env, st, '/files/write', 'POST', { path: body.path, content: body.content }, 20000);
      await audit(env, request, session.username, 'file_write', String(body.path || '').slice(0, 200));
      return json(out);
    }
    if (route === '/files/mkdir' && method === 'POST') {
      const body = await readJson(request, 4096);
      const out = await forwardJson(env, st, '/files/mkdir', 'POST', { path: body.path }, 15000);
      await audit(env, request, session.username, 'file_mkdir', String(body.path || '').slice(0, 200));
      return json(out);
    }
    if (route === '/files/rename' && method === 'POST') {
      const body = await readJson(request, 4096);
      const out = await forwardJson(env, st, '/files/rename', 'POST', { path: body.path, new_path: body.new_path }, 15000);
      await audit(env, request, session.username, 'file_rename', `${body.path} -> ${body.new_path}`.slice(0, 200));
      return json(out);
    }
    if (route === '/files/delete' && method === 'POST') {
      const body = await readJson(request, 4096);
      const out = await forwardJson(env, st, '/files/delete', 'POST', { path: body.path }, 15000);
      await audit(env, request, session.username, 'file_delete', String(body.path || '').slice(0, 200));
      return json(out);
    }

    // ----- mods -----
    if (route === '/mods' && method === 'GET') {
      return json(await forwardJson(env, st, '/mods', 'GET', undefined, 20000));
    }
    if (route === '/mods/toggle' && method === 'POST') {
      const body = await readJson(request, 4096);
      const out = await forwardJson(env, st, '/mods/toggle', 'POST', body, 15000);
      await audit(env, request, session.username, 'mod_toggle', `${body.slug || body.filename} -> ${body.enabled ? 'on' : 'off'}`);
      return json(out);
    }
    if (route === '/mods/delete' && method === 'POST') {
      const body = await readJson(request, 4096);
      const out = await forwardJson(env, st, '/mods/delete', 'POST', body, 15000);
      await audit(env, request, session.username, 'mod_delete', String(body.slug || body.filename || '').slice(0, 120));
      return json(out);
    }
    if (route === '/mods/restore' && method === 'POST') {
      const out = await forwardJson(env, st, '/mods/restore', 'POST', {}, 15000);
      await audit(env, request, session.username, 'mods_restore', '');
      return json(out);
    }
    if (route === '/mods/upload' && method === 'POST') {
      const filename = String(q.get('filename') || '').trim();
      const data = await readBytes(request, MAX_MOD_BYTES);
      const res = await agentRequest(env, st, `/mods/upload?filename=${encodeURIComponent(filename)}`, {
        method: 'POST',
        body: data,
        headers: { 'Content-Type': 'application/octet-stream' },
        timeoutMs: 60000,
      });
      const out = await res.json();
      await audit(env, request, session.username, 'mod_upload', `${filename} (${data.length} bytes)`.slice(0, 200));
      return json(out);
    }

    // ----- ajustes do server.properties / ícone -----
    if (route === '/settings' && method === 'GET') {
      return json(await forwardJson(env, st, '/settings', 'GET', undefined, 15000));
    }
    if (route === '/settings' && method === 'POST') {
      const body = await readJson(request, 16384);
      const out = await forwardJson(env, st, '/settings', 'POST', body, 15000);
      await audit(env, request, session.username, 'settings_update', JSON.stringify(body).slice(0, 300));
      return json(out);
    }
    if (route === '/icon' && method === 'GET') {
      return await streamAgentResponse(env, st, '/icon', {}, 15000);
    }
    if (route === '/icon' && method === 'POST') {
      const data = await readBytes(request, MAX_ICON_BYTES);
      const res = await agentRequest(env, st, '/icon', {
        method: 'POST',
        body: data,
        headers: { 'Content-Type': 'application/octet-stream' },
        timeoutMs: 15000,
      });
      const out = await res.json();
      await audit(env, request, session.username, 'icon_update', `${data.length} bytes`);
      return json(out);
    }

    // ----- backups -----
    if (route === '/backups' && method === 'GET') {
      return json(await forwardJson(env, st, '/backups', 'GET', undefined, 15000));
    }
    if (route === '/backups' && method === 'POST') {
      const body = await readJson(request, 2048).catch(() => ({}));
      const out = await forwardJson(env, st, '/backups', 'POST', { label: body.label || 'world' }, 15000);
      await audit(env, request, session.username, 'backup_create', '');
      return json(out);
    }
    if (route === '/backups/restore' && method === 'POST') {
      const body = await readJson(request, 2048);
      const out = await forwardJson(env, st, '/backups/restore', 'POST', { name: body.name }, 15000);
      await audit(env, request, session.username, 'backup_restore', String(body.name || '').slice(0, 120));
      ctx.waitUntil(reconcile(env, { force: false }).catch(() => {}));
      return json(out);
    }
    if (route === '/backups' && method === 'DELETE') {
      const name = q.get('name') || '';
      const out = await forwardJson(env, st, `/backups?name=${encodeURIComponent(name)}`, 'DELETE', undefined, 15000);
      await audit(env, request, session.username, 'backup_delete', name.slice(0, 120));
      return json(out);
    }
    if (route === '/backups/download' && method === 'GET') {
      const name = q.get('name') || '';
      return await streamAgentResponse(env, st, `/backups/download?name=${encodeURIComponent(name)}`, {}, 120000);
    }

    // ----- playit -----
    if (route === '/playit' && method === 'GET') {
      return json(await forwardJson(env, st, '/playit', 'GET', undefined, 10000));
    }
    if (route === '/playit/restart' && method === 'POST') {
      const out = await forwardJson(env, st, '/playit/restart', 'POST', {}, 15000);
      await audit(env, request, session.username, 'playit_restart', '');
      return json(out);
    }

    // ----- endereços / textos do painel -----
    if (route === '/panel-settings' && method === 'GET') {
      const settings = await getAppSettings(env);
      return json({
        ...deriveAddresses(env, settings),
        panel_title: settings.panel_title || env.PANEL_TITLE || 'Painel do Servidor',
      });
    }
    if (route === '/panel-settings' && method === 'POST') {
      const body = await readJson(request, 4096);
      const current = await getAppSettings(env);
      const javaAddress = String(body.java_address ?? current.java_address ?? '').trim().slice(0, 120);
      const bedrockAddress = String(body.bedrock_address ?? current.bedrock_address ?? '').trim().slice(0, 120);
      const bedrockPort = String(body.bedrock_port ?? current.bedrock_port ?? '19132').trim();
      let panelTitle = String(body.panel_title ?? current.panel_title ?? env.PANEL_TITLE ?? 'Painel do Servidor')
        .replace(/[\r\n\t]+/g, ' ')
        .trim()
        .slice(0, 40);
      if (!panelTitle) panelTitle = 'Painel do Servidor';
      if (!/^[A-Za-z0-9._:\-]*$/.test(javaAddress)) throw new HttpError(400, 'Endereço Java inválido.');
      if (!/^[A-Za-z0-9._:\-]*$/.test(bedrockAddress)) throw new HttpError(400, 'Endereço Bedrock inválido.');
      if (!/^\d{1,5}$/.test(bedrockPort) || Number(bedrockPort) < 1 || Number(bedrockPort) > 65535) {
        throw new HttpError(400, 'Porta Bedrock inválida (1-65535).');
      }
      await setAppSetting(env, 'java_address', javaAddress);
      await setAppSetting(env, 'bedrock_address', bedrockAddress);
      await setAppSetting(env, 'bedrock_port', bedrockPort);
      await setAppSetting(env, 'panel_title', panelTitle);
      await audit(env, request, session.username, 'panel_settings', `titulo=${panelTitle} java=${javaAddress} bedrock=${bedrockAddress}:${bedrockPort}`.slice(0, 400));
      return json({ ok: true, ...deriveAddresses(env, await getAppSettings(env)), panel_title: panelTitle });
    }

    // ----- auditoria / histórico -----
    if (route === '/audit' && method === 'GET') {
      const limit = Math.max(1, Math.min(200, parseInt(q.get('limit') || '60', 10) || 60));
      const res = await env.DB.prepare('SELECT id, at, actor, action, detail, ip FROM audit_log ORDER BY id DESC LIMIT ?')
        .bind(limit)
        .all();
      return json({ entries: res.results || [] });
    }
    if (route === '/sessions' && method === 'GET') {
      const res = await env.DB.prepare(
        'SELECT id, codespace_name, started_at, ended_at, end_reason, peak_players, woken_by FROM sessions_history ORDER BY id DESC LIMIT 30',
      ).all();
      return json({ sessions: res.results || [] });
    }

    // ----- conta -----
    if (route === '/account/password' && method === 'POST') return await changePassword(env, request, session);
    if (route === '/account/totp/setup' && method === 'POST') return await totpSetup(env, request, session);
    if (route === '/account/totp/enable' && method === 'POST') return await totpEnable(env, request, session);
    if (route === '/account/totp/disable' && method === 'POST') return await totpDisable(env, request, session);

    throw new HttpError(404, 'Rota não encontrada.');
  } catch (err) {
    return errorResponse(err);
  }
}

// ------------------------------- endpoints internos -------------------------------
async function internalRoute(request, env, ctx, url) {
  const route = url.pathname.replace(/\/+$/, '');
  try {
    if (request.method.toUpperCase() !== 'POST') return json({ error: 'Método não permitido.' }, 405);
    const given = request.headers.get('X-Agent-Secret') || '';
    if (!env.AGENT_SECRET || !timingSafeEqualStr(given, env.AGENT_SECRET)) {
      return json({ error: 'Não autorizado.' }, 401);
    }
    await ensureSchema(env);
    const body = await readJson(request, 65536);

    if (route === '/internal/heartbeat') {
      const st = await handleHeartbeat(env, body);
      // Retorna comando pendente para o agente executar (phone home pattern).
      // O comando fica pendente até o agente confirmar via last_cmd_id (ack),
      // garantindo reenvio caso um heartbeat se perca. O agente deduplica por cmd_id.
      const cmdResp = { ok: true };
      if (st.pending_action && st.pending_action !== 'stop_codespace') {
        let pp = {};
        try {
          pp = st.pending_payload ? JSON.parse(st.pending_payload) : {};
        } catch {
          pp = {};
        }
        if (pp.action !== st.pending_action || !pp.cmd_id) {
          pp = JSON.parse(makeCmdPayload(st.pending_action));
          await setState(env, { pending_payload: JSON.stringify(pp) });
        }
        cmdResp.command = st.pending_action;
        cmdResp.cmd_id = pp.cmd_id;
        const { cmd_id: _id, action: _action, ...restPayload } = pp;
        cmdResp.payload = restPayload;
      }
      if (st.pending_action === 'stop_codespace') {
        ctx.waitUntil(reconcile(env, { force: true }).catch(() => {}));
      }
      return json(cmdResp);
    }
    if (route === '/internal/event') {
      const st = await handleAgentEvent(env, body);
      if (st && (st.pending_action === 'stop_codespace' || st.pending_action === 'restart')) {
        ctx.waitUntil(reconcile(env, { force: true }).catch(() => {}));
      }
      return json({ ok: true });
    }
    return json({ error: 'Rota não encontrada.' }, 404);
  } catch (err) {
    return errorResponse(err);
  }
}

async function cleanup(env) {
  const now = nowSec();
  try {
    await env.DB.prepare('DELETE FROM login_attempts WHERE at < ?').bind(now - 2 * 86400).run();
    await env.DB.prepare('DELETE FROM auth_sessions WHERE expires_at < ?').bind(now).run();
  } catch {
    // ignora
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/internal/')) return internalRoute(request, env, ctx, url);
    if (url.pathname.startsWith('/api/')) return apiRoute(request, env, ctx, url);
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        try {
          await reconcile(env, { force: true });
        } catch (err) {
          console.error('Falha na reconciliação agendada:', err && err.message);
        }
        await cleanup(env);
      })(),
    );
  },
};
