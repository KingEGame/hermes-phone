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

    def test_legacy_schema_serves_the_legacy_payload(self):
        """A board this Hermes cannot map (reduced schema) must read exactly as before: desktop false."""
        page = phone_boards.read_board(board="alpha")
        self.assertIs(page["desktop"], False)
        self.assertIsNone(page["latest_event_id"])
        self.assertEqual(page["assignees"], ["mate-dev"])
        self.assertEqual(set(page["items"][0]), {"id", "title", "status", "assignee", "priority", "created_at",
                                                 "updated_at", "parent_count", "child_count", "comment_count"})
        detail = phone_boards.read_task(None, "alpha", "t_aaa111")
        self.assertIs(detail["desktop"], False)
        self.assertNotIn("events", detail)

    def test_comments_carry_the_epoch_beside_the_iso_stamp(self):
        comments = phone_boards.read_task(None, "alpha", "t_aaa111")["comments"]
        self.assertEqual(comments[0]["created_at_ts"], T0 + 100)
        self.assertEqual(comments[0]["created_at"], phone_boards._iso(T0 + 100))

    def test_a_cell_with_invalid_utf8_does_not_take_the_list_down(self):
        conn = sqlite3.connect(self.db)
        conn.execute("UPDATE tasks SET title = CAST(x'4f6bff21' AS TEXT) WHERE id = 't_bbb222'")
        conn.commit()
        conn.close()
        page = phone_boards.read_board(board="alpha")
        self.assertEqual(len(page["items"]), 3)

    # -- worker log -----------------------------------------------------
    def _log(self, name: str, data: bytes) -> Path:
        logs = self.db.parent / "logs"
        logs.mkdir(exist_ok=True)
        path = logs / f"{name}.log"
        path.write_bytes(data)
        return path

    def test_log_of_a_card_that_never_ran_is_empty_not_an_error(self):
        res = phone_boards.read_log(None, "alpha", "t_aaa111")
        self.assertEqual((res["exists"], res["content"], res["size_bytes"], res["truncated"]), (False, "", 0, False))

    def test_log_returns_the_tail_cut_at_a_line_boundary(self):
        lines = [f"line {i:04d} " + "x" * 20 for i in range(200)]
        self._log("t_aaa111", ("\n".join(lines) + "\n").encode())
        res = phone_boards.read_log(None, "alpha", "t_aaa111", tail=300)
        self.assertTrue(res["exists"])
        self.assertTrue(res["truncated"])
        self.assertLessEqual(len(res["content"].encode()), 300)
        self.assertTrue(res["content"].startswith("line "), res["content"][:20])
        self.assertTrue(res["content"].endswith(lines[-1] + "\n"))
        self.assertEqual(res["size_bytes"], sum(len(x) + 1 for x in lines))

    def test_log_default_window_and_hard_cap(self):
        self._log("t_aaa111", b"y\n" * 60000)                       # 120 KB
        default = phone_boards.read_log(None, "alpha", "t_aaa111")
        self.assertLessEqual(len(default["content"].encode()), phone_boards.LOG_DEFAULT_TAIL)
        self.assertTrue(default["truncated"])
        huge = phone_boards.read_log(None, "alpha", "t_aaa111", tail="999999999")
        self.assertLessEqual(len(huge["content"].encode()), phone_boards.LOG_MAX_TAIL)
        self.assertGreater(len(huge["content"].encode()), phone_boards.LOG_DEFAULT_TAIL)

    def test_short_log_comes_whole(self):
        self._log("t_aaa111", "привет\nworld\n".encode())
        res = phone_boards.read_log(None, "alpha", "t_aaa111")
        self.assertEqual((res["content"], res["truncated"]), ("привет\nworld\n", False))

    def test_log_with_invalid_utf8_is_decoded_lossily(self):
        self._log("t_aaa111", b"ok \xff\xfe done\n")
        self.assertEqual(phone_boards.read_log(None, "alpha", "t_aaa111")["content"], "ok \ufffd\ufffd done\n")

    def test_log_never_reveals_the_path_and_refuses_a_symlink_out(self):
        outside = Path(self._tmp.name) / "secret.txt"
        outside.write_text("do not read", "utf-8")
        logs = self.db.parent / "logs"
        logs.mkdir()
        (logs / "t_aaa111.log").symlink_to(outside)
        res = phone_boards.read_log(None, "alpha", "t_aaa111")
        self.assertFalse(res["exists"])
        self.assertNotIn("do not read", json.dumps(res))
        self._log("t_bbb222", b"fine\n")
        self.assertNotIn("path", phone_boards.read_log(None, "alpha", "t_bbb222"))
        self.assertNotIn(self._tmp.name, json.dumps(phone_boards.read_log(None, "alpha", "t_bbb222")))

    def test_log_validation(self):
        for bad in ("abc", "0", "-5", "1.5"):
            with self.assertRaises(phone_boards.Rejected) as caught:
                phone_boards.read_log(None, "alpha", "t_aaa111", tail=bad)
            self.assertEqual(caught.exception.status, 400, bad)
        with self.assertRaises(phone_boards.Rejected) as caught:
            phone_boards.read_log(None, "alpha", "../x")
        self.assertEqual(caught.exception.status, 400)
        with self.assertRaises(phone_boards.Rejected) as caught:
            phone_boards.read_log(None, "alpha", "t_zzz999")
        self.assertEqual(caught.exception.code, "KANBAN_TASK_NOT_FOUND")
        with self.assertRaises(phone_boards.Rejected) as caught:
            phone_boards.read_log(None, "ghost", "t_aaa111")
        self.assertEqual(caught.exception.code, "KANBAN_BOARD_NOT_FOUND")
        _make_board(self.root, "broken", broken=True)
        with self.assertRaises(phone_boards.Rejected) as caught:
            phone_boards.read_log(None, "broken", "t_aaa111")
        self.assertEqual(caught.exception.status, 503)


# Env a kanban worker/dispatcher exports: with them set, ``kanban_db_connect.connect`` treats this
# process as a fenced descendant and refuses to write a fixture board, and path helpers follow the pin.
_HERMES_ENV_SCRUB = ("HERMES_KANBAN_DB", "HERMES_KANBAN_BOARD", "HERMES_KANBAN_TASK", "HERMES_KANBAN_WORKSPACE",
                     "HERMES_KANBAN_WORKSPACES_ROOT", "HERMES_KANBAN_ATTACHMENTS_ROOT", "HERMES_KANBAN_BRANCH",
                     "HERMES_DELEGATED_CHILD_CONTEXT")


def _hermes_available() -> bool:
    return phone_boards.boards_desktop.hermes() is not None


@unittest.skipUnless(_hermes_available(), "needs the gateway interpreter (hermes_cli); skipped in CI")
class DesktopPayloadTest(unittest.TestCase):
    """The desktop-parity fields, on a board written by Hermes' own kanban_db (real schema)."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="phone_boards_desktop_")
        tmp = Path(self._tmp.name)
        self.root = tmp / "kanban"
        self.home = tmp / "home"
        self.home.mkdir()
        self.env = mock.patch.dict(os.environ, {"HERMES_HOME": str(self.home),
                                                "PHONE_BRIDGE_KANBAN_DIR": str(self.root)})
        self.env.start()
        for key in _HERMES_ENV_SCRUB:
            os.environ.pop(key, None)
        self.addCleanup(self.env.stop)
        self.addCleanup(self._tmp.cleanup)
        self.db = self._build()

    def _build(self) -> Path:
        from hermes_cli import kanban_db as kb, kanban_db_connect as kbc
        board = self.root / "boards" / "real"
        board.mkdir(parents=True)
        (board / "board.json").write_text(json.dumps({"slug": "real", "name": "Real"}), "utf-8")
        db = board / "kanban.db"
        conn = kbc.connect(db_path=db)
        try:
            self.t_parent = kb.create_task(conn, title="Parent", assignee="mate-dev", priority=5)
            kb.claim_task(conn, self.t_parent)
            kb.complete_task(conn, self.t_parent, summary="Parent shipped", result="r", force=True)
            self.t_run = kb.create_task(conn, title="Running child", body="b" * 500, assignee="mate-dev",
                                      parents=[self.t_parent], priority=50)
            self.t_blocked = kb.create_task(conn, title="Blocked child", assignee="mate-dev", parents=[self.t_parent])
            kb.claim_task(conn, self.t_run)
            kb.add_comment(conn, self.t_run, "user", "hello from the phone")
            kb.add_attachment(conn, self.t_run, filename="spec.txt", stored_path="/tmp/private/spec.txt",
                              content_type="text/plain", size=3, uploaded_by="user")
            kb.block_task(conn, self.t_blocked, reason="need an answer", kind="needs_input")
        finally:
            conn.close()
        return db

    def _digest(self) -> dict[str, bytes]:
        # The main file only: a WAL board grows a ``-shm`` index next to it for ANY reader (the dispatcher's
        # own dashboard included); what must never change is the database itself.
        return {self.db.name: self.db.read_bytes()}

    def test_list_cards_carry_the_desktop_fields(self):
        page = phone_boards.read_board(board="real")
        self.assertIs(page["desktop"], True)
        cards = {c["id"]: c for c in page["items"]}
        self.assertEqual(set(cards), {self.t_parent, self.t_run, self.t_blocked})
        run = cards[self.t_run]
        self.assertEqual(run["status"], "running")
        self.assertIsInstance(run["current_run_started_at"], int)
        self.assertEqual(run["link_counts"], {"parents": 1, "children": 0})
        self.assertIsNone(run["progress"])
        self.assertIn("warnings", run)
        self.assertEqual(len(run["body"]), 200)                    # a list card never carries the full body
        self.assertTrue(run["body_truncated"])
        for key in ("block_kind", "last_heartbeat_at", "age", "session_id", "workspace_kind", "tenant"):
            self.assertIn(key, run)
        parent = cards[self.t_parent]
        self.assertEqual(parent["latest_summary"], "Parent shipped")
        self.assertEqual(parent["progress"], {"done": 0, "total": 2})
        self.assertEqual(parent["link_counts"], {"parents": 0, "children": 2})
        blocked = cards[self.t_blocked]
        self.assertEqual(blocked["status"], "blocked")
        self.assertEqual(blocked["block_kind"], "needs_input")

    def test_older_fields_keep_their_name_and_type(self):
        page = phone_boards.read_board(board="real")
        run = {c["id"]: c for c in page["items"]}[self.t_run]
        self.assertIsInstance(run["created_at"], str)               # ISO-8601, as the first APK parses it
        self.assertTrue(run["created_at"].endswith("+00:00"))
        self.assertIsInstance(run["created_at_ts"], int)             # the desktop's epoch seconds
        self.assertIsInstance(run["updated_at"], str)
        for key in ("parent_count", "child_count", "comment_count"):
            self.assertIsInstance(run[key], int)
        self.assertEqual((run["parent_count"], run["comment_count"]), (1, 1))

    def test_page_level_extras(self):
        page = phone_boards.read_board(board="real")
        self.assertIsInstance(page["now"], int)
        self.assertIsInstance(page["tenants"], list)
        self.assertIn("mate-dev", page["assignees"])
        self.assertGreater(page["latest_event_id"], 0)
        self.assertEqual(page["columns"][0], "triage")             # the older list-of-names shape stays

    def test_private_fields_stay_on_the_pc(self):
        blob = json.dumps(phone_boards.read_board(board="real")) + json.dumps(
            phone_boards.read_task(None, "real", self.t_run))
        self.assertNotIn("claim_lock", blob)
        self.assertNotIn("/tmp/private", blob)                      # attachment stored_path
        self.assertNotIn(str(self.home), blob)

    def test_detail_has_events_runs_attachments_links_diagnostics(self):
        detail = phone_boards.read_task(None, "real", self.t_run)
        self.assertIs(detail["desktop"], True)
        self.assertEqual(detail["degraded"], [])
        self.assertEqual(detail["task"]["body"], "b" * 500)         # the older text fields are not replaced
        self.assertFalse(detail["task"]["body_truncated"])
        self.assertIsInstance(detail["task"]["current_run_started_at"], int)
        kinds = [e["kind"] for e in detail["events"]]
        self.assertIn("created", kinds)
        self.assertIn("claimed", kinds)
        self.assertEqual(sorted(e["created_at"] for e in detail["events"]), [e["created_at"] for e in detail["events"]])
        self.assertEqual(len(detail["runs"]), 1)
        run = detail["runs"][0]
        self.assertEqual((run["profile"], run["status"], run["task_id"]), ("mate-dev", "running", self.t_run))
        self.assertIsNone(run["ended_at"])
        self.assertNotIn("claim_lock", run)
        self.assertEqual([(a["filename"], a["size"], a["content_type"]) for a in detail["attachments"]],
                         [("spec.txt", 3, "text/plain")])
        self.assertNotIn("stored_path", detail["attachments"][0])
        self.assertEqual(detail["links"], {"parents": [self.t_parent], "children": []})
        self.assertEqual([t["id"] for t in detail["link_tasks"]], [self.t_parent])
        self.assertIsInstance(detail["diagnostics"], list)
        self.assertIsInstance(detail["comments"][0]["created_at_ts"], int)
        self.assertEqual(detail["comments"][0]["body"], "hello from the phone")
        self.assertEqual([p["id"] for p in detail["parents"]], [self.t_parent])   # older shape intact

    def test_detail_of_a_parent_has_child_results_and_progress(self):
        detail = phone_boards.read_task(None, "real", self.t_parent)
        self.assertEqual(detail["task"]["latest_summary"], "Parent shipped")
        self.assertEqual(detail["task"]["progress"], {"done": 0, "total": 2})
        self.assertEqual(sorted(c["id"] for c in detail["child_results"]), sorted([self.t_run, self.t_blocked]))
        self.assertEqual(sorted(detail["links"]["children"]), sorted([self.t_run, self.t_blocked]))

    def test_a_missing_section_degrades_alone(self):
        conn = sqlite3.connect(self.db)
        conn.execute("DROP TABLE task_attachments")
        conn.commit()
        conn.close()
        detail = phone_boards.read_task(None, "real", self.t_run)
        self.assertIs(detail["desktop"], True)
        self.assertEqual(detail["attachments"], [])
        self.assertEqual(detail["degraded"], ["attachments"])
        self.assertTrue(detail["events"])                          # the rest is untouched

    def test_events_and_runs_are_capped_and_blobs_bounded(self):
        conn = sqlite3.connect(self.db)
        conn.executemany("INSERT INTO task_events(task_id, kind, payload, created_at) VALUES (?,?,?,?)",
                         [(self.t_run, "heartbeat", json.dumps({"n": i, "pad": "p" * 10}), 2000000000 + i)
                          for i in range(300)])
        conn.execute("INSERT INTO task_events(task_id, kind, payload, created_at) VALUES (?,?,?,?)",
                     (self.t_run, "huge", json.dumps({"blob": "z" * 50000}), 2000001000))
        conn.commit()
        conn.close()
        events = phone_boards.read_task(None, "real", self.t_run)["events"]
        self.assertEqual(len(events), phone_boards.boards_desktop.MAX_EVENTS)
        self.assertEqual(events[-1]["kind"], "huge")                # the newest survive
        self.assertEqual(events[-1]["payload"]["truncated"], True)

    def test_reading_never_writes_the_board(self):
        before = self._digest()
        phone_boards.read_board(board="real")
        phone_boards.read_board(board="real", status="running")
        phone_boards.read_task(None, "real", self.t_run)
        phone_boards.read_task(None, "real", self.t_parent)
        phone_boards.read_log(None, "real", self.t_run)
        self.assertEqual(self._digest(), before)

    def test_no_hermes_means_the_legacy_payload(self):
        with mock.patch.object(phone_boards.boards_desktop, "hermes", return_value=None):
            page = phone_boards.read_board(board="real")
            detail = phone_boards.read_task(None, "real", self.t_run)
        self.assertIs(page["desktop"], False)
        self.assertEqual(set(page["items"][0]), {"id", "title", "status", "assignee", "priority", "created_at",
                                                 "updated_at", "parent_count", "child_count", "comment_count"})
        self.assertIs(detail["desktop"], False)
        self.assertEqual(detail["task"]["body"], "b" * 500)

    def test_a_hermes_that_moved_a_function_keeps_the_legacy_payload(self):
        from hermes_cli import kanban_db as kb
        with mock.patch.object(kb, "latest_summaries", side_effect=AttributeError("moved")):
            page = phone_boards.read_board(board="real")
        self.assertIs(page["desktop"], False)
        self.assertEqual(len(page["items"]), 3)
        with mock.patch.object(kb, "get_task", side_effect=RuntimeError("schema drift")):
            detail = phone_boards.read_task(None, "real", self.t_run)
        self.assertIs(detail["desktop"], False)
        self.assertEqual(detail["task"]["title"], "Running child")


if __name__ == "__main__":
    unittest.main(verbosity=2)
