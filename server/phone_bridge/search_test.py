"""Unit tests for the search helpers (``search.py``), stdlib only.

    python3 -m unittest server/phone_bridge/search_test.py
    python3 server/phone_bridge/search_test.py

The round-trip cases build the same FTS5 layout ``state.db`` uses (external-content word index
over a projection view, trigram index over a filtered view) so the SQL the route runs is the SQL
these tests exercise.
"""
import sqlite3
import unittest

try:                      # loaded as ``phone_bridge.search_test`` (python3 -m unittest <path>)
    from . import search as phone_search
except ImportError:       # loaded from the file directly (python3 server/phone_bridge/search_test.py)
    import search as phone_search  # type: ignore[no-redef]


# ── escaping ────────────────────────────────────────────────────────────────

class WordQueryTests(unittest.TestCase):
    def test_every_token_is_quoted(self):
        self.assertEqual(phone_search.escape_word_query("мост логи"), '"мост" AND "логи"')

    def test_fts5_operators_become_literal_text(self):
        escaped = phone_search.escape_word_query('мост OR логи NOT "x" NEAR(a b) *')
        self.assertNotIn(" OR ", escaped)
        self.assertNotIn(" NOT ", escaped)
        self.assertNotIn(" NEAR", escaped)
        self.assertEqual(escaped, '"мост" AND "OR" AND "логи" AND "NOT" AND """x""" '
                                   'AND "NEAR(a" AND "b)"')
        # a lone operator is not a word: it can never widen the query
        self.assertEqual(phone_search.escape_word_query("* - ^ ( )"), "")

    def test_quotes_are_doubled(self):
        self.assertEqual(phone_search.escape_word_query('say "hi"'), '"say" AND """hi"""')

    def test_punctuation_only_query_has_no_words(self):
        self.assertEqual(phone_search.escape_word_query("!!! --- ()"), "")

    def test_empty_input(self):
        self.assertEqual(phone_search.escape_word_query("   "), "")
        self.assertEqual(phone_search.escape_word_query(None), "")

    def test_whitespace_is_collapsed(self):
        self.assertEqual(phone_search.escape_word_query("  мост \n\t логи  "), '"мост" AND "логи"')

    def test_query_is_length_capped(self):
        self.assertLessEqual(len(phone_search.normalize_query("я" * 5000)), phone_search.MAX_QUERY_CHARS)

    def test_control_characters_are_dropped(self):
        self.assertEqual(phone_search.normalize_query("мост\x00\x07 логи"), "мост логи")


class TrigramQueryTests(unittest.TestCase):
    def test_short_query_cannot_use_the_trigram_index(self):
        self.assertEqual(phone_search.escape_trigram_query("мo"), "")
        self.assertEqual(phone_search.escape_trigram_query(""), "")

    def test_substring_is_a_quoted_phrase(self):
        self.assertEqual(phone_search.escape_trigram_query("езапу"), '"езапу"')

    def test_operators_inside_the_phrase_stay_literal(self):
        self.assertEqual(phone_search.escape_trigram_query('a OR "b"'), '"a OR ""b"""')


class LimitTests(unittest.TestCase):
    def test_default_when_absent(self):
        self.assertEqual(phone_search.parse_limit(None), phone_search.DEFAULT_LIMIT)
        self.assertEqual(phone_search.parse_limit("  "), phone_search.DEFAULT_LIMIT)

    def test_clamped_to_the_hard_ceiling(self):
        self.assertEqual(phone_search.parse_limit("1000"), phone_search.MAX_LIMIT)
        self.assertEqual(phone_search.parse_limit("0"), 1)
        self.assertEqual(phone_search.parse_limit("-5"), 1)

    def test_garbage_raises_for_the_route_to_answer_400(self):
        with self.assertRaises(ValueError):
            phone_search.parse_limit("many")


class SqlTests(unittest.TestCase):
    def test_unknown_index_rejected(self):
        with self.assertRaises(ValueError):
            phone_search.build_search_sql("messages; DROP TABLE messages")

    def test_filters_are_in_the_sql(self):
        sql = phone_search.build_search_sql(phone_search.INDEX_WORD, hidden_sources=("subagent", "kanban"))
        self.assertIn("messages_fts MATCH ('content : (' || :q || ')')", sql)
        self.assertIn("m.active = 1", sql)
        self.assertIn("COALESCE(m._compressed_summary, 0) = 0", sql)
        self.assertIn("s.source NOT IN (:h0, :h1)", sql)
        self.assertIn("ORDER BY rank", sql)
        self.assertNotIn(":session", sql)

    def test_session_filter_is_opt_in(self):
        sql = phone_search.build_search_sql(phone_search.INDEX_TRIGRAM, with_session=True)
        self.assertIn("m.session_id = :session", sql)
        self.assertIn("snippet(messages_fts_trigram", sql)

    def test_missing_path_columns_fall_back_to_nulls(self):
        self.assertEqual(phone_search.path_cols({"cwd"}), "s.cwd AS cwd, NULL AS root")
        self.assertEqual(phone_search.path_cols({"cwd", "git_repo_root"}),
                         "s.cwd AS cwd, s.git_repo_root AS root")

    def test_compaction_filter_can_be_disabled_for_schema_drift(self):
        sql = phone_search.build_search_sql(phone_search.INDEX_WORD, hide_compacted=False)
        self.assertNotIn("_compressed_summary", sql)


class SnippetTests(unittest.TestCase):
    def test_spans_split_on_the_markers(self):
        parts = phone_search.snippet_parts("…пере<mark>запу</mark>стил мост…")
        self.assertEqual(parts, [{"text": "…пере", "match": False},
                                 {"text": "запу", "match": True},
                                 {"text": "стил мост…", "match": False}])

    def test_unbalanced_marker_keeps_the_text(self):
        self.assertEqual(phone_search.snippet_parts("мост <mark>логи"),
                         [{"text": "мост ", "match": False}, {"text": "логи", "match": True}])
        self.assertEqual(phone_search.snippet_parts(""), [])

    def test_dedupe_keeps_the_first_row_per_message(self):
        rows = [{"message_id": 2, "snippet": "word"}, {"message_id": 2, "snippet": "trigram"},
                {"message_id": 3, "snippet": "other"}]
        self.assertEqual([r["snippet"] for r in phone_search.dedupe_by_message(rows)], ["word", "other"])


# ── round trip against the real FTS5 layout ─────────────────────────────────

SCHEMA = """
CREATE TABLE sessions (
    id TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT, display_name TEXT,
    cwd TEXT, git_repo_root TEXT, started_at REAL, chat_id TEXT
);
CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL,
    content TEXT, tool_name TEXT, tool_calls TEXT, timestamp REAL NOT NULL,
    active INTEGER NOT NULL DEFAULT 1, _compressed_summary INTEGER NOT NULL DEFAULT 0
);
CREATE VIEW messages_fts_src AS
    SELECT id,
           CASE WHEN role = 'tool' THEN substr(COALESCE(content, ''), 1, 8192) ELSE content END AS content,
           tool_name, tool_calls
    FROM messages;
CREATE VIRTUAL TABLE messages_fts USING fts5(
    content, tool_name, tool_calls, content='messages_fts_src', content_rowid='id'
);
CREATE VIEW messages_fts_trigram_src AS
    SELECT m.id, m.role, m.content, m.tool_name
    FROM messages AS m JOIN sessions AS s ON s.id = m.session_id
    WHERE m.role <> 'tool' AND s.source NOT IN ('cron', 'subagent');
CREATE VIRTUAL TABLE messages_fts_trigram USING fts5(
    content, tool_name, content='messages_fts_trigram_src', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, content, tool_name, tool_calls)
    VALUES (new.id,
            CASE WHEN new.role = 'tool'
                 THEN substr(COALESCE(new.content, ''), 1, 8192) ELSE new.content END,
            new.tool_name, new.tool_calls);
END;
CREATE TRIGGER messages_fts_trigram_insert AFTER INSERT ON messages
WHEN new.role <> 'tool'
   AND EXISTS (SELECT 1 FROM sessions WHERE id = new.session_id
               AND source NOT IN ('cron', 'subagent'))
BEGIN
    INSERT INTO messages_fts_trigram(rowid, content, tool_name)
    VALUES (new.id, new.content, new.tool_name);
END;
"""


class SearchRoundTripTests(unittest.TestCase):
    """Runs the helper SQL against a real FTS5 layout, the way ``StateReader.search`` does."""

    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        self._session("s_phone", "phone", title="Phone chat")
        self._session("s_cli", "cli", title="CLI chat")
        self._session("s_sub", "subagent", title=None)
        self.msg("s_phone", "user", "Перезапусти мост и проверь логи")
        self.msg("s_phone", "assistant", "Готово: мост перезапущен")
        self.msg("s_cli", "user", "the bridge is up, tariff plan unchanged")
        self.msg("s_sub", "user", "мост внутри сабагента")
        self.db.commit()

    def tearDown(self):
        self.db.close()

    # helpers -------------------------------------------------------------
    def _session(self, sid, source, *, title=None, cwd=None):
        self.db.execute("INSERT INTO sessions (id, source, title, cwd, started_at, chat_id) "
                        "VALUES (?,?,?,?,?,?)", (sid, source, title, cwd, 1.0, "c_" + sid))

    def msg(self, sid, role, content, *, active=1, compacted=0):
        cur = self.db.execute("INSERT INTO messages (session_id, role, content, timestamp, active, "
                              "_compressed_summary) VALUES (?,?,?,?,?,?)",
                              (sid, role, content, 1.0, active, compacted))
        return cur.lastrowid

    def run_search(self, raw, *, limit=10, session=None, index=None, hidden=("subagent", "cron")):
        """Word index + trigram index, deduped — the same shape ``StateReader.search`` produces."""
        rows = []
        for idx, query, tokens in (
                (phone_search.INDEX_WORD, phone_search.escape_word_query(raw),
                 phone_search.WORD_SNIPPET_TOKENS),
                (phone_search.INDEX_TRIGRAM, phone_search.escape_trigram_query(raw),
                 phone_search.TRIGRAM_SNIPPET_TOKENS)):
            if not query or (index and idx != index):
                continue
            sql = phone_search.build_search_sql(
                idx, hidden_sources=hidden, with_session=bool(session), snippet_tokens=tokens)
            params = phone_search.search_params(query, limit, session=session, hidden_sources=hidden)
            rows.extend(dict(r) for r in self.db.execute(sql, params))
        return phone_search.dedupe_by_message(rows)[:limit]

    # cases ---------------------------------------------------------------
    def test_word_index_finds_a_whole_word(self):
        hits = self.run_search("мост")
        self.assertTrue(hits)
        self.assertTrue(all("мост" in h["snippet"].lower() for h in hits))

    def test_trigram_finds_a_fragment_the_word_index_cannot(self):
        word_only = self.run_search("езапу", index=phone_search.INDEX_WORD)
        self.assertEqual(word_only, [], "the word tokenizer must not match mid-word fragments")
        hits = self.run_search("езапу", index=phone_search.INDEX_TRIGRAM)
        self.assertEqual(len(hits), 2, [h["snippet"] for h in hits])
        self.assertIn("<mark>езапу</mark>", hits[0]["snippet"])

    def test_both_indexes_agree_on_one_row_per_message(self):
        hits = self.run_search("мост")
        ids = [h["message_id"] for h in hits]
        self.assertEqual(len(ids), len(set(ids)), ids)

    def test_result_carries_what_the_phone_renders(self):
        hit = self.run_search("мост")[0]
        for key in ("message_id", "session_id", "role", "snippet", "title", "source", "timestamp"):
            self.assertIn(key, hit.keys())
        self.assertEqual(hit["title"], "Phone chat")
        self.assertEqual(hit["source"], "phone")

    def test_snippet_marks_the_match(self):
        hit = self.run_search("логи")[0]
        self.assertIn("<mark>логи</mark>", hit["snippet"])
        self.assertTrue(any(p["match"] for p in phone_search.snippet_parts(hit["snippet"])))

    def test_hidden_sources_never_reach_the_phone(self):
        for hit in self.run_search("мост"):
            self.assertNotEqual(hit["session_id"], "s_sub")

    def test_inactive_rows_are_dropped(self):
        self.msg("s_cli", "user", "мост выключен", active=0)
        self.db.commit()
        self.assertNotIn("мост выключен", [h["snippet"] for h in self.run_search("мост")])

    def test_compaction_handoffs_are_dropped(self):
        self.msg("s_cli", "user", "[CONTEXT COMPACTION] мост мост мост", compacted=1)
        self.db.commit()
        for hit in self.run_search("мост"):
            self.assertNotIn("COMPACTION", hit["snippet"])

    def test_session_filter(self):
        hits = self.run_search("мост", session="s_cli")
        self.assertTrue(all(h["session_id"] == "s_cli" for h in hits), hits)

    def test_limit_is_respected(self):
        for _ in range(5):
            self.msg("s_cli", "user", "мост ещё раз")
        self.db.commit()
        self.assertLessEqual(len(self.run_search("мост", limit=2)), 2)

    def test_unknown_word_finds_nothing(self):
        self.assertEqual(self.run_search("нет-такого-слова-вовсе"), [])

    def test_english_substring_uses_the_trigram_index(self):
        hits = self.run_search("ridge")
        self.assertTrue(hits and all("ridge" in h["snippet"].lower() for h in hits), hits)

    def test_tool_name_only_hits_are_dropped(self):
        self._session("s_tool", "cli", title="Tool chat")
        self.db.execute("INSERT INTO messages (session_id, role, content, tool_name, timestamp) "
                        "VALUES ('s_tool','tool','random command output','terminal',1.0)")
        self.db.commit()
        self.assertEqual(self.run_search("terminal"), [], "a tool_name hit has nothing to highlight")
        self.msg("s_tool", "user", "I ran the terminal myself")
        self.db.commit()
        hits = self.run_search("terminal")
        self.assertEqual(len(hits), 1, [h["snippet"] for h in hits])
        self.assertIn("<mark>terminal</mark>", hits[0]["snippet"])

    def test_every_hit_has_something_highlighted(self):
        for raw in ("мост", "езапу", "логи", "ridge"):
            for hit in self.run_search(raw):
                self.assertIn("<mark>", hit["snippet"], (raw, hit["snippet"]))


if __name__ == "__main__":
    unittest.main(verbosity=2)
