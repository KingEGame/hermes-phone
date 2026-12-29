"""Model files for the phone's own LLM (MATE-L1): the PC hands over a GGUF, the phone keeps it.

The conversational Mate runs on the phone (llama.cpp via ``llama.rn``), so the phone needs the weights
without any store or cloud: the owner drops ``*.gguf`` files into one folder on this PC and the app
downloads them over the same TLS bridge it already trusts (Wi-Fi at home, Tailscale outside).

* ``GET /v1/models/local`` lists that folder: ``name``, ``size``, ``sha256``, ``recommended``. The hash lets
  the phone verify a finished download (a 1 GB file over Wi-Fi is exactly where one flipped byte hides)
  and recognise a file it already holds.
* ``GET /v1/models/local/{name}`` streams one file; ``web.FileResponse`` answers ``Range`` requests, so an
  interrupted download resumes where it stopped.

Read-only and path-safe by construction: a name is one plain file name matching ``NAME_RE`` (no slash, no
dot-dot, ``.gguf`` only) looked up *inside* the folder; the folder itself never appears in a response. The
folder is the owner's own (``PHONE_BRIDGE_MODELS_DIR`` or ``~/.hermes/phone_bridge/local_models``), so a
symlink in it to a model kept elsewhere is allowed — the owner put it there.
"""

from __future__ import annotations

import hashlib
import os
import re
from pathlib import Path
from typing import Any, Optional

NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.gguf$")
MAX_ITEMS = 50
_HASH_CHUNK = 4 * 1024 * 1024
_SHA_RE = re.compile(r"^[0-9a-f]{64}$")

# (resolved path, size, mtime_ns) -> (sha256, md5): hashing a 1 GB model takes seconds, the list is polled.
_DIGEST_CACHE: dict[tuple[str, int, int], tuple[str, str]] = {}


def default_dir() -> Path:
    override = (os.environ.get("PHONE_BRIDGE_MODELS_DIR") or "").strip()
    if override:
        return Path(os.path.expanduser(override))
    return Path.home() / ".hermes" / "phone_bridge" / "local_models"


def valid_name(name: Any) -> bool:
    return isinstance(name, str) and NAME_RE.match(name) is not None and ".." not in name


def is_recommended(name: str) -> bool:
    """The model the spike measured (Qwen3 1.7B, Q4_K_M): the app preselects it."""
    low = name.lower()
    return "qwen3-1.7b" in low and "q4_k_m" in low


def resolve(root: Path | str | None, name: Any) -> Optional[Path]:
    """The model file ``name`` inside ``root``, or None (bad name, missing, not a regular file)."""
    if not valid_name(name):
        return None
    base = Path(root) if root is not None else default_dir()
    path = base / str(name)
    try:
        if not path.is_file():
            return None
    except OSError:
        return None
    return path


def digests_of(path: Path) -> Optional[tuple[str, str]]:
    """``(sha256, md5)`` hex of the file in one pass; a ``<name>.sha256`` sidecar (``<hex>`` or ``<hex>  <name>``)
    overrides the sha256 only. The md5 is for the phone: expo-file-system hashes natively with md5 only, and a
    1 GB model must be checked without pulling it through JS."""
    try:
        st = path.stat()
    except OSError:
        return None
    key = (str(path), st.st_size, st.st_mtime_ns)
    hit = _DIGEST_CACHE.get(key)
    if hit is None:
        sha, md5 = hashlib.sha256(), hashlib.md5(usedforsecurity=False)
        try:
            with path.open("rb") as fh:
                while True:
                    chunk = fh.read(_HASH_CHUNK)
                    if not chunk:
                        break
                    sha.update(chunk)
                    md5.update(chunk)
        except OSError:
            return None
        hit = (sha.hexdigest(), md5.hexdigest())
        _DIGEST_CACHE[key] = hit
    sidecar = path.with_name(path.name + ".sha256")
    try:
        first = sidecar.read_text(encoding="utf-8", errors="replace").split()
        if first and _SHA_RE.match(first[0].lower()):
            return first[0].lower(), hit[1]
    except OSError:
        pass
    return hit


def sha256_of(path: Path) -> Optional[str]:
    both = digests_of(path)
    return both[0] if both else None


def list_models(root: Path | str | None) -> dict[str, Any]:
    """``{"items": [...], "available": bool}``; ``available`` is False when the folder does not exist."""
    base = Path(root) if root is not None else default_dir()
    if not base.is_dir():
        return {"items": [], "available": False}
    items: list[dict[str, Any]] = []
    try:
        names = sorted(p.name for p in base.iterdir())
    except OSError:
        return {"items": [], "available": False}
    for name in names:
        if len(items) >= MAX_ITEMS:
            break
        path = resolve(base, name)
        if path is None:
            continue
        try:
            st = path.stat()
        except OSError:
            continue
        digest = digests_of(path)
        if digest is None:
            continue
        items.append({
            "name": name,
            "size": st.st_size,
            "sha256": digest[0],
            "md5": digest[1],
            "modified": int(st.st_mtime),
            "recommended": is_recommended(name),
        })
    return {"items": items, "available": True}
