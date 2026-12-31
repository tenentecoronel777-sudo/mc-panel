"""Gerenciamento dos mods do servidor (listar, ativar/desativar, excluir, enviar, restaurar)."""
from __future__ import annotations

import io
import json
import os
import re
import secrets
import threading
import time
import zipfile
from pathlib import Path

import bootstrap
from . import core
from .core import MODS_DIR, ROOT, STATE, log, mark_restart_required, now
from .errors import ApiError

LOCK_PATH = ROOT / "config" / "mods.lock.json"
REMOVED_FILE = MODS_DIR / ".removed.json"
MAX_MOD_BYTES = 30 * 1024 * 1024
JAR_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+-]{0,120}\.jar$")

MOD_LOCK = threading.RLock()
MOD_JOB_LOCK = threading.Lock()
MOD_JOB: dict = {"running": False, "kind": None, "started_at": None, "finished_at": None, "error": None, "message": None}


def _job_get() -> dict:
    with MOD_JOB_LOCK:
        return dict(MOD_JOB)


def _job_set(**kw) -> None:
    with MOD_JOB_LOCK:
        MOD_JOB.update(kw)


def load_lock() -> dict:
    return json.loads(LOCK_PATH.read_text(encoding="utf-8"))


def _removed() -> list[str]:
    try:
        data = json.loads(REMOVED_FILE.read_text(encoding="utf-8"))
        return [str(x) for x in data] if isinstance(data, list) else []
    except Exception:  # noqa: BLE001
        return []


def _save_removed(items: list[str]) -> None:
    MODS_DIR.mkdir(parents=True, exist_ok=True)
    tmp = REMOVED_FILE.with_name(REMOVED_FILE.name + ".tmp")
    tmp.write_text(json.dumps(sorted(set(items)), indent=1), encoding="utf-8")
    os.replace(tmp, REMOVED_FILE)


def _base_name(filename: str) -> str:
    return filename[:-9] if filename.endswith(".disabled") else filename


def _find_file(filename: str) -> Path | None:
    for cand in (MODS_DIR / filename, MODS_DIR / (filename + ".disabled")):
        if cand.is_file():
            return cand
    return None


def mods_listing() -> dict:
    lock = load_lock()
    removed = set(_removed())
    mods = []
    counts: dict[str, int] = {}
    missing = 0
    for m in lock["mods"]:
        counts[m["role"]] = counts.get(m["role"], 0) + 1
        fn = m["filename"]
        en = MODS_DIR / fn
        dis = MODS_DIR / (fn + ".disabled")
        if en.is_file():
            state, path = "enabled", en
        elif dis.is_file():
            state, path = "disabled", dis
        else:
            state, path = "missing", None
        if path is None:
            missing += 1
        sha_ok = None
        if path is not None:
            try:
                sha_ok = bootstrap.sha_file(path, "sha512").lower() == m["sha512"].lower()
            except OSError:
                sha_ok = False
        mods.append({
            "slug": m["slug"],
            "name": m.get("name") or m["slug"],
            "role": m["role"],
            "version": m["version"],
            "channel": m.get("channel"),
            "filename": fn,
            "protected": bool(m.get("protected")),
            "custom": False,
            "installed": path is not None,
            "enabled": state == "enabled",
            "state": state,
            "sha_ok": sha_ok,
            "removed": m["slug"] in removed,
        })
    known = {m["filename"] for m in lock["mods"]}
    custom = []
    if MODS_DIR.exists():
        for p in sorted(MODS_DIR.iterdir(), key=lambda x: x.name.lower()):
            if not p.is_file():
                continue
            if not (p.name.endswith(".jar") or p.name.endswith(".jar.disabled")):
                continue
            base = _base_name(p.name)
            if base in known:
                continue
            custom.append({
                "slug": None,
                "filename": base,
                "name": base[:-4] if base.endswith(".jar") else base,
                "role": "custom",
                "version": None,
                "protected": False,
                "custom": True,
                "installed": True,
                "enabled": p.name.endswith(".jar"),
                "state": "enabled" if p.name.endswith(".jar") else "disabled",
                "size": p.stat().st_size,
            })
    with MOD_LOCK:
        job = _job_get()
    return {
        "mods": mods,
        "custom": custom,
        "counts": counts,
        "total": len(mods),
        "optimization_count": counts.get("optimization", 0),
        "missing": missing,
        "removed": sorted(removed),
        "restart_required": bool(STATE.get("restart_required")),
        "job": job,
        "minecraft": lock.get("minecraft"),
        "fabric_loader": lock.get("fabric_loader"),
    }


def _lock_mod(slug: str) -> dict:
    for m in load_lock()["mods"]:
        if m["slug"] == slug:
            return m
    raise ApiError(404, "Mod não encontrado no pacote padrão")


def mod_toggle(payload: dict) -> dict:
    enabled = bool(payload.get("enabled"))
    slug = payload.get("slug")
    filename = payload.get("filename")
    with MOD_LOCK:
        if slug:
            m = _lock_mod(str(slug))
            if m.get("protected"):
                raise ApiError(403, "Este mod é essencial e não pode ser desativado")
            filename = m["filename"]
        if not filename or not JAR_NAME_RE.match(str(filename)):
            raise ApiError(400, "Mod inválido")
        filename = str(filename)
        if slug and filename not in {m["filename"] for m in load_lock()["mods"]}:
            raise ApiError(400, "Mod inválido")
        normal = MODS_DIR / filename
        disabled = MODS_DIR / (filename + ".disabled")
        src, dst = (disabled, normal) if enabled else (normal, disabled)
        if not src.is_file():
            raise ApiError(409, "O mod não está instalado no estado solicitado")
        if dst.exists():
            raise ApiError(409, "Já existe um arquivo com esse nome")
        os.replace(src, dst)
    mark_restart_required(True)
    return {"ok": True, "filename": filename, "enabled": enabled, "restart_required": True}


def mod_delete(payload: dict) -> dict:
    slug = payload.get("slug")
    filename = payload.get("filename")
    with MOD_LOCK:
        if slug:
            m = _lock_mod(str(slug))
            if m.get("protected"):
                raise ApiError(403, "Este mod é essencial e não pode ser excluído")
            fn = m["filename"]
            for p in (MODS_DIR / fn, MODS_DIR / (fn + ".disabled")):
                p.unlink(missing_ok=True)
            removed = _removed()
            if str(slug) not in removed:
                removed.append(str(slug))
            _save_removed(removed)
        else:
            if not filename or not JAR_NAME_RE.match(str(filename)):
                raise ApiError(400, "Mod inválido")
            fn = str(filename)
            if fn in {m["filename"] for m in load_lock()["mods"]}:
                raise ApiError(400, "Use o slug para remover um mod do pacote padrão")
            removed_any = False
            for p in (MODS_DIR / fn, MODS_DIR / (fn + ".disabled")):
                if p.is_file():
                    p.unlink()
                    removed_any = True
            if not removed_any:
                raise ApiError(404, "Mod não encontrado")
    mark_restart_required(True)
    return {"ok": True, "filename": fn, "restart_required": True}


def _existing_mod_ids() -> dict[str, str]:
    ids: dict[str, str] = {}
    if not MODS_DIR.exists():
        return ids
    for p in MODS_DIR.iterdir():
        if not p.is_file() or not (p.name.endswith(".jar") or p.name.endswith(".jar.disabled")):
            continue
        try:
            with zipfile.ZipFile(p) as zf:
                meta = json.loads(zf.read("fabric.mod.json").decode("utf-8", errors="replace"))
            mid = str(meta.get("id") or "")
            if mid:
                ids[mid] = p.name
        except Exception:  # noqa: BLE001
            continue
    return ids


def mod_upload(filename: str | None, data: bytes) -> dict:
    filename = (filename or "").strip()
    if not JAR_NAME_RE.match(filename):
        raise ApiError(400, "Nome de arquivo inválido (use algo como meu-mod.jar)")
    if len(data) < 64:
        raise ApiError(400, "Arquivo vazio ou inválido")
    if len(data) > MAX_MOD_BYTES:
        raise ApiError(413, "Arquivo grande demais (máx. 30 MB)")
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            names = set(zf.namelist())
            if "fabric.mod.json" not in names:
                raise ApiError(400, "O .jar não contém fabric.mod.json (não é um mod Fabric)")
            meta = json.loads(zf.read("fabric.mod.json").decode("utf-8", errors="replace"))
    except ApiError:
        raise
    except Exception:  # noqa: BLE001
        raise ApiError(400, "O arquivo não é um .jar válido")
    if not isinstance(meta, dict) or not meta.get("id"):
        raise ApiError(400, "fabric.mod.json inválido")
    env = str(meta.get("environment") or "*").strip().lower()
    if env == "client":
        raise ApiError(400, "Este mod é apenas para o cliente e não funciona em servidor dedicado")
    mod_id = str(meta["id"])
    with MOD_LOCK:
        if _find_file(filename) is not None:
            raise ApiError(409, "Já existe um arquivo com esse nome em mods/")
        existing = _existing_mod_ids()
        if mod_id in existing:
            raise ApiError(409, f"Já existe um mod instalado com o id '{mod_id}' ({existing[mod_id]})")
        MODS_DIR.mkdir(parents=True, exist_ok=True)
        tmp = MODS_DIR / (".upload-" + secrets.token_hex(6) + ".part")
        tmp.write_bytes(data)
        os.replace(tmp, MODS_DIR / filename)
    mark_restart_required(True)
    return {
        "ok": True,
        "filename": filename,
        "id": mod_id,
        "name": str(meta.get("name") or mod_id),
        "version": str(meta.get("version") or ""),
        "environment": env,
        "restart_required": True,
    }


def _restore_worker() -> str:
    lock = load_lock()
    known = {m["filename"] for m in lock["mods"]}
    with MOD_LOCK:
        if MODS_DIR.exists():
            for p in list(MODS_DIR.iterdir()):
                if not p.is_file() or not (p.name.endswith(".jar") or p.name.endswith(".jar.disabled")):
                    continue
                if _base_name(p.name) not in known:
                    p.unlink(missing_ok=True)
        for m in lock["mods"]:
            normal = MODS_DIR / m["filename"]
            disabled = MODS_DIR / (m["filename"] + ".disabled")
            if disabled.is_file() and not normal.exists():
                os.replace(disabled, normal)
        REMOVED_FILE.unlink(missing_ok=True)
    stats = bootstrap.sync_mods(verbose=True)
    log(f"pacote padrão restaurado: {stats}")
    return f"{stats['total']} mods verificados, {len(stats['downloaded'])} baixados"


def mods_restore() -> dict:
    with MOD_JOB_LOCK:
        if MOD_JOB["running"]:
            raise ApiError(409, "Já existe uma restauração em andamento")
        MOD_JOB.update({"running": True, "kind": "restore", "started_at": now(), "finished_at": None, "error": None, "message": None})

    def runner() -> None:
        try:
            msg = _restore_worker()
            _job_set(message=msg)
        except Exception as exc:  # noqa: BLE001
            log(f"falha ao restaurar mods: {exc}")
            _job_set(error=str(exc))
        finally:
            _job_set(running=False, finished_at=now())

    threading.Thread(target=runner, daemon=True, name="mods-restore").start()
    mark_restart_required(True)
    return {"ok": True, "job": _job_get()}
