// Ajustes: server.properties (com validação), ícone 64x64 e endereços de conexão.

const META = {
  motd: { label: 'MOTD (mensagem do servidor)', type: 'text', group: 'Geral', help: 'Aparece na lista de servidores.' },
  difficulty: { label: 'Dificuldade', type: 'enum', options: ['peaceful', 'easy', 'normal', 'hard'], group: 'Geral' },
  gamemode: { label: 'Modo de jogo padrão', type: 'enum', options: ['survival', 'creative', 'adventure', 'spectator'], group: 'Geral' },
  'max-players': { label: 'Máximo de jogadores', type: 'int', group: 'Geral' },
  pvp: { label: 'PvP', type: 'bool', group: 'Geral' },
  hardcore: { label: 'Modo hardcore', type: 'bool', group: 'Geral' },
  'white-list': { label: 'Exigir whitelist', type: 'bool', group: 'Geral', help: 'Gerencie a lista em Jogadores.' },
  'enforce-whitelist': { label: 'Expulsar quem não está na whitelist', type: 'bool', group: 'Geral' },
  'force-gamemode': { label: 'Forçar modo de jogo ao entrar', type: 'bool', group: 'Geral' },

  'allow-nether': { label: 'Permitir Nether', type: 'bool', group: 'Mundo' },
  'spawn-monsters': { label: 'Gerar monstros', type: 'bool', group: 'Mundo' },
  'spawn-animals': { label: 'Gerar animais', type: 'bool', group: 'Mundo' },
  'spawn-npcs': { label: 'Gerar NPCs (vilas)', type: 'bool', group: 'Mundo' },
  'generate-structures': { label: 'Gerar estruturas', type: 'bool', group: 'Mundo' },
  'spawn-protection': { label: 'Proteção do spawn (raio)', type: 'int', group: 'Mundo', help: '0 desliga.' },
  'max-world-size': { label: 'Tamanho máximo do mundo (raio)', type: 'int', group: 'Mundo' },
  'player-idle-timeout': { label: 'Expulsar inativos após (min)', type: 'int', group: 'Mundo', help: '0 = nunca.' },

  'view-distance': { label: 'Distância de visão (chunks)', type: 'int', group: 'Desempenho', help: '8 é um bom equilíbrio; 6 a 10.' },
  'simulation-distance': { label: 'Distância de simulação (chunks)', type: 'int', group: 'Desempenho', help: '6 reduz a carga de mobs e redstone.' },
  'network-compression-threshold': { label: 'Limite de compressão de rede', type: 'int', group: 'Desempenho' },
  'entity-broadcast-range-percentage': { label: 'Alcance de transmissão de entidades (%)', type: 'int', group: 'Desempenho' },
  'max-tick-time': { label: 'Tempo máximo de tick (ms)', type: 'int', group: 'Desempenho', help: '-1 desliga o watchdog.' },
  'pause-when-empty-seconds': { label: 'Pausar quando vazio (s)', type: 'int', group: 'Desempenho', help: '0 desliga (recomendado para o painel).' },

  'enable-command-block': { label: 'Blocos de comando', type: 'bool', group: 'Administração' },
  'enable-status': { label: 'Mostrar status na lista', type: 'bool', group: 'Administração' },
  'hide-online-players': { label: 'Esconder lista de jogadores', type: 'bool', group: 'Administração' },
  'broadcast-console-to-ops': { label: 'Avisar OPs sobre comandos do console', type: 'bool', group: 'Administração' },
  'broadcast-rcon-to-ops': { label: 'Avisar OPs sobre comandos RCON', type: 'bool', group: 'Administração' },
  'allow-flight': { label: 'Permitir voo', type: 'bool', group: 'Administração' },
  'require-resource-pack': { label: 'Exigir resource pack', type: 'bool', group: 'Administração' },
  'resource-pack': { label: 'URL do resource pack', type: 'text', group: 'Administração' },
  'op-permission-level': { label: 'Nível de permissão de OP', type: 'int', group: 'Administração' },
  'function-permission-level': { label: 'Nível de permissão de funções', type: 'int', group: 'Administração' },
};

const DEFAULTS = {
  motd: 'Servidor Minecraft',
  difficulty: 'normal',
  gamemode: 'survival',
  'max-players': '50',
  pvp: 'true',
  hardcore: 'false',
  'white-list': 'false',
  'enforce-whitelist': 'false',
  'force-gamemode': 'false',
  'allow-nether': 'true',
  'spawn-monsters': 'true',
  'spawn-animals': 'true',
  'spawn-npcs': 'true',
  'generate-structures': 'true',
  'spawn-protection': '16',
  'max-world-size': '29999984',
  'player-idle-timeout': '0',
  'view-distance': '8',
  'simulation-distance': '6',
  'network-compression-threshold': '256',
  'entity-broadcast-range-percentage': '100',
  'max-tick-time': '60000',
  'pause-when-empty-seconds': '0',
  'enable-command-block': 'false',
  'enable-status': 'true',
  'hide-online-players': 'false',
  'broadcast-console-to-ops': 'true',
  'broadcast-rcon-to-ops': 'true',
  'allow-flight': 'false',
  'require-resource-pack': 'false',
  'resource-pack': '',
  'op-permission-level': '4',
  'function-permission-level': '2',
};

const GROUP_ORDER = ['Geral', 'Mundo', 'Desempenho', 'Administração'];
const GROUP_DESC = {
  Geral: 'Identidade e regras básicas da partida.',
  Mundo: 'Geração e comportamento do mundo.',
  Desempenho: 'Distâncias e limites — mexa com cuidado.',
  Administração: 'Recursos administrativos e status.',
};

export async function render(root, app) {
  const { escapeHtml } = app;
  let active = true;
  let settings = null;
  let sError = '';
  let savingSettings = false;
  let addresses = { java_address: '', bedrock_address: '', bedrock_port: '19132', panel_title: '' };
  let savingAddr = false;
  let iconUrl = null;
  let iconStatus = 'loading'; // loading | ok | none | error
  let iconBlob = null; // novo ícone pronto para envio (PNG 64x64)
  let iconBusy = false;
  let iconMsg = '';
  const revokers = [];

  root.innerHTML = `
    <div class="stack">
      <div id="set-banner"></div>
      <section class="card">
        <div class="card-head">
          <div><h2>Ajustes do servidor</h2><div class="card-sub">Arquivo <span class="mono">server.properties</span> com validação. Alterações exigem reiniciar o servidor.</div></div>
          <button class="btn sm ghost" type="button" id="set-reload">Recarregar</button>
        </div>
        <div id="set-body"><div class="loading-line"><span class="spinner"></span> Carregando ajustes…</div></div>
      </section>

      <section class="card">
        <div class="card-head"><div><h2>Ícone do servidor</h2><div class="card-sub">PNG de 64x64 exibido na lista de servidores. Envios são recortados/redimensionados automaticamente.</div></div></div>
        <div class="row top" style="gap:18px">
          <div style="flex:0 0 auto;text-align:center">
            <div id="set-icon-box" style="width:96px;height:96px;border-radius:18px;border:1px dashed var(--line-strong);display:flex;align-items:center;justify-content:center;overflow:hidden;background:rgba(2,6,23,.5)">
              <span class="muted small">sem ícone</span>
            </div>
            <div class="muted xs" style="margin-top:6px">Prévia 96px</div>
          </div>
          <div class="grow stack sm">
            <input id="set-icon-file" type="file" accept="image/png,image/jpeg,image/webp,image/gif" aria-label="Escolher imagem do ícone">
            <div class="row">
              <button class="btn sm primary" type="button" id="set-icon-send" disabled>Enviar ícone</button>
              <button class="btn sm ghost" type="button" id="set-icon-cancel" disabled>Cancelar seleção</button>
            </div>
            <div id="set-icon-msg" class="small muted">Escolha uma imagem quadrada (ou qualquer imagem: o painel recorta o centro e gera 64x64).</div>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-head"><div><h2>Nome do painel e endereços</h2><div class="card-sub">O nome do servidor no Minecraft fica em <strong>Ajustes do servidor → MOTD</strong>. Aqui você muda o nome do painel e os endereços dos túneis do playit.gg.</div></div></div>
        <form id="set-addr-form" class="stack sm" autocomplete="off">
          <div class="form-grid">
            <label class="field"><span>Nome do painel (aparece no topo e na aba)</span><input id="addr-title" type="text" maxlength="40" placeholder="Painel do Servidor" spellcheck="false"></label>
            <label class="field"><span>Endereço Java (host ou host:porta)</span><input id="addr-java" type="text" maxlength="120" placeholder="ex.: meu-tunel.tun.ply.gg" spellcheck="false" autocapitalize="off"></label>
            <label class="field"><span>Endereço Bedrock (host, sem porta)</span><input id="addr-bedrock" type="text" maxlength="120" placeholder="ex.: meu-tunel-b.tun.ply.gg" spellcheck="false" autocapitalize="off"></label>
            <label class="field"><span>Porta Bedrock (UDP)</span><input id="addr-port" type="text" inputmode="numeric" maxlength="5" placeholder="19132"></label>
          </div>
          <div class="row"><button class="btn primary" type="submit" id="addr-save">Salvar endereços</button></div>
        </form>
        <p class="muted small" style="margin-top:10px">No playit.gg crie dois túneis: <strong>TCP 127.0.0.1:25565</strong> (Java) e <strong>UDP 127.0.0.1:19132</strong> (Bedrock). O endereço gerado para cada um vai aqui.</p>
      </section>
    </div>`;

  const bannerEl = root.querySelector('#set-banner');
  const bodyEl = root.querySelector('#set-body');
  const reloadBtn = root.querySelector('#set-reload');
  const iconBox = root.querySelector('#set-icon-box');
  const iconFile = root.querySelector('#set-icon-file');
  const iconSend = root.querySelector('#set-icon-send');
  const iconCancel = root.querySelector('#set-icon-cancel');
  const iconMsgEl = root.querySelector('#set-icon-msg');
  const addrForm = root.querySelector('#set-addr-form');
  const addrTitle = root.querySelector('#addr-title');
  const addrJava = root.querySelector('#addr-java');
  const addrBedrock = root.querySelector('#addr-bedrock');
  const addrPort = root.querySelector('#addr-port');
  const addrSave = root.querySelector('#addr-save');

  function isOnline() {
    const s = app.getStatus();
    return !!(s && s.online);
  }

  function paintBanner() {
    const s = app.getStatus();
    const pending = !!(s && ((s.agent && s.agent.restart_required) || (s.state && s.state.restart_required)));
    if (pending) {
      bannerEl.innerHTML = `<div class="alert warn row between">
        <span>Há alterações pendentes (ajustes, ícone ou arquivos). Reinicie o servidor para aplicar.</span>
        <button class="btn sm warn" type="button" id="set-restart-btn" ${isOnline() ? '' : 'disabled'}>Reiniciar servidor</button>
      </div>`;
      const btn = bannerEl.querySelector('#set-restart-btn');
      if (btn) btn.addEventListener('click', restartServer);
    } else {
      bannerEl.innerHTML = '';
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

  // ------------------------------ server.properties ------------------------------
  function currentValue(key) {
    const props = (settings && settings.properties) || {};
    if (props[key] !== undefined && props[key] !== '') return props[key];
    return DEFAULTS[key] ?? '';
  }

  function renderField(key) {
    const meta = META[key];
    if (!meta) return '';
    const val = currentValue(key);
    const id = `set-${key}`;
    let input = '';
    if (meta.type === 'bool') {
      input = `<select id="${id}" data-key="${key}"><option value="true" ${val === 'true' ? 'selected' : ''}>Sim</option><option value="false" ${val !== 'true' ? 'selected' : ''}>Não</option></select>`;
    } else if (meta.type === 'enum') {
      input = `<select id="${id}" data-key="${key}">${meta.options.map((o) => `<option value="${o}" ${val === o ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('')}</select>`;
    } else if (meta.type === 'int') {
      input = `<input id="${id}" data-key="${key}" type="number" inputmode="numeric" value="${escapeHtml(val)}">`;
    } else {
      input = `<input id="${id}" data-key="${key}" type="text" maxlength="400" value="${escapeHtml(val)}" spellcheck="false">`;
    }
    return `<label class="field" for="${id}"><span>${escapeHtml(meta.label)} <span class="mono muted xs">${escapeHtml(key)}</span></span>${input}${meta.help ? `<span class="help">${escapeHtml(meta.help)}</span>` : ''}</label>`;
  }

  function renderSettingsForm() {
    if (!settings) {
      bodyEl.innerHTML = `<div class="empty"><strong>Não foi possível carregar os ajustes</strong>${escapeHtml(sError || 'O servidor precisa estar ligado.')}<div style="margin-top:12px"><button class="btn sm" type="button" id="set-retry">Tentar novamente</button></div></div>`;
      const retry = bodyEl.querySelector('#set-retry');
      if (retry) retry.addEventListener('click', loadSettings);
      return;
    }
    const editable = new Set(settings.editable_keys || []);
    const groups = {};
    for (const key of Object.keys(META)) {
      if (!editable.has(key)) continue;
      (groups[META[key].group] = groups[META[key].group] || []).push(key);
    }
    const known = new Set(Object.keys(META));
    const unknown = (settings.editable_keys || []).filter((k) => !known.has(k));
    let html = `<div class="stack">`;
    for (const g of GROUP_ORDER) {
      const keys = groups[g] || [];
      if (!keys.length) continue;
      html += `<div><div class="row between" style="margin-bottom:8px"><strong>${escapeHtml(g)}</strong><span class="muted small">${escapeHtml(GROUP_DESC[g] || '')}</span></div><div class="form-grid">${keys.map(renderField).join('')}</div></div>`;
    }
    if (unknown.length) {
      html += `<div><div class="row between" style="margin-bottom:8px"><strong>Outros</strong><span class="muted small">Opções extras do server.properties</span></div><div class="form-grid">${unknown
        .map((key) => {
          const v = currentValue(key);
          const isBool = v === 'true' || v === 'false';
          return `<label class="field"><span>${escapeHtml(key)}</span>${isBool ? `<select data-key="${escapeHtml(key)}"><option value="true" ${v === 'true' ? 'selected' : ''}>Sim</option><option value="false" ${v !== 'true' ? 'selected' : ''}>Não</option></select>` : `<input data-key="${escapeHtml(key)}" type="text" value="${escapeHtml(v)}">`}</label>`;
        })
        .join('')}</div></div>`;
    }
    html += `<hr class="sep"><div class="row between">
        <div class="row">
          <button class="btn primary" type="submit" id="set-save">Salvar ajustes</button>
          <button class="btn ghost" type="button" id="set-discard">Descartar alterações</button>
          <span class="muted small" id="set-dirty"></span>
        </div>
        <span class="muted small">${settings.restart_required ? '<span class="badge warn">reinício pendente</span>' : ''}</span>
      </div></div>`;
    bodyEl.innerHTML = html;
    const saveBtn = bodyEl.querySelector('#set-save');
    const discardBtn = bodyEl.querySelector('#set-discard');
    const dirtyEl = bodyEl.querySelector('#set-dirty');
    const collectChanges = () => {
      const changes = {};
      bodyEl.querySelectorAll('[data-key]').forEach((el) => {
        const key = el.dataset.key;
        const nowVal = String(el.value).trim();
        const oldVal = String(settings.properties[key] ?? '');
        if (nowVal !== oldVal) changes[key] = nowVal;
      });
      return changes;
    };
    const paintDirty = () => {
      const n = Object.keys(collectChanges()).length;
      dirtyEl.textContent = n ? `${n} alteração(ões) não salva(s)` : '';
      dirtyEl.style.color = n ? 'var(--amber)' : '';
    };
    bodyEl.oninput = paintDirty;
    bodyEl.onchange = paintDirty;
    discardBtn.addEventListener('click', () => {
      bodyEl.innerHTML = '';
      renderSettingsForm();
    });
    const form = saveBtn.closest('form') || bodyEl;
    saveBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      if (savingSettings) return;
      const changes = collectChanges();
      if (!Object.keys(changes).length) {
        app.toast('Nenhuma alteração para salvar.', 'info', 2200);
        return;
      }
      savingSettings = true;
      saveBtn.disabled = true;
      saveBtn.textContent = 'Salvando…';
      try {
        const res = await app.request('/settings', { method: 'POST', json: { changes } });
        app.toast(`Ajustes salvos${res.changed && res.changed.length ? ` (${res.changed.length})` : ''}. Reinicie o servidor para aplicar.`, 'ok', 3600);
        for (const k of res.changed || []) settings.properties[k] = changes[k];
        settings.restart_required = settings.restart_required || !!res.restart_required;
        bodyEl.innerHTML = '';
        renderSettingsForm();
        app.refreshStatus();
      } catch (err) {
        app.toast(err.message, 'error', 6000);
      } finally {
        savingSettings = false;
        const b = bodyEl.querySelector('#set-save');
        if (b) {
          b.disabled = false;
          b.textContent = 'Salvar ajustes';
        }
      }
    });
    // Impede submit padrão ao pressionar Enter
    bodyEl.onkeydown = (e) => {
      if (e.key === 'Enter' && e.target && e.target.matches('input')) e.preventDefault();
    };
    paintDirty();
  }

  async function loadSettings() {
    if (!isOnline()) {
      settings = null;
      sError = 'O servidor está desligado. Ligue o servidor para ver e alterar os ajustes.';
      renderSettingsForm();
      return;
    }
    if (!settings) {
      bodyEl.innerHTML = '<div class="loading-line"><span class="spinner"></span> Carregando ajustes…</div>';
    }
    try {
      const res = await app.request('/settings');
      if (!active) return;
      settings = res;
      sError = '';
    } catch (err) {
      if (!active || err.status === 401) return;
      sError = err.message;
      if (!settings) settings = null;
    }
    renderSettingsForm();
  }

  // ------------------------------ ícone ------------------------------
  function paintIconBox() {
    if (iconBlob) {
      if (iconUrl) URL.revokeObjectURL(iconUrl);
      iconUrl = URL.createObjectURL(iconBlob);
      iconBox.innerHTML = `<img src="${iconUrl}" alt="Novo ícone" width="96" height="96" style="width:100%;height:100%;object-fit:cover;image-rendering:pixelated">`;
      return;
    }
    if (iconUrl && iconStatus === 'ok') {
      iconBox.innerHTML = `<img src="${iconUrl}" alt="Ícone atual" width="96" height="96" style="width:100%;height:100%;object-fit:cover;image-rendering:pixelated">`;
    } else if (iconStatus === 'loading') {
      iconBox.innerHTML = '<span class="spinner"></span>';
    } else {
      iconBox.innerHTML = '<span class="muted small">sem ícone</span>';
    }
  }

  function paintIconControls() {
    iconSend.disabled = !iconBlob || iconBusy || !isOnline();
    iconCancel.disabled = !iconBlob || iconBusy;
    iconFile.disabled = iconBusy || !isOnline();
    iconMsgEl.className = `small ${iconMsg && iconMsg.startsWith('Erro') ? 'alert danger' : 'muted'}`;
    iconMsgEl.textContent = iconMsg || (isOnline() ? 'Escolha uma imagem quadrada (ou qualquer imagem: o painel recorta o centro e gera 64x64).' : 'O servidor está desligado. Ligue para alterar o ícone.');
  }

  async function loadIconPreview() {
    if (!iconBlob) {
      iconStatus = 'loading';
      paintIconBox();
    }
    if (!isOnline()) {
      if (!iconBlob) {
        iconStatus = 'error';
        paintIconBox();
      }
      paintIconControls();
      return;
    }
    try {
      const res = await app.request('/icon', { raw: true });
      if (!active) return;
      const blob = await res.blob();
      if (iconUrl) URL.revokeObjectURL(iconUrl);
      iconUrl = URL.createObjectURL(blob);
      iconStatus = 'ok';
    } catch {
      if (!active) return;
      iconUrl = null;
      iconStatus = 'none';
    }
    paintIconBox();
    paintIconControls();
  }

  function makeIconBlob(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const w = img.naturalWidth || img.width;
          const h = img.naturalHeight || img.height;
          if (!w || !h) throw new Error('imagem vazia');
          const side = Math.min(w, h);
          const sx = (w - side) / 2;
          const sy = (h - side) / 2;
          const canvas = document.createElement('canvas');
          canvas.width = 64;
          canvas.height = 64;
          const ctx = canvas.getContext('2d');
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, sx, sy, side, side, 0, 0, 64, 64);
          URL.revokeObjectURL(url);
          canvas.toBlob((blob) => {
            if (blob) resolve(blob);
            else reject(new Error('não foi possível converter a imagem'));
          }, 'image/png');
        } catch (e) {
          URL.revokeObjectURL(url);
          reject(e);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('arquivo de imagem inválido'));
      };
      img.src = url;
    });
  }

  iconFile.addEventListener('change', async () => {
    const file = iconFile.files && iconFile.files[0];
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) {
      app.toast('Imagem grande demais (máximo 8 MB).', 'error');
      iconFile.value = '';
      return;
    }
    try {
      const blob = await makeIconBlob(file);
      if (!active) return;
      iconBlob = blob;
      iconMsg = `Prévia pronta: ${file.name} → PNG 64x64 (${app.fmtBytes(blob.size)}). Clique em "Enviar ícone".`;
      paintIconBox();
      paintIconControls();
    } catch (e) {
      app.toast(`Não foi possível usar essa imagem: ${e.message}`, 'error', 5000);
      iconFile.value = '';
    }
  });

  iconCancel.addEventListener('click', () => {
    iconBlob = null;
    iconFile.value = '';
    iconMsg = '';
    paintIconBox();
    paintIconControls();
  });

  iconSend.addEventListener('click', async () => {
    if (!iconBlob || iconBusy) return;
    if (!isOnline()) {
      app.toast('Ligue o servidor para enviar o ícone.', 'error');
      return;
    }
    iconBusy = true;
    paintIconControls();
    try {
      await app.request('/icon', {
        method: 'POST',
        body: iconBlob,
        raw: true,
        headers: { 'Content-Type': 'image/png' },
      });
      if (!active) return;
      iconBlob = null;
      iconFile.value = '';
      iconMsg = 'Ícone enviado! Reinicie o servidor para aplicar.';
      app.toast('Ícone enviado. Reinicie o servidor para aplicar.', 'ok', 3600);
      await loadIconPreview();
      if (settings) settings.restart_required = true;
      app.refreshStatus();
    } catch (err) {
      iconMsg = `Erro: ${err.message}`;
      app.toast(err.message, 'error', 6000);
    } finally {
      iconBusy = false;
      paintIconControls();
    }
  });

  // ------------------------------ endereços ------------------------------
  function paintAddresses() {
    addrTitle.value = addresses.panel_title || (app.getStatus() && app.getStatus().panel && app.getStatus().panel.title) || 'Painel do Servidor';
    addrJava.value = addresses.java_address || '';
    addrBedrock.value = addresses.bedrock_address || '';
    addrPort.value = addresses.bedrock_port || '19132';
  }

  async function loadAddresses() {
    try {
      const res = await app.request('/panel-settings');
      if (!active) return;
      addresses = res;
      paintAddresses();
    } catch {
      // mantém os valores atuais
    }
  }

  addrForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (savingAddr) return;
    const title = addrTitle.value.trim();
    const java = addrJava.value.trim();
    const bedrock = addrBedrock.value.trim();
    const port = addrPort.value.trim() || '19132';
    if (!title) {
      app.toast('Digite um nome para o painel.', 'error');
      addrTitle.focus();
      return;
    }
    if (!/^[A-Za-z0-9._:\-]*$/.test(java) || !/^[A-Za-z0-9._:\-]*$/.test(bedrock)) {
      app.toast('Endereço inválido. Use apenas letras, números, ponto, hífen, dois-pontos e _.', 'error');
      return;
    }
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
      app.toast('Porta Bedrock inválida (use 1 a 65535).', 'error');
      return;
    }
    savingAddr = true;
    addrSave.disabled = true;
    try {
      const res = await app.request('/panel-settings', { method: 'POST', json: { panel_title: title, java_address: java, bedrock_address: bedrock, bedrock_port: port } });
      addresses = { ...addresses, ...res };
      paintAddresses();
      if (res.panel_title) app.applyPanelTitle(res.panel_title);
      app.toast('Nome do painel e endereços salvos.', 'ok');
      app.refreshStatus();
    } catch (err) {
      app.toast(err.message, 'error', 5000);
    } finally {
      savingAddr = false;
      addrSave.disabled = false;
    }
  });

  reloadBtn.addEventListener('click', () => {
    loadSettings();
    loadIconPreview();
    loadAddresses();
  });

  const unsub = app.onStatus((s) => {
    paintBanner();
    const on = !!(s && s.online);
    if (on !== lastOnline) {
      lastOnline = on;
      if (on) {
        loadSettings();
        loadIconPreview();
      } else {
        settings = null;
        sError = 'O servidor está desligado. Ligue o servidor para ver e alterar os ajustes.';
        if (!savingSettings) renderSettingsForm();
        iconStatus = 'error';
        if (!iconBlob) paintIconBox();
        paintIconControls();
      }
    }
  });

  let lastOnline = isOnline();
  paintBanner();
  paintIconControls();
  loadAddresses();
  await loadSettings();
  await loadIconPreview();
  paintIconControls();

  if (app.getStatus() && app.getStatus().addresses) {
    const s0 = app.getStatus();
    addresses = { ...s0.addresses, panel_title: addresses.panel_title || (s0.panel && s0.panel.title) || '' };
    paintAddresses();
  }

  return () => {
    active = false;
    unsub();
    if (iconUrl) URL.revokeObjectURL(iconUrl);
  };
}
