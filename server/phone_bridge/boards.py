"""Kanban boards on the phone: a read-only projection of the PC's shared task board(s).

The desktop/CLI own the boards — ``<hermes home>/kanban/boards/<slug>/kanban.db`` is written by the
dispatcher and by ``hermes kanban``. This module only ever READS it: every connection is opened
with ``mode=ro`` (plus ``PRAGMA query_only``), so a phone request can never claim, complete, comment
on or reassign a card. Actions stay on the PC, exactly like the rest of the bridge.

What the phone gets is the card list per status (id/title/status/assignee/priority/updated_at,
parent/child and comment counts) and, for one card, its title, body, the last run's summary and
the comment timeline — enough to follow work without being able to change it.

On top of that projection ``boards_desktop.py`` adds the fields Hermes Desktop's own board shows
(latest summary, run clock, progress, diagnostics, events, runs, attachments), computed by the
same public ``hermes_cli.kanban_db`` functions. It is strictly additive and fail-soft: where
Hermes is not importable or its schema is unknown, the response is exactly the projection above
(``desktop: false``), and none of the older fields ever change type or disappear.

Degradation rule: a board whose schema is broken (older/foreign file, half-written db) reads as an
EMPTY list, not a 500 — the phone asks for a glance, and a broken board must not take the screen
down. A board that does not exist at all is a 404, because "no such board" is a different fact.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional

try:                      # loaded as ``phone_bridge.boards``
    from . import boards_desktop
except ImportError:       # loaded from the file directly (unit tests)
    import boards_desktop  # type: ignore[no-redef]

# The dispatcher's own status vocabulary (hermes_cli.kanban_db.VALID_STATUSES). Kept as a literal
# so reading a board never drags the gateway's Python package into the bridge.
STATUSES = ("triage", "todo", "ready", "running", "review", "blocked", "scheduled", "done", "archived")
# Column order of the phone's board: work in progress first, finished last, archived off-screen.
COLUMN_ORDER = ("triage", "todo", "ready", "running", "review", "blocked", "scheduled", "done")
SORT = "t.priority DESC, t.created_at ASC, t.id ASC"
DEFAULT_LIMIT = 300
MAX_LIMIT = 1000
LOG_DEFAULT_TAIL = 16 * 1024
LOG_MAX_TAIL = 64 * 1024
BODY_CHARS = 8000
COMMENT_CHARS = 4000
MAX_COMMENTS = 200
# A board slug is a directory name on the PC, never a path: lowercase, no separators, no dots-only.
_BOARD_RE = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
# Same rule the kanban kernel mints ids with (t_<hex>); also blocks a leading dash reaching SQL args.
_TASK_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}")


class Rejected(Exception):
    """A refusal with the HTTP status the route answers with."""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def hermes_home(home: Optional[Path] = None) -> Path:
    """The gateway's own home (the kanban store lives under it)."""
    if home is not None:
        return Path(os.path.expanduser(str(home)))
    raw = os.environ.get("HERMES_HOME", "").strip() or "~/.hermes"
    return Path(os.path.expanduser(os.path.expandvars(raw)))


def kanban_home(home: Optional[Path] = None) -> Path:
    """Where the boards live (tests point ``PHONE_BRIDGE_KANBAN_DIR`` at a fixture tree)."""
    override = os.environ.get("PHONE_BRIDGE_KANBAN_DIR", "").strip()
    if override:
        return Path(os.path.realpath(os.path.expanduser(override)))
    return hermes_home(home) / "kanban"


def boards_dir(home: Optional[Path] = None) -> Path:
    return kanban_home(home) / "boards"


def valid_board(slug: str) -> bool:
    return bool(_BOARD_RE.fullmatch(slug or ""))


def valid_task_id(task_id: str) -> bool:
    return bool(_TASK_ID_RE.fullmatch(task_id or ""))


def _iso(ts: Any) -> Optional[str]:
    """Epoch seconds -> ISO-8601 UTC. The PC's stamps are what they are; nothing is re-derived."""
    try:
        value = float(ts)
    except (TypeError, ValueError):
        return None
    if value <= 0:
        return None
    return datetime.fromtimestamp(value, tz=timezone.utc).isoformat()


def _int(value: Any) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _text(value: Any) -> Optional[str]:
    text = str(value or "").strip()
    return text or None


def _clip(text: Any, limit: int) -> tuple[Optional[str], bool]:
    raw = str(text or "")
    if len(raw) <= limit:
        return (raw or None), False
    return raw[:limit], True


def _connect(db: Path) -> sqlite3.Connection:
    """Open the board read-only. No writes, no WAL checkpoints, no locks taken for writing."""
    uri = f"file:{db}?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=2.0)
    except sqlite3.Error:
        # An idle WAL database with no -shm next to it refuses mode=ro; immutable reads it without
        # touching the directory. Only reachable when nobody has the board open.
        conn = sqlite3.connect(f"{uri}&immutable=1", uri=True, timeout=2.0)
    conn.row_factory = sqlite3.Row
    # One cell with invalid UTF-8 must not take the whole listing down (the dispatcher's own rule).
    conn.text_factory = lambda raw: raw.decode("utf-8", errors="replace")
    conn.execute("PRAGMA query_only=ON")
    return conn


# ── boards ──────────────────────────────────────────────────────────────────

def list_boards(home: Optional[Path] = None) -> list[dict[str, Any]]:
    """Every board directory (``board.json`` when readable, the slug otherwise). Never raises."""
    base = boards_dir(home)
    try:
        entries = sorted((p for p in base.iterdir() if p.is_dir()), key=lambda p: p.name)
    except OSError:
        return []
    out: list[dict[str, Any]] = []
    for entry in entries:
        slug = entry.name
        if not valid_board(slug):
            continue
        meta: dict[str, Any] = {}
        try:
            loaded = json.loads((entry / "board.json").read_text("utf-8"))
            if isinstance(loaded, dict):
                meta = loaded
        except (OSError, ValueError):
            meta = {}
        out.append({
            "slug": slug,
            "name": _text(meta.get("name")) or slug,
            "description": _text(meta.get("description")) or "",
            "archived": bool(meta.get("archived")),
            "task_count": _task_count(entry / "kanban.db"),
        })
    return out


def _task_count(db: Path) -> int:
    try:
        with closing(_connect(db)) as conn:
            return _int(conn.execute("SELECT COUNT(*) FROM tasks").fetchone()[0])
    except (sqlite3.Error, OSError):
        return 0


def current_board(home: Optional[Path] = None) -> Optional[str]:
    """The PC's active board: ``kanban/current`` is either a symlink or a file holding the slug."""
    path = kanban_home(home) / "current"
    try:
        slug = path.resolve().name if path.is_symlink() else path.read_text("utf-8")
    except OSError:
        return None
    slug = slug.strip()
    return slug if valid_board(slug) else None


def resolve_board(home: Optional[Path], board: Optional[str]) -> Optional[tuple[str, Path]]:
    """``(slug, db path)`` for an explicit or default board; ``None`` when the PC has no boards yet."""
    slug = (board or "").strip()
    if slug:
        if not valid_board(slug):
            raise Rejected(400, "VALIDATION_ERROR", "board name looks wrong")
    else:
        slug = current_board(home) or ""
        if not slug:
            known = [b["slug"] for b in list_boards(home)]
            slug = known[0] if known else ""
        if not slug:
            return None
    db = boards_dir(home) / slug / "kanban.db"
    if not db.is_file():
        raise Rejected(404, "KANBAN_BOARD_NOT_FOUND", "no such kanban board on the PC")
    return slug, db


# ── cards ───────────────────────────────────────────────────────────────────

def _updated_at(row: sqlite3.Row) -> Optional[str]:
    """No ``updated_at`` column exists: the newest of the audit event, completion, claim and birth."""
    stamps = [row["event_at"] if "event_at" in row.keys() else None,
              row["completed_at"], row["started_at"], row["created_at"]]
    best = max((_int(s) for s in stamps), default=0)
    return _iso(best)


def _task_fields(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "title": row["title"],
        "status": row["status"],
        "assignee": _text(row["assignee"]),
        "priority": _int(row["priority"]),
        "created_at": _iso(row["created_at"]),
        "updated_at": _updated_at(row),
        "parent_count": _int(row["parent_count"]),
        "child_count": _int(row["child_count"]),
        "comment_count": _int(row["comment_count"]),
    }


_TASK_COLUMNS = """
    t.id, t.title, t.status, t.assignee, t.priority, t.created_at, t.started_at, t.completed_at,
    (SELECT COUNT(*) FROM task_links l WHERE l.child_id = t.id)  AS parent_count,
    (SELECT COUNT(*) FROM task_links l WHERE l.parent_id = t.id) AS child_count,
    (SELECT COUNT(*) FROM task_comments c WHERE c.task_id = t.id) AS comment_count,
    (SELECT MAX(e.created_at) FROM task_events e WHERE e.task_id = t.id) AS event_at
"""


def _rows(db: Path, status: Optional[str], limit: int) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """The list itself. Any SQLite failure (broken/foreign schema) degrades to an empty board."""
    where, params = [], []
    if status:
        where.append("t.status = ?")
        params.append(status)
    else:
        where.append("t.status != 'archived'")
    sql = f"SELECT {_TASK_COLUMNS} FROM tasks t WHERE {' AND '.join(where)} ORDER BY {SORT} LIMIT ?"
    try:
        with closing(_connect(db)) as conn:
            rows = conn.execute(sql, (*params, limit)).fetchall()
            counts = {str(r[0]): _int(r[1]) for r in
                      conn.execute("SELECT status, COUNT(*) FROM tasks GROUP BY status").fetchall()}
    except sqlite3.Error:
        return [], {}
    return [_task_fields(r) for r in rows], counts


def _limit(raw: Any) -> int:
    if raw is None or str(raw).strip() == "":
        return DEFAULT_LIMIT
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        raise Rejected(400, "VALIDATION_ERROR", "limit must be an integer") from None
    if value < 1:
        raise Rejected(400, "VALIDATION_ERROR", "limit must be positive")
    return min(value, MAX_LIMIT)


def _status(raw: Any) -> Optional[str]:
    value = str(raw or "").strip().lower()
    if not value:
        return None
    if value not in STATUSES:
        raise Rejected(400, "VALIDATION_ERROR", f"status must be one of {', '.join(STATUSES)}")
    return value


def read_board(home: Optional[Path] = None, board: Optional[str] = None, status: Optional[str] = None,
               limit: Any = None) -> dict[str, Any]:
    """The phone's board page: known boards, the resolved slugs, the cards and per-status counts."""
    wanted_status = _status(status)
    cap = _limit(limit)
    resolved = resolve_board(home, board)
    if resolved is None:
        return {"boards": [], "board": None, "status": wanted_status, "items": [], "counts": {},
                "columns": list(COLUMN_ORDER)}
    slug, db = resolved
    items, counts = _rows(db, wanted_status, cap)
    page: dict[str, Any] = {
        "boards": list_boards(home),
        "board": slug,
        "status": wanted_status,
        "items": items,
        "counts": counts,
        "columns": list(COLUMN_ORDER),
        "desktop": False,
        "now": int(datetime.now(tz=timezone.utc).timestamp()),
        "tenants": [],
        "assignees": sorted({i["assignee"] for i in items if i["assignee"]}),
        "latest_event_id": None,
    }
    extras = _desktop(db, lambda conn: boards_desktop.board_extras(conn, items))
    if extras is not None:
        cards = extras.pop("cards")
        for item in items:
            for key, value in cards.get(item["id"], {}).items():
                item.setdefault(key, value)   # the older fields keep their name AND type
        page.update(extras)
        page["desktop"] = True
    return page


def _desktop(db: Path, fn: Callable[[sqlite3.Connection], Optional[dict[str, Any]]]) -> Optional[dict[str, Any]]:
    """Run a ``boards_desktop`` step on its own read-only connection; any failure means "no parity"."""
    try:
        with closing(_connect(db)) as conn:
            return fn(conn)
    except Exception:
        return None


def _related(conn: sqlite3.Connection, sql: str, key: str) -> list[dict[str, Any]]:
    return [{"id": r["id"], "title": r["title"], "status": r["status"]} for r in conn.execute(sql, (key,))]


def read_task(home: Optional[Path], board: str, task_id: str) -> dict[str, Any]:
    """One card: header fields, description, the last run's summary and the comment timeline."""
    task_id = (task_id or "").strip()
    if not valid_task_id(task_id):
        raise Rejected(400, "VALIDATION_ERROR", "task id looks wrong")
    resolved = resolve_board(home, board)
    if resolved is None:
        raise Rejected(404, "KANBAN_BOARD_NOT_FOUND", "no such kanban board on the PC")
    slug, db = resolved
    try:
        with closing(_connect(db)) as conn:
            row = conn.execute(
                f"SELECT {_TASK_COLUMNS}, t.body, t.result, t.created_by, t.last_failure_error,"
                " t.block_kind, t.completion_contract FROM tasks t WHERE t.id = ?", (task_id,)).fetchone()
            if row is None:
                raise Rejected(404, "KANBAN_TASK_NOT_FOUND", "no such task on this board")
            task = _task_fields(row)
            body, body_cut = _clip(row["body"], BODY_CHARS)
            task.update({
                "body": body,
                "body_truncated": body_cut,
                "created_by": _text(row["created_by"]),
                "result": _clip(row["result"], COMMENT_CHARS)[0],
                "last_failure_error": _clip(row["last_failure_error"], COMMENT_CHARS)[0],
                "block_kind": _text(row["block_kind"]),
                "completion_contract": _text(row["completion_contract"]),
            })
            run_row = conn.execute(
                "SELECT summary, outcome, status, ended_at FROM task_runs"
                " WHERE task_id = ? AND summary IS NOT NULL AND TRIM(summary) != ''"
                " ORDER BY started_at DESC, id DESC LIMIT 1", (task_id,)).fetchone()
            comments = [
                {"id": _int(r["id"]), "author": str(r["author"] or ""),
                 "body": _clip(r["body"], COMMENT_CHARS)[0] or "",
                 "created_at": _iso(r["created_at"]), "created_at_ts": _int(r["created_at"])}
                for r in conn.execute(
                    "SELECT id, author, body, created_at FROM task_comments"
                    " WHERE task_id = ? ORDER BY created_at ASC, id ASC LIMIT ?",
                    (task_id, MAX_COMMENTS)).fetchall()
            ]
            parents = _related(conn, "SELECT t.id, t.title, t.status FROM tasks t"
                                     " JOIN task_links l ON l.parent_id = t.id WHERE l.child_id = ? ORDER BY t.id",
                               task_id)
            children = _related(conn, "SELECT t.id, t.title, t.status FROM tasks t"
                                      " JOIN task_links l ON l.child_id = t.id WHERE l.parent_id = ? ORDER BY t.id",
                                task_id)
    except sqlite3.Error as e:
        raise Rejected(503, "KANBAN_BOARD_UNREADABLE", f"the PC could not read this board: {e}") from None
    last_run = None
    if run_row is not None:
        last_run = {"summary": str(run_row["summary"] or ""), "outcome": _text(run_row["outcome"]),
                    "status": _text(run_row["status"]), "ended_at": _iso(run_row["ended_at"])}
    detail: dict[str, Any] = {"board": slug, "task": task, "last_run": last_run, "comments": comments,
                              "parents": parents, "children": children, "columns": list(COLUMN_ORDER),
                              "desktop": False}
    extras = _desktop(db, lambda conn: boards_desktop.task_extras(conn, task_id))
    if extras is not None:
        for key, value in extras.pop("task").items():
            task.setdefault(key, value)       # the older fields keep their name AND type
        for key, value in extras.items():
            detail.setdefault(key, value)
        detail["desktop"] = True
    return detail


def read_log(home: Optional[Path], board: str, task_id: str, tail: Any = None) -> dict[str, Any]:
    """The tail of a card's worker log (``<board>/logs/<task>.log``), at most ``LOG_MAX_TAIL`` bytes.

    A card that never ran has no log: ``exists: false`` and empty content, not an error. The absolute
    path is never returned.
    """
    task_id = (task_id or "").strip()
    if not valid_task_id(task_id):
        raise Rejected(400, "VALIDATION_ERROR", "task id looks wrong")
    if tail is None or str(tail).strip() == "":
        cap = LOG_DEFAULT_TAIL
    else:
        try:
            cap = int(str(tail).strip())
        except ValueError:
            raise Rejected(400, "VALIDATION_ERROR", "tail must be an integer") from None
        if cap < 1:
            raise Rejected(400, "VALIDATION_ERROR", "tail must be positive")
        cap = min(cap, LOG_MAX_TAIL)
    resolved = resolve_board(home, board)
    if resolved is None:
        raise Rejected(404, "KANBAN_BOARD_NOT_FOUND", "no such kanban board on the PC")
    slug, db = resolved
    try:
        with closing(_connect(db)) as conn:
            found = conn.execute("SELECT 1 FROM tasks WHERE id = ?", (task_id,)).fetchone()
    except sqlite3.Error as e:
        raise Rejected(503, "KANBAN_BOARD_UNREADABLE", f"the PC could not read this board: {e}") from None
    if found is None:
        raise Rejected(404, "KANBAN_TASK_NOT_FOUND", "no such task on this board")
    out: dict[str, Any] = {"board": slug, "task_id": task_id, "exists": False, "size_bytes": 0,
                           "content": "", "truncated": False}
    logs = (db.parent / "logs").resolve()
    path = (logs / f"{task_id}.log").resolve()
    if path.parent != logs or not path.is_file():
        return out
    try:
        with open(path, "rb") as f:
            size = os.fstat(f.fileno()).st_size
            cut = size > cap
            if cut:
                f.seek(size - cap)
            raw = f.read(cap)
    except OSError:
        return out
    text = raw.decode("utf-8", errors="replace")
    if cut:
        # The window starts mid-line (maybe mid-character): drop the stub up to the first newline.
        nl = text.find("\n")
        text = text[nl + 1:] if 0 <= nl < len(text) - 1 else text
    out.update({"exists": True, "size_bytes": size, "content": text, "truncated": cut})
    return out
