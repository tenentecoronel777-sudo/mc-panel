// Cliente mínimo da API do GitHub para gerenciar o Codespace do servidor.

export class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function gh(env, method, path, body) {
  const pat = env.GITHUB_PAT;
  if (!pat) throw new GitHubError(503, 'GITHUB_PAT não configurado no Worker (use: npx wrangler secret put GITHUB_PAT).');
  const headers = {
    Authorization: `Bearer ${pat}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'mc-panel-worker',
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(`https://api.github.com${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    throw new GitHubError(502, `Falha de rede ao falar com o GitHub: ${err.message}`);
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const msg = (data && data.message) || text || `HTTP ${res.status}`;
    throw new GitHubError(res.status, `GitHub API (${res.status}): ${msg}`);
  }
  return data;
}

function repoPath(env) {
  return `/repos/${encodeURIComponent(env.GITHUB_OWNER)}/${encodeURIComponent(env.GITHUB_REPO)}`;
}

export function missingConfig(env) {
  const missing = [];
  if (!env.GITHUB_OWNER || env.GITHUB_OWNER === 'SEU_USUARIO_GITHUB') missing.push('GITHUB_OWNER');
  if (!env.GITHUB_REPO) missing.push('GITHUB_REPO');
  if (!env.GITHUB_PAT) missing.push('GITHUB_PAT');
  if (!env.AGENT_SECRET) missing.push('AGENT_SECRET');
  return missing;
}

export async function getRepo(env) {
  return gh(env, 'GET', repoPath(env));
}

export async function listRepoCodespaces(env) {
  const data = await gh(env, 'GET', `${repoPath(env)}/codespaces?per_page=100`);
  return Array.isArray(data) ? data : [];
}

export async function getCodespace(env, name) {
  if (!name) return null;
  try {
    return await gh(env, 'GET', `/user/codespaces/${encodeURIComponent(name)}`);
  } catch (err) {
    if (err instanceof GitHubError && err.status === 404) return null;
    throw err;
  }
}

export async function createCodespace(env, { repoId, machine, idleMinutes }) {
  const body = {
    repository_id: repoId,
    machine,
    display_name: 'Servidor Minecraft',
    idle_timeout_minutes: idleMinutes,
  };
  return gh(env, 'POST', '/user/codespaces', body);
}

export async function startCodespace(env, name) {
  return gh(env, 'POST', `/user/codespaces/${encodeURIComponent(name)}/start`);
}

export async function stopCodespace(env, name) {
  return gh(env, 'POST', `/user/codespaces/${encodeURIComponent(name)}/stop`);
}

// Garante que a porta do agente (8765) esteja pública no Codespace.
// O GitHub volta a porta para privada após parar/retomar o Codespace, e o Worker
// precisa conseguir falar com o agente por HTTPS direto (console, jogadores, etc.).
// Usa a API de túneis do Codespaces com o token de gerenciamento de portas.
export async function ensureAgentPortPublic(env, codespaceName, port = 8765) {
  try {
    const cs = await gh(env, 'GET', `/user/codespaces/${encodeURIComponent(codespaceName)}?internal=true`);
    const tp = cs && cs.connection && cs.connection.tunnelProperties;
    if (!tp || !tp.tunnelId) return false;
    const token = tp.managePortsAccessToken || (cs.connection && cs.connection.managePortsAccessToken) || tp.connectAccessToken;
    if (!token) return false;
    const service = String(tp.serviceUri || `https://${tp.clusterId}.rel.tunnels.api.visualstudio.com/`).replace(/\/+$/, '');
    const base = `${service}/tunnels/${encodeURIComponent(tp.tunnelId)}/ports/${Number(port)}?includePorts=true&api-version=2023-09-27-preview`;
    const headers = {
      Authorization: `Tunnel ${token}`,
      'Content-Type': 'application/json;charset=UTF-8',
      'User-Agent': 'mc-panel-worker',
      Accept: 'application/json',
    };
    const cur = await fetch(base, { headers });
    if (cur.ok) {
      const data = await cur.json().catch(() => null);
      const entries = (data && data.accessControl && data.accessControl.entries) || [];
      if (entries.some((e) => e && e.type === 'Anonymous')) return true;
      // Entrada existente está privada: recria como anônima (mesmo fluxo do gh CLI).
      const del = await fetch(base, { method: 'DELETE', headers });
      if (!del.ok && del.status !== 404) return false;
    } else if (cur.status !== 404) {
      return false;
    }
    const body = {
      portNumber: Number(port),
      labels: ['UserForwardedPort'],
      protocol: 'http',
      accessControl: { entries: [{ type: 'Anonymous', subjects: [], scopes: ['connect'] }] },
      portForwardingUris: null,
      inspectionUri: '',
    };
    const put = await fetch(base, {
      method: 'PUT',
      headers: { ...headers, 'If-None-Match': '*' },
      body: JSON.stringify(body),
    });
    return put.ok;
  } catch {
    return false;
  }
}

const CS_STOPPED = new Set(['Shutdown', 'Stopped', 'Deleted', 'Failed', 'Archived']);

export function isCsStopped(state) {
  return CS_STOPPED.has(String(state || ''));
}

export function isCsAvailable(state) {
  return String(state || '') === 'Available';
}
