"""Unit tests for the local-model folder (``localmodels.py``), stdlib only.

    python3 server/phone_bridge/localmodels_test.py

Fixtures are tiny throwaway files under a temp dir — never a real model, never the owner's folder.
"""
import hashlib
import tempfile
import unittest
from pathlib import Path

try:                      # loaded as ``phone_bridge.localmodels_test``
    from . import localmodels as lm
except ImportError:       # loaded from the file directly
    import localmodels as lm  # type: ignore[no-redef]


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class NameTests(unittest.TestCase):
    def test_plain_gguf_names_pass(self):
        for ok in ("Qwen3-1.7B-Q4_K_M.gguf", "a.gguf", "m-1_2.3.gguf"):
            self.assertTrue(lm.valid_name(ok), ok)

    def test_everything_else_is_refused(self):
        for bad in ("", "../x.gguf", "a/b.gguf", "a\\b.gguf", ".hidden.gguf", "x.bin", "x.gguf.sha256",
                    "a..b.gguf", "x" * 200 + ".gguf", None, 5, "a b.gguf", "a\x00.gguf"):
            self.assertFalse(lm.valid_name(bad), repr(bad))

    def test_recommended_is_the_spike_model(self):
        self.assertTrue(lm.is_recommended("Qwen3-1.7B-Q4_K_M.gguf"))
        self.assertTrue(lm.is_recommended("qwen3-1.7b-q4_k_m.gguf"))
        self.assertFalse(lm.is_recommended("Qwen3-4B-Q4_K_M.gguf"))
        self.assertFalse(lm.is_recommended("Qwen3-1.7B-Q8_0.gguf"))


class FolderTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def put(self, name: str, data: bytes = b"GGUF-test") -> Path:
        p = self.root / name
        p.write_bytes(data)
        return p

    def test_missing_folder_is_unavailable_not_an_error(self):
        out = lm.list_models(self.root / "nope")
        self.assertEqual(out, {"items": [], "available": False})

    def test_empty_folder_is_available_and_empty(self):
        self.assertEqual(lm.list_models(self.root), {"items": [], "available": True})

    def test_lists_gguf_files_with_size_and_hash(self):
        self.put("Qwen3-1.7B-Q4_K_M.gguf", b"abc" * 1000)
        self.put("notes.txt", b"not a model")
        self.put("x.gguf.sha256", b"junk")
        (self.root / "sub").mkdir()
        out = lm.list_models(self.root)
        self.assertTrue(out["available"])
        self.assertEqual([i["name"] for i in out["items"]], ["Qwen3-1.7B-Q4_K_M.gguf"])
        item = out["items"][0]
        self.assertEqual(item["size"], 3000)
        self.assertEqual(item["sha256"], sha(b"abc" * 1000))
        self.assertEqual(item["md5"], hashlib.md5(b"abc" * 1000).hexdigest())
        self.assertTrue(item["recommended"])

    def test_response_never_names_the_folder(self):
        self.put("a.gguf")
        self.assertNotIn(str(self.root), repr(lm.list_models(self.root)))

    def test_sidecar_hash_wins_over_hashing(self):
        self.put("a.gguf", b"data")
        (self.root / "a.gguf.sha256").write_text(("f" * 64) + "  a.gguf\n")
        self.assertEqual(lm.list_models(self.root)["items"][0]["sha256"], "f" * 64)
        self.assertEqual(lm.list_models(self.root)["items"][0]["md5"], hashlib.md5(b"data").hexdigest())

    def test_broken_sidecar_falls_back_to_the_real_hash(self):
        self.put("a.gguf", b"data")
        (self.root / "a.gguf.sha256").write_text("not a hash")
        self.assertEqual(lm.list_models(self.root)["items"][0]["sha256"], sha(b"data"))

    def test_a_changed_file_is_rehashed(self):
        p = self.put("a.gguf", b"one")
        self.assertEqual(lm.list_models(self.root)["items"][0]["sha256"], sha(b"one"))
        p.write_bytes(b"two-two")
        self.assertEqual(lm.list_models(self.root)["items"][0]["sha256"], sha(b"two-two"))

    def test_resolve_refuses_escapes_and_missing(self):
        self.put("a.gguf")
        outside = Path(self._tmp.name).parent / "outside.gguf"
        self.assertIsNone(lm.resolve(self.root, "../outside.gguf"))
        self.assertIsNone(lm.resolve(self.root, "/etc/passwd"))
        self.assertIsNone(lm.resolve(self.root, "missing.gguf"))
        self.assertIsNone(lm.resolve(self.root, "sub.gguf"))
        self.assertEqual(lm.resolve(self.root, "a.gguf"), self.root / "a.gguf")
        self.assertFalse(outside.exists())

    def test_directory_named_like_a_model_is_not_a_model(self):
        (self.root / "dir.gguf").mkdir()
        self.assertIsNone(lm.resolve(self.root, "dir.gguf"))
        self.assertEqual(lm.list_models(self.root)["items"], [])

    def test_symlink_the_owner_placed_is_served(self):
        real = Path(self._tmp.name) / "elsewhere.bin"
        real.write_bytes(b"weights")
        (self.root / "linked.gguf").symlink_to(real)
        out = lm.list_models(self.root)
        self.assertEqual([i["name"] for i in out["items"]], ["linked.gguf"])
        self.assertEqual(out["items"][0]["sha256"], sha(b"weights"))

    def test_item_count_is_capped(self):
        for i in range(lm.MAX_ITEMS + 5):
            self.put(f"m{i:03d}.gguf", b"x")
        self.assertEqual(len(lm.list_models(self.root)["items"]), lm.MAX_ITEMS)


if __name__ == "__main__":
    unittest.main()
