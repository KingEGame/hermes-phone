"""Kanban actions from the phone: comment, move a card, create a card — through ``hermes kanban``.

``boards.py`` only ever READS ``<kanban home>/boards/<slug>/kanban.db``. Writes go through the
same door a human uses, the CLI, for the reason ``cronjobs.py`` spells out for cron: the PC (the
dispatcher plus its own CLI) is the single writer of the board. The CLI owns the transition rules —
it refuses a promote while parents are open, records the audit event, ends a worker's run, wakes
the dispatcher — and a hand-written ``UPDATE`` would skip all of that and race the dispatcher.

How a request becomes a command
-------------------------------
* ``argv`` is a list for ``create_subprocess_exec`` — never a shell string. Ids (board, task,
  assignee, parent) are matched against a strict pattern first, so none can start with ``-``;
  free text (comment, reason, title, body) rides either as ``--opt=<text>`` or after a ``--``, so
  text that looks like a flag stays text.
* The child gets the bridge's profile home, and none of the ``HERMES_KANBAN_*`` /
  ``HERMES_DELEGATED_CHILD_CONTEXT`` variables: inside a kanban worker those make the CLI refuse
  every write (or aim it at the worker's own board). The board is always passed as ``--board``.
* 30 s timeout, then the child is killed; the answer is ``{ok, stdout_tail, code, timedOut}``
  where ``ok`` is the CLI's exit status and ``stdout_tail`` is its own sentence.

Locked columns
--------------
``review``, ``running`` and ``scheduled`` are states a worker or the dispatcher owns (a claim, a run
in flight, a wake-up time). The desktop's status menu never offers them as a target; neither does
the phone — asking for one is a 409, as is any move the CLI has no verb for.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
from contextlib import closing
from pathlib import Path
from typing import Any, Optional

try:                      # loaded as ``phone_bridge.kanban_actions``
    from . import boards as phone_boards
except ImportError:       # loaded from the file directly (unit tests)
    import boards as phone_boards  # type: ignore[no-redef]

TIMEOUT_S = 30.0
TAIL_CHARS = 2000
# Targets a worker/dispatcher owns (desktop ``LOCKED_COLUMNS``): the phone never moves a card into them.
LOCKED_STATUSES = ("review", "running", "scheduled")
# The moves the CLI has a verb for. ``todo``/``triage`` are real columns but have no CLI verb.
MOVABLE_STATUSES = ("ready", "blocked", "done", "archived")
NO_VERB_STATUSES = ("todo", "triage")
MAX_COMMENT_CHARS = 8000
MAX_NOTE_CHARS = 2000
MAX_TITLE_CHARS = 300
MAX_BODY_CHARS = 20000
MAX_PARENTS = 10
MAX_PRIORITY = 1_000_000
_NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
# Environment the CLI treats as "I am a kanban worker / delegated child": scrubbed for the child.
_SCRUBBED_PREFIXES = ("HERMES_KANBAN_",)
_SCRUBBED_NAMES = ("HERMES_DELEGATED_CHILD_CONTEXT",)


class Rejected(Exception):
    """A refusal with the HTTP status the route answers with."""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


# ── paths / binary / env ────────────────────────────────────────────────────

def cli_path() -> str:
    """The gateway CLI to shell out to: override → PATH → the install this PC actually uses."""
    candidates = [os.environ.get("PHONE_BRIDGE_HERMES_BIN", "").strip(), shutil.which("hermes") or "",
                  str(Path.home() / ".hermes" / "hermes-agent" / ".hermes" / "bin" / "hermes")]
    for cand in candidates:
        if cand and Path(cand).is_file() and os.access(cand, os.X_OK):
            return cand
    raise Rejected(503, "KANBAN_CLI_MISSING", "the hermes CLI was not found on the PC")


def child_env(home: Optional[Path] = None) -> dict[str, str]:
    """Environment for the CLI child: this bridge's profile, no worker/delegation markers."""
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(_SCRUBBED_PREFIXES) and k not in _SCRUBBED_NAMES}
    env["HERMES_HOME"] = str(phone_boards.hermes_home(home))
    # A test fixture tree (PHONE_BRIDGE_KANBAN_DIR) must receive the writes it is read back from,
    # never the real shared boards: ``<kanban home>/kanban/boards`` is the CLI's own layout.
    if os.environ.get("PHONE_BRIDGE_KANBAN_DIR", "").strip():
        env["HERMES_KANBAN_HOME"] = str(phone_boards.kanban_home(home).parent)
    return env


# ── validation ──────────────────────────────────────────────────────────────

def _board(board: str) -> str:
    slug = (board or "").strip()
    if not phone_boards.valid_board(slug):
        raise Rejected(400, "VALIDATION_ERROR", "board name looks wrong")
    return slug


def _task_id(task_id: str) -> str:
    tid = (task_id or "").strip()
    if not phone_boards.valid_task_id(tid):
        raise Rejected(400, "VALIDATION_ERROR", "task id looks wrong")
    return tid


def _text(value: Any, field: str, limit: int, *, required: bool = False) -> Optional[str]:
    """A free-text field: a string, no NUL (exec cannot carry it), within ``limit`` characters."""
    if value is None:
        if required:
            raise Rejected(400, "VALIDATION_ERROR", f"{field} is required")
        return None
    if not isinstance(value, str):
        raise Rejected(400, "VALIDATION_ERROR", f"{field} must be text")
    if "\x00" in value:
        raise Rejected(400, "VALIDATION_ERROR", f"{field} must not contain NUL")
    text = value.strip()
    if not text:
        if required:
            raise Rejected(400, "VALIDATION_ERROR", f"{field} is required")
        return None
    if len(text) > limit:
        raise Rejected(400, "VALIDATION_ERROR", f"{field} is longer than {limit} characters")
    return text


def _name(value: Any, field: str) -> Optional[str]:
    if value is None or value == "":
        return None
    if not isinstance(value, str) or not _NAME_RE.fullmatch(value.strip()):
        raise Rejected(400, "VALIDATION_ERROR", f"{field} looks wrong")
    return value.strip()


def card_status(home: Optional[Path], board: str, task_id: str) -> str:
    """The card's current status, read-only. Unknown board/card → 404 like the read routes."""
    resolved = phone_boards.resolve_board(home, board)
    if resolved is None:
        raise Rejected(404, "KANBAN_BOARD_NOT_FOUND", "no such kanban board on the PC")
    _slug, db = resolved
    try:
        with closing(phone_boards._connect(db)) as conn:
            row = conn.execute("SELECT status FROM tasks WHERE id = ?", (task_id,)).fetchone()
    except Exception:
        raise Rejected(503, "KANBAN_UNAVAILABLE", "cannot read this kanban board on the PC") from None
    if row is None:
        raise Rejected(404, "KANBAN_TASK_NOT_FOUND", "no such card on this board")
    return str(row[0])


# ── argv builders (pure: every test of "what does the CLI get" lives here) ──

def comment_argv(board: str, task_id: str, body: str) -> list[str]:
    return ["kanban", "--board", _board(board), "comment", "--author", "phone", _task_id(task_id), "--", body]


def reclaim_argv(board: str, task_id: str, note: Optional[str] = None) -> list[str]:
    argv = ["kanban", "--board", _board(board), "reclaim"]
    if note:
        argv.append(f"--reason={note}")
    return argv + [_task_id(task_id)]


def check_target(to: str) -> str:
    """Normalise a requested status; locked / verb-less / unknown targets are refused."""
    to = (to or "").strip().lower()
    if to in LOCKED_STATUSES:
        raise Rejected(409, "KANBAN_STATUS_LOCKED",
                       f"'{to}' belongs to the worker or the dispatcher — a card cannot be moved there by hand")
    if to in NO_VERB_STATUSES:
        raise Rejected(409, "KANBAN_STATUS_UNSUPPORTED", f"the hermes CLI has no way to move a card to '{to}'")
    if to not in MOVABLE_STATUSES:
        raise Rejected(400, "VALIDATION_ERROR", f"to must be one of {', '.join(MOVABLE_STATUSES)}")
    return to


def status_argv(board: str, task_id: str, current: str, to: str, note: Optional[str] = None) -> list[str]:
    """The CLI command that moves a card ``current`` → ``to``; a refusal is a :class:`Rejected`."""
    to = check_target(to)
    base = ["kanban", "--board", _board(board)]
    tid = _task_id(task_id)
    if current == to:
        raise Rejected(409, "KANBAN_NO_CHANGE", f"the card is already '{to}'")
    if to == "ready":
        if current in ("blocked", "scheduled"):
            return base + ["unblock", *([f"--reason={note}"] if note else []), tid]
        if current == "review":
            return base + ["reopen-review", *([f"--reason={note}"] if note else []), tid]
        if current == "todo":
            return base + ["promote", tid, *(["--", note] if note else [])]
        raise Rejected(409, "KANBAN_STATUS_UNSUPPORTED", f"a '{current}' card cannot be moved to 'ready' from here")
    if current == "archived" or (current == "done" and to != "archived"):
        raise Rejected(409, "KANBAN_STATUS_UNSUPPORTED", f"a '{current}' card cannot be moved to '{to}' from here")
    if to == "blocked":
        return base + ["block", tid, *(["--", note] if note else [])]
    if to == "done":
        return base + ["complete", *([f"--result={note}"] if note else []), tid]
    return base + ["archive", tid]


def create_argv(board: str, payload: dict[str, Any]) -> list[str]:
    """``hermes kanban create`` for ``{title, body?, assignee?, priority?, parent?, triage?}``."""
    if not isinstance(payload, dict):
        raise Rejected(400, "VALIDATION_ERROR", "a JSON object is expected")
    title = _text(payload.get("title"), "title", MAX_TITLE_CHARS, required=True)
    body = _text(payload.get("body"), "body", MAX_BODY_CHARS)
    assignee = _name(payload.get("assignee"), "assignee")
    argv = ["kanban", "--board", _board(board), "create", "--json", "--created-by=phone"]
    if body:
        argv.append(f"--body={body}")
    if assignee:
        argv.append(f"--assignee={assignee}")
    priority = payload.get("priority")
    if priority is not None and priority != "":
        if isinstance(priority, bool) or not isinstance(priority, (int, str)):
            raise Rejected(400, "VALIDATION_ERROR", "priority must be an integer")
        try:
            value = int(priority)
        except ValueError:
            raise Rejected(400, "VALIDATION_ERROR", "priority must be an integer") from None
        if abs(value) > MAX_PRIORITY:
            raise Rejected(400, "VALIDATION_ERROR", "priority is out of range")
        argv.append(f"--priority={value}")
    parent = payload.get("parent")
    parents = parent if isinstance(parent, list) else ([] if parent in (None, "") else [parent])
    if len(parents) > MAX_PARENTS:
        raise Rejected(400, "VALIDATION_ERROR", f"at most {MAX_PARENTS} parents")
    for pid in parents:
        if not isinstance(pid, str):
            raise Rejected(400, "VALIDATION_ERROR", "parent must be a task id")
        argv.append(f"--parent={_task_id(pid)}")
    if payload.get("triage") is True:
        argv.append("--triage")
    return argv + ["--", title or ""]


# ── running the CLI ─────────────────────────────────────────────────────────

async def _exec(argv: list[str], *, home: Optional[Path], timeout: float = TIMEOUT_S) -> tuple[dict[str, Any], str]:
    """Run ``hermes <argv>`` (never a shell); return the phone's answer and the full output (for ``--json``)."""
    binary = cli_path()
    proc = await asyncio.create_subprocess_exec(
        binary, *argv,
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT, env=child_env(home),
    )
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout)
    except asyncio.TimeoutError:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        try:
            await proc.wait()
        except OSError:
            pass
        say = f"`hermes kanban` did not answer in {int(timeout)}s"
        return {"ok": False, "stdout_tail": say, "code": None, "timedOut": True}, ""
    text = out.decode("utf-8", "replace").strip()
    return ({"ok": proc.returncode == 0, "stdout_tail": text[-TAIL_CHARS:], "code": proc.returncode,
             "timedOut": False}, text)


async def run_cli(argv: list[str], *, home: Optional[Path] = None, timeout: float = TIMEOUT_S) -> dict[str, Any]:
    """``{ok, stdout_tail, code, timedOut}`` — ``ok`` is the CLI's exit status, the tail is its own words."""
    return (await _exec(argv, home=home, timeout=timeout))[0]


# ── the four actions ────────────────────────────────────────────────────────

async def add_comment(home: Optional[Path], board: str, task_id: str, payload: Any) -> dict[str, Any]:
    """``POST …/comment {body, requeue?}``. ``requeue`` (a running card only) also reclaims the worker."""
    if not isinstance(payload, dict):
        raise Rejected(400, "VALIDATION_ERROR", "a JSON object is expected")
    body = _text(payload.get("body"), "body", MAX_COMMENT_CHARS, required=True)
    requeue = payload.get("requeue") is True
    argv = comment_argv(board, task_id, body or "")
    status = await asyncio.to_thread(card_status, home, board, task_id)
    if requeue and status != "running":
        raise Rejected(409, "KANBAN_NOT_RUNNING", "only a running card can be requeued with a note")
    res = await run_cli(argv, home=home)
    if requeue and res["ok"]:
        # The note is already on the card; the reclaim releases the claim so the dispatcher reruns it.
        again = await run_cli(reclaim_argv(board, task_id, "requeued from the phone with a note"), home=home)
        res = {**again, "stdout_tail": (res["stdout_tail"] + "\n" + again["stdout_tail"]).strip()[-TAIL_CHARS:]}
    return {**res, "taskId": task_id, "board": board}


async def set_status(home: Optional[Path], board: str, task_id: str, payload: Any) -> dict[str, Any]:
    """``POST …/status {to, note?}`` — see :func:`status_argv` for the table."""
    if not isinstance(payload, dict):
        raise Rejected(400, "VALIDATION_ERROR", "a JSON object is expected")
    to = payload.get("to")
    if not isinstance(to, str) or not to.strip():
        raise Rejected(400, "VALIDATION_ERROR", "to is required")
    note = _text(payload.get("note"), "note", MAX_NOTE_CHARS)
    _board(board)
    _task_id(task_id)
    target = check_target(to)  # a locked/unknown target is refused before the board is even opened
    current = await asyncio.to_thread(card_status, home, board, task_id)
    argv = status_argv(board, task_id, current, target, note)
    res = await run_cli(argv, home=home)
    return {**res, "taskId": task_id, "board": board, "from": current, "to": target}


def _json_from(text: str) -> Any:
    """The JSON a ``--json`` command printed (stderr is merged into the same stream, so skip any prefix)."""
    for at in sorted(i for i in (text.find("{"), text.find("[")) if i >= 0):
        try:
            return json.JSONDecoder().raw_decode(text[at:])[0]
        except ValueError:
            continue
    return None


async def create_card(home: Optional[Path], board: str, payload: Any) -> dict[str, Any]:
    """``POST /v1/kanban/{board}/tasks {title, body?, assignee?, priority?, parent?, triage?}``."""
    argv = create_argv(board, payload)
    resolved = await asyncio.to_thread(phone_boards.resolve_board, home, board)
    if resolved is None:
        raise Rejected(404, "KANBAN_BOARD_NOT_FOUND", "no such kanban board on the PC")
    res, text = await _exec(argv, home=home)
    new_id = None
    if res["ok"]:
        parsed = _json_from(text)
        if isinstance(parsed, dict):
            new_id = str(parsed.get("id") or parsed.get("task_id") or "") or None
    return {**res, "taskId": new_id, "board": board}


async def assignees(home: Optional[Path], board: Optional[str] = None) -> dict[str, Any]:
    """``GET /v1/kanban/assignees`` — profiles a card can be given to (``hermes kanban assignees --json``)."""
    argv = ["kanban"]
    if board:
        argv += ["--board", _board(board)]
    argv += ["assignees", "--json"]
    res, text = await _exec(argv, home=home)
    items: list[dict[str, Any]] = []
    if res["ok"]:
        data = _json_from(text)
        if not isinstance(data, list):
            return {**res, "ok": False, "items": [], "stdout_tail": "unexpected answer from `hermes kanban assignees`"}
        for entry in data:
            if isinstance(entry, dict) and _NAME_RE.fullmatch(str(entry.get("name") or "")):
                counts = entry.get("counts")
                items.append({"name": str(entry["name"]), "onDisk": bool(entry.get("on_disk")),
                              "counts": counts if isinstance(counts, dict) else {}})
    return {"ok": res["ok"], "items": items, "stdout_tail": "" if res["ok"] else res["stdout_tail"],
            "code": res["code"], "timedOut": res["timedOut"]}
