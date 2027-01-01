// Núcleo do painel (PWA): API, sessão, navegação, status ao vivo, toasts e diálogos.

const ICONS = {
  overview: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/>',
  console: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
  players: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  mods: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>',
  files: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  backups: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
  settings: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
  account: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
};

export const VIEWS = [
  { id: 'overview', label: 'Visão geral' },
  { id: 'console', label: 'Console' },
  { id: 'players', label: 'Jogadores' },
  { id: 'mods', label: 'Mods' },
  { id: 'files', label: 'Arquivos' },
  { id: 'backups', label: 'Backups' },
  { id: 'history', label: 'Histórico' },
  { id: 'settings', label: 'Ajustes' },
  { id: 'account', label: 'Conta' },
];

function iconSvg(name) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;
}

const state = {
  me: null,
  status: null,
  statusAt: 0,
  statusError: null,
  view: null,
  viewMounted: false,
  pollingBusy: false,
  pollTimer: null,
  statusListeners: new Set(),
  installPrompt: null,
  sessionExpiredNotified: false,
  lastUsername: '',
};

// ------------------------------ utilidades ------------------------------
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'value') el.value = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  for (const c of children.flat(4)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function fmtDuration(total) {
  total = Math.max(0, Math.round(Number(total) || 0));
  if (total < 60) return `${total}s`;
  const d = Math.floor(total / 86400);
  const hrs = Math.floor((total % 86400) / 3600);
  const min = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (d > 0) return `${d}d ${hrs}h`;
  if (hrs > 0) return `${hrs}h ${String(min).padStart(2, '0')}m`;
  return `${min}m ${String(sec).padStart(2, '0')}s`;
}

export function fmtClock(total) {
  const t = Math.max(0, Math.round(Number(total) || 0));
  const hrs = Math.floor(t / 3600);
  const min = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  if (hrs > 0) return `${hrs}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

export function fmtBytes(n) {
  if (!Number.isFinite(Number(n))) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function fmtDateTime(ts) {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function fmtAgo(ts) {
  if (!ts) return '—';
  const s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (s < 60) return `há ${s}s`;
  if (s < 3600) return `há ${Math.floor(s / 60)} min`;
  if (s < 86400) return `há ${Math.floor(s / 3600)}h`;
  return `há ${Math.floor(s / 86400)}d`;
}

// ------------------------------ API ------------------------------
export async function request(path, opts = {}) {
  const { method = 'GET', json: jsonBody, body, raw = false, headers = {} } = opts;
  const init = { method, credentials: 'same-origin', headers: { 'X-Requested-With': 'mcpanel', ...headers } };
  if (jsonBody !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(jsonBody);
  } else if (body !== undefined) {
    init.body = body;
  }
  let res;
  try {
    res = await fetch(`/api${path}`, init);
  } catch {
    const err = new Error('Sem conexão com o painel. Verifique sua internet e tente de novo.');
    err.network = true;
    throw err;
  }
  if (raw && res.ok) return res;
  let data = null;
  let text = '';
  try {
    text = await res.text();
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Erro HTTP ${res.status}`);
    err.status = res.status;
    err.data = data || {};
    if (res.status === 401 && !path.startsWith('/login') && !path.startsWith('/me')) handleSessionExpired();
    throw err;
  }
  if (raw) return res;
  return data;
}

// ------------------------------ toasts ------------------------------
export function toast(message, type = 'info', ms = 4200) {
  const root = document.getElementById('toasts');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = String(message);
  root.appendChild(el);
  while (root.children.length > 4) root.removeChild(root.firstElementChild);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity .25s';
    setTimeout(() => el.remove(), 260);
  }, ms);
}

export async function copyText(text) {
  const value = String(text ?? '');
  try {
    await navigator.clipboard.writeText(value);
    toast('Copiado para a área de transferência.', 'ok', 1700);
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      toast('Copiado.', 'ok', 1700);
    } catch {
      toast('Não foi possível copiar automaticamente.', 'error');
    }
  }
}

// ------------------------------ modais ------------------------------
function openModalNode(node) {
  const root = document.getElementById('modal-root');
  const backdrop = h('div', { class: 'modal-backdrop' });
  backdrop.appendChild(node);
  return new Promise((resolve) => {
    let done = false;
    const close = (value) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close(null);
    };
    backdrop.addEventListener('mousedown', (e) => {
      if (e.target === backdrop) close(null);
    });
    document.addEventListener('keydown', onKey);
    root.appendChild(backdrop);
    node._close = close;
  });
}

export function confirmDialog({ title, message = '', confirmText = 'Confirmar', cancelText = 'Cancelar', danger = false }) {
  const modal = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' });
  modal.append(
    h('h3', {}, title),
    message ? h('p', {}, message) : null,
    h(
      'div',
      { class: 'modal-actions' },
      h('button', { class: 'btn ghost', type: 'button', onclick: () => modal._close(false) }, cancelText),
      h('button', { class: `btn ${danger ? 'danger solid' : 'primary'}`, type: 'button', onclick: () => modal._close(true) }, confirmText),
    ),
  );
  return openModalNode(modal);
}

export function promptDialog({ title, label = '', value = '', placeholder = '', confirmText = 'Salvar', help = '', validate = null }) {
  const modal = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' });
  const input = h('input', { type: 'text', value, placeholder, autocomplete: 'off', spellcheck: 'false' });
  const errBox = h('div', { class: 'alert danger hidden' });
  const submit = () => {
    const v = input.value.trim();
    const msg = validate ? validate(v) : !v ? 'Preencha o campo.' : null;
    if (msg) {
      errBox.textContent = msg;
      errBox.classList.remove('hidden');
      input.focus();
      return;
    }
    modal._close(v);
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    }
  });
  modal.append(
    h('h3', {}, title),
    h('label', { class: 'field' }, h('span', {}, label), input, help ? h('span', { class: 'help' }, help) : null),
    errBox,
    h(
      'div',
      { class: 'modal-actions' },
      h('button', { class: 'btn ghost', type: 'button', onclick: () => modal._close(null) }, 'Cancelar'),
      h('button', { class: 'btn primary', type: 'button', onclick: submit }, confirmText),
    ),
  );
  setTimeout(() => {
    input.focus();
    input.select();
  }, 30);
  return openModalNode(modal);
}

// ------------------------------ sessão / status ------------------------------
export function statusInfo(s) {
  const st = (s && s.state) || {};
  const ag = (s && s.agent) || null;
  const online = !!(s && s.online);
  const serverState = (ag && ag.server_state) || st.server_state || 'stopped';
  let out;
  if (st.state === 'stopped') {
    out = { key: 'off', label: 'Desligado', tone: 'muted', detail: 'O servidor está desligado. Ligue quando quiser jogar.', cls: 'state-off' };
  } else if (st.state === 'starting_codespace') {
    out = {
      key: 'starting',
      label: 'Ligando a máquina',
      tone: 'warn',
      detail: 'Preparando o Codespace. Na primeira vez pode levar de 1 a 3 minutos.',
      cls: 'state-busy',
    };
  } else if (st.state === 'booting') {
    out = { key: 'booting', label: 'Iniciando o servidor', tone: 'warn', detail: 'Carregando o mundo e os mods…', cls: 'state-busy' };
  } else if (st.state === 'stopping') {
    out = { key: 'stopping', label: 'Desligando…', tone: 'warn', detail: 'Salvando o mundo e desligando o Codespace.', cls: 'state-busy' };
  } else if (st.state === 'error') {
    out = { key: 'error', label: 'Erro', tone: 'danger', detail: st.last_error || 'Algo deu errado.', cls: 'state-err' };
  } else if (online && serverState === 'running') {
    out = {
      key: 'online',
      label: 'Online',
      tone: 'ok',
      detail: `${(ag && ag.players_count) ?? 0} de ${(ag && ag.max_players) ?? st.max_players ?? 20} jogador(es) conectado(s).`,
      cls: '',
    };
  } else if (online) {
    out = { key: 'booting', label: 'Iniciando o servidor', tone: 'warn', detail: 'Aguardando o servidor ficar pronto…', cls: 'state-busy' };
  } else if (st.state === 'running') {
    out = {
      key: 'offline',
      label: 'Sem resposta do agente',
      tone: 'danger',
      detail: 'O Codespace está ligado, mas o agente não respondeu. Tentando reconectar…',
      cls: 'state-err',
    };
  } else {
    out = { key: 'booting', label: 'Iniciando o servidor', tone: 'warn', detail: 'Aguardando o agente…', cls: 'state-busy' };
  }
  return { ...out, serverState, online, agent: ag, state: st };
}

function applyPanelTitle(title) {
  const t = String(title || 'Painel do Servidor').slice(0, 60);
  const brand = document.getElementById('brand-title');
  if (brand) brand.textContent = t;
  const loginTitle = document.getElementById('login-title');
  if (loginTitle) loginTitle.textContent = t;
}

function paintChrome() {
  const s = state.status;
  const dot = document.getElementById('top-dot');
  const topTitle = document.getElementById('top-title');
  const topSub = document.getElementById('top-sub');
  const side = document.getElementById('side-status');
  const topPlayers = document.getElementById('top-players');
  const topTps = document.getElementById('top-tps');
  const banner = document.getElementById('banner');
  if (!s) {
    topTitle.textContent = state.statusError ? 'Painel indisponível' : 'Carregando…';
    topSub.textContent = state.statusError || '';
    return;
  }
  const info = statusInfo(s);
  const st = s.state;
  dot.className = `dot ${info.tone}`;
  topTitle.textContent = info.label;
  topSub.textContent = info.detail;
  side.innerHTML = `<span class="dot ${info.tone}"></span><div class="grow"><span>${escapeHtml(info.label)}</span><span class="sub">${escapeHtml(
    s.online ? 'Agente conectado' : st.state === 'starting_codespace' ? 'Codespace ligando' : st.state === 'stopped' ? 'Servidor desligado' : 'Aguardando conexão',
  )}</span></div>`;
  const ag = s.agent;
  const players = ag ? ag.players_count ?? 0 : st.players || 0;
  const maxPlayers = (ag && ag.max_players) || st.max_players || 20;
  topPlayers.textContent = `Jogadores ${players}/${maxPlayers}`;
  topTps.textContent = ag && typeof ag.tps === 'number' ? `TPS ${ag.tps.toFixed(1)}` : 'TPS —';
  const title = (s.panel && s.panel.title) || 'Painel do Servidor';
  document.title = `${info.label} · ${title}`;
  applyPanelTitle(title);

  let bannerMsg = '';
  let bannerType = 'info';
  if (st.last_error && (st.state === 'error' || ['crash', 'error'].includes(st.stop_reason))) {
    bannerMsg = st.last_error;
    bannerType = 'danger';
  } else if (state.statusError) {
    bannerMsg = state.statusError;
    bannerType = 'warn';
  }
  if (bannerMsg) {
    banner.className = `banner ${bannerType}`;
    banner.textContent = bannerMsg;
  } else {
    banner.className = 'banner hidden';
    banner.textContent = '';
  }
}

let pollHandle = null;
async function refreshStatus() {
  if (!state.me || !state.me.authenticated) return null;
  if (state.pollingBusy) return state.status;
  state.pollingBusy = true;
  try {
    const s = await request('/status');
    state.status = s;
    state.statusAt = Date.now();
    state.statusError = null;
    paintChrome();
    for (const fn of [...state.statusListeners]) {
      try {
        fn(s);
      } catch (e) {
        console.error(e);
      }
    }
    return s;
  } catch (e) {
    if (e.status === 401) return null;
    state.statusError = e.message;
    paintChrome();
    return state.status;
  } finally {
    state.pollingBusy = false;
  }
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(() => {
    if (document.hidden) return;
    refreshStatus();
  }, 4000);
}
function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
}

function handleSessionExpired() {
  if (!state.me || !state.me.authenticated) return;
  if (state.me.username) state.lastUsername = state.me.username;
  state.me = { authenticated: false };
  stopPolling();
  showLogin();
  if (!state.sessionExpiredNotified) {
    state.sessionExpiredNotified = true;
    toast('Sua sessão expirou. Entre novamente.', 'error');
  }
}

// ------------------------------ navegação ------------------------------
function renderNav() {
  const nav = document.getElementById('nav');
  const mobile = document.getElementById('mobile-nav');
  nav.innerHTML = VIEWS.map(
    (v) => `<button class="nav-btn" type="button" data-view="${v.id}">${iconSvg(v.id)}<span>${v.label}</span></button>`,
  ).join('');
  mobile.innerHTML = VIEWS.map(
    (v) => `<button class="mnav-btn" type="button" data-view="${v.id}">${iconSvg(v.id)}<span>${v.label}</span></button>`,
  ).join('');
  const onClick = (e) => {
    const btn = e.target.closest('[data-view]');
    if (!btn) return;
    const id = btn.dataset.view;
    const targetHash = `#/${id}`;
    if (location.hash !== targetHash) location.hash = targetHash;
    else navigate(id);
  };
  nav.addEventListener('click', onClick);
  mobile.addEventListener('click', onClick);
}

function viewFromHash() {
  const raw = (location.hash || '').replace(/^#\/?/, '').split('?')[0].trim();
  return VIEWS.some((v) => v.id === raw) ? raw : 'overview';
}

let currentCleanup = null;
let navToken = 0;

export async function navigate(viewId) {
  if (!VIEWS.some((v) => v.id === viewId)) viewId = 'overview';
  if (state.view === viewId && state.viewMounted) return;
  state.view = viewId;
  document.querySelectorAll('[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === viewId));
  const token = ++navToken;
  if (typeof currentCleanup === 'function') {
    try {
      currentCleanup();
    } catch (e) {
      console.error(e);
    }
  }
  currentCleanup = null;
  state.viewMounted = false;
  const viewEl = document.getElementById('view');
  viewEl.innerHTML = '<div class="card"><div class="loading-line"><span class="spinner"></span> Carregando…</div></div>';
  try {
    const mod = await import(`./views/${viewId}.js`);
    if (token !== navToken) return;
    viewEl.innerHTML = '';
    const cleanup = await mod.render(viewEl, app);
    if (token !== navToken) {
      if (typeof cleanup === 'function') cleanup();
      return;
    }
    currentCleanup = typeof cleanup === 'function' ? cleanup : null;
    state.viewMounted = true;
    window.scrollTo({ top: 0, behavior: 'auto' });
  } catch (e) {
    console.error(e);
    if (token === navToken) {
      viewEl.innerHTML = `<div class="alert danger">Não foi possível abrir esta tela: ${escapeHtml(e.message)}</div>`;
    }
  }
}

// ------------------------------ login / app ------------------------------
function showLoginError(message) {
  const box = document.getElementById('login-error');
  if (!message) {
    box.classList.add('hidden');
    box.textContent = '';
  } else {
    box.textContent = message;
    box.classList.remove('hidden');
  }
}

function showLogin() {
  document.getElementById('app-shell').classList.add('hidden');
  const login = document.getElementById('login-screen');
  login.classList.remove('hidden');
  document.getElementById('side-status').innerHTML = '';
  document.getElementById('top-title').textContent = 'Carregando…';
  const userField = document.getElementById('login-username');
  if (userField && !userField.value && state.lastUsername) userField.value = state.lastUsername;
  showLoginError('');
  state.status = null;
  navToken += 1;
  if (typeof currentCleanup === 'function') {
    try {
      currentCleanup();
    } catch {
      // ignora
    }
  }
  currentCleanup = null;
  state.viewMounted = false;
  state.view = null;
  setTimeout(() => {
    const u = document.getElementById('login-username');
    if (u && !u.value) u.focus();
    else document.getElementById('login-password')?.focus();
  }, 60);
}

async function enterApp() {
  state.sessionExpiredNotified = false;
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');
  const userEl = document.getElementById('side-user');
  if (userEl) userEl.textContent = `Conectado como ${state.me.username || 'dono'}`;
  startPolling();
  await refreshStatus();
  navigate(viewFromHash());
}

async function doLogout() {
  try {
    await request('/logout', { method: 'POST' });
  } catch {
    // mesmo se falhar, limpa a tela
  }
  if (state.me && state.me.username) state.lastUsername = state.me.username;
  state.me = { authenticated: false };
  stopPolling();
  showLogin();
}

function bindChrome() {
  document.getElementById('btn-logout').addEventListener('click', doLogout);

  const installBtn = document.getElementById('btn-install');
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.installPrompt = e;
    installBtn.classList.remove('hidden');
  });
  installBtn.addEventListener('click', async () => {
    if (!state.installPrompt) return;
    state.installPrompt.prompt();
    try {
      await state.installPrompt.userChoice;
    } catch {
      // ignora
    }
    state.installPrompt = null;
    installBtn.classList.add('hidden');
  });
  window.addEventListener('appinstalled', () => installBtn.classList.add('hidden'));

  window.addEventListener('hashchange', () => {
    if (state.me && state.me.authenticated) navigate(viewFromHash());
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.me && state.me.authenticated) refreshStatus();
  });
}

function bindLogin() {
  const form = document.getElementById('login-form');
  const user = document.getElementById('login-username');
  const pass = document.getElementById('login-password');
  const totp = document.getElementById('login-totp');
  const totpField = document.getElementById('login-totp-field');
  const submit = document.getElementById('login-submit');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!user.value.trim() || !pass.value) {
      showLoginError('Informe usuário e senha.');
      return;
    }
    showLoginError('');
    submit.disabled = true;
    const original = submit.textContent;
    submit.innerHTML = '<span class="spinner"></span> Entrando…';
    try {
      const data = await request('/login', {
        method: 'POST',
        json: { username: user.value.trim(), password: pass.value, totp: totp.value.trim() },
      });
      state.lastUsername = data.username || user.value.trim();
      state.me = { authenticated: true, username: data.username, totp_enabled: !!data.totp_enabled };
      form.reset();
      totpField.classList.add('hidden');
      totp.required = false;
      await enterApp();
    } catch (err) {
      if (err.data && err.data.totp_required) {
        totpField.classList.remove('hidden');
        totp.required = true;
        totp.focus();
      }
      showLoginError(err.message);
      if (!(err.data && err.data.totp_required)) pass.select();
    } finally {
      submit.disabled = false;
      submit.textContent = original;
    }
  });
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

// ------------------------------ contexto exportado ------------------------------
export const app = {
  request,
  h,
  toast,
  confirm: confirmDialog,
  prompt: promptDialog,
  copy: copyText,
  applyPanelTitle,
  getStatus: () => state.status,
  statusAt: () => state.statusAt,
  refreshStatus,
  onStatus(fn) {
    state.statusListeners.add(fn);
    return () => state.statusListeners.delete(fn);
  },
  me: () => state.me,
  navigate,
  statusInfo,
  fmtDuration,
  fmtClock,
  fmtBytes,
  fmtDateTime,
  fmtAgo,
  escapeHtml,
  state,
};

async function boot() {
  renderNav();
  bindChrome();
  bindLogin();
  registerServiceWorker();
  try {
    const info = await request('/me');
    if (info && info.panel_title) applyPanelTitle(info.panel_title);
    if (info && info.authenticated) {
      state.me = info;
      await enterApp();
    } else {
      state.me = info || { authenticated: false };
      showLogin();
    }
  } catch (e) {
    state.me = { authenticated: false };
    showLogin();
    showLoginError(e.message);
  }
}

boot();
