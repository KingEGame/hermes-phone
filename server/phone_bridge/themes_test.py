"""Unit tests for the PC theme catalog (``themes.py``), stdlib only.

    python3 server/phone_bridge/themes_test.py

Every test builds its own Hermes home in a temp dir — ``themes/``, ``dashboard-themes/``,
``settings.json`` and ``config.yaml`` under it. The owner's real ``~/.hermes`` is never read or
written, and the built-in dashboard list is exercised only when ``hermes_cli`` is importable (the
gateway venv) and skipped on a bare interpreter.
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

try:                      # loaded as ``phone_bridge.themes_test``
    from . import themes
except ImportError:       # loaded from the file directly
    import themes  # type: ignore[no-redef]


def _write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def _has_hermes_cli() -> bool:
    """True when the built-in dashboard list can be imported (the gateway venv + its install root)."""
    root = Path(os.path.expanduser("~/.hermes/hermes-agent"))
    if root.is_dir() and str(root) not in sys.path:
        sys.path.insert(0, str(root))       # what smoke_test does; the adapter inherits it live
    try:
        import hermes_cli.web_server_dashboard  # noqa: F401
        return True
    except Exception:
        return False


def _row(data) -> dict:
    """``normalize_theme`` with the Optional unwrapped — the tests pass packs that must parse."""
    row = themes.normalize_theme(data)
    assert row is not None, data
    return row


class Home(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()


class NormalizeTests(unittest.TestCase):
    def test_id_name_label_and_description(self) -> None:
        row = _row({"id": "ember", "label": "Ember", "description": "warm"})
        self.assertEqual(row, {"id": "ember", "name": "Ember", "description": "warm", "isDark": False})

    def test_name_is_the_id_when_id_is_missing(self) -> None:
        self.assertEqual(_row({"name": "midnight"})["id"], "midnight")

    def test_pretty_name_without_id_falls_back_to_the_file_stem(self) -> None:
        row = themes.normalize_theme({"name": "Dracula Night"}, "dracula-night")
        assert row is not None
        self.assertEqual(row["id"], "dracula-night")
        self.assertEqual(row["name"], "Dracula Night")

    def test_name_that_is_not_an_id_is_never_used_as_one(self) -> None:
        self.assertIsNone(themes.normalize_theme({"name": ".."}, ""))
        self.assertIsNone(themes.normalize_theme({"name": "-oops"}, ""))

    def test_unusable_packs_are_none(self) -> None:
        self.assertIsNone(themes.normalize_theme(["not", "a", "dict"]))
        self.assertIsNone(themes.normalize_theme({}))

    def test_explicit_dark_flag_wins(self) -> None:
        self.assertTrue(_row({"id": "x", "isDark": True})["isDark"])
        self.assertTrue(_row({"id": "x", "dark": "yes"})["isDark"])
        self.assertFalse(_row({"id": "x", "isDark": "false",
                               "colors": {"background": "#101010"}})["isDark"])

    def test_dark_is_derived_from_the_background(self) -> None:
        self.assertTrue(_row({"id": "x", "colors": {"background": "#101010"}})["isDark"])
        self.assertFalse(_row({"id": "x", "colors": {"background": "#f4f5f7"}})["isDark"])

    def test_colors_accept_flat_and_palette_layer_shapes(self) -> None:
        row = _row({"id": "x", "colors": {"bg": "#111", "accent": "not-a-colour"}})
        self.assertEqual(row["colors"], {"background": "#111"})
        row = _row({"id": "y", "palette": {"background": {"hex": "#202020", "alpha": 0.9},
                                           "foreground": "#eee"}})
        self.assertEqual(row["colors"], {"background": "#202020", "text": "#eee"})


class ThemeListTests(Home):
    def test_packs_from_themes_dir_named_by_file(self) -> None:
        _write(self.home / "themes" / "ember.json",
               json.dumps({"label": "Ember", "description": "warm", "colors": {"bg": "#101010"}}))
        _write(self.home / "themes" / "nord.yaml",
               "id: nord\nname: Nord\ndescription: arctic\ncolors:\n  background: '#2e3440'\n")
        ids = [row["id"] for row in themes.theme_list(self.home)]
        self.assertEqual(ids[:2], ["ember", "nord"])          # sorted by file name
        self.assertEqual(themes.theme_list(self.home)[0]["name"], "Ember")

    def test_broken_and_oversized_packs_are_skipped(self) -> None:
        _write(self.home / "themes" / "broken.json", "{not json")
        _write(self.home / "themes" / "scalar.json", '"just a string"')
        _write(self.home / "themes" / "huge.json", json.dumps({"id": "huge", "pad": "x" * (513 * 1024)}))
        _write(self.home / "themes" / "ok.json", json.dumps({"id": "ok"}))
        self.assertEqual([row["id"] for row in themes.theme_list(self.home) if not _builtin(row)],
                         ["ok"])

    def test_dashboard_themes_are_read_too(self) -> None:
        _write(self.home / "dashboard-themes" / "rose.yaml",
               "name: rose\nlabel: Rosé\ndescription: soft\n")
        rows = {row["id"]: row for row in themes.theme_list(self.home)}
        self.assertEqual(rows["rose"]["name"], "Rosé")

    def test_a_theme_pack_shadows_a_dashboard_theme(self) -> None:
        _write(self.home / "dashboard-themes" / "midnight.yaml", "name: midnight\nlabel: PC Midnight\n")
        _write(self.home / "themes" / "midnight.json", json.dumps({"id": "midnight", "label": "Phone Midnight"}))
        rows = [row for row in themes.theme_list(self.home) if row["id"] == "midnight"]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["name"], "Phone Midnight")

    def test_missing_folders_do_not_raise(self) -> None:
        self.assertIsInstance(themes.theme_list(self.home), list)

    @unittest.skipUnless(_has_hermes_cli(), "hermes_cli is only importable in the gateway venv")
    def test_built_in_dashboard_themes_are_offered(self) -> None:
        ids = {row["id"] for row in themes.theme_list(self.home)}
        self.assertIn("default", ids)
        self.assertIn("cyberpunk", ids)
        row = next(r for r in themes.theme_list(self.home) if r["id"] == "default")
        self.assertEqual(row["name"], "Hermes Teal")


class CurrentTests(Home):
    def test_settings_pick_wins_over_the_desktop(self) -> None:
        _write(self.home / "settings.json", json.dumps({"theme": "nord"}))
        _write(self.home / "config.yaml", "dashboard:\n  theme: ember\n")
        self.assertEqual(themes.current_theme(self.home), "nord")

    def test_desktop_theme_is_the_fallback(self) -> None:
        _write(self.home / "config.yaml", "dashboard:\n  theme: ember\n")
        self.assertEqual(themes.current_theme(self.home), "ember")

    def test_default_when_nothing_is_set(self) -> None:
        self.assertEqual(themes.current_theme(self.home), "default")

    def test_junk_in_settings_is_ignored(self) -> None:
        _write(self.home / "settings.json", json.dumps({"theme": "not a theme id"}))
        _write(self.home / "config.yaml", "dashboard:\n  theme: ember\n")
        self.assertEqual(themes.current_theme(self.home), "ember")

    def test_corrupt_settings_still_answers_from_the_desktop(self) -> None:
        _write(self.home / "settings.json", "{broken")
        _write(self.home / "config.yaml", "dashboard:\n  theme: ember\n")
        self.assertEqual(themes.current_theme(self.home), "ember")

    def test_empty_settings_file_is_empty_not_corrupt(self) -> None:
        _write(self.home / "settings.json", "")
        self.assertEqual(themes.current_theme(self.home), "default")

    def test_read_state_shape(self) -> None:
        _write(self.home / "themes" / "nord.json", json.dumps({"id": "nord"}))
        state = themes.read_state(self.home)
        self.assertEqual(set(state), {"current", "themes"})
        self.assertEqual(state["current"], "default")
        # the pack comes first; a stock PC may append the dashboard's built-in ids after it
        self.assertEqual(state["themes"][0]["id"], "nord")


class SetThemeTests(Home):
    def test_writes_settings_and_preserves_other_keys(self) -> None:
        _write(self.home / "themes" / "nord.json", json.dumps({"id": "nord"}))
        _write(self.home / "settings.json", json.dumps({"fontSize": 15, "theme": "default"}))
        result = themes.set_theme(self.home, "nord")
        self.assertEqual(result["current"], "nord")
        self.assertEqual(result["themeId"], "nord")
        stored = json.loads((self.home / "settings.json").read_text("utf-8"))
        self.assertEqual(stored, {"fontSize": 15, "theme": "nord",
                                  "themeUpdatedAt": result["updatedAt"]})
        self.assertRegex(result["updatedAt"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")

    def test_creates_the_file_0600_and_leaves_no_temp(self) -> None:
        _write(self.home / "themes" / "nord.json", json.dumps({"id": "nord"}))
        themes.set_theme(self.home, "nord")
        path = self.home / "settings.json"
        self.assertEqual(oct(path.stat().st_mode & 0o777), "0o600")
        self.assertEqual([p.name for p in self.home.iterdir() if p.name.startswith(".")], [])

    def test_unknown_theme_is_a_404(self) -> None:
        _write(self.home / "themes" / "nord.json", json.dumps({"id": "nord"}))
        with self.assertRaises(themes.Rejected) as ctx:
            themes.set_theme(self.home, "nope")
        self.assertEqual((ctx.exception.status, ctx.exception.code), (404, "THEME_NOT_FOUND"))
        self.assertFalse((self.home / "settings.json").exists())

    def test_bad_ids_are_a_400(self) -> None:
        for bad in ("", "  ", "../etc/passwd", "a b", "-dash", "x" * 65):
            with self.subTest(bad=bad), self.assertRaises(themes.Rejected) as ctx:
                themes.set_theme(self.home, bad)
            self.assertEqual(ctx.exception.status, 400)

    def test_empty_catalog_accepts_any_valid_id(self) -> None:
        # Nothing to validate against (no packs, no hermes_cli): the pick must still be storable.
        if themes.theme_list(self.home):
            self.skipTest("this interpreter discovers built-in themes")
        self.assertEqual(themes.set_theme(self.home, "anything-goes")["current"], "anything-goes")

    def test_corrupt_settings_is_refused_not_overwritten(self) -> None:
        _write(self.home / "themes" / "nord.json", json.dumps({"id": "nord"}))
        _write(self.home / "settings.json", "{broken")
        with self.assertRaises(themes.Rejected) as ctx:
            themes.set_theme(self.home, "nord")
        self.assertEqual((ctx.exception.status, ctx.exception.code), (503, "SETTINGS_BAD"))
        self.assertEqual((self.home / "settings.json").read_text("utf-8"), "{broken")

    def test_settings_that_are_not_an_object_are_refused(self) -> None:
        _write(self.home / "settings.json", "[1, 2, 3]")
        with self.assertRaises(themes.Rejected):
            themes.set_theme(self.home, "default")


def _builtin(row: dict) -> bool:
    """A discovered row with no colours and no pack behind it came from the built-in list."""
    return "colors" not in row and row["id"] in ("default", "default-large", "nous-blue", "midnight",
                                                 "ember", "mono", "cyberpunk", "rose")


if __name__ == "__main__":
    unittest.main(verbosity=2)
