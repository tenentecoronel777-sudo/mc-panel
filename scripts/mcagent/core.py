"""Núcleo do agente: estado, RCON, processo do Minecraft, ciclo de vida, playit e heartbeat."""
from __future__ import annotations

import collections
import json
import os
import re
import secrets
import shutil
import socket
import struct
import subprocess
import sys
import threading
import time
import traceback
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import bootstrap  # noqa: E402  (scripts/bootstrap.py)

ROOT = bootstrap.ROOT
SERVER_DIR = bootstrap.SERVER_DIR
LOG_DIR = ROOT / "logs"
RUN_DIR = ROOT / "run"
TOOLS_DIR = ROOT / ".tools"
BACKUP_DIR = SERVER_DIR / "backups"
MODS_DIR = SERVER_DIR / "mods"
STATE_FILE = RUN_DIR / "agent-state.json"
LAUNCHER_NAME = bootstrap.LAUNCHER_NAME
AGENT_VERSION = "1.0.0"

AGENT_PORT = int(os.environ.get("AGENT_PORT", "8765"))
AGENT_SECRET = os.environ.get("AGENT_SECRET", "").strip()
WORKER_URL = os.environ.get("WORKER_URL", "").strip().rstrip("/")
CODESPACE_NAME = os.environ.get("CODESPACE_NAME", "").strip()
FORWARD_DOMAIN = os.environ.get(
    "GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN", "app.github.dev"
).strip()
AGENT_URL = f"https://{CODESPACE_NAME}-{AGENT_PORT}.{FORWARD_DOMAIN}" if CODESPACE_NAME else ""

IDLE_SECONDS = int(os.environ.get("IDLE_SECONDS", "300"))
MAX_SESSION_SECONDS = int(os.environ.get("MAX_SESSION_SECONDS", "14400"))
JOIN_WINDOW_SECONDS = int(os.environ.get("JOIN_WINDOW_SECONDS", "300"))
AUTO_START = os.environ.get("AUTO_START", "1").strip() != "0"

LOG_LOCK = threading.Lock()


def now() -> float:
    return time.time()


def log(msg: str) -> None:
    line = time.strftime("[%Y-%m-%d %H:%M:%S] ") + str(msg)
    with LOG_LOCK:
        try:
            print(line, flush=True)
        except Exception:  # noqa: BLE001
            pass
        try:
            LOG_DIR.mkdir(parents=True, exist_ok=True)
            path = LOG_DIR / "agent.log"
            if path.exists() and path.stat().st_size > 5 * 1024 * 1024:
                os.replace(path, LOG_DIR / "agent.log.1")
            with path.open("a", encoding="utf-8") as f:
                f.write(line + "\n")
        except Exception:  # noqa: BLE001
            pass


def spawn(fn, *args, **kwargs) -> threading.Thread:
    t = threading.Thread(target=fn, args=args, kwargs=kwargs, daemon=True)
    t.start()
    return t


def safe_call(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except Exception as exc:  # noqa: BLE001
        log(f"erro em {getattr(fn, '__name__', fn)}: {exc}\n{traceback.format_exc(limit=3)}")
        return None


def http_post_json(url: str, payload: dict, headers: dict | None = None, timeout: float = 15):
    data = json.dumps(payload).encode("utf-8")
    hdrs = {
        "Content-Type": "application/json",
        "User-Agent": f"mc-panel-agent/{AGENT_VERSION}",
    }
    hdrs.update(headers or {})
    req = urllib.request.Request(url, data=data, method="POST", headers=hdrs)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = resp.read(131072)
        try:
            parsed = json.loads(body.decode("utf-8") or "{}")
        except Exception:  # noqa: BLE001
            parsed = {}
        return resp.status, parsed


def parse_properties(path: Path) -> dict:
    props: dict[str, str] = {}
    if not path.exists():
        return props
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        s = line.strip()
        if not s or s.startswith("#") or s.startswith("!") or "=" not in s:
            continue
        k, v = s.split("=", 1)
        props[k.strip()] = v.strip()
    return props


def atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8", newline="\n")
    os.replace(tmp, path)


# --------------------------------------------------------------------------- #
# Estado persistido
# --------------------------------------------------------------------------- #
STATE_LOCK = threading.RLock()


def default_state() -> dict:
    return {
        "server_state": "stopped",
        "boot_started_at": None,
        "server_ready_at": None,
        "session_started_at": None,
        "idle_since": None,
        "players": [],
        "max_players": 50,
        "tps": None,
        "mspt": None,
        "warnings_sent": [],
        "last_stop_reason": None,
        "last_error": None,
        "restart_required": False,
        "started_by": None,
        "last_event": None,
        "last_exit_code": None,
        "last_exit_at": None,
    }


STATE: dict = default_state()


def load_state() -> None:
    global STATE
    data = default_state()
    if STATE_FILE.exists():
        try:
            saved = json.loads(STATE_FILE.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                for k in data:
                    if k in saved and k not in (
                        "server_state", "boot_started_at", "server_ready_at", "session_started_at",
                        "idle_since", "players", "tps", "mspt", "warnings_sent",
                    ):
                        data[k] = saved[k]
        except Exception:  # noqa: BLE001
            pass
    data["server_state"] = "stopped"
    data["players"] = []
    STATE = data


def save_state_locked() -> None:
    try:
        RUN_DIR.mkdir(parents=True, exist_ok=True)
        tmp = STATE_FILE.with_name(STATE_FILE.name + ".tmp")
        tmp.write_text(json.dumps(STATE, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, STATE_FILE)
    except Exception as exc:  # noqa: BLE001
        log(f"falha ao salvar estado: {exc}")


def save_state() -> None:
    with STATE_LOCK:
        save_state_locked()


def mark_restart_required(value: bool = True) -> None:
    with STATE_LOCK:
        STATE["restart_required"] = bool(value)
        save_state_locked()


# --------------------------------------------------------------------------- #
# RCON
# --------------------------------------------------------------------------- #
class RconError(Exception):
    pass


def _rcon_pack(req_id: int, ptype: int, payload: str) -> bytes:
    data = payload.encode("utf-8")
    # Pacote RCON: tamanho (4) + request id (4) + tipo (4) + corpo + dois NUL.
    return struct.pack("<ii", len(data) + 10, req_id) + struct.pack("<i", ptype) + data + b"\x00\x00"


def _recv_exact(sock: socket.socket, n: int) -> bytes:
    chunks = []
    got = 0
    while got < n:
        part = sock.recv(n - got)
        if not part:
            raise RconError("conexão RCON encerrada")
        chunks.append(part)
        got += len(part)
    return b"".join(chunks)


def _recv_packet(sock: socket.socket, timeout: float) -> tuple[int, int, str]:
    sock.settimeout(timeout)
    (length,) = struct.unpack("<i", _recv_exact(sock, 4))
    if length < 10 or length > 2 * 1024 * 1024:
        raise RconError("pacote RCON inválido")
    data = _recv_exact(sock, length)
    req_id, ptype = struct.unpack("<ii", data[:8])
    return req_id, ptype, data[8:-2].decode("utf-8", errors="replace")


def rcon_command(command: str, timeout: float = 5.0) -> str:
    props = parse_properties(SERVER_DIR / "server.properties")
    port = int(props.get("rcon.port", "25575") or 25575)
    pw = props.get("rcon.password", "")
    if not pw:
        raise RconError("rcon.password ausente")
    with socket.create_connection(("127.0.0.1", port), timeout=timeout) as sock:
        sock.sendall(_rcon_pack(1, 3, pw))
        rid, _ptype, _payload = _recv_packet(sock, timeout)
        if rid == -1:
            raise RconError("autenticação RCON recusada")
        sock.sendall(_rcon_pack(2, 2, command))
        rid, _ptype, payload = _recv_packet(sock, timeout)
        # Alguns servidores enviam um pacote vazio extra antes da resposta real.
        if payload == "" and rid != 2:
            try:
                rid, _ptype, payload = _recv_packet(sock, timeout)
            except Exception:  # noqa: BLE001
                pass
        chunks = [payload]
        while len(payload.encode("utf-8")) >= 4096:
            _rid, _ptype, payload = _recv_packet(sock, timeout)
            chunks.append(payload)
        return "".join(chunks)


def parse_player_list(output: str):
    m = re.search(r"There are (\d+) of a max of (\d+) players online:?[ ]*(.*)", output or "", re.S)
    if not m:
        return None
    names = [n.strip() for n in m.group(3).replace("\n", " ").split(",") if n.strip()]
    return names, int(m.group(2))


# --------------------------------------------------------------------------- #
# Servidor Minecraft
# --------------------------------------------------------------------------- #
def jvm_args() -> list[str]:
    xms, xmx = bootstrap.default_heap_sizes()
    return [
        f"-Xms{xms}", f"-Xmx{xmx}",
        "-XX:+UseG1GC", "-XX:+ParallelRefProcEnabled", "-XX:MaxGCPauseMillis=200",
        "-XX:+UnlockExperimentalVMOptions", "-XX:+DisableExplicitGC", "-XX:+AlwaysPreTouch",
        "-XX:G1NewSizePercent=30", "-XX:G1MaxNewSizePercent=40", "-XX:G1HeapRegionSize=8M",
        "-XX:G1ReservePercent=20", "-XX:G1HeapWastePercent=5", "-XX:G1MixedGCCountTarget=4",
        "-XX:InitiatingHeapOccupancyPercent=15", "-XX:G1MixedGCLiveThresholdPercent=90",
        "-XX:G1RSetUpdatingPauseTimePercent=5", "-XX:SurvivorRatio=32",
        "-XX:+PerfDisableSharedMem", "-XX:MaxTenuringThreshold=1",
        "-Dusing.aikars.flags=https://mcflags.emc.gs", "-Daikars.new.flags=true",
        "-Dfile.encoding=UTF-8", "-Duser.language=en", "-Duser.country=US",
        "-Dterminal.jline=false", "-Dterminal.ansi=true",
    ]


class MinecraftServer:
    def __init__(self) -> None:
        self.proc: subprocess.Popen | None = None
        self.op_lock = threading.RLock()
        self.io_lock = threading.Lock()
        self.log_lock = threading.Lock()
        self.logs: collections.deque[str] = collections.deque(maxlen=2000)
        self._reader: threading.Thread | None = None
        self._stop_info: tuple[str, bool] | None = None
        self._last_tick_query = 0.0

    def state(self) -> str:
        return STATE["server_state"]

    def running(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def rcon(self, command: str, timeout: float = 5.0) -> str:
        return rcon_command(command, timeout=timeout)

    def say(self, message: str) -> None:
        try:
            self.rcon("say " + message, timeout=3.0)
        except Exception:  # noqa: BLE001
            pass

    def send_command(self, command: str) -> str:
        try:
            return rcon_command(command, timeout=8.0)
        except Exception as exc:  # noqa: BLE001
            proc = self.proc
            if proc is not None and proc.poll() is None and proc.stdin is not None:
                with self.io_lock:
                    proc.stdin.write((command + "\n").encode("utf-8"))
                    proc.stdin.flush()
                log(f"RCON falhou ({exc}); comando enviado via stdin: {command}")
                return ""
            raise

    def _on_ready(self) -> None:
        with STATE_LOCK:
            STATE["server_state"] = "running"
            STATE["server_ready_at"] = now()
            STATE["session_started_at"] = None
            STATE["idle_since"] = None
            STATE["warnings_sent"] = []
            STATE["tps"] = None
            STATE["mspt"] = None
            save_state_locked()
        log("servidor pronto: mundo carregado (Done)")

    def _on_exit(self, proc: subprocess.Popen, code) -> None:
        with STATE_LOCK:
            if self.proc is not proc:
                return
            self.proc = None
            info = self._stop_info
            self._stop_info = None
            if info is not None:
                reason, auto = info
            else:
                reason, auto = "crash", True
            if reason == "crash":
                STATE["last_error"] = f"O servidor encerrou inesperadamente (código {code}). Veja o Console."
            STATE["server_state"] = "stopped"
            STATE["idle_since"] = None
            STATE["last_stop_reason"] = reason
            STATE["players"] = []
            STATE["tps"] = None
            STATE["mspt"] = None
            STATE["last_exit_code"] = code
            STATE["last_exit_at"] = now()
            ev = {
                "id": secrets.token_hex(8),
                "type": "server_stopped",
                "reason": reason,
                "auto": bool(auto),
                "at": int(time.time()),
                "detail": STATE.get("last_error") if reason == "crash" else None,
            }
            STATE["last_event"] = ev
            save_state_locked()
        log(f"servidor parado: motivo={reason} auto={auto} codigo={code}")
        if WORKER_URL:
            spawn(report_event, ev)

    def _reader_loop(self, proc: subprocess.Popen) -> None:
        try:
            LOG_DIR.mkdir(parents=True, exist_ok=True)
        except Exception:  # noqa: BLE001
            pass
        try:
            with (LOG_DIR / "minecraft.log").open("a", encoding="utf-8", errors="replace") as lf:
                if proc.stdout is not None:
                    for raw in proc.stdout:
                        line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
                        with self.log_lock:
                            self.logs.append(line)
                        try:
                            lf.write(line + "\n")
                            lf.flush()
                        except Exception:  # noqa: BLE001
                            pass
                        if "Done (" in line and "For help" in line:
                            self._on_ready()
        except Exception as exc:  # noqa: BLE001
            log(f"erro lendo saída do servidor: {exc}")
        finally:
            try:
                code = proc.wait(timeout=20)
            except Exception:  # noqa: BLE001
                code = None
            self._on_exit(proc, code)

    def start(self, actor: str = "painel"):
        with self.op_lock:
            if self.running():
                return False, "already_running"
            if not (SERVER_DIR / LAUNCHER_NAME).exists():
                raise RuntimeError("Servidor não instalado. Rode scripts/bootstrap.py primeiro.")
            java = bootstrap.find_java()
            cmd = [java, *jvm_args(), "-jar", LAUNCHER_NAME, "--nogui"]
            with STATE_LOCK:
                if self.proc is not None and self.proc.poll() is None:
                    return False, "already_running"
                STATE.update({
                    "server_state": "starting",
                    "boot_started_at": now(),
                    "server_ready_at": None,
                    "session_started_at": None,
                    "idle_since": None,
                    "players": [],
                    "tps": None,
                    "mspt": None,
                    "warnings_sent": [],
                    "last_stop_reason": None,
                    "last_error": None,
                    "restart_required": False,
                    "started_by": actor,
                })
                self._stop_info = None
                save_state_locked()
            env = dict(os.environ)
            env.pop("JAVA_TOOL_OPTIONS", None)
            LOG_DIR.mkdir(parents=True, exist_ok=True)
            with (LOG_DIR / "minecraft.log").open("ab") as lf:
                lf.write(f"\n===== Iniciando servidor ({time.strftime('%Y-%m-%d %H:%M:%S')}) =====\n".encode())
            proc = subprocess.Popen(
                cmd, cwd=str(SERVER_DIR), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT, bufsize=0, start_new_session=(os.name != "nt"), env=env,
            )
            self.proc = proc
            self._stop_info = None
            with STATE_LOCK:
                STATE["server_state"] = "starting"
                save_state_locked()
            self._reader = threading.Thread(target=self._reader_loop, args=(proc,), daemon=True, name="mc-reader")
            self._reader.start()
            log(f"servidor iniciando (pid {proc.pid}, por {actor})")
            return True, "starting"

    def stop(self, reason: str = "manual", auto: bool = False, wait_seconds: float = 90.0) -> bool:
        with self.op_lock:
            proc = self.proc
            if proc is None:
                if reason == "manual" and STATE["server_state"] != "stopped":
                    with STATE_LOCK:
                        STATE["server_state"] = "stopped"
                        save_state_locked()
                return True
            if proc.poll() is not None:
                try:
                    proc.wait(timeout=5)
                except Exception:  # noqa: BLE001
                    pass
                return True
            with STATE_LOCK:
                if self._stop_info is None:
                    self._stop_info = (reason, bool(auto))
                STATE["server_state"] = "stopping"
                save_state_locked()
            log(f"parando servidor (motivo={reason}, auto={auto})")
            sent = False
            try:
                self.rcon("save-all flush", timeout=15.0)
                self.rcon("stop", timeout=5.0)
                sent = True
            except Exception:  # noqa: BLE001
                sent = False
            if not sent:
                try:
                    if proc.stdin is not None:
                        with self.io_lock:
                            proc.stdin.write(b"stop\n")
                            proc.stdin.flush()
                except Exception:  # noqa: BLE001
                    pass
            try:
                proc.wait(timeout=wait_seconds)
            except subprocess.TimeoutExpired:
                log("servidor demorou para parar; enviando SIGTERM")
                try:
                    proc.terminate()
                except Exception:  # noqa: BLE001
                    pass
                try:
                    proc.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    log("servidor não respondeu ao SIGTERM; enviando SIGKILL")
                    try:
                        proc.kill()
                    except Exception:  # noqa: BLE001
                        pass
                    try:
                        proc.wait(timeout=10)
                    except Exception:  # noqa: BLE001
                        pass
            if self._reader is not None:
                self._reader.join(timeout=10)
            if self.proc is proc:
                self._on_exit(proc, proc.poll())
            return True


SERVER = MinecraftServer()


# --------------------------------------------------------------------------- #
# Ciclo de vida (timers)
# --------------------------------------------------------------------------- #
def refresh_live() -> None:
    if SERVER.state() != "running":
        return
    try:
        out = rcon_command("list", timeout=3.0)
    except Exception:  # noqa: BLE001
        return
    parsed = parse_player_list(out)
    if parsed is None:
        return
    names, max_players = parsed
    with STATE_LOCK:
        changed = STATE.get("players") != names or STATE.get("max_players") != max_players
        STATE["players"] = names
        STATE["max_players"] = max_players
        if changed:
            save_state_locked()
    if now() - SERVER._last_tick_query >= 5.0:
        SERVER._last_tick_query = now()
        try:
            tq = rcon_command("tick query", timeout=3.0)
            mt = re.search(r"([\d.]+)\s*TPS", tq)
            mm = re.search(r"([\d.]+)\s*MSPT", tq) or re.search(r"([\d.]+)\s*ms", tq)
            with STATE_LOCK:
                if mt:
                    STATE["tps"] = float(mt.group(1))
                if mm:
                    STATE["mspt"] = float(mm.group(1))
                save_state_locked()
        except Exception:  # noqa: BLE001
            pass


def evaluate_timers() -> None:
    if SERVER.state() != "running" or not STATE.get("server_ready_at"):
        return
    t = now()
    players = list(STATE.get("players") or [])
    if players:
        with STATE_LOCK:
            if STATE.get("session_started_at") is None:
                STATE["session_started_at"] = t
                STATE["warnings_sent"] = []
                STATE["idle_since"] = None
                save_state_locked()
                log(f"sessão iniciada com {len(players)} jogador(es)")
            if STATE.get("idle_since") is not None:
                STATE["idle_since"] = None
                save_state_locked()
            started = STATE["session_started_at"]
            remaining = MAX_SESSION_SECONDS - (t - started)
            warn = list(STATE.get("warnings_sent") or [])
            send_msgs = []
            if remaining <= 300 and "5m" not in warn:
                warn.append("5m")
                send_msgs.append("[Painel] O servidor sera reiniciado em 5 minutos para renovar a sessao.")
            if remaining <= 60 and "1m" not in warn:
                warn.append("1m")
                send_msgs.append("[Painel] O servidor sera reiniciado em 1 minuto para renovar a sessao.")
            if send_msgs:
                STATE["warnings_sent"] = warn
                save_state_locked()
        for msg in send_msgs:
            SERVER.say(msg)
        if remaining <= 0:
            log("limite de 4h de sessão atingido; parando o servidor")
            SERVER.stop("max_session", auto=True)
        return
    with STATE_LOCK:
        session_started = STATE.get("session_started_at")
        if session_started is None:
            ready = STATE.get("server_ready_at") or t
            expired = (t - ready) >= JOIN_WINDOW_SECONDS
        else:
            if STATE.get("idle_since") is None:
                STATE["idle_since"] = t
                save_state_locked()
            expired = (t - STATE["idle_since"]) >= IDLE_SECONDS
            ready = None
    if not expired:
        return
    if session_started is None:
        log("ninguém entrou dentro da janela de 5 minutos; parando o servidor")
        SERVER.stop("join_window", auto=True)
    else:
        log("servidor ocioso por 5 minutos sem jogadores; parando")
        SERVER.stop("idle", auto=True)


def monitor_loop() -> None:
    while True:
        time.sleep(3.0)
        try:
            refresh_live()
            evaluate_timers()
        except Exception as exc:  # noqa: BLE001
            log(f"erro no monitor: {exc}")


# --------------------------------------------------------------------------- #
# Status / eventos / heartbeat
# --------------------------------------------------------------------------- #
def agent_status() -> dict:
    with STATE_LOCK:
        st = dict(STATE)
        players = list(st.get("players") or [])
    t = now()
    ready = st.get("server_ready_at")
    started = st.get("session_started_at")
    idle = st.get("idle_since")
    timers = {"join_remaining": None, "idle_remaining": None, "session_remaining": None}
    if st.get("server_state") == "running" and ready:
        if players:
            if started is not None:
                timers["session_remaining"] = max(0, int(MAX_SESSION_SECONDS - (t - started)))
        elif started is None:
            timers["join_remaining"] = max(0, int(JOIN_WINDOW_SECONDS - (t - ready)))
        elif idle is not None:
            timers["idle_remaining"] = max(0, int(IDLE_SECONDS - (t - idle)))
    uptime = 0
    if st.get("boot_started_at") and st.get("server_state") in ("starting", "running", "stopping"):
        uptime = max(0, int(t - st["boot_started_at"]))
    return {
        "server_state": st.get("server_state", "stopped"),
        "players": players,
        "players_count": len(players),
        "max_players": st.get("max_players") or 50,
        "tps": st.get("tps"),
        "mspt": st.get("mspt"),
        "uptime_seconds": uptime,
        "boot_started_at": st.get("boot_started_at"),
        "server_ready_at": ready,
        "session_started_at": started,
        "idle_since": idle,
        "timers": timers,
        "last_stop_reason": st.get("last_stop_reason"),
        "last_error": st.get("last_error"),
        "restart_required": bool(st.get("restart_required")),
        "started_by": st.get("started_by"),
        "last_event": st.get("last_event"),
        "limits": {
            "idle_seconds": IDLE_SECONDS,
            "max_session_seconds": MAX_SESSION_SECONDS,
            "join_window_seconds": JOIN_WINDOW_SECONDS,
        },
        "configs_ready": (SERVER_DIR / LAUNCHER_NAME).exists(),
    }


def report_event(ev: dict) -> None:
    if not WORKER_URL:
        return
    payload = {"event": ev, "codespace_name": CODESPACE_NAME or None, "agent_url": AGENT_URL or None}
    for delay in (1.0, 4.0, 10.0):
        try:
            status, _ = http_post_json(
                f"{WORKER_URL}/internal/event", payload,
                {"X-Agent-Secret": AGENT_SECRET}, timeout=10.0,
            )
            if 200 <= status < 300:
                return
        except Exception:  # noqa: BLE001
            pass
        time.sleep(delay)


def build_heartbeat() -> dict:
    s = agent_status()
    return {
        "codespace_name": CODESPACE_NAME or None,
        "agent_url": AGENT_URL or None,
        "agent_port": AGENT_PORT,
        "agent_version": AGENT_VERSION,
        "server": {
            "server_state": s["server_state"],
            "players_count": s["players_count"],
            "players": s["players"][:40],
            "max_players": s["max_players"],
            "tps": s["tps"],
            "mspt": s["mspt"],
            "uptime_seconds": s["uptime_seconds"],
            "timers": s["timers"],
            "last_stop_reason": s["last_stop_reason"],
            "restart_required": s["restart_required"],
        },
        "last_event": s["last_event"],
    }


LAST_CMD_ID: str = ""


def heartbeat_loop() -> None:
    global LAST_CMD_ID
    if not WORKER_URL:
        log("WORKER_URL não definido: heartbeat desativado (o painel não conseguirá falar com este agente)")
        return
    warned = False
    while True:
        try:
            payload = build_heartbeat()
            payload["last_cmd_id"] = LAST_CMD_ID or None
            status, body = http_post_json(
                f"{WORKER_URL}/internal/heartbeat", payload,
                {"X-Agent-Secret": AGENT_SECRET}, timeout=12.0,
            )
            if status >= 400 and not warned:
                log(f"heartbeat rejeitado pelo Worker (HTTP {status}); confira AGENT_SECRET")
                warned = True
            elif status < 400:
                warned = False
                # Processa comando pendente do Worker (phone home pattern).
                # http_post_json já devolve o JSON decodificado (dict); aceita str por segurança.
                try:
                    data = body if isinstance(body, dict) else json.loads(body or "{}")
                    cmd = data.get("command")
                    cmd_id = str(data.get("cmd_id") or "")
                    if cmd and (not cmd_id or cmd_id != LAST_CMD_ID):
                        if cmd_id:
                            LAST_CMD_ID = cmd_id
                        cmd_payload = data.get("payload") or {}
                        log(f"comando recebido do Worker: {cmd} (id={cmd_id or 'sem-id'}) payload={cmd_payload}")
                        # Executa em thread separada para não bloquear o heartbeat
                        threading.Thread(
                            target=process_worker_command, args=(cmd, cmd_payload), daemon=True,
                        ).start()
                except Exception as exc:  # noqa: BLE001
                    log(f"falha ao processar comando do Worker: {exc}")
        except Exception as exc:  # noqa: BLE001
            if not warned:
                log(f"falha no heartbeat: {exc}")
                warned = True
        time.sleep(20.0)


def process_worker_command(cmd: str, payload: dict) -> None:
    """Executa um comando recebido do Worker via heartbeat (phone home)."""
    try:
        if cmd == "start":
            ok, msg = SERVER.start(actor="painel")
            log(f"start via phone-home: ok={ok} msg={msg}")
        elif cmd == "stop":
            SERVER.stop(reason="manual", auto=False, wait_seconds=60.0)
            log("stop via phone-home: executado")
        elif cmd == "restart":
            SERVER.stop(reason="restart", auto=False, wait_seconds=60.0)
            time.sleep(1)
            SERVER.start(actor="painel")
            log("restart via phone-home: executado")
        else:
            log(f"comando desconhecido do Worker: {cmd}")
    except Exception as exc:  # noqa: BLE001
        log(f"erro executando comando '{cmd}' do Worker: {exc}")


# --------------------------------------------------------------------------- #
# Playit.gg
# --------------------------------------------------------------------------- #
class PlayitManager:
    def __init__(self) -> None:
        self.proc: subprocess.Popen | None = None
        self.lock = threading.Lock()
        self.log_path = LOG_DIR / "playit.log"
        self.bin = TOOLS_DIR / "playitd"
        self.secret = os.environ.get("PLAYIT_SECRET", "").strip()

    def start(self) -> None:
        with self.lock:
            if self.proc is not None and self.proc.poll() is None:
                return
            if not self.secret:
                log("playit: PLAYIT_SECRET não configurado; túnel desativado")
                return
            if os.name == "nt" or not self.bin.exists():
                log("playit: binário .tools/playitd ausente; túnel desativado")
                return
            LOG_DIR.mkdir(parents=True, exist_ok=True)
            RUN_DIR.mkdir(parents=True, exist_ok=True)
            # O socket IPC padrão do playitd fica em diretório que não existe
            # nos Codespaces; usar um caminho explícito dentro de run/.
            sock = RUN_DIR / "playitd.sock"
            try:
                if sock.exists():
                    sock.unlink()
            except OSError:
                pass
            with self.log_path.open("ab") as lf:
                lf.write(f"\n===== playit iniciado ({time.strftime('%Y-%m-%d %H:%M:%S')}) =====\n".encode())
            f = self.log_path.open("ab")
            proc = subprocess.Popen(
                [str(self.bin), f"--secret={self.secret}", "--socket-path", str(sock)],
                stdout=f, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                cwd=str(ROOT), start_new_session=True,
            )
            f.close()
            self.proc = proc
            log(f"playit iniciado (pid {proc.pid})")
            spawn(self._watch, proc)

    def _watch(self, proc: subprocess.Popen) -> None:
        try:
            code = proc.wait()
        except Exception:  # noqa: BLE001
            code = None
        with self.lock:
            if self.proc is proc:
                self.proc = None
        log(f"playit encerrado (código {code})")

    def stop(self) -> None:
        with self.lock:
            proc = self.proc
            self.proc = None
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=10)
            except Exception:  # noqa: BLE001
                try:
                    proc.kill()
                except Exception:  # noqa: BLE001
                    pass

    def restart(self) -> None:
        self.stop()
        time.sleep(0.5)
        self.start()

    def status(self) -> dict:
        with self.lock:
            running = self.proc is not None and self.proc.poll() is None
            pid = self.proc.pid if running and self.proc is not None else None
        tail: list[str] = []
        try:
            if self.log_path.exists():
                with self.log_path.open("r", encoding="utf-8", errors="replace") as f:
                    tail = list(collections.deque((l.rstrip("\n") for l in f), maxlen=25))
        except Exception:  # noqa: BLE001
            pass
        return {
            "configured": bool(self.secret),
            "binary": self.bin.exists(),
            "running": running,
            "pid": pid,
            "tail": tail,
        }


PLAYIT = PlayitManager()
