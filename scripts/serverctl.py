#!/usr/bin/env python3
"""Ponto de entrada do agente/supervisor do servidor Minecraft.

Executado dentro do GitHub Codespace por scripts/start.sh. Sobe:
  * API HTTP do agente na porta 8765 (protegida por AGENT_SECRET);
  * processo do Minecraft (auto-start);
  * monitor de ciclo de vida (ocioso 5 min / sessão 4h / janela de entrada 5 min);
  * heartbeat + eventos para o Worker;
  * agente playit.gg (quando PLAYIT_SECRET está definido).
"""
from __future__ import annotations

import atexit
import os
import secrets
import signal
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from mcagent import core, web  # noqa: E402
from mcagent.core import log  # noqa: E402

PID_FILE = core.RUN_DIR / "agent.pid"
SECRET_FILE = core.RUN_DIR / "agent-secret.local"


def _cleanup_pid() -> None:
    try:
        if PID_FILE.exists() and PID_FILE.read_text(encoding="utf-8").strip() == str(os.getpid()):
            PID_FILE.unlink()
    except OSError:
        pass


def _graceful_shutdown(reason: str) -> None:
    log(f"encerrando agente ({reason})...")
    try:
        if core.SERVER.running() or core.SERVER.state() in ("starting", "running", "stopping"):
            core.SERVER.stop("codespace_stop", auto=False, wait_seconds=20.0)
    except Exception as exc:  # noqa: BLE001
        log(f"erro parando o servidor no shutdown: {exc}")
    try:
        core.PLAYIT.stop()
    except Exception:  # noqa: BLE001
        pass
    _cleanup_pid()
    os._exit(0)


def _autostart() -> None:
    time.sleep(1.5)
    if not core.AUTO_START:
        log("AUTO_START=0: servidor não será iniciado automaticamente")
        return
    try:
        if core.SERVER.running():
            return
        with core.SERVER.op_lock:
            if not core.SERVER.running():
                core.SERVER.start(actor="codespace")
    except Exception as exc:  # noqa: BLE001
        log(f"falha no auto-start do servidor: {exc}")


def main() -> int:
    core.RUN_DIR.mkdir(parents=True, exist_ok=True)
    core.LOG_DIR.mkdir(parents=True, exist_ok=True)
    core.SERVER_DIR.mkdir(parents=True, exist_ok=True)

    if not core.AGENT_SECRET:
        secret = secrets.token_urlsafe(24)
        core.AGENT_SECRET = secret
        try:
            SECRET_FILE.write_text(secret + "\n", encoding="utf-8")
            try:
                os.chmod(SECRET_FILE, 0o600)
            except OSError:
                pass
        except OSError:
            pass
        log("AVISO: AGENT_SECRET não definido. Gerado segredo local (run/agent-secret.local); "
            "o Worker não conseguirá autenticar até configurar o segredo do Codespace.")

    core.load_state()
    try:
        PID_FILE.write_text(str(os.getpid()), encoding="utf-8")
    except OSError:
        pass
    atexit.register(_cleanup_pid)

    def _on_signal(signum, _frame):
        threading.Thread(target=_graceful_shutdown, args=(f"sinal {signum}",), daemon=True).start()

    for sig in (getattr(signal, "SIGTERM", None), getattr(signal, "SIGINT", None)):
        if sig is not None:
            try:
                signal.signal(sig, _on_signal)
            except Exception:  # noqa: BLE001
                pass

    httpd = web.make_server("0.0.0.0", core.AGENT_PORT)
    log(f"agente {core.AGENT_VERSION} ouvindo em 0.0.0.0:{core.AGENT_PORT} "
        f"(codespace={core.CODESPACE_NAME or 'local'}, worker={'sim' if core.WORKER_URL else 'não'})")
    log(f"limites: ocioso={core.IDLE_SECONDS}s | sessão máx={core.MAX_SESSION_SECONDS}s | "
        f"janela de entrada={core.JOIN_WINDOW_SECONDS}s | auto_start={core.AUTO_START}")

    core.spawn(core.monitor_loop)
    core.spawn(core.heartbeat_loop)
    core.spawn(core.ensure_port_public)
    core.spawn(_autostart)
    core.spawn(core.safe_call, core.PLAYIT.start)

    try:
        httpd.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        _cleanup_pid()
    return 0


if __name__ == "__main__":
    sys.exit(main())
