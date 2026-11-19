"""PC themes for the phone: the catalog the desktop offers, and the one the owner picked.

``GET /v1/themes`` answers ``{current, themes[]}`` from the PC's own stores:

* ``<hermes home>/themes/*.{json,yaml,yml}`` — hand-authored theme packs (this feature's source of
  truth). A pack names itself with ``id`` (or ``name``); the file name is the fallback id, so
  ``themes/ember-night.json`` is the theme ``ember-night`` even if it only carries a pretty label.
* ``<hermes home>/dashboard-themes/*.yaml`` — user themes the owner installed for the Hermes
  dashboard (``hermes_cli/web_server_dashboard.py`` reads the same folder), so a theme installed on
  the PC shows up on the phone without copying it here.
* the Hermes built-in dashboard themes, as ids/labels/descriptions only (their palettes live in the
  dashboard frontend). A stock PC therefore never answers an empty list.

Earlier sources win a duplicate id, so a ``themes/`` pack shadows a built-in of the same name.

``current`` is the id in ``<hermes home>/settings.json`` (``"theme"``) when this feature has stored
a pick; otherwise the PC's own dashboard theme (``dashboard.theme`` in ``config.yaml``); otherwise
``"default"``.

``POST /v1/theme {themeId}`` writes that pick into ``settings.json`` — one key, every other key in
the file preserved, the write atomic and 0600. It deliberately does **not** touch ``config.yaml``:
``dashboard.theme`` is the desktop's live setting, and the bridge has no business rewriting it from
a phone tap. A caller that wants the PC to switch reads ``settings.json`` (``themeUpdatedAt`` says
when it moved, so a watcher can tell a fresh pick from an old file).
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger(__name__)

try:                      # a bare runner may ship PyYAML …
    import yaml
except ImportError:       # … the gateway's own runtime ships ruamel behind this facade instead
    try:
        import hermes_yaml as yaml  # type: ignore[no-redef]
    except ImportError:   # pragma: no cover — no YAML at all: JSON packs still work
        yaml = None  # type: ignore[assignment]

THEMES_DIR = "themes"
DASHBOARD_THEMES_DIR = "dashboard-themes"
SETTINGS_FILE = "settings.json"
CONFIG_FILE = "config.yaml"
DEFAULT_THEME = "default"
# A theme id is a key, never a path: the same shape cron job ids use, so a `..` or a leading dash
# can never become a file name or a flag.
_THEME_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
_THEME_SUFFIXES = (".json", ".yaml", ".yml")
# A theme pack is a few hundred bytes of colour tokens; anything near a megabyte is not one.
_MAX_THEME_BYTES = 512 * 1024
_SETTINGS_THEME_KEY = "theme"
_SETTINGS_STAMP_KEY = "themeUpdatedAt"
_STAMP_FMT = "%Y-%m-%dT%H:%M:%SZ"
_TRUTHY = ("1", "true", "yes", "on", "dark")
_FALSY = ("0", "false", "no", "off", "light")

# Two phone taps racing the same settings.json must not interleave read-modify-write.
_write_lock = threading.Lock()


class Rejected(Exception):
    """A refusal with the HTTP status the route answers with."""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def hermes_home(home: Optional[Path] = None) -> Path:
    """The PC's Hermes home — ``HERMES_HOME`` when the bridge is profile-scoped, else ``~/.hermes``."""
    if home is not None:
        return Path(os.path.expanduser(str(home)))
    raw = os.environ.get("HERMES_HOME", "").strip() or "~/.hermes"
    return Path(os.path.expanduser(os.path.expandvars(raw)))


def settings_path(home: Optional[Path] = None) -> Path:
    return hermes_home(home) / SETTINGS_FILE


def valid_theme_id(theme_id: str) -> bool:
    return bool(_THEME_ID_RE.fullmatch(theme_id or ""))


# ── one theme pack ──────────────────────────────────────────────────────────

def _text(value: Any) -> str:
    """A trimmed string from a scalar; booleans and containers are not text."""
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        return ""
    return str(value).strip()


def _flag(value: Any) -> Optional[bool]:
    if isinstance(value, bool):
        return value
    text = _text(value).lower()
    if text in _TRUTHY:
        return True
    if text in _FALSY:
        return False
    return None


def _hex_of(value: Any) -> str:
    """``"#abc"`` / ``"#aabbcc"`` / ``{hex: "#aabbcc", alpha: 0.4}`` → the hex, else ``""``."""
    raw = value.get("hex") if isinstance(value, dict) else value
    text = _text(raw)
    return text if re.fullmatch(r"#[0-9A-Fa-f]{3}([0-9A-Fa-f]{3})?([0-9A-Fa-f]{2})?", text) else ""


_COLOR_KEYS = (
    ("background", ("background", "bg", "canvas")),
    ("surface", ("surface", "card", "panel")),
    ("accent", ("accent", "primary", "highlight")),
    ("text", ("text", "foreground", "fg")),
)


def _colors(data: dict[str, Any]) -> dict[str, str]:
    """Preview colours a pack chose to share — flat ``colors`` or the dashboard's ``palette``."""
    sources = [data.get(key) for key in ("colors", "palette")]
    out: dict[str, str] = {}
    for slot, aliases in _COLOR_KEYS:
        for alias in aliases:
            for src in sources:
                hexv = _hex_of(src.get(alias)) if isinstance(src, dict) else ""
                if hexv:
                    out[slot] = hexv
                    break
            if slot in out:
                break
    return out


def _luminance(color: str) -> Optional[float]:
    """Relative luminance of a hex colour, for deciding dark-vs-light when the pack is silent."""
    digits = color.lstrip("#")
    if len(digits) == 3:
        digits = "".join(ch * 2 for ch in digits)
    if len(digits) < 6:
        return None
    try:
        r, g, b = (int(digits[i:i + 2], 16) / 255.0 for i in (0, 2, 4))
    except ValueError:
        return None

    def lin(channel: float) -> float:
        return channel / 12.92 if channel <= 0.03928 else ((channel + 0.055) / 1.055) ** 2.4

    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)


def normalize_theme(data: Any, fallback_id: str = "") -> Optional[dict[str, Any]]:
    """One theme row in wire shape; ``None`` when the pack names nothing usable.

    ``isDark`` is the pack's own word; failing that it is derived from the background colour; only a
    pack that shares no colours at all falls back to ``False`` (the phone treats that as "light").
    """
    if not isinstance(data, dict):
        return None
    theme_id = ""
    for candidate in (_text(data.get("id")), _text(data.get("name")), fallback_id):
        if valid_theme_id(candidate):
            theme_id = candidate
            break
    else:
        return None                      # no id, no usable name, no usable file name
    name = (_text(data.get("label")) or _text(data.get("title")) or _text(data.get("name"))
            or theme_id)
    colors = _colors(data)
    dark = _flag(data.get("isDark"))
    if dark is None:
        dark = _flag(data.get("dark"))
    if dark is None and colors.get("background"):
        lum = _luminance(colors["background"])
        if lum is not None:
            dark = lum < 0.5
    row: dict[str, Any] = {
        "id": theme_id,
        "name": name,
        "description": _text(data.get("description")),
        "isDark": bool(dark),
    }
    if colors:
        row["colors"] = colors
    return row


def _load_pack(path: Path) -> Optional[dict[str, Any]]:
    """Parse one theme file; a broken/oversized pack is skipped, never fatal."""
    try:
        if path.stat().st_size > _MAX_THEME_BYTES:
            logger.warning("[phone] theme pack too large, skipped: %s", path.name)
            return None
        text = path.read_text(encoding="utf-8-sig")
    except OSError:
        return None
    if path.suffix.lower() in (".yaml", ".yml"):
        if yaml is None:
            return None
        try:
            data = yaml.safe_load(text)
        except Exception:
            return None
    else:
        try:
            data = json.loads(text)
        except ValueError:
            return None
    return data if isinstance(data, dict) else None


def _packs_in(directory: Path) -> list[dict[str, Any]]:
    try:
        files = sorted(p for p in directory.iterdir()
                       if p.is_file() and p.suffix.lower() in _THEME_SUFFIXES)
    except OSError:                      # no folder yet (a fresh PC is not an error)
        return []
    rows = []
    for path in files:
        row = normalize_theme(_load_pack(path), path.stem)
        if row:
            rows.append(row)
    return rows


def _builtin_themes() -> list[dict[str, Any]]:
    """The dashboard's built-in ids/labels — imported, never copied, so the list cannot drift."""
    try:
        from hermes_cli.web_server_dashboard import _BUILTIN_DASHBOARD_THEMES
    except Exception as e:               # hermes_cli absent (bare runner) or moved
        logger.debug("[phone] built-in theme list unavailable: %s", e)
        return []
    rows = []
    for entry in _BUILTIN_DASHBOARD_THEMES:
        if not isinstance(entry, dict):
            continue
        theme_id = _text(entry.get("name"))
        if not valid_theme_id(theme_id):
            continue
        rows.append({
            "id": theme_id,
            "name": _text(entry.get("label")) or theme_id,
            "description": _text(entry.get("description")),
            "isDark": False,     # the definitions live in the dashboard frontend; don't guess
        })
    return rows


def theme_list(home: Optional[Path] = None) -> list[dict[str, Any]]:
    """Every theme the PC offers, first source winning a duplicate id."""
    root = hermes_home(home)
    rows: list[dict[str, Any]] = []
    rows.extend(_packs_in(root / THEMES_DIR))
    rows.extend(_packs_in(root / DASHBOARD_THEMES_DIR))
    rows.extend(_builtin_themes())
    seen: set[str] = set()
    out: list[dict[str, Any]] = []
    for row in rows:
        if row["id"] in seen:
            continue
        seen.add(row["id"])
        out.append(row)
    return out


# ── selection ───────────────────────────────────────────────────────────────

def _read_settings(path: Path) -> dict[str, Any]:
    """The settings object as it is on disk. Missing file = empty; corrupt file is a hard error.

    Refusing to parse beats clobbering: the phone must never overwrite a settings.json it could not
    read (that would silently drop every other preference in it).
    """
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {}
    except OSError as e:
        raise Rejected(503, "SETTINGS_UNAVAILABLE", f"cannot read {path.name} on the PC: {e}") from None
    if not text.strip():                 # a zero-byte file is an empty object, not corruption
        return {}
    try:
        data = json.loads(text)
    except ValueError:
        raise Rejected(503, "SETTINGS_BAD", f"the PC's {path.name} is not valid JSON") from None
    if not isinstance(data, dict):
        raise Rejected(503, "SETTINGS_BAD", f"the PC's {path.name} is not a JSON object")
    return data


def _write_settings(path: Path, data: dict[str, Any]) -> None:
    """Atomic 0600 write: a reader never sees half a settings file, even if we die mid-write."""
    payload = json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except OSError as e:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise Rejected(503, "SETTINGS_WRITE_FAILED", f"cannot write {path.name} on the PC: {e}") from None


def pc_theme(home: Optional[Path] = None) -> str:
    """The PC's own dashboard theme (``dashboard.theme`` in ``config.yaml``), best-effort.

    Reads the same file the dashboard's own picker writes. A missing, half-written or garbled
    config means "default" — never an exception on a phone request.
    """
    if yaml is None:
        return DEFAULT_THEME
    target = hermes_home(home) / CONFIG_FILE
    try:
        data = yaml.safe_load(target.read_text(encoding="utf-8-sig"))
    except Exception:                     # missing file, unreadable, not YAML, a scalar
        return DEFAULT_THEME
    dashboard = data.get("dashboard") if isinstance(data, dict) else None
    theme = dashboard.get("theme") if isinstance(dashboard, dict) else None
    if isinstance(theme, str) and theme.strip():
        return theme.strip()
    return DEFAULT_THEME


def current_theme(home: Optional[Path] = None) -> str:
    """The selected id: this feature's own pick, else the PC's dashboard theme, else ``default``."""
    try:
        stored = _read_settings(settings_path(home))
    except Rejected:                     # GET must answer even when settings.json is unreadable
        stored = {}
    picked = _text(stored.get(_SETTINGS_THEME_KEY))
    if valid_theme_id(picked):
        return picked
    return pc_theme(home)


def read_state(home: Optional[Path] = None) -> dict[str, Any]:
    """``GET /v1/themes`` — the catalog plus the selected id."""
    return {"current": current_theme(home), "themes": theme_list(home)}


def set_theme(home: Optional[Path], theme_id: str) -> dict[str, Any]:
    """``POST /v1/theme`` — remember *theme_id* in ``settings.json``; returns the new state."""
    tid = (theme_id or "").strip()
    if not valid_theme_id(tid):
        raise Rejected(400, "VALIDATION_ERROR", "themeId looks wrong")
    known = [row["id"] for row in theme_list(home)]
    # An empty catalog means nothing to validate against (a bare runner without hermes_cli and no
    # packs); a stale id from a phone would then be the only survivor, so accept it.
    if known and tid not in known:
        raise Rejected(404, "THEME_NOT_FOUND", f"no theme {tid!r} on the PC")
    path = settings_path(home)
    stamp = datetime.now(timezone.utc).strftime(_STAMP_FMT)
    with _write_lock:
        data = _read_settings(path)
        data[_SETTINGS_THEME_KEY] = tid
        data[_SETTINGS_STAMP_KEY] = stamp
        _write_settings(path, data)
    logger.info("[phone] theme selected on the phone: %s", tid)
    return {"ok": True, "current": tid, "themeId": tid, "updatedAt": stamp}
