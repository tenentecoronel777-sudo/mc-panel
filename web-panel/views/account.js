// Conta: senha do dono, 2FA (TOTP), histórico de sessões e auditoria.

const ACTION_LABELS = {
  login_ok: 'Login realizado',
  login_falhou: 'Tentativa de login falhou',
  logout: 'Logout',
  power_start: 'Ligou o servidor',
  power_stop: 'Pediu para parar o servidor',
  power_restart: 'Pediu para reiniciar o servidor',
  console: 'Comando no console',
  chat: 'Mensagem no chat',
  file_write: 'Editou/criou arquivo',
  file_mkdir: 'Criou pasta',
  file_rename: 'Renomeou arquivo/pasta',
  file_delete: 'Excluiu arquivo',
  mod_toggle: 'Ativou/desativou mod',
  mod_delete: 'Excluiu mod',
  mod_upload: 'Enviou mod',
  mods_restore: 'Restaurou pacote de mods',
  settings_update: 'Alterou ajustes do servidor',
  icon_update: 'Alterou o ícone',
  backup_create: 'Criou backup',
  backup_restore: 'Restaurou backup',
  backup_delete: 'Excluiu backup',
  playit_restart: 'Reiniciou túnel playit',
  panel_settings: 'Alterou endereços de conexão',
  senha_alterada: 'Alterou a senha',
  totp_setup: 'Gerou chave 2FA',
  totp_ativado: 'Ativou 2FA',
  totp_desativado: 'Desativou 2FA',
};

const END_LABELS = {
  idle: 'Sem jogadores por 5 min',
  join_window: 'Ninguém entrou em 15 min',
  manual: 'Parado pelo painel',
  console: 'Comando stop',
  crash: 'Encerrou inesperadamente',
  max_session: 'Limite de 4h (reinício automático)',
  restart: 'Reinício',
  restore: 'Restauração de backup',
  codespace_stop: 'Codespace desligado',
};

export async function render(root, app) {
  const { escapeHtml, fmtDateTime, fmtDuration, fmtAgo } = app;
  let active = true;
  let me = app.me() || {};
  let totpEnabled = !!me.totp_enabled;
  let setup = null; // { secret, uri }
  let busy = false;

  root.innerHTML = `
    <div class="stack">
      <div class="grid two">
        <section class="card">
          <div class="card-head"><div><h2>Conta do dono</h2><div class="card-sub">Apenas esta conta pode acessar o painel</div></div></div>
          <dl class="kv" style="margin-bottom:14px">
            <dt>Usuário</dt><dd class="mono">${escapeHtml(me.username || '—')}</dd>
            <dt>Verificação em duas etapas</dt><dd id="acc-totp-state"></dd>
          </dl>
          <hr class="sep">
          <h3 style="font-size:15px;margin-bottom:10px">Alterar senha</h3>
          <form id="acc-pass-form" class="stack sm" autocomplete="off">
            <label class="field"><span>Senha atual</span><input id="acc-cur" type="password" autocomplete="current-password" required></label>
            <div class="field-row">
              <label class="field"><span>Nova senha (mín. 8)</span><input id="acc-new" type="password" autocomplete="new-password" minlength="8" required></label>
              <label class="field"><span>Confirmar nova senha</span><input id="acc-new2" type="password" autocomplete="new-password" minlength="8" required></label>
            </div>
            <div class="row"><button class="btn primary" type="submit" id="acc-pass-btn">Alterar senha</button></div>
            <p class="muted small">Ao trocar a senha, todos os outros dispositivos são desconectados. Guarde a nova senha com cuidado: ela não fica visível em lugar nenhum.</p>
          </form>
        </section>

        <section class="card">
          <div class="card-head"><div><h2>Verificação em duas etapas (2FA)</h2><div class="card-sub">Opcional, mas recomendado: código de 6 dígitos gerado por app autenticador</div></div></div>
          <div id="acc-totp"></div>
        </section>
      </div>

      <div class="grid two">
        <section class="card">
          <div class="card-head"><div><h2>Sessões recentes</h2><div class="card-sub">Quando o servidor ficou online e por quanto tempo</div></div><button class="btn sm ghost" type="button" id="acc-sessions-refresh">Atualizar</button></div>
          <div id="acc-sessions"><div class="loading-line"><span class="spinner"></span> Carregando…</div></div>
        </section>
        <section class="card">
          <div class="card-head"><div><h2>Auditoria</h2><div class="card-sub">Últimas ações feitas no painel</div></div><button class="btn sm ghost" type="button" id="acc-audit-refresh">Atualizar</button></div>
          <div id="acc-audit"><div class="loading-line"><span class="spinner"></span> Carregando…</div></div>
        </section>
      </div>

      <section class="card">
        <div class="card-head"><div><h2>Dicas de segurança</h2></div></div>
        <div class="stack sm muted small">
          <p>• O painel usa uma senha única do dono (definida na primeira vez pelos segredos <span class="mono">OWNER_USERNAME</span>/<span class="mono">OWNER_PASSWORD</span> do Worker) e sessão em cookie <span class="mono">HttpOnly</span> + <span class="mono">Secure</span> + <span class="mono">SameSite=Lax</span>.</p>
          <p>• Depois de 8 tentativas erradas de login, o IP fica bloqueado por 15 minutos.</p>
          <p>• Ative o 2FA: sem o código do autenticador, ninguém entra nem com a senha correta.</p>
          <p>• A senha do RCON do Minecraft é gerada aleatoriamente e nunca é exibida no painel. O agente do Codespace só aceita requisições com o segredo <span class="mono">AGENT_SECRET</span>.</p>
        </div>
      </section>
    </div>`;

  const passForm = root.querySelector('#acc-pass-form');
  const curEl = root.querySelector('#acc-cur');
  const newEl = root.querySelector('#acc-new');
  const new2El = root.querySelector('#acc-new2');
  const passBtn = root.querySelector('#acc-pass-btn');
  const totpStateEl = root.querySelector('#acc-totp-state');
  const totpEl = root.querySelector('#acc-totp');
  const sessionsEl = root.querySelector('#acc-sessions');
  const auditEl = root.querySelector('#acc-audit');

  function paintTotp() {
    totpStateEl.innerHTML = totpEnabled ? '<span class="badge ok">ativado</span>' : '<span class="badge warn">desativado</span>';
    if (totpEnabled) {
      totpEl.innerHTML = `
        <div class="alert ok" style="margin-bottom:12px">2FA ativado. No próximo login o painel vai pedir o código de 6 dígitos além da senha.</div>
        <form id="acc-totp-disable" class="stack sm" autocomplete="off">
          <label class="field"><span>Senha atual (para confirmar)</span><input id="acc-totp-pass" type="password" autocomplete="current-password" required></label>
          <div class="row"><button class="btn danger" type="submit">Desativar 2FA</button></div>
        </form>`;
      const form = totpEl.querySelector('#acc-totp-disable');
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (busy) return;
        const password = totpEl.querySelector('#acc-totp-pass').value;
        if (!password) return;
        busy = true;
        try {
          await app.request('/account/totp/disable', { method: 'POST', json: { password } });
          totpEnabled = false;
          setup = null;
          app.toast('2FA desativado.', 'ok');
          paintTotp();
        } catch (err) {
          app.toast(err.message, 'error', 5000);
        } finally {
          busy = false;
        }
      });
      return;
    }
    if (!setup) {
      totpEl.innerHTML = `
        <div class="alert info" style="margin-bottom:12px">O 2FA está desligado. Ao ativar, você precisará de um app autenticador (Google Authenticator, Authy, Microsoft Authenticator, 1Password, Bitwarden…) em cada login.</div>
        <button class="btn primary" type="button" id="acc-totp-start">Gerar chave e ativar 2FA</button>`;
      totpEl.querySelector('#acc-totp-start').addEventListener('click', async () => {
        if (busy) return;
        busy = true;
        try {
          const res = await app.request('/account/totp/setup', { method: 'POST' });
          setup = { secret: res.secret, uri: res.uri };
          paintTotp();
        } catch (err) {
          app.toast(err.message, 'error', 5000);
        } finally {
          busy = false;
        }
      });
      return;
    }
    const grouped = String(setup.secret).replace(/(.{4})/g, '$1 ').trim();
    totpEl.innerHTML = `
      <div class="stack sm">
        <ol class="muted small" style="margin:0;padding-left:18px">
          <li>Abra seu app autenticador e escolha “Inserir chave manualmente”.</li>
          <li>Nome da conta: <span class="mono">${escapeHtml(me.username || 'dono')}@MC Panel</span> · tipo: baseado em tempo (TOTP) · 6 dígitos · 30 s.</li>
          <li>Digite a chave abaixo e depois informe o código gerado para confirmar.</li>
        </ol>
        <div class="addr-box">
          <span class="addr-label">Chave</span>
          <span class="addr-value" id="acc-secret">${escapeHtml(grouped)}</span>
          <button class="btn xs" type="button" id="acc-copy-secret">Copiar</button>
        </div>
        <div class="row">
          <span class="muted small">Ou copie o link <span class="mono">otpauth://</span>:</span>
          <button class="btn xs ghost" type="button" id="acc-copy-uri">Copiar link otpauth</button>
        </div>
        <div class="alert warn small">Guarde esta chave em local seguro. Quem tiver a chave e a sua senha consegue entrar; se você perder a chave e o app, precisará redefinir o 2FA pelo banco D1 (veja o README).</div>
        <form id="acc-totp-enable" class="stack sm" autocomplete="off">
          <label class="field"><span>Código de 6 dígitos do app</span><input id="acc-totp-code" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="6" placeholder="000000" autocomplete="one-time-code" required></label>
          <div class="row">
            <button class="btn primary" type="submit">Ativar 2FA</button>
            <button class="btn ghost" type="button" id="acc-totp-cancel">Cancelar</button>
          </div>
        </form>
      </div>`;
    totpEl.querySelector('#acc-copy-secret').addEventListener('click', () => app.copy(setup.secret));
    totpEl.querySelector('#acc-copy-uri').addEventListener('click', () => app.copy(setup.uri));
    totpEl.querySelector('#acc-totp-cancel').addEventListener('click', () => {
      setup = null;
      paintTotp();
    });
    totpEl.querySelector('#acc-totp-enable').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      const code = totpEl.querySelector('#acc-totp-code').value.trim();
      if (!/^\d{6}$/.test(code)) {
        app.toast('Digite os 6 dígitos do código.', 'error');
        return;
      }
      busy = true;
      try {
        await app.request('/account/totp/enable', { method: 'POST', json: { code } });
        totpEnabled = true;
        setup = null;
        app.toast('2FA ativado! Guarde a chave de recuperação em local seguro.', 'ok', 4500);
        paintTotp();
      } catch (err) {
        app.toast(err.message, 'error', 5000);
      } finally {
        busy = false;
      }
    });
  }

  passForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const current = curEl.value;
    const next = newEl.value;
    const next2 = new2El.value;
    if (!current) return app.toast('Digite a senha atual.', 'error');
    if (next.length < 8) return app.toast('A nova senha precisa ter pelo menos 8 caracteres.', 'error');
    if (next !== next2) return app.toast('A confirmação não confere com a nova senha.', 'error');
    busy = true;
    passBtn.disabled = true;
    try {
      await app.request('/account/password', { method: 'POST', json: { current_password: current, new_password: next } });
      passForm.reset();
      app.toast('Senha alterada. Outros dispositivos foram desconectados.', 'ok', 4500);
    } catch (err) {
      app.toast(err.message, 'error', 5000);
    } finally {
      busy = false;
      passBtn.disabled = false;
    }
  });

  async function loadSessions() {
    try {
      const res = await app.request('/sessions');
      if (!active) return;
      const rows = res.sessions || [];
      if (!rows.length) {
        sessionsEl.innerHTML = '<div class="empty">Nenhuma sessão registrada ainda.</div>';
        return;
      }
      sessionsEl.innerHTML = `<div class="list">${rows
        .slice(0, 12)
        .map((x) => {
          const dur = x.ended_at ? fmtDuration(x.ended_at - x.started_at) : fmtDuration(Math.max(0, Date.now() / 1000 - x.started_at));
          const end = x.ended_at ? END_LABELS[x.end_reason] || x.end_reason || '—' : 'em andamento';
          return `<div class="list-item">
            <div class="grow">
              <div style="font-weight:650">${escapeHtml(fmtDateTime(x.started_at))} <span class="muted small" style="font-weight:400">· ${escapeHtml(dur)}</span> ${x.ended_at ? '' : '<span class="badge ok">ao vivo</span>'}</div>
              <div class="muted small">${escapeHtml(end)} · pico de ${Number(x.peak_players) || 0} jogador(es)${x.woken_by ? ` · por ${escapeHtml(x.woken_by)}` : ''}</div>
            </div>
          </div>`;
        })
        .join('')}</div>`;
    } catch (err) {
      if (!active || err.status === 401) return;
      sessionsEl.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
    }
  }

  async function loadAudit() {
    try {
      const res = await app.request('/audit?limit=50');
      if (!active) return;
      const rows = res.entries || [];
      if (!rows.length) {
        auditEl.innerHTML = '<div class="empty">Nenhuma ação registrada ainda.</div>';
        return;
      }
      auditEl.innerHTML = `<div class="list">${rows
        .map(
          (r) => `<div class="list-item">
            <div class="grow">
              <div style="font-weight:650">${escapeHtml(ACTION_LABELS[r.action] || r.action)}</div>
              <div class="muted small break">${escapeHtml(fmtDateTime(r.at))} · ${escapeHtml(r.actor || '—')}${r.ip ? ` · ${escapeHtml(r.ip)}` : ''}${r.detail ? ` · ${escapeHtml(r.detail)}` : ''}</div>
            </div>
          </div>`,
        )
        .join('')}</div>`;
    } catch (err) {
      if (!active || err.status === 401) return;
      auditEl.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
    }
  }

  root.querySelector('#acc-sessions-refresh').addEventListener('click', loadSessions);
  root.querySelector('#acc-audit-refresh').addEventListener('click', loadAudit);

  paintTotp();
  loadSessions();
  loadAudit();

  return () => {
    active = false;
  };
}
