# Hospedagem 24/7 (opções)

Este projeto foi montado para rodar no **GitHub Codespaces** (plano free) e funciona bem para testes/jogar com amigos, mas **não é 24/7**:

- O Codespace desliga quando fica ocioso/por limites da sua cota.
- A porta do agente (8765) pode voltar a ficar privada após parar/retomar (o Worker já tenta republicar automaticamente).
- O armazenamento é do Codespace (faça backups pelo painel).

## Opção recomendada (grátis para começar): Oracle Cloud Free Tier (Always Free)
Boa para um servidor pequeno/médio 24/7.

1. Crie uma VM Ubuntu (Ampere A1 / ARM) com pelo menos 4 OCPU e 16 GB se disponível.
2. Abra portas no firewall da VM e na VCN:
   - TCP 25565 (Java)
   - UDP 19132 (Bedrock, se usar)
   - UDP 24454 (Simple Voice Chat, se usar)
   - TCP 8765 **somente** para o IP/serviço do painel (ou proteja com firewall/túnel). O agente exige X-Agent-Secret.
3. Instale Java 25+ e Python 3.
4. Clone o repo e configure:
   `ash
   git clone https://github.com/tenentecoronel777-sudo/mc-panel.git
   cd mc-panel
   export WORKER_URL="https://mc-panel.painel-minecraft.workers.dev"
   export AGENT_SECRET="<SEU_AGENT_SECRET>"
   export PLAYIT_SECRET="<SEU_PLAYIT_SECRET>"   # opcional (túneis playit)
   bash scripts/start.sh
   `
5. Coloque o agente como serviço systemd (reinicia no boot). Exemplo /etc/systemd/system/mc-panel-agent.service:
   `ini
   [Unit]
   Description=MC Panel Agent
   After=network.target

   [Service]
   Type=simple
   WorkingDirectory=/opt/mc-panel
   Environment=WORKER_URL=https://mc-panel.painel-minecraft.workers.dev
   Environment=AGENT_SECRET=...
   Environment=PLAYIT_SECRET=...
   ExecStart=/usr/bin/python3 scripts/serverctl.py
   Restart=always
   RestartSec=5
   User=ubuntu

   [Install]
   WantedBy=multi-user.target
   `
   Depois: sudo systemctl daemon-reload && sudo systemctl enable --now mc-panel-agent.
6. Exponha o agente com HTTPS (Caddy/Nginx) ou túnel. Para o jogo, mantenha o playit.gg.

## Opção simples (paga): VPS
Qualquer VPS (Hetzner, Contabo, etc.) com 4 vCPU / 8-16 GB RAM funciona bem para ~50 jogadores com os mods atuais.

## Opção "mantém no Codespace"
- Use o painel para ligar/desligar.
- Aceite que não é 24/7.
- O workflow keepalive ajuda só enquanto a sessão estiver ativa, mas não garante 24/7.

## Ajustes para ~50 jogadores
- max-players=50 já configurado.
- Heap Java automático (metade da RAM, mín 2G / máx 10G). Pode sobrescrever com MC_XMS/MC_XMX.
- iew-distance=8, simulation-distance=6 (bom equilíbrio). Reduza para 6/4 se houver lag.
- Para 50 jogadores reais, prefira VPS/Oracle com 8+ GB e CPU dedicada.
