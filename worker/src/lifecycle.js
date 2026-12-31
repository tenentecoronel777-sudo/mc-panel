// Ciclo de vida: reconcilia o estado desejado (painel) com o Codespace + agente,
// controla timers (ocioso 5 min, sessão máx. 4h, janela de entrada 5 min) e histórico.
import { getAppSettings, getState, setAppSetting, setState } from './db.js';
import { agentJson, deriveAgentUrl, tryAgentStatus } from './agent.js';
import {
  createCodespace,
  getCodespace,
  getRepo,
  isCsStopped,
  listRepoCodespaces,
  startCodespace,
  stopCodespace,
} from './github.js';
import { envInt, nowSec } from './util.js';

export const STOP_REASONS = new Set(['idle', 'join_window', 'manual', 'console', 'crash', 'codespace_stop', 'shutdown']);

export function limits(env) {
  return {
    idle_seconds: envInt(env.IDLE_SECONDS, 300),
    max_session_seconds: envInt(env.MAX_SESSION_SECONDS, 14400),
    join_window_seconds: envInt(env.JOIN_WINDOW_SECONDS, 300),
  };
}

const CS_BOOTING = new Set(['Starting', 'Provisioning', 'Queued', 'Creating', 'Rebuilding', 'Awaiting']);

export function deriveAddresses(env, settings) {
  return {
    java_address: settings.java_address || '',
    bedrock_address: settings.bedrock_address || '',
    bedrock_port: settings.bedrock_port || '19132',
  };
}

export function publicState(st) {
  if (!st) return null;
  return {
    desired: st.desired,
    state: st.state,
    codespace_name: st.codespace_name || null,
    codespace_state: st.codespace_state || null,
    server_state: st.server_state || 'stopped',
    stop_reason: st.stop_reason || null,
    last_error: st.last_error || null,
    pending_action: st.pending_action || null,
    players: st.players || 0,
    max_players: st.max_players || 20,
    peak_players: st.peak_players || 0,
    auto_restarts: st.auto_restarts || 0,
    woken_by: st.woken_by || null,
    desired_changed_at: st.desired_changed_at || null,
    desired_changed_by: st.desired_changed_by || null,
    last_heartbeat_at: st.last_heartbeat_at || null,
    updated_at: st.updated_at || null,
  };
}

// ----------------------------- histórico de sessões -----------------------------
export async function openSession(env, st, now) {
  const settings = await getAppSettings(env);
  if (settings.open_session_id) return false;
  const res = await env.DB.prepare(
    'INSERT INTO sessions_history (codespace_name, started_at, woken_by) VALUES (?, ?, ?)',
  )
    .bind(st.codespace_name || null, now, st.woken_by || st.desired_changed_by || null)
    .run();
  const id = res && res.meta ? res.meta.last_row_id : null;
  if (id) await setAppSetting(env, 'open_session_id', String(id));
  return true;
}

export async function closeSession(env, st, now, reason) {
  const settings = await getAppSettings(env);
  const id = parseInt(settings.open_session_id || '', 10);
  if (!id) return false;
  await env.DB.prepare(
    'UPDATE sessions_history SET ended_at = ?, end_reason = ?, peak_players = MAX(peak_players, ?) WHERE id = ?',
  )
    .bind(now, String(reason || 'unknown').slice(0, 40), st.peak_players || 0, id)
    .run();
  await setAppSetting(env, 'open_session_id', '');
  return true;
}

// Aplica um evento vindo do agente (deduplicado por ev.id). Retorna patch ou null.
export async function applyAgentEvent(env, st, ev, now = nowSec()) {
  if (!ev || !ev.id || ev.id === st.last_event_id) return null;
  const patch = { last_event_id: ev.id };
  if (ev.type === 'server_stopped') {
    const reason = String(ev.reason || 'unknown');
    const closed = await closeSession(env, st, now, reason);
    if (closed) patch.peak_players = 0;
    if (STOP_REASONS.has(reason)) {
      patch.desired = 'stopped';
      patch.state = 'stopping';
      patch.stop_reason = reason;
      patch.pending_action = 'stop_codespace';
      patch.stop_requested_at = now;
      patch.desired_changed_at = now;
      patch.desired_changed_by = `auto:${reason}`;
      patch.players = 0;
      patch.server_state = 'stopped';
      if (reason === 'crash') {
        patch.last_error = ev.detail || 'O servidor encerrou inesperadamente. Veja o Console.';
      } else if (reason === 'codespace_stop' || reason === 'shutdown') {
        patch.stop_reason = 'manual';
      }
    } else if (reason === 'max_session') {
      // 4h atingido: encerra a sessão e inicia outra (nova janela de 5 min para alguém entrar).
      patch.pending_action = 'restart';
      patch.state = 'booting';
      patch.server_state = 'stopped';
      patch.players = 0;
      patch.auto_restarts = (st.auto_restarts || 0) + 1;
      patch.last_error = null;
    } else if (reason === 'restart' || reason === 'restore') {
      patch.pending_action = 'restart';
      patch.state = 'booting';
      patch.server_state = 'stopped';
      patch.players = 0;
    } else {
      patch.server_state = 'stopped';
      patch.players = 0;
      patch.pending_action = 'restart';
    }
  }
  return patch;
}

// ----------------------------- heartbeat -----------------------------
export async function handleHeartbeat(env, payload, now = nowSec()) {
  const st = await getState(env);
  const srv = payload.server || {};
  const patch = { last_heartbeat_at: now };

  if (payload.agent_url) patch.agent_url = String(payload.agent_url);
  else if (!st.agent_url && payload.codespace_name) patch.agent_url = deriveAgentUrl(env, payload.codespace_name);
  if (payload.codespace_name) patch.codespace_name = String(payload.codespace_name);

  patch.server_state = srv.server_state || st.server_state || 'stopped';
  patch.players = Number.isFinite(srv.players_count) ? srv.players_count : 0;
  if (srv.max_players) patch.max_players = srv.max_players;

  // Evento pendente (ex.: servidor parou por ociosidade) tem prioridade.
  let evPatch = null;
  if (payload.last_event) {
    evPatch = await applyAgentEvent(env, st, payload.last_event, now);
    if (evPatch) Object.assign(patch, evPatch);
  }

  const desiredAfterEvent = patch.desired || st.desired;

  if (desiredAfterEvent === 'running' && !evPatch) {
    if (srv.server_state === 'running') {
      patch.state = 'running';
      patch.pending_action = null;
      patch.last_error = null;
      patch.peak_players = Math.max(st.peak_players || 0, srv.players_count || 0);
      if (st.state !== 'running') {
        const opened = await openSession(env, st, now);
        if (opened) patch.peak_players = srv.players_count || 0;
      }
    } else if (srv.server_state === 'starting' || srv.server_state === 'stopping') {
      patch.state = 'booting';
    } else if (srv.server_state === 'stopped') {
      if (st.state === 'running') patch.state = 'booting'; // reconciliação decide reiniciar
    }
  } else if (desiredAfterEvent === 'stopped' && !evPatch) {
    patch.players = 0;
    if (st.desired === 'stopped' && srv.server_state === 'stopped' && st.pending_action === 'stop') {
      patch.pending_action = 'stop_codespace';
    }
    if (st.state !== 'stopped' && st.state !== 'error') patch.state = 'stopping';
  } else if (evPatch && (evPatch.desired === 'stopped' || evPatch.pending_action === 'restart')) {
    if (evPatch.desired === 'stopped') {
      patch.players = 0;
      patch.state = 'stopping';
    }
  }

  await setState(env, patch);
  return getState(env);
}

export async function handleAgentEvent(env, payload, now = nowSec()) {
  const st = await getState(env);
  const patch = await applyAgentEvent(env, st, payload.event, now);
  const extra = {};
  if (payload.agent_url) extra.agent_url = String(payload.agent_url);
  if (payload.codespace_name && !st.codespace_name) extra.codespace_name = String(payload.codespace_name);
  if (patch || Object.keys(extra).length) await setState(env, { ...extra, ...(patch || {}) });
  return getState(env);
}

// ----------------------------- reconciliação -----------------------------
async function finalizeStopped(env, patch) {
  await setState(env, {
    ...patch,
    desired: 'stopped',
    state: 'stopped',
    pending_action: null,
    stop_requested_at: null,
    players: 0,
    server_state: 'stopped',
    agent_url: null,
    codespace_state: 'Shutdown',
  });
  return getState(env);
}

function initialStateError(env, patch, message) {
  return setState(env, {
    ...patch,
    desired: 'stopped',
    state: 'error',
    pending_action: null,
    stop_requested_at: null,
    players: 0,
    server_state: 'stopped',
    last_error: message,
    stop_reason: 'error',
  }).then(() => getState(env));
}

export async function reconcile(env, opts = {}) {
  const force = !!opts.force;
  const depth = opts._depth || 0;
  let st = await getState(env);
  const now = nowSec();
  if (!st || !st.desired_changed_at) return st;
  if (!force && now - (st.last_github_check_at || 0) < 8) return st;

  await setState(env, { last_github_check_at: now });
  st = { ...st, last_github_check_at: now };
  const patch = {};

  // 1) Localiza o Codespace existente (nunca cria aqui; criação só no fluxo "running").
  let cs = null;
  if (st.codespace_name) {
    try {
      cs = await getCodespace(env, st.codespace_name);
    } catch (err) {
      await setState(env, { last_error: `GitHub: ${err.message}` });
      return getState(env);
    }
  }
  if (cs) {
    patch.codespace_name = cs.name;
    patch.codespace_state = cs.state;
  }
  const csState = cs ? String(cs.state || '') : '';

  // ------------------------------------------------------------------ RUNNING
  if (st.desired === 'running') {
    if (!cs) {
      // Procura um Codespace do repositório ou cria um novo.
      try {
        const list = await listRepoCodespaces(env);
        const live = (list || [])
          .filter((c) => c && c.state !== 'Deleted')
          .sort((a, b) => new Date(b.last_used_at || b.created_at || 0) - new Date(a.last_used_at || a.created_at || 0));
        cs = live.find((c) => c.state !== 'Shutdown' && c.state !== 'Stopped') || live[0] || null;
        if (cs) {
          patch.codespace_name = cs.name;
          patch.codespace_state = cs.state;
        } else {
          let repoId = st.repo_id;
          if (!repoId) {
            const repo = await getRepo(env);
            repoId = repo.id;
            patch.repo_id = repoId;
          }
          const created = await createCodespace(env, {
            repoId,
            machine: env.CODESPACE_MACHINE || 'basicLinux32gb',
            idleMinutes: envInt(env.CODESPACE_IDLE_MINUTES, 240),
          });
          cs = created;
          patch.codespace_name = created.name;
          patch.codespace_state = created.state || 'Queued';
          patch.state = 'starting_codespace';
          patch.pending_action = 'start';
          patch.stop_requested_at = null;
          await setState(env, patch);
          return getState(env);
        }
      } catch (err) {
        return initialStateError(env, patch, `Falha ao preparar o Codespace: ${err.message}`);
      }
    }

    const stateName = String(cs.state || '');
    if (isCsStopped(stateName)) {
      try {
        await startCodespace(env, cs.name);
        patch.codespace_state = 'Starting';
      } catch (err) {
        if (err.status === 409 || err.status === 422) {
          patch.codespace_state = 'Starting';
        } else {
          return initialStateError(env, patch, `Falha ao ligar o Codespace: ${err.message}`);
        }
      }
      await setState(env, {
        ...patch,
        state: 'starting_codespace',
        pending_action: 'start',
        stop_requested_at: null,
        players: 0,
        last_error: null,
      });
      return getState(env);
    }

    if (CS_BOOTING.has(stateName) || stateName === 'Starting') {
      await setState(env, { ...patch, state: 'starting_codespace', pending_action: st.pending_action || 'start' });
      return getState(env);
    }

    if (stateName !== 'Available') {
      // Estado desconhecido (ex.: Exporting, Updating): apenas informa.
      await setState(env, { ...patch, state: 'starting_codespace' });
      return getState(env);
    }

    // Codespace disponível: conversa com o agente.
    const targetUrl = deriveAgentUrl(env, cs.name);
    const probe = { ...st, ...patch, codespace_name: cs.name, codespace_state: 'Available', agent_url: targetUrl };
    const live = await tryAgentStatus(env, probe, 7000);
    const age = now - (st.desired_changed_at || now);

    if (!live) {
      // Agente ainda não respondeu (postStart/bootstrap) ou morreu.
      if (st.last_heartbeat_at && now - st.last_heartbeat_at > 180) {
        return initialStateError(
          env,
          { ...patch, pending_action: 'stop_codespace', stop_requested_at: now },
          'O agente parou de responder (heartbeat vencido). O Codespace será desligado; ligue novamente.',
        );
      }
      if (age > 900) {
        return initialStateError(
          env,
          { ...patch, pending_action: 'stop_codespace', stop_requested_at: now },
          'O Codespace ligou, mas o agente do painel não conectou em 15 minutos. Confira os logs do Codespace e as secrets (WORKER_URL, AGENT_SECRET).',
        );
      }
      await setState(env, {
        ...patch,
        state: 'booting',
        pending_action: st.pending_action || 'start',
        agent_url: null,
        last_error: null,
      });
      return getState(env);
    }

    // Agente respondeu: sincroniza dados e decide.
    patch.agent_url = targetUrl;
    patch.last_heartbeat_at = now;
    const srvState = live.server_state || 'stopped';
    patch.players = live.players_count || 0;
    if (live.max_players) patch.max_players = live.max_players;
    patch.server_state = srvState;
    patch.peak_players = Math.max(st.peak_players || 0, srvState === 'running' ? live.players_count || 0 : 0);

    if (srvState === 'running') {
      patch.state = 'running';
      patch.pending_action = null;
      patch.last_error = null;
      patch.stop_requested_at = null;
      await setState(env, patch);
      if (st.state !== 'running') await openSession(env, { ...st, ...patch }, now);
      return getState(env);
    }

    if (srvState === 'starting') {
      patch.state = 'booting';
      patch.pending_action = null;
      patch.last_error = null;
      await setState(env, patch);
      return getState(env);
    }

    if (srvState === 'stopping') {
      patch.state = 'booting';
      patch.last_error = null;
      await setState(env, patch);
      return getState(env);
    }

    // srvState === 'stopped'
    const ev = live.last_event;
    const freshEvent = ev && ev.id && ev.id !== st.last_event_id && ev.type === 'server_stopped';
    if (freshEvent) {
      const evPatch = await applyAgentEvent(env, { ...st, ...patch }, ev, now);
      if (evPatch) {
        await setState(env, { ...patch, ...evPatch });
        if (depth < 1) return reconcile(env, { force: true, _depth: depth + 1 });
        return getState(env);
      }
    }

    // Sem evento novo: o servidor precisa subir de novo (primeiro start, restart ou pós-4h).
    try {
      await agentJson(env, probe, '/power/start', { method: 'POST', timeoutMs: 8000 });
      patch.state = 'booting';
      patch.server_state = 'starting';
      patch.pending_action = null;
      patch.last_error = null;
      patch.stop_requested_at = null;
      patch.players = 0;
      await setState(env, patch);
      return getState(env);
    } catch (err) {
      if (now - (st.last_heartbeat_at || 0) > 120) {
        return initialStateError(env, patch, `O agente respondeu, mas o servidor não iniciou: ${err.message}`);
      }
      await setState(env, patch);
      return getState(env);
    }
  }

  // ------------------------------------------------------------------ STOPPED
  if (!cs || isCsStopped(csState)) {
    return finalizeStopped(env, patch);
  }

  // Ainda ligado: se o agente está parando o Minecraft, espera ele terminar (até 55s)
  // antes de desligar o Codespace, para o mundo ser salvo com calma.
  if (st.pending_action === 'stop' && now - (st.stop_requested_at || 0) < 55) {
    const probe = { ...st, ...patch, codespace_name: cs.name, agent_url: deriveAgentUrl(env, cs.name) };
    const live = await tryAgentStatus(env, probe, 5000);
    if (live && live.server_state && live.server_state !== 'stopped') {
      await setState(env, {
        ...patch,
        state: 'stopping',
        server_state: live.server_state,
        pending_action: 'stop',
        agent_url: probe.agent_url,
        last_heartbeat_at: now,
      });
      return getState(env);
    }
    patch.pending_action = 'stop_codespace';
    patch.server_state = 'stopped';
    patch.players = 0;
  }

  const stopPatch = { ...patch, state: 'stopping', pending_action: 'stop_codespace', players: 0 };
  if (csState !== 'Shutdown' && csState !== 'Stopped') {
    try {
      await stopCodespace(env, cs.name);
    } catch (err) {
      if (err.status === 409 || err.status === 422) {
        // Já está desligando.
      } else {
        stopPatch.last_error = `Falha ao desligar o Codespace: ${err.message}`;
      }
    }
  }
  await setState(env, stopPatch);
  return getState(env);
}
