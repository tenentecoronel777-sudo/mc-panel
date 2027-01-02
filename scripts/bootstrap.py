#!/usr/bin/env python3
"""Bootstrap idempotente do servidor Fabric (Minecraft 26.4.1).

O que ele faz (sempre pode ser executado de novo):
  1. Baixa o launcher fixo do Fabric (0.20.1 / instalador 2.0.1) e confere o SHA-256.
  2. Aceita a EULA e prepara o server.properties (senha do RCON aleatória e persistente).
  3. Baixa/verifica por SHA-512 todos os mods de config/mods.lock.json.
  4. Se os configs ainda não existem, faz um primeiro boot curto para gerá-los.
  5. Aplica os ajustes de config (Geyser/Floodgate/EasyAuth/ServerCore/FastStats).
  6. Instala o binário do agente playit.gg em .tools/ (se ainda não existir).

Uso:
  python3 scripts/bootstrap.py                # bootstrap completo
  python3 scripts/bootstrap.py --mods-only    # só sincroniza mods (usado pelo agente)
  python3 scripts/bootstrap.py --force-mods   # rebaixa todos os mods do lock
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SERVER_DIR = Path(os.environ.get("MC_SERVER_DIR", str(ROOT / "server"))).resolve()
TOOLS_DIR = ROOT / ".tools"
LOCK_PATH = ROOT / "config" / "mods.lock.json"
MODS_DIR = SERVER_DIR / "mods"
CONFIG_DIR = SERVER_DIR / "config"
LOG_DIR = ROOT / "logs"

USER_AGENT = "mc-panel-bootstrap/1.0 (+https://github.com/)"
MODRINTH_UA = "mc-panel-bootstrap/1.0 (local build)"
PLAYIT_VERSION = "2.1.1"
PLAYIT_URL = (
    f"https://github.com/playit-cloud/playit-agent/releases/download/"
    f"v{PLAYIT_VERSION}/playit-linux-amd64"
)
PLAYIT_SHA256 = "b7ec3d5894257881b47b0955f67c5e23961338c934e5fdbbabfe44ad9330eb09"

# Túnel UDP do playit.gg que aponta para a porta local do Simple Voice Chat (24454).
# Pode ser sobrescrito pela secret de Codespace VOICE_HOST.
DEFAULT_VOICE_HOST = "sincerely-collapse.tun.ply.gg:32957"
VOICE_PORT = os.environ.get("VOICE_CHAT_PORT", "24454")

LAUNCHER_NAME = "fabric-server-launch.jar"
EULA_TEXT = "# Aceito a EULA do Minecraft (https://aka.ms/MinecraftEULA)\neula=true\n"
REMOVED_FILE = ".removed.json"
MANIFEST_FILE = ".installed.json"
PATCHED_FILE = ".patched.json"
BOOTSTRAPPED_MARKER = ".bootstrapped.json"


def log(msg: str) -> None:
    print(f"[bootstrap] {msg}", flush=True)


# --------------------------------------------------------------------------- #
# Utilidades de arquivo / download
# --------------------------------------------------------------------------- #
def sha_file(path: Path, algo: str) -> str:
    h = hashlib.new(algo)
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def atomic_write_text(path: Path, text: str, mode: int | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8", newline="\n")
    if mode is not None:
        try:
            os.chmod(tmp, mode)
        except OSError:
            pass
    os.replace(tmp, path)


def download(url: str, dest: Path, timeout: int = 120, retries: int = 3) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    last_err: Exception | None = None
    headers = {"User-Agent": MODRINTH_UA if "modrinth" in url else USER_AGENT}
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp, part.open("wb") as out:
                shutil.copyfileobj(resp, out, length=1024 * 256)
            if dest.exists():
                dest.unlink()
            os.replace(part, dest)
            return
        except Exception as exc:  # noqa: BLE001
            last_err = exc
            try:
                part.unlink(missing_ok=True)
            except OSError:
                pass
            if attempt < retries:
                time.sleep(2 * attempt)
    raise RuntimeError(f"Falha ao baixar {url}: {last_err}")


def ensure_download(url: str, dest: Path, algo: str, expected: str, timeout: int = 180) -> bool:
    """Baixa se necessário e confere o hash. Retorna True se baixou."""
    expected = expected.lower()
    if dest.exists():
        try:
            if sha_file(dest, algo).lower() == expected:
                return False
        except OSError:
            pass
    log(f"baixando {dest.name} ...")
    download(url, dest, timeout=timeout)
    got = sha_file(dest, algo).lower()
    if got != expected:
        dest.unlink(missing_ok=True)
        raise RuntimeError(
            f"Hash {algo} inválido para {dest.name}: esperado {expected}, obtido {got}"
        )
    return True


def load_lock() -> dict:
    return json.loads(LOCK_PATH.read_text(encoding="utf-8"))


def _read_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return default


def _write_json(path: Path, data) -> None:
    atomic_write_text(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


# --------------------------------------------------------------------------- #
# Patchers de configuração (sem dependências externas)
# --------------------------------------------------------------------------- #
def set_properties(path: Path, updates: dict[str, str], add_missing: dict[str, str] | None = None) -> list[str]:
    """Atualiza chaves key=value preservando o restante do arquivo."""
    lines: list[str] = []
    if path.exists():
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    seen: set[str] = set()
    out: list[str] = []
    changed: list[str] = []
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or stripped.startswith("!") or "=" not in line:
            out.append(line)
            continue
        key = line.split("=", 1)[0].strip()
        if key in updates:
            seen.add(key)
            new_line = f"{key}={updates[key]}"
            if new_line != line:
                changed.append(key)
            out.append(new_line)
        else:
            out.append(line)
    for key, value in updates.items():
        if key not in seen:
            out.append(f"{key}={value}")
            changed.append(key)
    for key, value in (add_missing or {}).items():
        if key not in updates and key not in seen and not any(
            l.split("=", 1)[0].strip() == key for l in out if "=" in l and not l.lstrip().startswith("#")
        ):
            out.append(f"{key}={value}")
    new_text = "\n".join(out) + "\n"
    old_text = path.read_text(encoding="utf-8", errors="replace") if path.exists() else None
    if old_text != new_text:
        atomic_write_text(path, new_text)
    return changed


def set_yaml_scalar(path: Path, yaml_path: tuple[str, ...], value: str) -> bool:
    """Substitui um escalar em YAML simples por caminho de chaves (ex.: ('java','auth-type'))."""
    if not path.exists():
        return False
    raw = path.read_text(encoding="utf-8", errors="replace")
    lines = raw.splitlines()
    stack: list[tuple[int, str]] = []
    found = False
    changed = False
    out: list[str] = []
    target = list(yaml_path)
    key_re = re.compile(r"^(\s*)([A-Za-z0-9_.\-]+):(\s*(.*))?$")
    for line in lines:
        m = key_re.match(line)
        if not m or line.lstrip().startswith("#"):
            out.append(line)
            continue
        indent = len(m.group(1))
        key = m.group(2)
        rest = m.group(4) if m.group(4) is not None else ""
        while stack and stack[-1][0] >= indent:
            stack.pop()
        current_path = [k for _, k in stack] + [key]
        if current_path == target:
            found = True
            new_line = f"{m.group(1)}{key}: {value}"
            if new_line != line:
                changed = True
            out.append(new_line)
        else:
            out.append(line)
        # Um mapa começa quando não há valor escalar após ':' (ignorando comentário)
        if rest.strip() == "" or rest.strip().startswith("#"):
            stack.append((indent, key))
    if found and changed:
        atomic_write_text(path, "\n".join(out) + "\n")
    return found and changed


def set_yaml_list(path: Path, yaml_path: tuple[str, ...], values: list[str]) -> bool:
    """Substitui uma lista YAML simples (bloco "- item" ou "[]") por caminho de chaves."""
    if not path.exists():
        return False
    raw = path.read_text(encoding="utf-8", errors="replace")
    lines = raw.splitlines()
    key_re = re.compile(r"^(\s*)([A-Za-z0-9_.\-]+):(\s*(.*))?$")
    stack: list[tuple[int, str]] = []
    target = list(yaml_path)
    out: list[str] = []
    found = False
    changed = False
    i = 0
    while i < len(lines):
        line = lines[i]
        m = key_re.match(line)
        if not m or line.lstrip().startswith("#"):
            out.append(line)
            i += 1
            continue
        indent = len(m.group(1))
        key = m.group(2)
        rest = (m.group(4) or "").strip()
        while stack and stack[-1][0] >= indent:
            stack.pop()
        cur = [k for _, k in stack] + [key]
        if cur == target:
            found = True
            old_block = [line]
            i += 1
            # consome itens de lista existentes (linhas mais indentadas comecando com '-')
            while i < len(lines):
                nxt = lines[i]
                nindent = len(nxt) - len(nxt.lstrip(" "))
                if nxt.strip().startswith("-") and nindent > indent:
                    old_block.append(nxt)
                    i += 1
                else:
                    break
            pad = m.group(1)
            if values:
                new_block = [f"{pad}{key}:"] + [f"{pad}  - {v}" for v in values]
            else:
                new_block = [f"{pad}{key}: []"]
            if old_block != new_block:
                changed = True
            out.extend(new_block)
            continue
        out.append(line)
        if rest == "" or rest.startswith("#"):
            stack.append((indent, key))
        i += 1
    if found and changed:
        atomic_write_text(path, "\n".join(out) + "\n")
    return found and changed


def set_conf_scalar(path: Path, key: str, value: str) -> bool:
    """Substitui uma chave top-level em arquivos HOCON/.properties (key=value)."""
    if not path.exists():
        return False
    raw = path.read_text(encoding="utf-8", errors="replace")
    lines = raw.splitlines()
    pattern = re.compile(rf"^(\s*){re.escape(key)}(\s*[=:]\s*)(.*)$")
    found = False
    changed = False
    out: list[str] = []
    for line in lines:
        m = pattern.match(line)
        if m and m.group(1) == "":
            found = True
            new_line = f"{key}{m.group(2)}{value}"
            if new_line != line:
                changed = True
            out.append(new_line)
        else:
            out.append(line)
    if found and changed:
        atomic_write_text(path, "\n".join(out) + "\n")
    return found and changed


# --------------------------------------------------------------------------- #
# Java
# --------------------------------------------------------------------------- #
def find_java() -> str:
    java_home = os.environ.get("JAVA_HOME")
    if java_home:
        cand = Path(java_home) / "bin" / ("java.exe" if os.name == "nt" else "java")
        if cand.exists():
            return str(cand)
    found = shutil.which("java")
    if not found:
        raise RuntimeError(
            "Java não encontrado no PATH. O devcontainer usa a imagem Java 25; "
            "instale o JDK 25 para rodar localmente."
        )
    return found


def java_major(java: str) -> int | None:
    try:
        r = subprocess.run([java, "-version"], capture_output=True, text=True, timeout=30)
        text = (r.stderr or "") + (r.stdout or "")
        m = re.search(r'version "(\d+)(?:\.(\d+))?', text)
        if not m:
            return None
        major = int(m.group(1))
        if major == 1 and m.group(2):
            major = int(m.group(2))
        return major
    except Exception:  # noqa: BLE001
        return None


# --------------------------------------------------------------------------- #
# Mods
# --------------------------------------------------------------------------- #
def _rewrite_jar(path: Path, transform) -> bool:
    """Reescreve um jar aplicando transform(name, data) -> bytes|None (None remove a entrada)."""
    tmp = path.with_name(path.name + ".patch")
    changed = False
    with zipfile.ZipFile(path, "r") as src, \
            zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED) as dst:
        for info in src.infolist():
            data = src.read(info.filename)
            new_data = transform(info.filename, data)
            if new_data is None:
                changed = True
                continue
            if new_data != data:
                changed = True
            zi = zipfile.ZipInfo(info.filename, date_time=info.date_time)
            zi.compress_type = info.compress_type
            zi.external_attr = info.external_attr
            dst.writestr(zi, new_data)
    if not changed:
        tmp.unlink(missing_ok=True)
        return False
    os.replace(tmp, path)
    return True


def patch_mod_jar(filename: str, path: Path) -> bool:
    """Correções de compatibilidade em jars oficiais (documentadas por mod).

    - anti-esp V2.1.2.R (fabric-26.4): fabric.mod.json declara minecraft "26.4" exato,
      embora o Modrinth o liste para 26.4.1; trocamos por um range compatível.
    - lazyyyyy 0.16.8: container com jars internos para 1.20.1/1.21.1/26.x usando o mesmo
      id; o Fabric Loader escolhe o de 1.21.1 e falha. Mantemos só o jar de 26.x.
    """
    if filename == "anti-esp-V2.1.2.R-fabric-26.4.jar":
        def _fix_meta(name: str, data: bytes) -> bytes:
            if name != "fabric.mod.json":
                return data
            meta = json.loads(data.decode("utf-8-sig"))
            depends = meta.get("depends") or {}
            if depends.get("minecraft") == "26.4":
                depends["minecraft"] = ">=26.4 <26.5"
                meta["depends"] = depends
                return json.dumps(meta, ensure_ascii=False).encode("utf-8")
            return data
        return _rewrite_jar(path, _fix_meta)

    if filename == "lazyyyyy-0.16.8.jar":
        def _drop_legacy(name: str, data: bytes) -> bytes | None:
            if name.startswith("META-INF/jars/lazyyyyy-0.16.8-fabric-"):
                if name.endswith("-20.1.jar") or name.endswith("-21.1.jar"):
                    return None
            return data
        return _rewrite_jar(path, _drop_legacy)

    return False


def sync_mods(verbose: bool = True, force: bool = False) -> dict:
    """Sincroniza mods/ com o lock. Respeita mods desativados (.disabled) e removidos."""
    lock = load_lock()
    MODS_DIR.mkdir(parents=True, exist_ok=True)
    removed = set(_read_json(MODS_DIR / REMOVED_FILE, []))
    old_manifest: dict = _read_json(MODS_DIR / MANIFEST_FILE, {})
    patched: dict = _read_json(MODS_DIR / PATCHED_FILE, {})
    new_manifest: dict = {}
    downloaded: list[str] = []
    disabled: list[str] = []

    def _matches(path: Path, expected: str, filename: str) -> bool:
        h = sha_file(path, "sha512").lower()
        if h == expected:
            return True
        recorded = str(patched.get(filename) or "").lower()
        return bool(recorded) and h == recorded

    def _ensure_patched(path: Path, filename: str, expected: str) -> None:
        h = sha_file(path, "sha512").lower()
        if h != expected:
            return  # já está na versão corrigida
        if patch_mod_jar(filename, path):
            patched[filename] = sha_file(path, "sha512").lower()
            if verbose:
                log(f"mod {filename}: correção de compatibilidade aplicada")

    for mod in lock["mods"]:
        slug = mod["slug"]
        filename = mod["filename"]
        target = MODS_DIR / filename
        disabled_path = MODS_DIR / (filename + ".disabled")
        expected = mod["sha512"].lower()

        if slug in removed:
            # Usuário removeu este mod opcional pelo painel: não baixar de novo.
            target.unlink(missing_ok=True)
            disabled_path.unlink(missing_ok=True)
            continue

        if force and slug not in removed:
            target.unlink(missing_ok=True)

        enabled_ok = target.exists() and _matches(target, expected, filename)
        disabled_ok = disabled_path.exists() and _matches(disabled_path, expected, filename)

        if enabled_ok:
            if disabled_ok:
                disabled_path.unlink(missing_ok=True)
            _ensure_patched(target, filename, expected)
            new_manifest[slug] = {"file": filename, "disabled": False}
            continue
        if disabled_ok:
            if target.exists():
                target.unlink(missing_ok=True)
            _ensure_patched(disabled_path, filename, expected)
            new_manifest[slug] = {"file": filename, "disabled": True}
            disabled.append(filename)
            continue

        # Precisa baixar. Se havia um .disabled inválido, mantém desativado.
        dest = disabled_path if (disabled_path.exists() and not target.exists()) else target
        if verbose:
            log(f"mod {slug}: baixando {filename}")
        if dest == target:
            disabled_path.unlink(missing_ok=True)
        else:
            target.unlink(missing_ok=True)
        ensure_download(mod["url"], dest, "sha512", expected, timeout=180)
        if patch_mod_jar(filename, dest):
            patched[filename] = sha_file(dest, "sha512").lower()
            if verbose:
                log(f"mod {filename}: correção de compatibilidade aplicada")
        downloaded.append(filename)
        is_disabled = dest == disabled_path
        new_manifest[slug] = {"file": filename, "disabled": is_disabled}
        if is_disabled:
            disabled.append(filename)

    # Remove arquivos gerenciados que saíram do lock (ex.: mod removido por incompatibilidade).
    current_files = {m["filename"] for m in lock["mods"]}
    for old_slug, info in (old_manifest or {}).items():
        if old_slug not in new_manifest and isinstance(info, dict):
            old_file = info.get("file")
            if old_file and old_file not in current_files:
                (MODS_DIR / old_file).unlink(missing_ok=True)
                (MODS_DIR / (old_file + ".disabled")).unlink(missing_ok=True)

    _write_json(MODS_DIR / MANIFEST_FILE, new_manifest)
    _write_json(MODS_DIR / PATCHED_FILE, patched)
    return {"total": len(lock["mods"]), "downloaded": downloaded, "disabled": disabled}


def playit_ensure(verbose: bool = True) -> Path | None:
    """Baixa o daemon do playit.gg (Linux x86_64) para .tools/playitd."""
    if os.name == "nt":
        return None
    dest = TOOLS_DIR / "playitd"
    try:
        ensure_download(PLAYIT_URL, dest, "sha256", PLAYIT_SHA256, timeout=180)
        os.chmod(dest, 0o755)
        return dest
    except Exception as exc:  # noqa: BLE001
        if verbose:
            log(f"AVISO: não foi possível instalar o playitd: {exc}")
        return None


# --------------------------------------------------------------------------- #
# Configurações do servidor
# --------------------------------------------------------------------------- #
def rcon_password() -> str:
    path = SERVER_DIR / ".rcon_password"
    if path.exists():
        pw = path.read_text(encoding="utf-8").strip()
        if pw:
            return pw
    pw = secrets.token_urlsafe(24)
    atomic_write_text(path, pw + "\n", mode=0o600)
    return pw


def ensure_launcher(lock: dict) -> None:
    launcher = lock["launcher"]
    ensure_download(launcher["url"], SERVER_DIR / launcher["filename"], "sha256", launcher["sha256"])


def ensure_eula() -> None:
    eula = SERVER_DIR / "eula.txt"
    if not eula.exists() or "eula=true" not in eula.read_text(encoding="utf-8", errors="replace"):
        atomic_write_text(eula, EULA_TEXT)


def _mem_total_mb() -> int:
    try:
        for line in Path("/proc/meminfo").read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("MemTotal:"):
                return int(line.split()[1]) // 1024
    except Exception:  # noqa: BLE001
        pass
    return 8192


def default_heap_sizes() -> tuple[str, str]:
    """Heurística de heap para ~50 jogadores: metade da RAM do Codespace, entre 2G e 10G.

    Pode ser sobrescrita por MC_XMS / MC_XMX (ex.: em Codespaces de 8 GB o padrão vira 1G/4G).
    """
    total = _mem_total_mb()
    xmx_mb = max(2048, min(10240, int(total * 0.5 / 256) * 256))
    xms_mb = 2048 if xmx_mb >= 3072 else 1024
    xmx = os.environ.get("MC_XMX") or f"{xmx_mb // 1024}G"
    xms = os.environ.get("MC_XMS") or f"{xms_mb // 1024}G"
    return xms, xmx


def ensure_server_properties() -> None:
    path = SERVER_DIR / "server.properties"
    pw = rcon_password()
    initial = {
        "motd": "Servidor Minecraft",
        "server-port": "25565",
        "server-ip": "127.0.0.1",
        "online-mode": "true",
        "enforce-secure-profile": "false",
        "enable-rcon": "true",
        "rcon.port": "25575",
        "rcon.password": pw,
        "max-players": "50",
        "view-distance": "8",
        "simulation-distance": "6",
        "difficulty": "normal",
        "gamemode": "survival",
        "pause-when-empty-seconds": "0",
        "white-list": "false",
        "enable-status": "true",
        "spawn-protection": "0",
    }
    if not path.exists():
        text = "\n".join(f"{k}={v}" for k, v in initial.items()) + "\n"
        atomic_write_text(path, text)
        return
    forced = {
        "enable-rcon": "true",
        "rcon.port": "25575",
        "rcon.password": pw,
        "server-port": "25565",
        "server-ip": "127.0.0.1",
        "online-mode": "true",
        "enforce-secure-profile": "false",
    }
    # Atualiza o padrão antigo (20) para 50 sem sobrescrever um valor escolhido no painel.
    current: dict[str, str] = {}
    try:
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            if "=" in line and not line.lstrip().startswith(("#", "!")):
                k, v = line.split("=", 1)
                current[k.strip()] = v.strip()
    except OSError:
        pass
    if "max-players" not in current or current.get("max-players") == "20":
        forced["max-players"] = "50"
    # Anarquico: sem protecao de spawn (pode construir/quebrar no spawn).
    if "spawn-protection" not in current or current.get("spawn-protection") == "16":
        forced["spawn-protection"] = "0"
    defaults = {k: v for k, v in initial.items() if k not in forced}
    set_properties(path, forced, add_missing=defaults)


def _java_boot_args() -> list[str]:
    xms, xmx = default_heap_sizes()
    return [
        f"-Xms{xms}",
        f"-Xmx{xmx}",
        "-Dfile.encoding=UTF-8",
        "-Duser.language=en",
        "-Duser.country=US",
        "-jar",
        LAUNCHER_NAME,
        "--nogui",
    ]


def _seed_configs_present() -> bool:
    return (
        (CONFIG_DIR / "Geyser-Fabric" / "config.yml").exists()
        and (CONFIG_DIR / "floodgate" / "config.yml").exists()
        and (CONFIG_DIR / "EasyAuth" / "main.conf").exists()
        # Configs dos mods de voz/skin: se faltarem, roda o boot curto para gerá-los.
        and (CONFIG_DIR / "voicechat" / "voicechat-server.properties").exists()
        and (CONFIG_DIR / "bedrock-simple-voice" / "server.properties").exists()
        and (CONFIG_DIR / "skinrestorer" / "config.json").exists()
    )


def seed_boot() -> None:
    """Primeiro boot curto para gerar configs (Geyser, Floodgate, EasyAuth, etc.)."""
    java = find_java()
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    log_path = LOG_DIR / "bootstrap-seed.log"
    log("gerando configurações iniciais (primeiro boot, pode levar ~1-2 min)...")
    cmd = [java, *_java_boot_args()]
    env = dict(os.environ)
    env.setdefault("JAVA_TOOL_OPTIONS", "")
    t0 = time.time()
    with log_path.open("w", encoding="utf-8", errors="replace") as logf:
        proc = subprocess.Popen(
            cmd,
            cwd=str(SERVER_DIR),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            env=env,
        )
        tail: list[str] = []
        ready = False
        timed_out = False
        assert proc.stdout is not None and proc.stdin is not None
        import threading

        def _pump() -> None:
            for line in proc.stdout:
                logf.write(line)
                logf.flush()
                tail.append(line.rstrip("\n"))
                if len(tail) > 60:
                    del tail[0]

        reader = threading.Thread(target=_pump, daemon=True)
        reader.start()
        while time.time() - t0 < 420:
            if any("Done (" in line for line in tail):
                ready = True
                break
            if proc.poll() is not None:
                break
            time.sleep(0.5)
        if not ready and proc.poll() is None:
            timed_out = True
        if ready:
            try:
                proc.stdin.write("stop\n")
                proc.stdin.flush()
            except OSError:
                pass
            try:
                proc.wait(timeout=120)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    proc.kill()
        else:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    proc.kill()
        reader.join(timeout=5)
    if not ready:
        detail = "\n".join(tail[-25:])
        reason = "tempo esgotado" if timed_out else "o processo terminou antes de ficar pronto"
        raise RuntimeError(
            f"Falha no boot inicial ({reason}). Veja {log_path}. Últimas linhas:\n{detail}"
        )
    log(f"configurações geradas em {time.time() - t0:.1f}s")


def apply_configs() -> None:
    """Ajusta configs dos mods para o modo online + Floodgate + EasyAuth + anti-cheat."""
    changed: list[str] = []

    geyser = CONFIG_DIR / "Geyser-Fabric" / "config.yml"
    geyser_transport = os.environ.get("GEYSER_TRANSPORT", "nethernet")
    for path, value in (
        (("bedrock", "port"), os.environ.get("BEDROCK_PORT", "19132")),
        # Bedrock 26.60+ (mobile/console) conecta via NetherNet (TCP signaling + UDP WebRTC).
        # O tunel playit "Geyser or WaterdogPE" (NetherNet) exige NXS + advertise-addresses.
        (("bedrock", "transport"), geyser_transport),
        (("bedrock", "clone-remote-port"), "false"),
        (("java", "auth-type"), "floodgate"),
    ):
        try:
            if set_yaml_scalar(geyser, path, value):
                changed.append(f"Geyser {'/'.join(path)}={value}")
        except Exception as exc:
            log(f"AVISO: nao foi possivel ajustar Geyser {'.'.join(path)}: {exc}")

    # Playit NetherNet: signaling externo (NXS) + endereco publico UDP do tunel.
    # Sem o token privado do tunel, o Geyser nao registra no signaling do playit e o Bedrock mobile falha.
    geyser_nxs_token = os.environ.get("GEYSER_NXS_TOKEN", "").strip()
    geyser_nxs_endpoint = os.environ.get("GEYSER_NXS_ENDPOINT", "https://nethernet.playit.gg").strip()
    geyser_advertise = [a.strip() for a in os.environ.get(
        "GEYSER_ADVERTISE_ADDRESSES", "147.185.221.221:38821"
    ).split(",") if a.strip()]
    if geyser_transport in {"nethernet", "both"}:
        for path, value in (
            (("bedrock", "signaling", "mode"), "nxs"),
            (("bedrock", "signaling", "stun-discovery"), "false"),
            (("bedrock", "signaling", "nxs", "endpoint"), geyser_nxs_endpoint),
        ):
            try:
                if set_yaml_scalar(geyser, path, value):
                    changed.append(f"Geyser {'/'.join(path)}={value}")
            except Exception as exc:
                log(f"AVISO: nao foi possivel ajustar Geyser {'.'.join(path)}: {exc}")
        try:
            if set_yaml_list(geyser, ("bedrock", "signaling", "advertise-addresses"), geyser_advertise):
                changed.append("Geyser bedrock.signaling.advertise-addresses=" + ",".join(geyser_advertise))
        except Exception as exc:
            log(f"AVISO: nao foi possivel ajustar advertise-addresses: {exc}")
        if geyser_nxs_token:
            try:
                if set_yaml_scalar(geyser, ("bedrock", "signaling", "nxs", "token"), geyser_nxs_token):
                    changed.append("Geyser bedrock.signaling.nxs.token=***")
            except Exception as exc:
                log(f"AVISO: nao foi possivel ajustar token NXS: {exc}")
        else:
            # mantem token ja gravado no config; so avisa se estiver vazio
            try:
                raw = geyser.read_text(encoding="utf-8", errors="replace")
                has_token = re.search(r"(?m)^\s+token:\s*['\"]?[^'\"\s][^'\"]*['\"]?\s*$", raw)
                if not has_token:
                    log("AVISO: GEYSER_NXS_TOKEN nao definido e token vazio no Geyser; Bedrock mobile (NetherNet/playit) pode falhar.")
            except OSError:
                pass

    ea_main = CONFIG_DIR / "EasyAuth" / "main.conf"
    for key, value in (
        ("premium-auto-login", "true"),
        ("floodgate-auto-login", "true"),
        ("vanish-until-auth", "false"),
    ):
        try:
            if set_conf_scalar(ea_main, key, value):
                changed.append("EasyAuth:" + key)
        except Exception as exc:  # noqa: BLE001
            log(f"AVISO: nao foi possivel ajustar EasyAuth {key}: {exc}")

    ea_ext = CONFIG_DIR / "EasyAuth" / "extended.conf"
    try:
        if set_conf_scalar(ea_ext, "min-password-length", "6"):
            changed.append("EasyAuth:min-password-length")
    except Exception as exc:  # noqa: BLE001
        log(f"AVISO: nao foi possivel ajustar EasyAuth extended: {exc}")

    floodgate = CONFIG_DIR / "floodgate" / "config.yml"
    try:
        if set_yaml_scalar(floodgate, ("username-prefix",), '"."'):
            changed.append("Floodgate:username-prefix")
    except Exception as exc:  # noqa: BLE001
        log(f"AVISO: nao foi possivel ajustar Floodgate: {exc}")

    # ServerCore: ativa o ajuste dinamico (reduz distancia de visao/simulacao e mobcap sob lag).
    # Perfil para ~50 jogadores: prioriza estabilidade (menos lag) sem alterar gameplay.
    servercore = CONFIG_DIR / "servercore" / "config.yml"
    for ypath, value in (
        (("dynamic", "enabled"), "true"),
        (("dynamic", "target-mspt"), "40"),
        (("features", "lobotomize-villagers", "enabled"), "true"),
        (("features", "lobotomize-villagers", "tick-interval"), "20"),
    ):
        try:
            if set_yaml_scalar(servercore, ypath, value):
                changed.append("ServerCore:" + ".".join(ypath))
        except Exception as exc:  # noqa: BLE001
            log(f"AVISO: nao foi possivel ajustar ServerCore: {exc}")

    # FastStats (metricas anonimas): desligado por padrao.
    faststats = CONFIG_DIR / "faststats" / "config.properties"
    for key, value in (
        ("enabled", "false"),
        ("submitMetrics", "false"),
        ("submitAdditionalMetrics", "false"),
        ("submitErrors", "false"),
    ):
        try:
            if set_conf_scalar(faststats, key, value):
                changed.append("FastStats:" + key)
        except Exception as exc:  # noqa: BLE001
            log(f"AVISO: nao foi possivel ajustar FastStats: {exc}")

    # Simple Voice Chat: porta UDP local + host publico do tunel playit.gg.
    # Sem voice_host os clientes tentariam conectar no host do Minecraft na porta 24454.
    vc_server = CONFIG_DIR / "voicechat" / "voicechat-server.properties"
    voice_host = os.environ.get("VOICE_HOST", DEFAULT_VOICE_HOST).strip()
    try:
        for key in set_properties(
            vc_server,
            {"port": VOICE_PORT, "voice_host": voice_host, "force_voice_chat": "false"},
        ):
            changed.append("VoiceChat:" + key)
    except Exception as exc:  # noqa: BLE001
        log(f"AVISO: nao foi possivel ajustar Simple Voice Chat: {exc}")

    # ------------------------------------------------------------------
    # Anti-cheat / protecao (estilo anarquico, sem hack/exploit)
    # Objetivo: bloquear hacks, xray, dupes/exploits e grief tecnico por bug;
    # NAO bloquear gameplay legitimo (PvP normal, TNT, grief manual, clientes vanilla/modded).
    # ------------------------------------------------------------------

    # Sentry: corrige config.yml corrompido (em alguns boots foi sobrescrito com conteudo do Floodgate).
    sentry_cfg = CONFIG_DIR / "sentry" / "config.yml"
    try:
        if sentry_cfg.exists():
            txt = sentry_cfg.read_text(encoding="utf-8", errors="replace")
            # Detecta o conteudo do Floodgate (sintoma: tem 'key-file-name' e 'username-prefix' sem 'lockdown').
            if "key-file-name" in txt and "lockdown:" not in txt:
                sentry_cfg.unlink(missing_ok=True)
                changed.append("Sentry:config.yml(reset-corrompido)")
        if not sentry_cfg.exists():
            atomic_write_text(
                sentry_cfg,
                "# Sentry config (gerado pelo bootstrap)\n"
                "debug: false\n"
                "lockdown:\n"
                "  enabled: false\n"
                '  reason: "Servidor em lockdown, aguarde."\n'
                "prime:\n"
                "  enabled: true\n"
                "  prime-colors: true\n"
                '  license-key: ""\n'
                "  alternate-endpoint: false\n",
            )
            changed.append("Sentry:config.yml(default)")
    except Exception as exc:  # noqa: BLE001
        log(f"AVISO: nao foi possivel ajustar Sentry config.yml: {exc}")

    # Sentry anti-bot: ligado (protege contra bot raid) sem travar entrada normal.
    # Limites um pouco mais folgados para nao bloquear pico legitimo de entrada (50 jogadores).
    antibot = CONFIG_DIR / "sentry" / "modules" / "anti-bot.yml"
    try:
        for ypath, value in (
            (("module-enabled",), "true"),
            (("limits", "max-second", "same-ip"), "2"),
            (("limits", "max-second", "other-ip"), "8"),
            (("risk-modes", "low-risk", "connections"), "4"),
            (("risk-modes", "medium-risk", "connections"), "8"),
            (("risk-modes", "high-risk", "connections"), "14"),
            (("risk-modes", "under-attack", "connections"), "24"),
        ):
            if set_yaml_scalar(antibot, ypath, value):
                changed.append("SentryAntiBot:" + ".".join(ypath))
    except Exception as exc:  # noqa: BLE001
        log(f"AVISO: nao foi possivel ajustar Sentry anti-bot: {exc}")

    # Sentry hack-blocker: detecta/expulsa clientes de hack conhecidos (xray/freecam/autoclicker/wurst/meteor etc).
    # Requer Sentry Prime para funcionar plenamente; manter ligado nao prejudica.
    hack = CONFIG_DIR / "sentry" / "modules" / "hack-blocker.yml"
    try:
        for ypath, value in (
            (("module-enabled",), "true"),
            (("permission-bypass",), "true"),
            (("when",), '"JOIN"'),
            (("check-world-change",), "false"),
        ):
            if set_yaml_scalar(hack, ypath, value):
                changed.append("SentryHack:" + ".".join(ypath))
    except Exception as exc:  # noqa: BLE001
        log(f"AVISO: nao foi possivel ajustar Sentry hack-blocker: {exc}")

    # Sentry client-blocker: DESLIGADO (servidor e modded/Fabric; bloquear Forge/Fabric/Lunar/Badlion quebraria jogadores legitimos).
    client_blocker = CONFIG_DIR / "sentry" / "modules" / "client-blocker.yml"
    try:
        if set_yaml_scalar(client_blocker, ("module-enabled",), "false"):
            changed.append("SentryClientBlocker:module-enabled")
    except Exception as exc:  # noqa: BLE001
        log(f"AVISO: nao foi possivel ajustar Sentry client-blocker: {exc}")

    # Sentry anti-vpn: DESLIGADO (anarquico; VPN e comum/legitimo).
    antivpn = CONFIG_DIR / "sentry" / "modules" / "anti-vpn.yml"
    try:
        if set_yaml_scalar(antivpn, ("module-enabled",), "false"):
            changed.append("SentryAntiVpn:module-enabled")
    except Exception as exc:  # noqa: BLE001
        log(f"AVISO: nao foi possivel ajustar Sentry anti-vpn: {exc}")

    # Sentry item-control: ligado para sanitizar itens impossiveis/exploit (pocoes/encantos/atributos bugados).
    # Nao remove item por padrao (apenas saneia) para nao punir gameplay legitimo.
    itemctl = CONFIG_DIR / "sentry" / "modules" / "item-control.yml"
    try:
        for ypath, value in (
            (("module-enabled",), "true"),
            (("observe-only",), "false"),
        ):
            if set_yaml_scalar(itemctl, ypath, value):
                changed.append("SentryItemControl:" + ".".join(ypath))
    except Exception as exc:  # noqa: BLE001
        log(f"AVISO: nao foi possivel ajustar Sentry item-control: {exc}")

    # Sentry security-patches: ligado (mitigacoes basicas).
    secpatch = CONFIG_DIR / "sentry" / "modules" / "security-patches.yml"
    try:
        if set_yaml_scalar(secpatch, ("module-enabled",), "true"):
            changed.append("SentrySecurityPatches:module-enabled")
    except Exception as exc:  # noqa: BLE001
        log(f"AVISO: nao foi possivel ajustar Sentry security-patches: {exc}")

    # Sentry OP protection: desligado (dono gerencia manualmente; nao queremos travar operador legitimo).
    opprot = CONFIG_DIR / "sentry" / "modules" / "op-protection.yml"
    try:
        if set_yaml_scalar(opprot, ("module-enabled",), "false"):
            changed.append("SentryOpProtection:module-enabled")
    except Exception as exc:  # noqa: BLE001
        log(f"AVISO: nao foi possivel ajustar Sentry op-protection: {exc}")

    # Sentry fog-of-war: ligado por padrao (anti player-ESP/wallhack). Requer Prime; seguro manter.
    fog = CONFIG_DIR / "sentry" / "modules" / "fog-of-war.yml"
    try:
        if set_yaml_scalar(fog, ("module-enabled",), "true"):
            changed.append("SentryFogOfWar:module-enabled")
    except Exception as exc:  # noqa: BLE001
        log(f"AVISO: nao foi possivel ajustar Sentry fog-of-war: {exc}")

    # PandaAntiExploit: mitiga exploits de rede/combat/bloco (sem afetar PvP/construcao normal).
    panda_exploit = CONFIG_DIR / "PandaAntiExploit.json"
    try:
        if panda_exploit.exists():
            p = json.loads(panda_exploit.read_text(encoding="utf-8"))
            # Mantem protecoes seguras; nao mexe em placement distance/angle (pode atrapalhar construcao legitima).
            p.setdefault("packet", {})["preventBlockBreakExploits"] = True
            p["packet"]["patchSoundExploits"] = True
            p["packet"]["removeTeleportData"] = True
            p["packet"]["removeHealthTags"] = True
            p["packet"]["removeHealthTagsFromMobs"] = True
            p["packet"]["checkBookNBTSize"] = True
            p.setdefault("combat", {})["preventWallHit"] = True
            p["combat"]["checkHitDistance"] = True
            p["combat"]["checkHitAngle"] = True
            p["combat"]["fixAttributeSwap"] = True
            # Lenience um pouco mais tolerante para lag/crossplay.
            if float(p["combat"].get("reachLeniency", 1.0)) < 1.0:
                p["combat"]["reachLeniency"] = 1.0
            if float(p["combat"].get("maxHitAngle", 70.0)) < 70.0:
                p["combat"]["maxHitAngle"] = 70.0
            p.setdefault("blockPlacement", {})["preventAirPlacement"] = True
            p["blockPlacement"]["preventLongRangeBlockBreaking"] = True
            p["blockPlacement"]["preventLongRangeBlockUsage"] = True
            _write_json(panda_exploit, p)
            changed.append("PandaAntiExploit:hardening")
    except Exception as exc:  # noqa: BLE001
        log(f"AVISO: nao foi possivel ajustar PandaAntiExploit: {exc}")

    # PandaAntiDupe/PandaAntiLag (config combinado): limitar exploits de lag/dupe sem quebrar farms normais.
    panda_lag = CONFIG_DIR / "PandaAntiLag.json"
    try:
        if panda_lag.exists():
            p = json.loads(panda_lag.read_text(encoding="utf-8"))
            # Mantem limites razoaveis para 50 jogadores; evita abuso extremo sem matar farms comuns.
            p["projectileMax"] = max(100, int(p.get("projectileMax", 150)))
            p["maxEnderPearlsPerPlayer"] = min(int(p.get("maxEnderPearlsPerPlayer", 20)), 64)
            p["maxPortalLoadsPerPlayer"] = min(int(p.get("maxPortalLoadsPerPlayer", 10)), 20)
            p["waitForChunksBeforePlayerTick"] = True
            p["waitForChunksBeforePlayerMove"] = True
            _write_json(panda_lag, p)
            changed.append("PandaAntiLag:limits")
    except Exception as exc:  # noqa: BLE001
        log(f"AVISO: nao foi possivel ajustar PandaAntiLag: {exc}")

    # Anti-ESP: anti-xray subterraneo (esconde minerios/blocos valiosos fora da visao).
    # Mantem equilibrio para nao sobrecarregar CPU.
    antiesp = CONFIG_DIR / "Anti Esp" / "Main.toml"
    try:
        if antiesp.exists():
            t = antiesp.read_text(encoding="utf-8", errors="replace")
            repl = {
                "hide_ores": "true",
                "hide_ancient_debris": "true",
                "hide_block_entities": "true",
                "hide_underground": "true",
                "hide_unseen_caves": "true",
                "show_exposed_ores": "true",
                "strict_block_visibility": "true",
                "hide_entities": "true",
                "hide_other_projectiles": "false",
            }
            for k, v in repl.items():
                t2 = re.sub(rf"(?m)^({re.escape(k)}\s*=\s*).*$", rf"\1{v}", t)
                if t2 != t:
                    changed.append(f"AntiESP:{k}")
                    t = t2
            atomic_write_text(antiesp, t)
    except Exception as exc:  # noqa: BLE001
        log(f"AVISO: nao foi possivel ajustar Anti-ESP: {exc}")

    if changed:
        log("configs ajustados: " + ", ".join(changed))
    else:
        log("configs ja estavam ajustados")


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #
def run_full(force_mods: bool = False) -> None:
    t0 = time.time()
    SERVER_DIR.mkdir(parents=True, exist_ok=True)
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    lock = load_lock()

    ensure_launcher(lock)
    ensure_eula()
    ensure_server_properties()

    stats = sync_mods(verbose=True, force=force_mods)
    log(f"mods: {stats['total']} no lock | baixados agora: {len(stats['downloaded'])} | desativados: {len(stats['disabled'])}")

    if os.name != "nt":
        playit_ensure()

    if not _seed_configs_present():
        seed_boot()
    apply_configs()

    marker = {
        "minecraft": lock["minecraft"],
        "fabric_loader": lock["fabric_loader"],
        "bootstrapped_at": int(time.time()),
        "mods": stats["total"],
    }
    _write_json(SERVER_DIR / BOOTSTRAPPED_MARKER, marker)
    jm = java_major(find_java())
    if jm is not None and jm < 25:
        log(f"AVISO: Java {jm} detectado; o Minecraft 26.4.1 exige Java 25+.")
    log(f"pronto em {time.time() - t0:.1f}s | servidor em {SERVER_DIR}")


def main() -> int:
    ap = argparse.ArgumentParser(description="Bootstrap do servidor Fabric")
    ap.add_argument("--mods-only", action="store_true", help="apenas sincroniza mods")
    ap.add_argument("--force-mods", action="store_true", help="rebaixa todos os mods do lock")
    args = ap.parse_args()
    try:
        if args.mods_only:
            MODS_DIR.mkdir(parents=True, exist_ok=True)
            stats = sync_mods(verbose=True, force=args.force_mods)
            log(f"mods sincronizados: {stats}")
            return 0
        run_full(force_mods=args.force_mods)
        return 0
    except Exception as exc:  # noqa: BLE001
        log(f"ERRO: {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
