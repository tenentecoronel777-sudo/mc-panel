"""Arquivos, ajustes do server.properties, ícone do servidor e backups."""
from __future__ import annotations

import os
import re
import secrets
import shutil
import threading
import time
import zipfile
from pathlib import Path, PurePosixPath

from . import core
from .core import SERVER, SERVER_DIR, BACKUP_DIR, STATE, STATE_LOCK, log, mark_restart_required, now
from .errors import ApiError

# --------------------------------------------------------------------------- #
# Caminhos e permissões
# --------------------------------------------------------------------------- #
SENSITIVE_EXACT = {"config/floodgate/key.pem"}
SENSITIVE_PREFIXES = ("easyauth/", "config/easyauth/")
PROTECTED_DELETE_PREFIXES = ("config/geyser-fabric/", "config/floodgate/", "config/easyauth/")
MAX_TEXT_BYTES = 512 * 1024
MAX_ICON_BYTES = 512 * 1024


def normalize_rel(rel: str | None) -> str:
    rel = (rel or "").replace("\\", "/").strip()
    while rel.startswith("./"):
        rel = rel[2:]
    rel = rel.strip("/")
    if rel in ("", "."):
        return ""
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    if any(p == ".." for p in parts):
        raise ApiError(400, "Caminho inválido")
    return "/".join(parts)


def is_hidden_or_sensitive(rel: str) -> bool:
    rel = (rel or "").strip("/")
    if not rel:
        return False
    low = rel.lower()
    if any(p.startswith(".") for p in rel.split("/")):
        return True
    if low in SENSITIVE_EXACT:
        return True
    if low.startswith("config/floodgate/") and low.endswith("key.pem"):
        return True
    return any(low == p.rstrip("/") or low.startswith(p) for p in SENSITIVE_PREFIXES)


def can_write_rel(rel: str) -> bool:
    rel = normalize_rel(rel)
    if is_hidden_or_sensitive(rel):
        return False
    return rel.startswith("config/") and len(rel) > len("config/")


def can_delete_rel(rel: str) -> bool:
    rel = normalize_rel(rel)
    if not rel or is_hidden_or_sensitive(rel):
        return False
    low = rel.lower()
    if any(low == p.rstrip("/") or low.startswith(p) for p in PROTECTED_DELETE_PREFIXES):
        return False
    if rel.startswith("config/") and len(rel) > len("config/"):
        return True
    if rel.startswith("logs/") and len(rel) > len("logs/"):
        return True
    return False


def resolve_path(rel: str | None, must_exist: bool = True) -> tuple[str, Path]:
    rel = normalize_rel(rel)
    base = SERVER_DIR.resolve()
    full = (base / rel).resolve() if rel else base
    try:
        full.relative_to(base)
    except ValueError:
        raise ApiError(400, "Caminho fora da pasta do servidor")
    if is_hidden_or_sensitive(rel):
        raise ApiError(403, "Arquivo protegido")
    if must_exist and not full.exists():
        raise ApiError(404, "Arquivo ou pasta não encontrado")
    return rel, full


# --------------------------------------------------------------------------- #
# Arquivos
# --------------------------------------------------------------------------- #
def _entry(rel: str, path: Path) -> dict:
    try:
        st = path.stat()
    except OSError:
        st = None
    is_dir = path.is_dir()
    return {
        "name": path.name,
        "path": rel,
        "type": "dir" if is_dir else "file",
        "size": 0 if is_dir or st is None else st.st_size,
        "mtime": int(st.st_mtime) if st else 0,
        "writable": can_write_rel(rel + "/x") if is_dir else can_write_rel(rel),
        "deletable": can_delete_rel(rel),
        "editable": (not is_dir) and can_write_rel(rel) and st is not None and st.st_size <= MAX_TEXT_BYTES,
    }


def files_list(rel: str | None) -> dict:
    rel, full = resolve_path(rel or "", must_exist=True)
    if not full.is_dir():
        raise ApiError(400, "O caminho não é uma pasta")
    entries = []
    for child in full.iterdir():
        crel = f"{rel}/{child.name}" if rel else child.name
        if is_hidden_or_sensitive(crel):
            continue
        if child.name.startswith("."):
            continue
        try:
            entries.append(_entry(crel, child))
        except OSError:
            continue
    entries.sort(key=lambda e: (e["type"] != "dir", e["name"].lower()))
    return {
        "path": rel,
        "entries": entries,
        "writable": can_write_rel(rel + "/x") if rel else False,
        "parent": "/".join(rel.split("/")[:-1]) if rel else None,
    }


def _mask_properties(text: str) -> str:
    out = []
    for line in text.splitlines(keepends=True):
        if line.startswith("rcon.password="):
            out.append("rcon.password=***\n")
        else:
            out.append(line)
    return "".join(out)


def files_read(rel: str | None) -> dict:
    rel, full = resolve_path(rel, must_exist=True)
    if not rel:
        raise ApiError(400, "Informe um arquivo")
    if full.is_dir():
        raise ApiError(400, "O caminho é uma pasta")
    size = full.stat().st_size
    if size > MAX_TEXT_BYTES:
        raise ApiError(413, "Arquivo grande demais para editar pelo painel (máx. 512 KB)")
    data = full.read_bytes()
    if b"\x00" in data[:4096]:
        raise ApiError(415, "Arquivo binário não pode ser editado como texto")
    content = data.decode("utf-8", errors="replace")
    if rel == "server.properties":
        content = _mask_properties(content)
    return {"path": rel, "content": content, "size": size, "writable": can_write_rel(rel)}


def files_write(rel: str | None, content) -> dict:
    rel = normalize_rel(rel)
    if not can_write_rel(rel):
        raise ApiError(403, "Somente arquivos dentro de config/ podem ser editados (server.properties use Ajustes)")
    if not isinstance(content, str):
        raise ApiError(400, "Conteúdo inválido")
    if len(content.encode("utf-8")) > MAX_TEXT_BYTES:
        raise ApiError(413, "Conteúdo grande demais (máx. 512 KB)")
    _, full = resolve_path(rel, must_exist=False)
    if full.exists() and full.is_dir():
        raise ApiError(400, "O caminho é uma pasta")
    full.parent.mkdir(parents=True, exist_ok=True)
    tmp = full.with_name(full.name + ".tmp-" + secrets.token_hex(4))
    tmp.write_text(content, encoding="utf-8", newline="")
    os.replace(tmp, full)
    mark_restart_required(True)
    return {"ok": True, "path": rel, "restart_required": True}


def files_mkdir(rel: str | None) -> dict:
    rel = normalize_rel(rel)
    if not can_write_rel(rel + "/"):
        raise ApiError(403, "Somente pastas dentro de config/ podem ser criadas")
    _, full = resolve_path(rel, must_exist=False)
    if full.exists():
        raise ApiError(409, "Já existe")
    full.mkdir(parents=True)
    return {"ok": True, "path": rel}


def files_rename(rel: str | None, new_rel: str | None) -> dict:
    src_rel = normalize_rel(rel)
    dst_rel = normalize_rel(new_rel)
    if not can_delete_rel(src_rel) or not can_write_rel(dst_rel):
        raise ApiError(403, "Renomeação não permitida para este caminho")
    _, src = resolve_path(src_rel, must_exist=True)
    _, dst = resolve_path(dst_rel, must_exist=False)
    if dst.exists():
        raise ApiError(409, "Já existe um arquivo ou pasta com esse nome")
    dst.parent.mkdir(parents=True, exist_ok=True)
    os.replace(src, dst) if not src.is_dir() else shutil.move(str(src), str(dst))
    mark_restart_required(True)
    return {"ok": True, "path": dst_rel}


def files_delete(rel: str | None) -> dict:
    rel = normalize_rel(rel)
    if not can_delete_rel(rel):
        raise ApiError(403, "Este arquivo/pasta é protegido ou não pode ser excluído")
    _, full = resolve_path(rel, must_exist=True)
    if full.is_dir():
        try:
            full.rmdir()
        except OSError:
            raise ApiError(409, "A pasta não está vazia")
    else:
        full.unlink()
    if not rel.startswith("logs/"):
        mark_restart_required(True)
    return {"ok": True}


# --------------------------------------------------------------------------- #
# server.properties
# --------------------------------------------------------------------------- #
BOOL_KEYS = {
    "pvp", "hardcore", "white-list", "enforce-whitelist", "allow-nether", "allow-flight",
    "enable-command-block", "hide-online-players", "enable-status", "broadcast-console-to-ops",
    "broadcast-rcon-to-ops", "spawn-monsters", "spawn-animals", "spawn-npcs",
    "generate-structures", "force-gamemode", "require-resource-pack",
}
INT_RANGES = {
    "max-players": (1, 200), "view-distance": (3, 32), "simulation-distance": (3, 32),
    "spawn-protection": (0, 100), "player-idle-timeout": (0, 1440),
    "op-permission-level": (1, 4), "function-permission-level": (1, 4),
    "pause-when-empty-seconds": (0, 3600), "network-compression-threshold": (-1, 1024),
    "entity-broadcast-range-percentage": (10, 1000), "max-world-size": (16, 29999984),
    "max-tick-time": (-1, 600000),
}
ENUM_KEYS = {
    "difficulty": {"peaceful", "easy", "normal", "hard"},
    "gamemode": {"survival", "creative", "adventure", "spectator"},
}
STR_KEYS = {"motd": 120, "resource-pack": 400}
ALLOWED_SETTINGS = BOOL_KEYS | set(INT_RANGES) | set(ENUM_KEYS) | set(STR_KEYS)


def _validate_setting(key: str, value) -> str:
    if key not in ALLOWED_SETTINGS:
        raise ApiError(400, f"Configuração não editável pelo painel: {key}")
    if key in BOOL_KEYS:
        if isinstance(value, bool):
            return "true" if value else "false"
        v = str(value).strip().lower()
        if v not in ("true", "false"):
            raise ApiError(400, f"{key} deve ser true ou false")
        return v
    if key in INT_RANGES:
        try:
            n = int(str(value).strip())
        except ValueError:
            raise ApiError(400, f"{key} deve ser um número inteiro")
        lo, hi = INT_RANGES[key]
        if not lo <= n <= hi:
            raise ApiError(400, f"{key} deve estar entre {lo} e {hi}")
        return str(n)
    if key in ENUM_KEYS:
        v = str(value).strip().lower()
        if v not in ENUM_KEYS[key]:
            raise ApiError(400, f"{key} deve ser um de: {', '.join(sorted(ENUM_KEYS[key]))}")
        return v
    v = str(value).replace("\r", " ").replace("\n", " ").strip()
    if len(v) > STR_KEYS[key]:
        raise ApiError(400, f"{key} é longo demais (máx. {STR_KEYS[key]} caracteres)")
    return v


def settings_get() -> dict:
    props = core.parse_properties(SERVER_DIR / "server.properties")
    props.pop("rcon.password", None)
    return {
        "properties": props,
        "editable_keys": sorted(ALLOWED_SETTINGS),
        "restart_required": bool(STATE.get("restart_required")),
    }


def settings_update(changes) -> dict:
    if not isinstance(changes, dict) or not changes:
        raise ApiError(400, "Nenhuma alteração enviada")
    path = SERVER_DIR / "server.properties"
    current = core.parse_properties(path)
    updates: dict[str, str] = {}
    for key, value in changes.items():
        if not isinstance(key, str):
            raise ApiError(400, "Chave inválida")
        updates[key] = _validate_setting(key, value)
    changed = {k: v for k, v in updates.items() if current.get(k) != v}
    if changed:
        import bootstrap

        bootstrap.set_properties(path, changed)
        mark_restart_required(True)
    return {"ok": True, "changed": sorted(changed), "restart_required": bool(changed)}


# --------------------------------------------------------------------------- #
# Ícone do servidor
# --------------------------------------------------------------------------- #
def icon_get() -> bytes | None:
    path = SERVER_DIR / "server-icon.png"
    if not path.exists():
        return None
    return path.read_bytes()


def icon_set(data: bytes) -> dict:
    if not isinstance(data, (bytes, bytearray)):
        raise ApiError(400, "Envie um PNG de 64x64")
    data = bytes(data)
    if len(data) > MAX_ICON_BYTES:
        raise ApiError(413, "Imagem grande demais (máx. 512 KB)")
    if len(data) < 33 or data[:8] != b"\x89PNG\r\n\x1a\n" or data[12:16] != b"IHDR":
        raise ApiError(400, "Arquivo não é um PNG válido")
    width = int.from_bytes(data[16:20], "big")
    height = int.from_bytes(data[20:24], "big")
    if width != 64 or height != 64:
        raise ApiError(400, f"O ícone precisa ter 64x64 pixels (recebido {width}x{height})")
    path = SERVER_DIR / "server-icon.png"
    tmp = path.with_name(".server-icon.tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)
    mark_restart_required(True)
    return {"ok": True, "size": len(data)}


# --------------------------------------------------------------------------- #
# Backups
# --------------------------------------------------------------------------- #
WORLD_DIRS = ("world", "world_nether", "world_the_end")
BACKUP_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,90}\.zip$")
BACKUP_LOCK = threading.Lock()
JOB_LOCK = threading.Lock()
JOB: dict = {"running": False, "kind": None, "started_at": None, "finished_at": None, "error": None, "message": None}


def _job_set(**kw) -> None:
    with JOB_LOCK:
        JOB.update(kw)


def job_status() -> dict:
    with JOB_LOCK:
        return dict(JOB)


def _start_job(kind: str, fn, *args) -> None:
    with JOB_LOCK:
        if JOB["running"]:
            raise ApiError(409, "Já existe uma tarefa em andamento (backup/restauração)")
        JOB.update({"running": True, "kind": kind, "started_at": now(), "finished_at": None, "error": None, "message": None})

    def runner() -> None:
        err = None
        try:
            msg = fn(*args)
            _job_set(message=msg)
        except Exception as exc:  # noqa: BLE001
            err = str(exc)
            log(f"tarefa {kind} falhou: {exc}")
            _job_set(error=err)
        finally:
            _job_set(running=False, finished_at=now())

    threading.Thread(target=runner, daemon=True, name=f"job-{kind}").start()


def _backup_info(path: Path) -> dict:
    st = path.stat()
    return {"name": path.name, "size": st.st_size, "mtime": int(st.st_mtime)}


def backups_list() -> list[dict]:
    if not BACKUP_DIR.exists():
        return []
    items = [_backup_info(p) for p in BACKUP_DIR.glob("*.zip") if p.is_file()]
    items.sort(key=lambda b: b["mtime"], reverse=True)
    return items


def _prune(prefix: str, keep: int) -> None:
    files = sorted(
        (p for p in BACKUP_DIR.glob(f"{prefix}-*.zip") if p.is_file()),
        key=lambda p: p.name, reverse=True,
    )
    for old in files[keep:]:
        try:
            old.unlink()
        except OSError:
            pass


def create_backup_sync(label: str = "world") -> str:
    """Cria um zip do mundo. Deve ser chamado com o processo do servidor parado ou após save-all."""
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    ts = time.strftime("%Y%m%d-%H%M%S")
    name = f"{label}-{ts}.zip"
    i = 1
    while (BACKUP_DIR / name).exists():
        name = f"{label}-{ts}-{i}.zip"
        i += 1
    sources = [d for d in WORLD_DIRS if (SERVER_DIR / d).is_dir()]
    if not sources:
        raise RuntimeError("Mundo não encontrado (pasta world/ ausente)")
    tmp = BACKUP_DIR / (name + ".part")
    try:
        with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
            for d in sources:
                base = SERVER_DIR / d
                for p in sorted(base.rglob("*")):
                    if p.is_file():
                        zf.write(p, p.relative_to(SERVER_DIR).as_posix())
        os.replace(tmp, BACKUP_DIR / name)
    finally:
        tmp.unlink(missing_ok=True)
    if label == "world":
        _prune("world", 10)
    elif label == "pre-restore":
        _prune("pre-restore", 3)
    return name


def _backup_job(label: str) -> str:
    if SERVER.state() == "running":
        try:
            SERVER.rcon("save-all flush", timeout=20.0)
        except Exception:  # noqa: BLE001
            pass
    name = create_backup_sync(label)
    log(f"backup criado: {name}")
    return name


def backups_create(label: str | None = None) -> dict:
    label = (label or "world").strip().lower()
    if label not in ("world",):
        raise ApiError(400, "Rótulo inválido (use 'world')")
    _start_job("backup", _backup_job, label)
    return {"ok": True, "job": job_status()}


def _backup_path(name: str) -> Path:
    name = (name or "").strip()
    if not BACKUP_NAME_RE.match(name):
        raise ApiError(400, "Nome de backup inválido")
    path = (BACKUP_DIR / name).resolve()
    try:
        path.relative_to(BACKUP_DIR.resolve())
    except ValueError:
        raise ApiError(400, "Nome de backup inválido")
    if not path.is_file():
        raise ApiError(404, "Backup não encontrado")
    return path


def backup_download_path(name: str) -> Path:
    return _backup_path(name)


def backups_delete(name: str) -> dict:
    if job_status()["running"]:
        raise ApiError(409, "Aguarde a tarefa de backup/restauração terminar")
    path = _backup_path(name)
    path.unlink()
    return {"ok": True}


def _restore_job(name: str) -> str:
    zip_path = _backup_path(name)
    tmp = SERVER_DIR / f".restore-{secrets.token_hex(4)}"
    try:
        with zipfile.ZipFile(zip_path) as zf:
            tops: set[str] = set()
            for info in zf.infolist():
                if "\\" in info.filename:
                    raise RuntimeError("Backup contém caminhos inválidos")
                p = PurePosixPath(info.filename)
                if p.is_absolute() or any(part in ("..", "") for part in p.parts):
                    raise RuntimeError("Backup contém caminhos inválidos")
                if p.parts:
                    tops.add(p.parts[0])
            if not tops or not tops <= set(WORLD_DIRS):
                raise RuntimeError("O arquivo não parece ser um backup de mundo válido")
            tmp.mkdir(parents=True, exist_ok=True)
            zf.extractall(tmp)
        with SERVER.op_lock:
            was_running = SERVER.running()
            if was_running:
                SERVER.stop("restore", auto=False)
            try:
                create_backup_sync("pre-restore")
            except Exception as exc:  # noqa: BLE001
                log(f"aviso: backup de segurança antes da restauração falhou: {exc}")
            for d in WORLD_DIRS:
                src = tmp / d
                dst = SERVER_DIR / d
                if src.exists():
                    if dst.exists():
                        shutil.rmtree(dst)
                    shutil.move(str(src), str(dst))
                elif dst.exists() and d != "world":
                    shutil.rmtree(dst, ignore_errors=True)
            if was_running:
                SERVER.start(actor="restore")
        log(f"backup restaurado: {name}")
        return name
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def backups_restore(name: str) -> dict:
    _backup_path(name)
    _start_job("restore", _restore_job, name)
    return {"ok": True, "job": job_status()}
