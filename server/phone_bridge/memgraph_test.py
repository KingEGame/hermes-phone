"""Unit tests for the memory-graph module (``memgraph.py``), stdlib only.

    python3 -m unittest server/phone_bridge/memgraph_test.py
    python3 server/phone_bridge/memgraph_test.py

Every fixture is a throwaway vault under a temp dir — never the owner's real notes.
"""
import json
import os
import tempfile
import unittest
from pathlib import Path

try:                      # loaded as ``phone_bridge.memgraph_test`` (python3 -m unittest <path>)
    from . import memgraph
except ImportError:       # loaded from the file directly (python3 server/phone_bridge/memgraph_test.py)
    import memgraph  # type: ignore[no-redef]


def ents(*items):
    """YAML ``entities:`` block from ``(name, type[, aliases])`` tuples."""
    out = ["entities:"]
    for item in items:
        name, kind = item[0], item[1]
        out.append(f"- name: {name}\n  type: {kind}\n  project: x")
        if len(item) > 2:
            out.append("  aliases:\n" + "\n".join(f"  - {a}" for a in item[2]))
    return "\n".join(out) + "\n"


def links(*items):
    out = ["links:"]
    for src, rel, dst in items:
        out.append(f"- from: {src}\n  rel: {rel}\n  to: {dst}")
    return "\n".join(out) + "\n"


def note(note_id, *, project="alpha", scope="project", agent="hermes", date="2026-11-10", pinned="false",
         essence="Short essence.", extra="", body="Summary paragraph.\n\n- bullet\n"):
    return (f"---\nid: {note_id}\nscope: {scope}\nproject: {project}\nagent: {agent}\ndate: '{date}'\n"
            f"pinned: {pinned}\nessence: {essence}\n{extra}---\n# session {note_id}\n\n{body}")


def build_vault(root: Path) -> None:
    def put(rel, text):
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    # alpha: Redis appears here and in beta/gamma (shared across projects); alpha-1 replaces old API.
    put("projects/alpha/sessions/hermes-a1.md", note(
        "a1", project="alpha", date="2026-11-01", extra=ents(
            ("Redis", "service", ["redis cache"]), ("New API", "component"), ("Old API", "component"),
            ("Only Here", "file")) + links(("New API", "replaces", "Old API"),
                                          ("New API", "uses", "Redis"), ("Only Here", "part_of", "New API"))))
    put("projects/beta/sessions/claude-b1.md", note(
        "b1", project="beta", agent="claude", date="2026-11-05", extra=ents(
            ("redis", "service"), ("Old API", "component")) + links(("redis", "part_of", "Old API"))))
    put("projects/gamma/sessions/cursor-c1.md", note(
        "c1", project="gamma", agent="cursor", date="2026-11-09", extra=ents(("Redis", "service"))))
    put("user/u1.md", note(
        "u1", project="", scope="user", agent="", date="2026-11-08", pinned="true",
        essence="Owner fact.", extra=ents(("Redis", "service")), body="The owner prefers redis.\n"))
    # corrected_to: the claim says subject "Foo" was corrected to "Bar" (both entities of this note).
    put("projects/alpha/sessions/hermes-a2.md", note(
        "a2", project="alpha", date="2026-11-12", extra=ents(("Foo", "component"), ("Bar", "component"))
        + "claims:\n- subject: Foo\n  predicate: is\n  object: x\n  kind: decision\n  corrected_to: Bar\n"
        + "  evidence: 'it was: wrong'\n"))
    put("projects/beta/sessions/hermes-b2.md", note(
        "b2", project="beta", date="2026-11-13", extra=ents(("Foo", "component"), ("Bar", "component"))))
    # archived (forgotten) note that shares Redis
    put("archive/projects/alpha/sessions/hermes-old.md", note(
        "old1", project="alpha", date="2026-10-01", extra=ents(("Redis", "service"))
        + "archived_reason: unused\narchived_at: '2026-11-01'\n"))
    # a note whose YAML the subset parser cannot read: still a document, flat fields only
    put("projects/gamma/sessions/hermes-bad.md",
        "---\nid: bad1\nscope: project\nproject: gamma\ndate: '2026-11-11'\nweird: [unclosed\n"
        "entities:\n- name: Redis\n---\nBroken but present.\n")
    # plumbing and non-notes are ignored
    put("SCHEMA.md", "# schema\n")
    put("projects/gamma/readme.txt", "not markdown")
    put("projects/gamma/sessions/empty.md", "just text, no frontmatter id\n")


def docs_by_id(graph):
    return {d["id"]: d for d in graph["documents"]}


def mem_by_name(doc, name):
    for m in doc["memories"]:
        if m["memory"] == name:
            return m
    raise KeyError(name)


class FixtureCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name) / "vault"
        build_vault(self.root)
        memgraph.clear_cache()
        self.addCleanup(memgraph.clear_cache)


class YamlTests(unittest.TestCase):
    def test_scalars_lists_and_maps(self):
        data = memgraph.parse_yaml(
            "id: a-1\npinned: false\nn: 3\nratio: 0.5\nnone: null\ntilde: ~\nlong: 0099\n"
            "date: '2026-11-01'\nquote: \"tab\\there\"\nsingle: 'it''s'\nflow: [a, 'b, c', 3]\nempty: []\n"
            "emptymap: {}\n")
        self.assertEqual(data, {"id": "a-1", "pinned": False, "n": 3, "ratio": 0.5, "none": None, "tilde": None,
                                "long": "0099", "date": "2026-11-01", "quote": "tab\there", "single": "it's",
                                "flow": ["a", "b, c", 3], "empty": [], "emptymap": {}})

    def test_wrapped_plain_and_quoted_scalars_fold(self):
        data = memgraph.parse_yaml("essence: first line\n  second line\nq: 'one\n  two'\nafter: 1\n")
        self.assertEqual(data, {"essence": "first line second line", "q": "one two", "after": 1})

    def test_block_lists_at_key_indent_and_nested(self):
        text = ("claims:\n- subject: a\n  predicate: b\n  tags:\n  - x\n  - y\nentities:\n"
                "  - name: n\n    aliases:\n    - one\n    - two\n  - name: m\n")
        data = memgraph.parse_yaml(text)
        self.assertEqual(data["claims"], [{"subject": "a", "predicate": "b", "tags": ["x", "y"]}])
        self.assertEqual(data["entities"], [{"name": "n", "aliases": ["one", "two"]}, {"name": "m"}])

    def test_colon_inside_quoted_text_is_not_a_key(self):
        data = memgraph.parse_yaml("items:\n- 'The signatures match: both are fine'\n- plain value\n")
        self.assertEqual(data["items"], ["The signatures match: both are fine", "plain value"])

    def test_block_scalar(self):
        data = memgraph.parse_yaml("text: |\n  line one\n  line two\nnext: 1\n")
        self.assertEqual(data, {"text": "line one\nline two", "next": 1})

    def test_skip_steps_over_a_key_without_reading_it(self):
        text = "id: a\nclaims:\n- subject: s\n  evidence: 'x: y'\n- subject: t\nentities:\n- name: n\n"
        data = memgraph.parse_yaml(text, frozenset({"claims"}))
        self.assertEqual(data, {"id": "a", "claims": None, "entities": [{"name": "n"}]})

    def test_garbage_raises(self):
        with self.assertRaises(memgraph.YamlError):
            memgraph.parse_yaml("a: [unclosed\n")
        with self.assertRaises(memgraph.YamlError):
            memgraph.parse_yaml("just a line\n")


class MappingTests(FixtureCase):
    def graph(self, **kw):
        return memgraph.graph(self.root, **kw)

    def test_documents_follow_the_package_shape(self):
        g = self.graph()
        self.assertTrue(g["available"])
        self.assertFalse(g["truncated"])
        doc = docs_by_id(g)["note:a1"]
        # GraphApiDocument fields the package reads
        for field in ("id", "title", "summary", "documentType", "createdAt", "updatedAt", "memories"):
            self.assertIn(field, doc)
        self.assertEqual(doc["summary"], "Short essence.")
        self.assertEqual(doc["title"], "Summary paragraph.")
        self.assertEqual(doc["createdAt"], "2026-11-01T00:00:00.000Z")
        self.assertEqual(doc["spaceContainerTag"], "alpha")
        self.assertEqual(doc["metadata"], {"project": "alpha", "scope": "project", "pinned": False,
                                           "archived": False, "agent": "hermes"})
        mem = mem_by_name(doc, "Redis")
        for field in ("id", "memory", "createdAt", "isLatest", "isForgotten", "memoryRelations"):
            self.assertIn(field, mem)
        self.assertEqual(mem["id"], "ent:redis@note:a1")
        self.assertEqual(mem["content"], "service · redis cache")
        self.assertEqual(mem["spaceId"], "alpha")

    def test_every_note_becomes_a_document_with_its_type(self):
        docs = docs_by_id(self.graph())
        self.assertEqual(sorted(docs), ["note:a1", "note:a2", "note:b1", "note:b2", "note:bad1", "note:c1",
                                        "note:old1", "note:u1"])
        self.assertEqual(docs["note:b1"]["documentType"], "claude")
        self.assertEqual(docs["note:c1"]["documentType"], "cursor")
        self.assertEqual(docs["note:u1"]["documentType"], "user")
        self.assertEqual(docs["note:a1"]["documentType"], "hermes")
        self.assertEqual(docs["note:u1"]["spaceContainerTag"], "user")
        self.assertTrue(docs["note:u1"]["metadata"]["pinned"])

    def test_documents_come_newest_first(self):
        dates = [d["createdAt"] for d in self.graph()["documents"]]
        self.assertEqual(dates, sorted(dates, reverse=True))

    def test_only_shared_entities_become_memories(self):
        docs = docs_by_id(self.graph())
        names = [m["memory"] for m in docs["note:a1"]["memories"]]
        self.assertEqual(names, ["Redis", "Old API"])       # New API / Only Here occur in one note only
        every = self.graph(min_shared=1)
        self.assertEqual([m["memory"] for m in docs_by_id(every)["note:a1"]["memories"]],
                         ["Redis", "New API", "Old API", "Only Here"])
        self.assertEqual(self.graph(min_shared=3)["stats"]["memories"],
                         sum(1 for d in self.graph(min_shared=3)["documents"] for _ in d["memories"]))
        redis_only = {m["memory"].lower() for d in self.graph(min_shared=5)["documents"] for m in d["memories"]}
        self.assertEqual(redis_only, {"redis"})              # Redis lives in 5 notes (a1 b1 c1 u1 old1)

    def test_same_entity_chains_by_date_inside_a_project_and_bridges_between_projects(self):
        docs = docs_by_id(self.graph())
        by_note = {nid: mem_by_name(docs[f"note:{nid}"], "Redis" if nid != "b1" else "redis")
                   for nid in ("old1", "a1", "b1", "u1", "c1")}
        # alpha holds old1 → a1 (date neighbours inside the project; the newer carries the relation)
        self.assertEqual(by_note["a1"]["memoryRelations"], {by_note["old1"]["id"]: "extends"})
        # one bridge per consecutive pair of projects (alpha → beta → user → gamma), newest copy to newest copy
        self.assertEqual(by_note["b1"]["memoryRelations"].get(by_note["a1"]["id"]), "extends")   # (+ its in-note link)
        self.assertEqual(by_note["u1"]["memoryRelations"], {by_note["b1"]["id"]: "extends"})
        self.assertEqual(by_note["c1"]["memoryRelations"], {by_note["u1"]["id"]: "extends"})
        self.assertEqual(by_note["old1"]["memoryRelations"], {})
        # name matching is case-insensitive: b1's "redis" is the same entity as "Redis"
        self.assertEqual(by_note["b1"]["id"], "ent:redis@note:b1")

    def test_hub_entity_adds_one_bridge_per_project_pair_not_one_line_per_note(self):
        hub = self.root.parent / "hub"
        spaces = {"p1": ("2026-10-01", "2026-10-05"), "p2": ("2026-10-02", "2026-10-08"),
                  "p3": ("2026-10-03", "2026-10-09")}
        for proj, dates in spaces.items():
            for n, date in enumerate(dates):
                path = hub / "projects" / proj / "sessions" / f"s{n}.md"
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(note(f"{proj}-{n}", project=proj, date=date, extra=ents(("Hub", "service"))),
                                encoding="utf-8")
        g = memgraph.graph(hub)
        mems = {m["id"]: (d["spaceContainerTag"], m) for d in g["documents"] for m in d["memories"]}
        self.assertEqual(len(mems), 6)
        within, across = 0, 0
        for space, mem in mems.values():
            for target in mem["memoryRelations"]:
                if mems[target][0] == space:
                    within += 1
                else:
                    across += 1
        self.assertEqual(within, 3)                       # one per project: its 2 copies, date neighbours
        self.assertEqual(across, 2)                       # P-1 bridges for P=3 projects
        self.assertEqual(g["stats"]["edges"]["extends"], 5)   # the old global date chain also had 5, but 5 crossing
        # a project-crossing edge may only start at a project's NEWEST copy (the bridge heads)
        newest = {space: max((m for s, m in mems.values() if s == space), key=lambda m: m["id"]) for space in spaces}
        for space, mem in mems.values():
            if any(mems[t][0] != space for t in mem["memoryRelations"]):
                self.assertIs(mem, newest[space])

    def test_replaces_link_gives_updates_and_marks_the_old_one_not_latest(self):
        g = self.graph(min_shared=1)
        docs = docs_by_id(g)
        new, old = mem_by_name(docs["note:a1"], "New API"), mem_by_name(docs["note:a1"], "Old API")
        self.assertEqual(new["memoryRelations"][old["id"]], "updates")
        self.assertFalse(old["isLatest"])
        self.assertTrue(new["isLatest"])
        self.assertEqual(new["parentMemoryId"], old["id"])
        self.assertEqual(new["version"], 2)

    def test_replaces_needs_both_ends_to_be_memories(self):
        docs = docs_by_id(self.graph())                      # minShared 2: "New API" is not a memory
        old = mem_by_name(docs["note:a1"], "Old API")
        self.assertTrue(old["isLatest"])

    def test_other_links_become_extends_inside_the_note_and_keep_rel_names(self):
        docs = docs_by_id(self.graph())
        redis, old = mem_by_name(docs["note:b1"], "redis"), mem_by_name(docs["note:b1"], "Old API")
        self.assertEqual(redis["memoryRelations"].get(old["id"]), "extends")
        self.assertIn("part_of → Old API", redis["sourceMetadata"]["rels"])
        self.assertIn("← redis (part_of)", old["sourceMetadata"]["rels"])

    def test_corrected_to_claim_gives_updates(self):
        docs = docs_by_id(self.graph())
        foo, bar = mem_by_name(docs["note:a2"], "Foo"), mem_by_name(docs["note:a2"], "Bar")
        self.assertEqual(bar["memoryRelations"][foo["id"]], "updates")
        self.assertFalse(foo["isLatest"])
        # b2 has the same two entities but no correction: no updates there
        foo_b = mem_by_name(docs["note:b2"], "Foo")
        self.assertTrue(foo_b["isLatest"])

    def test_archived_note_forgets_its_memories(self):
        docs = docs_by_id(self.graph())
        old = docs["note:old1"]
        self.assertTrue(old["metadata"]["archived"])
        mem = mem_by_name(old, "Redis")
        self.assertTrue(mem["isForgotten"])
        self.assertEqual(mem["forgetReason"], "unused")
        self.assertNotIn("forgetAfter", mem)                 # a set forgetAfter would turn the border amber
        self.assertFalse(mem_by_name(docs["note:a1"], "Redis")["isForgotten"])
        gone = docs_by_id(self.graph(archived=False))
        self.assertNotIn("note:old1", gone)
        self.assertNotIn("ent:redis@note:old1", {k for d in gone.values() for m in d["memories"]
                                                 for k in m["memoryRelations"]})

    def test_unreadable_yaml_still_gives_a_document(self):
        doc = docs_by_id(self.graph())["note:bad1"]
        self.assertEqual(doc["memories"], [])
        self.assertEqual(doc["title"], "Broken but present.")
        self.assertEqual(doc["metadata"]["project"], "gamma")

    def test_project_filter_counts_sharing_inside_the_filter(self):
        g = self.graph(project="alpha")
        self.assertEqual(sorted(docs_by_id(g)), ["note:a1", "note:a2", "note:old1"])
        # Redis is in a1 + old1 (both alpha) → memory; Foo/Bar are one alpha note each, so no memories
        self.assertEqual([m["memory"] for m in docs_by_id(g)["note:a1"]["memories"]], ["Redis"])
        self.assertEqual(docs_by_id(g)["note:a2"]["memories"], [])

    def test_stats_count_what_the_package_will_draw(self):
        g = self.graph(min_shared=1)
        rels = [r for d in g["documents"] for m in d["memories"] for r in m["memoryRelations"].values()]
        self.assertEqual(g["stats"]["documents"], len(g["documents"]))
        self.assertEqual(g["stats"]["memories"], sum(len(d["memories"]) for d in g["documents"]))
        self.assertEqual(g["stats"]["edges"], {"derives": g["stats"]["memories"], "updates": rels.count("updates"),
                                               "extends": rels.count("extends")})
        self.assertGreater(g["stats"]["edges"]["updates"], 0)
        self.assertGreater(g["stats"]["edges"]["extends"], 0)

    def test_relation_targets_always_exist(self):
        g = self.graph(min_shared=1)
        ids = {m["id"] for d in g["documents"] for m in d["memories"]}
        for d in g["documents"]:
            for m in d["memories"]:
                self.assertTrue(set(m["memoryRelations"]) <= ids)
                self.assertTrue(set(m["memoryRelations"].values()) <= {"updates", "extends"})

    def test_ids_are_unique(self):
        g = self.graph(min_shared=1)
        ids = [d["id"] for d in g["documents"]] + [m["id"] for d in g["documents"] for m in d["memories"]]
        self.assertEqual(len(ids), len(set(ids)))

    def test_missing_vault_is_unavailable_not_an_error(self):
        g = memgraph.graph(self.root / "nope")
        self.assertFalse(g["available"])
        self.assertEqual(g["documents"], [])


class LimitTests(FixtureCase):
    def test_limit_docs_keeps_the_newest_and_flags_truncation(self):
        g = memgraph.graph(self.root, limit_docs=3)
        self.assertTrue(g["truncated"])
        self.assertEqual([d["id"] for d in g["documents"]], ["note:b2", "note:a2", "note:bad1"])

    def test_byte_budget_drops_oldest_documents_and_dangling_relations(self):
        full = memgraph.graph(self.root, min_shared=1)
        sizes = [len(memgraph._dump(d).encode()) for d in full["documents"]]
        budget = sum(sizes[:4]) + 600
        g = memgraph.graph(self.root, min_shared=1, max_bytes=budget)
        self.assertTrue(g["truncated"])
        self.assertLess(len(g["documents"]), len(full["documents"]))
        self.assertEqual([d["id"] for d in g["documents"]], [d["id"] for d in full["documents"]][:len(g["documents"])])
        ids = {m["id"] for d in g["documents"] for m in d["memories"]}
        for d in g["documents"]:
            for m in d["memories"]:
                self.assertTrue(set(m["memoryRelations"]) <= ids)
        self.assertLessEqual(len(memgraph._dump(g).encode()), budget)

    def test_oversized_note_is_skipped(self):
        big = self.root / "projects" / "alpha" / "sessions" / "huge.md"
        big.write_text(note("huge1", extra="") + "x" * (memgraph.MAX_NOTE_BYTES + 10), encoding="utf-8")
        self.assertNotIn("note:huge1", docs_by_id(memgraph.graph(self.root)))

    def test_parse_graph_params(self):
        self.assertEqual(memgraph.parse_graph_params({}), {"project": None, "min_shared": 2, "archived": True,
                                                           "limit_docs": 3000})
        got = memgraph.parse_graph_params({"project": " alpha ", "minShared": "1", "archived": "0",
                                           "limitDocs": "99999"})
        self.assertEqual(got, {"project": "alpha", "min_shared": 1, "archived": False, "limit_docs": 3000})
        self.assertEqual(memgraph.parse_graph_params({"minShared": "-4", "limitDocs": "0"})["min_shared"], 1)
        self.assertEqual(memgraph.parse_graph_params({"limitDocs": "0"})["limit_docs"], 1)
        for bad in ({"minShared": "many"}, {"limitDocs": "x"}, {"archived": "maybe"}):
            with self.assertRaises(ValueError):
                memgraph.parse_graph_params(bad)


class CacheTests(FixtureCase):
    def test_unchanged_vault_returns_the_cached_bytes(self):
        first = memgraph.graph_bytes(self.root)
        self.assertIs(memgraph.graph_bytes(self.root), first)
        self.assertEqual(json.loads(first)["stats"]["documents"], 8)

    def test_different_params_are_cached_separately(self):
        a = memgraph.graph_bytes(self.root, min_shared=1)
        b = memgraph.graph_bytes(self.root, min_shared=2)
        self.assertNotEqual(a, b)
        self.assertIs(memgraph.graph_bytes(self.root, min_shared=1), a)

    def test_changed_file_invalidates_and_only_it_is_reparsed(self):
        first = memgraph.graph_bytes(self.root)
        idx = memgraph.index_for(self.root)
        reads = []
        original = memgraph.note_from_file

        def counting(text, **kw):
            reads.append(kw["rel"][-1])
            return original(text, **kw)

        path = self.root / "projects" / "gamma" / "sessions" / "cursor-c1.md"
        text = path.read_text(encoding="utf-8").replace("2026-11-09", "2026-11-20")
        path.write_text(text, encoding="utf-8")
        os.utime(path, ns=(10**18, 10**18 + 5))
        memgraph.note_from_file = counting
        try:
            second = memgraph.graph_bytes(self.root)
        finally:
            memgraph.note_from_file = original
        self.assertNotEqual(first, second)
        self.assertEqual(reads, ["cursor-c1.md"])
        self.assertEqual(json.loads(second)["documents"][0]["id"], "note:c1")   # now the newest
        self.assertIs(idx, memgraph.index_for(self.root))

    def test_deleted_file_disappears(self):
        memgraph.graph_bytes(self.root)
        (self.root / "projects" / "beta" / "sessions" / "hermes-b2.md").unlink()
        ids = {d["id"] for d in json.loads(memgraph.graph_bytes(self.root))["documents"]}
        self.assertNotIn("note:b2", ids)


class NoteTests(FixtureCase):
    def test_note_payload(self):
        got = memgraph.note(self.root, "a1")
        self.assertEqual(got["id"], "a1")
        self.assertEqual(got["project"], "alpha")
        self.assertEqual(got["date"], "2026-11-01")
        self.assertEqual(got["agent"], "hermes")
        self.assertEqual(got["essence"], "Short essence.")
        self.assertTrue(got["body"].startswith("# session a1"))
        self.assertEqual([e["name"] for e in got["entities"]], ["Redis", "New API", "Old API", "Only Here"])
        self.assertEqual(got["links"][0], {"from": "New API", "rel": "replaces", "to": "Old API"})
        self.assertEqual(got["claims"], [])
        self.assertFalse(got["archived"])
        self.assertFalse(got["bodyTruncated"])

    def test_claims_are_returned_in_full(self):
        got = memgraph.note(self.root, "a2")
        self.assertEqual(got["claims"][0]["corrected_to"], "Bar")
        self.assertEqual(got["claims"][0]["evidence"], "it was: wrong")

    def test_accepts_document_and_memory_ids(self):
        self.assertEqual(memgraph.note(self.root, "note:b1")["id"], "b1")
        self.assertEqual(memgraph.note(self.root, "ent:redis@note:c1")["id"], "c1")

    def test_archived_note_is_readable_and_flagged(self):
        got = memgraph.note(self.root, "old1")
        self.assertTrue(got["archived"])

    def test_unknown_and_hostile_ids_are_none(self):
        for raw in ("", None, "nope", "../../etc/passwd", "/etc/passwd", "projects/alpha/sessions/hermes-a1",
                    "hermes-a1.md", "..", "a1/../a1", "x" * 5000):
            self.assertIsNone(memgraph.note(self.root, raw), repr(raw)[:40])

    def test_body_is_capped(self):
        long_body = "word " * (memgraph.MAX_BODY_BYTES // 5 + 1000)
        path = self.root / "projects" / "alpha" / "sessions" / "long.md"
        path.write_text(note("long1", body=long_body), encoding="utf-8")
        old = memgraph.MAX_NOTE_BYTES
        memgraph.MAX_NOTE_BYTES = 10 * 1024 * 1024
        try:
            memgraph.clear_cache()
            got = memgraph.note(self.root, "long1")
        finally:
            memgraph.MAX_NOTE_BYTES = old
        self.assertTrue(got["bodyTruncated"])
        self.assertLessEqual(len(got["body"].encode()), memgraph.MAX_BODY_BYTES)

    def test_missing_vault(self):
        self.assertIsNone(memgraph.note(self.root / "nope", "a1"))


if __name__ == "__main__":
    unittest.main()
