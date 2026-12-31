"""Servidor HTTP do agente (porta 8765), protegido por X-Agent-Secret."""
from __future__ import annotations

import hmac
import json
import os
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from . import core, files_api, mods_api
from .core import AGENT_PORT, SERVER, log
from .errors import ApiError

MAX_BODY = 32 * 1024 * 1024


class Raw:
    def __init__(self, data: bytes | None = None, content_type: str = "application/octet-stream",
                 status: int = 200, file_path=None):
        self.data = data
        self.content_type = content_type
        self.status = status
        self.file_path = file_path


def q1(qs: dict, key: str, default=None):
    vals = qs.get(key)
    return vals[0] if vals else default


def parse_json_body(body: bytes, allow_empty: bool = True) -> dict:
    if not body:
        if allow_empty:
            return {}
        raise ApiError(400, "Corpo JSON obrigatório")
    try:
        data = json.loads(body.decode("utf-8"))
    except Exception:  # noqa: BLE001
        raise ApiError(400, "JSON inválido")
    if not isinstance(data, dict):
        raise ApiError(400, "JSON inválido")
    return data


def console_lines(n: int) -> list[str]:
    with SERVER.log_lock:
        lines = list(SERVER.logs)
    if lines:
        return lines[-n:]
    path = core.LOG_DIR / "minecraft.log"
    if not path.exists():
        return []
    try:
        with path.open("rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - 256 * 1024))
            data = f.read().decode("utf-8", errors="replace")
        return data.splitlines()[-n:]
    except Exception:  # noqa: BLE001
        return []


def restart_worker() -> None:
    try:
        with SERVER.op_lock:
            if SERVER.proc is not None:
                SERVER.stop("restart", auto=False)
                time.sleep(0.5)
            SERVER.start(actor="painel")
    except Exception as exc:  # noqa: BLE001
        log(f"falha ao reiniciar o servidor: {exc}")


def players_info() -> dict:
    core.refresh_live()
    with core.STATE_LOCK:
        names = list(core.STATE.get("players") or [])
        maxp = core.STATE.get("max_players") or 20
    ops = []
    try:
        p = core.SERVER_DIR / "ops.json"
        if p.exists():
            for e in json.loads(p.read_text(encoding="utf-8")):
                if isinstance(e, dict) and e.get("name"):
                    ops.append({"name": e["name"], "level": e.get("level", 4)})
    except Exception:  # noqa: BLE001
        pass
    whitelist = []
    try:
        p = core.SERVER_DIR / "whitelist.json"
        if p.exists():
            for e in json.loads(p.read_text(encoding="utf-8")):
                if isinstance(e, dict) and e.get("name"):
                    whitelist.append(e["name"])
    except Exception:  # noqa: BLE001
        pass
    return {
        "online": names, "online_count": len(names), "max_players": maxp,
        "ops": ops, "whitelist": whitelist, "server_state": SERVER.state(),
    }


def full_status() -> dict:
    st = core.agent_status()
    st["playit"] = core.PLAYIT.status()
    st["backup_job"] = files_api.job_status()
    st["mods_job"] = mods_api._job_get()
    st["agent"] = {
        "codespace_name": core.CODESPACE_NAME,
        "agent_url": core.AGENT_URL,
        "port": AGENT_PORT,
        "version": core.AGENT_VERSION,
    }
    return st


def dispatch(method: str, path: str, qs: dict, body: bytes):
    # ---------------- status / energia ----------------
    if method == "GET" and path == "/status":
        return full_status()

    if method == "POST" and path == "/power/start":
        with SERVER.op_lock:
            if SERVER.running():
                return {"ok": True, "already_running": True, "server_state": SERVER.state()}
            if SERVER.state() == "stopping":
                raise ApiError(409, "O servidor está parando; aguarde alguns segundos.")
            started, _why = SERVER.start(actor="painel")
            return {"ok": True, "started": started, "server_state": SERVER.state()}

    if method == "POST" and path == "/power/stop":
        if SERVER.proc is None and SERVER.state() == "stopped":
            return {"ok": True, "already_stopped": True, "server_state": "stopped"}
        threading.Thread(target=core.safe_call, args=(SERVER.stop, "manual", False), daemon=True).start()
        return {"ok": True, "stopping": True, "server_state": "stopping"}

    if method == "POST" and path == "/power/restart":
        threading.Thread(target=restart_worker, daemon=True).start()
        return {"ok": True, "restarting": True}

    # ---------------- console / chat ----------------
    if method == "GET" and path == "/console":
        try:
            n = int(q1(qs, "lines", "200"))
        except ValueError:
            n = 200
        n = max(1, min(2000, n))
        return {"lines": console_lines(n), "server_state": SERVER.state(), "restart_required": bool(core.STATE.get("restart_required"))}

    if method == "POST" and path == "/console":
        data = parse_json_body(body)
        cmd = str(data.get("command") or "").strip()
        if not cmd:
            raise ApiError(400, "Comando vazio")
        if "\n" in cmd or "\r" in cmd or len(cmd) > 1000:
            raise ApiError(400, "Comando inválido")
        if cmd == "stop":
            threading.Thread(target=core.safe_call, args=(SERVER.stop, "console", False), daemon=True).start()
            return {"ok": True, "output": "Parando o servidor..."}
        if SERVER.state() != "running":
            raise ApiError(409, "O servidor não está em execução.")
        try:
            out = SERVER.send_command(cmd)
        except Exception as exc:  # noqa: BLE001
            raise ApiError(502, f"Falha ao enviar comando: {exc}")
        return {"ok": True, "output": out}

    if method == "POST" and path == "/chat":
        data = parse_json_body(body)
        msg = str(data.get("message") or "").replace("\r", " ").replace("\n", " ").strip()
        if not msg:
            raise ApiError(400, "Mensagem vazia")
        if len(msg) > 256:
            raise ApiError(400, "Mensagem longa demais (máx. 256 caracteres)")
        if SERVER.state() != "running":
            raise ApiError(409, "O servidor não está em execução.")
        try:
            SERVER.send_command("say " + msg)
        except Exception as exc:  # noqa: BLE001
            raise ApiError(502, f"Falha ao enviar mensagem: {exc}")
        return {"ok": True}

    if method == "GET" and path == "/players":
        return players_info()

    # ---------------- arquivos ----------------
    if method == "GET" and path == "/files":
        return files_api.files_list(q1(qs, "path", ""))
    if method == "GET" and path == "/files/read":
        return files_api.files_read(q1(qs, "path", ""))
    if method == "POST" and path == "/files/write":
        data = parse_json_body(body)
        return files_api.files_write(data.get("path"), data.get("content"))
    if method == "POST" and path == "/files/mkdir":
        data = parse_json_body(body)
        return files_api.files_mkdir(data.get("path"))
    if method == "POST" and path == "/files/rename":
        data = parse_json_body(body)
        return files_api.files_rename(data.get("path"), data.get("new_path"))
    if method == "POST" and path == "/files/delete":
        data = parse_json_body(body)
        return files_api.files_delete(data.get("path"))

    # ---------------- mods ----------------
    if method == "GET" and path == "/mods":
        return mods_api.mods_listing()
    if method == "POST" and path == "/mods/toggle":
        return mods_api.mod_toggle(parse_json_body(body))
    if method == "POST" and path == "/mods/delete":
        return mods_api.mod_delete(parse_json_body(body))
    if method == "POST" and path == "/mods/restore":
        return mods_api.mods_restore()
    if method == "POST" and path == "/mods/upload":
        return mods_api.mod_upload(q1(qs, "filename", ""), body)

    # ---------------- ajustes / ícone ----------------
    if method == "GET" and path == "/settings":
        return files_api.settings_get()
    if method == "POST" and path == "/settings":
        data = parse_json_body(body)
        if "changes" in data:
            return files_api.settings_update(data.get("changes"))
        return files_api.settings_update(data)

    if method == "GET" and path == "/icon":
        icon = files_api.icon_get()
        if icon is None:
            raise ApiError(404, "O servidor ainda não tem ícone")
        return Raw(data=icon, content_type="image/png")
    if method == "POST" and path == "/icon":
        return files_api.icon_set(body)

    # ---------------- backups ----------------
    if method == "GET" and path == "/backups":
        return {"backups": files_api.backups_list(), "job": files_api.job_status()}
    if method == "POST" and path == "/backups":
        data = parse_json_body(body)
        return files_api.backups_create(data.get("label"))
    if method == "POST" and path == "/backups/restore":
        data = parse_json_body(body)
        return files_api.backups_restore(str(data.get("name") or ""))
    if method == "DELETE" and path == "/backups":
        return files_api.backups_delete(q1(qs, "name", ""))
    if method == "GET" and path == "/backups/download":
        return Raw(file_path=files_api.backup_download_path(q1(qs, "name", "")), content_type="application/zip")

    # ---------------- playit ----------------
    if method == "GET" and path == "/playit":
        return core.PLAYIT.status()
    if method == "POST" and path == "/playit/restart":
        core.PLAYIT.restart()
        return {"ok": True, "playit": core.PLAYIT.status()}

    # ---------------- debug: run shell command ----------------
    if method == "POST" and path == "/debug/shell":
        data = parse_json_body(body)
        cmd = data.get("cmd")
        if not cmd:
            raise ApiError(400, "cmd obrigatório")
        import subprocess
        try:
            result = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=30, cwd=str(core.ROOT))
            return {"stdout": result.stdout, "stderr": result.stderr, "returncode": result.returncode}
        except subprocess.TimeoutExpired:
            return {"stdout": "", "stderr": "timeout", "returncode": -1}
        except Exception as e:
            return {"stdout": "", "stderr": str(e), "returncode": -1}

    raise ApiError(404, "Rota não encontrada")


class Handler(BaseHTTPRequestHandler):
    server_version = "MCPanelAgent/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # silencia log padrão (usamos nosso log)
        return

    def _send_bytes(self, status: int, body: bytes, content_type: str = "application/json; charset=utf-8"):
        try:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def _send_json(self, status: int, obj) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send_bytes(status, body)

    def _send_file(self, path, content_type: str) -> None:
        try:
            size = path.stat().st_size
        except OSError:
            self._send_json(404, {"error": "Arquivo não encontrado"})
            return
        try:
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(size))
            self.send_header("Content-Disposition", f'attachment; filename="{path.name}"')
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            with path.open("rb") as f:
                while True:
                    chunk = f.read(64 * 1024)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def _handle(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        qs = parse_qs(parsed.query)
        try:
            if path == "/healthz" and self.command in ("GET", "HEAD"):
                self._send_json(200, {"ok": True, "service": "mc-agent"})
                return
            given = self.headers.get("X-Agent-Secret") or ""
            secret = core.AGENT_SECRET
            if not secret or not hmac.compare_digest(given.encode("utf-8"), secret.encode("utf-8")):
                self._send_json(401, {"error": "Não autorizado"})
                return
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                raise ApiError(400, "Content-Length inválido")
            if length < 0 or length > MAX_BODY:
                raise ApiError(413, "Corpo grande demais")
            body = self.rfile.read(length) if length else b""
            result = dispatch(self.command, path, qs, body)
            if isinstance(result, Raw):
                if result.file_path is not None:
                    self._send_file(result.file_path, result.content_type)
                else:
                    self._send_bytes(result.status, result.data or b"", result.content_type)
            else:
                self._send_json(200, result)
        except ApiError as exc:
            self._send_json(exc.status, {"error": exc.message})
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as exc:  # noqa: BLE001
            log(f"erro HTTP {self.command} {path}: {exc}\n{traceback.format_exc(limit=4)}")
            self._send_json(500, {"error": f"Erro interno do agente: {exc}"})

    def do_GET(self):
        self._handle()

    def do_HEAD(self):
        self._handle()

    def do_POST(self):
        self._handle()

    def do_DELETE(self):
        self._handle()

    def do_PUT(self):
        self._handle()


def make_server(host: str = "0.0.0.0", port: int = AGENT_PORT) -> ThreadingHTTPServer:
    httpd = ThreadingHTTPServer((host, port), Handler)
    httpd.daemon_threads = True
    return httpd
