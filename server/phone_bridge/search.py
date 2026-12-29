"""Search across every session on this PC — pure helpers, no gateway imports.

``GET /v1/search`` fans out over the two FTS5 indexes that ``state.db`` already maintains:

* ``messages_fts`` — word tokens (unicode61): ``мост``, ``bridge``, any whole word;
* ``messages_fts_trigram`` — 3-character windows: a *fragment* of a word, which the word
  index cannot answer at all (``езапу`` inside ``перезапустил``). This is what makes search
  usable for Russian, where users type stems rather than whole words.

Both are external-content tables over ``messages``, so one message can be found by both; the
reader dedupes by ``messages.id`` (see ``dedupe_by_message``). Everything here is deliberately
free of gateway/``aiohttp`` imports: the adapter owns the connection, the project mapping and
the wire format, this module owns the query language and the snippet markers.
"""

from __future__ import annotations

from typing import Any, Iterable

MAX_LIMIT = 100
DEFAULT_LIMIT = 30
MAX_QUERY_CHARS = 200

WORD_SNIPPET_TOKENS = 18       # word tokens — roughly "one line of context"
TRIGRAM_SNIPPET_TOKENS = 60    # trigram "tokens" are 3-char windows, so ≈ 60 characters

MARK_START = "<mark>"
MARK_END = "</mark>"
ELLIPSIS = "…"

INDEX_WORD = "messages_fts"
INDEX_TRIGRAM = "messages_fts_trigram"
INDEXES = (INDEX_WORD, INDEX_TRIGRAM)

DEFAULT_PATH_COLS = "s.cwd AS cwd, s.git_repo_root AS root"


# ── query language ──────────────────────────────────────────────────────────

def normalize_query(raw: Any) -> str:
    """Whitespace-collapsed, control-char-free, length-capped user input."""
    text = "".join(ch if ch.isprintable() else " " for ch in str(raw or ""))
    return " ".join(text.split())[:MAX_QUERY_CHARS].strip()


def _quote(text: str) -> str:
    """FTS5 string literal; a doubled quote is how the grammar spells one quote."""
    return '"' + text.replace('"', '""') + '"'


def _tokens(query: str) -> list[str]:
    """Whitespace-separated pieces that contain at least one letter or digit."""
    return [t for t in query.split() if any(ch.isalnum() for ch in t)]


def escape_word_query(raw: Any) -> str:
    """Free text -> FTS5 query for the word index, or "" when there is nothing to match.

    Every token is quoted, so the FTS5 operators a user can type (``OR``, ``NOT``, ``NEAR``,
    ``*``, ``-``, ``^``, parentheses, quotes) are matched as literal text instead of being
    executed — the search box must never be able to build a query we did not intend.
    Tokens are ANDed: more words means fewer, more precise hits.
    """
    tokens = _tokens(normalize_query(raw))
    return " AND ".join(_quote(t) for t in tokens)


def escape_trigram_query(raw: Any) -> str:
    """Free text -> FTS5 substring query for the trigram index, or "" when too short.

    Quoting the whole phrase is what turns the trigram index into ``LIKE '%…%'``: the tokens
    of the phrase are consecutive trigrams, so a match means the text appears verbatim.
    FTS5's trigram tokenizer cannot match anything shorter than one trigram.
    """
    text = normalize_query(raw)
    if len(text) < 3:
        return ""
    return _quote(text)


def parse_limit(raw: Any, default: int = DEFAULT_LIMIT) -> int:
    """Query-string limit clamped to 1..MAX_LIMIT (1 when the client sends 0 or a negative).

    Raises ValueError for non-integers so the route can answer 400 like its siblings.
    """
    if raw is None or str(raw).strip() == "":
        return default
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        raise ValueError(f"limit must be an integer, got {raw!r}") from None
    return max(1, min(value, MAX_LIMIT))


# ── SQL ─────────────────────────────────────────────────────────────────────

def _lit(text: str) -> str:
    """SQL literal for a module constant (markers, ellipsis)."""
    return "'" + text.replace("'", "''") + "'"


def build_search_sql(index: str, *, path_cols: str = DEFAULT_PATH_COLS,
                     with_session: bool = False, hidden_sources: Iterable[str] = (),
                     hide_compacted: bool = True,
                     snippet_tokens: int = WORD_SNIPPET_TOKENS) -> str:
    """One index's SELECT; rows come back best-match-first (``rank``), one row per message.

    Named parameters expected by the caller:
      ``:q`` (the escaped MATCH query), ``:limit``, ``:session`` when ``with_session``,
      and ``:h0…:hN`` — one per hidden source.

    Filters: ``active = 1`` (rows the gateway replaced are not part of the transcript),
    non-conversational roles dropped, compaction handoffs dropped when the column exists,
    and hidden plumbing sources (subagent/oneshot/kanban) kept off the phone.

    The FTS5 table is always referenced by its real name: ``snippet()`` and ``MATCH`` do not
    resolve a table alias.
    """
    if index not in INDEXES:
        raise ValueError(f"unknown search index {index!r}")
    hidden = list(hidden_sources)
    # MATCH is scoped to the content column: a hit on tool_name/tool_calls has nothing to
    # highlight — snippet() reads content — so the phone would show an unrelated context line.
    where = [f"{index} MATCH ('content : (' || :q || ')')", "m.active = 1",
             "m.role IN ('user', 'assistant', 'tool')"]
    if hide_compacted:
        where.append("COALESCE(m._compressed_summary, 0) = 0")
    if hidden:
        where.append(f"s.source NOT IN ({', '.join(f':h{i}' for i in range(len(hidden)))})")
    if with_session:
        where.append("m.session_id = :session")
    tokens = max(1, int(snippet_tokens))
    return f"""
        SELECT m.id AS message_id, m.session_id, m.role, m.timestamp,
               COALESCE(s.title, s.display_name) AS title, s.source, s.chat_id,
               {path_cols},
               snippet({index}, 0, {_lit(MARK_START)}, {_lit(MARK_END)}, {_lit(ELLIPSIS)}, {tokens})
                   AS snippet
        FROM {index}
        JOIN messages m ON m.id = {index}.rowid
        JOIN sessions s ON s.id = m.session_id
        WHERE {' AND '.join(where)}
        ORDER BY rank
        LIMIT :limit"""


def search_params(query: str, limit: int, *, session: str | None = None,
                  hidden_sources: Iterable[str] = ()) -> dict[str, Any]:
    """Bindings that go with ``build_search_sql`` — keeps the placeholder names in one place."""
    params: dict[str, Any] = {"q": query, "limit": int(limit)}
    if session:
        params["session"] = session
    for i, source in enumerate(hidden_sources):
        params[f"h{i}"] = source
    return params


def path_cols(columns: Iterable[str]) -> str:
    """Deployments whose ``sessions`` predates ``cwd``/``git_repo_root`` still get NULLs."""
    have = set(columns)
    return ", ".join(f"s.{column} AS {alias}" if column in have else f"NULL AS {alias}"
                     for column, alias in (("cwd", "cwd"), ("git_repo_root", "root")))


# ── snippets ────────────────────────────────────────────────────────────────

def snippet_parts(snippet: str) -> list[dict[str, Any]]:
    """Split a marked-up snippet into ``[{text, match}]`` spans.

    Anything between ``<mark>`` and ``</mark>`` is the match itself. An unbalanced marker is
    treated as plain text, so a snippet can never lose characters on the client.
    """
    parts: list[dict[str, Any]] = []
    rest = snippet or ""
    matched = False
    while rest:
        marker = MARK_END if matched else MARK_START
        head, separator, rest = rest.partition(marker)
        if head:
            parts.append({"text": head, "match": matched})
        if not separator:
            break
        matched = not matched
    return parts


def dedupe_by_message(rows: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """Keep the first row per ``message_id`` — the two indexes overlap by design.

    Callers feed the word index first: a BM25 hit on whole words is the more precise signal,
    so its snippet is the one the phone shows.
    """
    seen: set[Any] = set()
    out: list[dict[str, Any]] = []
    for row in rows:
        message_id = row.get("message_id")
        if message_id in seen:
            continue
        seen.add(message_id)
        out.append(row)
    return out
