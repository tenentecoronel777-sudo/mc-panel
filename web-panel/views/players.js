// Jogadores: online, kick/ban/op, mensagem privada, lista de OPs e whitelist.

const NICK_RE = /^[A-Za-z0-9_.]{1,20}$/;

export async function render(root, app) {
  const { escapeHtml } = app;
  let active = true;
  let data = null;
  let loading = true;
  let lastError = '';
  let lastOnline = null;
  let timer = null;
  let fetchBusy = false;

  root.innerHTML = `
    <div class="stack">
      <section class="card">
        <div class="card-head">
          <div><h2>Jogadores online</h2><div class="card-sub" id="pl-sub">Carregando…</div></div>
          <button class="btn sm ghost" type="button" id="pl-refresh">Atualizar</button>
        </div>
        <div id="pl-online"><div class="loading-line"><span class="spinner"></span> Carregando…</div></div>
      </section>

      <div class="grid two">
        <section class="card">
          <div class="card-head"><div><h2>Operadores (OP)</h2><div class="card-sub">Podem usar comandos administrativos</div></div></div>
          <div id="pl-ops-list" class="list"></div>
          <form id="pl-op-form" class="cmd-form" autocomplete="off" style="margin-top:12px">
            <input id="pl-op-input" type="text" maxlength="20" placeholder="Nick do jogador" autocapitalize="off" spellcheck="false" aria-label="Nick para OP">
            <button class="btn primary" type="submit">Dar OP</button>
          </form>
          <p class="muted small" style="margin-top:8px">No Floodgate/Bedrock o nick costuma ter um ponto na frente (ex.: <span class="mono">.Steve</span>).</p>
        </section>

        <section class="card">
          <div class="card-head"><div><h2>Whitelist</h2><div class="card-sub">Lista de jogadores permitidos (quando ativada)</div></div></div>
          <div id="pl-wl-list" class="list"></div>
          <form id="pl-wl-form" class="cmd-form" autocomplete="off" style="margin-top:12px">
            <input id="pl-wl-input" type="text" maxlength="20" placeholder="Nick do jogador" autocapitalize="off" spellcheck="false" aria-label="Nick para whitelist">
            <button class="btn primary" type="submit">Adicionar</button>
          </form>
          <p class="muted small" style="margin-top:8px">Para exigir whitelist, ative <span class="mono">white-list</span> em <strong>Ajustes</strong> e reinicie o servidor.</p>
        </section>
      </div>
      <div id="pl-note"></div>
    </div>`;

  const subEl = root.querySelector('#pl-sub');
  const onlineEl = root.querySelector('#pl-online');
  const opsEl = root.querySelector('#pl-ops-list');
  const wlEl = root.querySelector('#pl-wl-list');
  const opForm = root.querySelector('#pl-op-form');
  const opInput = root.querySelector('#pl-op-input');
  const wlForm = root.querySelector('#pl-wl-form');
  const wlInput = root.querySelector('#pl-wl-input');
  const refreshBtn = root.querySelector('#pl-refresh');
  const noteEl = root.querySelector('#pl-note');

  function isOnline() {
    const s = app.getStatus();
    return !!(s && s.online);
  }

  function paintNote() {
    if (!isOnline()) {
      noteEl.innerHTML = '<div class="alert info">Ligue o servidor para gerenciar jogadores, OPs e whitelist.</div>';
    } else if (lastError) {
      noteEl.innerHTML = `<div class="alert danger">${escapeHtml(lastError)}</div>`;
    } else {
      noteEl.innerHTML = '';
    }
  }

  function paint() {
    paintNote();
    if (!isOnline()) {
      subEl.textContent = 'Servidor desligado';
      onlineEl.innerHTML = '<div class="empty"><strong>Servidor desligado</strong>Ligue o servidor para ver quem está conectado.</div>';
      opsEl.innerHTML = '<div class="empty">—</div>';
      wlEl.innerHTML = '<div class="empty">—</div>';
      return;
    }
    if (loading && !data) {
      onlineEl.innerHTML = '<div class="loading-line"><span class="spinner"></span> Carregando jogadores…</div>';
      return;
    }
    if (!data) {
      onlineEl.innerHTML = `<div class="empty"><strong>Não foi possível carregar</strong>${escapeHtml(lastError || 'Tente atualizar.')}</div>`;
      return;
    }
    const players = data.online || [];
    const ops = data.ops || [];
    const wl = data.whitelist || [];
    const opNames = new Set(ops.map((o) => String(o.name).toLowerCase()));
    subEl.textContent = `${data.online_count ?? players.length} de ${data.max_players ?? 20} conectados · estado: ${data.server_state || '—'}`;

    if (!players.length) {
      onlineEl.innerHTML = '<div class="empty"><strong>Ninguém conectado agora</strong>Assim que alguém entrar, aparece aqui com os botões de gerenciar.</div>';
    } else {
      onlineEl.innerHTML = `<div class="list">${players
        .map((name) => {
          const isOp = opNames.has(String(name).toLowerCase());
          return `<div class="list-item">
            <span class="avatar lg">${escapeHtml(String(name).slice(0, 2))}</span>
            <div class="grow">
              <div style="font-weight:700">${escapeHtml(name)} ${isOp ? '<span class="badge warn">OP</span>' : ''}</div>
              <div class="muted small">Jogador conectado</div>
            </div>
            <div class="row" style="gap:6px">
              <button class="btn xs" type="button" data-act="tell" data-name="${escapeHtml(name)}">Mensagem</button>
              <button class="btn xs" type="button" data-act="${isOp ? 'deop' : 'op'}" data-name="${escapeHtml(name)}">${isOp ? 'Remover OP' : 'Dar OP'}</button>
              <button class="btn xs warn" type="button" data-act="kick" data-name="${escapeHtml(name)}">Expulsar</button>
              <button class="btn xs danger" type="button" data-act="ban" data-name="${escapeHtml(name)}">Banir</button>
            </div>
          </div>`;
        })
        .join('')}</div>`;
    }

    opsEl.innerHTML = ops.length
      ? ops
          .map(
            (o) => `<div class="list-item">
              <span class="avatar">${escapeHtml(String(o.name).slice(0, 2))}</span>
              <div class="grow"><strong>${escapeHtml(o.name)}</strong> <span class="muted small">nível ${Number(o.level) || 4}</span></div>
              <button class="btn xs danger" type="button" data-op-remove="${escapeHtml(o.name)}">Remover</button>
            </div>`,
          )
          .join('')
      : '<div class="empty">Nenhum operador além do dono (se houver).</div>';

    wlEl.innerHTML = wl.length
      ? wl
          .map(
            (n) => `<div class="list-item">
              <span class="avatar">${escapeHtml(String(n).slice(0, 2))}</span>
              <div class="grow"><strong>${escapeHtml(n)}</strong></div>
              <button class="btn xs danger" type="button" data-wl-remove="${escapeHtml(n)}">Remover</button>
            </div>`,
          )
          .join('')
      : '<div class="empty">Whitelist vazia.</div>';
  }

  async function fetchPlayers(silent = false) {
    if (!active || fetchBusy) return;
    if (!isOnline()) {
      data = null;
      loading = false;
      paint();
      return;
    }
    fetchBusy = true;
    if (!silent) loading = true;
    try {
      const res = await app.request('/players');
      if (!active) return;
      data = res;
      lastError = '';
    } catch (err) {
      if (!active || err.status === 401) return;
      lastError = err.message;
    } finally {
      fetchBusy = false;
      loading = false;
      if (active) paint();
    }
  }

  async function runCommand(cmd, okMsg) {
    try {
      const res = await app.request('/console', { method: 'POST', json: { command: cmd } });
      app.toast(okMsg || 'Comando enviado.', 'ok', 2200);
      if (res && res.output) app.toast(String(res.output).slice(0, 160), 'info', 2600);
      await fetchPlayers(true);
    } catch (err) {
      app.toast(err.message, 'error', 5000);
    }
  }

  onlineEl.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const name = btn.dataset.name;
    const act = btn.dataset.act;
    if (!NICK_RE.test(name)) return;
    if (act === 'tell') {
      const msg = await app.prompt({
        title: `Mensagem para ${name}`,
        label: 'Mensagem privada',
        placeholder: 'Ex.: Bora minerar?',
        confirmText: 'Enviar',
        validate: (v) => (!v ? 'Digite uma mensagem.' : v.length > 200 ? 'Mensagem longa demais.' : null),
      });
      if (!msg) return;
      await runCommand(`tell ${name} ${msg.replace(/[\r\n]+/g, ' ')}`, `Mensagem enviada para ${name}.`);
    } else if (act === 'op') {
      await runCommand(`op ${name}`, `${name} agora é operador.`);
    } else if (act === 'deop') {
      const ok = await app.confirm({ title: `Remover OP de ${name}?`, confirmText: 'Remover', danger: true });
      if (ok) await runCommand(`deop ${name}`, `OP removido de ${name}.`);
    } else if (act === 'kick') {
      const reason = await app.prompt({
        title: `Expulsar ${name}`,
        label: 'Motivo (opcional)',
        value: 'Expulso pelo painel',
        confirmText: 'Expulsar',
      });
      if (reason === null) return;
      await runCommand(`kick ${name} ${reason.replace(/[\r\n]+/g, ' ')}`.trim(), `${name} foi expulso.`);
    } else if (act === 'ban') {
      const ok = await app.confirm({
        title: `Banir ${name}?`,
        message: 'O jogador não poderá mais entrar até ser perdoado por comando (pardon).',
        confirmText: 'Banir',
        danger: true,
      });
      if (ok) await runCommand(`ban ${name} Banido pelo painel`, `${name} foi banido.`);
    }
  });

  opsEl.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-op-remove]');
    if (!btn) return;
    const name = btn.dataset.opRemove;
    const ok = await app.confirm({ title: `Remover OP de ${name}?`, confirmText: 'Remover', danger: true });
    if (ok) await runCommand(`deop ${name}`, `OP removido de ${name}.`);
  });

  wlEl.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-wl-remove]');
    if (!btn) return;
    const name = btn.dataset.wlRemove;
    await runCommand(`whitelist remove ${name}`, `${name} removido da whitelist.`);
  });

  opForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = opInput.value.trim();
    if (!NICK_RE.test(name)) {
      app.toast('Nick inválido. Use apenas letras, números, _ e ponto (máx. 20).', 'error');
      return;
    }
    opInput.value = '';
    await runCommand(`op ${name}`, `${name} agora é operador.`);
  });

  wlForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = wlInput.value.trim();
    if (!NICK_RE.test(name)) {
      app.toast('Nick inválido. Use apenas letras, números, _ e ponto (máx. 20).', 'error');
      return;
    }
    wlInput.value = '';
    await runCommand(`whitelist add ${name}`, `${name} adicionado à whitelist.`);
  });

  refreshBtn.addEventListener('click', () => fetchPlayers(false));

  const unsub = app.onStatus((s) => {
    const on = !!s.online;
    if (on !== lastOnline) {
      lastOnline = on;
      if (on) fetchPlayers(false);
      else {
        data = null;
        paint();
      }
    }
  });

  lastOnline = isOnline();
  paint();
  if (lastOnline) await fetchPlayers(false);
  timer = setInterval(() => {
    if (!document.hidden) fetchPlayers(true);
  }, 5000);

  return () => {
    active = false;
    clearInterval(timer);
    unsub();
  };
}
