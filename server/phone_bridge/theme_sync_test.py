"""Unit tests for the PC-theme watcher (``theme_sync.py``), stdlib + PyYAML only.

    python3 -m unittest server/phone_bridge/theme_sync_test.py
    python3 server/phone_bridge/theme_sync_test.py

The owner's real ``~/.hermes/config.yaml`` is never read: every case points
``PHONE_BRIDGE_THEME_CONFIG`` (or passes a path) at a throwaway file.
"""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

try:                      # loaded as ``phone_bridge.theme_sync_test``
    from . import theme_sync
except ImportError:       # loaded from the file directly
    import theme_sync  # type: ignore[no-redef]


class ConfigPathTests(unittest.TestCase):
    def test_env_override_wins(self):
        with mock.patch.dict(os.environ, {theme_sync.ENV_PATH: "/tmp/fixture.yaml"}):
            self.assertEqual(theme_sync.config_path(), Path("/tmp/fixture.yaml"))

    def test_default_is_config_yaml_in_the_hermes_home(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(theme_sync.ENV_PATH, None)
            self.assertEqual(theme_sync.config_path(Path("/home/u/.hermes")),
                             Path("/home/u/.hermes/config.yaml"))


class ReadThemeTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="theme_sync_test_"))
        self.cfg = self.dir / "config.yaml"

    def write(self, text):
        self.cfg.write_text(text, encoding="utf-8")

    def test_dashboard_theme_is_read(self):
        self.write("dashboard:\n  theme: midnight\n  font: inter\nother: 1\n")
        self.assertEqual(theme_sync.read_pc_theme(self.cfg), "midnight")

    def test_missing_file_means_default(self):
        self.assertEqual(theme_sync.read_pc_theme(self.cfg), "default")

    def test_missing_key_means_default(self):
        self.write("dashboard:\n  font: inter\n")
        self.assertEqual(theme_sync.read_pc_theme(self.cfg), "default")
        self.write("agent:\n  name: hermes\n")
        self.assertEqual(theme_sync.read_pc_theme(self.cfg), "default")

    def test_garbage_never_raises(self):
        for junk in ("dashboard: [1, 2\n", "null\n", "- a\n- b\n", "dashboard: midnight\n",
                     "dashboard:\n  theme: 42\n", "dashboard:\n  theme: '  '\n"):
            self.write(junk)
            self.assertEqual(theme_sync.read_pc_theme(self.cfg), "default", junk)

    def test_theme_id_is_stripped(self):
        self.write("dashboard:\n  theme: '  cyberpunk  '\n")
        self.assertEqual(theme_sync.read_pc_theme(self.cfg), "cyberpunk")

    def test_utf8_bom_tolerated(self):
        self.cfg.write_bytes("dashboard:\n  theme: ember\n".encode("utf-8-sig"))
        self.assertEqual(theme_sync.read_pc_theme(self.cfg), "ember")


class FrameTests(unittest.TestCase):
    def test_changed_event_shape(self):
        ev = theme_sync.theme_changed_event("rose")
        self.assertEqual(ev["type"], "theme.changed")
        self.assertEqual(ev["theme"], "rose")
        self.assertTrue(ev["at"].endswith("Z"))

    def test_defaults_when_the_id_is_missing(self):
        self.assertEqual(theme_sync.theme_changed_event(None)["theme"], "default")
        self.assertEqual(theme_sync.theme_changed_event("")["theme"], "default")
        self.assertEqual(theme_sync.snapshot_field(None), {"theme": "default"})
        self.assertEqual(theme_sync.snapshot_field("nord"), {"theme": "nord"})


class WatchTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="theme_sync_watch_"))
        self.cfg = self.dir / "config.yaml"

    def write(self, theme):
        self.cfg.write_text(f"dashboard:\n  theme: {theme}\n", encoding="utf-8")
        # A same-nanosecond rewrite on a coarse clock still has to be seen: the id differs anyway,
        # but the watcher must not depend on mtime alone for the assertions below.
        stamp = self.cfg.stat().st_mtime_ns
        os.utime(self.cfg, ns=(stamp, stamp))

    def test_first_poll_only_seeds(self):
        self.write("midnight")
        watch = theme_sync.ThemeWatch(self.cfg)
        self.assertIsNone(watch.poll())
        self.assertEqual(watch.theme, "midnight")

    def test_change_is_reported_once(self):
        self.write("midnight")
        watch = theme_sync.ThemeWatch(self.cfg)
        watch.poll()
        self.write("ember")
        self.assertEqual(watch.poll(), "ember")
        self.assertEqual(watch.theme, "ember")
        self.assertIsNone(watch.poll())          # nothing new: no frame per poll tick

    def test_unchanged_file_is_not_a_change(self):
        self.write("midnight")
        watch = theme_sync.ThemeWatch(self.cfg)
        watch.poll()
        self.write("midnight")                   # same id, new mtime
        self.assertIsNone(watch.poll())

    def test_deleting_the_config_falls_back_to_default(self):
        self.write("cyberpunk")
        watch = theme_sync.ThemeWatch(self.cfg)
        watch.poll()
        self.cfg.unlink()
        self.assertEqual(watch.poll(), "default")
        self.assertIsNone(watch.poll())

    def test_a_config_that_appears_is_reported(self):
        watch = theme_sync.ThemeWatch(self.cfg)   # no file yet
        self.assertIsNone(watch.poll())
        self.write("nous-blue")
        self.assertEqual(watch.poll(), "nous-blue")

    def test_env_fixture_path_is_used(self):
        self.write("mono")
        with mock.patch.dict(os.environ, {theme_sync.ENV_PATH: str(self.cfg)}):
            watch = theme_sync.ThemeWatch()
            self.assertEqual(watch.paths, [self.cfg])
            watch.poll()
            self.assertEqual(watch.theme, "mono")


class ResolverTests(unittest.TestCase):
    """The bridge resolves the effective id itself (settings.json pick wins over config.yaml)."""

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="theme_sync_resolve_"))
        self.cfg = self.dir / "config.yaml"
        self.settings = self.dir / "settings.json"

    def write(self, theme=None, picked=None):
        if theme is not None:
            self.cfg.write_text(f"dashboard:\n  theme: {theme}\n", encoding="utf-8")
        if picked is not None:
            self.settings.write_text(f'{{"theme": "{picked}"}}', encoding="utf-8")

    def resolver(self):
        return lambda: (json.loads(self.settings.read_text())["theme"]
                        if self.settings.exists() else theme_sync.read_pc_theme(self.cfg))

    def test_resolver_decides_the_value_and_either_file_triggers_a_poll(self):
        self.write(theme="midnight")
        watch = theme_sync.ThemeWatch([self.cfg, self.settings], resolve=self.resolver())
        self.assertIsNone(watch.poll())                 # seeds on the config value
        self.assertEqual(watch.theme, "midnight")
        self.write(picked="nord")                       # the phone's pick lands in settings.json
        self.assertEqual(watch.poll(), "nord")
        self.write(theme="ember")                       # the dashboard moves config.yaml underneath
        self.assertIsNone(watch.poll(), "the stored pick still wins")
        self.settings.unlink()
        self.assertEqual(watch.poll(), "ember")

    def test_a_resolver_failure_is_retried_and_never_broadcast(self):
        self.write(theme="midnight")
        calls = []

        def flaky():
            calls.append(1)
            if len(calls) == 1:
                raise ValueError("settings.json is half written")
            return "midnight"

        watch = theme_sync.ThemeWatch([self.cfg, self.settings], resolve=flaky)
        self.assertIsNone(watch.poll())                 # failure: no seed, no frame
        self.assertIsNone(watch.poll())                 # seeded once the resolver works
        self.assertEqual(watch.theme, "midnight")
        self.assertEqual(len(calls), 2)

    def test_resolver_failure_after_seeding_keeps_the_last_theme(self):
        self.write(theme="midnight")
        state = {"fail": False}

        def resolver():
            if state["fail"]:
                raise OSError("unreadable")
            return theme_sync.read_pc_theme(self.cfg)

        watch = theme_sync.ThemeWatch([self.cfg, self.settings], resolve=resolver)
        watch.poll()
        state["fail"] = True
        self.write(theme="ember")
        self.assertIsNone(watch.poll())
        self.assertEqual(watch.theme, "midnight")
        state["fail"] = False
        self.assertEqual(watch.poll(), "ember")         # the failed stamp was not advanced


if __name__ == "__main__":
    unittest.main(verbosity=2)
