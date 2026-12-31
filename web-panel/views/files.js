// Arquivos: navegação e edição de configs (somente dentro de config/ pode alterar).

const NAME_RE = /^[A-Za-z0-9._-]{1,80}$/;

export async function render(root, app) {
  const { escapeHtml, fmtBytes, fmtDateTime } = app;
  let active = true;
  let dir = '';
  let listing = null;
  let loading = true;
  let error = '';
  let editing = null; // { path, content, writable }
  let dirty = false;
  let saving = false;
  let lastOnline = !!(app.getStatus() && app.getStatus().online);

  root.innerHTML = `
    <div class="stack">
      <div id="fl-banner"></div>
      <section class="card">
        <div class="card-head">
          <div><h2>Arquivos do servidor</h2><div class="card-sub">Configs dos mods, mensagens, whitelist e logs</div></div>
          <div class="row">
            <button class="btn sm ghost" type="button" id="fl-up" title="Pasta acima">↑ Acima</button>
            <button class="btn sm ghost" type="button" id="fl-reload">Atualizar</button>
            <button class="btn sm primary" type="button" id="fl-newfile">Novo arquivo</button>
            <button class="btn sm" type="button" id="fl-newfolder">Nova pasta</button>
          </div>
        </div>
        <div class="row between" style="margin-bottom:10px">
          <div class="breadcrumbs" id="fl-crumbs"></div>
        </div>
        <div id="fl-editor"></div>
        <div id="fl-msg"></div>
        <div id="fl-table-wrap"></div>
        <p class="muted small" style="margin-top:10px">Você pode <strong>editar, criar, renomear e excluir</strong> dentro de <span class="mono">config/</span> (e excluir logs). O resto é somente leitura — <span class="mono">server.properties</span> e ícone ficam em <strong>Ajustes</strong>. Alterações em configs valem após <strong>reiniciar o servidor</strong>.</p>
      </section>
    </div>`;

  const bannerEl = root.querySelector('#fl-banner');
  const crumbsEl = root.querySelector('#fl-crumbs');
  const editorEl = root.querySelector('#fl-editor');
  const msgEl = root.querySelector('#fl-msg');
  const tableWrap = root.querySelector('#fl-table-wrap');
  const upBtn = root.querySelector('#fl-up');
  const reloadBtn = root.querySelector('#fl-reload');
  const newFileBtn = root.querySelector('#fl-newfile');
  const newFolderBtn = root.querySelector('#fl-newfolder');

  function isOnline() {
    const s = app.getStatus();
    return !!(s && s.online);
  }

  function paintBanner() {
    const s = app.getStatus();
    const pending = !!(s && ((s.agent && s.agent.restart_required) || (s.state && s.state.restart_required)));
    if (pending) {
      bannerEl.innerHTML = `<div class="alert warn row between">
        <span>Há alterações de configuração pendentes. Reinicie o servidor para aplicar.</span>
        <button class="btn sm warn" type="button" id="fl-restart-btn">Reiniciar servidor</button>
      </div>`;
      const btn = bannerEl.querySelector('#fl-restart-btn');
      if (btn) btn.addEventListener('click', restartServer);
    } else {
      bannerEl.innerHTML = '';
    }
  }

  function paintMsg() {
    const parts = [];
    if (error && listing) parts.push(`<div class="alert danger">${escapeHtml(error)}</div>`);
    if (!isOnline()) parts.push('<div class="alert info">O servidor está desligado. Ligue o servidor para navegar e editar os arquivos.</div>');
    msgEl.innerHTML = parts.join('');
  }

  function paintCrumbs() {
    const parts = dir ? dir.split('/') : [];
    let html = `<button type="button" data-crumb="">servidor</button>`;
    let acc = '';
    for (const p of parts) {
      acc = acc ? `${acc}/${p}` : p;
      html += `<span class="sep-char">/</span><button type="button" data-crumb="${escapeHtml(acc)}">${escapeHtml(p)}</button>`;
    }
    crumbsEl.innerHTML = html;
  }

  function paintTable() {
    if (!isOnline()) {
      tableWrap.innerHTML = '<div class="empty"><strong>Servidor desligado</strong>Os arquivos ficam disponíveis quando o servidor está online.</div>';
      newFileBtn.disabled = true;
      newFolderBtn.disabled = true;
      upBtn.disabled = !dir;
      return;
    }
    if (loading && !listing) {
      tableWrap.innerHTML = '<div class="loading-line"><span class="spinner"></span> Carregando arquivos…</div>';
      return;
    }
    if (!listing) {
      tableWrap.innerHTML = `<div class="empty"><strong>Não foi possível listar</strong>${escapeHtml(error || 'Tente novamente.')}<div style="margin-top:12px"><button class="btn sm" type="button" id="fl-retry">Tentar novamente</button></div></div>`;
      const retry = tableWrap.querySelector('#fl-retry');
      if (retry) retry.addEventListener('click', () => loadDir(dir, true));
      newFileBtn.disabled = true;
      newFolderBtn.disabled = true;
      return;
    }
    newFileBtn.disabled = !listing.writable;
    newFolderBtn.disabled = !listing.writable;
    newFileBtn.title = listing.writable ? 'Criar arquivo em config/' : 'Disponível apenas dentro de config/';
    newFolderBtn.title = listing.writable ? 'Criar pasta em config/' : 'Disponível apenas dentro de config/';
    const entries = listing.entries || [];
    if (!entries.length) {
      tableWrap.innerHTML = '<div class="empty"><strong>Pasta vazia</strong>Nenhum arquivo ou pasta visível aqui.</div>';
      return;
    }
    const rows = entries
      .map((e) => {
        const isDir = e.type === 'dir';
        const inConfig = e.path.toLowerCase().startsWith('config/');
        const canRename = inConfig && (isDir || e.writable);
        return `<tr>
          <td>
            <div class="file-name">
              <span class="ico" aria-hidden="true">${isDir ? '📁' : '📄'}</span>
              ${
                isDir
                  ? `<button class="link" type="button" data-open-dir="${escapeHtml(e.path)}">${escapeHtml(e.name)}</button>`
                  : `<button class="link" type="button" data-open-file="${escapeHtml(e.path)}" data-size="${Number(e.size) || 0}">${escapeHtml(e.name)}</button>`
              }
            </div>
          </td>
          <td class="nowrap muted small">${isDir ? 'pasta' : escapeHtml(fmtBytes(e.size))}</td>
          <td class="nowrap muted small">${escapeHtml(fmtDateTime(e.mtime))}</td>
          <td>
            <div class="table-actions">
              ${isDir ? `<button class="btn xs" type="button" data-open-dir="${escapeHtml(e.path)}">Abrir</button>` : `<button class="btn xs" type="button" data-open-file="${escapeHtml(e.path)}" data-size="${Number(e.size) || 0}">${e.editable ? 'Editar' : 'Abrir'}</button>`}
              ${canRename ? `<button class="btn xs ghost" type="button" data-rename="${escapeHtml(e.path)}">Renomear</button>` : ''}
              ${e.deletable ? `<button class="btn xs danger" type="button" data-delete="${escapeHtml(e.path)}" data-type="${isDir ? 'dir' : 'file'}">Excluir</button>` : ''}
            </div>
          </td>
        </tr>`;
      })
      .join('');
    tableWrap.innerHTML = `<div class="table-wrap"><table class="data">
      <thead><tr><th>Nome</th><th>Tamanho</th><th>Modificado</th><th class="right">Ações</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
  }

  function paintEditor() {
    if (!editing) {
      editorEl.innerHTML = '';
      return;
    }
    const readOnly = !editing.writable;
    editorEl.innerHTML = `
      <div class="card pad-sm" style="margin-bottom:14px;border-color:rgba(56,189,248,.35)">
        <div class="editor-bar">
          <div class="row" style="min-width:0">
            <strong class="mono break">${escapeHtml(editing.path)}</strong>
            ${readOnly ? '<span class="badge">somente leitura</span>' : '<span class="badge info">editável</span>'}
            ${dirty ? '<span class="badge warn">alterado</span>' : ''}
          </div>
          <div class="row">
            ${readOnly ? '' : '<button class="btn sm primary" type="button" id="fl-save">Salvar</button>'}
            <button class="btn sm ghost" type="button" id="fl-close">Fechar</button>
          </div>
        </div>
        <textarea id="fl-text" class="code" spellcheck="false" autocapitalize="off" autocomplete="off" style="min-height:min(52vh,460px)" ${readOnly ? 'readonly' : ''}>${escapeHtml(editing.content)}</textarea>
        <div class="row between" style="margin-top:8px">
          <span class="muted small">${readOnly ? 'Este arquivo não pode ser alterado pelo painel (fora de config/).' : 'Ctrl+S salva. Alterações exigem reiniciar o servidor.'}</span>
          <span class="muted small" id="fl-len"></span>
        </div>
      </div>`;
    const ta = editorEl.querySelector('#fl-text');
    const len = editorEl.querySelector('#fl-len');
    const paintLen = () => {
      len.textContent = `${ta.value.length} caracteres`;
    };
    paintLen();
    ta.addEventListener('input', () => {
      editing.content = ta.value;
      if (!dirty) {
        dirty = true;
        paintEditor();
        const again = editorEl.querySelector('#fl-text');
        if (again) {
          again.focus();
          again.setSelectionRange(again.value.length, again.value.length);
        }
      } else {
        paintLen();
      }
    });
    ta.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (!readOnly) saveEditor();
      } else if (e.key === 'Tab' && !readOnly) {
        e.preventDefault();
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        ta.value = `${ta.value.slice(0, start)}  ${ta.value.slice(end)}`;
        ta.selectionStart = ta.selectionEnd = start + 2;
        editing.content = ta.value;
        paintLen();
      }
    });
    const saveBtn = editorEl.querySelector('#fl-save');
    if (saveBtn) saveBtn.addEventListener('click', saveEditor);
    const closeBtn = editorEl.querySelector('#fl-close');
    if (closeBtn) closeBtn.addEventListener('click', closeEditor);
  }

  async function guardDirty() {
    if (!editing || !dirty) return true;
    return await app.confirm({
      title: 'Descartar alterações?',
      message: `As alterações em ${editing.path} ainda não foram salvas.`,
      confirmText: 'Descartar',
      danger: true,
    });
  }

  async function closeEditor() {
    if (!(await guardDirty())) return;
    editing = null;
    dirty = false;
    paintEditor();
  }

  async function loadDir(path, showLoading = true) {
    if (!isOnline()) {
      paintAll();
      return;
    }
    if (!(await guardDirty())) return;
    editing = null;
    dirty = false;
    dir = path || '';
    error = '';
    if (showLoading) loading = true;
    paintAll();
    try {
      const res = await app.request(`/files?path=${encodeURIComponent(dir)}`);
      if (!active) return;
      listing = res;
      error = '';
      loading = false;
    } catch (err) {
      if (!active || err.status === 401) return;
      loading = false;
      listing = null;
      error = err.message;
      if (err.status === 503 || err.status === 502) error = err.message;
    }
    paintAll();
  }

  async function openFile(path, size) {
    if (!(await guardDirty())) return;
    if (size > 512 * 1024) {
      app.toast('Arquivo grande demais para abrir no editor (máx. 512 KB).', 'error');
      return;
    }
    try {
      const res = await app.request(`/files/read?path=${encodeURIComponent(path)}`);
      if (!active) return;
      editing = { path: res.path, content: res.content, writable: !!res.writable };
      dirty = false;
      paintEditor();
      editorEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      const ta = editorEl.querySelector('#fl-text');
      if (ta) ta.focus();
    } catch (err) {
      app.toast(err.message, 'error', 5000);
    }
  }

  async function saveEditor() {
    if (!editing || !editing.writable || saving) return;
    saving = true;
    const btn = editorEl.querySelector('#fl-save');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Salvando…';
    }
    try {
      await app.request('/files/write', { method: 'POST', json: { path: editing.path, content: editing.content } });
      app.toast('Arquivo salvo. Reinicie o servidor para aplicar.', 'ok', 3200);
      dirty = false;
      paintEditor();
      app.refreshStatus();
    } catch (err) {
      app.toast(err.message, 'error', 5000);
    } finally {
      saving = false;
      const b = editorEl.querySelector('#fl-save');
      if (b) {
        b.disabled = false;
        b.textContent = 'Salvar';
      }
    }
  }

  function validateName(name) {
    if (!name) return 'Digite um nome.';
    if (!NAME_RE.test(name) || name === '.' || name === '..') return 'Use apenas letras, números, ponto, hífen e _ (sem barras).';
    return null;
  }

  async function newFile() {
    if (!listing || !listing.writable) {
      app.toast('Só é possível criar arquivos dentro de config/.', 'error');
      return;
    }
    const name = await app.prompt({
      title: 'Novo arquivo',
      label: `Nome do arquivo em ${dir || 'config'}/`,
      placeholder: 'exemplo.yml',
      help: 'O arquivo será criado vazio e aberto para edição (ou já com o conteúdo que você digitar depois).',
      confirmText: 'Criar',
      validate: validateName,
    });
    if (!name) return;
    const path = `${dir}/${name}`;
    if (!(await guardDirty())) return;
    try {
      await app.request('/files/write', { method: 'POST', json: { path, content: '' } });
      app.toast('Arquivo criado.', 'ok');
      await loadDir(dir, false);
      await openFile(path, 0);
    } catch (err) {
      app.toast(err.message, 'error', 5000);
    }
  }

  async function newFolder() {
    if (!listing || !listing.writable) {
      app.toast('Só é possível criar pastas dentro de config/.', 'error');
      return;
    }
    const name = await app.prompt({
      title: 'Nova pasta',
      label: `Nome da pasta em ${dir || 'config'}/`,
      placeholder: 'minha-pasta',
      confirmText: 'Criar',
      validate: validateName,
    });
    if (!name) return;
    try {
      await app.request('/files/mkdir', { method: 'POST', json: { path: `${dir}/${name}` } });
      app.toast('Pasta criada.', 'ok');
      await loadDir(dir, false);
    } catch (err) {
      app.toast(err.message, 'error', 5000);
    }
  }

  async function renameItem(path) {
    const base = path.split('/').pop();
    const parent = path.split('/').slice(0, -1).join('/');
    const name = await app.prompt({
      title: 'Renomear',
      label: `Novo nome para "${base}"`,
      value: base,
      confirmText: 'Renomear',
      validate: (v) => (v === base ? 'O nome é o mesmo.' : validateName(v)),
    });
    if (!name) return;
    const newPath = parent ? `${parent}/${name}` : name;
    try {
      await app.request('/files/rename', { method: 'POST', json: { path, new_path: newPath } });
      app.toast('Renomeado. Reinicie o servidor para aplicar.', 'ok', 3000);
      if (editing && editing.path === path) {
        editing = null;
        dirty = false;
      }
      await loadDir(dir, false);
      app.refreshStatus();
    } catch (err) {
      app.toast(err.message, 'error', 5000);
    }
  }

  async function deleteItem(path, type) {
    const base = path.split('/').pop();
    const ok = await app.confirm({
      title: `Excluir ${type === 'dir' ? 'a pasta' : 'o arquivo'} "${base}"?`,
      message:
        type === 'dir'
          ? 'A pasta precisa estar vazia. Não dá para desfazer.'
          : 'O arquivo será apagado. Não dá para desfazer. Reinicie o servidor depois para aplicar.',
      confirmText: 'Excluir',
      danger: true,
    });
    if (!ok) return;
    try {
      await app.request('/files/delete', { method: 'POST', json: { path } });
      app.toast('Excluído.', 'ok');
      if (editing && editing.path === path) {
        editing = null;
        dirty = false;
      }
      await loadDir(dir, false);
      app.refreshStatus();
    } catch (err) {
      app.toast(err.message, 'error', 5000);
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

  function paintAll() {
    paintBanner();
    paintCrumbs();
    paintMsg();
    paintEditor();
    paintTable();
    upBtn.disabled = !dir || !isOnline();
  }

  crumbsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-crumb]');
    if (!btn) return;
    loadDir(btn.dataset.crumb, true);
  });

  tableWrap.addEventListener('click', (e) => {
    const openDir = e.target.closest('[data-open-dir]');
    if (openDir) {
      loadDir(openDir.dataset.openDir, true);
      return;
    }
    const openFileBtn = e.target.closest('[data-open-file]');
    if (openFileBtn) {
      openFile(openFileBtn.dataset.openFile, Number(openFileBtn.dataset.size) || 0);
      return;
    }
    const renameBtn = e.target.closest('[data-rename]');
    if (renameBtn) {
      renameItem(renameBtn.dataset.rename);
      return;
    }
    const delBtn = e.target.closest('[data-delete]');
    if (delBtn) deleteItem(delBtn.dataset.delete, delBtn.dataset.type);
  });

  upBtn.addEventListener('click', () => {
    if (!dir) return;
    const parent = dir.split('/').slice(0, -1).join('/');
    loadDir(parent, true);
  });
  reloadBtn.addEventListener('click', () => loadDir(dir, false));
  newFileBtn.addEventListener('click', newFile);
  newFolderBtn.addEventListener('click', newFolder);

  const beforeUnload = (e) => {
    if (active && dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  };
  window.addEventListener('beforeunload', beforeUnload);

  const unsub = app.onStatus((s) => {
    const on = !!(s && s.online);
    paintBanner();
    if (on !== lastOnline) {
      lastOnline = on;
      if (on) loadDir(dir, true);
      else {
        listing = null;
        editing = null;
        dirty = false;
        paintAll();
      }
    }
  });

  paintAll();
  if (isOnline()) await loadDir('', true);
  else paintTable();

  return () => {
    active = false;
    window.removeEventListener('beforeunload', beforeUnload);
    unsub();
  };
}
