"""Artifact preview: the one file a tool call pointed at, read-only.

A transcript row can carry ``toolDetails[{name, args}]``; when the arguments name a file, the phone
offers an "Open" button. This module decides what the bridge will serve:

* files inside the folders of the PC's projects (``projects.db`` via :class:`projects.ProjectIndex`)
  — the same folders a phone chat is allowed to work in;
* the gateway cache (``~/.hermes/cache``) only when the path came from a tool argument
  (``source=tool``), never for a handmade path;
* nothing else. Every candidate goes through ``realpath`` before the prefix check, so ``..`` and
  symlinks pointing outside a root are refused (the same rule ``/v1/media`` uses).

Text previews are capped at :data:`MAX_TEXT_BYTES`; images are always streamed as a file.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Iterable, Optional

MAX_TEXT_BYTES = 200 * 1024           # a modal, not a file manager
IMAGE_SUFFIXES = (".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".heic", ".heif", ".avif")


class Rejected(Exception):
    """A refusal with the HTTP status the route answers with."""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def cache_root() -> Path:
    """The gateway's own cache (tests point ``PHONE_BRIDGE_CACHE_DIR`` at a temp copy)."""
    raw = os.environ.get("PHONE_BRIDGE_CACHE_DIR") or os.path.expanduser("~/.hermes/cache")
    return Path(os.path.realpath(os.path.expanduser(raw)))


def _real(raw: str) -> Path:
    return Path(os.path.realpath(os.path.expanduser(raw)))


def _inside(target: Path, roots: Iterable[Path]) -> bool:
    for root in roots:
        if target == root or root in target.parents:
            return True
    return False


def resolve(raw: Optional[str], roots: Iterable[str], *, allow_cache: bool = False) -> Path:
    """The file to serve, or :class:`Rejected` (400 empty path, 403 outside, 404 missing)."""
    path = (raw or "").strip()
    if not path:
        raise Rejected(400, "VALIDATION_ERROR", "path is required")
    try:
        target = _real(path)
    except (OSError, ValueError):
        raise Rejected(400, "BAD_PATH", "unusable path") from None
    allowed = [_real(str(r)) for r in roots if str(r).strip()]
    if allow_cache:
        allowed.append(cache_root())
    if not _inside(target, allowed):
        raise Rejected(403, "FORBIDDEN", "file is outside the project folders")
    if not target.is_file():
        raise Rejected(404, "NOT_FOUND", "no such file")
    return target


def is_image(path: Path) -> bool:
    return path.suffix.lower() in IMAGE_SUFFIXES


def file_size(path: Path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        raise Rejected(404, "NOT_FOUND", "no such file") from None


def read_text(path: Path) -> str:
    """UTF-8 text preview; undecodable bytes become ``\\ufffd`` instead of failing the request."""
    size = file_size(path)
    if size > MAX_TEXT_BYTES:
        raise Rejected(413, "TOO_LARGE", f"file is larger than {MAX_TEXT_BYTES // 1024} KB — open it on the PC")
    try:
        return path.read_bytes().decode("utf-8", errors="replace")
    except OSError:
        raise Rejected(404, "NOT_FOUND", "no such file") from None
