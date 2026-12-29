"""Unit tests for the artifact path rules (``artifacts.py``), stdlib only.

    python3 -m unittest server/phone_bridge/artifacts_test.py
    python3 server/phone_bridge/artifacts_test.py
"""
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

try:                      # loaded as ``phone_bridge.artifacts_test``
    from . import artifacts as phone_artifacts
except ImportError:       # loaded from the file directly
    import artifacts as phone_artifacts  # type: ignore[no-redef]


class ArtifactPathTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(os.path.realpath(self._tmp.name))
        self.root = self.tmp / "project"
        self.root.mkdir()
        (self.root / "src").mkdir()
        self.file = self.root / "src" / "adapter.py"
        self.file.write_text("print('hi')\n")
        self.outside = self.tmp / "outside.txt"
        self.outside.write_text("secret\n")
        cache = self.tmp / "cache"
        cache.mkdir()
        (cache / "screenshot.png").write_bytes(b"\x89PNG\r\n\x1a\nnope")
        self.cache = cache
        self._env = mock.patch.dict(os.environ, {"PHONE_BRIDGE_CACHE_DIR": str(cache)})
        self._env.start()

    def tearDown(self):
        self._env.stop()
        self._tmp.cleanup()

    def resolve(self, raw, *, allow_cache=False, roots=None):
        return phone_artifacts.resolve(raw, [str(self.root)] if roots is None else roots,
                                       allow_cache=allow_cache)

    def rejected(self, status, raw, **kw):
        with self.assertRaises(phone_artifacts.Rejected) as ctx:
            self.resolve(raw, **kw)
        self.assertEqual(ctx.exception.status, status)
        return ctx.exception

    # ── allowed ─────────────────────────────────────────────────────────────
    def test_file_inside_a_project_folder(self):
        self.assertEqual(self.resolve(str(self.file)), self.file)

    def test_relative_spelling_inside_the_root(self):
        # The phone only sends absolute paths, but `..` inside the root must still resolve.
        self.assertEqual(self.resolve(str(self.root / "src" / ".." / "src" / "adapter.py")), self.file)

    def test_any_of_several_roots(self):
        other = self.tmp / "second"
        other.mkdir()
        target = other / "notes.md"
        target.write_text("x")
        self.assertEqual(self.resolve(str(target), roots=[str(self.root), str(other)]), target)

    def test_roots_spelled_through_a_symlinked_alias(self):
        alias = self.tmp / "alias"
        alias.symlink_to(self.root)
        self.assertEqual(self.resolve(str(self.file), roots=[str(alias)]), self.file)

    def test_cache_needs_a_tool_origin(self):
        path = str(self.cache / "screenshot.png")
        self.assertEqual(self.resolve(path, allow_cache=True), self.cache / "screenshot.png")
        self.rejected(403, path)                      # hand-typed path: outside the project roots

    # ── refused ────────────────────────────────────────────────────────────
    def test_empty_path(self):
        self.rejected(400, "")
        self.rejected(400, "   ")

    def test_path_outside_every_root(self):
        self.rejected(403, str(self.outside))
        self.rejected(403, "/etc/passwd")

    def test_dotdot_escape(self):
        self.rejected(403, str(self.root / ".." / "outside.txt"))

    def test_symlink_pointing_outside_the_root(self):
        link = self.root / "escape.txt"
        link.symlink_to(self.outside)
        self.rejected(403, str(link))

    def test_missing_file(self):
        self.rejected(404, str(self.root / "nope.txt"))

    def test_directory_is_not_a_file(self):
        self.rejected(404, str(self.root))
        self.rejected(404, str(self.root / "src"))

    def test_no_roots_serves_nothing(self):
        self.rejected(403, str(self.file), roots=[])

    # ── text preview ───────────────────────────────────────────────────────
    def test_text_at_the_limit_is_served(self):
        big = self.root / "big.txt"
        big.write_bytes(b"x" * phone_artifacts.MAX_TEXT_BYTES)
        self.assertEqual(len(phone_artifacts.read_text(big)), phone_artifacts.MAX_TEXT_BYTES)

    def test_text_over_the_limit_is_413(self):
        big = self.root / "bigger.txt"
        big.write_bytes(b"x" * (phone_artifacts.MAX_TEXT_BYTES + 1))
        with self.assertRaises(phone_artifacts.Rejected) as ctx:
            phone_artifacts.read_text(big)
        self.assertEqual(ctx.exception.status, 413)
        self.assertEqual(ctx.exception.code, "TOO_LARGE")

    def test_invalid_utf8_degrades_instead_of_failing(self):
        blob = self.root / "weird.bin"
        blob.write_bytes(b"ok \xff\xfe done")
        self.assertIn("ok ", phone_artifacts.read_text(blob))
        self.assertIn("done", phone_artifacts.read_text(blob))

    def test_disappeared_file_is_404(self):
        with self.assertRaises(phone_artifacts.Rejected) as ctx:
            phone_artifacts.read_text(self.root / "gone.txt")
        self.assertEqual(ctx.exception.status, 404)

    # ── classification ─────────────────────────────────────────────────────
    def test_images_are_recognised_by_suffix(self):
        for name in ("a.PNG", "b.jpeg", "c.jpg", "d.webp", "e.heic", "f.gif"):
            self.assertTrue(phone_artifacts.is_image(Path(name)), name)
        for name in ("notes.md", "run.sh", "log.txt", "vector.svg"):
            self.assertFalse(phone_artifacts.is_image(Path(name)), name)


if __name__ == "__main__":
    unittest.main()
