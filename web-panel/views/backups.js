// Backups: criar zip do mundo, baixar, restaurar e excluir.

export async function render(root, app) {
  const { escapeHtml, fmtBytes, fmtDateTime } = app;
  let active = true;
  let data = null;
  let loading = true;
  let error = '';
  let busyCreate = false;
  let busyName = null;
  let pollTimer = null;
  let lastOnline = !!(app.getStatus() && app.getStatus().online);
  let wasJobRunning = false;

  root.innerHTML = `
    <div class="stack">
      <section class="card">
        <div class="card-head">
          <div><h2>Backups do mundo</h2><div class="card-sub">Arquivos .zip com o mundo (world, world_nether e world_the_end) salvos no Codespace</div></div>
          <div class="row">
            <button class="btn sm ghost" type="button" id="bk-reload">Atualizar</button>
            <button class="btn sm primary" type="button" id="bk-create">Criar backup agora</button>
          </div>
        </div>
        <div id="bk-msg"></div>
        <div id="bk-table"><div class="loading-line"><span class="spinner"></span> Carregando backups…</div></div>
        <div class="alert info small" style="margin-top:12px">
          O backup usa <span class="mono">save-all flush</span> e compacta a pasta do mundo. São mantidos automaticamente os <strong>10 últimos</strong> backups manuais e os <strong>3 últimos</strong> de segurança (antes de restaurar).
          Restaurar um backup para o servidor, faz uma cópia de segurança do mundo atual e liga o servidor de novo se ele estava ligado. Os backups ficam no disco do Codespace (não são copiados para outro lugar).
        </div>
      </section>
    </div>`;

  const msgEl = root.querySelector('#bk-msg');
  const tableEl = root.querySelector('#bk-table');
  const createBtn = root.querySelector('#bk-create');
  const reloadBtn = root.querySelector('#bk-reload');

  function isOnline() {
    const s = app.getStatus();
    return !!(s && s.online);
  }

  function jobRunning() {
    return !!(data && data.job && data.job.running);
  }

  function paintAll() {
    createBtn.disabled = !isOnline() || busyCreate || jobRunning();
    createBtn.title = !isOnline() ? 'Ligue o servidor para criar backups' : '';
    const parts = [];
    if (!isOnline()) parts.push('<div class="alert info">O servidor está desligado. Ligue o servidor para criar, baixar ou restaurar backups.</div>');
    if (error && !data) parts.push(`<div class="alert danger">${escapeHtml(error)}</div>`);
    if (data && data.job) {
      const j = data.job;
      if (j.running) {
        parts.push(`<div class="alert info"><span class="spinner"></span>&nbsp; ${j.kind === 'restore' ? 'Restaurando backup' : 'Criando backup'}… aguarde, isso pode levar alguns minutos em mundos grandes.</div>`);
      } else if (j.error) {
        parts.push(`<div class="alert danger">A última tarefa (${escapeHtml(j.kind || 'backup')}) falhou: ${escapeHtml(j.error)}</div>`);
      } else if (j.finished_at && Date.now() / 1000 - j.finished_at < 120) {
        parts.push(`<div class="alert ok">${j.kind === 'restore' ? 'Backup restaurado' : 'Backup criado'}: <span class="mono">${escapeHtml(j.message || '')}</span></div>`);
      }
    }
    msgEl.innerHTML = parts.join('');

    if (!isOnline() && !data) {
      tableEl.innerHTML = '<div class="empty"><strong>Servidor desligado</strong>Os backups ficam disponíveis quando o servidor está online.</div>';
      return;
    }
    if (loading && !data) {
      tableEl.innerHTML = '<div class="loading-line"><span class="spinner"></span> Carregando backups…</div>';
      return;
    }
    if (!data) {
      tableEl.innerHTML = `<div class="empty"><strong>Não foi possível carregar</strong>${escapeHtml(error || 'Tente novamente.')}<div style="margin-top:12px"><button class="btn sm" type="button" id="bk-retry">Tentar novamente</button></div></div>`;
      const retry = tableEl.querySelector('#bk-retry');
      if (retry) retry.addEventListener('click', () => load(false));
      return;
    }
    const backups = data.backups || [];
    if (!backups.length) {
      tableEl.innerHTML = '<div class="empty"><strong>Nenhum backup ainda</strong>Clique em "Criar backup agora" para gerar o primeiro.</div>';
      return;
    }
    const rows = backups
      .map((b) => {
        const isPre = b.name.startsWith('pre-restore-');
        const busy = busyName === b.name || jobRunning();
        return `<tr>
          <td>
            <div class="file-name"><span class="ico" aria-hidden="true">🗜️</span>
              <div><div class="mono" style="font-weight:650">${escapeHtml(b.name)}</div>
              <div class="muted xs">${isPre ? 'cópia automática antes de restaurar' : 'backup manual'}</div></div>
            </div>
          </td>
          <td class="nowrap muted small">${escapeHtml(fmtBytes(b.size))}</td>
          <td class="nowrap muted small">${escapeHtml(fmtDateTime(b.mtime))}</td>
          <td>
            <div class="table-actions">
              <button class="btn xs" type="button" data-download="${escapeHtml(b.name)}" ${busy ? 'disabled' : ''}>Baixar</button>
              <button class="btn xs warn" type="button" data-restore="${escapeHtml(b.name)}" ${busy || !isOnline() ? 'disabled' : ''}>Restaurar</button>
              <button class="btn xs danger" type="button" data-delete="${escapeHtml(b.name)}" ${busy || !isOnline() ? 'disabled' : ''}>Excluir</button>
            </div>
          </td>
        </tr>`;
      })
      .join('');
    tableEl.innerHTML = `<div class="table-wrap"><table class="data">
      <thead><tr><th>Backup</th><th>Tamanho</th><th>Data</th><th class="right">Ações</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
  }

  function ensurePoll() {
    if (pollTimer) return;
    pollTimer = setInterval(async () => {
      if (!active) return;
      if (jobRunning()) {
        await load(true);
      } else {
        // Continua consultando por alguns segundos após o fim para pegar o resultado do job.
        const finished = data && data.job && data.job.finished_at;
        if (finished && Date.now() / 1000 - finished.finished_at > 4) {
          clearInterval(pollTimer);
          pollTimer = null;
        } else {
          await load(true);
        }
      }
    }, 2000);
  }

  async function load(silent = true) {
    if (!active) return;
    if (!isOnline() && !data) {
      loading = false;
      paintAll();
      return;
    }
    if (!silent) {
      loading = true;
      paintAll();
    }
    try {
      const res = await app.request('/backups');
      if (!active) return;
      data = res;
      error = '';
      loading = false;
      const running = jobRunning();
      if (running) {
        wasJobRunning = true;
        ensurePoll();
      } else if (wasJobRunning) {
        wasJobRunning = false;
        const j = res.job;
        if (j && j.error) app.toast(`Tarefa de backup falhou: ${j.error}`, 'error', 6000);
        else if (j && j.message) {
          app.toast(`${j.kind === 'restore' ? 'Backup restaurado' : 'Backup criado'}: ${j.message}`, 'ok', 4000);
          if (j.kind === 'restore') app.refreshStatus();
        }
        ensurePoll();
      }
      paintAll();
    } catch (err) {
      if (!active || err.status === 401) return;
      loading = false;
      error = err.message;
      if (err.status === 503 || err.status === 502) data = null;
      paintAll();
    }
  }

  async function createBackup() {
    if (busyCreate || !isOnline()) return;
    busyCreate = true;
    paintAll();
    try {
      await app.request('/backups', { method: 'POST', json: { label: 'world' } });
      app.toast('Backup iniciado…', 'ok');
      wasJobRunning = true;
      await load(true);
      ensurePoll();
    } catch (err) {
      app.toast(err.message, 'error', 5000);
    } finally {
      busyCreate = false;
      paintAll();
    }
  }

  async function downloadBackup(name) {
    if (busyName) return;
    busyName = name;
    paintAll();
    try {
      const res = await app.request(`/backups/download?name=${encodeURIComponent(name)}`, { raw: true });
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (err) {
      app.toast(err.message, 'error', 5000);
    } finally {
      busyName = null;
      paintAll();
    }
  }

  async function restoreBackup(name) {
    const ok = await app.confirm({
      title: 'Restaurar este backup?',
      message: `O mundo atual será substituído pelo conteúdo de ${name}. O servidor será parado durante a restauração (uma cópia de segurança do mundo atual é criada antes). Se estava ligado, ele volta a ligar sozinho.`,
      confirmText: 'Restaurar',
      danger: true,
    });
    if (!ok) return;
    try {
      await app.request('/backups/restore', { method: 'POST', json: { name } });
      app.toast('Restauração iniciada. O servidor será reiniciado.', 'ok', 4000);
      wasJobRunning = true;
      await load(true);
      ensurePoll();
      app.refreshStatus();
    } catch (err) {
      app.toast(err.message, 'error', 5000);
    }
  }

  async function deleteBackup(name) {
    const ok = await app.confirm({ title: `Excluir ${name}?`, message: 'O arquivo de backup será apagado. Não dá para desfazer.', confirmText: 'Excluir', danger: true });
    if (!ok) return;
    busyName = name;
    paintAll();
    try {
      await app.request(`/backups?name=${encodeURIComponent(name)}`, { method: 'DELETE' });
      app.toast('Backup excluído.', 'ok');
      await load(true);
    } catch (err) {
      app.toast(err.message, 'error', 5000);
    } finally {
      busyName = null;
      paintAll();
    }
  }

  tableEl.addEventListener('click', (e) => {
    const dl = e.target.closest('[data-download]');
    if (dl) {
      downloadBackup(dl.dataset.download);
      return;
    }
    const rs = e.target.closest('[data-restore]');
    if (rs) {
      restoreBackup(rs.dataset.restore);
      return;
    }
    const del = e.target.closest('[data-delete]');
    if (del) deleteBackup(del.dataset.delete);
  });

  createBtn.addEventListener('click', createBackup);
  reloadBtn.addEventListener('click', () => load(false));

  const unsub = app.onStatus((s) => {
    const on = !!(s && s.online);
    if (on !== lastOnline) {
      lastOnline = on;
      if (on) load(true);
      else {
        data = null;
        paintAll();
      }
    }
  });

  paintAll();
  await load(false);

  return () => {
    active = false;
    if (pollTimer) clearInterval(pollTimer);
    unsub();
  };
}
