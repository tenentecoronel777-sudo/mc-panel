// Ciclo de vida: reconcilia o estado desejado (painel) com o Codespace + agente,
// controla timers (ocioso 5 min, sessão máx. 4h, janela de entrada 15 min) e histórico.
import { getAppSettings, getState, setAppSetting, setState } from './db.js';
import { agentJson, deriveAgentUrl, tryAgentStatus } from './agent.js';
import {
  createCodespace,
  ensureAgentPortPublic,
  getCodespace,
  getRepo,
  isCsStopped,
  listRepoCodespaces,
  startCodespace,
  stopCodespace,
} from './github.js';
import { envInt, log, makeCmdPayload, nowSec } from './util.js';

export const STOP_REASONS = new Set(['idle', 'join_window', 'manual', 'console', 'crash', 'codespace_stop', 'shutdown']);

export function limits(env) {
  return {
    idle_seconds: envInt(env.IDLE_SECONDS, 300),
    max_session_seconds: envInt(env.MAX_SESSION_SECONDS, 14400),
    join_window_seconds: envInt(env.JOIN_WINDOW_SECONDS, 900),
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
    max_players: st.max_players || 50,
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
      // 4h atingido: encerra a sessão e inicia outra (nova janela de 15 min para alguém entrar).
      patch.pending_action = 'restart';
      patch.pending_payload = makeCmdPayload('restart');
      patch.state = 'booting';
      patch.server_state = 'stopped';
      patch.players = 0;
      patch.auto_restarts = (st.auto_restarts || 0) + 1;
      patch.last_error = null;
    } else if (reason === 'restart' || reason === 'restore') {
      // Reinício feito pelo próprio agente (comando via phone-home ou restauração de backup):
      // não enfileira outro restart, apenas acompanha o próximo início.
      patch.pending_action = null;
      patch.pending_payload = null;
      patch.state = 'booting';
      patch.server_state = 'stopped';
      patch.players = 0;
    } else {
      patch.server_state = 'stopped';
      patch.players = 0;
      patch.pending_action = 'restart';
      patch.pending_payload = makeCmdPayload('restart');
    }
  }
  return patch;
}

// ----------------------------- heartbeat -----------------------------
export async function handleHeartbeat(env, payload, now = nowSec()) {
  const st = await getState(env);
  const srv = payload.server || {};
  const patch = { last_heartbeat_at: now };

  // Confirmação (ack) do comando pendente enviado ao agente via heartbeat.
  if (payload.last_cmd_id && st.pending_payload) {
    try {
      const pp = JSON.parse(st.pending_payload);
      if (pp && pp.cmd_id && String(pp.cmd_id) === String(payload.last_cmd_id)) {
        patch.pending_action = null;
        patch.pending_payload = null;
      }
    } catch {
      // payload inválido: ignora
    }
  }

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
    const pendingNow = patch.pending_action || st.pending_action || null;
    if (srv.server_state === 'running' && pendingNow === 'restart') {
      // Reinício enfileirado: o servidor ainda está de pé até o agente buscar o comando.
      // Não podemos limpar o comando pendente aqui, senão ele nunca chega ao agente.
      patch.state = 'booting';
      patch.last_error = null;
    } else if (srv.server_state === 'running') {
      patch.state = 'running';
      if (pendingNow === 'start' || !pendingNow) {
        patch.pending_action = null;
        patch.pending_payload = null;
      }
      patch.last_error = null;
      patch.peak_players = Math.max(st.peak_players || 0, srv.players_count || 0);
      if (st.state !== 'running') {
        const opened = await openSession(env, st, now);
        if (opened) patch.peak_players = srv.players_count || 0;
      }
    } else if (srv.server_state === 'starting') {
      patch.state = 'booting';
      // Servidor já está subindo: comando de start cumpriu seu papel.
      if ((patch.pending_action || st.pending_action) === 'start') {
        patch.pending_action = null;
        patch.pending_payload = null;
      }
    } else if (srv.server_state === 'stopping') {
      patch.state = 'booting';
    } else if (srv.server_state === 'stopped') {
      if (st.state === 'running') patch.state = 'booting'; // reconciliação decide reiniciar
    }
  } else if (desiredAfterEvent === 'stopped' && !evPatch) {
    patch.players = 0;
    if (srv.server_state === 'stopped' || srv.server_state === 'stopping') {
      patch.pending_action = 'stop_codespace';
      patch.pending_payload = null;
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
    port_public_at: null,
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
    // Porta 8765 precisa ser pública para o Worker acessar o agente via HTTPS.
    // O GitHub volta a porta para privada após parar/retomar o Codespace; reaplica
    // a cada 60s enquanto o servidor está ligado para cobrir a hora em que o
    // agente termina de subir (antes disso a porta ainda pode não existir).
    if (cs && csState === 'Available' && (!st.port_public_at || now - st.port_public_at >= 60)) {
      const port = Number(env.AGENT_PORT || 8765) || 8765;
      if (await ensureAgentPortPublic(env, cs.name, port)) patch.port_public_at = now;
    }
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
        pending_payload: makeCmdPayload('start'),
        stop_requested_at: null,
        players: 0,
        last_error: null,
        last_heartbeat_at: null,
        server_state: 'stopped',
        agent_url: null,
        port_public_at: null,
      });
      return getState(env);
    }

    if (CS_BOOTING.has(stateName) || stateName === 'Starting') {
      await setState(env, {
        ...patch,
        state: 'starting_codespace',
        pending_action: st.pending_action || 'start',
        last_heartbeat_at: null,
        server_state: 'stopped',
      });
      return getState(env);
    }

    if (stateName !== 'Available') {
      // Estado desconhecido (ex.: Exporting, Updating): apenas informa.
      await setState(env, { ...patch, state: 'starting_codespace' });
      return getState(env);
    }

    // Codespace disponível: confia no heartbeat do agente (phone home).
    // Não tenta conectar na porta 8765 porque ela não é pública no Codespace.
    const targetUrl = deriveAgentUrl(env, cs.name);
    const patchWithUrl = { ...patch, codespace_name: cs.name, codespace_state: 'Available', agent_url: targetUrl };

    // Verifica se o agente fez heartbeat recente (< 120s). Se sim, usa os dados salvos no estado.
    // Sem heartbeat ainda: conta o tempo desde o pedido de ligar (não desde epoch).
    const hbRef = st.last_heartbeat_at || st.desired_changed_at || now;
    const age = Math.max(0, now - hbRef);
    const hasFreshHeartbeat = age < 120;

    if (!hasFreshHeartbeat) {
      // Fallback: tenta conectar no agente (útil no primeiro boot, antes do primeiro heartbeat)
      const probe = { ...st, ...patchWithUrl };
      const live = await tryAgentStatus(env, probe, 7000);
      if (!live) {
        // Agente ainda não respondeu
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
            'O Codespace ligou, mas o agente do painel não conectou em 15 minutos.',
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
      // Agente respondeu via fallback: sincroniza
      patchWithUrl.last_heartbeat_at = now;
      patchWithUrl.server_state = live.server_state || 'stopped';
      patchWithUrl.players = live.players_count || 0;
      if (live.max_players) patchWithUrl.max_players = live.max_players;
      await setState(env, patchWithUrl);
      return getState(env);
    }

    // Heartbeat recente: usa dados já salvos no estado (atualizados pelo handleHeartbeat)
    const fresh = await getState(env);
    patchWithUrl.server_state = fresh.server_state || 'stopped';
    patchWithUrl.players = fresh.players || 0;
    if (fresh.max_players) patchWithUrl.max_players = fresh.max_players;
    patchWithUrl.last_heartbeat_at = fresh.last_heartbeat_at;
    await setState(env, patchWithUrl);
    const st2 = await getState(env);

    if (st2.server_state === 'running') {
      if (st2.pending_action === 'restart') {
        // Comando de reinício ainda pendente de entrega via heartbeat.
        patchWithUrl.state = 'booting';
        patchWithUrl.last_error = null;
        await setState(env, patchWithUrl);
        return getState(env);
      }
      patchWithUrl.state = 'running';
      patchWithUrl.pending_action = null;
      patchWithUrl.last_error = null;
      patchWithUrl.stop_requested_at = null;
      await setState(env, patchWithUrl);
      if (st.state !== 'running') await openSession(env, { ...st, ...patchWithUrl }, now);
      return getState(env);
    }

    if (st2.server_state === 'starting') {
      patchWithUrl.state = 'booting';
      // Um reinício pendente não pode ser limpo aqui: o agente ainda precisa recebê-lo.
      if (st2.pending_action !== 'restart') {
        patchWithUrl.pending_action = null;
        patchWithUrl.pending_payload = null;
      }
      patchWithUrl.last_error = null;
      await setState(env, patchWithUrl);
      return getState(env);
    }

    if (st2.server_state === 'stopping') {
      patchWithUrl.state = 'booting';
      patchWithUrl.last_error = null;
      await setState(env, patchWithUrl);
      return getState(env);
    }

    // server_state === 'stopped': precisa iniciar o servidor via pending_action (phone home)
    // Define pending_action se ainda não estiver definido
    if (!st2.pending_action && st2.desired === 'running') {
      await setState(env, { ...patchWithUrl, pending_action: 'start', pending_payload: makeCmdPayload('start') });
      return getState(env);
    }

    // Se já tem pending_action e o servidor ainda está stopped, espera o agente processar
    if (st2.pending_action === 'start' || st2.pending_action === 'restart') {
      patchWithUrl.state = 'booting';
      await setState(env, patchWithUrl);
      return getState(env);
    }

    // Sem pending_action e desired não é running: servidor parado
    patchWithUrl.state = 'stopped';
    patchWithUrl.pending_action = null;
    await setState(env, patchWithUrl);
    return getState(env);
  }

  // ------------------------------------------------------------------ STOPPED
  if (!cs || isCsStopped(csState)) {
    return finalizeStopped(env, patch);
  }

  // Ainda ligado: espera o agente desligar o Minecraft (via phone-home), até 55s.
  const fresh = await getState(env);
  const stopAge = now - (fresh.stop_requested_at || fresh.desired_changed_at || now);
  const serverStillUp = ['running', 'starting'].includes(fresh.server_state || '');
  if (stopAge < 55 && (serverStillUp || fresh.pending_action === 'stop')) {
    const waitPatch = {
      ...patch,
      state: 'stopping',
      server_state: fresh.server_state || 'stopping',
    };
    // Garante que o comando stop chegue ao agente (reenvia com novo id se perdido).
    if (serverStillUp && fresh.pending_action !== 'stop') {
      waitPatch.pending_action = 'stop';
      waitPatch.pending_payload = makeCmdPayload('stop');
    } else if (!serverStillUp && fresh.server_state !== 'stopped') {
      waitPatch.server_state = 'stopping';
    }
    await setState(env, waitPatch);
    return getState(env);
  }

  const stopPatch = { ...patch, state: 'stopping', pending_action: 'stop_codespace', pending_payload: null, players: 0 };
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