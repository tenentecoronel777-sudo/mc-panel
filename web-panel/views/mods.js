// Mods: lista do pacote padrão + personalizados, ativar/desativar, excluir, enviar .jar, restaurar.

const ROLE_LABELS = {
  optimization: 'Otimização',
  library: 'Biblioteca',
  profiling: 'Perfil',
  pregen: 'Pré-geração',
  bugfix: 'Correção',
  crossplay: 'Crossplay',
  auth: 'Login',
  voice: 'Voz',
  skin: 'Skins',
  security: 'Segurança',
  custom: 'Personalizado',
};

const ROLE_ICONS = {
  optimization: '⚡',
  library: '📚',
  profiling: '📊',
  pregen: '🗺️',
  bugfix: '🐞',
  crossplay: '🌐',
  auth: '🔐',
  voice: '🎙️',
  skin: '🎨',
  security: '🛡️',
  custom: '🧩',
};

const FILTERS = [
  { id: 'all', label: 'Todos' },
  { id: 'optimization', label: 'Otimização' },
  { id: 'library', label: 'Bibliotecas' },
  { id: 'other', label: 'Outros' },
  { id: 'disabled', label: 'Desativados' },
  { id: 'removed', label: 'Removidos' },
];

export async function render(root, app) {
  const { escapeHtml } = app;
  let active = true;
  let data = null;
  let loading = true;
  let error = '';
  let filter = 'all';
  let search = '';
  let uploading = null;
  let restoring = false;
  let jobTimer = null;
  let busySlug = null;
  let lastOnline = !!(app.getStatus() && app.getStatus().online);

  root.innerHTML = `
    <div class="stack">
      <div id="mods-banner"></div>
      <div class="grid stats" id="mods-stats"></div>
      <section class="card">
        <div class="card-head">
          <div><h2>Mods do servidor</h2><div class="card-sub" id="mods-sub">Carregando…</div></div>
          <div class="row">
            <button class="btn sm ghost" type="button" id="mods-reload">Atualizar</button>
            <button class="btn sm" type="button" id="mods-restore">Restaurar pacote padrão</button>
            <label class="btn sm primary" for="mods-file">Enviar mod .jar</label>
            <input id="mods-file" type="file" accept=".jar,application/java-archive" class="hidden">
          </div>
        </div>
        <div id="mods-msg"></div>
        <div class="row" style="margin:12px 0">
          <input id="mods-search" type="search" placeholder="Buscar por nome, slug ou arquivo…" style="max-width:340px" autocomplete="off" aria-label="Buscar mods">
          <div class="tabs" id="mods-tabs"></div>
        </div>
        <div id="mods-list" class="stack sm"><div class="loading-line"><span class="spinner"></span> Carregando mods…</div></div>
      </section>
      <section class="card">
        <div class="card-head"><div><h2>Como funciona</h2></div></div>
        <div class="stack sm muted small">
          <p>• <strong>Otimização</strong>: mods que reduzem uso de CPU/RAM ou melhoram tick, chunks, entidades e rede. Os <strong>essenciais</strong> (Fabric API, Geyser, Floodgate, EasyAuth) não podem ser desativados nem excluídos.</p>
          <p>• Ativar, desativar, excluir ou enviar mods exige <strong>reiniciar o servidor</strong> para valer. Se um mod novo travar o servidor, desative-o ou use <strong>Restaurar pacote padrão</strong>.</p>
          <p>• O pacote padrão tem ${escapeHtml(String(37))} mods verificados por SHA-512 na instalação. Mods removidos por você ficam fora até você restaurar o pacote padrão.</p>
          <p>• Mods enviados precisam ser do tipo <strong>Fabric</strong> para servidor dedicado (o painel lê o <span class="mono">fabric.mod.json</span> e recusa mods de cliente).</p>
        </div>
      </section>
    </div>`;

  const bannerEl = root.querySelector('#mods-banner');
  const statsEl = root.querySelector('#mods-stats');
  const subEl = root.querySelector('#mods-sub');
  const msgEl = root.querySelector('#mods-msg');
  const listEl = root.querySelector('#mods-list');
  const tabsEl = root.querySelector('#mods-tabs');
  const searchEl = root.querySelector('#mods-search');
  const fileEl = root.querySelector('#mods-file');
  const restoreBtn = root.querySelector('#mods-restore');
  const reloadBtn = root.querySelector('#mods-reload');

  function countsText() {
    if (!data) return '';
    const c = data.counts || {};
    return `${data.total} no pacote padrão · ${c.optimization || 0} de otimização · ${(data.custom || []).length} personalizado(s)`;
  }

  function paintBanner() {
    const pending = (data && data.restart_required) || restoring;
    const job = data && data.job;
    let html = '';
    if (data && data.restart_required) {
      html += `<div class="alert warn row between">
        <span>Há alterações de mods ainda não aplicadas. Reinicie o servidor para aplicar.</span>
        <button class="btn sm warn" type="button" id="mods-restart-btn" ${!(app.getStatus() && app.getStatus().online) ? 'disabled' : ''}>Reiniciar servidor</button>
      </div>`;
    }
    if (job && job.running) {
      html += `<div class="alert info"><span class="spinner"></span>&nbsp; Restaurando pacote padrão… isso pode levar alguns segundos.</div>`;
    }
    bannerEl.innerHTML = html;
    const btn = bannerEl.querySelector('#mods-restart-btn');
    if (btn) btn.addEventListener('click', restartServer);
  }

  function paintMsg() {
    const parts = [];
    if (error) parts.push(`<div class="alert danger">${escapeHtml(error)}</div>`);
    if (uploading) parts.push(`<div class="alert info"><span class="spinner"></span>&nbsp; Enviando <strong>${escapeHtml(uploading)}</strong>…</div>`);
    if (restoring && !(data && data.job && data.job.running)) {
      parts.push('<div class="alert info"><span class="spinner"></span>&nbsp; Restaurando pacote padrão…</div>');
    }
    msgEl.innerHTML = parts.join('');
  }

  function paintStats() {
    if (!data) {
      statsEl.innerHTML = '';
      return;
    }
    const c = data.counts || {};
    const custom = (data.custom || []).length;
    const disabledCount = (data.mods || []).filter((m) => m.state === 'disabled').length + (data.custom || []).filter((m) => !m.enabled).length;
    const stat = (label, value, sub) =>
      `<div class="stat"><div class="label">${escapeHtml(label)}</div><div class="value">${escapeHtml(String(value))}</div><div class="sub">${escapeHtml(sub)}</div></div>`;
    statsEl.innerHTML = [
      stat('Otimização', c.optimization || 0, 'mods de performance ativos no pacote'),
      stat('Bibliotecas', c.library || 0, 'dependências dos mods'),
      stat('Outros', (c.profiling || 0) + (c.pregen || 0) + (c.bugfix || 0) + (c.crossplay || 0) + (c.auth || 0), 'perfil, pré-geração, correções, crossplay e login'),
      stat('Personalizados', custom, 'enviados por você'),
      stat('Desativados', disabledCount, data.missing ? `${data.missing} ausente(s)/removido(s)` : 'ok'),
    ].join('');
  }

  function paintTabs() {
    if (!data) {
      tabsEl.innerHTML = '';
      return;
    }
    const mods = data.mods || [];
    const custom = data.custom || [];
    const counts = {
      all: mods.length + custom.length,
      optimization: mods.filter((m) => m.role === 'optimization').length,
      library: mods.filter((m) => m.role === 'library').length,
      other: mods.filter((m) => !['optimization', 'library'].includes(m.role)).length + custom.length,
      disabled: mods.filter((m) => m.state === 'disabled').length + custom.filter((m) => !m.enabled).length,
      removed: mods.filter((m) => m.removed || m.state === 'missing').length,
    };
    tabsEl.innerHTML = FILTERS.map(
      (f) => `<button class="tab ${filter === f.id ? 'active' : ''}" type="button" data-filter="${f.id}">${escapeHtml(f.label)} <span class="muted">${counts[f.id] || 0}</span></button>`,
    ).join('');
  }

  function matches(mod, q) {
    if (!q) return true;
    return `${mod.name || ''} ${mod.slug || ''} ${mod.filename || ''} ${mod.version || ''}`.toLowerCase().includes(q);
  }

  function modRow(mod) {
    const disabled = mod.state !== 'enabled';
    const removed = !!mod.removed || (mod.state === 'missing' && !mod.custom);
    const canToggle = !mod.protected && mod.installed && !busySlug;
    const canDelete = !mod.protected && mod.installed && !busySlug;
    const role = mod.role || 'custom';
    return `<div class="mod-row ${disabled ? 'disabled' : ''}">
      <div class="mod-info">
        <div class="mod-title">
          <span>${ROLE_ICONS[role] || '🧩'} ${escapeHtml(mod.name || mod.slug || mod.filename)}</span>
          <span class="badge role-${escapeHtml(role)}">${escapeHtml(ROLE_LABELS[role] || role)}</span>
          ${mod.protected ? '<span class="badge">essencial</span>' : ''}
          ${mod.state === 'enabled' ? '<span class="badge ok">ativo</span>' : ''}
          ${mod.state === 'disabled' ? '<span class="badge warn">desativado</span>' : ''}
          ${removed ? '<span class="badge danger">removido</span>' : ''}
          ${mod.sha_ok === false ? '<span class="badge danger">hash diferente</span>' : ''}
        </div>
        <div class="mod-meta">${mod.version ? `${escapeHtml(mod.version)} · ` : ''}${escapeHtml(mod.filename)}${mod.slug ? ` · <span class="mono">${escapeHtml(mod.slug)}</span>` : ''}</div>
      </div>
      ${
        mod.custom
          ? ''
          : `<label class="switch" title="${mod.protected ? 'Mod essencial: não pode ser desativado' : removed ? 'Removido: use Restaurar pacote padrão' : mod.enabled ? 'Desativar' : 'Ativar'}">
              <input type="checkbox" data-toggle="${escapeHtml(mod.slug)}" ${mod.enabled ? 'checked' : ''} ${canToggle ? '' : 'disabled'}>
              <span class="slider"></span>
            </label>`
      }
      ${
        canDelete
          ? `<button class="btn xs danger" type="button" data-delete="${escapeHtml(mod.custom ? mod.filename : mod.slug)}" data-custom="${mod.custom ? '1' : '0'}" data-name="${escapeHtml(mod.name || mod.filename)}">Excluir</button>`
          : mod.protected
            ? '<span class="muted xs">protegido</span>'
            : ''
      }
    </div>`;
  }

  function paintList() {
    if (!data) {
      if (loading) {
        listEl.innerHTML = '<div class="loading-line"><span class="spinner"></span> Carregando mods…</div>';
      } else {
        listEl.innerHTML = `<div class="empty"><strong>Não foi possível carregar os mods</strong>${escapeHtml(error || 'Verifique se o servidor está ligado.')}<div style="margin-top:12px"><button class="btn sm" type="button" id="mods-retry">Tentar novamente</button></div></div>`;
        const retry = listEl.querySelector('#mods-retry');
        if (retry) retry.addEventListener('click', () => load());
      }
      return;
    }
    const q = search.trim().toLowerCase();
    let list = [...(data.mods || [])];
    if (filter === 'optimization') list = list.filter((m) => m.role === 'optimization');
    else if (filter === 'library') list = list.filter((m) => m.role === 'library');
    else if (filter === 'other') list = list.filter((m) => !['optimization', 'library'].includes(m.role));
    else if (filter === 'disabled') list = list.filter((m) => m.state === 'disabled');
    else if (filter === 'removed') list = list.filter((m) => m.removed || m.state === 'missing');
    list = list.filter((m) => matches(m, q));
    // Ativos primeiro, depois desativados/removidos; dentro do grupo, ordem do lock.
    if (filter === 'all') {
      const rank = (m) => (m.state === 'enabled' ? 0 : m.removed ? 2 : 1);
      list = list.map((m, i) => ({ m, i })).sort((a, b) => rank(a.m) - rank(b.m) || a.i - b.i).map((x) => x.m);
    }
    let html = '';
    if (filter === 'other' || filter === 'all') {
      const custom = (data.custom || []).filter((m) => matches(m, q));
      if (custom.length) {
        html += `<div class="muted small" style="font-weight:700;text-transform:uppercase;letter-spacing:.05em;margin-top:4px">Mods personalizados (${custom.length})</div>`;
        html += custom.map((m) => modRow(m)).join('');
      }
    }
    if (list.length) {
      html += `<div class="muted small" style="font-weight:700;text-transform:uppercase;letter-spacing:.05em;margin-top:4px">Pacote padrão (${list.length})</div>`;
      html += list.map((m) => modRow(m)).join('');
    }
    if (!html) {
      html = '<div class="empty"><strong>Nenhum mod encontrado</strong>Ajuste a busca ou o filtro selecionado.</div>';
    }
    listEl.innerHTML = html;
  }

  function paintAll() {
    paintBanner();
    paintMsg();
    paintStats();
    paintTabs();
    paintList();
    subEl.textContent = data
      ? `Minecraft ${data.minecraft || '—'} · Fabric Loader ${data.fabric_loader || '—'} · ${countsText()}`
      : error
        ? 'Sem dados do servidor'
        : 'Carregando…';
    restoreBtn.disabled = restoring || !!(data && data.job && data.job.running) || loading;
  }

  async function load(silent = true) {
    if (!active) return;
    if (!data) loading = true;
    if (!silent) {
      loading = true;
      paintAll();
    }
    try {
      const res = await app.request('/mods');
      if (!active) return;
      data = res;
      error = '';
      loading = false;
      paintAll();
      if (data.job && data.job.running) startJobWatch();
      if (restoring && data.job && !data.job.running) {
        restoring = false;
        if (data.job.error) app.toast(`Falha ao restaurar: ${data.job.error}`, 'error', 6000);
        else app.toast(data.job.message || 'Pacote padrão restaurado.', 'ok');
      }
    } catch (err) {
      if (!active || err.status === 401) return;
      loading = false;
      if (err.status === 503 || err.status === 502) {
        data = null;
        error = err.message;
      } else {
        error = err.message;
      }
      paintAll();
    }
  }

  function startJobWatch() {
    if (jobTimer) return;
    jobTimer = setInterval(async () => {
      if (!active) return;
      try {
        const res = await app.request('/mods');
        if (!active) return;
        data = res;
        paintAll();
        if (!res.job || !res.job.running) {
          clearInterval(jobTimer);
          jobTimer = null;
          if (restoring) {
            restoring = false;
            if (res.job && res.job.error) app.toast(`Falha ao restaurar: ${res.job.error}`, 'error', 6000);
            else app.toast((res.job && res.job.message) || 'Pacote padrão restaurado.', 'ok');
            paintAll();
          }
        }
      } catch {
        // tenta de novo no próximo ciclo
      }
    }, 2000);
  }

  async function toggleMod(slug, enabled) {
    busySlug = slug;
    try {
      await app.request('/mods/toggle', { method: 'POST', json: { slug, enabled } });
      app.toast(enabled ? 'Mod ativado. Reinicie o servidor para aplicar.' : 'Mod desativado. Reinicie o servidor para aplicar.', 'ok', 3200);
    } catch (err) {
      app.toast(err.message, 'error', 5000);
    } finally {
      busySlug = null;
      await load(true);
    }
  }

  async function deleteMod(key, isCustom, name) {
    const ok = await app.confirm({
      title: isCustom ? `Excluir ${name}?` : `Excluir o mod ${name}?`,
      message: isCustom
        ? 'O arquivo .jar será apagado da pasta de mods. Não dá para desfazer (envie de novo se precisar).'
        : 'O mod será removido e não volta sozinho: use "Restaurar pacote padrão" para reinstalar todos os mods do pacote. Reinicie depois.',
      confirmText: 'Excluir',
      danger: true,
    });
    if (!ok) return;
    busySlug = key;
    try {
      await app.request('/mods/delete', { method: 'POST', json: isCustom ? { filename: key } : { slug: key } });
      app.toast('Mod excluído. Reinicie o servidor para aplicar.', 'ok', 3200);
    } catch (err) {
      app.toast(err.message, 'error', 5000);
    } finally {
      busySlug = null;
      await load(true);
    }
  }

  async function restorePackage() {
    const ok = await app.confirm({
      title: 'Restaurar pacote padrão?',
      message: 'Todos os mods do pacote (37) serão verificados/baixados de novo, os removidos voltam, os desativados são reativados e os mods personalizados são apagados. Reinicie o servidor depois.',
      confirmText: 'Restaurar',
    });
    if (!ok) return;
    restoring = true;
    paintAll();
    try {
      await app.request('/mods/restore', { method: 'POST' });
      startJobWatch();
    } catch (err) {
      restoring = false;
      app.toast(err.message, 'error', 5000);
      paintAll();
    }
  }

  async function uploadMod(file) {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.jar')) {
      app.toast('Escolha um arquivo .jar do Fabric.', 'error');
      return;
    }
    if (file.size > 30 * 1024 * 1024) {
      app.toast('Arquivo grande demais (máximo 30 MB).', 'error');
      return;
    }
    uploading = `${file.name} (${app.fmtBytes(file.size)})`;
    paintMsg();
    try {
      const res = await app.request(`/mods/upload?filename=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        body: file,
        raw: true,
        headers: { 'Content-Type': 'application/octet-stream' },
      });
      const out = await res.json();
      app.toast(`Mod "${out.name || file.name}" enviado. Reinicie o servidor para aplicar.`, 'ok', 4000);
    } catch (err) {
      app.toast(err.message, 'error', 6000);
    } finally {
      uploading = null;
      fileEl.value = '';
      paintMsg();
      await load(true);
    }
  }

  async function restartServer() {
    const ok = await app.confirm({ title: 'Reiniciar o servidor agora?', message: 'Os jogadores serão desconectados por alguns instantes.', confirmText: 'Reiniciar' });
    if (!ok) return;
    try {
      await app.request('/power', { method: 'POST', json: { action: 'restart' } });
      app.toast('Reiniciando o servidor…', 'ok');
      app.refreshStatus();
    } catch (err) {
      app.toast(err.message, 'error', 5000);
    }
  }

  tabsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-filter]');
    if (!btn) return;
    filter = btn.dataset.filter;
    paintTabs();
    paintList();
  });

  searchEl.addEventListener('input', () => {
    search = searchEl.value;
    paintList();
  });

  listEl.addEventListener('change', (e) => {
    const input = e.target.closest('[data-toggle]');
    if (input) toggleMod(input.dataset.toggle, input.checked);
  });

  listEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-delete]');
    if (!btn) return;
    deleteMod(btn.dataset.delete, btn.dataset.custom === '1', btn.dataset.name);
  });

  restoreBtn.addEventListener('click', restorePackage);
  reloadBtn.addEventListener('click', () => load(false));
  fileEl.addEventListener('change', () => uploadMod(fileEl.files && fileEl.files[0]));

  const unsub = app.onStatus((s) => {
    const on = !!(s && s.online);
    if (on !== lastOnline) {
      lastOnline = on;
      paintBanner();
      if (on && !data) load();
    }
  });

  paintAll();
  await load();
  if (data && data.job && data.job.running) startJobWatch();

  return () => {
    active = false;
    if (jobTimer) clearInterval(jobTimer);
    unsub();
  };
}
