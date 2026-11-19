"""Unit tests for the read-only kanban view (``boards.py``), stdlib only.

    python3 server/phone_bridge/boards_test.py

Every test runs against a throwaway board built from the dispatcher's own schema subset under a
temp dir (``PHONE_BRIDGE_KANBAN_DIR``); the real ``~/.hermes/kanban`` is never opened.
"""
import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

try:                      # loaded as ``phone_bridge.boards_test``
    from . import boards as phone_boards
except ImportError:       # loaded from the file directly
    import boards as phone_boards  # type: ignore[no-redef]


SCHEMA = """
CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT, assignee TEXT, status TEXT NOT NULL,
    priority INTEGER DEFAULT 0, created_by TEXT, created_at INTEGER NOT NULL, started_at INTEGER,
    completed_at INTEGER, workspace_kind TEXT NOT NULL DEFAULT 'scratch', workspace_path TEXT,
    result TEXT, last_failure_error TEXT, block_kind TEXT, completion_contract TEXT
);
CREATE TABLE task_links (parent_id TEXT NOT NULL, child_id TEXT NOT NULL, PRIMARY KEY (parent_id, child_id));
CREATE TABLE task_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
    author TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE task_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, run_id INTEGER,
    kind TEXT NOT NULL, payload TEXT, created_at INTEGER NOT NULL);
CREATE TABLE task_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, profile TEXT,
    status TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, outcome TEXT, summary TEXT);
"""

T0 = 1763600000          # 2025-11-19T…Z — fixed so stamps are comparable
TASKS = [
    # id, title, status, assignee, priority, created_at, started_at, completed_at
    ("t_aaa111", "Read-only kanban", "running", "mate-dev", 50, T0, T0 + 60, None),
    ("t_bbb222", "Older card", "todo", "mate-dev", 10, T0 - 500, None, None),
    ("t_ccc333", "Finished card", "done", "mate-dev", 90, T0 - 900, T0 - 800, T0 - 700),
    ("t_ddd444", "Frozen card", "archived", "mate-dev", 5, T0 - 9000, None, None),
]


def _make_board(root: Path, slug: str = "alpha", *, broken: bool = False) -> Path:
    board = root / "boards" / slug
    board.mkdir(parents=True)
    (board / "board.json").write_text(json.dumps({"slug": slug, "name": "Alpha Board",
                                                  "description": "fixture"}), "utf-8")
    db = board / "kanban.db"
    if broken:
        conn = sqlite3.connect(db)
        conn.execute("CREATE TABLE unrelated (x TEXT)")
        conn.commit()
        conn.close()
        return db
    conn = sqlite3.connect(db)
    conn.executescript(SCHEMA)
    conn.executemany("INSERT INTO tasks(id,title,status,assignee,priority,created_at,started_at,"
                     "completed_at,body,created_by) VALUES (?,?,?,?,?,?,?,?,?,?)",
                     [(i, t, s, a, p, c, st, co, f"body of {i}", "user") for i, t, s, a, p, c, st, co in TASKS])
    # t_aaa111 is the child of t_bbb222 (1 parent) and the parent of t_ccc333 / t_ddd444 (2 children)
    conn.executemany("INSERT INTO task_links(parent_id, child_id) VALUES (?,?)",
                     [("t_bbb222", "t_aaa111"), ("t_aaa111", "t_ccc333"), ("t_aaa111", "t_ddd444")])
    conn.executemany("INSERT INTO task_comments(task_id, author, body, created_at) VALUES (?,?,?,?)",
                     [("t_aaa111", "user", "second", T0 + 120), ("t_aaa111", "mate-dev", "first", T0 + 100),
                      ("t_aaa111", "bot", "y" * 5000, T0 + 130)])
    conn.executemany("INSERT INTO task_events(task_id, kind, created_at) VALUES (?,?,?)",
                     [("t_aaa111", "claimed", T0 + 60), ("t_aaa111", "heartbeat", T0 + 200),
                      ("t_bbb222", "created", T0 - 500)])
    conn.executemany("INSERT INTO task_runs(task_id, profile, status, started_at, ended_at, outcome, summary)"
                     " VALUES (?,?,?,?,?,?,?)",
                     [("t_ccc333", "mate-dev", "done", T0 - 800, T0 - 700, "completed", "old summary"),
                      ("t_ccc333", "mate-dev", "done", T0 - 100, T0 - 50, "completed", "fresh summary"),
                      ("t_ccc333", "mate-dev", "done", T0 - 20, T0 - 10, "completed", "")])
    conn.commit()
    conn.close()
    return db


class BoardTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="phone_boards_test_")
        self.root = Path(self._tmp.name) / "kanban"
        self.db = _make_board(self.root, "alpha")
        self.env = mock.patch.dict(os.environ, {"PHONE_BRIDGE_KANBAN_DIR": str(self.root)})
        self.env.start()

    def tearDown(self) -> None:
        self.env.stop()
        self._tmp.cleanup()

    # -- boards ---------------------------------------------------------
    def test_board_list_comes_from_board_json(self):
        boards = phone_boards.list_boards()
        self.assertEqual([b["slug"] for b in boards], ["alpha"])
        self.assertEqual(boards[0]["name"], "Alpha Board")
        self.assertEqual(boards[0]["task_count"], len(TASKS))
        self.assertFalse(boards[0]["archived"])

    def test_current_board_file_names_the_default(self):
        (self.root / "current").write_text("alpha\n", "utf-8")
        self.assertEqual(phone_boards.current_board(), "alpha")

    def test_current_board_symlink_names_the_default(self):
        (self.root / "current").symlink_to(self.root / "boards" / "alpha")
        self.assertEqual(phone_boards.current_board(), "alpha")

    def test_no_boards_at_all_is_an_empty_page_not_an_error(self):
        empty = Path(self._tmp.name) / "empty"
        with mock.patch.dict(os.environ, {"PHONE_BRIDGE_KANBAN_DIR": str(empty)}):
            page = phone_boards.read_board()
        self.assertEqual(page["items"], [])
        self.assertIsNone(page["board"])
        self.assertEqual(page["boards"], [])

    def test_unknown_board_is_404(self):
        with self.assertRaises(phone_boards.Rejected) as caught:
            phone_boards.read_board(board="ghost")
        self.assertEqual(caught.exception.status, 404)
        self.assertEqual(caught.exception.code, "KANBAN_BOARD_NOT_FOUND")

    def test_board_slug_cannot_walk_out_of_the_boards_dir(self):
        for bad in ("../alpha", "alpha/../beta", ".hidden", "Alpha", "a" * 80):
            with self.assertRaises(phone_boards.Rejected) as caught:
                phone_boards.read_board(board=bad)
            self.assertEqual(caught.exception.status, 400, bad)

    # -- card list ------------------------------------------------------
    def test_list_projects_the_rows_the_phone_shows(self):
        page = phone_boards.read_board(board="alpha")
        self.assertEqual(page["board"], "alpha")
        self.assertEqual([t["id"] for t in page["items"]], ["t_ccc333", "t_aaa111", "t_bbb222"])
        card = page["items"][1]
        self.assertEqual(set(card), {"id", "title", "status", "assignee", "priority", "created_at",
                                     "updated_at", "parent_count", "child_count", "comment_count"})
        self.assertEqual(card["title"], "Read-only kanban")
        self.assertEqual(card["status"], "running")
        self.assertEqual(card["assignee"], "mate-dev")
        self.assertEqual(card["priority"], 50)
        self.assertEqual((card["parent_count"], card["child_count"], card["comment_count"]), (1, 2, 3))

    def test_updated_at_is_the_newest_audit_stamp(self):
        page = phone_boards.read_board(board="alpha")
        by_id = {t["id"]: t for t in page["items"]}
        # t_aaa111: last heartbeat (T0+200) is newer than started_at (T0+60)
        self.assertEqual(by_id["t_aaa111"]["updated_at"], phone_boards._iso(T0 + 200))
        # completed beats every earlier stamp; no events at all for this card
        self.assertEqual(by_id["t_ccc333"]["updated_at"], phone_boards._iso(T0 - 700))
        self.assertEqual(by_id["t_bbb222"]["updated_at"], phone_boards._iso(T0 - 500))

    def test_archived_cards_are_hidden_unless_asked_for(self):
        page = phone_boards.read_board(board="alpha")
        self.assertNotIn("t_ddd444", [t["id"] for t in page["items"]])
        archived = phone_boards.read_board(board="alpha", status="archived")
        self.assertEqual([t["id"] for t in archived["items"]], ["t_ddd444"])

    def test_status_filter_and_counts(self):
        page = phone_boards.read_board(board="alpha", status="todo")
        self.assertEqual([t["id"] for t in page["items"]], ["t_bbb222"])
        self.assertEqual(page["status"], "todo")
        # counts describe the whole board, not the filtered page
        self.assertEqual(page["counts"], {"running": 1, "todo": 1, "done": 1, "archived": 1})

    def test_unknown_status_is_refused(self):
        with self.assertRaises(phone_boards.Rejected) as caught:
            phone_boards.read_board(board="alpha", status="invented")
        self.assertEqual(caught.exception.status, 400)

    def test_limit_is_capped_and_validated(self):
        self.assertEqual(len(phone_boards.read_board(board="alpha", limit="1")["items"]), 1)
        for bad in ("0", "-3", "many"):
            with self.assertRaises(phone_boards.Rejected) as caught:
                phone_boards.read_board(board="alpha", limit=bad)
            self.assertEqual(caught.exception.status, 400, bad)

    def test_broken_schema_degrades_to_an_empty_list(self):
        _make_board(self.root, "broken", broken=True)
        page = phone_boards.read_board(board="broken")
        self.assertEqual(page["items"], [])
        self.assertEqual(page["counts"], {})
        self.assertEqual(page["board"], "broken")
        # …while the healthy board next to it is unaffected
        self.assertEqual(len(phone_boards.read_board(board="alpha")["items"]), 3)

    def test_board_is_only_ever_read(self):
        with self.assertRaises(sqlite3.OperationalError):
            conn = phone_boards._connect(self.db)
            conn.execute("INSERT INTO task_comments(task_id,author,body,created_at)"
                         " VALUES ('t_aaa111','phone','should fail',1)")

    # -- card detail ----------------------------------------------------
    def test_detail_carries_body_summary_and_timeline(self):
        detail = phone_boards.read_task(None, "alpha", "t_ccc333")
        self.assertEqual(detail["task"]["id"], "t_ccc333")
        self.assertEqual(detail["task"]["body"], "body of t_ccc333")
        self.assertEqual(detail["task"]["comment_count"], 0)
        self.assertFalse(detail["task"]["body_truncated"])
        self.assertEqual(detail["last_run"]["summary"], "fresh summary")
        self.assertEqual(detail["last_run"]["outcome"], "completed")
        self.assertEqual(detail["parents"][0]["id"], "t_aaa111")
        self.assertEqual(detail["children"], [])
        self.assertEqual(detail["columns"][0], "triage")

    def test_detail_links_and_comment_order(self):
        detail = phone_boards.read_task(None, "alpha", "t_aaa111")
        self.assertEqual(detail["task"]["comment_count"], 3)
        self.assertEqual([p["id"] for p in detail["parents"]], ["t_bbb222"])
        self.assertEqual([c["id"] for c in detail["children"]], ["t_ccc333", "t_ddd444"])
        self.assertEqual([c["body"] for c in detail["comments"]], ["first", "second", "y" * phone_boards.COMMENT_CHARS])
        self.assertEqual(detail["comments"][0]["author"], "mate-dev")

    def test_detail_truncates_long_text(self):
        detail = phone_boards.read_task(None, "alpha", "t_aaa111")
        self.assertEqual(len(detail["comments"][2]["body"]), phone_boards.COMMENT_CHARS)
        conn = sqlite3.connect(self.db)
        conn.execute("UPDATE tasks SET body = ? WHERE id = 't_aaa111'", ("x" * (phone_boards.BODY_CHARS + 10),))
        conn.commit()
        conn.close()
        detail = phone_boards.read_task(None, "alpha", "t_aaa111")
        self.assertTrue(detail["task"]["body_truncated"])
        self.assertEqual(len(detail["task"]["body"]), phone_boards.BODY_CHARS)

    def test_detail_without_a_run_reports_none(self):
        detail = phone_boards.read_task(None, "alpha", "t_aaa111")
        self.assertIsNone(detail["last_run"])

    def test_detail_unknown_task_is_404(self):
        with self.assertRaises(phone_boards.Rejected) as caught:
            phone_boards.read_task(None, "alpha", "t_zzz999")
        self.assertEqual(caught.exception.code, "KANBAN_TASK_NOT_FOUND")

    def test_detail_bad_task_id_is_400(self):
        with self.assertRaises(phone_boards.Rejected) as caught:
            phone_boards.read_task(None, "alpha", "../tasks")
        self.assertEqual(caught.exception.status, 400)

    def test_detail_on_broken_board_is_a_503_not_a_crash(self):
        _make_board(self.root, "broken", broken=True)
        with self.assertRaises(phone_boards.Rejected) as caught:
            phone_boards.read_task(None, "broken", "t_aaa111")
        self.assertEqual(caught.exception.status, 503)
        self.assertEqual(caught.exception.code, "KANBAN_BOARD_UNREADABLE")


if __name__ == "__main__":
    unittest.main(verbosity=2)
