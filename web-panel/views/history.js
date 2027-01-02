// Histórico: sessões do Codespace/servidor e trilha de auditoria do painel.

const END_REASON_LABELS = {
  idle: 'Sem jogadores por 5 min',
  join_window: 'Ninguém entrou em 15 min',
  manual: 'Parado pelo painel',
  console: 'Comando stop no console',
  crash: 'Encerrou inesperadamente',
  max_session: 'Limite de 4h (reinício automático)',
  restart: 'Reinício',
  restore: 'Restauração de backup',
  codespace_stop: 'Codespace desligado',
  max_lifetime: 'Limite do Codespace',
  error: 'Erro',
};

const ACTION_LABELS = {
  login: 'Entrou no painel',
  logout: 'Saiu do painel',
  login_failed: 'Tentativa de login falhou',
  power_start: 'Ligou o servidor',
  power_stop: 'Desligou o servidor',
  power_restart: 'Reiniciou o servidor',
  console: 'Comando no console',
  chat: 'Mensagem no chat',
  player_kick: 'Expulsou jogador',
  player_ban: 'Baniu jogador',
  player_pardon: 'Desbaniu jogador',
  player_op: 'Deu OP',
  player_deop: 'Removeu OP',
  player_tell: 'Mensagem privada',
  whitelist_add: 'Adicionou à whitelist',
  whitelist_remove: 'Removeu da whitelist',
  file_write: 'Editou arquivo',
  file_mkdir: 'Criou pasta',
  file_rename: 'Renomeou arquivo',
  file_delete: 'Apagou arquivo',
  mod_toggle: 'Ativou/desativou mod',
  mod_delete: 'Removeu mod',
  mods_restore: 'Restaurou mods',
  mod_upload: 'Enviou mod',
  settings_update: 'Alterou ajustes',
  icon_update: 'Alterou ícone',
  backup_create: 'Criou backup',
  backup_restore: 'Restaurou backup',
  backup_delete: 'Apagou backup',
  playit_restart: 'Reiniciou túneis playit',
  panel_settings: 'Alterou endereços',
};

const ACTION_TONES = {
  power_start: 'ok',
  power_restart: 'info',
  power_stop: 'warn',
  login_failed: 'danger',
  player_ban: 'danger',
  player_kick: 'warn',
  file_delete: 'warn',
  mod_delete: 'warn',
  backup_delete: 'warn',
  backup_restore: 'warn',
  player_op: 'purple',
  player_deop: 'purple',
};

function actionLabel(action) {
  return ACTION_LABELS[action] || action || 'Ação';
}

function fmtDurationBetween(a, b) {
  if (!a) return '—';
  const end = b || Math.floor(Date.now() / 1000);
  const total = Math.max(0, end - a);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

export async function render(root, app) {
  const { escapeHtml, fmtDateTime, fmtAgo } = app;
  let active = true;
  let tab = 'sessions';
  let loading = false;
  let error = '';
  let sessions = null;
  let entries = null;
  let filter = '';
  let actionFilter = '';
  let lastLoaded = 0;

  root.innerHTML = `
    <div class="stack">
      <section class="card">
        <div class="card-head">
          <div>
            <h2>Histórico</h2>
            <div class="card-sub">Sessões de jogo e registro de tudo o que foi feito pelo painel</div>
          </div>
          <div class="row">
            <span class="muted small" id="hist-updated"></span>
            <button class="btn sm ghost" type="button" id="hist-reload">Atualizar</button>
          </div>
        </div>
        <div class="tabs" id="hist-tabs" style="margin-bottom:14px">
          <button class="tab" type="button" data-tab="sessions">Sessões</button>
          <button class="tab" type="button" data-tab="audit">Auditoria</button>
        </div>
        <div id="hist-body"><div class="loading-line"><span class="spinner"></span> Carregando histórico…</div></div>
      </section>
    </div>`;

  const tabsEl = root.querySelector('#hist-tabs');
  const bodyEl = root.querySelector('#hist-body');
  const reloadBtn = root.querySelector('#hist-reload');
  const updatedEl = root.querySelector('#hist-updated');

  function paintTabs() {
    tabsEl.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  }

  function paintSessions() {
    if (!sessions) {
      bodyEl.innerHTML = '<div class="loading-line"><span class="spinner"></span> Carregando sessões…</div>';
      return;
    }
    if (!sessions.length) {
      bodyEl.innerHTML = '<div class="empty"><strong>Nenhuma sessão registrada</strong>As sessões aparecem aqui quando o servidor é ligado pelo painel.</div>';
      return;
    }
    const rows = sessions
      .map((s) => {
        const live = !s.ended_at;
        const reason = s.end_reason ? (END_REASON_LABELS[s.end_reason] || s.end_reason) : '';
        const tone = live ? 'ok' : s.end_reason === 'crash' || s.end_reason === 'error' ? 'danger' : 'info';
        return `<tr>
          <td class="nowrap small">${escapeHtml(fmtDateTime(s.started_at))}</td>
          <td class="nowrap small">${live ? '<span class="badge ok">em andamento</span>' : escapeHtml(fmtDateTime(s.ended_at))}</td>
          <td class="nowrap small mono">${escapeHtml(fmtDurationBetween(s.started_at, s.ended_at))}</td>
          <td class="nowrap small">${live ? '—' : `<span class="badge ${tone}">${escapeHtml(reason || 'Encerrada')}</span>`}</td>
          <td class="nowrap small">${escapeHtml(String(s.peak_players ?? 0))}</td>
          <td class="nowrap small muted">${escapeHtml(s.woken_by || '—')}</td>
        </tr>`;
      })
      .join('');
    bodyEl.innerHTML = `<div class="table-wrap"><table class="data">
      <thead><tr><th>Início</th><th>Fim</th><th>Duração</th><th>Como terminou</th><th>Pico</th><th>Ligado por</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
  }

  function paintAudit() {
    if (!entries) {
      bodyEl.innerHTML = '<div class="loading-line"><span class="spinner"></span> Carregando auditoria…</div>';
      return;
    }
    const actions = [...new Set(entries.map((e) => e.action).filter(Boolean))].sort();
    const q = filter.trim().toLowerCase();
    const filtered = entries.filter((e) => {
      if (actionFilter && e.action !== actionFilter) return false;
      if (!q) return true;
      return [e.actor, e.action, actionLabel(e.action), e.detail, e.ip]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
    });
    const filterOptions = ['', ...actions]
      .map((a) => `<option value="${escapeHtml(a)}"${a === actionFilter ? ' selected' : ''}>${a ? escapeHtml(actionLabel(a)) : 'Todas as ações'}</option>`)
      .join('');
    const rows = filtered
      .map((e) => {
        const tone = ACTION_TONES[e.action] || '';
        return `<tr>
          <td class="nowrap small" title="${escapeHtml(fmtDateTime(e.at))}">${escapeHtml(fmtAgo(e.at))}</td>
          <td class="nowrap small">${escapeHtml(e.actor || '—')}</td>
          <td class="nowrap"><span class="badge ${tone}">${escapeHtml(actionLabel(e.action))}</span></td>
          <td class="small mono" style="word-break:break-word">${escapeHtml(e.detail || '')}</td>
          <td class="nowrap small muted mono">${escapeHtml(e.ip || '')}</td>
        </tr>`;
      })
      .join('');
    bodyEl.innerHTML = `
      <div class="row" style="margin-bottom:12px">
        <input id="hist-search" type="search" placeholder="Buscar por usuário, ação, detalhe ou IP…" value="${escapeHtml(filter)}" style="flex:1;min-width:180px" aria-label="Buscar na auditoria">
        <select id="hist-action" aria-label="Filtrar por ação">${filterOptions}</select>
      </div>
      ${
        filtered.length
          ? `<div class="table-wrap"><table class="data">
              <thead><tr><th>Quando</th><th>Usuário</th><th>Ação</th><th>Detalhe</th><th>IP</th></tr></thead>
              <tbody>${rows}</tbody>
            </table></div>`
          : `<div class="empty"><strong>Nada encontrado</strong>${entries.length ? 'Tente outro termo ou filtro.' : 'Nenhuma ação registrada ainda.'}</div>`
      }`;
    const search = bodyEl.querySelector('#hist-search');
    const actionSel = bodyEl.querySelector('#hist-action');
    if (search) {
      search.addEventListener('input', () => {
        filter = search.value;
        const pos = search.selectionStart;
        paintAudit();
        const again = bodyEl.querySelector('#hist-search');
        if (again) {
          again.focus();
          try {
            again.setSelectionRange(pos, pos);
          } catch {
            /* ignore */
          }
        }
      });
    }
    if (actionSel) {
      actionSel.addEventListener('change', () => {
        actionFilter = actionSel.value;
        paintAudit();
      });
    }
  }

  function paint() {
    paintTabs();
    if (tab === 'sessions') paintSessions();
    else paintAudit();
    if (lastLoaded) updatedEl.textContent = `Atualizado ${fmtAgo(lastLoaded)}`;
  }

  async function load(silent = false) {
    if (!active || loading) return;
    loading = true;
    if (!silent) {
      error = '';
      if (tab === 'sessions') sessions = null;
      else entries = null;
      paint();
    }
    try {
      if (tab === 'sessions') {
        const res = await app.request('/sessions');
        if (!active) return;
        sessions = Array.isArray(res.sessions) ? res.sessions : [];
      } else {
        const res = await app.request('/audit?limit=200');
        if (!active) return;
        entries = Array.isArray(res.entries) ? res.entries : [];
      }
      error = '';
      lastLoaded = Math.floor(Date.now() / 1000);
    } catch (err) {
      if (!active || err.status === 401) return;
      error = err.message || 'Falha ao carregar histórico.';
    } finally {
      loading = false;
    }
    if (!active) return;
    if (error) {
      bodyEl.innerHTML = `<div class="alert danger">${escapeHtml(error)}<div style="margin-top:10px"><button class="btn sm" type="button" id="hist-retry">Tentar novamente</button></div></div>`;
      const retry = bodyEl.querySelector('#hist-retry');
      if (retry) retry.addEventListener('click', () => load(false));
      return;
    }
    paint();
  }

  tabsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tab]');
    if (!btn) return;
    const next = btn.dataset.tab;
    if (next === tab) return;
    tab = next;
    error = '';
    load(false);
  });
  reloadBtn.addEventListener('click', () => load(false));

  paint();
  await load(false);

  return () => {
    active = false;
  };
}
