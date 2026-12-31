// Console ao vivo: log do servidor, envio de comandos (RCON), atalhos e chat.

function lineClass(line) {
  if (/\b(ERROR|FATAL|Exception|Caused by)\b/.test(line) || line.includes('✖')) return 'err';
  if (/\bWARN\b/.test(line)) return 'warn';
  if (line.includes('Done (') || /\bjoined the game\b/.test(line)) return 'ok';
  if (/^>\s/.test(line)) return 'cmd';
  return '';
}

const QUICK_COMMANDS = [
  { cmd: 'save-all flush', label: 'Salvar mundo' },
  { cmd: 'list', label: 'Listar jogadores' },
  { cmd: 'tps', label: 'TPS' },
  { cmd: 'tick query', label: 'Tick query' },
  { cmd: 'weather clear', label: 'Tempo limpo' },
  { cmd: 'time set day', label: 'Dia' },
  { cmd: 'whitelist list', label: 'Whitelist' },
];

const SUGGESTIONS = [
  'help', 'list', 'tps', 'tick query', 'save-all flush', 'save-on', 'stop',
  'weather clear', 'weather rain', 'weather thunder', 'time set day', 'time set night',
  'difficulty normal', 'gamemode survival @a', 'gamerule keepInventory true',
  'gamerule doDaylightCycle true', 'whitelist list', 'whitelist add ', 'whitelist remove',
  'op ', 'deop ', 'kick ', 'ban ', 'pardon ', 'say ', 'tellraw @a ', 'tp ',
  'give ', 'effect ', 'spark tps', 'spark health', 'spark profiler', 'chunky status',
];

export async function render(root, app) {
  const { escapeHtml } = app;
  let active = true;
  let lines = [];
  let offline = false;
  let offlineMsg = '';
  let restartRequired = false;
  let autoRefresh = true;
  let pollTimer = null;
  let polling = false;
  let sending = false;
  let lastStatus = null;
  const history = [];
  let historyIdx = -1;

  root.innerHTML = `
    <div class="stack">
      <section class="card">
        <div class="card-head">
          <div>
            <h2>Console do servidor</h2>
            <div class="card-sub" id="con-sub">Ao vivo · atualiza a cada 2 segundos</div>
          </div>
          <div class="row">
            <span id="con-status" class="pill">—</span>
            <label class="check small"><input type="checkbox" id="con-auto" checked> Atualizar sozinho</label>
            <button class="btn sm ghost" type="button" id="con-refresh">Atualizar</button>
          </div>
        </div>
        <div id="con-restart-banner" class="alert warn hidden" style="margin-bottom:10px"></div>
        <div class="console-toolbar" id="con-quick"></div>
        <div class="console-wrap">
          <pre class="console" id="con-log" aria-live="off"></pre>
          <div class="console-empty hidden" id="con-empty"></div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <div><h2>Enviar comando</h2><div class="card-sub">Digite sem a barra inicial. Ex.: <span class="mono">list</span>, <span class="mono">give Steve diamond 1</span></div></div>
        </div>
        <form id="con-form" class="cmd-form" autocomplete="off">
          <input id="con-input" type="text" list="con-suggestions" maxlength="1000" placeholder="Comando do Minecraft…" autocapitalize="off" spellcheck="false" aria-label="Comando">
          <button class="btn primary" type="submit" id="con-send">Enviar</button>
        </form>
        <datalist id="con-suggestions">${SUGGESTIONS.map((s) => `<option value="${escapeHtml(s)}"></option>`).join('')}</datalist>
        <div id="con-result" class="cmd-result hidden"></div>
        <p class="muted small" style="margin-top:8px">Use ↑/↓ para navegar no histórico. <span class="mono">stop</span> desliga o servidor com segurança.</p>
      </section>

      <section class="card">
        <div class="card-head">
          <div><h2>Mensagem no chat</h2><div class="card-sub">Aparece para todos os jogadores conectados</div></div>
        </div>
        <form id="con-chat-form" class="cmd-form" autocomplete="off">
          <input id="con-chat-input" type="text" maxlength="256" placeholder="Ex.: Reinício em 5 minutos!" aria-label="Mensagem do chat">
          <button class="btn" type="submit" id="con-chat-send">Enviar mensagem</button>
        </form>
      </section>
    </div>`;

  const logEl = root.querySelector('#con-log');
  const emptyEl = root.querySelector('#con-empty');
  const statusEl = root.querySelector('#con-status');
  const subEl = root.querySelector('#con-sub');
  const autoEl = root.querySelector('#con-auto');
  const refreshBtn = root.querySelector('#con-refresh');
  const bannerEl = root.querySelector('#con-restart-banner');
  const quickEl = root.querySelector('#con-quick');
  const form = root.querySelector('#con-form');
  const input = root.querySelector('#con-input');
  const sendBtn = root.querySelector('#con-send');
  const resultEl = root.querySelector('#con-result');
  const chatForm = root.querySelector('#con-chat-form');
  const chatInput = root.querySelector('#con-chat-input');
  const chatSend = root.querySelector('#con-chat-send');

  quickEl.innerHTML = QUICK_COMMANDS.map((q) => `<button class="btn sm ghost" type="button" data-qcmd="${escapeHtml(q.cmd)}">${escapeHtml(q.label)}</button>`).join('');

  function paintLog(scroll) {
    if (!lines.length) {
      logEl.innerHTML = '';
    } else {
      logEl.innerHTML = lines.map((l) => `<span class="ln ${lineClass(l)}">${escapeHtml(l)}</span>`).join('');
    }
    if (offline) {
      emptyEl.classList.remove('hidden');
      emptyEl.innerHTML = `<span style="max-width:420px">${escapeHtml(offlineMsg || 'O servidor está desligado. Ligue o servidor para ver o console ao vivo.')}</span>`;
    } else if (!lines.length) {
      emptyEl.classList.remove('hidden');
      emptyEl.textContent = 'Nenhuma linha de log ainda.';
    } else {
      emptyEl.classList.add('hidden');
    }
    if (scroll) logEl.scrollTop = logEl.scrollHeight;
  }

  function paintRestartBanner() {
    if (restartRequired) {
      bannerEl.classList.remove('hidden');
      bannerEl.innerHTML = 'Há alterações pendentes (configurações, mods ou ícone). Reinicie o servidor para aplicar. <button class="btn xs warn" type="button" id="con-restart-btn" style="margin-left:6px">Reiniciar agora</button>';
      const btn = bannerEl.querySelector('#con-restart-btn');
      if (btn) {
        btn.disabled = !(lastStatus && lastStatus.online && lastStatus.state && lastStatus.state.state === 'running');
        btn.addEventListener('click', restartServer);
      }
    } else {
      bannerEl.classList.add('hidden');
      bannerEl.innerHTML = '';
    }
  }

  function paintHeader() {
    const info = app.statusInfo(lastStatus);
    statusEl.className = `pill ${info.tone}`;
    statusEl.textContent = info.label;
    if (!lastStatus || !lastStatus.online) subEl.textContent = 'O console fica disponível quando o servidor (agente) está ligado.';
    else if (info.serverState === 'running') subEl.textContent = 'Ao vivo · atualiza a cada 2 segundos';
    else subEl.textContent = `Servidor em estado: ${info.serverState}`;
  }

  async function poll(force = false) {
    if (!active || polling) return;
    if (!force && !autoRefresh) return;
    if (!force && autoRefresh && document.hidden) return;
    polling = true;
    const wasAtBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 70;
    try {
      const res = await app.request('/console?lines=400');
      if (!active) return;
      lines = Array.isArray(res.lines) ? res.lines : [];
      offline = !!res.offline;
      offlineMsg = res.error || '';
      restartRequired = !!res.restart_required;
      paintLog(wasAtBottom || lines.length === 0);
      paintRestartBanner();
    } catch (err) {
      if (!active) return;
      if (err.status === 401) return;
      offline = true;
      offlineMsg = err.message || 'Não foi possível carregar o console.';
      paintLog(false);
    } finally {
      polling = false;
    }
  }

  function pushHistory(cmd) {
    if (history[history.length - 1] !== cmd) history.push(cmd);
    if (history.length > 80) history.shift();
    historyIdx = history.length;
  }

  async function sendCommand(cmd) {
    cmd = String(cmd || '').trim();
    if (!cmd || sending) return;
    sending = true;
    sendBtn.disabled = true;
    resultEl.classList.remove('hidden');
    resultEl.textContent = `> ${cmd}\n(enviando…)`;
    try {
      const res = await app.request('/console', { method: 'POST', json: { command: cmd } });
      pushHistory(cmd);
      resultEl.textContent = `> ${cmd}\n${res.output ? res.output : '(sem saída textual)'}`;
      input.value = '';
      historyIdx = history.length;
      if (cmd === 'stop') {
        resultEl.textContent = `> ${cmd}\nParando o servidor…`;
        app.toast('Servidor parando…', 'ok');
        app.refreshStatus();
      }
      setTimeout(() => poll(true), 500);
    } catch (err) {
      resultEl.textContent = `> ${cmd}\nErro: ${err.message}`;
      app.toast(err.message, 'error');
    } finally {
      sending = false;
      sendBtn.disabled = false;
    }
  }

  async function restartServer() {
    const ok = await app.confirm({
      title: 'Reiniciar o servidor?',
      message: 'As alterações pendentes serão aplicadas. Os jogadores serão desconectados por alguns instantes.',
      confirmText: 'Reiniciar',
    });
    if (!ok) return;
    try {
      await app.request('/power', { method: 'POST', json: { action: 'restart' } });
      app.toast('Reiniciando o servidor…', 'ok');
      app.refreshStatus();
    } catch (err) {
      app.toast(err.message, 'error');
    }
  }

  quickEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-qcmd]');
    if (!btn) return;
    input.value = btn.dataset.qcmd;
    sendCommand(btn.dataset.qcmd);
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    sendCommand(input.value);
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp') {
      if (!history.length) return;
      e.preventDefault();
      historyIdx = Math.max(0, (historyIdx < 0 ? history.length : historyIdx) - 1);
      input.value = history[historyIdx] || '';
      setTimeout(() => input.setSelectionRange(input.value.length, input.value.length), 0);
    } else if (e.key === 'ArrowDown') {
      if (!history.length) return;
      e.preventDefault();
      historyIdx = Math.min(history.length, historyIdx + 1);
      input.value = historyIdx >= history.length ? '' : history[historyIdx] || '';
    }
  });

  chatForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = chatInput.value.trim();
    if (!msg) return;
    chatSend.disabled = true;
    try {
      await app.request('/chat', { method: 'POST', json: { message: msg } });
      chatInput.value = '';
      app.toast('Mensagem enviada.', 'ok', 1800);
      setTimeout(() => poll(true), 400);
    } catch (err) {
      app.toast(err.message, 'error');
    } finally {
      chatSend.disabled = false;
    }
  });

  autoEl.addEventListener('change', () => {
    autoRefresh = autoEl.checked;
    if (autoRefresh) poll(true);
  });
  refreshBtn.addEventListener('click', () => poll(true));

  const unsub = app.onStatus((s) => {
    lastStatus = s;
    paintHeader();
    paintRestartBanner();
    if (!s.online) {
      offline = true;
      offlineMsg = s.state && s.state.state === 'stopped' ? 'O servidor está desligado. Ligue o servidor para ver o console ao vivo.' : 'Sem conexão com o agente do servidor.';
      paintLog(false);
    }
  });

  lastStatus = app.getStatus();
  paintHeader();
  paintRestartBanner();
  if (lastStatus && !lastStatus.online) {
    offline = true;
    offlineMsg = 'O servidor está desligado. Ligue o servidor para ver o console ao vivo.';
  }
  paintLog(true);
  await poll(true);
  pollTimer = setInterval(() => poll(false), 2000);

  return () => {
    active = false;
    clearInterval(pollTimer);
    unsub();
  };
}
