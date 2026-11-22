"""PC theme -> phone, over the live socket.

The PC's theme is ``dashboard.theme`` in its ``config.yaml`` — the value the dashboard's own theme
picker writes (``hermes_cli/web_routers/dashboard_ui.py``). A pick the phone stored through
``POST /v1/theme`` (``settings.json``) wins over it; ``themes.current_theme`` owns that precedence
and the watcher is told about it through ``resolve``. The phone does not need the palette
file, only the id: ``status.snapshot`` carries it on connect, and a ``theme.changed`` frame goes
out when one of those files changes while a phone is connected. The phone maps the id onto the
nearest of its own palettes (``apps/mobile/src/theme/pc.ts``), so a PC theme this app has never
heard of still renders something deliberate.

Reading is best-effort on purpose: a missing, half-written or garbled ``config.yaml`` means "the
default theme", never an exception inside the adapter's poll loop. The REST side of the feature
(``GET /v1/themes`` / ``POST /v1/theme``) is a separate surface; this module is only the WS half.
"""
from __future__ import annotations

import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Optional, Sequence, Union

try:                      # the gateway always ships PyYAML; a bare runner may not
    import yaml
except ImportError:       # pragma: no cover
    yaml = None  # type: ignore[assignment]

DEFAULT_PC_THEME = "default"
CONFIG_FILE = "config.yaml"
ENV_PATH = "PHONE_BRIDGE_THEME_CONFIG"   # tests point this at a fixture, never the owner's config


def config_path(home: Optional[Path] = None) -> Path:
    """``PHONE_BRIDGE_THEME_CONFIG`` wins; else ``<hermes home>/config.yaml``."""
    override = os.environ.get(ENV_PATH)
    if override:
        return Path(override)
    return Path(home or Path(os.path.expanduser("~/.hermes"))) / CONFIG_FILE


def read_pc_theme(path: Optional[Path] = None) -> str:
    """The theme recorded on the PC (``dashboard.theme``); "default" when it is missing or junk."""
    target = Path(path) if path is not None else config_path()
    if yaml is None:
        return DEFAULT_PC_THEME
    try:
        data = yaml.safe_load(target.read_text(encoding="utf-8-sig"))
    except Exception:      # missing file, unreadable, not YAML, a scalar — all mean "default"
        return DEFAULT_PC_THEME
    if not isinstance(data, dict):
        return DEFAULT_PC_THEME
    dashboard = data.get("dashboard")
    theme = dashboard.get("theme") if isinstance(dashboard, dict) else None
    if isinstance(theme, str) and theme.strip():
        return theme.strip()
    return DEFAULT_PC_THEME


def snapshot_field(pc_theme: Optional[str] = None) -> dict:
    """Extra keys ``status.snapshot`` carries so a freshly connected phone starts on the PC's theme."""
    return {"theme": str(pc_theme or DEFAULT_PC_THEME)}


def theme_changed_event(pc_theme: Optional[str] = None) -> dict:
    """The frame pushed when the PC's theme changes while phones are connected."""
    return {
        "type": "theme.changed",
        "theme": str(pc_theme or DEFAULT_PC_THEME),
        "at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    }


class ThemeWatch:
    """Cheap change detector over the files that decide the PC's theme.

    Two files can move it: the dashboard's own ``dashboard.theme`` in ``config.yaml`` and the pick a
    phone stored through ``POST /v1/theme`` (``settings.json``). ``resolve`` is the callback that
    turns the current files into the effective id (``themes.current_theme`` in the bridge, so the
    precedence rule lives in one place); without it the watcher reads ``config.yaml`` itself.

    One ``stat`` per watched file per poll tick, a parse only when one of them moved. ``poll()``
    returns the new theme id when it differs from the last one seen, ``None`` otherwise — the
    adapter broadcasts straight from the return value. The first poll only seeds the current value:
    a connected phone has it from ``status.snapshot`` already, and one that connects later gets it
    there too, so a restart never sprays a spurious ``theme.changed``.
    """

    def __init__(self, paths: Union[Path, Sequence[Path], None] = None,
                 resolve: Optional[Callable[[], str]] = None) -> None:
        if paths is None:
            self.paths = [config_path()]
        elif isinstance(paths, (str, Path)):
            self.paths = [Path(paths)]
        else:
            self.paths = [Path(p) for p in paths]
        self._resolve = resolve
        self.theme = DEFAULT_PC_THEME
        self._stamp: Optional[tuple] = None
        self._seeded = False

    def _stat(self) -> tuple:
        out = []
        for path in self.paths:
            try:
                st = path.stat()
                out.append((st.st_mtime_ns, st.st_size))
            except OSError:
                out.append(None)     # missing file (or a transient stat failure): keep watching
        return tuple(out)

    def _theme_now(self) -> Optional[str]:
        if self._resolve is None:
            return read_pc_theme(self.paths[0])
        try:
            return str(self._resolve() or DEFAULT_PC_THEME)
        except Exception:            # unreadable right now: keep the current theme, retry next tick
            return None

    def poll(self) -> Optional[str]:
        stamp = self._stat()
        if self._seeded and stamp == self._stamp:
            return None
        fresh = self._theme_now()
        if fresh is None:
            return None              # do not advance the stamp: a half-written file is retried
        self._stamp = stamp
        if not self._seeded:
            self._seeded = True
            self.theme = fresh
            return None
        if fresh == self.theme:
            return None
        self.theme = fresh
        return fresh
