// Visão geral: status ao vivo, ligar/desligar/reiniciar, timers, endereços, jogadores e console mini.

const STOP_LABELS = {
  idle: 'Sem jogadores por 5 minutos',
  join_window: 'Ninguém entrou em 15 minutos',
  manual: 'Parado pelo painel',
  console: 'Comando stop no console',
  crash: 'Encerrou inesperadamente',
  max_session: 'Limite de 4h atingido (reinício automático)',
  restart: 'Reinício',
  restore: 'Restauração de backup',
  codespace_stop: 'Codespace desligado',
  error: 'Erro',
};

function lineClass(line) {
  if (/\b(ERROR|FATAL|Exception|Caused by)\b/.test(line) || line.includes('✖')) return 'err';
  if (/\bWARN\b/.test(line)) return 'warn';
  if (line.includes('Done (') || /\bjoined the game\b/.test(line)) return 'ok';
  if (/^>\s/.test(line)) return 'cmd';
  return '';
}

export async function render(root, app) {
  const { escapeHtml, fmtDuration, fmtClock, fmtDateTime } = app;
  let active = true;
  let busy = false;
  let sessions = [];
  let lastSessionsFetch = 0;
  let lastSessionsKey = '';
  let lastConsoleFetch = 0;
  let miniLines = [];
  let miniOffline = false;
  let miniLoading = true;

  root.innerHTML = `
    <div class="stack">
      <section class="card hero" id="ov-hero"><div class="loading-line"><span class="spinner"></span> Carregando status…</div></section>
      <div id="ov-timers"></div>
      <div class="grid stats" id="ov-stats"></div>
      <div class="grid two">
        <section class="card" id="ov-address"></section>
        <section class="card">
          <div class="card-head"><div><h2>Chat e atalhos</h2><div class="card-sub">Fale com todos os jogadores ou rode comandos rápidos</div></div></div>
          <form id="ov-chat" class="cmd-form">
            <input id="ov-chat-input" type="text" maxlength="256" placeholder="Mensagem para o chat…" autocomplete="off" aria-label="Mensagem do chat">
            <button class="btn primary" type="submit" id="ov-chat-btn">Enviar</button>
          </form>
          <div class="row" style="margin-top:12px" id="ov-quick">
            <button class="btn sm ghost" type="button" data-cmd="save-all">Salvar mundo</button>
            <button class="btn sm ghost" type="button" data-cmd="list">Listar jogadores</button>
            <button class="btn sm ghost" type="button" data-cmd="weather clear">Tempo limpo</button>
            <button class="btn sm ghost" type="button" data-cmd="time set day">Dia</button>
          </div>
          <div class="alert info small" style="margin-top:12px">Dica: o servidor desliga sozinho após 5 min sem jogadores. Sessões duram no máximo 4h e depois o servidor reinicia com uma nova janela de 15 min para alguém entrar.</div>
        </section>
      </div>
      <div class="grid two">
        <section class="card" id="ov-players"></section>
        <section class="card" id="ov-sessions"></section>
      </div>
      <section class="card" id="ov-console"></section>
    </div>`;

  const heroEl = root.querySelector('#ov-hero');
  const timersEl = root.querySelector('#ov-timers');
  const statsEl = root.querySelector('#ov-stats');
  const addrEl = root.querySelector('#ov-address');
  const playersEl = root.querySelector('#ov-players');
  const sessionsEl = root.querySelector('#ov-sessions');
  const consoleEl = root.querySelector('#ov-console');
  const chatForm = root.querySelector('#ov-chat');
  const chatInput = root.querySelector('#ov-chat-input');
  const chatBtn = root.querySelector('#ov-chat-btn');
  const quickEl = root.querySelector('#ov-quick');

  function stat(label, value, sub = '') {
    return `<div class="stat"><div class="label">${escapeHtml(label)}</div><div class="value">${escapeHtml(value)}</div>${sub ? `<div class="sub">${escapeHtml(sub)}</div>` : ''}</div>`;
  }

  function paintHero(s, info) {
    if (!s) {
      heroEl.innerHTML = '<div class="loading-line"><span class="spinner"></span> Carregando status…</div>';
      return;
    }
    const st = s.state || {};
    const activeRun = st.state !== 'stopped' && st.state !== 'error';
    const canRestart = info.online && st.state !== 'stopping' && st.state !== 'starting_codespace';
    const icon = info.tone === 'ok' ? '🟢' : info.tone === 'danger' ? '🔴' : info.tone === 'warn' ? '🟡' : '⚫';
    heroEl.className = `card hero ${info.cls || ''}`;
    heroEl.innerHTML = `
      <div class="grow">
        <div class="hero-title"><span aria-hidden="true">${icon}</span><span>${escapeHtml(info.label)}</span></div>
        <p class="muted" style="margin-top:6px">${escapeHtml(info.detail)}</p>
        ${st.codespace_name ? `<p class="muted small" style="margin-top:6px">Codespace: <span class="mono">${escapeHtml(st.codespace_name)}</span>${st.codespace_state ? ` · ${escapeHtml(st.codespace_state)}` : ''}</p>` : ''}
      </div>
      <div class="hero-actions">
        ${
          activeRun
            ? `<button class="btn danger lg" type="button" data-action="stop" ${busy ? 'disabled' : ''}>Parar</button>
               <button class="btn lg" type="button" data-action="restart" ${busy || !canRestart ? 'disabled' : ''} title="${canRestart ? 'Reinicia o servidor Minecraft' : 'Disponível quando o agente está online'}">Reiniciar</button>`
            : `<button class="btn primary lg" type="button" data-action="start" ${busy ? 'disabled' : ''}>Ligar servidor</button>`
        }
      </div>`;
  }

  function paintTimers(s, info) {
    if (!s || !info.online || s.state?.state !== 'running' || !info.agent) {
      timersEl.innerHTML = '';
      return;
    }
    const ag = info.agent;
    const t = ag.timers || {};
    const players = ag.players_count || 0;
    const lim = s.limits || {};
    let label = '';
    let field = '';
    let base = null;
    let total = 1;
    let cls = '';
    if (players > 0 && t.session_remaining != null) {
      label = 'Tempo restante da sessão (máx. 4h)';
      field = 'session_remaining';
      base = t.session_remaining;
      total = lim.max_session_seconds || 14400;
      if (base <= 600) cls = base <= 300 ? 'danger' : 'warn';
    } else if (!ag.session_started_at && t.join_remaining != null) {
      label = 'Aguardando o primeiro jogador entrar';
      field = 'join_remaining';
      base = t.join_remaining;
      total = lim.join_window_seconds || 300;
      if (base <= 60) cls = 'danger';
    } else if (t.idle_remaining != null) {
      label = 'Servidor sem jogadores — desliga em';
      field = 'idle_remaining';
      base = t.idle_remaining;
      total = lim.idle_seconds || 300;
      if (base <= 60) cls = 'danger';
    }
    if (base == null) {
      timersEl.innerHTML = '';
      return;
    }
    const pct = Math.max(0, Math.min(100, (base / Math.max(1, total)) * 100));
    timersEl.innerHTML = `
      <section class="card pad-sm">
        <div class="row between" style="margin-bottom:8px">
          <span class="small muted" style="font-weight:600">${escapeHtml(label)}</span>
          <strong class="mono" data-cd="${field}" data-base="${Number(base)}">${fmtClock(base)}</strong>
        </div>
        <div class="progress ${cls}" data-cd-bar><span style="width:${pct}%"></span></div>
      </section>`;
  }

  function paintStats(s, info) {
    if (!s) {
      statsEl.innerHTML = '';
      return;
    }
    const st = s.state || {};
    const ag = info.agent;
    const parts = [];
    if (ag) {
      const players = ag.players_count ?? 0;
      parts.push(stat('Jogadores', `${players}/${ag.max_players ?? st.max_players ?? 20}`, `pico na sessão: ${st.peak_players ?? players}`));
      parts.push(stat('TPS', typeof ag.tps === 'number' ? ag.tps.toFixed(1) : '—', typeof ag.mspt === 'number' ? `MSPT ${ag.mspt.toFixed(1)} ms` : 'aguardando medição'));
      parts.push(stat('Tempo ligado', fmtDuration(ag.uptime_seconds || 0), 'desde o boot do servidor'));
      parts.push(
        stat(
          'Sessão',
          ag.session_started_at ? fmtDuration(Math.max(0, Date.now() / 1000 - ag.session_started_at)) : 'aguardando',
          ag.session_started_at ? 'desde o primeiro jogador' : 'janela de 15 min para entrar',
        ),
      );
      parts.push(stat('Reinícios automáticos', String(st.auto_restarts ?? 0), 'ao atingir 4h de sessão'));
      parts.push(stat('Heartbeat', s.heartbeat_age != null ? `${s.heartbeat_age}s` : '—', 'último contato do agente'));
    } else {
      parts.push(
        stat(
          'Último estado',
          st.state === 'stopped' ? 'Desligado' : info.label,
          st.stop_reason ? STOP_LABELS[st.stop_reason] || st.stop_reason : 'pronto para ligar',
        ),
      );
      if (st.desired_changed_at) parts.push(stat('Última mudança', fmtDateTime(st.desired_changed_at), st.desired_changed_by ? `por ${st.desired_changed_by}` : ''));
      parts.push(stat('Máx. de jogadores', String(st.max_players ?? 20), 'configurável em Ajustes'));
      parts.push(stat('Pico da última sessão', String(st.peak_players ?? 0), 'jogadores simultâneos'));
      parts.push(stat('Reinícios automáticos', String(st.auto_restarts ?? 0), 'ao atingir 4h de sessão'));
      parts.push(stat('Heartbeat', s.heartbeat_age != null ? `há ${s.heartbeat_age}s` : '—', s.online ? 'agente conectado' : 'sem agente ativo'));
    }
    statsEl.innerHTML = parts.join('');
  }

  function paintAddress(s) {
    if (!s) {
      addrEl.innerHTML = '';
      return;
    }
    const a = s.addresses || {};
    const java = a.java_address || '';
    const bedrock = a.bedrock_address || '';
    const port = a.bedrock_port || '19132';
    const fullBedrock = bedrock ? `${bedrock}:${port}` : '';
    const playit = s.playit;
    let playitHtml = '<span class="pill">Playit não verificado</span>';
    if (playit) {
      if (playit.running) playitHtml = '<span class="pill ok">Playit ativo</span>';
      else if (playit.configured) playitHtml = '<span class="pill warn">Playit configurado, mas parado</span>';
      else playitHtml = '<span class="pill danger">PLAYIT_SECRET não configurado</span>';
    }
    addrEl.innerHTML = `
      <div class="card-head">
        <div><h2>Conexão</h2><div class="card-sub">Endereços para entrar no Java e no Bedrock</div></div>
        <button class="btn sm ghost" type="button" data-goto="settings">Editar</button>
      </div>
      <div class="stack sm">
        <div class="addr-box">
          <span class="addr-label">Java</span>
          <span class="addr-value">${java ? escapeHtml(java) : '<span class="muted">não configurado</span>'}</span>
          ${java ? `<button class="btn xs" type="button" data-copy="${escapeHtml(java)}">Copiar</button>` : ''}
        </div>
        <div class="addr-box">
          <span class="addr-label">Bedrock</span>
          <span class="addr-value">${fullBedrock ? escapeHtml(fullBedrock) : '<span class="muted">não configurado</span>'}</span>
          ${fullBedrock ? `<button class="btn xs" type="button" data-copy="${escapeHtml(fullBedrock)}">Copiar</button>` : ''}
        </div>
        ${!java || !bedrock ? '<div class="alert info small">Crie os túneis no painel do playit.gg (TCP 25565 para Java e UDP 19132 para Bedrock) e cole os endereços em <strong>Ajustes → Endereços de conexão</strong>.</div>' : ''}
        <div class="row between" style="margin-top:4px">
          <div class="row">${playitHtml}</div>
          ${info_online(s) && playit && playit.configured ? '<button class="btn xs ghost" type="button" data-playit-restart>Reiniciar túnel</button>' : ''}
        </div>
        <p class="muted small">Java: porta 25565 · Bedrock: porta ${escapeHtml(port)} (UDP) · contas premium entram direto; contas cracked e Bedrock usam <span class="mono">/login</span> e <span class="mono">/register</span>.</p>
      </div>`;
  }

  function info_online(s) {
    return !!s.online;
  }

  function paintPlayers(s, info) {
    if (!s) {
      playersEl.innerHTML = '';
      return;
    }
    const ag = info.agent;
    const names = ag && Array.isArray(ag.players) ? ag.players : [];
    let body = '';
    if (!info.online) {
      body = '<div class="empty"><strong>Servidor desligado</strong>Os jogadores aparecem aqui quando o servidor estiver online.</div>';
    } else if (!names.length) {
      body = `<div class="empty"><strong>Ninguém conectado agora</strong>${ag && !ag.session_started_at ? 'O servidor desliga sozinho se ninguém entrar nos primeiros 15 minutos.' : 'O servidor desliga 5 minutos depois que o último jogador sai.'}</div>`;
    } else {
      body = `<div class="row">${names.map((n) => `<span class="player-chip"><span class="avatar">${escapeHtml(String(n).slice(0, 2))}</span>${escapeHtml(n)}</span>`).join('')}</div>`;
    }
    playersEl.innerHTML = `
      <div class="card-head">
        <div><h2>Jogadores online</h2><div class="card-sub">${info.online && ag ? `${ag.players_count ?? names.length} de ${ag.max_players ?? 20} conectados` : 'Servidor offline'}</div></div>
        <button class="btn sm ghost" type="button" data-goto="players">Gerenciar</button>
      </div>
      ${body}`;
  }

  function paintSessions() {
    if (!sessions.length) {
      sessionsEl.innerHTML = `<div class="card-head"><div><h2>Últimas sessões</h2><div class="card-sub">Histórico de uso do servidor</div></div></div><div class="empty"><strong>Nenhuma sessão ainda</strong>O histórico começa na primeira vez que o servidor ficar online.</div>`;
      return;
    }
    const rows = sessions.slice(0, 5).map((x) => {
      const ended = x.ended_at ? fmtDateTime(x.ended_at) : 'em andamento';
      const dur = x.ended_at ? fmtDuration(x.ended_at - x.started_at) : fmtDuration(Math.max(0, Date.now() / 1000 - x.started_at));
      const reason = x.ended_at ? STOP_LABELS[x.end_reason] || x.end_reason || '—' : 'online agora';
      return `<div class="list-item">
        <div class="grow">
          <div style="font-weight:650">${escapeHtml(fmtDateTime(x.started_at))} <span class="muted small" style="font-weight:400">· ${escapeHtml(dur)}</span></div>
          <div class="muted small">${escapeHtml(reason)} · pico de ${Number(x.peak_players) || 0} jogador(es)</div>
        </div>
        ${x.ended_at ? '' : '<span class="pill ok">ao vivo</span>'}
      </div>`;
    });
    sessionsEl.innerHTML = `
      <div class="card-head"><div><h2>Últimas sessões</h2><div class="card-sub">As 5 mais recentes</div></div></div>
      <div class="list">${rows.join('')}</div>`;
  }

  function paintConsole() {
    const s = app.getStatus();
    const online = !!(s && s.online);
    const linesHtml = miniLines
      .map((l) => `<span class="ln ${lineClass(l)}">${escapeHtml(l)}</span>`)
      .join('');
    consoleEl.innerHTML = `
      <div class="card-head">
        <div><h2>Console</h2><div class="card-sub">Últimas linhas do log do servidor</div></div>
        <button class="btn sm ghost" type="button" data-goto="console">Abrir console completo</button>
      </div>
      <div class="console-wrap">
        <pre class="console mini" id="ov-console-pre">${linesHtml}</pre>
        ${
          !online
            ? '<div class="console-empty">O servidor está desligado. Ligue para ver o console ao vivo.</div>'
            : miniLoading && !miniLines.length
              ? '<div class="console-empty"><span class="spinner"></span>&nbsp; Carregando console…</div>'
              : ''
        }
      </div>`;
    const pre = consoleEl.querySelector('#ov-console-pre');
    if (pre) pre.scrollTop = pre.scrollHeight;
  }

  async function fetchSessions(force = false) {
    const s = app.getStatus();
    if (!s || !app.me()?.authenticated) return;
    const st = s.state || {};
    const key = `${st.state}|${st.stop_reason || ''}|${st.auto_restarts || 0}|${st.desired_changed_at || 0}`;
    const now = Date.now();
    if (!force && key === lastSessionsKey && now - lastSessionsFetch < 20000) return;
    lastSessionsKey = key;
    lastSessionsFetch = now;
    try {
      const res = await app.request('/sessions');
      if (!active) return;
      sessions = res.sessions || [];
      paintSessions();
    } catch {
      // silencioso
    }
  }

  async function fetchMiniConsole(force = false) {
    const s = app.getStatus();
    const now = Date.now();
    if (!force && now - lastConsoleFetch < 3000) return;
    lastConsoleFetch = now;
    if (!s || !s.online) {
      miniOffline = true;
      miniLines = [];
      miniLoading = false;
      paintConsole();
      return;
    }
    try {
      const res = await app.request('/console?lines=20');
      if (!active) return;
      miniLines = res.lines || [];
      miniOffline = !!res.offline;
      miniLoading = false;
    } catch {
      miniLoading = false;
    }
    paintConsole();
  }

  let lastInfo = null;
  function paintAll(s) {
    if (!active) return;
    const info = app.statusInfo(s);
    lastInfo = info;
    paintHero(s, info);
    paintTimers(s, info);
    paintStats(s, info);
    paintAddress(s);
    paintPlayers(s, info);
    paintConsole();
    fetchSessions();
    fetchMiniConsole();
  }

  function tickCountdowns() {
    const s = app.getStatus();
    if (!s || !lastInfo) return;
    const ag = lastInfo.agent;
    if (!ag) return;
    const elapsed = Math.max(0, (Date.now() - app.statusAt()) / 1000);
    const t = ag.timers || {};
    const lim = s.limits || {};
    document.querySelectorAll('[data-cd]').forEach((el) => {
      const field = el.dataset.cd;
      const base = Number(el.dataset.base);
      const remaining = Math.max(0, base - elapsed);
      el.textContent = fmtClock(remaining);
      const bar = timersEl.querySelector('[data-cd-bar]');
      if (bar) {
        const total =
          field === 'session_remaining' ? lim.max_session_seconds || 14400 : field === 'join_remaining' ? lim.join_window_seconds || 300 : lim.idle_seconds || 300;
        const span = bar.querySelector('span');
        if (span) span.style.width = `${Math.max(0, Math.min(100, ((t[field] ?? base) - elapsed) / Math.max(1, total) * 100)).toFixed(1)}%`;
      }
    });
  }

  async function power(action) {
    if (busy) return;
    if (action === 'stop') {
      const ok = await app.confirm({
        title: 'Parar o servidor?',
        message: 'O mundo será salvo e o Codespace será desligado. Os jogadores serão desconectados.',
        confirmText: 'Parar',
        danger: true,
      });
      if (!ok) return;
    } else if (action === 'restart') {
      const ok = await app.confirm({
        title: 'Reiniciar o servidor?',
        message: 'O servidor Minecraft será reiniciado (os jogadores serão desconectados por alguns instantes). O Codespace continua ligado.',
        confirmText: 'Reiniciar',
      });
      if (!ok) return;
    }
    busy = true;
    const cur = app.getStatus();
    if (cur) paintAll(cur);
    try {
      await app.request('/power', { method: 'POST', json: { action } });
      app.toast(
        action === 'start' ? 'Ligando o servidor…' : action === 'stop' ? 'Parando o servidor…' : 'Reiniciando o servidor…',
        'ok',
      );
    } catch (e) {
      app.toast(e.message, 'error', 6000);
    } finally {
      busy = false;
      await app.refreshStatus();
    }
  }

  heroEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (btn) power(btn.dataset.action);
  });

  addrEl.addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('[data-copy]');
    if (copyBtn) {
      app.copy(copyBtn.dataset.copy);
      return;
    }
    const goBtn = e.target.closest('[data-goto]');
    if (goBtn) {
      location.hash = `#/${goBtn.dataset.goto}`;
      return;
    }
    const playitBtn = e.target.closest('[data-playit-restart]');
    if (playitBtn) {
      playitBtn.disabled = true;
      try {
        await app.request('/playit/restart', { method: 'POST' });
        app.toast('Túnel playit reiniciado.', 'ok');
        await app.refreshStatus();
      } catch (err) {
        app.toast(err.message, 'error');
      } finally {
        playitBtn.disabled = false;
      }
    }
  });

  root.addEventListener('click', (e) => {
    const go = e.target.closest('[data-goto]');
    if (go && !addrEl.contains(go)) location.hash = `#/${go.dataset.goto}`;
  });

  chatForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = chatInput.value.trim();
    if (!msg) return;
    chatBtn.disabled = true;
    try {
      await app.request('/chat', { method: 'POST', json: { message: msg } });
      chatInput.value = '';
      app.toast('Mensagem enviada para o chat.', 'ok', 2000);
    } catch (err) {
      app.toast(err.message, 'error');
    } finally {
      chatBtn.disabled = false;
    }
  });

  quickEl.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-cmd]');
    if (!btn) return;
    const cmd = btn.dataset.cmd;
    btn.disabled = true;
    try {
      const res = await app.request('/console', { method: 'POST', json: { command: cmd } });
      if (res.output) app.toast(String(res.output).slice(0, 180), 'info', 3200);
      else app.toast('Comando enviado.', 'ok', 1800);
      lastConsoleFetch = 0;
      fetchMiniConsole(true);
    } catch (err) {
      app.toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  const unsub = app.onStatus((s) => paintAll(s));
  const tick = setInterval(tickCountdowns, 500);
  const cur = app.getStatus();
  if (cur) paintAll(cur);
  else paintSessions();

  return () => {
    active = false;
    unsub();
    clearInterval(tick);
  };
}
