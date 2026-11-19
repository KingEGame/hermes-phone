"""Read-only git view of a project folder: what changed on the PC, for the phone.

The bridge is a reader here and nothing else: only ``status``, ``diff``, ``ls-files``,
``rev-parse`` and ``rev-list`` are run, always with ``GIT_OPTIONAL_LOCKS=0`` so git does not even
refresh the index's stat cache. There is no add / commit / checkout / stash path in this module.

Every path the phone names goes through ``realpath`` and must stay inside the project folder — the
same rule ``/v1/artifact`` follows — so a request can never read a file outside it. Commands run
with ``--relative`` and a ``.`` pathspec, which keeps a project that lives in a subdirectory of a
bigger repository to its own files.

The unified diff is capped at :data:`MAX_DIFF_BYTES` (truncated, flagged) and the file list at
:data:`MAX_FILES`; a git call that does not answer inside :data:`GIT_TIMEOUT_S` becomes a 504.
"""

from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path
from typing import Any, Optional

try:                                   # the refusal type the routes already answer with
    from .artifacts import Rejected
except ImportError:                    # loaded as a top-level module (tests)
    from artifacts import Rejected    # type: ignore[no-redef]

MAX_DIFF_BYTES = 200 * 1024
MAX_FILES = 500
GIT_TIMEOUT_S = 10.0

# Variables that would point git at another repository than the folder we pass with -C.
_POISON = ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
           "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE")

_SUMMARY = re.compile(r"^\s*\d+ files? changed")
_STAT_ROW = re.compile(r"^(\d+)\s*(.*)$")


def _git(cwd: Path, *args: str) -> subprocess.CompletedProcess:
    """Run one read-only git command inside ``cwd`` (never raises on a non-zero exit)."""
    env = {k: v for k, v in os.environ.items() if k not in _POISON}
    env.update({"GIT_OPTIONAL_LOCKS": "0", "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C.UTF-8"})
    cmd = ["git", "-c", "core.quotepath=false", "-C", str(cwd), *args]
    try:
        return subprocess.run(cmd, capture_output=True, timeout=GIT_TIMEOUT_S, env=env)
    except subprocess.TimeoutExpired:
        raise Rejected(504, "TIMEOUT", f"git did not answer in {int(GIT_TIMEOUT_S)}s — try again") from None
    except FileNotFoundError:
        raise Rejected(503, "GIT_MISSING", "git is not installed on this PC") from None
    except OSError as e:
        raise Rejected(500, "GIT_FAILED", f"could not run git: {e}") from None


def _first_error(res: subprocess.CompletedProcess) -> str:
    text = (res.stderr or res.stdout or b"").decode("utf-8", "replace").strip()
    return text.splitlines()[0][:200] if text else f"git exited with {res.returncode}"


def _toplevel(root: Path) -> Optional[Path]:
    """The repository's root, or ``None`` when the folder is not inside a work tree."""
    res = _git(root, "rev-parse", "--show-toplevel")
    if res.returncode != 0:
        return None
    raw = res.stdout.decode("utf-8", "replace").strip()
    return Path(os.path.realpath(raw)) if raw else None


def _show_prefix(root: Path) -> str:
    """``sub/dir/`` when the project folder sits inside the repository, ``""`` for its root."""
    res = _git(root, "rev-parse", "--show-prefix")
    if res.returncode != 0:
        return ""
    return res.stdout.decode("utf-8", "replace").strip()


# ── parsing (pure, unit-tested) ──────────────────────────────────────────────

def _status_letter(code: str) -> str:
    """Porcelain ``XY`` -> the single letter the phone's chip shows (M/A/D/R/C/U)."""
    if code == "??":
        return "A"
    if code in ("DD", "AU", "UD", "UA", "DU", "AA", "UU"):
        return "U"
    for ch in "DRCAM":           # a file that is gone reads as deleted, then the rest
        if ch in code:
            return ch
    return "M"


def parse_status_z(raw: bytes) -> list[dict[str, Any]]:
    """``git status --porcelain=v1 -z`` -> rows (a rename's old path rides on its own record)."""
    parts = [p for p in raw.decode("utf-8", "replace").split("\0") if p]
    items: list[dict[str, Any]] = []
    i = 0
    while i < len(parts):
        rec = parts[i]
        i += 1
        if len(rec) < 4 or rec[2] != " ":
            continue
        code, path = rec[:2], rec[3:]
        old = None
        if code[0] in "RC" and i < len(parts):      # -z order: <new path> NUL <old path>
            old = parts[i]
            i += 1
        items.append({"path": path, "status": _status_letter(code),
                      "staged": code[0] not in " ?", "untracked": code == "??", "old": old})
    return items


def parse_diff_stat(text: str) -> list[dict[str, Any]]:
    """``git diff --stat`` -> one row per file.

    ``changes`` is git's own change count; ``bar`` is its ``++--`` drawing (scaled by git, so it is
    a shape, not an exact count). The trailing "N files changed" line is not a file.
    """
    out: list[dict[str, Any]] = []
    for line in text.splitlines():
        if not line.strip() or _SUMMARY.match(line):
            continue
        left, sep, right = line.rpartition(" | ")
        if not sep:
            continue
        path = left.strip()
        if not path:
            continue
        right = right.strip()
        if right.startswith("Bin") or right.startswith("-"):   # "Bin 0 -> 42 bytes"
            out.append({"path": path, "changes": 0, "bar": "", "binary": True})
            continue
        m = _STAT_ROW.match(right)
        if not m:
            continue
        out.append({"path": path, "changes": int(m.group(1)), "bar": m.group(2).strip(),
                    "binary": False})
    return out


def scope(items: list[dict[str, Any]], prefix: str) -> list[dict[str, Any]]:
    """Keep only rows inside ``prefix`` (``git rev-parse --show-prefix``) and strip it."""
    pre = prefix.rstrip("/")
    if not pre:
        return items
    out: list[dict[str, Any]] = []
    for it in items:
        path = it["path"]
        if not path.startswith(pre + "/"):
            continue
        row = dict(it)
        row["path"] = path[len(pre) + 1:]
        old = row.get("old")
        row["old"] = old[len(pre) + 1:] if isinstance(old, str) and old.startswith(pre + "/") else None
        out.append(row)
    return out


def _counts(files: list[dict[str, Any]]) -> dict[str, int]:
    counts = {"modified": 0, "added": 0, "deleted": 0, "renamed": 0, "untracked": 0}
    for f in files:
        if f.get("untracked"):          # a new file the PC never added is its own number
            counts["untracked"] += 1
            continue
        key = {"M": "modified", "A": "added", "D": "deleted", "R": "renamed", "C": "renamed",
               "U": "modified"}.get(f["status"], "modified")
        counts[key] += 1
    return counts


# ── path policy ─────────────────────────────────────────────────────────────

def _resolve_inside(root: Path, raw: str) -> Path:
    """A phone-supplied path, realpath'ed and proven to sit inside ``root`` (403 otherwise)."""
    text = str(raw or "").strip()
    if not text:
        raise Rejected(400, "VALIDATION_ERROR", "path is empty")
    if any(ch in text for ch in "\n\r\0"):
        raise Rejected(400, "BAD_PATH", "unusable path")
    if not text.startswith(("/", "~")):      # project-relative, like a `git diff` path
        text = str(root / text)
    try:
        target = Path(os.path.realpath(os.path.expanduser(text)))
    except (OSError, ValueError):
        raise Rejected(400, "BAD_PATH", "unusable path") from None
    if target != root and root not in target.parents:
        raise Rejected(403, "FORBIDDEN", "path is outside the project folder")
    return target


# ── views ───────────────────────────────────────────────────────────────────

def status(root_folder: str) -> dict[str, Any]:
    """Branch/head, ahead/behind and every uncommitted file of the project folder."""
    root = Path(os.path.realpath(os.path.expanduser(str(root_folder))))
    if _toplevel(root) is None:
        return {"repo": False, "branch": None, "head": None, "ahead": None, "behind": None,
                "files": [], "counts": _counts([]), "clean": True, "truncated": False}
    prefix = _show_prefix(root)
    res = _git(root, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ".")
    if res.returncode != 0:
        raise Rejected(500, "GIT_FAILED", _first_error(res))
    files = scope(parse_status_z(res.stdout), prefix)
    files.sort(key=lambda f: f["path"].lower())
    truncated = len(files) > MAX_FILES
    files = files[:MAX_FILES]
    branch, head, ahead, behind = _head(root)
    return {"repo": True, "branch": branch, "head": head, "ahead": ahead, "behind": behind,
            "files": files, "counts": _counts(files), "clean": not files, "truncated": truncated}


def _head(root: Path) -> tuple[Optional[str], Optional[str], Optional[int], Optional[int]]:
    head = None
    res = _git(root, "rev-parse", "--short", "HEAD")
    if res.returncode == 0:
        head = res.stdout.decode("utf-8", "replace").strip() or None
    branch = None
    res = _git(root, "rev-parse", "--abbrev-ref", "HEAD")
    if res.returncode == 0:
        name = res.stdout.decode("utf-8", "replace").strip()
        branch = name if name and name != "HEAD" else None      # detached: the sha says it
    ahead = behind = None
    up = _git(root, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}")
    if up.returncode == 0 and up.stdout.strip():
        cnt = _git(root, "rev-list", "--left-right", "--count", "@{upstream}...HEAD")
        if cnt.returncode == 0:
            parts = cnt.stdout.decode("utf-8", "replace").split()
            if len(parts) == 2 and all(p.isdigit() for p in parts):
                behind, ahead = int(parts[0]), int(parts[1])
    return branch, head, ahead, behind


def diff(root_folder: str, raw_path: Optional[str] = None) -> dict[str, Any]:
    """The unified diff of everything uncommitted (or of one file), plus its ``--stat`` rows.

    An untracked file has nothing to compare against, so it is diffed with ``--no-index`` against
    ``/dev/null`` — which is why git's exit code 1 means "there are differences", not an error.
    """
    root = Path(os.path.realpath(os.path.expanduser(str(root_folder))))
    if _toplevel(root) is None:
        raise Rejected(409, "NOT_A_REPO", "the project folder is not a git repository")
    rel = None
    if raw_path and str(raw_path).strip():
        target = _resolve_inside(root, raw_path)
        if target != root:
            rel = os.path.relpath(target, root).replace(os.sep, "/")

    spec = ["--", rel] if rel else ["--", "."]
    no_index = False
    if rel:
        tracked = _git(root, "ls-files", "--error-unmatch", "--", rel)
        no_index = tracked.returncode != 0 and (root / rel).exists()
        if no_index:                     # no baseline in the index: compare against /dev/null
            spec = ["--", "/dev/null", rel]
    has_head = _git(root, "rev-parse", "--verify", "HEAD").returncode == 0
    base = ["diff", "--no-index"] if no_index else (["diff", "HEAD"] if has_head else ["diff"])

    stat_res = _git(root, *base, "--stat", "--relative", *spec)
    diff_res = _git(root, *base, "-U3", "--relative", *spec)
    ok_codes = (0, 1) if no_index else (0,)
    if stat_res.returncode not in ok_codes:
        raise Rejected(500, "GIT_FAILED", _first_error(stat_res))
    if diff_res.returncode not in ok_codes:
        raise Rejected(500, "GIT_FAILED", _first_error(diff_res))

    raw = diff_res.stdout
    truncated = len(raw) > MAX_DIFF_BYTES
    body = raw[:MAX_DIFF_BYTES] if truncated else raw
    text = body.decode("utf-8", "replace")
    if truncated:                       # never end the sheet on half a line
        text = text.rsplit("\n", 1)[0] + "\n"
    return {"path": rel, "stat": parse_diff_stat(stat_res.stdout.decode("utf-8", "replace")),
            "diff": text, "truncated": truncated, "bytes": len(raw)}
