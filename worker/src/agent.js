// Comunicação autenticada do Worker com o agente que roda dentro do Codespace.
import { HttpError } from './util.js';

export function deriveAgentUrl(env, codespaceName) {
  if (!codespaceName) return null;
  const port = env.AGENT_PORT || '8765';
  const domain = env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN || 'app.github.dev';
  return `https://${codespaceName}-${port}.${domain}`;
}

export function resolveAgentUrl(env, st) {
  // Prioridade 1: URL explícita via env (ex.: túnel playit.gg para o agente)
  if (env.AGENT_URL) return env.AGENT_URL;
  // Prioridade 2: URL salva no estado (do último heartbeat bem-sucedido)
  if (st && st.agent_url) return st.agent_url;
  // Prioridade 3: deriva do Codespace (port forwarding do GitHub)
  return deriveAgentUrl(env, st && st.codespace_name);
}

export function agentUnreachableError() {
  return new HttpError(
    503,
    'O agente do servidor não respondeu. O Codespace pode estar desligado ou ainda iniciando.',
    { code: 'agent_unreachable' },
  );
}

export async function agentRequest(env, st, path, opts = {}) {
  const { method = 'GET', body, headers = {}, timeoutMs = 15000 } = opts;
  const base = resolveAgentUrl(env, st);
  if (!base) throw agentUnreachableError();
  if (!env.AGENT_SECRET) throw new HttpError(503, 'AGENT_SECRET não configurado no Worker.');
  const init = {
    method,
    headers: { 'X-Agent-Secret': env.AGENT_SECRET, ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined && body !== null) init.body = body;
  let res;
  try {
    res = await fetch(base + path, init);
  } catch {
    throw agentUnreachableError();
  }
  if (!res.ok) {
    let msg = `O agente respondeu com erro HTTP ${res.status}.`;
    try {
      const data = await res.clone().json();
      if (data && data.error) msg = String(data.error);
    } catch {
      // corpo não-JSON
    }
    if (res.status === 401) msg = 'O agente recusou a autenticação (AGENT_SECRET diferente entre Worker e Codespace).';
    throw new HttpError(res.status >= 500 ? 502 : res.status, msg, { code: 'agent_error' });
  }
  return res;
}

export async function agentJson(env, st, path, opts = {}) {
  const res = await agentRequest(env, st, path, opts);
  try {
    return await res.json();
  } catch {
    throw new HttpError(502, 'Resposta inválida do agente.', { code: 'agent_error' });
  }
}

export async function tryAgentStatus(env, st, timeoutMs = 6000) {
  try {
    return await agentJson(env, st, '/status', { timeoutMs });
  } catch {
    return null;
  }
}
