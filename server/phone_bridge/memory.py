"""Memory on the phone: what Hermes already knows, searched from the brain vault.

The owner's long-term memory lives in the ``brain`` vault — markdown notes with YAML frontmatter
(``user/<id>.md`` for facts the owner stated, ``projects/<slug>/sessions/<agent>-<session>.md`` for
per-project session summaries). That vault is exactly what the agent reads: ``brain recall`` embeds
the query, searches Qdrant on node1 and returns ~1500 tokens of prose.

Why this module searches the files instead of calling ``brain recall``:

* **Shape.** The phone screen needs cards (title, date, project, the matching line), not a prose
  blob capped by a token budget; cutting recall's output back into cards loses the note boundaries.
* **Latency and dependencies.** A recall run spawns the CLI, needs the embedding service and the
  vector store on another machine, and takes seconds per query on the live PC. Reading the vault's
  notes takes milliseconds, so the screen can search as the owner types.
* **Read-only by construction.** A recall writes ``vault/usage.jsonl`` (decay accounting). The phone
  must not age the owner's memory just by looking at it, so this module only ever opens files for
  reading and logs neither queries nor note bodies.

Matching is deliberately stem-friendly: every query token must appear somewhere in the note
(case-insensitive, ``ё`` folded to ``е``), but as a *substring*, so ``перезап`` finds
``перезапустил`` — the same reason ``/v1/search`` also consults a trigram index. Hits come back
best-first and carry the matching line with ``<mark>…</mark>`` around every occurrence, the same
markup ``/v1/search`` uses, so the app renders both with one span helper.
"""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
from typing import Any, Iterable, Optional

MAX_LIMIT = 50
DEFAULT_LIMIT = 20
MAX_QUERY_CHARS = 200
MAX_NOTES = 20_000                 # a runaway vault must not stall the phone's one request
MAX_NOTE_BYTES = 512 * 1024        # per note; vault notes are summaries, not transcripts
SNIPPET_BEFORE = 70
SNIPPET_AFTER = 150
TITLE_CHARS = 120

MARK_START = "<mark>"
MARK_END = "</mark>"
ELLIPSIS = "…"

# Directories the vault keeps that are not the owner's current knowledge.
SKIP_DIRS = ("archive",)
# Only these trees hold notes; root-level SCHEMA.md / index.md / log.md are vault plumbing.
NOTE_ROOTS = ("user", "projects")


# ── where the notes live ────────────────────────────────────────────────────

def default_root() -> Path:
    """The vault brain itself would read: ``$BRAIN_HOME/vault``, else the XDG-style default."""
    override = (os.environ.get("PHONE_BRIDGE_MEMORY_ROOT") or "").strip()
    if override:
        return Path(os.path.expanduser(override))
    home = (os.environ.get("BRAIN_HOME") or "").strip()
    base = Path(os.path.expanduser(home)) if home else Path.home() / ".local" / "share" / "brain"
    return base / "vault"


# ── query language ──────────────────────────────────────────────────────────

def normalize_query(raw: Any) -> str:
    """Whitespace-collapsed, control-char-free, length-capped user input."""
    text = "".join(ch if ch.isprintable() else " " for ch in str(raw or ""))
    return " ".join(text.split())[:MAX_QUERY_CHARS].strip()


def tokens(query: str) -> list[str]:
    """Folded query tokens with edge punctuation trimmed; punctuation-only pieces drop out.

    Interior punctuation survives (``hermes_phone`` stays one token), while a typed comma or a
    bracket at the edge would otherwise be searched for literally and match nothing.
    """
    out = []
    for raw in fold(normalize_query(query)).split():
        token = raw.strip("".join(ch for ch in raw if not ch.isalnum()))
        if token and any(ch.isalnum() for ch in token):
            out.append(token)
    return out


def parse_limit(raw: Any, default: int = DEFAULT_LIMIT) -> int:
    """Query-string limit clamped to 1..MAX_LIMIT; raises ValueError for non-integers."""
    if raw is None or str(raw).strip() == "":
        return default
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        raise ValueError(f"limit must be an integer, got {raw!r}") from None
    return max(1, min(value, MAX_LIMIT))


def fold(text: str) -> str:
    """Lowercase with ``ё`` folded to ``е`` — one character for one character.

    The 1:1 property is load-bearing: snippets are sliced from the ORIGINAL text using offsets
    found in the folded copy. If a locale ever lowercases into two characters the alignment would
    break, so that case falls back to the unfolded text instead of mis-slicing the note.
    """
    low = text.lower()
    if len(low) != len(text):
        low = text
    return low.replace("ё", "е")


# ── notes ───────────────────────────────────────────────────────────────────

def parse_frontmatter(text: str) -> tuple[dict[str, str], str]:
    """Split a vault note into its frontmatter map and body, without a YAML dependency.

    Only the flat ``key: value`` lines these notes use are read (``id``, ``scope``, ``project``,
    ``date``, ``pinned``, …). Quoted scalars lose their quotes, ``null``/``~`` become empty, and an
    indented or commented line is ignored — everything the phone needs is a scalar.
    """
    if not text.startswith("---\n"):
        return {}, text
    end = text.find("\n---\n", 3)
    if end == -1:
        return {}, text
    meta: dict[str, str] = {}
    for line in text[4:end + 1].splitlines():
        if not line or line[0] in " \t#":
            continue
        key, sep, value = line.partition(":")
        if not sep or not key.strip():
            continue
        raw = value.strip()
        if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in "'\"":
            raw = raw[1:-1]
        if raw in ("null", "~", "None"):
            raw = ""
        meta[key.strip()] = raw
    return meta, text[end + 5:]


def derive_title(body: str, fallback: str) -> str:
    """The first real paragraph of the note — headings and bullet lists are not a title.

    Session notes start with ``# hermes session <id>`` followed by the summary paragraph; user
    notes are one sentence. A note that is only bullets falls back to its first bullet.
    """
    paragraph: list[str] = []
    bullet = ""
    for line in body.splitlines():
        stripped = line.strip()
        if not stripped:
            if paragraph:
                break          # end of the first paragraph
            continue
        if stripped.startswith("#"):
            continue
        if stripped.startswith(("-", "*")):
            if paragraph:
                break          # the paragraph is over; bullets that follow are detail
            bullet = bullet or stripped.lstrip("-* ").strip()
            continue
        paragraph.append(stripped)
    text = " ".join(paragraph) or bullet or fallback
    if len(text) <= TITLE_CHARS:
        return text
    cut = text[:TITLE_CHARS]
    space = cut.rfind(" ")
    return (cut[:space] if space > TITLE_CHARS // 2 else cut).rstrip(" ,;:—-") + ELLIPSIS


class Note:
    __slots__ = ("id", "scope", "project", "date", "pinned", "title", "body", "haystack")

    def __init__(self, *, note_id: str, scope: str, project: Optional[str], date: Optional[str],
                 pinned: bool, title: str, body: str) -> None:
        self.id = note_id
        self.scope = scope
        self.project = project
        self.date = date
        self.pinned = pinned
        self.title = title
        self.body = body
        # One folded haystack per note; the title counts twice so a note *about* the word ranks
        # above one that merely mentions it deep in a summary.
        self.haystack = fold(title) + "\n" + fold(body) + "\n" + fold(title)


def note_from_text(text: str, *, rel_parts: tuple[str, ...]) -> Optional[Note]:
    """Build a Note from a vault file's text, or None when it is not a vault note."""
    meta, body = parse_frontmatter(text)
    if not body.strip():
        return None
    note_id = meta.get("id") or (rel_parts[-1][:-3] if rel_parts else "")
    if not note_id:
        return None
    scope = meta.get("scope") or ("user" if rel_parts[:1] == ("user",) else "project")
    project = meta.get("project") or (rel_parts[1] if len(rel_parts) > 2 and rel_parts[0] == "projects" else "")
    return Note(note_id=note_id, scope=scope, project=project or None, date=meta.get("date") or None,
                pinned=meta.get("pinned", "").lower() in ("true", "1", "yes"),
                title=derive_title(body, note_id), body=body)


def iter_notes(root: Path) -> Iterable[Note]:
    """Every current note under ``user/`` and ``projects/``, skipping the archive and plumbing."""
    try:
        top = root.iterdir()
    except OSError:
        return
    seen = 0
    for folder in top:
        if folder.name not in NOTE_ROOTS or not folder.is_dir():
            continue
        for path in folder.rglob("*.md"):
            rel = path.relative_to(root).parts
            if any(part in SKIP_DIRS for part in rel):
                continue
            if seen >= MAX_NOTES:
                return
            try:
                if path.stat().st_size > MAX_NOTE_BYTES:
                    continue
                text = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            note = note_from_text(text, rel_parts=rel)
            if note is None:
                continue
            seen += 1
            yield note


# ── matching ────────────────────────────────────────────────────────────────

def _score(note: Note, tokens: list[str]) -> int:
    """Sum of capped occurrence counts, or 0 when any token is missing (tokens AND together)."""
    total = 0
    for token in tokens:
        count = note.haystack.count(token)
        if count == 0:
            if not (note.project and token in fold(note.project)):
                return 0
            total += 1                 # the project name is part of what the note is about
            continue
        total += min(count, 5)
    return total + (1 if note.pinned else 0)


def _marks(text: str, tokens: list[str], start: int, end: int) -> str:
    """Wrap every token occurrence inside ``text[start:end]`` in ``<mark>`` (merged, balanced)."""
    low = fold(text)
    ranges: list[tuple[int, int]] = []
    for token in tokens:
        at = low.find(token, start)
        while at != -1 and at < end:
            ranges.append((at, min(at + len(token), end)))
            at = low.find(token, at + 1)
    if not ranges:
        return text[start:end]
    ranges.sort()
    merged: list[list[int]] = []
    for s, e in ranges:
        if merged and s <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    out, cursor = [], start
    for s, e in merged:
        if s > cursor:
            out.append(text[cursor:s])
        out.append(MARK_START + text[s:e] + MARK_END)
        cursor = e
    if cursor < end:
        out.append(text[cursor:end])
    return "".join(out)


def snippet(note: Note, tokens: list[str]) -> str:
    """The line around the first match with the query marked; the note's opening otherwise."""
    low = fold(note.body)
    first = -1
    for token in tokens:
        at = low.find(token)
        if at != -1 and (first == -1 or at < first):
            first = at
    if first == -1:                      # matched on the title only
        return note.body.strip().replace("\n", " ")[:SNIPPET_BEFORE + SNIPPET_AFTER]
    start = max(0, first - SNIPPET_BEFORE)
    end = min(len(note.body), first + SNIPPET_AFTER)
    while start > 0 and not note.body[start - 1].isspace():
        start -= 1
    while end < len(note.body) and not note.body[end].isspace():
        end += 1
    return (ELLIPSIS if start > 0 else "") + _marks(note.body, tokens, start, end) + (
        ELLIPSIS if end < len(note.body) else "")


# ── the page the route serves ───────────────────────────────────────────────

def search(root: Path | str | None, query: str, limit: int = DEFAULT_LIMIT,
           project: Optional[str] = None) -> dict[str, Any]:
    """Search the vault: ``{"items": [...], "available": bool}``, best match first.

    ``available`` is False when there is no vault at all (brain is not installed or never ran),
    which is a different fact from "nothing matches" and lets the screen say so. Items carry the
    note id, its scope/project/date and a marked snippet — everything a card renders.
    """
    base = Path(root) if root is not None else default_root()
    if not base.is_dir():
        return {"items": [], "available": False}
    wanted = tokens(query)
    if not wanted:
        return {"items": [], "available": True}
    scored: list[tuple[int, Note]] = []
    for note in iter_notes(base):
        if project and note.project != project:
            continue
        score = _score(note, wanted)
        if score:
            scored.append((score, note))
    scored.sort(key=lambda pair: (-pair[0], _date_key(pair[1]), pair[1].id))
    items = []
    for score, note in scored[:max(1, int(limit))]:
        items.append({
            "id": note.id,
            "scope": note.scope,
            "project": note.project,
            "date": note.date,
            "title": note.title,
            "snippet": snippet(note, wanted),
            "pinned": note.pinned,
            "score": score,
        })
    return {"items": items, "available": True}


USER_NOTE_CHARS = 1200             # per note in the phone's cache: facts, not transcripts
USER_MAX_LIMIT = 100


def user_notes(root: Path | str | None, limit: int = 40) -> dict[str, Any]:
    """What the phone's own Mate reads at the start of a talk: the owner's ``user/*.md`` facts.

    ``{"items": [{id, title, date, pinned, text}], "rev": str, "available": bool}``, pinned first, then newest.
    ``text`` is the note body cut to ``USER_NOTE_CHARS``. ``rev`` is a short digest of what is in the list, so
    the phone can tell "same cache as before" without comparing bodies. Read-only like ``search``: the vault's
    ``usage.jsonl`` is never touched.
    """
    base = Path(root) if root is not None else default_root()
    if not base.is_dir():
        return {"items": [], "rev": "", "available": False}
    wanted = max(1, min(int(limit), USER_MAX_LIMIT))
    notes = [n for n in iter_notes(base) if n.scope == "user"]
    notes.sort(key=lambda n: (not n.pinned, _date_key(n), n.id))
    items: list[dict[str, Any]] = []
    digest = hashlib.sha1()
    for n in notes[:wanted]:
        text = n.body.strip()
        if len(text) > USER_NOTE_CHARS:
            text = text[:USER_NOTE_CHARS].rstrip() + ELLIPSIS
        items.append({"id": n.id, "title": n.title, "date": n.date, "pinned": n.pinned, "text": text})
        digest.update(f"{n.id}\0{n.date}\0{len(text)}\0{text[-20:]}\n".encode("utf-8", "replace"))
    return {"items": items, "rev": digest.hexdigest()[:12], "available": True}


def _date_key(note: Note) -> int:
    """Newest first inside equal scores; notes without a date sort last, not first.

    Dates are ``YYYY-MM-DD``, so dropping the separators gives a sortable integer that the
    caller negates; anything unparsable is treated as "no date".
    """
    if not note.date:
        return 0
    digits = note.date.replace("-", "")
    return -int(digits) if digits.isdigit() else 0


def display_name(slug: Optional[str]) -> Optional[str]:
    """``hermes_phone`` -> ``Hermes Phone``: the card label when no Hermes project matches."""
    if not slug:
        return None
    words = [w for w in str(slug).replace("-", " ").replace("_", " ").split() if w]
    if not words:
        return None
    return " ".join(w if w.isupper() else w[:1].upper() + w[1:] for w in words)
