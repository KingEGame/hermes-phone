"""Tests for the durable de-duplication store (``dedup.py``), stdlib only.

    python3 -m unittest server/phone_bridge/dedup_test.py
    python3 server/phone_bridge/dedup_test.py
"""
import tempfile
import unittest
from pathlib import Path

try:                      # loaded as ``phone_bridge.dedup_test``
    from . import dedup
except ImportError:       # loaded from the file directly
    import dedup  # type: ignore[no-redef]


class Clock:
    def __init__(self, now: float = 1_000_000.0) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now


class DurableDeduplicatorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="dedup_"))
        self.path = self.tmp / "phone_bridge" / "dedup.sqlite3"
        self.clock = Clock()

    def store(self, ttl: float = dedup.DEFAULT_TTL_S) -> dedup.DurableDeduplicator:
        return dedup.DurableDeduplicator(self.path, ttl_seconds=ttl, clock=self.clock)

    def test_first_sight_is_new_and_a_repeat_is_a_duplicate(self):
        d = self.store()
        self.assertFalse(d.is_duplicate("msg", "c1"))
        self.assertTrue(d.is_duplicate("msg", "c1"))

    def test_a_repeat_after_a_restart_is_still_a_duplicate(self):
        self.assertFalse(self.store().is_duplicate("msg", "c1"))
        self.clock.now += 60 * 60        # an hour later, the gateway restarted: a new object on the same file
        self.assertTrue(self.store().is_duplicate("msg", "c1"))

    def test_a_repeat_two_days_later_is_still_a_duplicate(self):
        self.assertFalse(self.store().is_duplicate("msg", "c1"))
        self.clock.now += 2 * 24 * 3600
        self.assertTrue(self.store().is_duplicate("msg", "c1"))

    def test_the_window_covers_the_outbox_lifetime(self):
        # apps/mobile/src/mate/outbox.ts: an item is dropped after maxAgeMs = 3 days; a repeat inside that span
        # must still be recognised, so the default window is at least as long.
        self.assertGreaterEqual(dedup.DEFAULT_TTL_S, 3 * 24 * 3600)
        self.assertFalse(self.store().is_duplicate("msg", "c1"))
        self.clock.now += 3 * 24 * 3600 - 60
        self.assertTrue(self.store().is_duplicate("msg", "c1"))

    def test_expires_after_the_ttl_and_counts_as_new_again(self):
        d = self.store(ttl=100)
        self.assertFalse(d.is_duplicate("msg", "c1"))
        self.clock.now += 99
        self.assertTrue(d.is_duplicate("msg", "c1"))
        self.clock.now += 200            # the repeat above restarted the window at +99
        self.assertFalse(d.is_duplicate("msg", "c1"))

    def test_scopes_do_not_collide(self):
        d = self.store()
        self.assertFalse(d.is_duplicate("msg", "x"))
        self.assertFalse(d.is_duplicate("kanban:b1", "x"))
        self.assertTrue(d.is_duplicate("kanban:b1", "x"))

    def test_empty_key_is_never_a_duplicate(self):
        d = self.store()
        self.assertFalse(d.is_duplicate("msg", ""))
        self.assertFalse(d.is_duplicate("msg", ""))

    def test_value_is_kept_across_a_restart(self):
        self.store().put("kanban:b1", "id9", "t_abc")
        live, value = self.store().get("kanban:b1", "id9")
        self.assertEqual((live, value), (True, "t_abc"))
        self.assertEqual(self.store().get("kanban:b1", "other"), (False, None))

    def test_expired_entries_are_pruned_on_write(self):
        d = self.store(ttl=100)
        d.put("msg", "old")
        self.clock.now += 500
        d.put("msg", "new")
        import sqlite3
        rows = sqlite3.connect(self.path).execute("SELECT key FROM seen").fetchall()
        self.assertEqual(rows, [("new",)])


if __name__ == "__main__":
    unittest.main()
