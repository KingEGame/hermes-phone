"""Phone bridge adapter.

REST + WebSocket server (aiohttp) that lets the phone app work on the SAME Hermes sessions as the PC.

* Source of truth is ``state.db``. The bridge never keeps its own history: it reads sessions/messages
  (read-only) and pushes changes, so CLI / desktop / Telegram / Discord / phone all look identical.
* "Working" = a live row in ``session_turn_leases`` (``expires_at > now``); "idle" otherwise. The phone
  therefore always knows whether a session finished and what its last message was.
* Reconnect-safe: every message has a monotonically increasing id; a client sends ``since`` in
  ``client.hello`` and the server replays what it missed.
* Phone -> agent: ``POST /v1/chats/{chat_id}/messages`` becomes a normal inbound ``MessageEvent`` on
  platform ``phone`` (so ``/stop``, ``/resume`` and every other gateway command work from the phone).

Config: env ``PHONE_BRIDGE_ENABLED`` / ``_PORT`` (8097) / ``_HOST`` (0.0.0.0) /
``_ALLOW_ALL_USERS`` or ``platforms.phone.extra`` (``port``, ``host``, ``db_path``).
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import os
import secrets
import shutil
import socket
import sqlite3
import ssl
import subprocess
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional

try:
    from aiohttp import WSMsgType, web
    from aiohttp.web_runner import TCPSite  # noqa: E402
    AIOHTTP_AVAILABLE = True
except ImportError:  # pragma: no cover
    AIOHTTP_AVAILABLE = False
    web = None  # type: ignore[assignment]

from gateway.config import Platform, PlatformConfig
from gateway.platforms.base import BasePlatformAdapter, SendResult, cache_media_bytes_async
from gateway.platforms.event import MessageEvent, MessageType
from gateway.platforms._shared import get_scoped_secret as _secret

try:
    from .dedup import DurableDeduplicator
    from .projects import ChatProjects, ProjectIndex, prompt_section
except ImportError:  # loaded as a top-level module (tests)
    from dedup import DurableDeduplicator  # type: ignore[no-redef]
    from projects import ChatProjects, ProjectIndex, prompt_section  # type: ignore[no-redef]

try:
    from . import approvals as phone_approvals
    from . import artifacts as phone_artifacts
    from . import boards as phone_boards
    from . import catalog as command_catalog
    from . import cronjobs as phone_cronjobs
    from . import display as message_display
    from . import gitview as phone_gitview
    from . import kanban_actions as phone_kanban_actions
    from . import localmodels as phone_localmodels
    from . import memory as phone_memory
    from . import memgraph as phone_memgraph
    from . import phone_tools
    from . import search as phone_search
    from . import theme_sync as phone_themes
    from . import themes as phone_theme_catalog
    from . import voice as phone_voice
except ImportError:  # loaded as a top-level module (tests)
    import approvals as phone_approvals  # type: ignore[no-redef]
    import artifacts as phone_artifacts  # type: ignore[no-redef]
    import boards as phone_boards  # type: ignore[no-redef]
    import catalog as command_catalog  # type: ignore[no-redef]
    import cronjobs as phone_cronjobs  # type: ignore[no-redef]
    import display as message_display  # type: ignore[no-redef]
    import gitview as phone_gitview  # type: ignore[no-redef]
    import kanban_actions as phone_kanban_actions  # type: ignore[no-redef]
    import localmodels as phone_localmodels  # type: ignore[no-redef]
    import memory as phone_memory  # type: ignore[no-redef]
    import memgraph as phone_memgraph  # type: ignore[no-redef]
    import phone_tools  # type: ignore[no-redef]
    import search as phone_search  # type: ignore[no-redef]
    import theme_sync as phone_themes  # type: ignore[no-redef]
    import themes as phone_theme_catalog  # type: ignore[no-redef]
    import voice as phone_voice  # type: ignore[no-redef]

logger = logging.getLogger(__name__)

API_VERSION = 1
DEFAULT_PORT = 8097
POLL_INTERVAL_S = 0.5
PAIR_REQUEST_TTL_S = 120
# Longest outbox id the create route keeps as an idempotency key (the phone's ids are short uuids).
MAX_IDEMPOTENCY_KEY = 128
_UNREAD = object()   # "the route did not parse the request body itself"
ADDRESS_CACHE_S = 60
PAIR_TTL_S = 300
PAIR_MAX_ATTEMPTS = 5          # per client IP per minute
REPLAY_LIMIT = 2000
MAX_UPLOAD_BYTES = 25 * 1024 * 1024   # per request (photos, PDFs, logs from the phone)
MAX_ATTACHMENTS = 10
# Voice replies: the gateway's TTS file is deleted right after send_voice returns, so the bridge
# keeps its own copy under the cache root that /v1/media already serves (artifacts.cache_root(),
# so PHONE_BRIDGE_CACHE_DIR moves staging and playback together — tests never touch the real cache).
VOICE_CACHE_DIR = "voice"             # relative to the cache root (~/.hermes/cache by default)
VOICE_EXTS = {".mp3", ".ogg", ".opus", ".wav", ".m4a", ".aac", ".flac"}
VOICE_TTL_S = 24 * 3600               # a voice note is a reply, not an archive
_AUDIO_MIME = {".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".opus": "audio/opus", ".wav": "audio/wav",
               ".m4a": "audio/mp4", ".aac": "audio/aac", ".flac": "audio/flac"}
# T16: token lifecycle
TOKEN_TTL_DAYS = 90
# T16: tus uploads
UPLOADS_DIR = "tmp/uploads"     # relative to mate-data
CHUNK_SIZE_MIN = 4 * 1024 * 1024
CHUNK_SIZE_MAX = 8 * 1024 * 1024
UPLOAD_EXPIRES_HOURS = 24
# T16: TLS
TLS_DIR = "tls"                 # relative to phone_bridge home
_TLS_LOCK = threading.Lock()     # one leaf re-issue at a time in this process
# T15: presence mirror
PRESENCE_FILE = "state/presence.json"  # relative to mate-data
PRESENCE_DEBOUNCE_S = 2
# Sessions that are internal plumbing, hidden from the phone list unless ?all=1.
HIDDEN_SOURCES = ("subagent", "oneshot", "kanban")
_TRUTHY = ("1", "true", "yes", "on")
# What `/model … --reasoning <level>` accepts (same words as the gateway's /reasoning). `none`
# disables thinking; the rest are depths the GATEWAY clamps per model, so the bridge only checks the
# spelling and forwards the word untouched — it never narrows a level the gateway would honour.
REASONING_LEVELS = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")


def _truthy(value: Any) -> bool:
    return str(value or "").strip().lower() in _TRUTHY


def _voice_flag(value: Any) -> Optional[bool]:
    """Tri-state read of the phone's "answer with voice" field: True/False, or None when absent.

    Absent must stay distinguishable from False: a message from an older app says nothing about
    voice, and the bridge must not silently switch a chat's `/voice` choice off.
    """
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return value
    text = str(value).strip().lower()
    if text in _TRUTHY:
        return True
    if text in ("0", "false", "no", "off"):
        return False
    return None


def session_reasoning(model_config: Any) -> Optional[str]:
    """The effort level a session runs at, straight out of the gateway's own ``model_config``.

    The gateway writes ``{"reasoning_config": {"enabled": bool, "effort": "<level>"}}`` there when a
    session (or the global default) has a level; ``enabled: false`` is the gateway's "none". No blob
    or no reasoning key means "not known", which the phone renders as no level rather than a guess.
    """
    try:
        cfg = json.loads(model_config) if isinstance(model_config, str) else model_config
    except (TypeError, ValueError):
        return None
    rc = cfg.get("reasoning_config") if isinstance(cfg, dict) else None
    if not isinstance(rc, dict):
        return None
    if rc.get("enabled") is False:
        return "none"
    level = str(rc.get("effort") or "").strip().lower()
    return level if level in REASONING_LEVELS else None


def _hermes_home() -> Path:
    from hermes_constants import get_hermes_home
    return Path(get_hermes_home())


def _iso(ts: Optional[float]) -> Optional[str]:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat() if ts else None


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


# ── device pairing store ────────────────────────────────────────────────────

class DeviceStore:
    """Paired phones. Only token hashes are stored (file mode 0600)."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._devices: dict[str, dict[str, Any]] = {}
        self._pending: dict[str, dict[str, Any]] = {}      # pairId -> {code, expires}
        self._attempts: dict[str, list[float]] = {}
        self._lock = threading.RLock()                      # authenticate runs in worker threads
        self._sig: Optional[tuple[int, int, int]] = None    # (mtime_ns, size, inode) of the file we last merged
        self._load()

    def _file_sig(self) -> Optional[tuple[int, int, int]]:
        try:
            st = self.path.stat()
        except OSError:
            return None
        return (st.st_mtime_ns, st.st_size, st.st_ino)

    def _read_disk(self) -> Optional[dict[str, dict[str, Any]]]:
        try:
            devs = json.loads(self.path.read_text("utf-8")).get("devices", {})
        except (OSError, ValueError, AttributeError):
            return None
        return devs if isinstance(devs, dict) else None

    def _load(self) -> None:
        with self._lock:
            sig = self._file_sig()
            self._devices = self._read_disk() or {}
            self._sig = sig

    def _refresh(self) -> None:
        """Pick up out-of-process edits (``cli.py revoke``) when devices.json changed on disk.

        Merge rule: ``revoked: true`` is sticky from either side, so a stale in-memory ``false`` can never
        un-revoke a device. Everything else on disk wins, except ``lastSeen`` (memory is fresher). Devices
        that exist only in memory are kept (a pairing not flushed yet). An unreadable or half-written file
        is ignored and retried on the next call.
        """
        with self._lock:
            sig = self._file_sig()
            if sig is None or sig == self._sig:
                return
            disk = self._read_disk()
            if disk is None:
                return
            merged: dict[str, dict[str, Any]] = {}
            for did, d in disk.items():
                if not isinstance(d, dict):
                    continue
                mem = self._devices.get(did)
                if mem:
                    if mem.get("revoked"):
                        d["revoked"] = True
                    if mem.get("lastSeen"):
                        d["lastSeen"] = mem["lastSeen"]
                merged[did] = d
            for did, d in self._devices.items():
                merged.setdefault(did, d)
            self._devices = merged
            self._sig = sig

    def revoked_ids(self) -> set[str]:
        """Ids revoked right now (after picking up on-disk changes)."""
        with self._lock:
            self._refresh()
            return {did for did, d in self._devices.items() if d.get("revoked")}

    def _save(self) -> None:
        with self._lock:
            self._refresh()                                 # never overwrite a newer revoke on disk
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_name(f"{self.path.name}.{os.getpid()}.{uuid.uuid4().hex[:6]}.tmp")
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(json.dumps({"devices": self._devices}, indent=2))
            os.chmod(tmp, 0o600)
            tmp.replace(self.path)
            self._sig = self._file_sig()

    def count(self) -> int:
        self._refresh()
        return sum(1 for d in self._devices.values() if not d.get("revoked"))

    def start_pair(self, ttl: int = PAIR_TTL_S) -> dict[str, Any]:
        now = time.time()
        self._pending = {k: v for k, v in self._pending.items() if v["expires"] > now}
        pair_id = uuid.uuid4().hex[:12]
        code = f"{secrets.randbelow(10**8):08d}"
        self._pending[pair_id] = {"code": code, "expires": now + ttl}
        return {"pairId": pair_id, "code": code, "expiresAt": _iso(now + ttl)}

    def rate_limited(self, ip: str) -> bool:
        now = time.time()
        hits = [t for t in self._attempts.get(ip, []) if now - t < 60]
        hits.append(now)
        self._attempts[ip] = hits
        return len(hits) > PAIR_MAX_ATTEMPTS

    def complete_pair(self, code: str, pair_id: Optional[str], name: str, platform: str,
                      app_version: str) -> Optional[dict[str, Any]]:
        now = time.time()
        match = None
        for pid, p in self._pending.items():
            if p["expires"] > now and hmac.compare_digest(p["code"], code) and pair_id in (None, "", pid):
                match = pid
                break
        if match is None:
            return None
        del self._pending[match]                                   # one-time use
        return self.issue(name, platform, app_version)

    def issue(self, name: str, platform: str, app_version: str, *, ttl_days: int = TOKEN_TTL_DAYS) -> dict[str, Any]:
        """New device + token (only its hash is kept). expiresAt = now + ttl_days."""
        now = time.time()
        device_id, token = f"dev_{uuid.uuid4().hex[:12]}", secrets.token_urlsafe(32)
        expires_at = now + ttl_days * 86400
        self._devices[device_id] = {
            "name": name or "phone", "platform": platform, "appVersion": app_version,
            "tokenHash": _hash(token), "createdAt": _iso(now), "lastSeen": _iso(now),
            "expiresAt": expires_at, "revoked": False,
        }
        self._save()
        return {"deviceId": device_id, "deviceToken": token, "expiresAt": _iso(expires_at)}

    def authenticate(self, token: str) -> Optional[str]:
        if not token:
            return None
        h = _hash(token)
        with self._lock:
            self._refresh()
            for device_id, d in self._devices.items():
                if not d.get("revoked") and hmac.compare_digest(d["tokenHash"], h):
                    return device_id
        return None

    def device_name(self, device_id: str) -> str:
        return self._devices.get(device_id, {}).get("name", "phone")

    def authenticate_with_rotation(self, token: str) -> tuple[Optional[str], Optional[dict[str, Any]]]:
        """Like authenticate() but also checks expiry and issues a new token if needed.

        Returns (device_id, new_token_dict_or_None). new_token_dict is set when
        the token was rotated (expired or near expiry). Caller should send it to the client.
        """
        if not token:
            return None, None
        with self._lock:
            self._refresh()
            return self._rotate_locked(token)

    def _rotate_locked(self, token: str) -> tuple[Optional[str], Optional[dict[str, Any]]]:
        h = _hash(token)
        now = time.time()
        rotated = None
        for device_id, d in list(self._devices.items()):
            if d.get("revoked") or not hmac.compare_digest(d["tokenHash"], h):
                continue
            expires = d.get("expiresAt")
            if expires and expires < now:
                # Expired — revoke and issue new
                d["revoked"] = True
                rotated = self.issue(d.get("name", "phone"), d.get("platform", ""), d.get("appVersion", ""))
                rotated["device_id"] = device_id  # keep same logical device
                rotated["old_revoked"] = True
                self._save()
                return device_id, rotated
            elif expires and expires < now + 7 * 86400:
                # Near expiry — rotate silently
                d["revoked"] = True
                rotated = self.issue(d.get("name", "phone"), d.get("platform", ""), d.get("appVersion", ""))
                rotated["device_id"] = device_id
                self._save()
                return device_id, rotated
            else:
                d["lastSeen"] = _iso(now)
                self._save()
                return device_id, None
        return None, None

    def list_devices(self) -> list[dict[str, Any]]:
        self._refresh()
        return [
            {"deviceId": did, "name": d.get("name", ""), "platform": d.get("platform", ""),
             "appVersion": d.get("appVersion", ""), "createdAt": d.get("createdAt"),
             "lastSeen": d.get("lastSeen"), "expiresAt": _iso(d.get("expiresAt")) if d.get("expiresAt") else None,
             "revoked": d.get("revoked", False)}
            for did, d in self._devices.items()
        ]

    def get_device(self, device_id: str) -> Optional[dict[str, Any]]:
        self._refresh()
        d = self._devices.get(device_id)
        if not d:
            return None
        return {"deviceId": device_id, "name": d.get("name", ""), "platform": d.get("platform", ""),
                "appVersion": d.get("appVersion", ""), "createdAt": d.get("createdAt"),
                "lastSeen": d.get("lastSeen"), "expiresAt": _iso(d.get("expiresAt")) if d.get("expiresAt") else None,
                "revoked": d.get("revoked", False)}

    def revoke(self, device_id: str) -> bool:
        with self._lock:
            self._refresh()
            if device_id in self._devices:
                self._devices[device_id]["revoked"] = True
                self._save()
                return True
            return False


# ── state.db access (read-only, per call: WAL makes this cheap and safe) ────

class StateReader:
    def __init__(self, path: Path) -> None:
        self.path = path

    def _conn(self) -> sqlite3.Connection:
        c = sqlite3.connect(f"file:{self.path}?mode=ro", uri=True, timeout=5)
        c.row_factory = sqlite3.Row
        return c

    def _session_cols(self, c: sqlite3.Connection) -> set[str]:
        return {r["name"] for r in c.execute("PRAGMA table_info(sessions)")}

    def max_message_id(self) -> int:
        with self._conn() as c:
            return int(c.execute("SELECT COALESCE(MAX(id),0) FROM messages").fetchone()[0])

    def active_leases(self) -> set[str]:
        with self._conn() as c:
            rows = c.execute("SELECT conversation_id FROM session_turn_leases WHERE expires_at > ?",
                             (time.time(),)).fetchall()
        return {r[0] for r in rows}

    def lease_holder(self, session_id: str) -> Optional[str]:
        with self._conn() as c:
            r = c.execute("SELECT holder FROM session_turn_leases WHERE conversation_id=? AND expires_at > ?",
                          (session_id, time.time())).fetchone()
        return r[0] if r else None

    def session_row(self, session_id: str) -> Optional[dict[str, Any]]:
        with self._conn() as c:
            r = c.execute("SELECT id, source, chat_id, ended_at, model, model_config, "
                          "COALESCE(title, display_name) AS title "
                          "FROM sessions WHERE id=?", (session_id,)).fetchone()
        return dict(r) if r else None

    def list_sessions(self, limit: int, before: Optional[float], source: Optional[str],
                      include_hidden: bool) -> list[dict[str, Any]]:
        working = self.active_leases()
        where, args = [], []
        if source:
            where.append("s.source = ?"); args.append(source)
        elif not include_hidden:
            where.append(f"s.source NOT IN ({','.join('?' * len(HIDDEN_SOURCES))})"); args += list(HIDDEN_SOURCES)
        # Empty, already-closed rows (e.g. the throwaway route row a phone /resume replaces) are noise.
        where.append("NOT (s.ended_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id))")
        if before:
            where.append("COALESCE((SELECT MAX(timestamp) FROM messages m WHERE m.session_id = s.id), s.started_at) < ?")
            args.append(before)
        with self._conn() as c:
            cols = self._session_cols(c)
        path_cols = ", ".join(f"s.{k}" if k in cols else f"NULL AS {k}" for k in ("cwd", "git_repo_root"))
        sql = f"""
            SELECT s.id, s.source, s.chat_id, s.session_key, COALESCE(s.title, s.display_name) AS display_name, s.started_at, s.ended_at,
                   {path_cols},
                   s.end_reason, s.message_count, s.model,
                   COALESCE((SELECT MAX(timestamp) FROM messages m WHERE m.session_id = s.id), s.started_at) AS last_ts,
                   (SELECT role FROM messages m WHERE m.session_id = s.id AND m.active = 1
                      AND m.role IN ('user','assistant') AND COALESCE(m.content,'') <> '' ORDER BY m.id DESC LIMIT 1) AS last_role,
                   (SELECT substr(content,1,200) FROM messages m WHERE m.session_id = s.id AND m.active = 1
                      AND m.role IN ('user','assistant') AND COALESCE(m.content,'') <> '' ORDER BY m.id DESC LIMIT 1) AS preview
            FROM sessions s {'WHERE ' + ' AND '.join(where) if where else ''}
            ORDER BY last_ts DESC LIMIT ?"""
        with self._conn() as c:
            rows = c.execute(sql, (*args, limit)).fetchall()
        out = []
        for r in rows:
            out.append({
                "id": r["id"], "source": r["source"], "title": r["display_name"] or r["preview"] or r["id"],
                "chatId": r["chat_id"], "model": r["model"],
                "messageCount": r["message_count"], "startedAt": _iso(r["started_at"]),
                "updatedAt": _iso(r["last_ts"]), "endedAt": _iso(r["ended_at"]), "endReason": r["end_reason"],
                "status": "working" if r["id"] in working else ("ended" if r["ended_at"] else "idle"),
                "lastRole": r["last_role"], "preview": r["preview"],
                # Any visible session can be continued from the phone (internal plumbing cannot).
                "canSend": r["source"] not in HIDDEN_SOURCES,
                "_ts": r["last_ts"], "_cwd": r["cwd"], "_root": r["git_repo_root"],
            })
        return out

    def get_session(self, session_id: str) -> Optional[dict[str, Any]]:
        rows = [s for s in self.list_sessions(5000, None, None, True) if s["id"] == session_id]
        return rows[0] if rows else None

    def find_phone_session(self, chat_id: str) -> Optional[str]:
        with self._conn() as c:
            r = c.execute("SELECT id FROM sessions WHERE source='phone' AND chat_id=? ORDER BY started_at DESC LIMIT 1",
                          (chat_id,)).fetchone()
        return r[0] if r else None

    @staticmethod
    def _msg(r: sqlite3.Row) -> Optional[dict[str, Any]]:
        """One wire message, or None for rows that belong to the agent's context, not the transcript."""
        row = dict(r)
        row["createdAt"] = _iso(row.get("timestamp"))
        msg = message_display.message(row)
        if msg is None:
            return None
        details = msg.get("toolDetails") or []
        # Kept for older clients: the plain tool names, same shape as before.
        msg["toolCalls"] = [d.get("name") for d in details if d.get("name")] or None
        msg["toolName"] = row.get("tool_name")
        return msg

    _MSG_COLS = ("id, session_id, role, content, tool_calls, tool_name, tool_call_id, timestamp, "
                 "finish_reason, reasoning, display_kind, message_uid, "
                 "COALESCE(_compressed_summary, 0) AS _compressed_summary")

    @classmethod
    def _msgs(cls, rows: list[sqlite3.Row]) -> list[dict[str, Any]]:
        return [m for m in (cls._msg(r) for r in rows) if m]

    @staticmethod
    def _dedupe_by_uid(rows: list[sqlite3.Row]) -> list[sqlite3.Row]:
        """Rows must be in ASCENDING id order.

        The gateway re-inserts busy/steer/compacted rows under the same
        message_uid with active=1; keep only the newest row per
        (role, message_uid) so the phone never sees the same message twice.
        """
        kept: dict[tuple, int] = {}
        for r in rows:
            if r["message_uid"]:
                kept[(r["role"], r["message_uid"])] = r["id"]
        return [r for r in rows if not r["message_uid"]
                or kept.get((r["role"], r["message_uid"])) == r["id"]]

    def messages(self, session_id: str, after: int, limit: int) -> list[dict[str, Any]]:
        with self._conn() as c:
            rows = c.execute(f"SELECT {self._MSG_COLS} FROM messages WHERE session_id=? AND id>? AND active=1 "
                             "ORDER BY id LIMIT ?", (session_id, after, limit)).fetchall()
        return self._msgs(self._dedupe_by_uid(list(rows)))

    def tail(self, session_id: str, limit: int) -> list[dict[str, Any]]:
        with self._conn() as c:
            rows = c.execute(f"SELECT {self._MSG_COLS} FROM messages WHERE session_id=? AND active=1 "
                             "ORDER BY id DESC LIMIT ?", (session_id, limit)).fetchall()
        return self._msgs(self._dedupe_by_uid(list(reversed(rows))))

    def since(self, after: int, limit: int) -> list[dict[str, Any]]:
        with self._conn() as c:
            rows = c.execute(f"SELECT {self._MSG_COLS} FROM messages WHERE id>? AND active=1 ORDER BY id LIMIT ?",
                             (after, limit)).fetchall()
        return self._msgs(self._dedupe_by_uid(list(rows)))

    def search(self, query: str, limit: int, session_id: Optional[str] = None) -> list[dict[str, Any]]:
        """Best matches for ``query`` across every session, word index first, then trigram substrings.

        The two indexes overlap (a message can contain both whole words and the substring), so
        hits are deduped by ``messages.id``: the word hit wins, because BM25 over whole words is
        the more precise signal and its snippet is the one worth showing. A single broken index
        (schema drift, missing table) must not take the whole feature down, hence the per-index
        ``except``.
        """
        word_query = phone_search.escape_word_query(query)
        trigram_query = phone_search.escape_trigram_query(query)
        if not word_query and not trigram_query:
            return []
        with self._conn() as c:
            paths = phone_search.path_cols(self._session_cols(c))
            hide_compacted = "_compressed_summary" in {r["name"] for r in c.execute("PRAGMA table_info(messages)")}
        rows: list[dict[str, Any]] = []
        with self._conn() as c:
            for index, match, tokens in (
                    (phone_search.INDEX_WORD, word_query, phone_search.WORD_SNIPPET_TOKENS),
                    (phone_search.INDEX_TRIGRAM, trigram_query, phone_search.TRIGRAM_SNIPPET_TOKENS)):
                if not match:
                    continue
                sql = phone_search.build_search_sql(
                    index, path_cols=paths, with_session=bool(session_id), hidden_sources=HIDDEN_SOURCES,
                    hide_compacted=hide_compacted, snippet_tokens=tokens)
                params = phone_search.search_params(match, limit, session=session_id,
                                                    hidden_sources=HIDDEN_SOURCES)
                try:
                    rows.extend(dict(r) for r in c.execute(sql, params))
                except sqlite3.Error as e:
                    logger.warning("[phone] search on %s failed: %s", index, e)
        return phone_search.dedupe_by_message(rows)[:limit]


# ── T16: tus upload store ────────────────────────────────────────────────────

class UploadStore:
    """Manages resumable (tus) file uploads from the phone.

    Each upload creates two files in mate-data's tmp/uploads/:
      <uploadId>.part  — the bytes received so far
      <uploadId>.json  — metadata {sha256, size, offset, recordingId, device, startedAt, expiresAt}
    On completion the .part is moved to inbox/<sha256>.<ext> and a companion .json is written.
    """

    def __init__(self, base_dir: Path, mate_data: Path) -> None:
        self.dir = mate_data / UPLOADS_DIR
        self.dir.mkdir(parents=True, exist_ok=True)
        self._inbox = mate_data / "inbox"
        self._inbox.mkdir(parents=True, exist_ok=True)
        self._base = base_dir  # phone_bridge home
        self._prune()

    def _meta_path(self, upload_id: str) -> Path:
        return self.dir / f"{upload_id}.json"

    def _data_path(self, upload_id: str) -> Path:
        return self.dir / f"{upload_id}.part"

    def _prune(self) -> None:
        """Remove expired uploads."""
        now = time.time()
        for f in self.dir.glob("*.json"):
            try:
                meta = json.loads(f.read_text("utf-8"))
                if meta.get("expiresAt", 0) < now:
                    f.unlink(missing_ok=True)
                    self._data_path(f.stem).unlink(missing_ok=True)
            except (OSError, ValueError):
                pass

    def create(self, sha256: str, size: int, recording_id: str, device: str, started_at: float,
               ext: str = ".bin") -> Optional[dict[str, Any]]:
        """Start or resume an upload by sha256. Returns existing if already completed."""
        now = time.time()
        # Idempotency: check inbox for a completed file with this sha256
        inbox_file = self._inbox / f"{sha256}{ext}"
        inbox_meta = self._inbox / f"{sha256}.json"
        if inbox_file.exists():
            try:
                existing = json.loads(inbox_meta.read_text("utf-8"))
                return {"uploadId": existing.get("uploadId", f"done_{sha256[:12]}"),
                        "offset": size, "complete": True,
                        "sha256": sha256, "path": str(inbox_file)}
            except (OSError, ValueError):
                pass
        # Also check partial uploads with same sha256
        for f in self.dir.glob("*.json"):
            try:
                meta = json.loads(f.read_text("utf-8"))
                if meta.get("sha256") == sha256 and meta.get("expiresAt", 0) > now:
                    upload_id = f.stem
                    offset = os.path.getsize(self._data_path(upload_id))
                    return {"uploadId": upload_id, "offset": offset, "complete": offset >= meta["size"]}
            except (OSError, ValueError):
                continue
        # Create new upload
        upload_id = f"up_{uuid.uuid4().hex[:16]}"
        expires_at = now + UPLOAD_EXPIRES_HOURS * 3600
        meta = {
            "sha256": sha256, "size": size, "offset": 0,
            "recordingId": recording_id, "device": device, "startedAt": started_at,
            "ext": ext, "createdAt": now, "expiresAt": expires_at,
        }
        self._meta_path(upload_id).write_text(json.dumps(meta, indent=2), "utf-8")
        self._data_path(upload_id).touch()
        return {"uploadId": upload_id, "offset": 0, "complete": False, "expiresAt": expires_at}

    def info(self, upload_id: str) -> Optional[dict[str, Any]]:
        """HEAD: return current upload state or None."""
        mp = self._meta_path(upload_id)
        if not mp.exists():
            return None
        try:
            meta = json.loads(mp.read_text("utf-8"))
            dp = self._data_path(upload_id)
            meta["offset"] = os.path.getsize(dp) if dp.exists() else meta.get("offset", 0)
            return meta
        except (OSError, ValueError):
            return None

    def append(self, upload_id: str, chunk: bytes, offset: int, chunk_sha256: str) -> Optional[str]:
        """Append a chunk. Returns error message or None on success."""
        mp = self._meta_path(upload_id)
        if not mp.exists():
            return "upload not found"
        try:
            meta = json.loads(mp.read_text("utf-8"))
        except (OSError, ValueError):
            return "corrupt upload metadata"
        if time.time() > meta.get("expiresAt", 0):
            return "upload expired"
        if offset != meta.get("offset", 0):
            return f"offset mismatch: expected {meta['offset']}, got {offset}"
        # Verify chunk sha256
        actual = hashlib.sha256(chunk).hexdigest()
        if not hmac.compare_digest(actual, chunk_sha256):
            return f"checksum mismatch: expected {chunk_sha256}, got {actual}"
        dp = self._data_path(upload_id)
        with open(dp, "ab") as f:
            f.write(chunk)
        meta["offset"] = os.path.getsize(dp)
        if meta["offset"] >= meta["size"]:
            # File complete — verify full sha256
            full_hash = hashlib.sha256()
            with open(dp, "rb") as f:
                while True:
                    buf = f.read(64 * 1024)
                    if not buf:
                        break
                    full_hash.update(buf)
            if not hmac.compare_digest(full_hash.hexdigest(), meta["sha256"]):
                return "full file checksum mismatch"
            # Move to inbox
            ext = meta.get("ext", ".bin")
            dest = self._inbox / f"{meta['sha256']}{ext}"
            dp.replace(dest)
            # Write companion metadata
            inbox_meta = self._inbox / f"{meta['sha256']}.json"
            inbox_meta.write_text(json.dumps({
                "uploadId": upload_id, "sha256": meta["sha256"], "size": meta["size"],
                "recordingId": meta.get("recordingId"), "device": meta.get("device"),
                "startedAt": meta.get("startedAt"), "completedAt": _iso(time.time()),
            }, indent=2), "utf-8")
            mp.unlink(missing_ok=True)
            meta["offset"] = meta["size"]
            meta["complete"] = True
        else:
            mp.write_text(json.dumps(meta, indent=2), "utf-8")
        return None

    def delete(self, upload_id: str) -> bool:
        mp = self._meta_path(upload_id)
        dp = self._data_path(upload_id)
        any_deleted = False
        if mp.exists():
            mp.unlink()
            any_deleted = True
        if dp.exists():
            dp.unlink()
            any_deleted = True
        return any_deleted

    def prune_now(self) -> int:
        """Remove expired uploads. Returns count removed."""
        now = time.time()
        removed = 0
        for f in list(self.dir.glob("*.json")):
            try:
                meta = json.loads(f.read_text("utf-8"))
                if meta.get("expiresAt", 0) < now:
                    f.unlink(missing_ok=True)
                    self._data_path(f.stem).unlink(missing_ok=True)
                    removed += 1
            except (OSError, ValueError):
                pass
        return removed


# ── adapter ─────────────────────────────────────────────────────────────────

class _Client:
    __slots__ = ("ws", "device_id", "sessions", "phone_tools", "phone_tools_at")

    def __init__(self, ws: Any, device_id: str) -> None:
        self.ws, self.device_id, self.sessions = ws, device_id, set()   # empty set = every session
        # MATE-A3: the tools this app can run for the agent (from `client.hello.phoneTools`). The background
        # service's own socket never says, so it is never asked to do something it cannot.
        self.phone_tools: set[str] = set()
        self.phone_tools_at = 0.0


class PhoneBridgeAdapter(BasePlatformAdapter):
    MAX_MESSAGE_LENGTH = 0

    def __init__(self, config: PlatformConfig):
        super().__init__(config=config, platform=Platform("phone"))
        extra = config.extra or {}
        self._host = str(extra.get("host") or _secret("PHONE_BRIDGE_HOST", "") or "0.0.0.0")
        self._port = int(extra.get("port") or _secret("PHONE_BRIDGE_PORT", "") or DEFAULT_PORT)
        home = _hermes_home()
        self._home = home          # cron jobs (and the CLI that controls them) resolve from here
        db = extra.get("db_path") or str(home / "state.db")
        self._state = StateReader(Path(db))
        self._bridge_home = home / "phone_bridge"
        self._bridge_home.mkdir(parents=True, exist_ok=True)
        self._devices = DeviceStore(Path(extra.get("devices_path") or self._bridge_home / "devices.json"))
        self._hub_id = hashlib.sha256(f"{socket.gethostname()}:{home}".encode()).hexdigest()[:12]
        # Durable (sqlite, 3 days): a repeat after a restart or a late retry is still a duplicate.
        self._dedup = DurableDeduplicator(self._bridge_home / "dedup.sqlite3")
        self._create_lock = asyncio.Lock()   # serialises keyed kanban creates (check → create → remember)
        self._clients: set[_Client] = set()
        # MATE-A3: agent → phone tools (phone_notify/ask/speak/timer/open_url/location).
        self._phone_tools = phone_tools.PhoneToolHub(lambda: tuple(self._clients))
        self._tools_secret: Optional[str] = None
        self._runner: Optional["web.AppRunner"] = None
        self._poll_task: Optional[asyncio.Task] = None
        self._wake = asyncio.Event()
        self._cursor = 0
        self._last_status: dict[str, str] = {}
        self._pair_requests: dict[str, dict[str, Any]] = {}   # one-tap pairing waiting for the PC owner
        self._addresses: list[str] = []
        self._addresses_at = 0.0
        self._started = time.time()
        # Desktop notification for one-tap pairing; tests/e2e servers turn it off (they share this desktop).
        self._notify = _truthy(extra.get("notify", True))
        self._notify_id: Optional[str] = None
        self._projects = ProjectIndex()
        # Long-term memory (brain vault): read-only notes, searched for the «Память» screen.
        self._memory_root = Path(extra["memory_root"]) if extra.get("memory_root") else phone_memory.default_root()
        # MATE-L1: GGUF files the phone's own LLM downloads from here (folder of the owner's choosing).
        self._models_dir = Path(extra["models_dir"]) if extra.get("models_dir") else phone_localmodels.default_dir()
        # Decisions the phone can answer with a tap (exec approval / slash confirm / clarify).
        self._approvals = phone_approvals.ApprovalQueue()
        self._chat_projects = ChatProjects(Path(extra.get("projects_path") or self._bridge_home / "projects.json"))
        # Audio attachments reach the session as text (STT here); the audio itself is archived in
        # VoiceCorpus. No corpus configured = no archive, the transcript still works.
        self._voice = phone_voice.Voice(extra.get("voice_corpus") or _secret("VOICE_CORPUS_DIR", "") or None)
        # T16: tus uploads
        mate_data = Path(extra.get("mate_data") or os.path.expanduser("~/mate-data"))
        self._uploads = UploadStore(self._bridge_home, mate_data)
        # T16: TLS
        self._tls_dir = self._bridge_home / TLS_DIR
        self._tls_dir.mkdir(parents=True, exist_ok=True)
        self._ssl_ctx: Optional[ssl.SSLContext] = None
        self._site: Optional[web.TCPSite] = None
        self._reissuing = False
        # T15: presence mirror
        self._mate_data = mate_data
        self._presence: dict[str, Any] = {}
        self._presence_mtime: float = 0.0
        self._presence_changed_at: float = 0.0
        # Theme: the PC's effective theme, pushed as ``theme.changed`` when either file that decides
        # it moves — the dashboard's own ``dashboard.theme`` in config.yaml, or the pick a phone
        # stored through ``POST /v1/theme`` (settings.json). ``themes.current_theme`` owns which wins;
        # the phone maps the id onto its own palettes.
        self._themes_root = Path(extra["themes_root"]) if extra.get("themes_root") else home
        theme_config = phone_themes.config_path(self._themes_root)

        def _resolve_theme() -> str:
            try:
                return phone_theme_catalog.current_theme(self._themes_root)
            except Exception as e:  # catalog moved, or its settings unreadable: still push *something*
                logger.debug("[phone] theme resolve fell back to %s: %s", theme_config, e)
                return phone_themes.read_pc_theme(theme_config)

        self._theme = phone_themes.ThemeWatch(
            [theme_config, phone_theme_catalog.settings_path(self._themes_root)],
            resolve=_resolve_theme)

    # lifecycle ------------------------------------------------------------
    async def connect(self, *, is_reconnect: bool = False) -> bool:
        if not AIOHTTP_AVAILABLE:
            logger.warning("[phone] aiohttp not installed")
            return False
        try:
            self._cursor = await asyncio.to_thread(self._state.max_message_id)
            # Seed the PC theme before the first phone can say hello: status.snapshot carries it,
            # and a seeded watcher never reports the start-up value as a change.
            await asyncio.to_thread(self._theme.poll)
            # T16: TLS
            self._ssl_ctx = await asyncio.to_thread(self._ensure_tls)
            app = web.Application(middlewares=[self._auth_middleware], client_max_size=MAX_UPLOAD_BYTES + 1024 * 1024)
            r = app.router
            r.add_get("/v1/health", self._h_health)
            r.add_post("/v1/pair/start", self._h_pair_start)
            r.add_post("/v1/pair/complete", self._h_pair_complete)
            r.add_get("/v1/projects", self._h_projects)
            r.add_get("/v1/commands", self._h_commands)
            r.add_get("/v1/models", self._h_models)
            r.add_post("/v1/model", self._h_set_model)
            # Theme catalog the PC offers + remembering which one the phone picked.
            r.add_get("/v1/themes", self._h_themes)
            r.add_post("/v1/theme", self._h_set_theme)
            r.add_get("/v1/media", self._h_media)
            r.add_get("/v1/artifact", self._h_artifact)
            # Git view of a project folder (read-only): what is uncommitted, and its diff.
            r.add_get("/v1/git/status", self._h_git_status)
            r.add_get("/v1/git/diff", self._h_git_diff)
            r.add_get("/v1/pending", self._h_pending)
            r.add_post("/v1/approvals/{aid}", self._h_resolve_approval)
            r.add_get("/v1/search", self._h_search)
            # Long-term memory (brain vault): read-only search for the «Память» screen.
            r.add_get("/v1/memory/search", self._h_memory_search)
            r.add_get("/v1/memory/graph", self._h_memory_graph)
            r.add_get("/v1/memory/note", self._h_memory_note)
            # MATE-L1: the facts the phone's own Mate keeps as its context cache, and the model files it runs.
            r.add_get("/v1/memory/user", self._h_memory_user)
            r.add_get("/v1/models/local", self._h_models_local)
            r.add_get("/v1/models/local/{name}", self._h_model_local_file)
            r.add_get("/v1/cron", self._h_cron)
            r.add_post("/v1/cron/{jid}/{action}", self._h_cron_action)
            r.add_get("/v1/kanban", self._h_kanban)
            r.add_get("/v1/kanban/{board}/{tid}", self._h_kanban_task)
            r.add_get("/v1/kanban/{board}/{tid}/log", self._h_kanban_log)
            # Writes go through `hermes kanban` on the PC (kanban_actions.py) — never into kanban.db.
            r.add_get("/v1/kanban/assignees", self._h_kanban_assignees)
            r.add_post("/v1/kanban/{board}/tasks", self._h_kanban_create)
            r.add_post("/v1/kanban/{board}/{tid}/comment", self._h_kanban_comment)
            r.add_post("/v1/kanban/{board}/{tid}/status", self._h_kanban_status)
            r.add_get("/v1/sessions", self._h_sessions)
            r.add_get("/v1/sessions/{sid}", self._h_session)
            r.add_get("/v1/sessions/{sid}/messages", self._h_messages)
            r.add_post("/v1/chats", self._h_new_chat)
            r.add_post("/v1/chats/{chat_id}/messages", self._h_send)
            r.add_get("/v1/chats/{chat_id}/session", self._h_chat_session)
            r.add_post("/v1/sessions/{sid}/messages", self._h_send_to_session)
            r.add_get("/pair", self._h_pair_page)
            r.add_post("/v1/device/revoke", self._h_device_revoke)
            r.add_post("/v1/pair/request", self._h_pair_request)
            r.add_get("/v1/pair/request/{rid}", self._h_pair_request_status)
            r.add_get("/pair/requests", self._h_pair_requests_list)
            r.add_post("/pair/requests/{rid}/{decision}", self._h_pair_decide)
            r.add_get("/v1/ws", self._h_ws)
            # MATE-A3: the agent's phone tools call in here (this machine only, shared secret).
            r.add_post(phone_tools.CALL_PATH, self._h_phone_tools_call)
            # T16: tus upload endpoints
            r.add_post("/v1/uploads", self._h_uploads_create)
            r.add_head("/v1/uploads/{uid}", self._h_uploads_head)
            r.add_patch("/v1/uploads/{uid}", self._h_uploads_patch)
            r.add_delete("/v1/uploads/{uid}", self._h_uploads_delete)
            # T16: device management
            r.add_get("/v1/devices", self._h_devices_list)
            self._runner = web.AppRunner(app)
            await self._runner.setup()
            site = TCPSite(self._runner, self._host, self._port, ssl_context=self._ssl_ctx)
            self._site = site
            await site.start()
            self._tools_secret = await asyncio.to_thread(
                phone_tools.write_runtime, self._bridge_home, port=self._port, host=self._host)
            self._poll_task = asyncio.create_task(self._poll_loop(), name="phone-bridge-poll")
            self._mark_connected()
            self._wire_plugin_handlers(None)
            scheme = "https" if self._ssl_ctx else "http"
            logger.info("[phone] listening on %s://%s:%s (cursor=%s, paired devices=%s, tls=%s)",
                        scheme, self._host, self._port, self._cursor, self._devices.count(), bool(self._ssl_ctx))
            return True
        except Exception as e:
            logger.error("[phone] failed to start: %s", e)
            self._set_fatal_error("phone_bind_failed", str(e), retryable=True)
            return False

    async def disconnect(self) -> None:
        self._running = False
        self._mark_disconnected()
        if self._poll_task:
            self._poll_task.cancel()
            try:
                await self._poll_task
            except (asyncio.CancelledError, Exception):
                pass
            self._poll_task = None
        for c in list(self._clients):
            try:
                await c.ws.close()
            except Exception:
                pass
        self._clients.clear()
        if self._tools_secret:
            await asyncio.to_thread(phone_tools.remove_runtime, self._bridge_home, self._tools_secret)
            self._tools_secret = None
        if self._runner:
            await self._runner.cleanup()
            self._runner = None

    # gateway -> phone -----------------------------------------------------
    SUPPORTS_MESSAGE_EDITING = True

    async def _live(self, chat_id: str, live_id: str, text: Optional[str], final: bool = False) -> None:
        """Ephemeral, not persisted: streaming previews, tool progress, slash-command replies.
        The phone drops a preview once the persisted message lands via ``message.created``."""
        sid = await asyncio.to_thread(self._state.find_phone_session, chat_id)
        ev: dict[str, Any] = {"type": "live.remove" if text is None else "live.update", "chatId": chat_id,
                              "sessionId": sid, "liveId": live_id, "at": _iso(time.time())}
        if text is not None:
            ev.update(text=text, final=final)
        await self._broadcast(ev, session_id=sid)

    async def send(self, chat_id: str, content: str, reply_to: Optional[str] = None,
                   metadata: Optional[dict[str, Any]] = None) -> SendResult:
        # Persisted replies reach the phone through the DB poller (woken now); everything the gateway
        # sends is also pushed live, so streaming previews and command replies show up immediately.
        live_id = uuid.uuid4().hex[:12]
        if _is_home_channel_nag(content):
            # Cron results must not land on a phone by accident; the hint is noise in every new chat.
            return SendResult(success=True, message_id=live_id)
        await self._live(chat_id, live_id, content or "")
        self._wake.set()
        return SendResult(success=True, message_id=live_id)

    async def edit_message(self, chat_id: str, message_id: str, content: str, *,
                           finalize: bool = False) -> SendResult:
        await self._live(chat_id, message_id, content or "", final=finalize)
        if finalize:
            self._wake.set()
        return SendResult(success=True, message_id=message_id)

    async def delete_message(self, chat_id: str, message_id: str) -> bool:
        await self._live(chat_id, message_id, None)
        return True

    # voice replies (auto-TTS / `text_to_speech`) --------------------------------
    async def send_voice(self, chat_id: str, audio_path: str, caption: Optional[str] = None,
                         reply_to: Optional[str] = None, metadata: Optional[dict[str, Any]] = None,
                         **kwargs: Any) -> SendResult:
        """Deliver the gateway's TTS audio as a playable voice note on the phone.

        The file leaves the gateway's temp dir the moment this returns (``_send_voice_reply``
        unlinks it in a ``finally``), so a URL into that dir would be dead before the phone loads
        it. Instead the bytes are copied under ``<cache root>/voice/`` — the one tree
        ``/v1/media`` already serves with the device token — and the phone is told about it with a
        ``voice.reply`` frame. ``live.update`` is the wrong channel: it is text-only and dropped as
        soon as the persisted text reply lands, which is exactly when the player must still exist.
        """
        try:
            staged = await asyncio.to_thread(self._stage_voice, audio_path)
        except (OSError, ValueError) as e:
            logger.warning("[phone] send_voice could not stage %s: %s", audio_path, e)
            return await super().send_voice(chat_id, audio_path, caption=caption, reply_to=reply_to,
                                            metadata=metadata, **kwargs)
        if not self._clients:
            # No screen to play it on: don't leave a file behind that nobody will ever fetch.
            try:
                os.unlink(staged[0])
            except OSError:
                pass
            return SendResult(success=False, error="no phone connected")
        path, name, mime = staged
        live_id = uuid.uuid4().hex[:12]
        sid = await asyncio.to_thread(self._state.find_phone_session, chat_id)
        await self._broadcast({
            "type": "voice.reply", "chatId": chat_id, "sessionId": sid, "liveId": live_id,
            "path": str(path), "name": name, "mime": mime, "caption": caption or "",
            "at": _iso(time.time()),
        }, session_id=sid)
        return SendResult(success=True, message_id=live_id)

    @staticmethod
    def _stage_voice(audio_path: str) -> tuple[Path, str, str]:
        """Copy one TTS file into the served cache; (path, original name, mime). Blocking."""
        src = Path(os.path.realpath(os.path.expanduser(str(audio_path))))
        if not src.is_file():
            raise OSError("no such audio file")
        ext = src.suffix.lower()
        if ext not in VOICE_EXTS:
            raise ValueError(f"unsupported audio container {ext or '(none)'}")
        if src.stat().st_size > MAX_UPLOAD_BYTES:
            raise ValueError("audio file is too large to play")
        root = phone_artifacts.cache_root() / VOICE_CACHE_DIR
        root.mkdir(parents=True, exist_ok=True)
        # Prune yesterday's notes so the cache does not grow with every spoken reply.
        cutoff = time.time() - VOICE_TTL_S
        for old in root.glob("*"):
            try:
                if old.stat().st_mtime < cutoff:
                    old.unlink()
            except OSError:
                continue
        target = root / f"{uuid.uuid4().hex[:16]}{ext}"
        shutil.copyfile(src, target)
        try:
            os.chmod(target, 0o600)
        except OSError:
            pass
        return target, src.name, _AUDIO_MIME.get(ext, "audio/mpeg")

    def _set_voice_replies(self, chat_id: str, on: bool) -> None:
        """Remember that this phone chat wants spoken replies.

        The base adapter already answers "should auto-TTS fire for this chat?" from its own two
        sets, the same ones ``/voice on|tts|off`` writes, so the phone's switch rides there instead
        of a parallel flag: an explicit ``/voice`` typed on the PC still wins (the runner checks its
        own per-chat mode first), and the phone wins over the PC-wide ``voice.auto_tts`` default.
        """
        if on:
            self._auto_tts_disabled_chats.discard(chat_id)
            self._auto_tts_enabled_chats.add(chat_id)
        else:
            self._auto_tts_enabled_chats.discard(chat_id)
            self._auto_tts_disabled_chats.add(chat_id)

    # interactive prompts: exec approval / slash confirm / clarify -----------------
    async def _push_approval(self, *, kind: str, chat_id: str, session_key: str, title: str,
                             text: str, actions: list[dict[str, str]], command: Optional[str] = None,
                             confirm_id: Optional[str] = None, request_id: Optional[str] = None,
                             ttl_s: Optional[float] = None) -> SendResult:
        """Publish one card and remember it until a tap (or the gateway's own timeout)."""
        if not self._clients:
            # Nobody can tap: let the gateway fall back to its /approve-style text prompt.
            return SendResult(success=False, error="no phone connected")
        pending = await asyncio.to_thread(
            self._approvals.add, kind=kind, session_key=session_key, chat_id=chat_id, title=title,
            text=text, actions=actions, command=command, confirm_id=confirm_id,
            request_id=request_id, ttl_s=ttl_s)
        await self._broadcast({**pending.event(), "type": "approval.request"})
        self._wake.set()
        return SendResult(success=True, message_id=pending.id)

    async def _send_exec_approval_prompt(self, prompt: Any) -> SendResult:
        """Buttons for a dangerous command; the phone answers via POST /v1/approvals/{id}."""
        request_id = None
        try:  # exact id when the gateway exposes it, so two queued prompts cannot swap answers
            from tools.approval import list_gateway_approvals
            snapshots = await asyncio.to_thread(list_gateway_approvals, prompt.session_key)
            match = [s for s in reversed(snapshots) if str(s.get("command") or "") == str(prompt.command or "")]
            request_id = str(match[0].get("request_id") or "") or None if match else None
        except Exception:
            request_id = None
        return await self._push_approval(
            kind="exec", chat_id=prompt.chat_id, session_key=prompt.session_key,
            title="Approve this command?", text=prompt.text,
            actions=phone_approvals.exec_actions(list(prompt.actions or [])),
            command=prompt.command, request_id=request_id)

    async def send_slash_confirm(self, chat_id: str, title: str, message: str, session_key: str,
                                 confirm_id: str, metadata: Optional[dict[str, Any]] = None) -> SendResult:
        return await self._push_approval(
            kind="slash", chat_id=chat_id, session_key=session_key, title=title or "Confirm",
            text=message, actions=phone_approvals.slash_actions(), confirm_id=confirm_id)

    async def send_clarify(self, chat_id: str, question: str, choices: Optional[list], clarify_id: str,
                           session_key: str, metadata: Optional[dict[str, Any]] = None) -> SendResult:
        if not choices:
            return await super().send_clarify(chat_id=chat_id, question=question, choices=None,
                                              clarify_id=clarify_id, session_key=session_key,
                                              metadata=metadata)
        return await self._push_approval(
            kind="clarify", chat_id=chat_id, session_key=session_key, title="Hermes asks",
            text=question, actions=phone_approvals.clarify_actions(list(choices)), confirm_id=clarify_id)

    async def get_chat_info(self, chat_id: str) -> dict[str, Any]:
        return {"name": f"phone:{chat_id[:8]}", "type": "dm", "chat_id": chat_id}

    # poller: DB changes -> websocket -------------------------------------
    async def _poll_loop(self) -> None:
        while True:
            try:
                try:
                    await asyncio.wait_for(self._wake.wait(), timeout=POLL_INTERVAL_S)
                except asyncio.TimeoutError:
                    pass
                self._wake.clear()
                # T15: check presence.json for changes
                await self._poll_presence()
                await self._poll_theme()
                await self._close_revoked_clients()

                if not self._clients:
                    # Nobody listening: keep the cursor current so a later hello replays via ``since``.
                    self._cursor = await asyncio.to_thread(self._state.max_message_id)
                    continue
                msgs = await asyncio.to_thread(self._state.since, self._cursor, 500)
                for m in msgs:
                    self._cursor = max(self._cursor, m["id"])
                    await self._broadcast({"type": "message.created", "sessionId": m["sessionId"], "message": m},
                                          session_id=m["sessionId"])
                await self._emit_status_changes(touched={m["sessionId"] for m in msgs})
            except asyncio.CancelledError:
                raise
            except Exception as e:
                logger.warning("[phone] poll failed: %s", e)
                await asyncio.sleep(2)

    async def _close_revoked_clients(self) -> None:
        """Close the sockets of devices revoked out of band (``cli.py revoke`` edits devices.json)."""
        if not self._clients:
            return
        revoked = await asyncio.to_thread(self._devices.revoked_ids)
        if not revoked:
            return
        for c in [c for c in self._clients if c.device_id in revoked]:
            self._clients.discard(c)
            try:
                await c.ws.close(code=4001, message=b"revoked")
            except Exception:
                pass

    async def _emit_status_changes(self, touched: set[str]) -> None:
        working = await asyncio.to_thread(self._state.active_leases)
        changed = {s for s in working | set(self._last_status) if
                   ("working" if s in working else "idle") != self._last_status.get(s, "idle")}
        for sid in changed | {s for s in touched if s in working}:
            status = "working" if sid in working else "idle"
            if self._last_status.get(sid) == status and sid not in changed:
                continue
            self._last_status[sid] = status
            tail = await asyncio.to_thread(self._state.tail, sid, 1) if status == "idle" else []
            row = await asyncio.to_thread(self._state.session_row, sid)
            # source/title let the phone's background service decide what deserves a notification.
            await self._broadcast({"type": "session.updated", "sessionId": sid, "status": status,
                                   "lastMessage": tail[-1] if tail else None, "at": _iso(time.time()),
                                   "source": row["source"] if row else None,
                                   "title": (row["title"] if row else None) or None},
                                  session_id=sid)
        self._last_status = {s: v for s, v in self._last_status.items() if v == "working" or s in changed}

    async def _broadcast(self, event: dict[str, Any], session_id: Optional[str] = None) -> None:
        raw = json.dumps(event, ensure_ascii=False)
        for c in list(self._clients):
            if session_id and c.sessions and session_id not in c.sessions:
                continue
            try:
                await c.ws.send_str(raw)
            except Exception:
                self._clients.discard(c)

    # T15: presence mirror --------------------------------------------------------
    async def _poll_presence(self) -> None:
        """Poll presence.json, debounce 2s, broadcast ``presence.updated`` on change."""
        path = self._mate_data / PRESENCE_FILE
        try:
            mtime = await asyncio.to_thread(lambda: path.stat().st_mtime)
        except OSError:
            return
        if mtime == self._presence_mtime:
            return
        # File changed — start or extend debounce window
        now = time.time()
        if self._presence_changed_at == 0:
            self._presence_changed_at = now
        elif now - self._presence_changed_at < PRESENCE_DEBOUNCE_S:
            return  # still in debounce window
        # Debounce elapsed: read and broadcast
        self._presence_mtime = mtime
        self._presence_changed_at = 0
        try:
            data = json.loads(await asyncio.to_thread(lambda: path.read_text("utf-8")))
        except (OSError, ValueError):
            return
        if data == self._presence:
            return
        self._presence = data
        event: dict[str, Any] = {
            "type": "presence.updated",
            "state": data.get("state"),
            "current_block": data.get("current_block"),
            "last_kick": data.get("last_kick"),
            "last_brief": data.get("last_brief"),
            "avatar": data.get("avatar"),
            "updated_at": data.get("updated_at"),
        }
        await self._broadcast(event)

    # theme ----------------------------------------------------------------
    async def _poll_theme(self) -> None:
        """The PC's dashboard theme moved (``config.yaml`` rewritten) -> tell every phone.

        One ``stat`` per poll tick; the watcher returns an id only when it actually differs, so this
        broadcasts nothing on a quiet PC. The phone maps the PC id onto its own palette and applies
        it live — no restart, no re-pairing.
        """
        changed = await asyncio.to_thread(self._theme.poll)
        if changed is not None:
            await self._broadcast(phone_themes.theme_changed_event(changed))

    # http -----------------------------------------------------------------
    @web.middleware
    async def _auth_middleware(self, request: "web.Request", handler):
        if (request.path in ("/v1/health", "/v1/pair/complete", "/v1/pair/start", "/v1/pair/request", "/pair", "/v1/ws",
                            phone_tools.CALL_PATH)
                or request.path.startswith(("/v1/pair/request/", "/pair/requests"))):
            return await handler(request)
        auth = request.headers.get("Authorization", "")
        token = auth[7:].strip() if auth.startswith("Bearer ") else ""
        device_id = self._devices.authenticate(token)
        if not device_id:
            return web.json_response({"error": {"code": "UNAUTHORIZED", "message": "pair this device first"}}, status=401)
        request["device_id"] = device_id
        return await handler(request)

    @staticmethod
    def _err(status: int, code: str, message: str) -> "web.Response":
        return web.json_response({"error": {"code": code, "message": message}}, status=status)

    async def _h_health(self, request: "web.Request") -> "web.Response":
        return web.json_response({
            "ok": True, "apiVersion": API_VERSION, "time": _iso(time.time()),
            "hub": {"status": "up", "uptimeSec": int(time.time() - self._started),
                    "displayName": socket.gethostname().split(".")[0], "hubId": self._hub_id,
                    "addresses": await self._get_addresses()},
            "pairing": {"required": True, "devicesPaired": self._devices.count(), "oneTap": True},
            "cursor": self._cursor, "clients": len(self._clients),
        })

    async def _h_pair_start(self, request: "web.Request") -> "web.Response":
        if request.remote not in ("127.0.0.1", "::1"):
            return self._err(403, "LOCAL_ONLY", "pairing codes can only be created on this PC")
        return web.json_response(self._devices.start_pair(), status=201)

    async def _h_pair_complete(self, request: "web.Request") -> "web.Response":
        if self._devices.rate_limited(request.remote or "?"):
            return self._err(429, "RATE_LIMITED", "too many attempts, wait a minute")
        try:
            body = await request.json()
        except ValueError:
            return self._err(400, "VALIDATION_ERROR", "invalid JSON")
        res = self._devices.complete_pair(str(body.get("code", "")).strip(), body.get("pairId"),
                                          str(body.get("deviceName", "")).strip(), str(body.get("platform", "")),
                                          str(body.get("appVersion", "")))
        if not res:
            return self._err(400, "PAIR_CODE_INVALID", "unknown, used or expired code")
        return web.json_response({**res, "tokenType": "Bearer", "hub": await self._hub_info()},
                                 status=201)

    async def _get_addresses(self) -> list[str]:
        if time.time() - self._addresses_at > ADDRESS_CACHE_S or not self._addresses:
            self._addresses = await asyncio.to_thread(self._phone_urls)
            self._addresses_at = time.time()
            # T16: addresses changed since the leaf was issued (PC roamed to a new
            # Wi-Fi/Tailscale IP) -> re-issue the leaf in the background and re-cert
            # the listener so https://<new-address> verifies for pinned-root phones.
            # The flag is taken BEFORE the await: two requests arriving together both passed the
            # check while the first was still comparing SANs, and two re-issues raced over the same
            # files (2026-11-27: cert.pem from one, key.pem from the other).
            if self._ssl_ctx and not self._reissuing:
                self._reissuing = True
                try:
                    changed = await asyncio.to_thread(self._leaf_sans_changed, self._addresses)
                except Exception:
                    changed = False
                if changed:
                    asyncio.get_running_loop().create_task(self._reissue_leaf_task())
                else:
                    self._reissuing = False
        return self._addresses

    async def _hub_info(self) -> dict[str, Any]:
        info = {"displayName": socket.gethostname().split(".")[0], "hubId": self._hub_id,
                "addresses": await self._get_addresses()}
        fp = await asyncio.to_thread(lambda: self._tls_fingerprint)
        if fp:
            info["tlsFingerprint"] = fp
        return info

    # one-tap pairing ---------------------------------------------------------
    def _is_local(self, request: "web.Request") -> bool:
        if request.remote not in ("127.0.0.1", "::1"):
            return False
        origin = request.headers.get("Origin")
        # A web page open in the PC browser must not approve phones behind the owner's back (CSRF).
        return origin in (None, "null", f"https://127.0.0.1:{self._port}", f"https://localhost:{self._port}")

    def _prune_requests(self) -> None:
        now = time.time()
        self._pair_requests = {k: v for k, v in self._pair_requests.items()
                               if v["expires"] > now or v["status"] == "approved" and v["expires"] + 60 > now}

    def _notify_pc(self, name: str, confirm: str, ip: str = "") -> None:
        """One normal-urgency notification that REPLACES the previous one (never a growing stack),
        expiring with the request. Off for test servers."""
        import shutil, subprocess
        if not self._notify or not shutil.which("notify-send"):
            return
        cmd = ["notify-send", "-a", "Hermes", "-u", "normal", "-t", str(PAIR_REQUEST_TTL_S * 1000), "-p"]
        if self._notify_id:
            cmd += ["-r", self._notify_id]
        cmd += ["Hermes Phone: connection request",
                f"{name}{f' ({ip})' if ip else ''} wants to connect — code {confirm}.\n"
                f"Allow on https://127.0.0.1:{self._port}/pair (ignore it if this isn't your phone)."]
        try:
            out = subprocess.run(cmd, capture_output=True, text=True, timeout=3).stdout.strip()
            self._notify_id = out if out.isdigit() else self._notify_id
        except Exception:
            pass

    async def _h_device_revoke(self, request: "web.Request") -> "web.Response":
        """The phone disconnects itself: its token stops working on this PC immediately."""
        ok = self._devices.revoke(request["device_id"])
        for c in [c for c in self._clients if c.device_id == request["device_id"]]:
            try:
                await c.ws.close()
            except Exception:
                pass
        return web.json_response({"ok": ok})

    async def _h_pair_request(self, request: "web.Request") -> "web.Response":
        if self._devices.rate_limited(request.remote or "?"):
            return self._err(429, "RATE_LIMITED", "too many attempts, wait a minute")
        try:
            body = await request.json()
        except ValueError:
            return self._err(400, "VALIDATION_ERROR", "invalid JSON")
        self._prune_requests()
        if sum(1 for r in self._pair_requests.values() if r["status"] == "pending") >= 5:
            return self._err(429, "RATE_LIMITED", "too many phones waiting for approval")
        rid = secrets.token_urlsafe(18)   # unguessable: only the requesting phone can collect the token
        confirm = f"{secrets.randbelow(10**4):04d}"
        name = "".join(ch for ch in str(body.get("deviceName", "")) if ch.isprintable()).strip()[:60] or "phone"
        now = time.time()
        self._pair_requests[rid] = {"name": name, "platform": str(body.get("platform", ""))[:20],
                                    "appVersion": str(body.get("appVersion", ""))[:20], "ip": request.remote,
                                    "confirm": confirm, "created": now, "expires": now + PAIR_REQUEST_TTL_S,
                                    "status": "pending", "result": None}
        await asyncio.to_thread(self._notify_pc, name, confirm, request.remote or "")
        logger.info("[phone] pairing request from %s (%s), code %s", name, request.remote, confirm)
        return web.json_response({"requestId": rid, "confirm": confirm, "expiresAt": _iso(now + PAIR_REQUEST_TTL_S),
                                  "hub": await self._hub_info()}, status=201)

    async def _h_pair_request_status(self, request: "web.Request") -> "web.Response":
        self._prune_requests()
        r = self._pair_requests.get(request.match_info["rid"])
        if not r:
            return web.json_response({"status": "expired"})
        if r["status"] == "approved" and r["result"]:
            res = r["result"]
            del self._pair_requests[request.match_info["rid"]]          # token handed out exactly once
            return web.json_response({"status": "approved", **res, "tokenType": "Bearer", "expiresAt": None,
                                      "hub": await self._hub_info()})
        return web.json_response({"status": r["status"]})

    async def _h_pair_requests_list(self, request: "web.Request") -> "web.Response":
        if not self._is_local(request):
            return self._err(403, "LOCAL_ONLY", "open this page on the PC itself")
        self._prune_requests()
        return web.json_response({"items": [
            {"id": k, "name": v["name"], "platform": v["platform"], "ip": v["ip"], "confirm": v["confirm"],
             "expiresIn": int(v["expires"] - time.time())}
            for k, v in self._pair_requests.items() if v["status"] == "pending"]})

    async def _h_pair_decide(self, request: "web.Request") -> "web.Response":
        if not self._is_local(request):
            return self._err(403, "LOCAL_ONLY", "approve phones on the PC itself")
        self._prune_requests()
        rid, decision = request.match_info["rid"], request.match_info["decision"]
        r = self._pair_requests.get(rid)
        if not r or r["status"] != "pending":
            return self._err(404, "REQUEST_NOT_FOUND", "request expired or already handled")
        if decision == "approve":
            r["result"] = self._devices.issue(r["name"], r["platform"], r["appVersion"])
            r["status"] = "approved"
        elif decision == "deny":
            r["status"] = "denied"
        else:
            return self._err(400, "VALIDATION_ERROR", "approve or deny")
        logger.info("[phone] pairing request %s: %s", r["name"], r["status"])
        return web.json_response({"ok": True, "status": r["status"]})

    async def _h_phone_tools_call(self, request: "web.Request") -> "web.Response":
        """The agent's ``phone_*`` tools (any thread, any gateway turn) land here: local machine + shared secret."""
        given = request.headers.get(phone_tools.SECRET_HEADER, "")
        if (not self._is_local(request) or not self._tools_secret
                or not hmac.compare_digest(given.encode(), self._tools_secret.encode())):
            return self._err(403, "LOCAL_ONLY", "phone tools are called from this PC only")
        try:
            body = await request.json()
        except ValueError:
            return self._err(400, "VALIDATION_ERROR", "JSON body expected")
        if not isinstance(body, dict):
            return self._err(400, "VALIDATION_ERROR", "JSON object expected")
        tool = str(body.get("tool") or "")
        if tool not in phone_tools.TOOLS:
            return self._err(400, "VALIDATION_ERROR", f"unknown phone tool {tool!r}")
        return web.json_response(await self._phone_tools.call(tool, body.get("args")))

    # T16: tus upload handlers --------------------------------------------------
    @staticmethod
    def _parse_tus_meta(value: str) -> dict[str, str]:
        """Parse tus Upload-Metadata header: name <base64>,name <base64>,..."""
        out = {}
        if not value:
            return out
        for part in value.split(","):
            part = part.strip()
            if " " in part:
                k, b64 = part.split(" ", 1)
            else:
                k, b64 = part, ""
            out[k.strip()] = b64.strip()
        return out

    async def _h_uploads_create(self, request: "web.Request") -> "web.Response":
        """POST /v1/uploads — tus creation. Idempotent by sha256 content."""
        try:
            body = await request.json()
        except ValueError:
            return self._err(400, "VALIDATION_ERROR", "invalid JSON")
        sha256 = str(body.get("sha256", "")).strip()
        if not sha256 or len(sha256) != 64:
            return self._err(400, "VALIDATION_ERROR", "sha256 required (64 hex chars)")
        try:
            size = int(body.get("size", 0))
        except (ValueError, TypeError):
            return self._err(400, "VALIDATION_ERROR", "size must be an integer")
        if size <= 0 or size > MAX_UPLOAD_BYTES * 4:
            return self._err(400, "VALIDATION_ERROR", f"size must be 1..{MAX_UPLOAD_BYTES * 4}")
        recording_id = str(body.get("recordingId", "")).strip()
        kind = str(body.get("kind", "audio")).strip()
        ext = ".wav" if kind == "audio" else ".bin"
        device = request.get("device_id", "unknown")
        started_at = body.get("startedAt", time.time())
        result = await asyncio.to_thread(self._uploads.create, sha256, size, recording_id, device, started_at, ext)
        if not result:
            return self._err(500, "UPLOAD_FAILED", "could not create upload")
        if result.get("complete"):
            return web.json_response({
                "uploadId": result["uploadId"], "offset": result["offset"],
                "complete": True, "sha256": sha256, "path": result.get("path"),
            }, status=200)
        return web.json_response({
            "uploadId": result["uploadId"], "offset": result["offset"],
            "complete": False, "expiresAt": result.get("expiresAt"),
        }, status=201)

    async def _h_uploads_head(self, request: "web.Request") -> "web.Response":
        """HEAD /v1/uploads/{uid} — return current offset."""
        uid = request.match_info["uid"]
        meta = await asyncio.to_thread(self._uploads.info, uid)
        if not meta:
            return self._err(404, "UPLOAD_NOT_FOUND", "no such upload")
        return web.Response(
            headers={"Upload-Offset": str(meta.get("offset", 0)),
                     "Upload-Length": str(meta.get("size", 0)),
                     "Upload-Expires": _iso(meta.get("expiresAt")) or ""},
        )

    async def _h_uploads_patch(self, request: "web.Request") -> "web.Response":
        """PATCH /v1/uploads/{uid} — append a chunk with sha256 checksum."""
        uid = request.match_info["uid"]
        offset_header = request.headers.get("Upload-Offset", "")
        try:
            offset = int(offset_header)
        except (ValueError, TypeError):
            return self._err(400, "VALIDATION_ERROR", "Upload-Offset header required")
        checksum_header = request.headers.get("Upload-Checksum", "")
        # Format: sha256 <hex>
        if " " not in checksum_header:
            return self._err(400, "VALIDATION_ERROR", "Upload-Checksum header required: sha256 <hex>")
        algo, expected = checksum_header.split(" ", 1)
        if algo.lower() != "sha256" or len(expected.strip()) != 64:
            return self._err(400, "VALIDATION_ERROR", "Upload-Checksum must be sha256 <64 hex chars>")
        expected = expected.strip().lower()
        chunk = await request.read()
        if not chunk:
            return self._err(400, "VALIDATION_ERROR", "empty chunk")
        if len(chunk) > CHUNK_SIZE_MAX:
            return self._err(413, "CHUNK_TOO_LARGE", f"max chunk size is {CHUNK_SIZE_MAX} bytes")
        # Read the state BEFORE the write: append() removes the .json once the file is complete,
        # so info() afterwards would answer offset 0 and no Upload-Completed for the last chunk.
        before = await asyncio.to_thread(self._uploads.info, uid)
        error = await asyncio.to_thread(self._uploads.append, uid, chunk, offset, expected)
        if error:
            if "checksum mismatch" in error.lower():
                return self._err(460, "CHECKSUM_MISMATCH", error)
            if "expired" in error.lower():
                return self._err(410, "UPLOAD_EXPIRED", error)
            if "not found" in error.lower():
                return self._err(404, "UPLOAD_NOT_FOUND", error)
            return self._err(400, "UPLOAD_ERROR", error)
        # append() accepted the chunk only at offset == stored offset, so the new offset is exact.
        offset = offset + len(chunk)
        complete = bool(before) and offset >= int(before.get("size", 0))
        resp = web.Response(headers={"Upload-Offset": str(offset)})
        if complete:
            resp.headers["Upload-Completed"] = "1"
        return resp

    async def _h_uploads_delete(self, request: "web.Request") -> "web.Response":
        """DELETE /v1/uploads/{uid} — cancel an upload."""
        uid = request.match_info["uid"]
        ok = await asyncio.to_thread(self._uploads.delete, uid)
        if not ok:
            return self._err(404, "UPLOAD_NOT_FOUND", "no such upload")
        return web.json_response({"ok": True})

    async def _h_devices_list(self, request: "web.Request") -> "web.Response":
        """GET /v1/devices — list all paired devices."""
        devices = await asyncio.to_thread(self._devices.list_devices)
        return web.json_response({"items": devices})

    # projects ---------------------------------------------------------------
    def _project_of(self, item: dict[str, Any]) -> Optional[str]:
        return (self._chat_projects.session(item["id"])
                or (self._chat_projects.chat(item.get("chatId")) if item.get("source") == "phone" else None)
                or self._projects.for_path(item.get("_root"), item.get("_cwd")))

    def _annotate(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        for i in items:
            slug = self._project_of(i)
            p = self._projects.get(slug)
            i["project"] = {"slug": p["slug"], "name": p["name"]} if p else None
            i.pop("_cwd", None); i.pop("_root", None)
        return items

    def _all_annotated(self) -> list[dict[str, Any]]:
        return self._annotate(self._state.list_sessions(5000, None, None, False))

    async def _h_projects(self, request: "web.Request") -> "web.Response":
        projects = await asyncio.to_thread(self._projects.list)
        sessions = await asyncio.to_thread(self._all_annotated)
        stats: dict[str, dict[str, Any]] = {}
        for s in sessions:
            if s["project"]:
                st = stats.setdefault(s["project"]["slug"], {"count": 0, "last": 0.0, "working": 0})
                st["count"] += 1
                st["last"] = max(st["last"], s["_ts"] or 0)
                st["working"] += s["status"] == "working"
        out = []
        for p in projects:
            st = stats.get(p["slug"], {"count": 0, "last": 0.0, "working": 0})
            out.append({"slug": p["slug"], "name": p["name"], "icon": p.get("icon"), "color": p.get("color"),
                        "description": p.get("description"), "path": p.get("path"),
                        "sessionCount": st["count"], "workingCount": st["working"],
                        "updatedAt": _iso(st["last"]) if st["last"] else None, "_last": st["last"]})
        out.sort(key=lambda p: (-p["_last"], p["name"].lower()))
        for p in out:
            p.pop("_last", None)
        return web.json_response({"items": out})

    async def _h_commands(self, request: "web.Request") -> "web.Response":
        """Slash-command catalog for the composer's `/` palette — the gateway's own registry."""
        refresh = _truthy(request.query.get("refresh"))
        items = await asyncio.to_thread(command_catalog.command_catalog, refresh)
        return web.json_response({"items": items})

    async def _h_models(self, request: "web.Request") -> "web.Response":
        """Provider/model catalog (same inventory as the desktop picker) + the chat's model/effort.

        ``current.reasoning`` comes from the session's own ``model_config`` — the gateway's record of
        the level this chat runs at — so the sheet can show the truth instead of the phone's guess.
        """
        refresh = _truthy(request.query.get("refresh"))
        data = await asyncio.to_thread(command_catalog.model_catalog, refresh)
        current = dict(data.get("current") or {})
        sid = request.query.get("session")
        if sid:
            row = await asyncio.to_thread(self._state.session_row, sid)
            if row:
                if row.get("model"):
                    current["model"] = row["model"]
                current["reasoning"] = session_reasoning(row.get("model_config"))
        return web.json_response({"current": current, "providers": data.get("providers") or []})

    async def _h_set_model(self, request: "web.Request") -> "web.Response":
        """Switch THIS chat's model — and optionally its thinking depth — by replaying the gateway's
        own ``/model … --session`` command.

        The gateway owns validation, cost guards, the session override, the DB write and the agent
        eviction; the phone only supplies the pick. ``reasoning`` rides along as ``--reasoning
        <level>`` on that same command (the gateway applies and clamps it exactly like /reasoning).
        An unknown level is refused here so a typo never reaches the gateway as a silent no-op.
        """
        try:
            body = await request.json() if request.can_read_body else {}
        except ValueError:
            return self._err(400, "VALIDATION_ERROR", "invalid JSON")
        target = str((body or {}).get("model") or "").strip()
        provider = str((body or {}).get("provider") or "").strip()
        sid = str((body or {}).get("sessionId") or "").strip()
        reasoning = str((body or {}).get("reasoning") or "").strip().lower()
        if not target or any(ch in target for ch in "\n\r") or any(ch in provider for ch in "\n\r"):
            return self._err(400, "VALIDATION_ERROR", "model is required")
        if reasoning and reasoning not in REASONING_LEVELS:
            return self._err(400, "VALIDATION_ERROR",
                             f"reasoning must be one of {', '.join(REASONING_LEVELS)}")
        chat_id = str((body or {}).get("chatId") or "").strip()
        if sid:
            row = await asyncio.to_thread(self._state.session_row, sid)
            if not row:
                return self._err(404, "SESSION_NOT_FOUND", "no such session")
            if row["source"] in HIDDEN_SOURCES:
                return self._err(403, "SESSION_READ_ONLY", "internal sessions cannot be changed")
            # A phone session keeps its chat; any other session gets the same stable route /v1/sessions uses.
            chat_id = row["chat_id"] if row["source"] == "phone" and row["chat_id"] else f"r_{sid}"
        if not chat_id:
            return self._err(400, "VALIDATION_ERROR", "sessionId or chatId is required")
        msg_id = f"m_{uuid.uuid4().hex[:16]}"
        device_id = request["device_id"]
        source = self.build_source(chat_id=chat_id, chat_name=f"phone:{chat_id[:10]}", chat_type="dm",
                                   user_id=device_id, user_name=self._devices.device_name(device_id),
                                   message_id=msg_id)
        if sid:
            err = await self._bind_route(source, sid)
            if err:
                return self._err(503, "BIND_FAILED", f"could not attach to the session: {err}")
        command = (f"/model {target}" + (f" --provider {provider}" if provider else "")
                   + (f" --reasoning {reasoning}" if reasoning else "") + " --session")
        event = self._event(source, command, msg_id, [], {"device": device_id, "session": sid or None})
        asyncio.create_task(self.handle_message(event), name=f"phone-model-{msg_id[-8:]}")
        self._wake.set()
        return web.json_response({"accepted": True, "model": target, "provider": provider,
                                  "reasoning": reasoning or None,
                                  "scope": "session", "chatId": chat_id}, status=202)

    async def _h_themes(self, request: "web.Request") -> "web.Response":
        """Themes this PC offers, and the selected one (``GET /v1/themes``).

        ``themes[]`` merges the PC's ``themes/`` packs, its ``dashboard-themes/`` folder and the
        dashboard's built-in ids (see ``themes.py``); ``current`` is the phone's stored pick in
        ``settings.json``, falling back to the PC's own ``dashboard.theme``. Read-only, cheap, no
        palette transfer beyond the preview colours a pack chose to share.
        """
        try:
            state = await asyncio.to_thread(phone_theme_catalog.read_state, self._themes_root)
        except phone_theme_catalog.Rejected as e:
            return self._err(e.status, e.code, e.message)
        return web.json_response(state)

    async def _h_set_theme(self, request: "web.Request") -> "web.Response":
        """Remember the phone's theme pick in the PC's ``settings.json`` (``POST /v1/theme``).

        One key, every other key preserved, atomic 0600 write. The desktop's live theme
        (``config.yaml dashboard.theme``) is left alone on purpose: a phone tap must not rewrite the
        dashboard's own setting. An id the PC does not offer is a 404, so a typo cannot be stored as
        the selection; a corrupt settings.json is a 503 rather than a clobber.
        """
        try:
            body = await request.json() if request.can_read_body else {}
        except ValueError:
            return self._err(400, "VALIDATION_ERROR", "invalid JSON")
        if not isinstance(body, dict):
            return self._err(400, "VALIDATION_ERROR", "body must be a JSON object")
        theme_id = str(body.get("themeId") or body.get("theme") or "").strip()
        try:
            result = await asyncio.to_thread(phone_theme_catalog.set_theme, self._themes_root, theme_id)
        except phone_theme_catalog.Rejected as e:
            return self._err(e.status, e.code, e.message)
        return web.json_response(result)

    async def _h_media(self, request: "web.Request") -> "web.Response":
        """Serve a cached media file the transcript points at (Hermes cache only, read-only)."""
        raw = str(request.query.get("path") or "").strip()
        if not raw:
            return self._err(400, "VALIDATION_ERROR", "path is required")
        root = phone_artifacts.cache_root()
        try:
            target = Path(os.path.realpath(os.path.expanduser(raw)))
        except (OSError, ValueError):
            return self._err(400, "BAD_PATH", "unusable path")
        if target != root and root not in target.parents:
            return self._err(403, "FORBIDDEN", "only Hermes cache files are served")
        if not target.is_file():
            return self._err(404, "NOT_FOUND", "no such file")
        try:
            if target.stat().st_size > MAX_UPLOAD_BYTES:
                return self._err(413, "TOO_LARGE", "file is too large to preview")
        except OSError:
            return self._err(404, "NOT_FOUND", "no such file")
        return web.FileResponse(target)

    async def _h_artifact(self, request: "web.Request") -> "web.Response":
        """Preview the file a tool call pointed at (project folders; cache only from tool args).

        ``mode=text`` (default) answers ``text/plain`` capped at 200 KB; ``mode=raw`` (and any
        image) streams the file. The phone sends ``source=tool`` because the path came out of a
        stored tool call — that is what unlocks the gateway cache, never a hand-typed path.
        """
        raw = str(request.query.get("path") or "").strip()
        mode = (request.query.get("mode") or "text").strip().lower()
        if mode not in ("text", "raw"):
            return self._err(400, "VALIDATION_ERROR", "mode must be text or raw")
        from_tool = (request.query.get("source") or "").strip().lower() == "tool"
        roots = [f for p in await asyncio.to_thread(self._projects.list) for f in (p.get("folders") or [])]
        try:
            target = await asyncio.to_thread(phone_artifacts.resolve, raw, roots, allow_cache=from_tool)
            if mode == "raw" or phone_artifacts.is_image(target):
                if await asyncio.to_thread(phone_artifacts.file_size, target) > MAX_UPLOAD_BYTES:
                    return self._err(413, "TOO_LARGE", "file is too large to preview")
                return web.FileResponse(target)
            body = await asyncio.to_thread(phone_artifacts.read_text, target)
        except phone_artifacts.Rejected as e:
            return self._err(e.status, e.code, e.message)
        return web.Response(text=body, content_type="text/plain", charset="utf-8")

    # git view ---------------------------------------------------------------
    def _git_project(self, raw: Any) -> dict[str, Any]:
        """``project`` query value -> the project's own folder on this PC."""
        slug = str(raw or "").strip()
        if not slug:
            raise phone_gitview.Rejected(400, "VALIDATION_ERROR", "project is required")
        p = self._projects.get(slug)
        if not p:
            raise phone_gitview.Rejected(404, "PROJECT_NOT_FOUND", "no such project on this PC")
        folder = p.get("path") or next((f for f in (p.get("folders") or []) if f), None)
        if not folder:
            raise phone_gitview.Rejected(404, "PROJECT_NO_FOLDER", "this project has no folder on this PC")
        return {"slug": p["slug"], "name": p["name"], "path": folder}

    async def _h_git_status(self, request: "web.Request") -> "web.Response":
        """What is uncommitted in a project folder (``GET /v1/git/status``) — read-only.

        Only ``git status`` / ``rev-parse`` / ``rev-list`` run, inside that folder, with optional
        locks off: the working tree, the index and the branch are never touched. A folder that is
        not a repository answers ``repo: false`` instead of failing, so the screen can say so.
        """
        try:
            project = await asyncio.to_thread(self._git_project, request.query.get("project"))
            data = await asyncio.to_thread(phone_gitview.status, project["path"])
        except phone_gitview.Rejected as e:
            return self._err(e.status, e.code, e.message)
        return web.json_response({"project": project, **data})

    async def _h_git_diff(self, request: "web.Request") -> "web.Response":
        """``git diff -U3`` of everything uncommitted, or of one ``path`` inside the folder.

        The path goes through ``realpath`` and must stay inside the project folder (403 otherwise),
        a project-relative path is read from the folder, the diff is capped at 200 KB, and git gets
        10 s before the request answers 504.
        """
        raw = request.query.get("path")
        try:
            project = await asyncio.to_thread(self._git_project, request.query.get("project"))
            data = await asyncio.to_thread(phone_gitview.diff, project["path"], raw)
        except phone_gitview.Rejected as e:
            return self._err(e.status, e.code, e.message)
        return web.json_response({"project": project, **data})

    async def _h_pending(self, request: "web.Request") -> "web.Response":
        """Cards still waiting for a tap (reconnect-safe: the app re-reads this on every hello)."""
        items = await asyncio.to_thread(self._approvals.list)
        return web.json_response({"items": [p.event() for p in items]})

    async def _h_resolve_approval(self, request: "web.Request") -> "web.Response":
        """Answer one card. The gateway's own resolver unblocks the waiting turn; we only forward."""
        try:
            body = await request.json() if request.can_read_body else {}
        except ValueError:
            return self._err(400, "VALIDATION_ERROR", "invalid JSON")
        choice = str((body or {}).get("choice") or "").strip()
        text = str((body or {}).get("text") or "").strip()
        aid = request.match_info["aid"]
        pending = await asyncio.to_thread(self._approvals.take, aid)
        if pending is None:
            return self._err(404, "UNKNOWN_APPROVAL", "this prompt is gone (expired or already answered)")
        if pending.kind == "clarify" and choice == phone_approvals.OTHER:
            choice = text
        if not phone_approvals.valid_choice(pending, choice):
            # Put it back: a bad tap must not destroy an answerable card.
            self._approvals._items[aid] = pending
            return self._err(400, "VALIDATION_ERROR", f"unknown choice {choice!r}")
        try:
            ok, detail = await self._apply_approval(pending, choice, text)
        except Exception as e:  # never lose the card to an internal rename
            self._approvals._items[aid] = pending
            logger.warning("[phone] approval %s failed: %s", aid, e)
            return self._err(502, "RESOLVE_FAILED", str(e))
        if not ok:
            return self._err(409, "ALREADY_RESOLVED", detail or "no longer pending on the PC")
        await self._broadcast({"type": "approval.resolved", "id": aid, "choice": choice,
                               "sessionKey": pending.session_key, "chatId": pending.chat_id})
        return web.json_response({"ok": True, "id": aid, "choice": choice})

    async def _apply_approval(self, pending: Any, choice: str, text: str) -> tuple[bool, str]:
        """Call the resolver that belongs to this kind. Returns (handled, detail)."""
        if pending.kind == "exec":
            from tools.approval import resolve_gateway_approval
            n = await asyncio.to_thread(resolve_gateway_approval, pending.session_key, choice,
                                        False, text or None, pending.request_id)
            return bool(n), ""
        if pending.kind == "slash":
            from tools.slash_confirm import resolve as resolve_slash
            reply = await resolve_slash(pending.session_key, pending.confirm_id or "", choice)
            if reply:
                await self.send(chat_id=pending.chat_id, content=reply)
            return reply is not None, "the confirmation already expired"
        if pending.kind == "clarify":
            from tools import clarify_gateway
            if not choice:  # "Other" with no text yet: wait for the next message
                clarify_gateway.mark_awaiting_text(pending.confirm_id or "")
                return True, ""
            return bool(clarify_gateway.resolve_gateway_clarify(pending.confirm_id or "", choice)), ""
        return False, f"unknown prompt kind {pending.kind!r}"

    async def _h_sessions(self, request: "web.Request") -> "web.Response":
        q = request.query
        try:
            limit = max(1, min(int(q.get("limit", 50)), 200))
            before = float(q["before"]) if q.get("before") else None
        except ValueError:
            return self._err(400, "VALIDATION_ERROR", "bad limit/before")
        project = q.get("project")
        if project:
            def _filtered() -> list[dict[str, Any]]:
                rows = self._annotate(self._state.list_sessions(5000, before, q.get("source"), q.get("all") == "1"))
                return [r for r in rows if r["project"] and r["project"]["slug"] == project][:limit]
            items = await asyncio.to_thread(_filtered)
        else:
            items = await asyncio.to_thread(
                lambda: self._annotate(self._state.list_sessions(limit, before, q.get("source"), q.get("all") == "1")))
        next_before = items[-1]["_ts"] if len(items) == limit else None
        for i in items:
            i.pop("_ts", None)
        return web.json_response({"items": items, "nextBefore": next_before, "cursor": self._cursor})

    async def _h_session(self, request: "web.Request") -> "web.Response":
        s = await asyncio.to_thread(self._state.get_session, request.match_info["sid"])
        if not s:
            return self._err(404, "SESSION_NOT_FOUND", "no such session")
        self._annotate([s])
        s.pop("_ts", None)
        return web.json_response(s)

    async def _h_messages(self, request: "web.Request") -> "web.Response":
        sid = request.match_info["sid"]
        try:
            limit = max(1, min(int(request.query.get("limit", 100)), 1000))
            after = int(request.query.get("after", 0))
        except ValueError:
            return self._err(400, "VALIDATION_ERROR", "bad limit/after")
        # No cursor => the latest page; with ``after`` => everything newer (incremental sync).
        msgs = (await asyncio.to_thread(self._state.messages, sid, after, limit) if after
                else await asyncio.to_thread(self._state.tail, sid, limit))
        working = sid in await asyncio.to_thread(self._state.active_leases)
        return web.json_response({"sessionId": sid, "status": "working" if working else "idle",
                                  "messages": msgs, "cursor": self._cursor})

    async def _h_search(self, request: "web.Request") -> "web.Response":
        """Search every session on this PC: word index + trigram substrings (Cyrillic stems work).

        Query: ``q`` (required), ``limit`` (≤100), ``session`` (one session only), ``project`` (slug).
        Read-only: hits come from the FTS5 indexes the gateway already maintains in state.db.
        """
        query = phone_search.normalize_query(request.query.get("q"))
        if not query:
            return self._err(400, "VALIDATION_ERROR", "q is required")
        try:
            limit = phone_search.parse_limit(request.query.get("limit"))
        except ValueError:
            return self._err(400, "VALIDATION_ERROR", "limit must be an integer")
        session_id = str(request.query.get("session") or "").strip() or None
        project = str(request.query.get("project") or "").strip() or None
        # A project is resolved from the session's folder (symlinked spellings, phone chat mappings),
        # so the filter runs here in Python — ask the DB for a wider page than the phone needs.
        fetch = min(limit * 5, phone_search.MAX_LIMIT * 5) if project else limit
        rows = await asyncio.to_thread(self._state.search, query, fetch, session_id)
        items: list[dict[str, Any]] = []
        for row in rows:
            slug = self._project_of({"id": row["session_id"], "chatId": row.get("chat_id"),
                                     "source": row.get("source"), "_cwd": row.get("cwd"),
                                     "_root": row.get("root")})
            if project and slug != project:
                continue
            item: dict[str, Any] = {
                "sessionId": row["session_id"], "messageId": row["message_id"], "role": row["role"],
                "snippet": row["snippet"], "title": row["title"] or row["session_id"],
                "source": row["source"], "createdAt": _iso(row["timestamp"]),
            }
            found = self._projects.get(slug)
            if found:
                item["project"] = {"slug": found["slug"], "name": found["name"]}
            items.append(item)
            if len(items) >= limit:
                break
        return web.json_response({"items": items, "q": query})

    async def _h_memory_search(self, request: "web.Request") -> "web.Response":
        """What Hermes knows about X: read-only search over the brain vault's notes.

        Query: ``q`` (required), ``limit`` (≤50), ``project`` (brain project slug). The vault is
        the same store the agent's own ``brain recall`` reads; this route only reads files (no
        embeddings, no ``usage.jsonl`` write, no query or note text in the logs), so a search from
        the phone never ages or changes the owner's memory. ``available: false`` means this PC has
        no vault at all — a different fact from an empty result.
        """
        query = phone_memory.normalize_query(request.query.get("q"))
        if not query:
            return self._err(400, "VALIDATION_ERROR", "q is required")
        try:
            limit = phone_memory.parse_limit(request.query.get("limit"))
        except ValueError:
            return self._err(400, "VALIDATION_ERROR", "limit must be an integer")
        project = str(request.query.get("project") or "").strip() or None
        found = await asyncio.to_thread(phone_memory.search, self._memory_root, query, limit, project)
        items: list[dict[str, Any]] = []
        for row in found.get("items") or []:
            slug = row.get("project")
            ref: Optional[dict[str, Any]] = None
            if slug:
                known = self._projects.get(slug)
                ref = {"slug": slug, "name": (known or {}).get("name") or phone_memory.display_name(slug)}
            items.append({
                "id": row["id"], "scope": row["scope"], "project": ref, "date": row.get("date"),
                "title": row["title"], "snippet": row["snippet"], "pinned": bool(row.get("pinned")),
            })
        return web.json_response({"items": items, "q": query, "available": bool(found.get("available"))})

    async def _h_memory_user(self, request: "web.Request") -> "web.Response":
        """The owner's ``user/*.md`` facts as a compact cache for the phone's own Mate (``GET /v1/memory/user``).

        Query: ``limit`` (default 40, ≤100). Pinned notes first, then newest; each body is cut to a few
        hundred words. ``rev`` changes only when the list does. Read-only: no ``usage.jsonl`` write, no
        note text in the logs.
        """
        try:
            limit = int(request.query.get("limit") or 40)
        except ValueError:
            return self._err(400, "VALIDATION_ERROR", "limit must be an integer")
        body = await asyncio.to_thread(phone_memory.user_notes, self._memory_root, limit)
        return web.json_response(body)

    async def _h_models_local(self, request: "web.Request") -> "web.Response":
        """GGUF files the owner put on this PC for the phone's own LLM (``GET /v1/models/local``)."""
        body = await asyncio.to_thread(phone_localmodels.list_models, self._models_dir)
        return web.json_response(body)

    async def _h_model_local_file(self, request: "web.Request") -> "web.StreamResponse":
        """One model file, resumable (``Range``): the phone downloads it once over Wi-Fi."""
        path = phone_localmodels.resolve(self._models_dir, request.match_info.get("name"))
        if path is None:
            return self._err(404, "NOT_FOUND", "no such model")
        return web.FileResponse(path, headers={"Content-Type": "application/octet-stream",
                                               "Cache-Control": "no-store"})

    async def _h_memory_graph(self, request: "web.Request") -> "web.Response":
        """The whole vault as one Supermemory-style graph (``GET /v1/memory/graph``).

        Query: ``project`` (brain project slug), ``minShared`` (default 2: an entity must occur in
        ≥N notes to become a memory node), ``archived`` (1|0, default 1), ``limitDocs`` (≤3000).
        The body is the shape ``@supermemory/memory-graph`` consumes (see ``memgraph.py`` for the
        vault → graph mapping). Read-only file access, built off the event loop and cached per
        vault version, so a repeat request on an unchanged vault costs a directory stat pass.
        """
        try:
            params = phone_memgraph.parse_graph_params(request.query)
        except ValueError as e:
            return self._err(400, "VALIDATION_ERROR", str(e))
        body = await asyncio.to_thread(phone_memgraph.graph_bytes, self._memory_root, **params)
        return web.Response(body=body, content_type="application/json")

    async def _h_memory_note(self, request: "web.Request") -> "web.Response":
        """One vault note for the graph's side panel (``GET /v1/memory/note?id=``).

        The id is resolved through the vault index (never a path), so ``..`` and absolute paths
        simply do not exist; an unknown id is a 404.
        """
        note_id = phone_memgraph.canonical_note_id(request.query.get("id"))
        if not note_id:
            return self._err(400, "VALIDATION_ERROR", "id is required")
        found = await asyncio.to_thread(phone_memgraph.note, self._memory_root, note_id)
        if found is None:
            return self._err(404, "MEMORY_NOTE_NOT_FOUND", "no such note in the memory vault")
        return web.json_response(found)

    async def _h_cron(self, request: "web.Request") -> "web.Response":
        """Scheduled jobs on this PC (``GET /v1/cron``), read-only.

        The rows come straight out of the scheduler's own ``cron/jobs.json``; the bridge never
        writes it (see ``cronjobs.py`` for why the CLI below is the only safe door).
        """
        try:
            items = await asyncio.to_thread(phone_cronjobs.read_jobs, self._home)
        except phone_cronjobs.Rejected as e:
            return self._err(e.status, e.code, e.message)
        return web.json_response({"items": items})

    async def _h_cron_action(self, request: "web.Request") -> "web.Response":
        """Pause / resume / run one job by executing ``hermes cron <action> <id>`` on the PC.

        Never edits jobs.json: the running scheduler owns that file and rewrites it wholesale, so
        only its CLI can change a job without being clobbered or racing a tick (``cronjobs.py`` has the
        full rationale). ``ok`` is the CLI's exit code; ``stdout_tail`` is its own sentence, which
        the phone shows verbatim ("Failed to pause job: … not found").
        """
        action = str(request.match_info.get("action") or "").strip().lower()
        jid = str(request.match_info.get("jid") or "").strip()
        if action not in phone_cronjobs.ACTIONS:
            return self._err(400, "VALIDATION_ERROR", f"action must be one of {', '.join(phone_cronjobs.ACTIONS)}")
        if not phone_cronjobs.valid_job_id(jid):
            return self._err(400, "VALIDATION_ERROR", "job id looks wrong")
        try:
            jobs = await asyncio.to_thread(phone_cronjobs.read_jobs, self._home)
            if not any(j["id"] == jid for j in jobs):
                return self._err(404, "CRON_JOB_NOT_FOUND", "no such scheduled job on the PC")
            res = await phone_cronjobs.run_action(action, jid, home=self._home)
        except phone_cronjobs.Rejected as e:
            return self._err(e.status, e.code, e.message)
        if not res["ok"]:
            logger.warning("[phone] cron %s %s: %s", action, jid, (res["stdout_tail"] or "")[-300:])
        return web.json_response({**res, "id": jid, "action": action})

    async def _h_kanban(self, request: "web.Request") -> "web.Response":
        """The PC's task boards (``GET /v1/kanban?board=&status=``), read-only.

        A projection of the dispatcher's own ``kanban/boards/<slug>/kanban.db``; the connection is
        opened ``mode=ro`` and the bridge has no write path at all (see ``boards.py``). Cards carry
        the desktop board's fields too (``boards_desktop.py``, ``desktop: true``). A broken or
        foreign board degrades to an empty list, an unknown board is a 404.
        """
        board = str(request.query.get("board") or "").strip() or None
        status = request.query.get("status")
        limit = request.query.get("limit")
        try:
            page = await asyncio.to_thread(phone_boards.read_board, self._home, board, status, limit)
        except phone_boards.Rejected as e:
            return self._err(e.status, e.code, e.message)
        return web.json_response(page)

    async def _h_kanban_task(self, request: "web.Request") -> "web.Response":
        """One card (``GET /v1/kanban/{board}/{task}``): header, description, last summary, comments."""
        board = str(request.match_info.get("board") or "").strip()
        tid = str(request.match_info.get("tid") or "").strip()
        try:
            detail = await asyncio.to_thread(phone_boards.read_task, self._home, board, tid)
        except phone_boards.Rejected as e:
            return self._err(e.status, e.code, e.message)
        return web.json_response(detail)

    async def _h_kanban_log(self, request: "web.Request") -> "web.Response":
        """Tail of a card's worker log (``GET /v1/kanban/{board}/{task}/log?tail=<bytes ≤ 64 KB>``)."""
        board = str(request.match_info.get("board") or "").strip()
        tid = str(request.match_info.get("tid") or "").strip()
        try:
            res = await asyncio.to_thread(phone_boards.read_log, self._home, board, tid, request.query.get("tail"))
        except phone_boards.Rejected as e:
            return self._err(e.status, e.code, e.message)
        return web.json_response(res)

    async def _kanban_write(self, request: "web.Request", action: str, board: str, tid: Optional[str], run,
                            body: Any = _UNREAD) -> "web.Response":
        """Shared tail of the kanban write routes: parse JSON, run the CLI action, audit, announce.

        The audit line names the action, board, card and device — never the text of a comment or a
        body. ``kanban.changed`` goes to every connected phone after the CLI reported success. A route that
        already read the JSON passes it as ``body`` (the request body can be read only once).
        """
        if body is _UNREAD:
            try:
                body = await request.json() if request.can_read_body else {}
            except ValueError:
                return self._err(400, "VALIDATION_ERROR", "invalid JSON")
        try:
            res = await run(body)
        except phone_kanban_actions.Rejected as e:
            return self._err(e.status, e.code, e.message)
        except phone_boards.Rejected as e:
            return self._err(e.status, e.code, e.message)
        card = res.get("taskId") or tid
        logger.info("[phone] kanban %s board=%s card=%s device=%s ok=%s", action, board, card,
                    request.get("device_id"), res.get("ok"))
        if res.get("ok"):
            await self._broadcast({"type": "kanban.changed", "board": board, "taskId": card, "action": action})
        else:
            logger.warning("[phone] kanban %s %s/%s: %s", action, board, card, (res.get("stdout_tail") or "")[-300:])
        return web.json_response({**res, "action": action})

    async def _h_kanban_comment(self, request: "web.Request") -> "web.Response":
        """``POST /v1/kanban/{board}/{tid}/comment {body, requeue?}`` → ``hermes kanban comment``."""
        board = str(request.match_info.get("board") or "").strip()
        tid = str(request.match_info.get("tid") or "").strip()
        return await self._kanban_write(request, "comment", board, tid, lambda body: phone_kanban_actions.add_comment(
            self._home, board, tid, body))

    async def _h_kanban_status(self, request: "web.Request") -> "web.Response":
        """``POST /v1/kanban/{board}/{tid}/status {to, note?}`` → unblock/promote/block/complete/archive.

        Moves into ``review``/``running``/``scheduled`` are a 409: those states belong to a worker.
        """
        board = str(request.match_info.get("board") or "").strip()
        tid = str(request.match_info.get("tid") or "").strip()
        return await self._kanban_write(request, "status", board, tid, lambda body: phone_kanban_actions.set_status(
            self._home, board, tid, body))

    async def _h_kanban_create(self, request: "web.Request") -> "web.Response":
        """``POST /v1/kanban/{board}/tasks {title, body?, assignee?, priority?, parent?, idempotency_key?}`` → ``hermes kanban create``.

        ``idempotency_key`` (the phone's outbox id) makes a repeat harmless: the first create's card id is kept in
        the durable dedup store for 3 days, and a repeat answers that card with ``duplicate: true`` — no second
        ``hermes kanban create`` and no second card.
        """
        board = str(request.match_info.get("board") or "").strip()
        try:
            payload = await request.json() if request.can_read_body else {}
        except ValueError:
            return self._err(400, "VALIDATION_ERROR", "invalid JSON")
        key = payload.get("idempotency_key") if isinstance(payload, dict) else None

        def create(body):
            return phone_kanban_actions.create_card(self._home, board, body)

        if key is None or key == "":
            return await self._kanban_write(request, "create", board, None, create, payload)
        if not isinstance(key, str) or len(key) > MAX_IDEMPOTENCY_KEY or "\x00" in key:
            return self._err(400, "VALIDATION_ERROR", "idempotency_key looks wrong")
        scope = f"kanban:{board}"
        async with self._create_lock:
            live, card = self._dedup.get(scope, key)
            if live:
                return web.json_response({"ok": True, "stdout_tail": "", "code": 0, "timedOut": False,
                                          "taskId": card or None, "board": board, "action": "create",
                                          "duplicate": True})

            async def create_and_remember(body):
                res = await create(body)
                if res.get("ok"):
                    self._dedup.put(scope, key, res.get("taskId") or "")
                return res

            return await self._kanban_write(request, "create", board, None, create_and_remember, payload)

    async def _h_kanban_assignees(self, request: "web.Request") -> "web.Response":
        """``GET /v1/kanban/assignees[?board=]`` — who a new card can be given to (``hermes kanban assignees``)."""
        board = str(request.query.get("board") or "").strip() or None
        try:
            res = await phone_kanban_actions.assignees(self._home, board)
        except phone_kanban_actions.Rejected as e:
            return self._err(e.status, e.code, e.message)
        return web.json_response(res)

    async def _h_chat_session(self, request: "web.Request") -> "web.Response":
        sid = await asyncio.to_thread(self._state.find_phone_session, request.match_info["chat_id"])
        return web.json_response({"chatId": request.match_info["chat_id"], "sessionId": sid})

    def _phone_urls(self) -> list[str]:
        """Addresses a phone can use: Tailscale first (works anywhere), then LAN.
        T16: all URLs use https:// (TLS on the bridge)."""
        urls: list[str] = []
        scheme = "https"
        try:
            out = subprocess.run(["tailscale", "ip", "-4"], capture_output=True, text=True, timeout=3).stdout
            urls += [f"{scheme}://{ip.strip()}:{self._port}" for ip in out.split() if ip.strip()]
            st = subprocess.run(["tailscale", "status", "--json"], capture_output=True, text=True, timeout=3).stdout
            dns = (json.loads(st).get("Self") or {}).get("DNSName", "").rstrip(".") if st else ""
            if dns:
                urls.append(f"{scheme}://{dns}:{self._port}")
        except Exception:
            pass
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sk:
                sk.connect(("10.255.255.255", 1))
                urls.append(f"{scheme}://{sk.getsockname()[0]}:{self._port}")
        except OSError:
            pass
        return list(dict.fromkeys(urls))

    # T16: TLS -----------------------------------------------------------------
    # The bridge serves HTTPS with a two-tier chain:
    #   root CA  (tls/root-ca.*)  — generated once per machine, stable for years;
    #                               the app ships its public cert (res/raw/bridge_root_ca.pem)
    #                               and verifies every handshake against it.
    #   leaf     (tls/leaf.pem)   — issued by the root CA; SANs are derived from the addresses
    #                               health() advertises, so the cert keeps matching when the PC
    #                               roams to a new Wi-Fi IP or a new Tailscale IP.
    # cert.pem is the full chain (leaf + root) so pinned-root clients can verify.

    def _tls_sans(self) -> str:
        """Desired leaf SubjectAlternativeNames: every advertised host plus loopback names."""
        from urllib.parse import urlparse
        entries = ["DNS:localhost", "IP:127.0.0.1", "DNS:hermes-phone-bridge.local"]
        for url in self._phone_urls():
            host = urlparse(url).hostname or ""
            if not host:
                continue
            entries.append(f"IP:{host}" if host.replace(".", "").isdigit() else f"DNS:{host}")
        return ",".join(dict.fromkeys(entries))

    def _tls_reissue_leaf(self) -> Optional[ssl.SSLContext]:
        """Generate the root CA (first run only) and (re)issue the leaf for the current
        addresses; build an SSL context over the full chain. Runs in a worker thread.

        One re-issue at a time (process lock), built in a scratch directory, the pair checked,
        then moved into place file by file. Other readers of cert.pem/key.pem (the Mate node
        gateway) never see a key from one run next to a certificate from another."""
        with _TLS_LOCK:
            return self._tls_reissue_leaf_locked()

    def _tls_reissue_leaf_locked(self) -> Optional[ssl.SSLContext]:
        tls_dir = self._tls_dir
        root_cert, root_key = tls_dir / "root-ca.pem", tls_dir / "root-ca.key"
        leaf, key, csr, ext = (tls_dir / "leaf.pem", tls_dir / "key.pem",
                               tls_dir / "leaf.csr", tls_dir / "leaf.ext")
        cert, sans_file = tls_dir / "cert.pem", tls_dir / "leaf.sans"
        try:
            if not (root_cert.exists() and root_key.exists()):
                logger.info("[phone] generating bridge root CA in %s", tls_dir)
                subprocess.run([
                    "openssl", "req", "-x509", "-newkey", "rsa:4096", "-sha256", "-days", "3650", "-nodes",
                    "-keyout", str(root_key), "-out", str(root_cert),
                    "-subj", "/CN=Hermes Phone Bridge Root CA",
                    "-addext", "basicConstraints=critical,CA:TRUE",
                    "-addext", "keyUsage=critical,keyCertSign,cRLSign",
                ], capture_output=True, text=True, timeout=60, check=True)
                root_key.chmod(0o600)
                root_cert.chmod(0o644)
            sans = self._tls_sans()
            final = {"leaf.csr": csr, "leaf.ext": ext, "leaf.pem": leaf, "key.pem": key,
                     "cert.pem": cert, "leaf.sans": sans_file}
            work = Path(tempfile.mkdtemp(prefix=".reissue-", dir=tls_dir))
            leaf, key, csr, ext = (work / "leaf.pem", work / "key.pem", work / "leaf.csr", work / "leaf.ext")
            cert, sans_file = work / "cert.pem", work / "leaf.sans"
            subprocess.run([
                "openssl", "req", "-new", "-newkey", "rsa:2048", "-sha256", "-nodes",
                "-keyout", str(key), "-out", str(csr), "-subj", "/CN=Hermes Phone Bridge",
            ], capture_output=True, text=True, timeout=30, check=True)
            ext.write_text(
                f"subjectAltName={sans}\n"
                "basicConstraints=critical,CA:FALSE\n"
                "keyUsage=critical,digitalSignature\n"
                "extendedKeyUsage=serverAuth\n", encoding="utf-8")
            subprocess.run([
                "openssl", "x509", "-req", "-in", str(csr),
                "-CA", str(root_cert), "-CAkey", str(root_key), "-CAcreateserial",
                "-days", "3650", "-sha256", "-extfile", str(ext), "-out", str(leaf),
            ], capture_output=True, text=True, timeout=30, check=True)
            with open(cert, "wb") as out:
                out.write(leaf.read_bytes())
                out.write(root_cert.read_bytes())
            key.chmod(0o600)
            cert.chmod(0o644)
            sans_file.write_text(sans, encoding="utf-8")
            ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
            try:
                ctx.load_cert_chain(str(cert), str(key))      # the new pair, before it replaces anything
            except Exception as e:
                logger.warning("[phone] cannot load TLS chain: %s", e)
                return None
            # key before cert, the SAN record last: a crash in between leaves leaf.sans stale,
            # so the next address check re-issues instead of trusting a half-moved pair.
            for name in ("leaf.csr", "leaf.ext", "leaf.pem", "key.pem", "cert.pem", "leaf.sans"):
                os.replace(work / name, final[name])
            return ctx
        except (subprocess.CalledProcessError, FileNotFoundError, OSError) as e:
            logger.warning("[phone] cannot issue TLS leaf (openssl missing?): %s", e)
            return None
        finally:
            if "work" in locals():
                shutil.rmtree(work, ignore_errors=True)

    def _ensure_tls(self) -> Optional[ssl.SSLContext]:
        """Load the TLS chain for the bridge, issuing/re-issuing the leaf as needed.
        Returns None if TLS setup fails (fallback to plain HTTP, pre-T16 behavior)."""
        cert, key, sans_file = (self._tls_dir / "cert.pem", self._tls_dir / "key.pem",
                                self._tls_dir / "leaf.sans")
        if cert.exists() and key.exists() and sans_file.exists() and sans_file.read_text(encoding="utf-8") == self._tls_sans():
            ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
            try:
                ctx.load_cert_chain(str(cert), str(key))
                return ctx
            except Exception as e:
                logger.warning("[phone] cannot load TLS cert: %s", e)
                return None
        logger.info("[phone] (re)issuing bridge leaf certificate in %s", self._tls_dir)
        return self._tls_reissue_leaf()

    def _leaf_sans_changed(self, addresses: list[str]) -> bool:
        """True when the recorded leaf SANs no longer cover the current addresses."""
        from urllib.parse import urlparse
        sans_file = self._tls_dir / "leaf.sans"
        if not sans_file.exists():
            return True
        entries = ["DNS:localhost", "IP:127.0.0.1", "DNS:hermes-phone-bridge.local"]
        for url in addresses:
            host = urlparse(url).hostname or ""
            if host:
                entries.append(f"IP:{host}" if host.replace(".", "").isdigit() else f"DNS:{host}")
        return sans_file.read_text(encoding="utf-8") != ",".join(dict.fromkeys(entries))

    async def _reissue_leaf_task(self) -> None:
        """Background re-issue of the leaf after the PC's addresses changed, then re-cert the
        listener on the same host/port. Existing WS clients drop and reconnect (brief blip)."""
        try:
            ctx = await asyncio.to_thread(self._tls_reissue_leaf)
            if ctx and self._runner:
                await self._swap_site(ctx)
                self._ssl_ctx = ctx
                logger.info("[phone] listener re-certed; leaf now covers the advertised addresses")
            elif not ctx:
                logger.warning("[phone] leaf re-issue produced no context; will retry on next address check")
        except Exception as e:
            logger.warning("[phone] leaf re-issue failed: %s", e)
        finally:
            self._reissuing = False

    async def _swap_site(self, ctx: ssl.SSLContext) -> None:
        runner = self._runner
        if runner is None:
            return
        old = self._site
        if old:
            await old.stop()
        site = web.TCPSite(runner, self._host, self._port, ssl_context=ctx)
        self._site = site
        await site.start()

    @property
    def _tls_fingerprint(self) -> str:
        """SHA-256 fingerprint of the TLS certificate, as shown by openssl x509 -fingerprint -sha256."""
        cert_path = self._tls_dir / "cert.pem"
        if not cert_path.exists():
            return ""
        try:
            out = subprocess.run(
                ["openssl", "x509", "-fingerprint", "-sha256", "-noout", "-in", str(cert_path)],
                capture_output=True, text=True, timeout=5
            )
            if out.returncode == 0:
                # "SHA256 Fingerprint=AB:CD:..." -> "AB:CD:..."
                fp = out.stdout.strip().split("=", 1)[-1].strip()
                return fp
        except (FileNotFoundError, Exception):
            pass
        return ""

    @staticmethod
    def _qr_svg(text: str) -> str:
        """SVG QR via the qrcode package that ships in the hermes-agent checkout (node). '' if unavailable."""
        import shutil, subprocess
        lib = Path(__file__).resolve().parents[2] / "hermes-agent" / "node_modules" / "qrcode"
        lib = lib if lib.exists() else Path.home() / ".hermes" / "hermes-agent" / "node_modules" / "qrcode"
        node = shutil.which("node")
        if not node or not lib.exists():
            return ""
        js = ("require(process.argv[1]).toString(process.argv[2],{type:'svg',margin:1,width:240},"
              "(e,s)=>{if(e){process.exit(1)}process.stdout.write(s)})")
        try:
            out = subprocess.run([node, "-e", js, str(lib), text], capture_output=True, text=True, timeout=5)
            return out.stdout if out.returncode == 0 and out.stdout.startswith("<svg") else ""
        except Exception:
            return ""

    async def _h_pair_page(self, request: "web.Request") -> "web.Response":
        if request.remote not in ("127.0.0.1", "::1"):
            return self._err(403, "LOCAL_ONLY", "open this page on the PC itself")
        p = self._devices.start_pair()
        urls = await asyncio.to_thread(self._phone_urls)
        name = socket.gethostname().split(".")[0]
        from urllib.parse import quote
        first = (f"hermes-phone://pair?hubUrl={quote(urls[0], safe='')}&code={p['code']}"
                 f"&pairId={p['pairId']}&name={quote(name)}") if urls else ""
        svg = await asyncio.to_thread(self._qr_svg, first) if first else ""
        qr_block = (f"<p>Or scan with the app (Pair → Scan QR):</p><div style='width:240px'>{svg}</div>"
                    if svg else "")
        links = "".join(
            f"<li><code>{u}</code><br><small>hermes-phone://pair?hubUrl={quote(u, safe='')}&amp;code={p['code']}"
            f"&amp;pairId={p['pairId']}&amp;name={quote(name)}</small></li>" for u in urls) or "<li>no address found</li>"
        html = f"""<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width">
<title>Pair phone — {name}</title>
<style>body{{font:16px system-ui;max-width:640px;margin:40px auto;padding:0 16px;color:#1a1c1e}}
.code{{font:600 44px ui-monospace,monospace;letter-spacing:6px;margin:12px 0}}small{{color:#5f6368;word-break:break-all}}
li{{margin:8px 0}}.ask{{border:2px solid #1e6b4a;border-radius:12px;padding:12px;margin:12px 0;background:#e6f2ec}}
.conf{{font:600 28px ui-monospace,monospace;letter-spacing:4px;margin:0 8px}}button{{font:inherit;padding:6px 14px;margin-left:6px}}</style>
<h1>Pair a phone with Hermes on {name}</h1>
<div id=req></div>
<script>
const esc = v => String(v).replace(/[&<>"']/g, c => ({{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}})[c]);
async function load(){{
  const r = await fetch('/pair/requests'); const j = await r.json(); const box = document.getElementById('req');
  box.innerHTML = (j.items||[]).map(x => `<div class=ask><b>${{esc(x.name)}}</b> (${{esc(x.ip)}}) wants to connect.<br>
    Check that the phone shows <span class=conf>${{esc(x.confirm)}}</span>
    <button data-id="${{esc(x.id)}}" data-d=approve>Allow</button> <button data-id="${{esc(x.id)}}" data-d=deny>Deny</button></div>`).join('');
  box.querySelectorAll('button').forEach(b => b.onclick = () => act(b.dataset.id, b.dataset.d));
}}
async function act(id, d){{ await fetch(`/pair/requests/${{id}}/${{d}}`, {{method:'POST'}}); load(); }}
load(); setInterval(load, 1500);
</script>
<p>Easiest: in the phone app tap <b>Find PC on this Wi-Fi</b> and allow it here. Otherwise:</p>
<p>In the phone app enter the address and this code (valid 5 minutes, single use):</p>
<div class=code>{p['code'][:4]} {p['code'][4:]}</div>
{qr_block}
<p>Address (Tailscale first):</p><ul>{links}</ul>
<p><a href="/pair">New code</a> · paired devices: {self._devices.count()}</p>"""
        return web.Response(text=html, content_type="text/html")

    async def _h_new_chat(self, request: "web.Request") -> "web.Response":
        try:
            body = await request.json() if request.can_read_body else {}
        except ValueError:
            body = {}
        chat_id = f"p_{uuid.uuid4().hex[:16]}"
        slug = str((body or {}).get("project") or "").strip()
        project = None
        if slug:
            p = await asyncio.to_thread(self._projects.get, slug)
            if not p:
                self._projects.invalidate()   # created on the PC a moment ago?
                p = await asyncio.to_thread(self._projects.get, slug)
            if not p:
                return self._err(404, "PROJECT_NOT_FOUND", f"no project {slug!r}")
            self._chat_projects.set_chat(chat_id, p["slug"])
            project = {"slug": p["slug"], "name": p["name"]}
        return web.json_response({"chatId": chat_id, "project": project}, status=201)

    async def _remember_project_session(self, source: Any, slug: str) -> None:
        """Learn which session this project chat maps to BEFORE the agent builds its system prompt, so the
        prompt section can name the project (the gateway resolves the same entry right after us)."""
        runner = getattr(self, "gateway_runner", None)
        store = getattr(runner, "async_session_store", None)
        if store is None:
            return
        try:
            if hasattr(runner, "_normalize_source_for_session_key"):
                source = await asyncio.to_thread(runner._normalize_source_for_session_key, source)
            entry = await store.get_or_create_session(source)
            sid = getattr(entry, "session_id", None)
            if sid:
                self._chat_projects.set_session(sid, slug)
                await self._pin_project_cwd(sid, slug)
        except Exception as e:
            logger.debug("[phone] project pre-resolve failed: %s", e)

    async def _pin_project_cwd(self, sid: str, slug: str) -> None:
        """Record the project folder as this session's cwd.

        The gateway passes no per-session cwd, so a phone session would otherwise have ``cwd = NULL``:
        the PC's sidebar/project tree could not file it under the project and tools would start in
        whatever directory the gateway was launched from. Writing the same cwd row a ``cd`` writes
        makes the phone chat a first-class project session on every client.
        """
        project = await asyncio.to_thread(self._projects.get, slug)
        path = (project or {}).get("path")
        if not path or not os.path.isdir(path):
            return
        runner = getattr(self, "gateway_runner", None)
        try:
            write = self._cwd_writer(getattr(runner, "_session_db", None))
            if write is not None:
                # Blocking SQLite write: off the event loop. ``_maybe_await`` also covers a test
                # fake whose writer is async itself.
                await self._maybe_await(asyncio.to_thread(write, sid, path))
        except Exception as e:  # never block a message on bookkeeping
            logger.debug("[phone] project cwd write failed: %s", e)
        try:
            from tools.terminal_tool import get_session_cwd, record_session_cwd
            if not get_session_cwd(sid):
                record_session_cwd(sid, path)
        except Exception as e:
            logger.debug("[phone] project cwd pin skipped: %s", e)

    @staticmethod
    def _cwd_writer(db: Any) -> Optional[Callable[..., Any]]:
        """The ``(session_id, cwd)`` writer of whatever session store the gateway hands out.

        Hermes >= 1.0: ``runner._session_db`` is the storage-interface handle and the write is
        ``handle.sessions.update_cwd`` (the same verb the TUI gateway uses for ``cd``). Earlier
        Hermes: a ``SessionDB`` (or the ``AsyncSessionDB`` facade around it, whose method returns
        an un-awaited coroutine under ``asyncio.to_thread`` — so unwrap to ``_db``) with
        ``update_session_cwd``. ``None`` when the store offers neither."""
        if db is None:
            return None
        write = getattr(getattr(db, "sessions", None), "update_cwd", None)
        if callable(write):
            return write
        write = getattr(getattr(db, "_db", db), "update_session_cwd", None) or getattr(db, "update_session_cwd", None)
        return write if callable(write) else None

    @staticmethod
    def _resume_resolver(db: Any) -> Optional[Callable[..., Any]]:
        """``session_id -> live session_id`` (follows compression continuations, as ``/resume`` does).

        Hermes >= 1.0: the storage-interface handle's ``lineage.resolve_resume_target``. Earlier
        Hermes (and the gateway session store facade): ``resolve_resume_session_id``. ``None`` when
        the store offers neither, so binding falls back to the id the phone sent."""
        if db is None:
            return None
        resolve = getattr(getattr(db, "lineage", None), "resolve_resume_target", None)
        if callable(resolve):
            return resolve
        resolve = getattr(db, "resolve_resume_session_id", None)
        return resolve if callable(resolve) else None

    async def _read_message(self, request: "web.Request") -> tuple[str, str, list[Any], Optional[bool]] | "web.Response":
        """JSON ``{text, clientMessageId, voice}`` or multipart (``text``, ``clientMessageId``,
        ``voice``, ``file`` parts). Files are cached exactly like Telegram/Teams attachments
        (``cache_media_bytes``). ``voice`` is the phone's "answer with voice" switch as it stood
        when this message was written: True/False when stated, None when the client is silent.
        """
        files: list[tuple[bytes, str, str]] = []
        voice: Optional[bool] = None
        if request.content_type.startswith("multipart/"):
            fields: dict[str, str] = {}
            total = 0
            reader = await request.multipart()
            async for part in reader:
                if part.filename is not None:
                    if len(files) >= MAX_ATTACHMENTS:
                        return self._err(400, "VALIDATION_ERROR", f"at most {MAX_ATTACHMENTS} files")
                    data = await part.read(decode=False)
                    total += len(data)
                    if total > MAX_UPLOAD_BYTES:
                        return self._err(413, "TOO_LARGE", "attachments exceed 25 MB")
                    files.append((bytes(data), part.filename or "file",
                                  part.headers.get("Content-Type", "application/octet-stream")))
                else:
                    fields[part.name or ""] = (await part.text())[:100_000]
            text, cmid = fields.get("text", "").strip(), fields.get("clientMessageId", "")
            voice = _voice_flag(fields.get("voice"))
        else:
            try:
                body = await request.json()
            except ValueError:
                return self._err(400, "VALIDATION_ERROR", "invalid JSON")
            text, cmid = str(body.get("text", "")).strip(), str(body.get("clientMessageId") or "")
            voice = _voice_flag(body.get("voice"))
        if not text and not files:
            return self._err(400, "VALIDATION_ERROR", "text or a file is required")
        media = []
        for data, name, mime in files:
            try:
                cached = await cache_media_bytes_async(data, filename=name, mime_type=mime)
            except ValueError as e:
                return self._err(400, "BAD_ATTACHMENT", f"{name}: {e}")
            if cached is None:
                return self._err(400, "BAD_ATTACHMENT", f"{name} is not a valid image")
            media.append(cached)
        return text, cmid or uuid.uuid4().hex, media, voice

    def _spawn_inbound(self, chat_id: str, source: Any, text: str, msg_id: str, media: list[Any],
                       raw: dict[str, Any]) -> None:
        """Hand a phone message to the gateway on a background task, so the POST answers 202 at once.

        Audio parts are turned into text first (``_voice_to_text``): STT can take a long time for a
        long recording, and the session must receive the words, not the file.
        """
        async def run() -> None:
            nonlocal text, media, raw
            if any(getattr(m, "kind", "") == "audio" for m in media):
                text, media, raw = await self._voice_to_text(chat_id, text, media, raw)
            await self.handle_message(self._event(source, text, msg_id, media, raw))

        asyncio.create_task(run(), name=f"phone-inbound-{msg_id[:8]}")

    async def _voice_to_text(self, chat_id: str, text: str, media: list[Any],
                             raw: dict[str, Any]) -> tuple[str, list[Any], dict[str, Any]]:
        """Replace each audio attachment by ``🎙 <transcript>`` in the message text.

        The gateway receives TEXT, with the file as a ``[audio 'x' saved at: …]`` link instead of an
        audio ``media_urls`` entry: a TEXT event carrying ``audio/*`` media is transcribed AGAIN by the
        gateway (``_event_media_is_stt_input``), and an AUDIO event gets its "transcribe it yourself"
        note. When STT fails the stub line is prepended and the audio stays attached as before, so the
        message is never lost. The audio copy goes to VoiceCorpus either way.
        """
        live_id = uuid.uuid4().hex[:12]
        try:
            await self._live(chat_id, live_id, f"{phone_voice.MARK} расшифровываю запись…")
        except Exception as e:  # a status line is a courtesy
            logger.debug("[phone] voice status line failed: %s", e)
        blocks: list[str] = []
        kept: list[Any] = []
        files: list[str] = []
        try:
            for m in media:
                if getattr(m, "kind", "") != "audio":
                    kept.append(m)
                    continue
                note = await asyncio.to_thread(self._voice.process, m.path, m.display_name)
                blocks.append(note.text)
                if note.ok:
                    files.append(m.path)
                    try:
                        blocks.append(m.context_note())
                    except Exception:   # credential_files moved: same line, hand-made
                        blocks.append(f"[audio '{m.display_name}' saved at: {m.path}]")
                else:
                    kept.append(m)      # no transcript: the gateway still gets the file
        except Exception as e:  # nothing here may cost the user their message
            logger.warning("[phone] voice handling crashed, passing the attachment through: %s", e)
            return text, media, raw
        finally:
            try:
                await self._live(chat_id, live_id, None)
            except Exception:
                pass
        full = "\n".join(p for p in [text, *blocks] if p)
        return full, kept, ({**raw, "voiceFiles": files} if files else raw)

    @staticmethod
    def _event(source: Any, text: str, msg_id: str, media: list[Any], raw: dict[str, Any]) -> MessageEvent:
        kinds = [m.kind for m in media]
        mtype = (MessageType.COMMAND if text.startswith("/") and not media else
                 MessageType.PHOTO if "image" in kinds else MessageType.VIDEO if "video" in kinds else
                 MessageType.AUDIO if "audio" in kinds else MessageType.DOCUMENT if kinds else MessageType.TEXT)
        # Non-image files reach the agent as paths (it reads them with its tools), like other platforms.
        notes = [m.context_note() for m in media if m.kind != "image"]
        full = "\n".join([t for t in [text, *notes] if t])
        return MessageEvent(text=full, message_type=mtype, source=source, message_id=msg_id,
                            media_urls=[m.path for m in media], media_types=[m.media_type for m in media],
                            raw_message=raw)

    async def _h_send(self, request: "web.Request") -> "web.Response":
        chat_id = request.match_info["chat_id"]
        parsed = await self._read_message(request)
        if isinstance(parsed, web.Response):
            return parsed
        text, msg_id, media, voice = parsed
        if self._dedup.is_duplicate("msg", msg_id):
            return web.json_response({"accepted": True, "duplicate": True, "chatId": chat_id, "messageId": msg_id})
        if voice is not None:
            self._set_voice_replies(chat_id, voice)
        device_id = request["device_id"]
        source = self.build_source(chat_id=chat_id, chat_name=f"phone:{chat_id[:8]}", chat_type="dm",
                                   user_id=device_id, user_name=self._devices.device_name(device_id),
                                   message_id=msg_id)
        slug = self._chat_projects.chat(chat_id)
        if slug:
            await self._remember_project_session(source, slug)
        self._spawn_inbound(chat_id, source, text, msg_id, media, {"device": device_id})
        self._wake.set()
        return web.json_response({"accepted": True, "chatId": chat_id, "messageId": msg_id}, status=202)

    # continue any session ----------------------------------------------------
    @staticmethod
    async def _maybe_await(v: Any) -> Any:
        return await v if asyncio.iscoroutine(v) or isinstance(v, asyncio.Future) else v

    async def _bind_route(self, source: Any, target_sid: str) -> Optional[str]:
        """Point this phone route's session key at ``target_sid`` exactly like gateway ``/resume``
        does (switch_session + conversation-scope reset + agent eviction). The paired phone acts for
        the PC owner, so the cross-origin IDOR guard of the slash command does not apply here.
        Returns an error string, or None when the route now targets the session."""
        runner = getattr(self, "gateway_runner", None)
        store = getattr(runner, "async_session_store", None)
        if runner is None or store is None or not hasattr(runner, "_session_key_for_source"):
            return "gateway runner not available"
        try:
            if hasattr(runner, "_normalize_source_for_session_key"):
                source = await asyncio.to_thread(runner._normalize_source_for_session_key, source)
            key = runner._session_key_for_source(source)
            db = getattr(runner, "_session_db", None)
            resolve = self._resume_resolver(db)
            if resolve is not None:
                try:  # follow compression continuations to the live transcript (as /resume does)
                    target_sid = await self._maybe_await(resolve(target_sid)) or target_sid
                except Exception:
                    pass
            entry = await store.get_or_create_session(source)
            if getattr(entry, "session_id", None) == target_sid:
                return None
            if hasattr(runner, "_release_running_agent_state"):
                runner._release_running_agent_state(key)
            new_entry = await store.switch_session(key, target_sid, preserve_prompt_pin=False)
            if not new_entry:
                return "session switch refused"
            if hasattr(runner, "_clear_conversation_scope"):
                runner._clear_conversation_scope(key, reason="resume")
            try:
                await store.set_model_override(key, None)
            except Exception:
                pass
            if hasattr(runner, "_evict_cached_agent"):
                runner._evict_cached_agent(key)
            logger.info("[phone] route %s -> session %s", key, target_sid)
            return None
        except Exception as e:  # never let a gateway-internal change crash the bridge
            logger.warning("[phone] bind to %s failed: %s", target_sid, e)
            return str(e)

    async def _h_send_to_session(self, request: "web.Request") -> "web.Response":
        sid = request.match_info["sid"]
        row = await asyncio.to_thread(self._state.session_row, sid)
        if not row:
            return self._err(404, "SESSION_NOT_FOUND", "no such session")
        if row["source"] in HIDDEN_SOURCES:
            return self._err(403, "SESSION_READ_ONLY", "internal sessions cannot be continued")
        parsed = await self._read_message(request)
        if isinstance(parsed, web.Response):
            return parsed
        text, msg_id, media, voice = parsed
        if self._dedup.is_duplicate("msg", msg_id):
            return web.json_response({"accepted": True, "duplicate": True, "sessionId": sid, "messageId": msg_id})
        holder = await asyncio.to_thread(self._state.lease_holder, sid)
        if holder and "platform=phone" not in holder:
            where = holder.rsplit("platform=", 1)[-1] if "platform=" in holder else "another client"
            return self._err(409, "SESSION_BUSY", f"the agent is working in this session on {where}; try when it finishes")
        # Phone sessions keep their own chat; any other session gets a stable phone route of its own.
        chat_id = row["chat_id"] if row["source"] == "phone" and row["chat_id"] else f"r_{sid}"
        if voice is not None:
            self._set_voice_replies(chat_id, voice)
        device_id = request["device_id"]
        source = self.build_source(chat_id=chat_id, chat_name=f"phone:{chat_id[:10]}", chat_type="dm",
                                   user_id=device_id, user_name=self._devices.device_name(device_id),
                                   message_id=msg_id)
        err = await self._bind_route(source, sid)
        if err:
            return self._err(503, "BIND_FAILED", f"could not attach to the session: {err}")
        self._spawn_inbound(chat_id, source, text, msg_id, media, {"device": device_id, "session": sid})
        self._wake.set()
        return web.json_response({"accepted": True, "sessionId": sid, "chatId": chat_id, "messageId": msg_id},
                                 status=202)

    # websocket ------------------------------------------------------------
    async def _h_ws(self, request: "web.Request") -> "web.WebSocketResponse":
        ws = web.WebSocketResponse(heartbeat=25)
        await ws.prepare(request)
        # T16: token comes from client.hello, not URL
        client = _Client(ws, "pending")
        self._clients.add(client)
        authenticated = False
        try:
            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    continue
                try:
                    frame = json.loads(msg.data)
                except ValueError:
                    await ws.send_json({"type": "error", "code": "WS_BAD_JSON"})
                    continue
                kind = frame.get("type")
                if kind == "client.hello":
                    rotated = None
                    if not authenticated:
                        # Authenticate from the token in the hello frame
                        token = str(frame.get("token", "") or "")
                        device_id, rotated = await asyncio.to_thread(
                            self._devices.authenticate_with_rotation, token)
                        if not device_id:
                            await ws.send_json({"type": "error", "code": "UNAUTHORIZED",
                                                "message": "pair this device first"})
                            await ws.close(4001, "unauthorized")
                            return ws
                        # Rotation retires the old id (revoked) and issues a new one: follow it, or the
                        # revoked-device sweep would close this very socket.
                        client.device_id = (rotated or {}).get("deviceId") or device_id
                        authenticated = True
                    client.sessions = {s for s in (frame.get("sessions") or []) if isinstance(s, str)}
                    advertised = frame.get("phoneTools")
                    client.phone_tools = ({t for t in advertised if isinstance(t, str) and t in phone_tools.TOOLS}
                                          if isinstance(advertised, list) else set())
                    client.phone_tools_at = time.time()
                    hello: dict[str, Any] = {"type": "server.hello", "apiVersion": API_VERSION,
                                              "cursor": self._cursor, "serverTime": _iso(time.time())}
                    if rotated:
                        hello["token"] = rotated.get("deviceToken")
                        hello["tokenExpiresAt"] = rotated.get("expiresAt")
                    await ws.send_json(hello)
                    since = frame.get("since")
                    if isinstance(since, int) and since < self._cursor:
                        missed = await asyncio.to_thread(self._state.since, since, REPLAY_LIMIT)
                        for m in missed:
                            if not client.sessions or m["sessionId"] in client.sessions:
                                await ws.send_json({"type": "message.created", "sessionId": m["sessionId"],
                                                    "message": m, "replay": True})
                    working = await asyncio.to_thread(self._state.active_leases)
                    await ws.send_json({"type": "status.snapshot", "working": sorted(working),
                                        **phone_themes.snapshot_field(self._theme.theme)})
                    # T15: push current presence state immediately on connect
                    if self._presence:
                        presence_ev: dict[str, Any] = {
                            "type": "presence.updated",
                            "state": self._presence.get("state"),
                            "current_block": self._presence.get("current_block"),
                            "last_kick": self._presence.get("last_kick"),
                            "last_brief": self._presence.get("last_brief"),
                            "avatar": self._presence.get("avatar"),
                            "updated_at": self._presence.get("updated_at"),
                        }
                        await ws.send_json(presence_ev)
                elif kind == "client.subscribe":
                    client.sessions |= {s for s in (frame.get("sessions") or []) if isinstance(s, str)}
                elif kind == "client.unsubscribe":
                    client.sessions -= set(frame.get("sessions") or [])
                elif kind in ("phone.ack", "phone.result") and authenticated:
                    self._phone_tools.on_frame(client, frame)
                elif kind == "ping":
                    await ws.send_json({"type": "pong", "ts": frame.get("ts") or int(time.time() * 1000)})
                else:
                    await ws.send_json({"type": "error", "code": "WS_UNKNOWN_TYPE", "message": str(kind)})
        finally:
            self._clients.discard(client)
            self._phone_tools.drop_client(client)
        return ws


# ── plugin registration ─────────────────────────────────────────────────────

def _is_home_channel_nag(content: Optional[str]) -> bool:
    t = (content or "").lstrip()
    return t.startswith("\U0001F4EC") and "/sethome" in t


def _project_for_session(sid: str) -> Optional[dict[str, Any]]:
    """Project a phone session was started in, read from the files the adapter writes.

    Must not rely on module globals: Hermes may import this plugin several times (per-profile module names,
    hot reload evicts and re-executes it), so the module instance that registered a callback is not
    necessarily the one holding the live adapter."""
    if not sid:
        return None
    home = _hermes_home()
    store = ChatProjects(Path(os.environ.get("PHONE_BRIDGE_PROJECTS_PATH") or home / "phone_bridge" / "projects.json"))
    slug = store.session(sid)
    if not slug:
        try:
            row = StateReader(Path(os.environ.get("PHONE_BRIDGE_DB_PATH") or home / "state.db")).session_row(sid)
        except Exception:
            row = None
        slug = store.chat(row["chat_id"]) if row and row.get("source") == "phone" else None
    return ProjectIndex().get(slug) if slug else None


def _project_prompt_section(info: Any) -> str:
    """Frozen into each NEW phone session's system prompt: which project the chat was started in."""
    if str(info.get("platform") or "") != "phone":
        return ""
    p = _project_for_session(str(info.get("session_id") or ""))
    return prompt_section(p) if p else ""


_PINNED: set[str] = set()


def _pin_project_cwd(tool_name: str = "", args: Any = None, task_id: Optional[str] = None,
                     session_id: Optional[str] = None, **_: Any) -> None:
    """``pre_tool_call``: on a project session's first tool call, make the project folder the session's
    working directory (terminal + file tools resolve relative paths against it) — the same record a ``cd``
    writes, so the agent can still move elsewhere. Never blocks or modifies the call."""
    if not session_id or session_id in _PINNED:
        return None
    _PINNED.add(session_id)
    try:
        p = _project_for_session(session_id)
        path = p and p.get("path")
        if not path or not os.path.isdir(path):
            return None
        from tools.terminal_tool import get_session_cwd, record_session_cwd
        key = task_id or session_id
        if not get_session_cwd(key):
            record_session_cwd(key, path)
            logger.info("[phone] session %s works in project %s (%s)", session_id, p["slug"], path)
    except Exception as e:  # internal API moved? the prompt section still names the folder
        logger.debug("[phone] project cwd pin skipped: %s", e)
    return None


def check_requirements() -> bool:
    return AIOHTTP_AVAILABLE


def validate_config(config) -> bool:
    return True


def is_connected(config) -> bool:
    return _truthy(_secret("PHONE_BRIDGE_ENABLED", "")) or bool((getattr(config, "extra", {}) or {}).get("enabled"))


def _env_enablement() -> Optional[dict]:
    if not _truthy(_secret("PHONE_BRIDGE_ENABLED", "")):
        return None
    out: dict[str, Any] = {"enabled": True}
    if _secret("PHONE_BRIDGE_PORT", ""):
        out["port"] = int(_secret("PHONE_BRIDGE_PORT", ""))
    if _secret("PHONE_BRIDGE_HOST", ""):
        out["host"] = _secret("PHONE_BRIDGE_HOST", "")
    return out


def register(ctx) -> None:
    ctx.register_platform(
        name="phone", label="Phone Bridge", adapter_factory=lambda cfg: PhoneBridgeAdapter(cfg),
        check_fn=check_requirements, validate_config=validate_config, is_connected=is_connected,
        required_env=[], env_enablement_fn=_env_enablement,
        allowed_users_env="PHONE_BRIDGE_ALLOWED_USERS", allow_all_env="PHONE_BRIDGE_ALLOW_ALL_USERS",
        max_message_length=0, emoji="📱", pii_safe=True, allow_update_command=True,
        platform_hint=("You are talking to the user through their phone app. Replies are shown in a chat UI; "
                       "keep them concise. The same conversation is also available on their PC."),
    )
    try:
        phone_tools.register_tools(ctx, lambda: _hermes_home() / "phone_bridge")
    except Exception as e:  # older Hermes without register_tool: the bridge itself still works
        logger.info("[phone] agent phone tools unavailable: %s", e)
    try:
        ctx.register_system_prompt_section("phone-bridge.project", _project_prompt_section, max_chars=2000)
    except Exception as e:  # older Hermes without prompt sections: projects still list, just no context
        logger.info("[phone] project prompt section unavailable: %s", e)
    try:
        ctx.register_hook("pre_tool_call", _pin_project_cwd)
    except Exception as e:
        logger.info("[phone] project cwd hook unavailable: %s", e)
