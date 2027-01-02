# mc-panel — Instruções de Setup (Português)

## ⚠️ Aviso Importante

Este projeto requer credenciais externas (Cloudflare, GitHub, playit.gg) que **não estão disponíveis** neste ambiente de teste. Este documento serve para documentar os passos necessários para um deploy próprio.

## 1. Estrutura do Projeto

```
mc-panel/
├── .devcontainer/           # Configuração GitHub Codespace
├── config/                  # Configurações do server (mods.lock, bootstrap)
├── scripts/                 # Agente Python, bootstrap, serverctl
├── web-panel/               # Frontend PWA (HTML, CSS, JS)
├── worker/                  # Cloudflare Worker + D1 + API
│   ├── src/                 # Módulos Node.js
│   ├── schema.sql           # Estrutura do banco D1
│   ├── wrangler.toml        # Configuração do Worker
│   └── package.json
├── .env.example
├── .gitignore
└── README.md
```

## 2. Preparação do Ambiente Local

### Python

O agente usa Python 3.12+. No Windows, o PATH inclui `python.exe` da Microsoft Store. Para este projeto:

```bash
# Verificar versão
python --version  # deve ser 3.12+

# Instalar dependências do agente
cd scripts
pip install -r requirements.txt  # (se existir) ou pip install jsonschema
```

### Node.js

O preview server usa Node.js portátil:

```bash
# Caminho: C:\Users\Santhiago\AppData\Local\Temp\opencode\node\node.exe (v26.15.1)
# Verificar versão
node --version      # v26.15.1
node --check scripts/bootstrap.py  # deve passar
```

### Git

```bash
git status  # zero commits so far, ver estrutura
git log --stat  # ver histórico (vazio inicialmente)
```

## 3. Deploy Step-by-Step

### Etapa A: Fork e Clone

```bash
# Fork no GitHub primeiro, depois:
git clone https://github.com/SEU_USUARIO/mc-panel.git
cd mc-panel
```

### Etapa B: Configurar Worker Cloudflare

```bash
# Instalar wrangler
npm install -g wrangler  # ou: pip install wrangler

# Login
wrangler login

# Criar D1 banco de dados
npx wrangler d1 create mc-panel
# Anote o database_id retornado

# Editar worker/wrangler.toml:
[[d1_databases]]
binding = "DB"
database_name = "mc-panel"
database_id = "COLE_AQUI_O_DATABASE_ID"  # <-- cole o ID acima
```

### Etapa C: Configurar Variáveis e Secrets

```bash
# Editar worker/wrangler.toml com valores reais
nano worker/wrangler.toml

# Definir secrets no Worker
npx wrangler secret put OWNER_USERNAME
npx wrangler secret put OWNER_PASSWORD
npx wrangler secret put GITHUB_PAT
npx wrangler secret put AGENT_SECRET  # ex: "test-secret-123"
```

### Etapa D: Deploy do Worker

```bash
npx wrangler deploy
# Anote a URL: https://mc-panel.SEU_USUARIO.workers.dev
```

### Etapa E: Configurar Codespaces

No GitHub UI, vá em Settings → Codespaces → New codespace. A máquina recomendada é `basicLinux32gb`.

**Secrets do Codespace (adicionar cada um):**

| Nome | Valor |
|------|-------|
| `WORKER_URL` | `https://mc-panel.SEU_USUARIO.workers.dev` |
| `AGENT_SECRET` | `test-secret-123` (deve ser igual ao do worker) |
| `PLAYIT_SECRET` | `SEU_SECRETO_PLAYIT` (para túnel) |

### Etapa F: playit.gg Tunnels

1. Baixe `playit-linux-amd64 v2.1.1` (sha256: `b7ec3d5894257881b47b0955f67c5e23961338c934e5fdbbabfe44ad9330eb09`)
2. No painel playit.gg, crie três tunnels:
   - **TCP:** `127.0.0.1:25565` (Java edition)
   - **UDP:** `127.0.0.1:19132` (Bedrock edition)
   - **UDP:** `127.0.0.1:24454` (voz do Simple Voice Chat — jogo "MC: Simple Voice Chat")
3. No painel mc-panel, vá em **Ajustes → Endereços** e cole os endereços gerados
4. Exemplo de endereços:
   - Java: `analyzing-skating.tun.ply.gg:25565`
   - Bedrock: `analyzing-blacks.tun.ply.gg:19132`
5. Endereço do túnel de voz: preencha a secret de Codespace `VOICE_HOST` com `host:porta` do túnel UDP 24454 (ou edite o default `DEFAULT_VOICE_HOST` em `scripts/bootstrap.py`). O bootstrap grava isso em `config/voicechat/voicechat-server.properties`.

### Etapa G: Primeiro Acesso

1. O Codespace vai iniciar automaticamente (`scripts/start.sh`)
2. O agente Python sobe na porta 8765
3. O painel web deve estar disponível em `https://8765-PROJETO.8765.CODESPACE_NAME.CODESPACE_APP.GITHUB.DEV`
4. Login: as credências definidas via `OWNER_USERNAME`/`OWNER_PASSWORD`

## 4. Arquivos Importantes

### scripts/bootstrap.py

Responsável por:
- Baixar launcher do Fabric (versão 26.4.1)
- Sincronizar mods com sha512 + `.disabled`/`.removed.json`/`.installed.json`
- Gerar `server.properties` com chaves seed/forçadas
- Aplicar patches de config (Geyser, Floodgate, EasyAuth, ServerCore, FastStats)
- Download playit.gg

### scripts/start.sh

Ponto de entrada do Codespace. Sobe:
- API HTTP do agente (porta 8765)
- Processo Minecraft (auto-start)
- Monitor de ciclo de vida (ocioso 5 min / sessão 4h / janela 15 min)
- Heartbeat + eventos para o Worker

### worker/src/lifecycle.js

Lógica sensível: máquina de estados do worker, timers (idle 5 min, sessão max 4h, janela 15 min), reconcile.

### worker/src/auth.js

Login/TOTP/sessões. Retorna **403** (não 401) para senha atual incorreta — evita logout forçado.

### web-panel/views/settings.js

Validações de campos:
- `view-distance` deve estar entre 3 e 32
- `pvp` deve ser true ou false
- Chaves desconhecidas são rejeitadas
- `discard` restaura valores originais
- `save` envia alterações e marca `restart_required`

### config/mods.lock.json

Single source of truth para 37 mods pinados. Lida com roles (otimização/biblioteca/outros), toggles e proteções de mods protegidos (ex: `fabric-api`).

## 5. Limites e Cotas

### Cota GitHub Codespaces

- **120 core-hours/month** (por conta)
- Em máquina `basicLinux32gb` (2 vCPU / 8 GB): ≈ 60 horas/month
- Uma sessão de 4 horas consome ≈ 4 core-hours
- **≈ 15 sessões de 4h por mês** antes de exceder cota

### Riscos de ToS

Hospedar servidor de jogo ativo em Codespaces pode violar os Termos de Serviço da GitHub. Use por sua conta e risco. Considere:

- Desligar quando não estiver em uso (idle 5 min → auto-shutdown)
- Monitorar o uso em `github.com/codespaces`
- Ter um plano de backup caso a conta seja restrita

### 37 mods vs 50 mods

Após testes em Fabric 26.4.1, mods `neruina`, `configurable`, `console-spam-fix-reborn` foram removidos por causarem crashes no boot. A configuração de **37 mods** (23 otimização + 8 bibliotecas + 6 outros) é o equilíbrio testado entre performance e estabilidade.

## 6. Solução de Problemas

### Problema: Painel mostra "servidor offline"

- Verifique se o Codespace está rodando
- Verifique se o agente está na porta 8765 (`ps aux | grep serverctl`)
- Verifique `WORKER_URL` no Codespace secrets
- Rode `/__reset` no preview server para resetar estado

### Problema: Erro 401 em /api/*

- Verifique se o cookie `mc_session` está presente
- Verifique se `X-Requested-With: mcpanel` header está sendo enviado (para mutações)
- Verifique `X-Agent-Secret` header para rotas `/internal/*`

### Problema: Ícone não aparece

- Certifique-se de enviar arquivo PNG (máx 512 KB)
- O painel recorta o centro e gera 64x64
- Ícone só aparece quando servidor está rodando

### Problema: Rate limit bloqueando login

- São 8 falhas por 15 minutos por IP
- Aguarde ou use IP diferente (via VPN/proxy)

---

*Documentação gerada automaticamente. Para dúvidas específicas, consultar o código fonte ou abrir issue no repositório.*