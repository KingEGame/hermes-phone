"""Memory graph for the phone: the brain vault as a Supermemory-style graph.

The «Память → Граф» screen renders ``@supermemory/memory-graph`` inside a WebView, so this module
speaks the shape that package eats without adapters (``GraphApiDocument[]`` from its
``src/api-types.ts``): documents with nested ``memories`` whose ``memoryRelations`` map
``<other memory id> -> updates|extends|derives``. The package derives the document→memory line from
the nesting itself (it draws it in the "derives" colour), so ``derives`` never appears inside
``memoryRelations``; ``stats.edges.derives`` counts those document→memory lines.

Vault → graph mapping (the one place that owns it; ``memgraph_test.py`` pins it):

* a note (session summary or owner fact)  → a document, ``id = note:<note id>``;
* an entity the note names                → a memory of that document (hexagon),
  ``id = ent:<folded name>@note:<note id>``;
* the same entity in other notes          → ``extends`` chain by date (newer → older) inside a project,
  plus ONE bridge per pair of projects (``_chain_shared_entities``) — that stitches the projects into ONE
  graph without hub entities drawing a line per note across the screen. Only entities in ≥ ``minShared``
  notes become memories;
* ``links[]`` ``replaces`` / ``supersedes`` (and a claim's ``corrected_to``) → ``updates`` new → old,
  old one ``isLatest: false`` (struck through);
* any other ``links[]`` rel between two entities of one note → ``extends`` (rel names ride along in
  ``sourceMetadata.rels`` for the popover);
* a note under ``archive/``               → its memories ``isForgotten: true`` (red X).

Read-only by construction (files are only ever opened for reading, nothing is logged or written),
no ``brain recall``. The vault has no YAML library in the gateway venv, so the frontmatter is read
by the small block-YAML subset parser below (validated against PyYAML on the real vault when this
was written; a note it cannot parse still becomes a document through the flat parser of
``memory.py``, just without entities).

Cost: notes are cached per file by ``(mtime_ns, size)`` and the rendered graph per vault version and
parameters, so a repeat request on an unchanged vault is a directory stat pass plus a dict lookup.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

try:                      # loaded as ``phone_bridge.memgraph`` (plugin / unittest -m)
    from . import memory as phone_memory
except ImportError:       # loaded as a plain module (python3 server/phone_bridge/memgraph_test.py)
    import memory as phone_memory  # type: ignore[no-redef]

# ── limits ──────────────────────────────────────────────────────────────────

MAX_DOCS = 3000                       # hard cap on documents in one answer
DEFAULT_MIN_SHARED = 2                # an entity must occur in ≥N notes to become a memory
MAX_MIN_SHARED = 1000
MAX_RESPONSE_BYTES = 8 * 1024 * 1024  # over this the oldest documents are cut and ``truncated`` set
MAX_NOTES = phone_memory.MAX_NOTES
MAX_NOTE_BYTES = phone_memory.MAX_NOTE_BYTES
MAX_BODY_BYTES = 200 * 1024           # /v1/memory/note body
MAX_SUMMARY_CHARS = 600
MAX_CONTENT_CHARS = 240
MAX_RELS_PER_MEMORY = 10
MAX_NOTE_LIST = 400                   # claims / entities / links echoed by /v1/memory/note
MAX_ID_CHARS = 300
GRAPH_CACHE_ENTRIES = 8

NOTE_ROOTS = phone_memory.NOTE_ROOTS  # ("user", "projects")
ARCHIVE_DIR = "archive"

REPLACE_RELS = {"replaces", "supersedes"}          # from → to : from is the newer one
REPLACED_BY_RELS = {"replaced_by", "superseded_by"}  # from → to : to is the newer one
KNOWN_AGENT_TYPES = {"claude", "cursor", "codex"}   # everything else (hermes, conversation, …) → hermes

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


# ── block-YAML subset (frontmatter) ─────────────────────────────────────────

class YamlError(ValueError):
    """The frontmatter uses YAML this subset parser does not read."""


_KEY_RE = re.compile(
    r"""^(?P<key>"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s:#'"\[\]{},&*!|>%@`\-][^:]*?|-[^\s:][^:]*?)"""
    r"""\s*:(?:\s+(?P<rest>.*))?$""")
_INT_RE = re.compile(r"^[-+]?(?:0|[1-9]\d*)$")      # "0099" stays text (an alias, not a number)
_FLOAT_RE = re.compile(r"^[-+]?(?:\d+\.\d*|\.\d+)(?:[eE][-+]?\d+)?$")
_ESCAPES = {"n": "\n", "t": "\t", "r": "\r", "0": "\0", "\\": "\\", '"': '"', "/": "/", " ": " ",
            "a": "\a", "b": "\b", "e": "\x1b", "f": "\f", "v": "\v", "N": "\x85", "_": "\xa0"}


def _unquote_single(text: str) -> str:
    out, i = [], 1
    while i < len(text):
        ch = text[i]
        if ch == "'":
            if text[i + 1:i + 2] == "'":
                out.append("'")
                i += 2
                continue
            return "".join(out)
        out.append(ch)
        i += 1
    raise YamlError("unterminated single-quoted scalar")


def _unquote_double(text: str) -> str:
    out, i = [], 1
    while i < len(text):
        ch = text[i]
        if ch == '"':
            return "".join(out)
        if ch == "\\" and i + 1 < len(text):
            nxt = text[i + 1]
            if nxt in "xuU":
                width = {"x": 2, "u": 4, "U": 8}[nxt]
                digits = text[i + 2:i + 2 + width]
                try:
                    out.append(chr(int(digits, 16)))
                except (ValueError, OverflowError):
                    raise YamlError("bad escape in double-quoted scalar") from None
                i += 2 + width
                continue
            out.append(_ESCAPES.get(nxt, nxt))
            i += 2
            continue
        out.append(ch)
        i += 1
    raise YamlError("unterminated double-quoted scalar")


def _split_flow(text: str) -> list[str]:
    """Split the inside of a flow collection on top-level commas (quotes and brackets respected)."""
    parts, depth, quote, cur, i = [], 0, "", [], 0
    while i < len(text):
        ch = text[i]
        if quote:
            cur.append(ch)
            if quote == '"' and ch == "\\" and i + 1 < len(text):
                cur.append(text[i + 1])
                i += 1
            elif ch == quote:
                quote = ""
        elif ch in "'\"":
            quote = ch
            cur.append(ch)
        elif ch in "[{":
            depth += 1
            cur.append(ch)
        elif ch in "]}":
            depth -= 1
            cur.append(ch)
        elif ch == "," and depth == 0:
            parts.append("".join(cur).strip())
            cur = []
        else:
            cur.append(ch)
        i += 1
    tail = "".join(cur).strip()
    if tail:
        parts.append(tail)
    return parts


def _scalar(text: str) -> Any:
    text = text.strip()
    if not text:
        return None
    first = text[0]
    if first == "'":
        return _unquote_single(text)
    if first == '"':
        return _unquote_double(text)
    if first == "[":
        if not text.endswith("]"):
            raise YamlError("unterminated flow sequence")
        return [_scalar(p) for p in _split_flow(text[1:-1])]
    if first == "{":
        if not text.endswith("}"):
            raise YamlError("unterminated flow mapping")
        out: dict[str, Any] = {}
        for part in _split_flow(text[1:-1]):
            key, sep, value = part.partition(":")
            if not sep:
                raise YamlError("bad flow mapping entry")
            out[str(_scalar(key))] = _scalar(value)
        return out
    plain = re.sub(r"\s+#.*$", "", text)
    if plain in ("null", "Null", "NULL", "~"):
        return None
    if plain in ("true", "True", "TRUE"):
        return True
    if plain in ("false", "False", "FALSE"):
        return False
    if _INT_RE.match(plain):
        return int(plain)
    if _FLOAT_RE.match(plain):
        return float(plain)
    return plain


class _Yaml:
    """Indentation parser for the block YAML that ``yaml.safe_dump`` writes into vault notes."""

    def __init__(self, text: str, skip: frozenset[str] = frozenset()) -> None:
        self.lines = text.split("\n")
        self.i = 0
        self.skip = skip                 # top-level keys whose (possibly huge) value is not needed

    def peek(self) -> Optional[tuple[int, str]]:
        while self.i < len(self.lines):
            raw = self.lines[self.i]
            stripped = raw.strip()
            if not stripped or stripped.startswith("#"):
                self.i += 1
                continue
            body = raw.lstrip(" ")
            return len(raw) - len(body), body
        return None

    @staticmethod
    def _is_item(content: str) -> bool:
        return content == "-" or content.startswith("- ")

    def parse(self) -> Any:
        p = self.peek()
        if p is None:
            return {}
        node = self.node(p[0])
        if self.peek() is not None:
            raise YamlError("unexpected content after the document")
        return node

    def node(self, indent: int) -> Any:
        p = self.peek()
        if p is None or p[0] < indent:
            return None
        return self.seq(p[0]) if self._is_item(p[1]) else self.mapping(p[0])

    def mapping(self, indent: int) -> dict[str, Any]:
        out: dict[str, Any] = {}
        while True:
            p = self.peek()
            if p is None or p[0] < indent or (p[0] == indent and self._is_item(p[1])):
                break
            if p[0] > indent:
                raise YamlError("unexpected indentation")
            m = _KEY_RE.match(p[1])
            if not m:
                raise YamlError("not a mapping entry")
            key = m.group("key")
            if key[:1] in "'\"":
                key = _scalar(key)
            self.i += 1
            if indent == 0 and key in self.skip:
                self.skip_block()
                out[str(key)] = None
                continue
            out[str(key)] = self.value(indent, (m.group("rest") or "").strip())
        return out

    def skip_block(self) -> None:
        """Step over the value of a skipped top-level key (indented lines and column-0 list items)."""
        while self.i < len(self.lines):
            raw = self.lines[self.i]
            if raw and raw[0] not in " \t#-":
                break
            if raw[:1] == "-" and raw != "-" and raw[1:2] != " ":
                break                                  # "-foo: x" is a key, not a list item
            self.i += 1

    def seq(self, indent: int) -> list[Any]:
        out: list[Any] = []
        while True:
            p = self.peek()
            if p is None or p[0] != indent or not self._is_item(p[1]):
                break
            content = p[1]
            if content == "-":
                self.i += 1
                nxt = self.peek()
                out.append(self.node(nxt[0]) if nxt and nxt[0] > indent else None)
                continue
            rest = content[2:]
            column = indent + 2 + (len(rest) - len(rest.lstrip(" ")))
            rest = rest.lstrip(" ")
            if self._is_item(rest):                       # "- - nested"
                self.lines[self.i] = " " * column + rest
                out.append(self.seq(column))
            elif rest[:1] not in "'\"[{" and _KEY_RE.match(rest):   # "- key: value" starts a mapping
                self.lines[self.i] = " " * column + rest
                out.append(self.mapping(column))
            else:
                self.i += 1
                out.append(self.value(indent, rest))
        return out

    def value(self, parent: int, rest: str) -> Any:
        """The value after ``key:`` / ``- `` whose own line sits at indent ``parent``."""
        if rest.startswith("#"):
            rest = ""
        if not rest:
            nxt = self.peek()
            if nxt is None:
                return None
            if nxt[0] > parent:
                return self.node(nxt[0])
            if nxt[0] == parent and self._is_item(nxt[1]):   # sequence at the key's own indent
                return self.seq(parent)
            return None
        if rest[0] in "|>":
            return self.block_scalar(parent, folded=rest[0] == ">")
        parts = [rest]
        while True:                                          # plain / quoted scalars may wrap lines
            if self.i >= len(self.lines):
                break
            raw = self.lines[self.i]
            if not raw.strip():
                nxt = self.peek()
                if nxt is None or nxt[0] <= parent:
                    break
                self.i += 1
                continue
            if len(raw) - len(raw.lstrip(" ")) <= parent:
                break
            parts.append(raw.strip())
            self.i += 1
        return _scalar(" ".join(parts))

    def block_scalar(self, parent: int, folded: bool) -> str:
        collected: list[str] = []
        block_indent: Optional[int] = None
        while self.i < len(self.lines):
            raw = self.lines[self.i]
            if not raw.strip():
                collected.append("")
                self.i += 1
                continue
            indent = len(raw) - len(raw.lstrip(" "))
            if indent <= parent:
                break
            block_indent = indent if block_indent is None else min(block_indent, indent)
            collected.append(raw)
            self.i += 1
        lines = [ln[block_indent:] if ln and block_indent is not None else "" for ln in collected]
        while lines and not lines[-1]:
            lines.pop()
        return (" ".join(lines) if folded else "\n".join(lines))


def parse_yaml(text: str, skip: frozenset[str] = frozenset()) -> Any:
    """Parse the block-YAML subset used by vault frontmatter; raises ``YamlError`` otherwise.

    ``skip`` names top-level keys to step over unread (their value comes back as None).
    """
    return _Yaml(text, skip).parse()


def split_frontmatter(text: str) -> tuple[Optional[str], str]:
    """``(frontmatter text or None, body)`` for a vault note."""
    if not text.startswith("---\n"):
        return None, text
    end = text.find("\n---\n", 3)
    if end == -1:
        return None, text
    return text[4:end + 1], text[end + 5:]


# The graph never reads claim evidence; claims are parsed only when one carries ``corrected_to``.
GRAPH_SKIP = frozenset({"claims"})


def parse_note_meta(text: str, skip: frozenset[str] = frozenset()) -> tuple[dict[str, Any], str, bool]:
    """``(meta, body, structured)``: full YAML meta when readable, else the flat ``memory.py`` map."""
    block, body = split_frontmatter(text)
    if block is None:
        return {}, body, False
    try:
        if "claims" in skip and "corrected_to" in block:
            skip = skip - {"claims"}
        meta = parse_yaml(block, skip)
        if isinstance(meta, dict):
            return meta, body, True
    except (YamlError, RecursionError):
        pass
    flat, flat_body = phone_memory.parse_frontmatter(text)
    return dict(flat), flat_body, False


# ── notes ───────────────────────────────────────────────────────────────────

def norm(name: Any) -> str:
    """Entity key: folded, whitespace-collapsed. ``""`` for anything that is not a usable name."""
    if not isinstance(name, str):
        return ""
    return phone_memory.fold(" ".join(name.split()))


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in ("true", "1", "yes")


def _text(value: Any, limit: int = 0) -> str:
    if value is None:
        return ""
    out = " ".join(str(value).split())
    return out[:limit] if limit else out


def _iso_from_date(value: Any) -> Optional[str]:
    text = str(value or "").strip()
    if _DATE_RE.match(text):
        return text + "T00:00:00.000Z"
    return None


def _iso_from_mtime(mtime_ns: int) -> str:
    return datetime.fromtimestamp(mtime_ns / 1e9, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _entity_list(raw: Any) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for item in raw if isinstance(raw, list) else []:
        if isinstance(item, str):
            item = {"name": item}
        if not isinstance(item, dict):
            continue
        name = _text(item.get("name"))
        if not norm(name):
            continue
        raw_aliases = item.get("aliases")
        aliases = [a for a in (_text(x) for x in raw_aliases) if a] if isinstance(raw_aliases, list) else []
        out.append({"name": name, "type": _text(item.get("type")),
                    "project": _text(item.get("project")), "aliases": aliases})
    return out


def _link_list(raw: Any) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        src, rel, dst = _text(item.get("from")), _text(item.get("rel")), _text(item.get("to"))
        if src and dst and rel:
            out.append({"from": src, "rel": rel, "to": dst})
    return out


def _corrections(raw: Any) -> list[tuple[str, str]]:
    """``(old, new)`` pairs from claims that carry ``corrected_to`` (subject was corrected to …)."""
    out: list[tuple[str, str]] = []
    for item in raw if isinstance(raw, list) else []:
        if isinstance(item, dict) and item.get("corrected_to") and item.get("subject"):
            out.append((_text(item["subject"]), _text(item["corrected_to"])))
    return out


class NoteRec:
    """What the graph needs from one note (no body: ``/v1/memory/note`` re-reads the file)."""

    __slots__ = ("id", "relpath", "archived", "scope", "project", "agent", "date", "created", "updated",
                 "pinned", "title", "essence", "entities", "links", "corrections", "forget_reason")

    def __init__(self, **kw: Any) -> None:
        for name in self.__slots__:
            setattr(self, name, kw.get(name))


def note_from_file(text: str, *, rel: tuple[str, ...], mtime_ns: int) -> Optional[NoteRec]:
    """A ``NoteRec`` for one vault file, or None when it is not a note. ``rel`` is vault-relative."""
    meta, body, _structured = parse_note_meta(text, GRAPH_SKIP)
    note_id = _text(meta.get("id"))
    if not note_id:                       # no frontmatter id → not a note (plumbing, stray markdown)
        return None
    archived = bool(rel) and rel[0] == ARCHIVE_DIR
    inner = rel[1:] if archived else rel
    scope = _text(meta.get("scope")) or ("user" if inner[:1] == ("user",) else "project")
    project = _text(meta.get("project"))
    if not project and len(inner) > 2 and inner[0] == "projects":
        project = inner[1]
    date = _text(meta.get("date"))
    created = _iso_from_date(date) or _iso_from_mtime(mtime_ns)
    updated = _iso_from_date(_text(meta.get("indexed_at"))) or created
    title = phone_memory.derive_title(body, note_id)
    essence = _text(meta.get("essence"), MAX_SUMMARY_CHARS)
    return NoteRec(
        id=note_id, relpath="/".join(rel), archived=archived, scope=scope, project=project or None,
        agent=_text(meta.get("agent")) or None, date=date if _DATE_RE.match(date) else "",
        created=created, updated=updated, pinned=_truthy(meta.get("pinned")), title=title,
        essence=essence or "", entities=_entity_list(meta.get("entities")),
        links=_link_list(meta.get("links")), corrections=_corrections(meta.get("claims")),
        forget_reason=_text(meta.get("archived_reason"), 200) or None if archived else None)


# ── vault index (cached by file mtime) ──────────────────────────────────────

class Index:
    """All notes under one vault root, re-read only for files whose ``(mtime_ns, size)`` changed."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.lock = threading.RLock()
        self._files: dict[str, tuple[tuple[int, int], Optional[NoteRec]]] = {}
        self.notes: list[NoteRec] = []
        self.by_id: dict[str, str] = {}          # note id -> vault-relative path
        self.version = ""
        self.graphs: dict[tuple, tuple[str, bytes]] = {}

    def _walk(self) -> list[tuple[tuple[str, ...], str, int, int]]:
        """``(rel parts, abs path, mtime_ns, size)`` for every candidate note, active before archive."""
        found: list[tuple[tuple[str, ...], str, int, int]] = []
        bases = [(name, (name,)) for name in NOTE_ROOTS] + [(ARCHIVE_DIR, (ARCHIVE_DIR,))]
        for top, rel_top in bases:
            start = self.root / top
            if not start.is_dir():
                continue
            stack = [(str(start), rel_top)]
            while stack:
                directory, rel = stack.pop()
                try:
                    entries = sorted(os.scandir(directory), key=lambda e: e.name)
                except OSError:
                    continue
                for entry in entries:
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            stack.append((entry.path, rel + (entry.name,)))
                        elif entry.name.endswith(".md") and entry.is_file(follow_symlinks=False):
                            st = entry.stat(follow_symlinks=False)
                            if st.st_size <= MAX_NOTE_BYTES:
                                found.append((rel + (entry.name,), entry.path, st.st_mtime_ns, st.st_size))
                    except OSError:
                        continue
        found.sort(key=lambda f: (f[0][0] == ARCHIVE_DIR, f[0]))
        return found[:MAX_NOTES] if len(found) > MAX_NOTES else found

    def refresh(self) -> list[NoteRec]:
        with self.lock:
            found = self._walk()
            digest = hashlib.sha1()
            files: dict[str, tuple[tuple[int, int], Optional[NoteRec]]] = {}
            notes: list[NoteRec] = []
            by_id: dict[str, str] = {}
            for rel, path, mtime_ns, size in found:
                key = "/".join(rel)
                sig = (mtime_ns, size)
                digest.update(f"{key}\0{mtime_ns}\0{size}\n".encode())
                cached = self._files.get(key)
                if cached is not None and cached[0] == sig:
                    rec = cached[1]
                else:
                    try:
                        text = Path(path).read_text(encoding="utf-8", errors="replace")
                        rec = note_from_file(text, rel=rel, mtime_ns=mtime_ns)
                    except OSError:
                        rec = None
                files[key] = (sig, rec)
                if rec is None or rec.id in by_id:      # first file for an id wins (active before archive)
                    continue
                by_id[rec.id] = key
                notes.append(rec)
            self._files, self.notes, self.by_id = files, notes, by_id
            version = digest.hexdigest()
            if version != self.version:
                self.graphs.clear()
                self.version = version
            return notes


_INDEXES: dict[str, Index] = {}
_INDEXES_LOCK = threading.Lock()


def index_for(root: Path | str | None) -> Index:
    base = Path(root) if root is not None else phone_memory.default_root()
    key = str(base)
    with _INDEXES_LOCK:
        idx = _INDEXES.get(key)
        if idx is None:
            idx = _INDEXES[key] = Index(base)
        return idx


def clear_cache() -> None:
    with _INDEXES_LOCK:
        _INDEXES.clear()


# ── the graph ───────────────────────────────────────────────────────────────

def doc_type(rec: NoteRec) -> str:
    if rec.scope == "user":
        return "user"
    return rec.agent if rec.agent in KNOWN_AGENT_TYPES else "hermes"


def _dump(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def _empty(available: bool, truncated: bool = False) -> dict[str, Any]:
    return {"available": available, "documents": [],
            "stats": {"documents": 0, "memories": 0,
                      "edges": {"derives": 0, "updates": 0, "extends": 0}},
            "truncated": truncated}


def _chain_shared_entities(chain: dict[str, list[dict[str, Any]]]) -> None:
    """Stitch the copies of one entity together with a bounded number of ``extends`` lines.

    A hub entity (hermes, a host name: 200+ notes) used to be chained across the whole vault by date, so
    neighbours in the chain were often in different projects and the lines crossed the screen. Now, per entity:

    * inside one project (``spaceId``) the copies form a chain between date neighbours — the phone lays a
      project's notes out in date order, so those lines stay short;
    * different projects are joined by ONE bridge per consecutive pair of projects (newest copy to newest
      copy), so an entity in P projects adds P-1 long lines, not one per note.

    ``chain[key]`` holds the memories oldest first; the newer one carries the relation to the older one.
    """
    for mems in chain.values():
        by_space: dict[str, list[dict[str, Any]]] = {}               # insertion order = oldest project first
        for mem in mems:
            by_space.setdefault(mem["spaceId"], []).append(mem)
        for group in by_space.values():
            for older, newer in zip(group, group[1:]):
                newer["memoryRelations"].setdefault(older["id"], "extends")
        heads = [group[-1] for group in by_space.values()]
        for older, newer in zip(heads, heads[1:]):
            newer["memoryRelations"].setdefault(older["id"], "extends")


def build_graph(notes: list[NoteRec], *, project: Optional[str] = None, min_shared: int = DEFAULT_MIN_SHARED,
                archived: bool = True, limit_docs: int = MAX_DOCS,
                max_bytes: int = MAX_RESPONSE_BYTES) -> dict[str, Any]:
    """The graph for ``notes`` (pure: no I/O). Documents come back newest first."""
    limit_docs = max(1, min(int(limit_docs), MAX_DOCS))
    min_shared = max(1, min(int(min_shared), MAX_MIN_SHARED))
    sel = [n for n in notes if (archived or not n.archived) and (not project or n.project == project)]
    sel.sort(key=lambda n: (n.created, n.id))                       # oldest first
    truncated = len(sel) > limit_docs
    if truncated:
        sel = sel[-limit_docs:]                                     # keep the newest

    seen_in: dict[str, set[str]] = {}                               # entity key -> note ids naming it
    for n in sel:
        for e in n.entities:
            seen_in.setdefault(norm(e["name"]), set()).add(n.id)

    docs: list[dict[str, Any]] = []
    chain: dict[str, list[dict[str, Any]]] = {}                     # entity key -> its memories, oldest first
    for n in sel:
        tag = "user" if n.scope == "user" else (n.project or "unsorted")
        mems: dict[str, dict[str, Any]] = {}                        # entity key -> memory of this note
        alias_to_key: dict[str, str] = {}
        for e in n.entities:
            key = norm(e["name"])
            for alias in [e["name"], *e["aliases"]]:
                alias_to_key.setdefault(norm(alias), key)
            if key in mems:
                continue
            if len(seen_in.get(key, ())) < min_shared:
                continue
            content = " · ".join(p for p in (e["type"], ", ".join(e["aliases"])) if p)[:MAX_CONTENT_CHARS]
            mem = {
                "id": f"ent:{key}@note:{n.id}", "memory": e["name"],
                "spaceId": tag, "isLatest": True, "isForgotten": n.archived,
                "createdAt": n.created, "memoryRelations": {},
            }
            # Optional fields only when they differ from the package's defaults (isStatic false,
            # version 1, updatedAt = createdAt): ~12k memories make every constant a megabyte.
            if content:
                mem["content"] = content
            if n.forget_reason:
                mem["forgetReason"] = n.forget_reason
            if e["type"]:
                mem["sourceMetadata"] = {"type": e["type"]}
            mems[key] = mem
            chain.setdefault(key, []).append(mem)

        def pick(name: str) -> Optional[dict[str, Any]]:
            return mems.get(alias_to_key.get(norm(name), ""))

        def relate(src: Optional[dict[str, Any]], dst: Optional[dict[str, Any]], rel: str) -> None:
            """``src`` carries ``memoryRelations[dst] = rel`` → the package draws dst → src."""
            if src is None or dst is None or src is dst:
                return
            if rel == "updates":
                src["memoryRelations"][dst["id"]] = "updates"
                src["parentMemoryId"] = src["rootMemoryId"] = dst["id"]
                src["version"] = dst.get("version", 1) + 1
                dst["isLatest"] = False
            elif dst["id"] not in src["memoryRelations"] and src["id"] not in dst["memoryRelations"]:
                src["memoryRelations"][dst["id"]] = "extends"

        for link in n.links:
            src, dst = pick(link["from"]), pick(link["to"])
            rel = link["rel"].lower()
            for mem, text in ((src, f"{link['rel']} → {link['to']}"), (dst, f"← {link['from']} ({link['rel']})")):
                if mem is None:
                    continue
                rels = mem.setdefault("sourceMetadata", {}).setdefault("rels", [])
                if len(rels) < MAX_RELS_PER_MEMORY:
                    rels.append(text)
            if rel in REPLACE_RELS:
                relate(src, dst, "updates")
            elif rel in REPLACED_BY_RELS:
                relate(dst, src, "updates")
            else:
                relate(src, dst, "extends")
        for old, new in n.corrections:
            relate(pick(new), pick(old), "updates")

        docs.append({
            "id": f"note:{n.id}", "title": n.title, "summary": n.essence or n.title, "url": None,
            "documentType": doc_type(n), "createdAt": n.created, "updatedAt": n.updated,
            "spaceContainerTag": tag,
            "metadata": {"project": n.project, "scope": n.scope, "pinned": n.pinned,
                         "archived": n.archived, "agent": n.agent},
            "memories": list(mems.values()),
        })

    _chain_shared_entities(chain)

    docs.reverse()                                                   # newest first
    sizes = [len(_dump(d).encode("utf-8")) + 1 for d in docs]
    total = sum(sizes) + 512
    if total > max_bytes:
        truncated = True
        while docs and total > max_bytes:
            total -= sizes.pop()
            docs.pop()                                               # the oldest sits last
        alive = {m["id"] for d in docs for m in d["memories"]}
        for d in docs:
            for m in d["memories"]:
                m["memoryRelations"] = {k: v for k, v in m["memoryRelations"].items() if k in alive}

    edges = {"derives": 0, "updates": 0, "extends": 0}
    memories = 0
    for d in docs:
        for m in d["memories"]:
            memories += 1
            edges["derives"] += 1                                    # the document→memory line
            for rel in m["memoryRelations"].values():
                edges[rel] += 1
    return {"available": True, "documents": docs,
            "stats": {"documents": len(docs), "memories": memories, "edges": edges},
            "truncated": truncated}


def graph(root: Path | str | None, **params: Any) -> dict[str, Any]:
    """Graph dict for the vault at ``root`` (see ``build_graph`` for ``params``)."""
    idx = index_for(root)
    if not idx.root.is_dir():
        return _empty(False)
    return build_graph(idx.refresh(), **params)


def graph_bytes(root: Path | str | None, *, project: Optional[str] = None, min_shared: int = DEFAULT_MIN_SHARED,
                archived: bool = True, limit_docs: int = MAX_DOCS) -> bytes:
    """Rendered JSON for the route; cached until a note file changes."""
    idx = index_for(root)
    if not idx.root.is_dir():
        return _dump(_empty(False)).encode("utf-8")
    with idx.lock:
        notes = idx.refresh()
        key = (project or "", int(min_shared), bool(archived), int(limit_docs))
        hit = idx.graphs.get(key)
        if hit is not None and hit[0] == idx.version:
            return hit[1]
        body = _dump(build_graph(notes, project=project or None, min_shared=min_shared,
                                 archived=archived, limit_docs=limit_docs)).encode("utf-8")
        if len(idx.graphs) >= GRAPH_CACHE_ENTRIES:
            idx.graphs.pop(next(iter(idx.graphs)))
        idx.graphs[key] = (idx.version, body)
        return body


def parse_graph_params(query: Any) -> dict[str, Any]:
    """Query-string → ``graph_bytes`` kwargs; raises ValueError (→ 400) for garbage."""
    def integer(name: str, default: int, low: int, high: int) -> int:
        raw = query.get(name)
        if raw is None or str(raw).strip() == "":
            return default
        try:
            value = int(str(raw).strip())
        except ValueError:
            raise ValueError(f"{name} must be an integer, got {raw!r}") from None
        return max(low, min(value, high))

    raw_archived = str(query.get("archived") if query.get("archived") is not None else "1").strip().lower()
    if raw_archived in ("1", "true", "yes", ""):
        archived = True
    elif raw_archived in ("0", "false", "no"):
        archived = False
    else:
        raise ValueError(f"archived must be 0 or 1, got {raw_archived!r}")
    project = phone_memory.normalize_query(query.get("project")) or None
    return {"project": project,
            "min_shared": integer("minShared", DEFAULT_MIN_SHARED, 1, MAX_MIN_SHARED),
            "archived": archived,
            "limit_docs": integer("limitDocs", MAX_DOCS, 1, MAX_DOCS)}


# ── one note (side panel) ───────────────────────────────────────────────────

def canonical_note_id(raw: Any) -> str:
    """Accept a note id, a document id (``note:<id>``) or a memory id (``ent:…@note:<id>``)."""
    text = str(raw or "").strip()[:MAX_ID_CHARS]
    if "@note:" in text:
        text = text.rsplit("@note:", 1)[1]
    elif text.startswith("note:"):
        text = text[5:]
    return text


def note(root: Path | str | None, raw_id: Any) -> Optional[dict[str, Any]]:
    """One note for the side panel, or None when the id is not in the vault index.

    The id is looked up in the index built from the vault walk, so a client can never name a path.
    """
    note_id = canonical_note_id(raw_id)
    if not note_id:
        return None
    idx = index_for(root)
    if not idx.root.is_dir():
        return None
    with idx.lock:
        idx.refresh()
        rel = idx.by_id.get(note_id)
    if rel is None:
        return None
    path = idx.root.joinpath(*rel.split("/"))
    try:
        if path.stat().st_size > MAX_NOTE_BYTES:
            return None
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    meta, body, _ = parse_note_meta(text)
    parts = tuple(rel.split("/"))
    rec = note_from_file(text, rel=parts, mtime_ns=int(path.stat().st_mtime_ns))
    if rec is None:
        return None
    raw_body = body.encode("utf-8")
    body_truncated = len(raw_body) > MAX_BODY_BYTES
    if body_truncated:
        body = raw_body[:MAX_BODY_BYTES].decode("utf-8", errors="ignore")
    claims = [c for c in (meta.get("claims") or []) if isinstance(c, dict)] if isinstance(meta.get("claims"), list) else []
    return {
        "id": rec.id, "title": rec.title, "project": rec.project, "scope": rec.scope, "date": rec.date or None,
        "agent": rec.agent, "essence": _text(meta.get("essence")), "pinned": rec.pinned, "archived": rec.archived,
        "body": body, "bodyTruncated": body_truncated,
        "claims": claims[:MAX_NOTE_LIST], "entities": rec.entities[:MAX_NOTE_LIST],
        "links": rec.links[:MAX_NOTE_LIST],
    }
