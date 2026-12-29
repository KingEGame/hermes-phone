"""Unit tests for the read-only git view (``gitview.py``) — parsers, path policy, real repositories.

    python3 -m unittest server/phone_bridge/gitview_test.py
    python3 server/phone_bridge/gitview_test.py

The parsing half is pure. The repository half builds throwaway repos under a temp dir with real
``git`` (skipped when git is missing) so the porcelain/-z shapes are checked against git itself,
not against a string somebody typed once.
"""
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

try:                      # loaded as ``phone_bridge.gitview_test``
    from . import gitview as gv
except ImportError:       # loaded from the file directly
    import gitview as gv  # type: ignore[no-redef]

GIT = shutil.which("git")
_GIT_ENV = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
            "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"}


def _git(cwd, *args):
    # The fixture repo is a temp dir: drop GIT_DIR & co. (set when this runs from a git hook, e.g.
    # the pre-push release gate) so git never writes into the repository being pushed.
    env = {k: v for k, v in os.environ.items() if k not in gv._POISON}
    env.update(_GIT_ENV)
    return subprocess.run(["git", "-c", "core.quotepath=false", "-C", str(cwd), *args],
                          capture_output=True, env=env, check=False)


class StatusParsingTests(unittest.TestCase):
    def test_modified_untracked_and_deleted_letters(self):
        raw = b" M src/a.py\0?? new.txt\0 D gone.txt\0"
        rows = gv.parse_status_z(raw)
        self.assertEqual([(r["path"], r["status"], r["untracked"]) for r in rows],
                         [("src/a.py", "M", False), ("new.txt", "A", True), ("gone.txt", "D", False)])

    def test_staged_flag_reads_the_index_column(self):
        rows = gv.parse_status_z(b"MM both.txt\0 M work.txt\0A  added.txt\0")
        self.assertEqual([(r["path"], r["staged"]) for r in rows],
                         [("both.txt", True), ("work.txt", False), ("added.txt", True)])

    def test_rename_carries_the_old_path_on_its_own_record(self):
        rows = gv.parse_status_z(b"R  new/name.py\0old/name.py\0 M after.txt\0")
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["status"], "R")
        self.assertEqual(rows[0]["path"], "new/name.py")
        self.assertEqual(rows[0]["old"], "old/name.py")
        self.assertEqual(rows[1]["path"], "after.txt")

    def test_unmerged_states_collapse_to_u(self):
        for code in ("UU", "AA", "DD", "AU", "UD", "UA", "DU"):
            self.assertEqual(gv._status_letter(code), "U", code)

    def test_garbage_records_are_skipped(self):
        self.assertEqual(gv.parse_status_z(b"\0ab\0 M ok.txt\0"), [{
            "path": "ok.txt", "status": "M", "staged": False, "untracked": False, "old": None}])

    def test_counts_keep_untracked_separate_from_added(self):
        files = gv.parse_status_z(b" M a\0A  b\0?? c\0 D d\0R  e\0old-e\0")
        self.assertEqual(gv._counts(files),
                         {"modified": 1, "added": 1, "deleted": 1, "renamed": 1, "untracked": 1})

    def test_scope_strips_the_project_prefix_only(self):
        rows = gv.parse_status_z(b" M sub/a.py\0 M other/b.py\0R  sub/new.py\0sub/old.py\0")
        scoped = gv.scope(rows, "sub/")
        self.assertEqual([r["path"] for r in scoped], ["a.py", "new.py"])
        self.assertEqual(scoped[1]["old"], "old.py")

    def test_scope_without_a_prefix_keeps_everything(self):
        rows = gv.parse_status_z(b" M a.py\0")
        self.assertEqual(gv.scope(rows, ""), rows)


class DiffStatParsingTests(unittest.TestCase):
    def test_files_and_the_summary_line(self):
        text = (
            " server/adapter.py | 42 ++++++++++++++++++++++----\n"
            " docs/readme.md   |  3 ++-\n"
            " 2 files changed, 37 insertions(+), 8 deletions(-)\n"
        )
        rows = gv.parse_diff_stat(text)
        self.assertEqual([r["path"] for r in rows], ["server/adapter.py", "docs/readme.md"])
        self.assertEqual([r["changes"] for r in rows], [42, 3])
        self.assertEqual(rows[0]["bar"], "++++++++++++++++++++++----")
        self.assertFalse(rows[0]["binary"])

    def test_binary_and_rename_rows(self):
        text = (
            " assets/logo.png     | Bin 0 -> 4211 bytes\n"
            " old/name.py => new/name.py | 0\n"
        )
        rows = gv.parse_diff_stat(text)
        self.assertEqual(rows[0], {"path": "assets/logo.png", "changes": 0, "bar": "", "binary": True})
        self.assertEqual(rows[1]["path"], "old/name.py => new/name.py")
        self.assertEqual(rows[1]["changes"], 0)
        self.assertFalse(rows[1]["binary"])

    def test_a_path_containing_the_separator_survives(self):
        rows = gv.parse_diff_stat(" weird | name.txt | 2 +-\n")
        self.assertEqual(rows[0]["path"], "weird | name.txt")
        self.assertEqual(rows[0]["changes"], 2)

    def test_empty_and_noise_lines(self):
        self.assertEqual(gv.parse_diff_stat(""), [])
        self.assertEqual(gv.parse_diff_stat("\nnot a stat row\n"), [])


class PathPolicyTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(os.path.realpath(self._tmp.name))
        self.root = self.tmp / "project"
        (self.root / "src").mkdir(parents=True)
        (self.root / "src" / "a.py").write_text("x\n")
        (self.tmp / "outside.txt").write_text("secret\n")

    def tearDown(self):
        self._tmp.cleanup()

    def refused(self, raw, status):
        with self.assertRaises(gv.Rejected) as ctx:
            gv._resolve_inside(self.root, raw)
        self.assertEqual(ctx.exception.status, status)

    def test_inside_is_allowed(self):
        self.assertEqual(gv._resolve_inside(self.root, str(self.root / "src" / "a.py")),
                         self.root / "src" / "a.py")

    def test_dot_dot_and_absolute_outside_are_403(self):
        self.refused(str(self.root / ".." / "outside.txt"), 403)
        self.refused("/etc/passwd", 403)

    def test_symlink_out_of_the_root_is_403(self):
        link = self.root / "escape.txt"
        link.symlink_to(self.tmp / "outside.txt")
        self.refused(str(link), 403)

    def test_empty_and_multiline_paths_are_400(self):
        self.refused("", 400)
        self.refused("  ", 400)
        self.refused(str(self.root) + "\nrm -rf /", 400)


@unittest.skipUnless(GIT, "git is not installed")
class RepositoryTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(os.path.realpath(self._tmp.name))
        self.root = self.tmp / "repo"
        self.root.mkdir()
        _git(self.root, "init", "-q", ".")
        (self.root / "src").mkdir()
        (self.root / "src" / "a.txt").write_text("one\ntwo\nthree\n")
        (self.root / "keep.txt").write_text("keep\n")
        _git(self.root, "add", "-A")
        _git(self.root, "commit", "-qm", "init")

    def tearDown(self):
        self._tmp.cleanup()

    def edit(self, rel, body):
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(body)

    # ── status ─────────────────────────────────────────────────────────────
    def test_clean_repo(self):
        st = gv.status(str(self.root))
        self.assertTrue(st["repo"])
        self.assertTrue(st["clean"])
        self.assertEqual(st["files"], [])
        self.assertEqual(st["head"], _git(self.root, "rev-parse", "--short", "HEAD")
                         .stdout.decode().strip())
        self.assertTrue(st["branch"])          # "master"/"main" depending on git's default

    def test_modified_added_deleted_in_one_list(self):
        self.edit("src/a.txt", "one\nTWO\nthree\nfour\n")
        self.edit("src/new.txt", "fresh\n")
        (self.root / "keep.txt").unlink()
        st = gv.status(str(self.root))
        rows = {f["path"]: f for f in st["files"]}
        self.assertEqual(rows["src/a.txt"]["status"], "M")
        self.assertEqual(rows["src/new.txt"]["status"], "A")
        self.assertTrue(rows["src/new.txt"]["untracked"])
        self.assertEqual(rows["keep.txt"]["status"], "D")
        self.assertEqual(st["counts"]["modified"], 1)
        self.assertEqual(st["counts"]["deleted"], 1)
        self.assertEqual(st["counts"]["untracked"], 1)
        self.assertFalse(st["clean"])

    def test_rename_keeps_the_old_path(self):
        _git(self.root, "mv", "keep.txt", "renamed.txt")
        row = next(f for f in gv.status(str(self.root))["files"] if f["status"] == "R")
        self.assertEqual(row["path"], "renamed.txt")
        self.assertEqual(row["old"], "keep.txt")

    def test_file_list_is_capped(self):
        for i in range(3):
            self.edit(f"many/f{i}.txt", "x\n")
        with mock.patch.object(gv, "MAX_FILES", 2):
            st = gv.status(str(self.root))
        self.assertEqual(len(st["files"]), 2)
        self.assertTrue(st["truncated"])

    def test_project_inside_a_bigger_repository_sees_only_its_own_files(self):
        self.edit("src/a.txt", "changed\n")
        self.edit("top-only.txt", "outside the project folder\n")
        st = gv.status(str(self.root / "src"))
        self.assertEqual([f["path"] for f in st["files"]], ["a.txt"])

    def test_plain_folder_is_not_a_repository(self):
        plain = self.tmp / "plain"
        plain.mkdir()
        self.assertEqual(gv.status(str(plain))["repo"], False)
        with self.assertRaises(gv.Rejected) as ctx:
            gv.diff(str(plain))
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.code, "NOT_A_REPO")

    # ── diff ───────────────────────────────────────────────────────────────
    def test_unified_diff_shows_the_uncommitted_edit(self):
        self.edit("src/a.txt", "one\nTWO\nthree\nfour\n")
        d = gv.diff(str(self.root))
        self.assertIsNone(d["path"])
        self.assertIn("+TWO", d["diff"])
        self.assertIn("-two", d["diff"])
        self.assertFalse(d["truncated"])
        self.assertTrue(any(row["path"] == "src/a.txt" for row in d["stat"]))

    def test_staged_and_unstaged_both_show(self):
        self.edit("src/a.txt", "one\nTWO\nthree\n")
        _git(self.root, "add", "src/a.txt")
        self.edit("src/a.txt", "one\nTWO\nthree\nFOUR\n")
        d = gv.diff(str(self.root), "src/a.txt")
        self.assertEqual(d["path"], "src/a.txt")
        self.assertIn("+FOUR", d["diff"])

    def test_one_file_is_scoped_and_its_path_is_relative(self):
        self.edit("src/a.txt", "one\nTWO\nthree\n")
        self.edit("keep.txt", "changed keep\n")
        d = gv.diff(str(self.root), "src/a.txt")
        self.assertEqual(d["path"], "src/a.txt")
        self.assertIn("+TWO", d["diff"])
        self.assertNotIn("changed keep", d["diff"])
        self.assertEqual([row["path"] for row in d["stat"]], ["src/a.txt"])

    def test_absolute_path_inside_the_project_works(self):
        self.edit("src/a.txt", "one\nTWO\nthree\n")
        d = gv.diff(str(self.root), str(self.root / "src" / "a.txt"))
        self.assertEqual(d["path"], "src/a.txt")
        self.assertIn("+TWO", d["diff"])

    def test_untracked_file_is_diffed_against_dev_null(self):
        self.edit("src/new.txt", "fresh\nlines\n")
        d = gv.diff(str(self.root), "src/new.txt")
        self.assertIn("+fresh", d["diff"])
        self.assertIn("+lines", d["diff"])
        self.assertFalse(d["truncated"])

    def test_diff_outside_the_project_is_refused(self):
        outside = self.tmp / "outside.txt"
        outside.write_text("secret\n")
        for raw in ("/etc/passwd", str(outside), str(self.root / ".." / "outside.txt")):
            with self.assertRaises(gv.Rejected) as ctx:
                gv.diff(str(self.root), raw)
            self.assertEqual(ctx.exception.status, 403, raw)

    def test_a_big_diff_is_truncated_at_the_limit(self):
        self.edit("src/a.txt", "".join(f"line {i}\n" for i in range(30000)))
        d = gv.diff(str(self.root), "src/a.txt")
        self.assertTrue(d["truncated"])
        self.assertLessEqual(len(d["diff"].encode("utf-8")), gv.MAX_DIFF_BYTES)
        self.assertGreater(d["bytes"], gv.MAX_DIFF_BYTES)
        self.assertTrue(d["diff"].endswith("\n"))
        self.assertNotIn("\ufffd", d["diff"][-2000:])

    def test_repository_without_commits_still_answers(self):
        fresh = self.tmp / "fresh"
        fresh.mkdir()
        _git(fresh, "init", "-q", ".")
        (fresh / "a.txt").write_text("first\n")
        st = gv.status(str(fresh))
        self.assertTrue(st["repo"])
        self.assertIsNone(st["head"])
        self.assertEqual([f["path"] for f in st["files"]], ["a.txt"])
        d = gv.diff(str(fresh))
        self.assertEqual(d["diff"], "")     # nothing added yet: no HEAD, nothing staged


if __name__ == "__main__":
    unittest.main()
