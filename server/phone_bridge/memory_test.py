"""Unit tests for the memory helpers (``memory.py``), stdlib only.

    python3 -m unittest server/phone_bridge/memory_test.py
    python3 server/phone_bridge/memory_test.py

Every fixture is a throwaway vault under a temp dir — never the owner's real notes.
"""
import tempfile
import unittest
from pathlib import Path

try:                      # loaded as ``phone_bridge.memory_test`` (python3 -m unittest <path>)
    from . import memory as phone_memory
except ImportError:       # loaded from the file directly (python3 server/phone_bridge/memory_test.py)
    import memory as phone_memory  # type: ignore[no-redef]


def note_text(note_id="user-1", scope="user", project="", date="2026-11-19", body="Body text.",
              pinned="false", extra=""):
    return (f"---\nid: {note_id}\nscope: {scope}\nproject: {project}\ndate: '{date}'\n"
            f"pinned: {pinned}\n{extra}---\n{body}")


class QueryTests(unittest.TestCase):
    def test_whitespace_collapsed_and_control_chars_dropped(self):
        self.assertEqual(phone_memory.normalize_query("  мост \n\t логи\x00 "), "мост логи")

    def test_query_is_length_capped(self):
        self.assertLessEqual(len(phone_memory.normalize_query("я" * 5000)), phone_memory.MAX_QUERY_CHARS)

    def test_tokens_trim_edge_punctuation_and_drop_punctuation_only_pieces(self):
        self.assertEqual(phone_memory.tokens("мост, — OR * логи."), ["мост", "or", "логи"])
        self.assertEqual(phone_memory.tokens("(hermes_phone)"), ["hermes_phone"])

    def test_tokens_are_folded(self):
        self.assertEqual(phone_memory.tokens("Ещё"), ["еще"])

    def test_limit_defaults_and_clamps(self):
        self.assertEqual(phone_memory.parse_limit(None), phone_memory.DEFAULT_LIMIT)
        self.assertEqual(phone_memory.parse_limit(""), phone_memory.DEFAULT_LIMIT)
        self.assertEqual(phone_memory.parse_limit("3"), 3)
        self.assertEqual(phone_memory.parse_limit("0"), 1)
        self.assertEqual(phone_memory.parse_limit("-7"), 1)
        self.assertEqual(phone_memory.parse_limit("1000"), phone_memory.MAX_LIMIT)

    def test_limit_rejects_garbage(self):
        with self.assertRaises(ValueError):
            phone_memory.parse_limit("many")


class FrontmatterTests(unittest.TestCase):
    def test_scalars_lose_quotes_and_nulls_become_empty(self):
        meta, body = phone_memory.parse_frontmatter(
            "---\nid: 'user-7'\nproject: null\ndate: \"2026-11-18\"\n  nested: ignored\n"
            "# comment: ignored\n---\nThe body.\n")
        self.assertEqual(meta, {"id": "user-7", "project": "", "date": "2026-11-18"})
        self.assertEqual(body, "The body.\n")

    def test_body_may_contain_horizontal_rules(self):
        _, body = phone_memory.parse_frontmatter("---\nid: x\n---\nline\n---\nmore\n")
        self.assertEqual(body, "line\n---\nmore\n")

    def test_note_without_frontmatter_has_no_meta(self):
        meta, body = phone_memory.parse_frontmatter("# plain\n")
        self.assertEqual(meta, {})
        self.assertEqual(body, "# plain\n")


class TitleTests(unittest.TestCase):
    def test_heading_is_skipped(self):
        self.assertEqual(phone_memory.derive_title("# hermes session abc\n\nThe summary.\n", "abc"),
                         "The summary.")

    def test_bullet_only_note_falls_back_to_first_bullet(self):
        self.assertEqual(phone_memory.derive_title("- first item\n- second\n", "id"),
                         "first item")

    def test_empty_body_falls_back_to_id(self):
        self.assertEqual(phone_memory.derive_title("", "user-1"), "user-1")

    def test_long_title_is_cut_on_a_word(self):
        title = phone_memory.derive_title("word " * 100, "id")
        self.assertLessEqual(len(title), phone_memory.TITLE_CHARS + 1)
        self.assertTrue(title.endswith("…"))
        self.assertNotIn("wor…", title)


class NoteTests(unittest.TestCase):
    def test_id_and_scope_fall_back_to_the_path(self):
        note = phone_memory.note_from_text("---\n---\nBody\n", rel_parts=("user", "user-9.md"))
        self.assertEqual(note.id, "user-9")
        self.assertEqual(note.scope, "user")
        self.assertIsNone(note.project)

    def test_project_comes_from_the_folder(self):
        note = phone_memory.note_from_text(note_text(note_id="s1", scope="project", project=""),
                                           rel_parts=("projects", "hermes_phone", "sessions", "s1.md"))
        self.assertEqual(note.project, "hermes_phone")
        self.assertEqual(note.scope, "project")

    def test_pinned_flag(self):
        note = phone_memory.note_from_text(note_text(pinned="true"), rel_parts=("user", "u.md"))
        self.assertTrue(note.pinned)

    def test_untitled_note_uses_its_opening_paragraph(self):
        note = phone_memory.note_from_text(
            note_text(body="# hermes session 1\n\nShipped the bridge.\n\n## Done\n- x\n"),
            rel_parts=("projects", "p", "sessions", "x.md"))
        self.assertEqual(note.title, "Shipped the bridge.")


class VaultSearchTests(unittest.TestCase):
    def vault(self, notes: dict[str, str]) -> Path:
        root = Path(tempfile.mkdtemp(prefix="phone_memory_test_"))
        for rel, text in notes.items():
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")
        return root

    def test_missing_vault_is_unavailable_not_empty(self):
        res = phone_memory.search(Path(tempfile.mkdtemp()) / "nope", "мост")
        self.assertEqual(res, {"items": [], "available": False})

    def test_empty_query_matches_nothing(self):
        root = self.vault({"user/u1.md": note_text(body="anything")})
        self.assertEqual(phone_memory.search(root, "   ")["items"], [])

    def test_finds_a_note_and_marks_the_match(self):
        root = self.vault({"user/u1.md": note_text(note_id="user-1", body="The owner runs Tailscale.")
                           , "user/u2.md": note_text(note_id="user-2", body="Nothing here.")})
        res = phone_memory.search(root, "tailscale")
        self.assertTrue(res["available"])
        self.assertEqual([i["id"] for i in res["items"]], ["user-1"])
        self.assertEqual(res["items"][0]["snippet"], "The owner runs <mark>Tailscale</mark>.")

    def test_every_token_must_appear(self):
        root = self.vault({"user/u1.md": note_text(body="The bridge talks to the PC over tailscale.")})
        self.assertEqual(len(phone_memory.search(root, "bridge tailscale")["items"]), 1)
        self.assertEqual(phone_memory.search(root, "bridge nginx")["items"], [])

    def test_stem_matches_inside_a_word(self):
        root = self.vault({"user/u1.md": note_text(body="Службу перезапустили вручную.")})
        hits = phone_memory.search(root, "перезап")["items"]
        self.assertEqual(len(hits), 1)
        self.assertIn("<mark>перезап</mark>устили", hits[0]["snippet"])

    def test_yo_is_folded(self):
        root = self.vault({"user/u1.md": note_text(body="Ещё одна заметка.")})
        self.assertEqual(len(phone_memory.search(root, "еще")["items"]), 1)

    def test_title_match_wins_over_a_deep_mention(self):
        root = self.vault({
            "projects/demo/sessions/a.md": note_text(note_id="a", scope="project", project="demo",
                                                     body="Bridge notes.\n\n" + "filler " * 80 + "bridge\n"),
            "projects/demo/sessions/b.md": note_text(note_id="b", scope="project", project="demo",
                                                     body="Bridge overview.\n\nMentions the word once.\n"),
        })
        ids = [i["id"] for i in phone_memory.search(root, "bridge")["items"]]
        self.assertEqual(ids[0], "a")  # three title copies outweigh one body mention
        self.assertIn("b", ids)

    def test_field_order_is_score_then_date_then_id(self):
        root = self.vault({
            "user/a.md": note_text(note_id="a", date="2026-01-01", body="мост"),
            "user/b.md": note_text(note_id="b", date="2026-05-01", body="мост"),
            "user/c.md": note_text(note_id="c", date="2025-01-01", body="мост мост"),
        })
        self.assertEqual([i["id"] for i in phone_memory.search(root, "мост")["items"]], ["c", "b", "a"])

    def test_limit_and_project_filter(self):
        root = self.vault({
            "projects/demo/sessions/a.md": note_text(note_id="a", scope="project", project="demo", body="мост"),
            "projects/other/sessions/b.md": note_text(note_id="b", scope="project", project="other", body="мост"),
            "user/c.md": note_text(note_id="c", body="мост"),
        })
        self.assertEqual([i["id"] for i in phone_memory.search(root, "мост", project="demo")["items"]], ["a"])
        self.assertEqual(len(phone_memory.search(root, "мост", limit=1)["items"]), 1)

    def test_project_name_is_searchable(self):
        root = self.vault({"projects/hermes_phone/sessions/a.md": note_text(
            note_id="a", scope="project", project="hermes_phone", body="Nothing relevant on the surface.")})
        self.assertEqual([i["id"] for i in phone_memory.search(root, "hermes_phone")["items"]], ["a"])

    def test_archive_and_vault_plumbing_are_never_searched(self):
        root = self.vault({
            "archive/user/old.md": note_text(note_id="old", body="мост"),
            "index.md": "мост\n",
            "SCHEMA.md": "мост\n",
            "user/fresh.md": note_text(note_id="fresh", body="мост"),
        })
        self.assertEqual([i["id"] for i in phone_memory.search(root, "мост")["items"]], ["fresh"])

    def test_item_carries_what_a_card_renders(self):
        root = self.vault({"projects/demo/sessions/a.md": note_text(
            note_id="a", scope="project", project="demo", date="2026-11-02", body="The bridge shipped.",
            pinned="true")})
        item = phone_memory.search(root, "bridge")["items"][0]
        self.assertEqual(item["scope"], "project")
        self.assertEqual(item["project"], "demo")
        self.assertEqual(item["date"], "2026-11-02")
        self.assertTrue(item["pinned"])
        self.assertEqual(item["title"], "The bridge shipped.")
        self.assertIn("<mark>", item["snippet"])

    def test_snippet_is_a_window_with_ellipses(self):
        body = "start " + "x " * 200 + "tailscale " + "y " * 200 + "end"
        root = self.vault({"user/u1.md": note_text(body=body)})
        snippet = phone_memory.search(root, "tailscale")["items"][0]["snippet"]
        self.assertTrue(snippet.startswith("…"))
        self.assertTrue(snippet.endswith("…"))
        self.assertLess(len(snippet), len(body))
        self.assertEqual(snippet.count("<mark>"), 1)
        self.assertEqual(snippet.count("</mark>"), 1)

    def test_unbalanced_markup_never_happens_on_overlapping_tokens(self):
        root = self.vault({"user/u1.md": note_text(body="e2e e2e e2e")})
        snippet = phone_memory.search(root, "e2e 2e")["items"][0]["snippet"]
        self.assertEqual(snippet.count("<mark>"), snippet.count("</mark>"))

    def test_unicode_cased_char_does_not_break_slicing(self):
        root = self.vault({"user/u1.md": note_text(body="İstanbul trip notes with bridge")})
        snippet = phone_memory.search(root, "bridge")["items"][0]["snippet"]
        self.assertIn("<mark>bridge</mark>", snippet)
        self.assertIn("İstanbul", snippet)


class UserNotesTests(unittest.TestCase):
    def vault(self, notes: dict[str, str]) -> Path:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for rel, text in notes.items():
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")
        return root

    def test_only_user_notes_and_never_the_archive(self):
        root = self.vault({
            "user/u1.md": note_text("u1", body="Owner likes tea."),
            "projects/demo/sessions/s1.md": note_text("s1", scope="project", project="demo", body="Session."),
            "archive/user/old.md": note_text("old", body="Forgotten."),
        })
        out = phone_memory.user_notes(root)
        self.assertTrue(out["available"])
        self.assertEqual([i["id"] for i in out["items"]], ["u1"])
        self.assertEqual(out["items"][0]["text"], "Owner likes tea.")

    def test_pinned_first_then_newest(self):
        root = self.vault({
            "user/a.md": note_text("a", date="2026-01-01", body="old"),
            "user/b.md": note_text("b", date="2026-11-01", body="new"),
            "user/c.md": note_text("c", date="2025-01-01", pinned="true", body="pinned"),
        })
        self.assertEqual([i["id"] for i in phone_memory.user_notes(root)["items"]], ["c", "b", "a"])

    def test_limit_and_text_are_capped(self):
        root = self.vault({f"user/n{i}.md": note_text(f"n{i}", body="я" * 5000) for i in range(5)})
        out = phone_memory.user_notes(root, limit=2)
        self.assertEqual(len(out["items"]), 2)
        self.assertLessEqual(len(out["items"][0]["text"]), phone_memory.USER_NOTE_CHARS + 1)
        self.assertTrue(out["items"][0]["text"].endswith("…"))

    def test_rev_changes_with_content_and_is_stable_without(self):
        root = self.vault({"user/a.md": note_text("a", body="one")})
        first = phone_memory.user_notes(root)["rev"]
        self.assertEqual(first, phone_memory.user_notes(root)["rev"])
        (root / "user" / "a.md").write_text(note_text("a", body="two two"), encoding="utf-8")
        self.assertNotEqual(first, phone_memory.user_notes(root)["rev"])

    def test_no_vault_is_unavailable(self):
        self.assertEqual(phone_memory.user_notes(Path("/nonexistent-vault-xyz")),
                         {"items": [], "rev": "", "available": False})


class DisplayNameTests(unittest.TestCase):
    def test_slug_becomes_a_label(self):
        self.assertEqual(phone_memory.display_name("hermes_phone"), "Hermes Phone")
        self.assertEqual(phone_memory.display_name("kg-apartments"), "Kg Apartments")
        self.assertEqual(phone_memory.display_name("AI"), "AI")
        self.assertIsNone(phone_memory.display_name(""))
        self.assertIsNone(phone_memory.display_name(None))


if __name__ == "__main__":
    unittest.main(verbosity=2)
