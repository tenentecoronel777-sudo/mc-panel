# mc-panel — Painel de Controle Minecraft

**Aviso importante:** Este é um projeto em desenvolvimento. O deploy completo requer credenciais (Cloudflare, GitHub, Playit.gg) que não estão disponíveis neste ambiente. O código está pronto para fork e deploy próprio.

## Visão Geral

O `mc-panel` é um painel web completo para administração de servidores Minecraft com suporte a:

- **Java + Bedrock crossplay** (contas oficiais e cracked via Geyser/Floodgate/EasyAuth)
- **Painel proprietário** com login owner, controle de servidor, console, mods, arquivos, backups
- **Otimização extrema** com 43 mods configurados (25 de otimização, voz Java+Bedrock, skins)
- **Modos de operação**: idle 5 min → auto-shutdown, sessão máxima 4h → restart + janela de 15 min
- **Execução em GitHub Codespaces** com agente Python + Node preview server

## Arquitetura

```text
┌─────────────────────────────────────────────────────────────────┐
│                   GitHub Codespace                              │
│  ┌─────────────────┐  ┌─────────────────────┐  ┌────────────┐ │
│  │  Agente Python  │  │  Server (Fabric)    │  │  Node API  │ │
│  │  (scripts/)     │  │  (server/)          │  │  (preview) │ │
│  └───────┬─────────┘  └───────┬─────────────┘  └──────┬─────┘ │
│          │                     │                      │        │
│  ┌───────▼─────────┐  ┌────────▼─────────────┐  ┌──────▼─────┐ │
│  │ Worker Cloudflare│  │  Portas forward 8765   │  │ Preview UI │ │
│  │  (Node/Workers)  │  │  (AGENT_PORT)          │  │ (port 8787)│ │
│  └─────────────────┘  └─────────────────────┘  └────────────┘ │
└─────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────┐
│                   Externo (Internet)                           │
│  ┌───────────────────────┐  ┌───────────────────────┐          │
│  │ playit.gg tunnels     │  │  Cloudflare Worker     │          │
│  │ TCP 127.0.0.1:25565   │  │  D1 Database + Static    │          │
│  │ UDP 127.0.0.1:19132   │  │  Assets from web-panel   │          │
│  └───────────────────────┘  └───────────────────────┘          │
└─────────────────────────────────────────────────────────────────┘
```

## Requisitos para Deploy

### 1. Fork do repositório

```bash
git fork https://github.com/seu-usuario/mc-panel
git clone SEU_FORK
cd mc-panel
```

### 2. Variáveis de ambiente obrigatórias

**Worker (Cloudflare):**

```toml
# worker/wrangler.toml
GITHUB_OWNER = "SEU_USUARIO_GITHUB"
GITHUB_REPO = "mc-panel"
CODESPACE_MACHINE = "basicLinux32gb"
CODESPACE_IDLE_MINUTES = 240
AGENT_PORT = 8765
GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN = "app.github.dev"
PANEL_TITLE = "Painel do Servidor"
IDLE_SECONDS = 300
MAX_SESSION_SECONDS = 14400
JOIN_WINDOW_SECONDS = 900
```

**Secrets no Worker (via `npx wrangler secret put NOME`):**

- `OWNER_USERNAME` — username de login
- `OWNER_PASSWORD` — password (seed, gerado uma vez)
- `GITHUB_PAT` — token para Codespace auto-start
- `AGENT_SECRET` — senha secreta do agente (ex: `test-secret-123`)

**Codespaces secrets (GitHub UI → Codespace → Settings → Secrets e variáveis de ambiente):**

- `WORKER_URL` — URL do worker (ex: `https://mc-panel.SEU_USUARIO.workers.dev`)
- `AGENT_SECRET` — deve ser igual ao do worker
- `PLAYIT_SECRET` — secreto playit.gg (para túnel)

### 3. Criar D1 banco de dados

```bash
npx wrangler d1 create mc-panel
# Copiar o database_id para worker/wrangler.toml
```

### 4. Deploy do Worker

```bash
npx wrangler deploy
```

### 5. Configurar playit.gg

1. Baixe `playit-linux-amd64 v2.1.1`
2. No painel playit.gg, crie tunnels:
   - TCP: `127.0.0.1:25565`
   - UDP: `127.0.0.1:19132`
3. Cole os endereços gerados em **Ajustes → Endereços** no painel

### 6. Criar Codespace

- Use a `.devcontainer/devcontainer.json` incluida
- A máquina `basicLinux32gb` custa ~2 vCPU / 8 GB
- **Aviso de cota:** GitHub Codespaces tem 120 core-hours/month ≈ 60h em 2 cores ≈ 15 sessões de 4h
- Risco de violação dos ToS da GitHub ao hospedar servidor de jogo

## Funcionalidades do Painel

### Login e Segurança

- Login owner (username/password) com PBKDF2-SHA256 100k rounds
- Rate limit: 8 falhas/15 min por IP
- CSRF: header `X-Requested-With: mcpanel` + cheque de Origin
- TOTP opcional (configure via D1)
- Sessão `mc_session` HttpOnly Secure SameSite=Lax, válida 30 dias

### Controle do Servidor

- **Start/Stop/Restart** com confirmação modal
- **Console live** com histórico de setas (ArrowUp/ArrowDown)
- **Chat** para enviar mensagens ao servidor
- **Tempo até idle** (5 min → auto-shutdown)
- **Sessão máxima** (4h → restart + janela de 15 min para juntar)

### Mods (43 módulos)

| Role | Qtd | Exemplos |
|------|-----|----------|
| Otimização | 25 | Lithium, FerriteCore, C2ME, VMP, Krypton, ServerCore, TT20 |
| Bibliotecas | 8 | Fabric API, Fabric Language Kotlin, TxniLib, etc. |
| Outros | 10 | Chunky, Debugify, Geyser, Floodgate, EasyAuth, SkinRestorer, Simple Voice Chat, Bedrock Simple Voice, CrashExploitFixer |

**Voz e skins (Java + Bedrock):**
- **Simple Voice Chat** (Java): UDP 24454 via túnel playit.gg dedicado (`voice_host` configurado no bootstrap).
- **Bedrock Simple Voice**: jogadores Bedrock usam `/voice` no navegador/Android via relay gerenciado (sem porta extra).
- **SkinRestorer**: `/skin` para todos os jogadores (cracked/offline inclusive); skins Bedrock seguem via Geyser/Floodgate.

**Por que não 50 mods?** Após testes em Fabric 26.4.1, alguns mods causavam crashes no boot (`neruina`, `configurable`, `console-spam-fix-reborn` foram removidos). A configuração de 43 mods é o equilíbrio entre otimização e estabilidade comprovado.

### Server Properties (editáveis pelo painel)

- MOTD, difficulty, gamemode, max-players, pvp, hardcore
- view-distance (3–32), simulation-distance
- online-mode=true, enforce-secure-profile=false
- rcon.port=25575, server-ip=127.0.0.1
- allow-nether, spawn-monsters, spawn-animals, etc.

### Ícone do Servidor e MOTD

- Upload de ícone PNG (resized para 64x64 envia ao `/api/icon`)
- Preview em tempo real no painel
- MOTD/servidor name editável em Ajustes do servidor
- Painel title configurável (máx 40 chars) via `/api/panel-settings`

### Backups

- Criar zip com label "world" (outros labels rejeitados)
- Restaurar (confirma + backup pré-restore)
- Excluir com confirmação

### Configurações Avançadas

- Painel title (exposto via `/api/me` e `/api/status` `panel.title`)
- Endereços Java/Bedrock
- Difficulty, view-distance, etc.

## Desenvolvimento Local

### Preview Server (port 8787)

```bash
& "$env:TEMP\opencode\node\node.exe" "$env:TEMP\opencode\preview-server.mjs" "C:\Users\Santhiago\Documents\Projeto Padrão\web-panel" "C:\Users\Santhiago\Documents\Projeto Padrão\config\mods.lock.json" 8787
```

Acesse: `http://127.0.0.1:8787`
- Login: `admin` / `teste1234`
- Estado: mock/fresh a cada `/__reset`

### Testes de API (agente port 8799)

O agente Python já foi testado e confirma:

- `GET /status` → estado do servidor, players, timers
- `POST /settings` com `view-distance=99` → 400 "view-distance deve estar entre 3 e 32"
- `POST /settings` com dado inválido → 400 errors apropriados
- `POST /settings` com dados válidos → 200, `restart_required: true`
- Leitura de `server.properties` → rcon.password mascarada `***`
- Escrita em `server.properties` → 403 protegido
- Escrita em `config/` → 200 OK

## Limites Importantes

1. **Cota GitHub Codespaces:** 120 core-hours/month ≈ 60h em 2 cores ≈ 15 sessões de 4h
2. **ToS da GitHub:** Hospedar servidor de jogo em Codespaces pode violar termos de serviço
3. **Credenciais necessárias:** Cloudflare, GitHub PAT, playit.gg secret — sem estas, o deploy não funciona
4. **43 mods (não 50):** Estabilidade testada em Fabric 26.4.1; mods removidos causavam crashes no boot

## Próximos Passos Após Fork

1. `npx wrangler d1 create mc-panel` → copiar `database_id`
2. `npx wrangler secret put OWNER_USERNAME OWNER_PASSWORD GITHUB_PAT AGENT_SECRET`
3. Preencher `worker/wrangler.toml` com valores reais
4. `npx wrangler deploy`
5. Configurar secrets do Codespace: `WORKER_URL`, `AGENT_SECRET`, `PLAYIT_SECRET`
6. Criar Codespace e acessar `https://8765-PROJETO.8765 CODESPACE_NAME.CODESPACE_APP.GITHUB.DEV`
7. Nos primeiros logs, o agente auto-inicia o servidor Minecraft

---

*Projeto criado com ❤️ para crossplay Java/Bedrock otimizado. Reportar issues no repositório oficial.*