"""What the PC can do, for the phone's composer: slash commands and the model catalog.

Both come from the gateway's own registries (``hermes_cli.commands`` / ``hermes_cli.inventory``), so the
phone offers exactly what the desktop composer offers — no hard-coded copy to drift. Imports are lazy
and every failure returns an empty catalog instead of breaking the bridge.
"""

from __future__ import annotations

import logging
import os
import threading
import time
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

_TTL_S = 300.0
_lock = threading.Lock()
_cache: dict[str, tuple[float, Any]] = {}

# Commands that need a confirm tap on the phone: they destroy or rewrite this chat.
DESTRUCTIVE = ("new", "reset", "undo", "compress")


def _build_scoped(fn):
    """Run *fn* inside the gateway's launch-profile scope.

    An aiohttp request is not a turn: on a multiplexed gateway no config/secret scope is installed,
    so ``load_picker_context()`` dies with "could not read this profile's … API key" and the phone
    gets an empty catalog. Entering the profile scope here is exactly what ``/api/model/options``
    gets for free from the dashboard.
    """
    try:
        from gateway.run import _profile_runtime_scope
        home = Path(os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes"))
        scope = _profile_runtime_scope(home)
    except Exception:          # gateway internals moved? a plain build still works off-multiplex
        return fn()
    with scope:
        return fn()


def _cached(key: str, build, *needle: str) -> Any:
    with _lock:
        hit = _cache.get(key)
        if hit and time.monotonic() - hit[0] < _TTL_S:
            return hit[1]
    value = _build_scoped(build)
    with _lock:
        _cache[key] = (time.monotonic(), value)
    return value


def invalidate() -> None:
    with _lock:
        _cache.clear()


def _visible_alias(name: str, alias: str) -> bool:
    # hide the underscore twin (`reload_mcp` for `reload-mcp`) — it is an implementation detail
    return alias.replace("-", "_") != name.replace("-", "_") or alias == name


def command_catalog(refresh: bool = False) -> list[dict[str, Any]]:
    """Gateway-available slash commands, in registry order (same set as the desktop popover)."""
    if refresh:
        invalidate()

    def build() -> list[dict[str, Any]]:
        try:
            from hermes_cli.commands import COMMAND_REGISTRY, _is_gateway_available, _resolve_config_gates
        except Exception as e:  # registry moved? offer nothing rather than lie
            logger.warning("[phone] command registry unavailable: %s", e)
            return []
        gates = _resolve_config_gates()
        out: list[dict[str, Any]] = []
        for cmd in COMMAND_REGISTRY:
            try:
                if not _is_gateway_available(cmd, gates):
                    continue
                out.append({
                    "name": cmd.name,
                    "description": cmd.describe(),
                    "argsHint": cmd.args_hint or "",
                    "category": cmd.category,
                    "subcommands": list(cmd.subcommands or ()),
                    "argumentMode": cmd.argument_mode,
                    "aliases": [a for a in (cmd.aliases or ()) if _visible_alias(cmd.name, a)],
                    "destructive": cmd.name in DESTRUCTIVE,
                })
            except Exception:  # one odd registry entry must not blank the list
                continue
        return out

    return _cached("commands", build)


def _capabilities(raw: Any) -> dict[str, bool]:
    caps = raw if isinstance(raw, dict) else {}
    out = {k: bool(caps.get(k)) for k in ("vision", "tools", "reasoning") if k in caps}
    return out


def model_catalog(refresh: bool = False) -> dict[str, Any]:
    """Provider/model rows the phone can pick from, plus the gateway's current default."""
    if refresh:
        invalidate()

    def build() -> dict[str, Any]:
        try:
            from hermes_cli.inventory import build_model_options_payload, load_picker_context
        except Exception as e:
            logger.warning("[phone] model inventory unavailable: %s", e)
            return {"current": {"model": "", "provider": ""}, "providers": []}
        try:
            payload = build_model_options_payload(load_picker_context(), include_unconfigured=True,
                                                  refresh=refresh)
        except Exception as e:
            logger.warning("[phone] model catalog failed: %s", e)
            return {"current": {"model": "", "provider": ""}, "providers": []}
        providers: list[dict[str, Any]] = []
        for row in payload.get("providers") or []:
            if not isinstance(row, dict):
                continue
            models_raw = row.get("models") or []
            caps = row.get("capabilities") or {}
            models = []
            for mid in models_raw:
                if not isinstance(mid, str) or not mid:
                    continue
                models.append({"id": mid, **_capabilities(caps.get(mid))})
            if not models:
                continue
            providers.append({
                "slug": row.get("slug") or "",
                "name": row.get("name") or row.get("slug") or "",
                "models": models,
            })
        return {
            "current": {
                "model": str(payload.get("model") or ""),
                "provider": str(payload.get("provider") or ""),
            },
            "providers": providers,
        }

    return _cached("models", build)
