"""Cron (automation): read the PC's scheduled jobs, and control them through the gateway's own CLI.

``GET /v1/cron`` is a read-only projection of ``<hermes home>/cron/jobs.json`` — the file the
gateway's scheduler owns. ``POST /v1/cron/{id}/{action}`` (``pause`` | ``resume`` | ``run``) runs
``hermes cron <action> <id>`` on the PC and reports what the CLI said.

Why the bridge never writes ``jobs.json`` itself
------------------------------------------------
The scheduler lives in the gateway process and treats that file as *its* state:

* it keeps the whole job list in memory and rewrites the file wholesale on every tick, change and
  shutdown — a hand-written edit is silently clobbered, so a "paused" job would start firing again
  on the next scheduler write;
* ``next_run_at`` is recomputed from the schedule, the timezone and the job's own grace/catch-up
  rules, and ``state`` / ``paused_at`` / ``repeat.completed`` are stamped together — writing one
  field by hand leaves the rest describing a different job;
* the durable run ledger in ``cron/executions.db`` is updated in the same breath, so a hand edit
  makes the two stores disagree about what ran and what is still owed.

So the phone goes through exactly the door a human uses. The CLI validates the id, refuses a
run-now it cannot claim, recomputes the times and lets the running scheduler pick the change up,
which is the same rule the bridge already follows for ``/model`` (it replays the gateway's own
slash command instead of touching session rows).
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
from pathlib import Path
from typing import Any, Optional

ACTIONS = ("pause", "resume", "run")
# The fields the phone renders. Everything else in jobs.json (prompts, origin, delivery plumbing)
# stays on the PC: the automation screen is a control panel, not a prompt viewer.
JOB_FIELDS = ("id", "name", "schedule_display", "schedule", "next_run_at", "enabled", "paused_at",
              "last_run_at", "last_status", "repeat", "script", "no_agent")
TIMEOUT_S = 20.0
TAIL_CHARS = 2000
# A job id is a scheduler key, never a shell word: the CLI is exec'd (no shell) and this pattern
# keeps a leading dash (which argparse would read as a flag) out of the argv.
_JOB_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")


class Rejected(Exception):
    """A refusal with the HTTP status the route answers with."""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def hermes_home(home: Optional[Path] = None) -> Path:
    """The gateway's own home — the db_path/sessions/cron store all live under it."""
    if home is not None:
        return Path(os.path.expanduser(str(home)))
    raw = os.environ.get("HERMES_HOME", "").strip() or "~/.hermes"
    return Path(os.path.expanduser(os.path.expandvars(raw)))


def jobs_path(home: Optional[Path] = None) -> Path:
    """Where the scheduler keeps its jobs (tests point ``PHONE_BRIDGE_CRON_PATH`` at a fixture)."""
    override = os.environ.get("PHONE_BRIDGE_CRON_PATH", "").strip()
    if override:
        return Path(os.path.realpath(os.path.expanduser(override)))
    return hermes_home(home) / "cron" / "jobs.json"


def _iso(value: Any) -> Optional[str]:
    """Stamps pass through as the scheduler wrote them (ISO-8601 with offset) — no re-parsing."""
    text = str(value or "").strip()
    return text or None


def _repeat(value: Any) -> Optional[dict[str, Any]]:
    """``{"times": null|int, "completed": int}``; older/foreign shapes degrade instead of crashing."""
    if isinstance(value, dict):
        times = value.get("times")
        try:
            times = None if times is None else int(times)
        except (TypeError, ValueError):
            times = None
        try:
            completed = int(value.get("completed") or 0)
        except (TypeError, ValueError):
            completed = 0
        return {"times": times, "completed": completed}
    if isinstance(value, (int, float, str)):
        try:
            return {"times": int(value), "completed": 0}
        except (TypeError, ValueError):
            return None
    return None


def normalize(job: dict[str, Any]) -> dict[str, Any]:
    """One job row, restricted to :data:`JOB_FIELDS` (a missing name falls back to the id)."""
    sched = job.get("schedule")
    if isinstance(sched, dict):
        schedule: Optional[dict[str, Any]] = {k: sched[k] for k in ("kind", "expr", "display") if k in sched}
    elif sched:
        schedule = {"expr": str(sched)}
    else:
        schedule = None
    display = str(job.get("schedule_display") or "").strip()
    if not display:
        display = str((schedule or {}).get("display") or (schedule or {}).get("expr") or "").strip()
    jid = str(job.get("id") or "").strip()
    return {
        "id": jid,
        "name": str(job.get("name") or "").strip() or jid,
        "schedule_display": display,
        "schedule": schedule,
        "next_run_at": _iso(job.get("next_run_at")),
        "enabled": bool(job.get("enabled", True)),
        "paused_at": _iso(job.get("paused_at")),
        "last_run_at": _iso(job.get("last_run_at")),
        "last_status": _iso(job.get("last_status")),
        "repeat": _repeat(job.get("repeat")),
        "script": _iso(job.get("script")),
        "no_agent": bool(job.get("no_agent")),
    }


def parse(text: str) -> list[dict[str, Any]]:
    """Jobs from the scheduler's JSON. A file that is not a job list is a hard error, not ``[]``."""
    try:
        data = json.loads(text)
    except ValueError:
        raise Rejected(503, "CRON_FILE_BAD", "the PC's cron jobs file is not valid JSON") from None
    jobs = data.get("jobs") if isinstance(data, dict) else data
    if not isinstance(jobs, list):
        raise Rejected(503, "CRON_FILE_BAD", "the PC's cron jobs file has no job list")
    return [normalize(j) for j in jobs if isinstance(j, dict) and str(j.get("id") or "").strip()]


def read_jobs(home: Optional[Path] = None) -> list[dict[str, Any]]:
    """Every scheduled job, read-only. No file yet = no jobs (a fresh PC is not an error)."""
    path = jobs_path(home)
    try:
        text = path.read_text("utf-8")
    except FileNotFoundError:
        return []
    except OSError as e:
        raise Rejected(503, "CRON_UNAVAILABLE", f"cannot read {path.name} on the PC: {e}") from None
    return parse(text)


def valid_job_id(job_id: str) -> bool:
    return bool(_JOB_ID_RE.fullmatch(job_id or ""))


def cli_path() -> str:
    """The gateway CLI to shell out to: override → PATH → the install this PC actually uses."""
    candidates = [os.environ.get("PHONE_BRIDGE_HERMES_BIN", "").strip(), shutil.which("hermes") or "",
                  str(Path.home() / ".hermes" / "hermes-agent" / ".hermes" / "bin" / "hermes")]
    for cand in candidates:
        if cand and Path(cand).is_file() and os.access(cand, os.X_OK):
            return cand
    raise Rejected(503, "CRON_CLI_MISSING", "the hermes CLI was not found on the PC")


async def run_action(action: str, job_id: str, *, home: Optional[Path] = None,
                     timeout: float = TIMEOUT_S) -> dict[str, Any]:
    """Run ``hermes cron <action> <id>`` and return ``{ok, stdout_tail, code, timedOut}``.

    ``ok`` is the CLI's exit code — the CLI already answers "no such job" / "cannot run a paused
    job" on stdout with a non-zero status, and that sentence is what the phone shows.
    """
    action = (action or "").strip().lower()
    job_id = (job_id or "").strip()
    if action not in ACTIONS:
        raise Rejected(400, "VALIDATION_ERROR", f"action must be one of {', '.join(ACTIONS)}")
    if not valid_job_id(job_id):
        raise Rejected(400, "VALIDATION_ERROR", "job id looks wrong")
    binary = cli_path()
    env = dict(os.environ)
    # The child must act on the SAME profile this bridge serves — a sticky active profile in the
    # operator's shell must not redirect a phone tap to another cron store.
    env["HERMES_HOME"] = str(hermes_home(home))
    proc = await asyncio.create_subprocess_exec(
        binary, "cron", action, job_id,
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT, env=env,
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
        return {"ok": False, "stdout_tail": f"`hermes cron {action} {job_id}` did not answer in {int(timeout)}s",
                "code": None, "timedOut": True}
    tail = out.decode("utf-8", "replace").strip()[-TAIL_CHARS:]
    return {"ok": proc.returncode == 0, "stdout_tail": tail, "code": proc.returncode, "timedOut": False}
