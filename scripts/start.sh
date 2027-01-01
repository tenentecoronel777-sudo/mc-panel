#!/usr/bin/env bash
# Executado pelo GitHub Codespaces no postStartCommand.
# Idempotente: garante o bootstrap, sobe o agente se ainda não estiver rodando e sai.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
mkdir -p logs run
export PATH="$HOME/.local/bin:$PATH"

# URL do Worker (painel Cloudflare) para o agente fazer heartbeat (phone home)
export WORKER_URL="${WORKER_URL:-https://mc-panel.painel-minecraft.workers.dev}"

# Segredo compartilhado Worker ↔ Agente (deve bater com o secret do wrangler)
export AGENT_SECRET="${AGENT_SECRET:-trm1ki3vz0a8y9w6fsp74xluodbjh25encqg}"

# Segredo do agente playit.gg (túneis Java/Bedrock/Voz)
export PLAYIT_SECRET="${PLAYIT_SECRET:-e673373407c971ecc6e9f362521b4211569d09723e8d4ffc40f1872b954db4d4}"

# O túnel do agente (porta 8765) não é mais necessário: o agente chama o Worker via heartbeat.
echo "[start] Agente usará phone-home via WORKER_URL=$WORKER_URL."

# Mantém o Codespace na última versão publicada no GitHub.
# O painel (Worker) é publicado à parte; este checkout precisa acompanhar o repositório,
# senão o bootstrap usaria mods.lock/configs antigos após novos deploys.
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  if timeout 45 git fetch --quiet origin main 2>>logs/agent.out; then
    if ! git reset --hard --quiet origin/main 2>>logs/agent.out; then
      echo "[start] aviso: falha ao aplicar origin/main; seguindo com a versão local." >&2
    fi
  else
    echo "[start] aviso: não foi possível buscar atualizações no GitHub; seguindo com a versão local." >&2
  fi
fi

PY="python3"
if ! command -v python3 >/dev/null 2>&1; then
  PY="python"
fi

if [[ "${1:-}" != "--skip-bootstrap" ]]; then
  "$PY" scripts/bootstrap.py
  if [[ "${1:-}" == "--bootstrap-only" ]]; then
    exit 0
  fi
fi

if [[ -f run/agent.pid ]]; then
  OLD_PID="$(cat run/agent.pid 2>/dev/null || true)"
  if [[ -n "$OLD_PID" ]] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "[start] Agente já está rodando (PID $OLD_PID)."
    exit 0
  fi
fi

echo "[start] Subindo o agente do painel..."
if command -v setsid >/dev/null 2>&1; then
  setsid nohup "$PY" scripts/serverctl.py >> logs/agent.out 2>&1 < /dev/null &
else
  nohup "$PY" scripts/serverctl.py >> logs/agent.out 2>&1 < /dev/null &
fi

PORT="${AGENT_PORT:-8765}"
for _ in $(seq 1 25); do
  sleep 1
  if curl -fsS "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
    echo "[start] Agente online na porta ${PORT}."
    exit 0
  fi
done

echo "[start] O agente não respondeu em 25s. Veja logs/agent.out e logs/agent.log." >&2
exit 1
