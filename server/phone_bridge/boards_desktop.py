"""Desktop-parity kanban payload: the same fields Hermes Desktop's kanban plugin serves.

``boards.py`` keeps its own small, stdlib-only projection of ``kanban.db``. This module adds what the
desktop board shows on top of it — ``latest_summary``, ``current_run_started_at``, ``progress``,
``warnings`` (diagnostics), events, runs, attachments, links — by calling the SAME public functions
of ``hermes_cli.kanban_db`` / ``hermes_cli.kanban_diagnostics`` that
``plugins/kanban/dashboard/plugin_api.py`` (``get_board`` / ``get_task`` / ``_task_dict``) uses, so
parity holds across Hermes updates without a copy of its SQL.

Rules:
* READ-ONLY. Every function takes a connection ``boards._connect`` opened (``mode=ro`` +
  ``PRAGMA query_only``) — never ``kanban_db.connect()``, which runs schema init/migrations.
* FAIL-SOFT. ``hermes_cli`` is not a stable API and not installed in CI: an ImportError, a schema this
  Hermes version does not know, any exception at all → the caller keeps the legacy projection
  (``desktop: false``), so an old APK and a half-updated PC both keep working. A broken section of the
  detail (e.g. no ``task_attachments`` table) degrades to an empty list and is named in ``degraded``.
* Bounded. The phone is not the place for a 2 MB event payload: strings, events and runs are capped.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import time
from dataclasses import asdict
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

CARD_SUMMARY_CHARS = 200      # what the desktop board puts on a card (``_CARD_SUMMARY_PREVIEW_CHARS``)
LIST_TEXT_CHARS = 200         # body / result / failure text on a list card — the full text is the detail's job
DETAIL_TEXT_CHARS = 4000
MAX_EVENTS = 200              # newest events of one card
MAX_RUNS = 100
MAX_ATTACHMENTS = 100
JSON_FIELD_CHARS = 4000       # one event payload / run metadata, serialized
_CHUNK = 400                  # SQLite variable limit is 999 on older builds

# Task fields that stay on the PC: a lock string holds the worker's host and pid.
_PRIVATE_TASK_FIELDS = ("claim_lock",)

_warned: set[str] = set()


def _warn(where: str, err: Exception) -> None:
    """A phone polls the board every few seconds: say a given degradation ONCE per process, then stay quiet."""
    key = f"{where}:{type(err).__name__}:{err}"
    if key in _warned:
        logger.debug("[phone] kanban desktop %s still unavailable: %s", where, err)
        return
    if len(_warned) < 50:
        _warned.add(key)
    logger.warning("[phone] kanban desktop %s unavailable, serving the older fields only: %s", where, err)


def hermes() -> Optional[tuple[Any, Any]]:
    """``(kanban_db, kanban_diagnostics)`` or ``None`` when this interpreter has no Hermes."""
    try:
        from hermes_cli import kanban_db, kanban_diagnostics
    except Exception:  # ImportError, or a Hermes whose import chain breaks — both mean "no parity"
        return None
    return kanban_db, kanban_diagnostics


def _clip(value: Any, limit: int) -> Optional[str]:
    if value is None:
        return None
    text = str(value)
    return text if len(text) <= limit else text[:limit]


def _chunks(ids: list[str]):
    for i in range(0, len(ids), _CHUNK):
        yield ids[i:i + _CHUNK]


def _marks(ids: list[str]) -> str:
    return ",".join("?" * len(ids))


def _bounded_json(value: Any, limit: int = JSON_FIELD_CHARS) -> Any:
    """``value`` itself when its JSON is small, else a marker (the phone shows kind/time, not blobs)."""
    if value is None:
        return None
    try:
        size = len(json.dumps(value, ensure_ascii=False, default=str))
    except (TypeError, ValueError):
        return {"truncated": True}
    return value if size <= limit else {"truncated": True, "size": size}


# ── card fields ─────────────────────────────────────────────────────────────

def _task_fields(kb: Any, task: Any, *, list_mode: bool) -> dict[str, Any]:
    """The desktop's ``_task_dict`` minus what must not leave the PC.

    ``created_at`` is NOT passed through: the phone's older contract already owns that name as an
    ISO-8601 string (old APKs parse it), so the desktop's epoch seconds ride as ``created_at_ts``.
    ``boards.py`` merges these in without overriding any key it already set.
    """
    d = asdict(task)
    for key in _PRIVATE_TASK_FIELDS:
        d.pop(key, None)
    d["created_at_ts"] = d.pop("created_at", None)
    try:
        d["age"] = kb.task_age(task)
    except Exception:
        d["age"] = {"created_age_seconds": None, "started_age_seconds": None, "time_to_complete_seconds": None}
    if list_mode:
        d["body_truncated"] = bool(d.get("body")) and len(d["body"]) > LIST_TEXT_CHARS
        for key in ("body", "result", "last_failure_error"):
            d[key] = _clip(d.get(key), LIST_TEXT_CHARS)
    return d


def _progress(conn: sqlite3.Connection, ids: list[str]) -> dict[str, dict[str, int]]:
    """Per parent: children done / total — the desktop card's ``N/M``. Parents without children are absent."""
    out: dict[str, dict[str, int]] = {}
    for part in _chunks(ids):
        rows = conn.execute(
            "SELECT l.parent_id AS pid, t.status AS cstatus FROM task_links l"
            f" JOIN tasks t ON t.id = l.child_id WHERE l.parent_id IN ({_marks(part)})", part).fetchall()
        for row in rows:
            p = out.setdefault(row["pid"], {"done": 0, "total": 0})
            p["total"] += 1
            p["done"] += 1 if row["cstatus"] == "done" else 0
    return out


def _diagnostics(kb: Any, kd: Any, conn: sqlite3.Connection, ids: list[str]) -> dict[str, list[dict]]:
    """``{task_id: [diagnostic, …]}`` (tasks with none are absent) — ``plugin_api._compute_task_diagnostics``."""
    if not ids:
        return {}
    try:
        from hermes_cli.config import load_config
        config = kd.config_from_runtime_config(load_config())
    except Exception:
        config = {}
    out: dict[str, list[dict]] = {}
    for part in _chunks(ids):
        rows = conn.execute(f"SELECT * FROM tasks WHERE id IN ({_marks(part)})", part).fetchall()
        row_ids = [r["id"] for r in rows]
        if not row_ids:
            continue

        def by_task(table: str) -> dict[str, list]:
            grouped: dict[str, list] = {tid: [] for tid in row_ids}
            for row in conn.execute(
                    f"SELECT * FROM {table} WHERE task_id IN ({_marks(row_ids)}) ORDER BY id", row_ids):
                grouped.setdefault(row["task_id"], []).append(row)
            return grouped

        events, runs = by_task("task_events"), by_task("task_runs")
        graph = kb.task_graph_contexts(conn, row_ids)
        for r in rows:
            tid = r["id"]
            found = kd.compute_task_diagnostics(r, events[tid], runs[tid], config=config, graph=graph.get(tid))
            if found:
                out[tid] = [d.to_dict() for d in found]
    return out


def _warnings(kd: Any, diagnostics: Optional[list[dict]]) -> Optional[dict[str, Any]]:
    """Card badge ``{count, kinds, latest_at, highest_severity}``; ``None`` when the card is healthy."""
    if not diagnostics:
        return None
    kinds: dict[str, int] = {}
    count = latest = 0
    highest_idx, highest = -1, None
    for d in diagnostics:
        n = int(d.get("count") or 1)
        kinds[d["kind"]] = kinds.get(d["kind"], 0) + n
        count += n
        latest = max(latest, int(d.get("last_seen_at") or 0))
        sev = d.get("severity")
        order = getattr(kd, "SEVERITY_ORDER", ())
        if sev in order and order.index(sev) > highest_idx:
            highest_idx, highest = order.index(sev), sev
    return {"count": count, "kinds": kinds, "latest_at": latest, "highest_severity": highest}


# ── board list ──────────────────────────────────────────────────────────────

def board_extras(conn: sqlite3.Connection, items: list[dict[str, Any]]) -> Optional[dict[str, Any]]:
    """Desktop fields for the cards of ``items`` plus the board-level extras; ``None`` = no parity.

    Returns ``{"cards": {id: {...}}, "tenants", "assignees", "latest_event_id", "now"}``. Never raises.
    """
    mods = hermes()
    if mods is None:
        return None
    kb, kd = mods
    try:
        ids = [str(i["id"]) for i in items]
        tasks: dict[str, Any] = {}
        summaries: dict[str, str] = {}
        run_starts: dict[str, int] = {}
        for part in _chunks(ids):
            for row in conn.execute(f"SELECT * FROM tasks WHERE id IN ({_marks(part)})", part).fetchall():
                task = kb.Task.from_row(row)
                tasks[task.id] = task
            summaries.update(kb.latest_summaries(conn, part))
            run_starts.update(kb.current_run_started_ats(conn, part))
        progress = _progress(conn, ids)
        diagnostics = _diagnostics(kb, kd, conn, ids)
        cards: dict[str, dict[str, Any]] = {}
        for item in items:
            tid = str(item["id"])
            task = tasks.get(tid)
            if task is None:
                continue
            card = _task_fields(kb, task, list_mode=True)
            card["latest_summary"] = _clip(summaries.get(tid), CARD_SUMMARY_CHARS)
            card["current_run_started_at"] = run_starts.get(tid)
            card["link_counts"] = {"parents": int(item.get("parent_count") or 0),
                                   "children": int(item.get("child_count") or 0)}
            card["progress"] = progress.get(tid)
            card["warnings"] = _warnings(kd, diagnostics.get(tid))
            cards[tid] = card
        extras: dict[str, Any] = {"cards": cards, "now": int(time.time())}
        extras["tenants"] = [r[0] for r in conn.execute(
            "SELECT DISTINCT tenant FROM tasks WHERE tenant IS NOT NULL ORDER BY tenant")]
        extras["latest_event_id"] = int(conn.execute("SELECT COALESCE(MAX(id), 0) FROM task_events").fetchone()[0])
        try:
            extras["assignees"] = [entry["name"] for entry in kb.known_assignees(conn)]
        except Exception:
            extras["assignees"] = sorted({i["assignee"] for i in items if i.get("assignee")})
        return extras
    except Exception as e:  # unknown schema / a Hermes that moved a function: keep the legacy page
        _warn("board", e)
        return None


# ── one card ────────────────────────────────────────────────────────────────

def _section(name: str, degraded: list[str], default: Any, fn: Callable[[], Any]) -> Any:
    try:
        return fn()
    except Exception as e:
        _warn(f"section {name}", e)
        degraded.append(name)
        return default


def task_extras(conn: sqlite3.Connection, task_id: str) -> Optional[dict[str, Any]]:
    """Desktop detail sections for one card (``plugin_api.get_task``); ``None`` = no parity. Never raises.

    Keys: ``task`` (fields to merge into the legacy task dict), ``events``, ``runs``, ``diagnostics``,
    ``attachments``, ``links``, ``link_tasks``, ``child_results``, ``degraded``.
    """
    mods = hermes()
    if mods is None:
        return None
    kb, kd = mods
    try:
        task = kb.get_task(conn, task_id)
        if task is None:
            return None
        degraded: list[str] = []
        fields = _task_fields(kb, task, list_mode=False)
        fields["latest_summary"] = _clip(_section("latest_summary", degraded, None,
                                                  lambda: kb.latest_summary(conn, task_id)), DETAIL_TEXT_CHARS)
        fields["current_run_started_at"] = _section(
            "current_run_started_at", degraded, None,
            lambda: kb.current_run_started_ats(conn, [task_id]).get(task_id))
        diags = _section("diagnostics", degraded, [], lambda: _diagnostics(kb, kd, conn, [task_id]).get(task_id) or [])
        fields["warnings"] = _warnings(kd, diags)
        prog = _section("progress", degraded, {}, lambda: _progress(conn, [task_id]))
        fields["progress"] = prog.get(task_id)

        parents = [r[0] for r in conn.execute(
            "SELECT parent_id FROM task_links WHERE child_id = ? ORDER BY parent_id", (task_id,))]
        children = [r[0] for r in conn.execute(
            "SELECT child_id FROM task_links WHERE parent_id = ? ORDER BY child_id", (task_id,))]
        fields["link_counts"] = {"parents": len(parents), "children": len(children)}

        def link_tasks() -> list[dict[str, Any]]:
            rows = []
            for lid in dict.fromkeys([*parents, *children]):
                linked = kb.get_task(conn, lid)
                if linked:
                    rows.append({"id": linked.id, "title": linked.title, "status": linked.status})
            return rows

        def events() -> list[dict[str, Any]]:
            rows = kb.list_events(conn, task_id)[-MAX_EVENTS:]
            return [{**asdict(e), "payload": _bounded_json(e.payload)} for e in rows]

        def runs() -> list[dict[str, Any]]:
            out = []
            for r in kb.list_runs(conn, task_id)[-MAX_RUNS:]:
                d = asdict(r)
                d.pop("claim_lock", None)
                d["summary"] = _clip(d.get("summary"), DETAIL_TEXT_CHARS)
                d["error"] = _clip(d.get("error"), DETAIL_TEXT_CHARS)
                d["metadata"] = _bounded_json(d.get("metadata"))
                out.append(d)
            return out

        def attachments() -> list[dict[str, Any]]:
            # Metadata only: ``stored_path`` is an absolute path on the PC and the phone has no download route.
            return [{"id": a.id, "task_id": a.task_id, "filename": a.filename, "content_type": a.content_type,
                     "size": a.size, "uploaded_by": a.uploaded_by, "created_at": a.created_at}
                    for a in kb.list_attachments(conn, task_id)[:MAX_ATTACHMENTS]]

        def child_results() -> list[dict[str, Any]]:
            sums = kb.latest_summaries(conn, children)
            out = []
            for cid in children:
                child = kb.get_task(conn, cid)
                if child:
                    out.append({"id": child.id, "title": child.title, "status": child.status,
                                "latest_summary": _clip(sums.get(cid), DETAIL_TEXT_CHARS),
                                "result": _clip(child.result, DETAIL_TEXT_CHARS)})
            return out

        return {
            "task": fields,
            "events": _section("events", degraded, [], events),
            "runs": _section("runs", degraded, [], runs),
            "diagnostics": diags,
            "attachments": _section("attachments", degraded, [], attachments),
            "links": {"parents": parents, "children": children},
            "link_tasks": _section("link_tasks", degraded, [], link_tasks),
            "child_results": _section("child_results", degraded, [], child_results),
            "degraded": degraded,
        }
    except Exception as e:
        _warn("detail", e)
        return None
