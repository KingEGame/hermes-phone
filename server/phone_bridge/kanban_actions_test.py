"""Tests for the kanban write path (``kanban_actions.py``), stdlib only.

    python3 -m unittest server/phone_bridge/kanban_actions_test.py
    python3 server/phone_bridge/kanban_actions_test.py

Hermetic: no real board is opened or written. Most tests run a FAKE ``hermes`` found through
``PATH`` (it records its argv and environment, then answers or hangs on demand); the board it is
"acting on" is a fixture sqlite file under a temp ``PHONE_BRIDGE_KANBAN_DIR``. One class drives the
REAL ``hermes kanban`` against a throw-away kanban home and is skipped when the CLI is absent.
"""
import asyncio
import json
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

try:                      # loaded as ``phone_bridge.kanban_actions_test``
    from . import boards as phone_boards
    from . import kanban_actions as ka
except ImportError:       # loaded from the file directly
    import boards as phone_boards  # type: ignore[no-redef]
    import kanban_actions as ka  # type: ignore[no-redef]

_SCRUB = ("HERMES_KANBAN_", "HERMES_DELEGATED_CHILD_CONTEXT", "PHONE_BRIDGE_HERMES_BIN", "PHONE_BRIDGE_KANBAN_DIR")


def _clean_env() -> dict:
    """Remember and drop the variables a kanban worker carries (they redirect or forbid CLI writes)."""
    saved = {k: os.environ.pop(k) for k in list(os.environ) if k.startswith(_SCRUB)}
    return saved


def run(coro):
    return asyncio.run(coro)


class ArgvTests(unittest.TestCase):
    def test_comment_text_rides_after_a_double_dash(self):
        argv = ka.comment_argv("hermes-phone", "t_ab12", "--help me; rm -rf /")
        self.assertEqual(argv, ["kanban", "--board", "hermes-phone", "comment", "--author", "phone",
                                "t_ab12", "--", "--help me; rm -rf /"])

    def test_ids_that_look_like_flags_are_refused(self):
        for bad in ("--help", "-x", "", "a b", "../x", "a;b"):
            with self.assertRaises(ka.Rejected) as cm:
                ka.comment_argv("hermes-phone", bad, "hi")
            self.assertEqual(cm.exception.status, 400, bad)
        for bad in ("--board", "Upper", "a/b", ""):
            with self.assertRaises(ka.Rejected) as cm:
                ka.comment_argv(bad, "t_1", "hi")
            self.assertEqual(cm.exception.status, 400, bad)

    def test_status_table(self):
        cases = {
            ("blocked", "ready", None): ["unblock", "t_1"],
            ("scheduled", "ready", None): ["unblock", "t_1"],
            ("blocked", "ready", "go"): ["unblock", "--reason=go", "t_1"],
            ("review", "ready", None): ["reopen-review", "t_1"],
            ("todo", "ready", None): ["promote", "t_1"],
            ("todo", "ready", "ok"): ["promote", "t_1", "--", "ok"],
            ("ready", "blocked", None): ["block", "t_1"],
            ("ready", "blocked", "need input"): ["block", "t_1", "--", "need input"],
            ("ready", "done", None): ["complete", "t_1"],
            ("ready", "done", "shipped"): ["complete", "--result=shipped", "t_1"],
            ("done", "archived", None): ["archive", "t_1"],
            ("ready", "archived", None): ["archive", "t_1"],
        }
        for (cur, to, note), tail in cases.items():
            self.assertEqual(ka.status_argv("b1", "t_1", cur, to, note), ["kanban", "--board", "b1"] + tail,
                             f"{cur}->{to}")

    def test_status_is_case_insensitive_on_the_target(self):
        self.assertEqual(ka.status_argv("b1", "t_1", "ready", " DONE ")[-2:], ["complete", "t_1"])

    def test_locked_targets_are_409(self):
        for to in ("review", "running", "scheduled", "Running"):
            with self.assertRaises(ka.Rejected) as cm:
                ka.status_argv("b1", "t_1", "ready", to)
            self.assertEqual((cm.exception.status, cm.exception.code), (409, "KANBAN_STATUS_LOCKED"), to)

    def test_verbless_targets_are_409_and_unknown_is_400(self):
        for to in ("todo", "triage"):
            with self.assertRaises(ka.Rejected) as cm:
                ka.status_argv("b1", "t_1", "ready", to)
            self.assertEqual((cm.exception.status, cm.exception.code), (409, "KANBAN_STATUS_UNSUPPORTED"))
        for to in ("", "flying", "'; drop"):
            with self.assertRaises(ka.Rejected) as cm:
                ka.status_argv("b1", "t_1", "ready", to)
            self.assertEqual(cm.exception.status, 400, to)

    def test_no_change_and_dead_ends_are_409(self):
        for cur, to in (("ready", "ready"), ("done", "done"), ("done", "blocked"), ("archived", "ready"),
                        ("done", "ready"), ("running", "ready")):
            with self.assertRaises(ka.Rejected) as cm:
                ka.status_argv("b1", "t_1", cur, to)
            self.assertEqual(cm.exception.status, 409, f"{cur}->{to}")

    def test_create_argv(self):
        argv = ka.create_argv("b1", {"title": "  -dash title ", "body": "--flag\nline2", "assignee": "mate-dev",
                                     "priority": 3, "parent": ["t_a", "t_b"], "triage": True})
        self.assertEqual(argv, ["kanban", "--board", "b1", "create", "--json", "--created-by=phone",
                                "--body=--flag\nline2", "--assignee=mate-dev", "--priority=3",
                                "--parent=t_a", "--parent=t_b", "--triage", "--", "-dash title"])
        self.assertEqual(ka.create_argv("b1", {"title": "x", "parent": "t_a", "priority": "-2"}),
                         ["kanban", "--board", "b1", "create", "--json", "--created-by=phone",
                          "--priority=-2", "--parent=t_a", "--", "x"])

    def test_create_validation(self):
        bad = [{}, {"title": ""}, {"title": "   "}, {"title": 5}, {"title": "x" * 301}, {"title": "a\x00b"},
               {"title": "x", "body": "y" * 20001}, {"title": "x", "assignee": "--evil"},
               {"title": "x", "assignee": "a b"}, {"title": "x", "priority": "high"},
               {"title": "x", "priority": True}, {"title": "x", "priority": 10 ** 9},
               {"title": "x", "parent": "--help"}, {"title": "x", "parent": [5]},
               {"title": "x", "parent": ["t_%d" % i for i in range(11)]}, "title", None, []]
        for payload in bad:
            with self.assertRaises(ka.Rejected, msg=repr(payload)[:60]) as cm:
                ka.create_argv("b1", payload)
            self.assertEqual(cm.exception.status, 400)


class FakeHermes:
    """A ``hermes`` on PATH that records argv/env and answers per ``mode``."""

    def __init__(self, root: Path) -> None:
        self.bindir = root / "bin"
        self.bindir.mkdir()
        self.calls = root / "calls"
        self.calls.mkdir()
        self.mode = root / "mode"
        self.set_mode("ok")
        script = self.bindir / "hermes"
        script.write_text(
            "#!/bin/sh\n"
            f"n=$(ls '{self.calls}' | wc -l)\n"
            f"f='{self.calls}'/$n\n"
            "for a in \"$@\"; do printf '%s\\n' \"$a\"; done > \"$f.argv\"\n"
            "env | grep -E '^(HERMES_HOME|HERMES_KANBAN_|HERMES_DELEGATED_CHILD_CONTEXT)' | sort > \"$f.env\"\n"
            f"case \"$(cat '{self.mode}')\" in\n"
            "  ok) echo \"fake: $*\"; case \" $* \" in *' create '*) echo '{\"id\": \"t_new1\", \"title\": \"x\"}';; "
            "*' assignees '*) echo '[{\"name\": \"mate-dev\", \"on_disk\": true, \"counts\": {\"ready\": 2}}, "
            "{\"name\": \"--evil\", \"on_disk\": true}]';; esac; exit 0;;\n"
            "  fail) echo \"kanban: refused\"; exit 1;;\n"
            "  hang) exec sleep 30;;\n"
            "esac\n", "utf-8")
        script.chmod(script.stat().st_mode | stat.S_IXUSR)

    def set_mode(self, mode: str) -> None:
        self.mode.write_text(mode, "utf-8")

    def argv(self, n: int = -1) -> list:
        files = sorted(self.calls.glob("*.argv"), key=lambda p: int(p.stem))
        return files[n].read_text("utf-8").splitlines()

    def env(self, n: int = -1) -> str:
        files = sorted(self.calls.glob("*.env"), key=lambda p: int(p.stem))
        return files[n].read_text("utf-8")

    def count(self) -> int:
        return len(list(self.calls.glob("*.argv")))


class ActionTestCase(unittest.TestCase):
    """A fixture board tree + the fake CLI first on PATH."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="kanban_actions_"))
        self._saved_env = _clean_env()
        self._path = os.environ.get("PATH", "")
        self.fake = FakeHermes(self.tmp)
        os.environ["PATH"] = f"{self.fake.bindir}{os.pathsep}{self._path}"
        self.kdir = self.tmp / "kanban"
        os.environ["PHONE_BRIDGE_KANBAN_DIR"] = str(self.kdir)
        self.home = self.tmp / "home"
        self.home.mkdir()
        self.make_board("b1", {"t_ready": "ready", "t_blocked": "blocked", "t_run": "running",
                               "t_review": "review", "t_done": "done", "t_todo": "todo"})

    def tearDown(self):
        os.environ["PATH"] = self._path
        for k in list(os.environ):
            if k.startswith(_SCRUB):
                os.environ.pop(k)
        os.environ.update(self._saved_env)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def make_board(self, slug, cards):
        d = self.kdir / "boards" / slug
        d.mkdir(parents=True)
        (d / "board.json").write_text(json.dumps({"slug": slug}), "utf-8")
        c = sqlite3.connect(d / "kanban.db")
        c.execute("CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, status TEXT NOT NULL)")
        c.executemany("INSERT INTO tasks VALUES (?,?,?)", [(k, k, v) for k, v in cards.items()])
        c.commit()
        c.close()
        return d / "kanban.db"


class ActionTests(ActionTestCase):
    def test_comment_runs_the_cli_with_exact_args(self):
        res = run(ka.add_comment(self.home, "b1", "t_ready", {"body": "  --looks like a flag  "}))
        self.assertTrue(res["ok"])
        self.assertEqual(res["taskId"], "t_ready")
        self.assertEqual(self.fake.argv(), ["kanban", "--board", "b1", "comment", "--author", "phone",
                                            "t_ready", "--", "--looks like a flag"])

    def test_child_env_has_no_worker_markers_and_the_bridge_home(self):
        os.environ["HERMES_KANBAN_TASK"] = "t_worker"
        os.environ["HERMES_KANBAN_BOARD"] = "other"
        os.environ["HERMES_DELEGATED_CHILD_CONTEXT"] = "/x"
        run(ka.add_comment(self.home, "b1", "t_ready", {"body": "hi"}))
        env = self.fake.env()
        self.assertNotIn("HERMES_KANBAN_TASK", env)
        self.assertNotIn("HERMES_KANBAN_BOARD=other", env)
        self.assertNotIn("HERMES_DELEGATED_CHILD_CONTEXT", env)
        self.assertIn(f"HERMES_HOME={self.home}", env)
        # A fixture tree is also where the CLI is pointed, never the real shared boards.
        self.assertIn(f"HERMES_KANBAN_HOME={self.tmp}", env)

    def test_comment_validation(self):
        for payload in ({}, {"body": ""}, {"body": "  "}, {"body": 5}, {"body": "a\x00b"},
                        {"body": "x" * 8001}, "text"):
            with self.assertRaises(ka.Rejected, msg=repr(payload)[:40]) as cm:
                run(ka.add_comment(self.home, "b1", "t_ready", payload))
            self.assertEqual(cm.exception.status, 400)
        self.assertEqual(self.fake.count(), 0)

    def test_unknown_card_and_board_are_404_without_running_the_cli(self):
        with self.assertRaises(ka.Rejected) as cm:
            run(ka.add_comment(self.home, "b1", "t_ghost", {"body": "hi"}))
        self.assertEqual((cm.exception.status, cm.exception.code), (404, "KANBAN_TASK_NOT_FOUND"))
        with self.assertRaises(phone_boards.Rejected) as cm2:
            run(ka.add_comment(self.home, "nope", "t_ready", {"body": "hi"}))
        self.assertEqual(cm2.exception.status, 404)
        self.assertEqual(self.fake.count(), 0)

    def test_requeue_comments_then_reclaims_a_running_card(self):
        res = run(ka.add_comment(self.home, "b1", "t_run", {"body": "redo it", "requeue": True}))
        self.assertTrue(res["ok"])
        self.assertEqual(self.fake.count(), 2)
        self.assertEqual(self.fake.argv(0)[3:5], ["comment", "--author"])
        self.assertEqual(self.fake.argv(1)[:4], ["kanban", "--board", "b1", "reclaim"])
        self.assertEqual(self.fake.argv(1)[-1], "t_run")

    def test_requeue_on_a_card_that_is_not_running_is_409(self):
        with self.assertRaises(ka.Rejected) as cm:
            run(ka.add_comment(self.home, "b1", "t_ready", {"body": "x", "requeue": True}))
        self.assertEqual((cm.exception.status, cm.exception.code), (409, "KANBAN_NOT_RUNNING"))
        self.assertEqual(self.fake.count(), 0)

    def test_status_reads_the_card_and_picks_the_verb(self):
        res = run(ka.set_status(self.home, "b1", "t_blocked", {"to": "ready", "note": "unstuck"}))
        self.assertTrue(res["ok"])
        self.assertEqual((res["from"], res["to"]), ("blocked", "ready"))
        self.assertEqual(self.fake.argv(), ["kanban", "--board", "b1", "unblock", "--reason=unstuck", "t_blocked"])
        run(ka.set_status(self.home, "b1", "t_todo", {"to": "ready"}))
        self.assertEqual(self.fake.argv(), ["kanban", "--board", "b1", "promote", "t_todo"])
        run(ka.set_status(self.home, "b1", "t_review", {"to": "ready"}))
        self.assertEqual(self.fake.argv()[3], "reopen-review")
        run(ka.set_status(self.home, "b1", "t_done", {"to": "archived"}))
        self.assertEqual(self.fake.argv()[3], "archive")

    def test_locked_targets_never_reach_the_cli(self):
        for to in ("review", "running", "scheduled"):
            with self.assertRaises(ka.Rejected) as cm:
                run(ka.set_status(self.home, "b1", "t_ready", {"to": to}))
            self.assertEqual((cm.exception.status, cm.exception.code), (409, "KANBAN_STATUS_LOCKED"), to)
        with self.assertRaises(ka.Rejected) as cm:  # also refused for a card that does not exist: no board read
            run(ka.set_status(self.home, "b1", "t_ghost", {"to": "running"}))
        self.assertEqual(cm.exception.status, 409)
        self.assertEqual(self.fake.count(), 0)

    def test_status_validation(self):
        for payload in ({}, {"to": ""}, {"to": 3}, {"to": "flying"}, {"to": "ready", "note": "x" * 2001}, [], None):
            with self.assertRaises(ka.Rejected, msg=repr(payload)) as cm:
                run(ka.set_status(self.home, "b1", "t_ready", payload))
            self.assertEqual(cm.exception.status, 400)
        with self.assertRaises(ka.Rejected) as cm:
            run(ka.set_status(self.home, "b1", "t_ready", {"to": "ready"}))
        self.assertEqual(cm.exception.status, 409)  # already ready
        self.assertEqual(self.fake.count(), 0)

    def test_a_cli_refusal_is_ok_false_with_its_own_words(self):
        self.fake.set_mode("fail")
        res = run(ka.set_status(self.home, "b1", "t_ready", {"to": "blocked", "note": "why"}))
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], 1)
        self.assertIn("refused", res["stdout_tail"])
        self.assertFalse(res["timedOut"])

    def test_create_returns_the_new_id_and_passes_every_field(self):
        res = run(ka.create_card(self.home, "b1", {"title": "New card", "body": "details", "assignee": "mate-dev",
                                                   "priority": 5, "parent": "t_ready"}))
        self.assertTrue(res["ok"])
        self.assertEqual(res["taskId"], "t_new1")
        self.assertEqual(self.fake.argv(), ["kanban", "--board", "b1", "create", "--json", "--created-by=phone",
                                            "--body=details", "--assignee=mate-dev", "--priority=5",
                                            "--parent=t_ready", "--", "New card"])

    def test_create_on_unknown_board_is_404_and_bad_input_never_runs(self):
        with self.assertRaises(phone_boards.Rejected) as cm:
            run(ka.create_card(self.home, "nope", {"title": "x"}))
        self.assertEqual(cm.exception.status, 404)
        with self.assertRaises(ka.Rejected):
            run(ka.create_card(self.home, "b1", {"title": ""}))
        self.assertEqual(self.fake.count(), 0)

    def test_assignees_parses_the_cli_list_and_drops_odd_names(self):
        res = run(ka.assignees(self.home, "b1"))
        self.assertTrue(res["ok"])
        self.assertEqual(res["items"], [{"name": "mate-dev", "onDisk": True, "counts": {"ready": 2}}])
        self.assertEqual(self.fake.argv(), ["kanban", "--board", "b1", "assignees", "--json"])
        run(ka.assignees(self.home))
        self.assertEqual(self.fake.argv(), ["kanban", "assignees", "--json"])
        with self.assertRaises(ka.Rejected):
            run(ka.assignees(self.home, "--board"))

    def test_timeout_kills_the_child_and_reports_it(self):
        self.fake.set_mode("hang")
        started = time.monotonic()
        res = run(ka.run_cli(["kanban", "--board", "b1", "comment", "t_ready", "x"], home=self.home, timeout=0.5))
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual((res["ok"], res["timedOut"], res["code"]), (False, True, None))
        self.assertIn("did not answer", res["stdout_tail"])

    def test_timeout_constant_is_thirty_seconds(self):
        self.assertEqual(ka.TIMEOUT_S, 30.0)

    def test_a_missing_cli_is_503(self):
        os.environ["PATH"] = str(self.tmp / "empty")
        real = ka.Path.home
        ka.Path.home = staticmethod(lambda: self.tmp / "nohome")  # type: ignore[method-assign]
        try:
            with self.assertRaises(ka.Rejected) as cm:
                run(ka.add_comment(self.home, "b1", "t_ready", {"body": "hi"}))
        finally:
            ka.Path.home = real  # type: ignore[method-assign]
        self.assertEqual((cm.exception.status, cm.exception.code), (503, "KANBAN_CLI_MISSING"))


def _real_cli():
    for cand in (shutil.which("hermes"), str(Path.home() / ".hermes" / "hermes-agent" / ".hermes" / "bin" / "hermes")):
        if cand and Path(cand).is_file() and os.access(cand, os.X_OK):
            return cand
    return None


@unittest.skipUnless(_real_cli() and os.environ.get("KANBAN_ACTIONS_NO_REAL_CLI") != "1",
                     "the real hermes CLI is not installed here")
class RealCliTests(unittest.TestCase):
    """The same actions through the REAL ``hermes kanban``, on a throw-away kanban home."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="kanban_actions_real_"))
        cls._saved = _clean_env()
        cls.home = cls.tmp / "home"
        cls.home.mkdir()
        os.environ["PHONE_BRIDGE_KANBAN_DIR"] = str(cls.tmp / "kanban")
        env = ka.child_env(cls.home)
        out = subprocess.run([_real_cli(), "kanban", "boards", "create", "itest"], env=env, capture_output=True,
                             text=True, timeout=60)
        if out.returncode != 0:
            raise unittest.SkipTest(f"cannot create a throw-away board: {out.stdout[-200:]}{out.stderr[-200:]}")
        # Never reach the real shared boards by accident.
        assert str(cls.tmp) in (cls.tmp / "kanban" / "boards" / "itest" / "kanban.db").as_posix()
        assert (cls.tmp / "kanban" / "boards" / "itest" / "kanban.db").is_file()

    @classmethod
    def tearDownClass(cls):
        for k in list(os.environ):
            if k.startswith(_SCRUB):
                os.environ.pop(k)
        os.environ.update(cls._saved)
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def card(self, tid):
        return phone_boards.read_task(self.home, "itest", tid)

    def test_create_comment_and_walk_the_status_table(self):
        made = run(ka.create_card(self.home, "itest", {"title": "-dash title", "body": "--flag-like\nbody",
                                                       "priority": 4}))
        self.assertTrue(made["ok"], made)
        tid = made["taskId"]
        self.assertRegex(tid, r"^t_[0-9a-f]+$")
        detail = self.card(tid)
        self.assertEqual(detail["task"]["title"], "-dash title")
        self.assertEqual(detail["task"]["body"], "--flag-like\nbody")
        self.assertEqual(detail["task"]["priority"], 4)

        said = run(ka.add_comment(self.home, "itest", tid, {"body": "--help is just text"}))
        self.assertTrue(said["ok"], said)
        comments = self.card(tid)["comments"]
        self.assertEqual([(c["author"], c["body"]) for c in comments], [("phone", "--help is just text")])

        blocked = run(ka.set_status(self.home, "itest", tid, {"to": "blocked", "note": "waiting for the owner"}))
        self.assertTrue(blocked["ok"], blocked)
        self.assertEqual(self.card(tid)["task"]["status"], "blocked")

        with self.assertRaises(ka.Rejected) as cm:
            run(ka.set_status(self.home, "itest", tid, {"to": "running"}))
        self.assertEqual(cm.exception.status, 409)
        self.assertEqual(self.card(tid)["task"]["status"], "blocked")

        back = run(ka.set_status(self.home, "itest", tid, {"to": "ready"}))
        self.assertTrue(back["ok"], back)
        self.assertEqual(self.card(tid)["task"]["status"], "ready")

        done = run(ka.set_status(self.home, "itest", tid, {"to": "done", "note": "finished"}))
        self.assertTrue(done["ok"], done)
        self.assertEqual(self.card(tid)["task"]["status"], "done")

        gone = run(ka.set_status(self.home, "itest", tid, {"to": "archived"}))
        self.assertTrue(gone["ok"], gone)
        self.assertEqual(self.card(tid)["task"]["status"], "archived")

    def test_triage_card_has_no_cli_way_to_ready_and_is_left_alone(self):
        made = run(ka.create_card(self.home, "itest", {"title": "needs spec", "triage": True}))
        self.assertTrue(made["ok"], made)
        tid = made["taskId"]
        self.assertEqual(self.card(tid)["task"]["status"], "triage")
        with self.assertRaises(ka.Rejected) as cm:
            run(ka.set_status(self.home, "itest", tid, {"to": "ready"}))
        self.assertEqual((cm.exception.status, cm.exception.code), (409, "KANBAN_STATUS_UNSUPPORTED"))
        self.assertEqual(self.card(tid)["task"]["status"], "triage")

    def test_a_promote_the_cli_refuses_comes_back_ok_false(self):
        parent = run(ka.create_card(self.home, "itest", {"title": "parent"}))["taskId"]
        child = run(ka.create_card(self.home, "itest", {"title": "child", "parent": parent}))
        self.assertTrue(child["ok"], child)
        status = self.card(child["taskId"])["task"]["status"]
        self.assertEqual(status, "todo")  # the parent is still open
        # The note starts with dashes: it must reach the CLI as a reason, not be parsed as an option.
        res = run(ka.set_status(self.home, "itest", child["taskId"], {"to": "ready", "note": "--please"}))
        self.assertEqual(self.card(child["taskId"])["task"]["status"], "todo")
        self.assertFalse(res["ok"], res)
        self.assertNotIn("usage:", res["stdout_tail"])
        self.assertNotIn("unrecognized", res["stdout_tail"])
        self.assertTrue(res["stdout_tail"])

    def test_assignees_lists_profiles(self):
        res = run(ka.assignees(self.home, "itest"))
        self.assertTrue(res["ok"], res)
        self.assertTrue(all(set(i) == {"name", "onDisk", "counts"} for i in res["items"]))


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0]] + sys.argv[1:])
