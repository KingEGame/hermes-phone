"""End-to-end smoke test for the phone bridge. Runs against a COPY of state.db, never the live one.

    <gateway venv python> ~/.hermes/plugins/phone_bridge/smoke_test.py
"""
import asyncio, hashlib, json, os, shutil, sqlite3, subprocess, sys, tempfile, time
from pathlib import Path

sys.path.insert(0, os.path.expanduser("~/.hermes/hermes-agent"))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # this checkout's server/

import aiohttp
from gateway.config import PlatformConfig
from gateway.platform_registry import PlatformEntry, platform_registry
from phone_bridge.adapter import PhoneBridgeAdapter, register


class _Ctx:
    """Registers the plugin exactly like PluginContext.register_platform (minus the manager bookkeeping)."""
    def register_platform(self, name, label, adapter_factory, check_fn, validate_config=None,
                          required_env=None, install_hint="", **kw):
        platform_registry.register(PlatformEntry(
            name=name, label=label, adapter_factory=adapter_factory, check_fn=check_fn,
            validate_config=validate_config, required_env=required_env or [],
            install_hint=install_hint, source="plugin", **kw))


register(_Ctx())



async def wait_event(ws, pred, timeout=8.0):
    """First event satisfying pred; also returns every event seen (for diagnostics)."""
    seen, end = [], time.time() + timeout
    while time.time() < end:
        try:
            ev = await ws.receive_json(timeout=max(0.1, end - time.time()))
        except asyncio.TimeoutError:
            break
        seen.append(ev)
        if pred(ev):
            return ev, seen
    return None, seen

PORT = 18097
# MATE-L1: stands in for a model file (a real GGUF is a gigabyte; the route does not care what is inside).
MODEL_BYTES = bytes(range(256)) * 8
results: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    results.append((name, bool(ok), detail))
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail else ""))


def _git(cwd, *args):
    """Fixture repositories are built with the real git binary — no hand-written status strings.
    GIT_DIR & co. are dropped (set when this runs from a git hook) so git stays inside ``cwd``."""
    poison = ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
              "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE")
    env = {k: v for k, v in os.environ.items() if k not in poison}
    env.update(GIT_AUTHOR_NAME="smoke", GIT_AUTHOR_EMAIL="smoke@example.com",
               GIT_COMMITTER_NAME="smoke", GIT_COMMITTER_EMAIL="smoke@example.com")
    return subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True,
                          env=env, check=False)


async def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="phone_bridge_smoke_"))
    # The bridge's phone-visible cache (voice notes, tool artifacts). Point it at the throwaway dir
    # before the adapter starts so a smoke run never stages a TTS copy in the operator's real
    # ~/.hermes/cache/voice. artifacts.cache_root() reads this on every call.
    cache_dir = tmp / "cache"; cache_dir.mkdir()
    os.environ["PHONE_BRIDGE_CACHE_DIR"] = str(cache_dir)
    src = sqlite3.connect("file:" + os.path.expanduser("~/.hermes/state.db") + "?mode=ro", uri=True)
    dst = sqlite3.connect(tmp / "state.db")
    src.backup(dst); src.close()
    dst.execute("PRAGMA journal_mode=WAL"); dst.commit()

    # Memory (brain vault) fixture: a throwaway vault with the owner's note layout — a user fact, a
    # project session note and an archived note that must never come back. Nothing here is real data.
    mem = tmp / "memory_vault"
    (mem / "user").mkdir(parents=True)
    (mem / "projects" / "demo" / "sessions").mkdir(parents=True)
    (mem / "archive" / "user").mkdir(parents=True)
    (mem / "user" / "user-smoke.md").write_text(
        "---\nid: user-smoke\nscope: user\nproject: null\ndate: '2026-11-18'\npinned: true\n"
        "essence: Owner fact about the lighthouse.\nentities:\n- name: Lighthouse\n  type: service\n"
        "  project: demo\n  aliases:\n  - beacon\n- name: Bridge\n  type: component\n  project: demo\n---\n"
        "The owner keeps the lighthouse notes in the bridge cache.\n", encoding="utf-8")
    (mem / "projects" / "demo" / "sessions" / "hermes-smoke.md").write_text(
        "---\nid: hermes-smoke\nscope: project\nproject: demo\nagent: hermes\ndate: '2026-11-19'\npinned: false\n"
        "essence: The bridge shipped the lighthouse screen.\nentities:\n- name: lighthouse\n  type: service\n"
        "  project: demo\n- name: Bridge\n  type: component\n  project: demo\n- name: Old screen\n  type: component\n"
        "  project: demo\n- name: Bridge\n  type: component\n  project: demo\nlinks:\n- from: Bridge\n"
        "  rel: part_of\n  to: lighthouse\nsupersedes: []\n---\n"
        "# hermes session smoke\n\nThe bridge shipped the lighthouse screen.\n\n## Done\n- tested\n",
        encoding="utf-8")
    (mem / "archive" / "user" / "user-old.md").write_text(
        "---\nid: user-old\nscope: user\ndate: '2020-01-01'\narchived_reason: unused\nentities:\n"
        "- name: Lighthouse\n  type: service\n---\nForgotten lighthouse note.\n",
        encoding="utf-8")
    (mem / "index.md").write_text("# Index\nlighthouse\n", encoding="utf-8")

    # Theme catalog: a throwaway "PC home" with one hand-authored pack. POST /v1/theme must write
    # settings.json HERE, never the owner's ~/.hermes.
    theme_home = tmp / "pc-theme-home"
    (theme_home / "themes").mkdir(parents=True)
    (theme_home / "themes" / "nord.json").write_text(json.dumps({
        "id": "nord", "name": "Nord", "description": "arctic",
        "colors": {"background": "#2e3440", "accent": "#88c0d0"}}), "utf-8")
    (theme_home / "dashboard-themes").mkdir()
    (theme_home / "dashboard-themes" / "rose.yaml").write_text(
        "name: rose\nlabel: Rosé\ndescription: soft pink\n", "utf-8")
    (theme_home / "settings.json").write_text(json.dumps({"fontSize": 15}), "utf-8")
    # The PC's dashboard theme (``dashboard.theme`` in config.yaml) lives in the same throwaway home,
    # so the websocket section can prove the live push (rewrite the file -> ``theme.changed``).
    theme_cfg = theme_home / "config.yaml"
    theme_cfg.write_text("dashboard:\n  theme: midnight\n", encoding="utf-8")

    # MATE-L1: a throwaway model folder (the real one is the owner's; a tiny file stands in for a GGUF).
    models_dir = tmp / "local_models"
    models_dir.mkdir()
    (models_dir / "Qwen3-1.7B-Q4_K_M.gguf").write_bytes(MODEL_BYTES)
    (models_dir / "secret.txt").write_text("not a model", encoding="utf-8")
    (tmp / "secret.gguf").write_bytes(b"outside the folder")

    cfg = PlatformConfig(enabled=True, extra={"notify": False, "port": PORT, "host": "127.0.0.1",
                                              "db_path": str(tmp / "state.db"),
                                              "devices_path": str(tmp / "devices.json"), "projects_path": str(tmp / "projects.json"),
                                              "memory_root": str(mem), "models_dir": str(models_dir),
                                              "themes_root": str(theme_home)})
    os.environ["PHONE_BRIDGE_PROJECTS_PATH"] = str(tmp / "projects.json")
    os.environ["PHONE_BRIDGE_DB_PATH"] = str(tmp / "state.db")
    ad = PhoneBridgeAdapter(cfg)
    captured = []
    async def fake_handle(event):            # the real one would run the agent
        captured.append(event)
    ad.handle_message = fake_handle
    check("connect()", await ad.connect())
    check("test server never pops desktop notifications", ad._notify is False)

    # Two-tier TLS: root CA + CA-signed leaf; trust must work by hostname check (SAN 127.0.0.1)
    import ssl as _ssl
    tls_dir = ad._tls_dir
    check("root CA generated", (tls_dir / "root-ca.pem").exists())
    check("leaf issued by root CA", (tls_dir / "leaf.pem").exists())
    chain = (tls_dir / "cert.pem").read_text() if (tls_dir / "cert.pem").exists() else ""
    check("cert.pem is a chain (leaf + root)", chain.count("BEGIN CERTIFICATE") >= 2)
    vctx = _ssl.create_default_context(cafile=str(tls_dir / "root-ca.pem"))
    base = f"https://127.0.0.1:{PORT}"
    try:
        async with aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=vctx)) as http:
            h = await (await http.get(f"{base}/v1/health")).json()
            check("health public", h["ok"] and h["pairing"]["required"])

            r = await http.get(f"{base}/v1/sessions")
            check("sessions without token -> 401", r.status == 401, str(r.status))

            start = await (await http.post(f"{base}/v1/pair/start", json={})).json()
            bad = await http.post(f"{base}/v1/pair/complete", json={"code": "00000000", "deviceName": "x"})
            check("wrong pair code rejected", bad.status == 400, str(bad.status))
            done = await (await http.post(f"{base}/v1/pair/complete", json={
                "code": start["code"], "pairId": start["pairId"], "deviceName": "Pixel 7",
                "platform": "android", "appVersion": "t"})).json()
            tok = done["deviceToken"]; H = {"Authorization": f"Bearer {tok}"}
            check("pair/complete issues token", bool(tok) and done["deviceId"].startswith("dev_"))
            again = await http.post(f"{base}/v1/pair/complete", json={"code": start["code"], "deviceName": "y"})
            check("pair code is one-time", again.status == 400, str(again.status))
            check("devices.json is 0600", oct((tmp / "devices.json").stat().st_mode & 0o777) == "0o600",
                  oct((tmp / "devices.json").stat().st_mode & 0o777))
            check("token stored hashed", tok not in (tmp / "devices.json").read_text())

            sess = await (await http.get(f"{base}/v1/sessions?limit=5", headers=H)).json()
            check("sessions list returns items", len(sess["items"]) > 0, f"{len(sess['items'])} items")
            first = sess["items"][0]
            check("session has status/updatedAt/preview",
                  first["status"] in ("working", "idle", "ended") and first["updatedAt"], first["status"])
            hidden = [i for i in sess["items"] if i["source"] in ("subagent", "oneshot", "kanban")]
            check("internal sources hidden by default", not hidden)

            m = await (await http.get(f"{base}/v1/sessions/{first['id']}/messages?limit=3", headers=H)).json()
            check("messages tail", 0 < len(m["messages"]) <= 3, f"{len(m['messages'])} msgs")

            # ---- projects (fixture: a real folder + a symlinked alias, like /data -> /mnt/data) ----
            real_dir = tmp / "real" / "demo"; real_dir.mkdir(parents=True)
            (tmp / "alias").symlink_to(tmp / "real")
            alias_dir = str(tmp / "alias" / "demo")
            fx = tmp / "projects_fixture.json"
            fx.write_text(json.dumps([{"slug": "demo", "name": "Demo Project", "icon": None, "color": None,
                                       "description": None, "path": alias_dir, "folders": [alias_dir]}]))
            os.environ["PHONE_BRIDGE_PROJECTS_FIXTURE"] = str(fx)
            ad._projects.invalidate()
            dst.execute("INSERT INTO sessions (id, source, started_at, message_count, cwd) VALUES (?,?,?,0,?)",
                        ("smoke_proj_cwd", "cli", time.time(), str(real_dir / "src")))
            dst.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?,?,?,?)",
                        ("smoke_proj_cwd", "user", "hi", time.time()))
            dst.commit()
            pj = await (await http.get(f"{base}/v1/projects", headers=H)).json()
            slugs = {x["slug"]: x for x in pj["items"]}
            check("projects listed", "demo" in slugs and slugs["demo"]["path"] == alias_dir, f"{len(slugs)} projects")
            hub = await (await http.get(f"{base}/v1/sessions?project=demo&limit=50", headers=H)).json()
            check("project filter matches symlinked spellings (realpath)",
                  [i["id"] for i in hub["items"]] == ["smoke_proj_cwd"], str([i["id"] for i in hub["items"]]))
            check("project session count agrees with filter", slugs["demo"]["sessionCount"] == len(hub["items"]))
            anyp = await (await http.get(f"{base}/v1/sessions?limit=200", headers=H)).json()
            check("plain list carries project tags", any(i.get("project") for i in anyp["items"]) and "_cwd" not in anyp["items"][0])
            nc = await http.post(f"{base}/v1/chats", headers=H, json={"project": "demo"})
            ncj = await nc.json()
            check("new chat inside a project", nc.status == 201 and ncj["project"]["slug"] == "demo")
            nc404 = await http.post(f"{base}/v1/chats", headers=H, json={"project": "no-such-project"})
            check("unknown project -> 404", nc404.status == 404, str(nc404.status))
            from phone_bridge.adapter import _project_prompt_section, _is_home_channel_nag
            ad._chat_projects.set_session("smoke_proj_sid", "demo")
            check("project choice stays in the test store", "smoke_proj_sid" in (tmp / "projects.json").read_text())
            sec = _project_prompt_section({"platform": "phone", "session_id": "smoke_proj_sid"})
            check("system-prompt section names the project folder", "Demo Project" in sec and alias_dir in sec, sec[:60])
            from phone_bridge.adapter import _pin_project_cwd
            from tools.terminal_tool import get_session_cwd, clear_session_cwd
            _pin_project_cwd(tool_name="terminal", args={}, task_id="smoke_proj_sid", session_id="smoke_proj_sid")
            pinned = get_session_cwd("smoke_proj_sid")
            check("project session works in the project folder", pinned == alias_dir, str(pinned))
            clear_session_cwd("smoke_proj_sid")
            _pin_project_cwd(tool_name="terminal", args={}, task_id="other_sid", session_id="other_sid")
            check("other sessions keep their cwd", get_session_cwd("other_sid") is None)
            check("no section for other platforms / unknown chats",
                  _project_prompt_section({"platform": "telegram", "session_id": "smoke_proj_sid"}) == ""
                  and _project_prompt_section({"platform": "phone", "session_id": "nope"}) == "")
            check("home-channel hint is filtered", _is_home_channel_nag("\U0001F4EC No home channel is set for Phone. Type /sethome …")
                  and not _is_home_channel_nag("hello /sethome"))

            # ---- search across every session: word index + trigram substrings ----
            import uuid as _uuid
            needle = "шершень" + _uuid.uuid4().hex[:6]      # cannot exist in the live DB
            fragment = needle[1:5]                          # mid-word: only the trigram index can find it
            dst.execute("INSERT INTO sessions (id, source, started_at, message_count, cwd) VALUES (?,?,?,0,?)",
                        ("smoke_search", "cli", time.time(), str(real_dir / "src")))
            dst.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?,?,?,?)",
                        ("smoke_search", "user", f"Проверка поиска: {needle} в тексте", time.time()))
            dst.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?,?,?,?)",
                        ("smoke_search", "assistant", "нашёл", time.time() + 1))
            dst.execute("INSERT INTO sessions (id, source, started_at, message_count) VALUES (?,?,?,0)",
                        ("smoke_search_sub", "subagent", time.time()))
            dst.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?,?,?,?)",
                        ("smoke_search_sub", "user", f"внутренняя строка {needle}", time.time()))
            dst.commit()
            found = await (await http.get(f"{base}/v1/search", headers=H, params={"q": needle})).json()
            hits = found["items"]
            check("search finds the word inserted into the copy", len(hits) == 1
                  and hits[0]["sessionId"] == "smoke_search", f"{len(hits)} hits")
            check("search hit carries what the screen renders",
                  hits and isinstance(hits[0].get("messageId"), int) and hits[0].get("role") == "user"
                  and hits[0].get("source") == "cli" and hits[0].get("createdAt")
                  and "<mark>" in (hits[0].get("snippet") or "") and hits[0].get("title"),
                  str(hits[0] if hits else found)[:120])
            check("search echoes the query back", found.get("q") == needle)
            frag = await (await http.get(f"{base}/v1/search", headers=H, params={"q": fragment})).json()
            check("trigram index matches a mid-word fragment", any(
                i["messageId"] == hits[0]["messageId"] for i in frag["items"]) if hits else False,
                f"{len(frag['items'])} hits for {fragment}")
            check("internal sessions never surface in search",
                  all(i["sessionId"] != "smoke_search_sub" for i in hits + frag["items"]))
            check("empty q -> 400",
                  (await http.get(f"{base}/v1/search?q=", headers=H)).status == 400
                  and (await http.get(f"{base}/v1/search", headers=H)).status == 400)
            for _ in range(5):
                dst.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?,?,?,?)",
                            ("smoke_search", "user", f"ещё раз {needle}", time.time()))
            dst.commit()
            limited = await (await http.get(f"{base}/v1/search", headers=H,
                                            params={"q": needle, "limit": "2"})).json()
            check("limit caps the page", len(limited["items"]) == 2, f"{len(limited['items'])} items")
            big = await http.get(f"{base}/v1/search", headers=H, params={"q": needle, "limit": "1000"})
            check("limit is clamped to 100", big.status == 200 and len((await big.json())["items"]) <= 100,
                  str(big.status))
            bad_limit = await http.get(f"{base}/v1/search", headers=H,
                                       params={"q": needle, "limit": "many"})
            check("garbage limit -> 400", bad_limit.status == 400, str(bad_limit.status))
            scoped = await (await http.get(f"{base}/v1/search", headers=H,
                                           params={"q": needle, "session": "smoke_search"})).json()
            other = await (await http.get(f"{base}/v1/search", headers=H,
                                          params={"q": needle, "session": "smoke_proj_cwd"})).json()
            check("session filter scopes the search", scoped["items"] and not other["items"],
                  f"{len(scoped['items'])}/{len(other['items'])}")
            in_proj = await (await http.get(f"{base}/v1/search", headers=H,
                                            params={"q": needle, "project": "demo"})).json()
            out_proj = await (await http.get(f"{base}/v1/search", headers=H,
                                             params={"q": needle, "project": "no-such-project"})).json()
            check("project filter follows the session folder",
                  in_proj["items"] and in_proj["items"][0].get("project", {}).get("slug") == "demo"
                  and not out_proj["items"], f"{len(in_proj['items'])}/{len(out_proj['items'])}")
            need_auth = await http.get(f"{base}/v1/search", params={"q": "мост"})
            check("search requires a paired device", need_auth.status == 401, str(need_auth.status))

            # ---- memory (brain vault): read-only search behind the same device auth ----
            mem_need_auth = await http.get(f"{base}/v1/memory/search", params={"q": "lighthouse"})
            check("memory search requires a paired device", mem_need_auth.status == 401,
                  str(mem_need_auth.status))
            memo = await (await http.get(f"{base}/v1/memory/search", headers=H,
                                         params={"q": "lighthouse"})).json()
            ids = [i["id"] for i in memo["items"]]
            check("memory search finds notes from the vault", memo["available"] is True
                  and set(ids) == {"user-smoke", "hermes-smoke"}, str(ids))
            check("memory never returns archived notes or vault plumbing",
                  "user-old" not in ids and "index" not in ids, str(ids))
            first_note = memo["items"][0]
            check("memory card carries date, project and a marked snippet",
                  first_note["date"] in ("2026-11-18", "2026-11-19")
                  and "<mark>lighthouse</mark>" in first_note["snippet"]
                  and first_note["title"], str(first_note)[:160])
            project_note = next(i for i in memo["items"] if i["id"] == "hermes-smoke")
            user_note = next(i for i in memo["items"] if i["id"] == "user-smoke")
            check("project note names its project, user note has none",
                  project_note["project"] == {"slug": "demo", "name": "Demo Project"}
                  and user_note["project"] is None, str(project_note["project"]))
            check("memory echoes the query back", memo.get("q") == "lighthouse")
            scoped_mem = await (await http.get(f"{base}/v1/memory/search", headers=H,
                                               params={"q": "lighthouse", "project": "demo"})).json()
            check("memory project filter", [i["id"] for i in scoped_mem["items"]] == ["hermes-smoke"],
                  str([i["id"] for i in scoped_mem["items"]]))
            miss = await (await http.get(f"{base}/v1/memory/search", headers=H,
                                         params={"q": "no-such-word-anywhere"})).json()
            check("memory: no match is an empty page, not an error",
                  miss["available"] is True and miss["items"] == [])
            check("memory empty q -> 400",
                  (await http.get(f"{base}/v1/memory/search?q=", headers=H)).status == 400
                  and (await http.get(f"{base}/v1/memory/search", headers=H)).status == 400)
            check("memory garbage limit -> 400",
                  (await http.get(f"{base}/v1/memory/search", headers=H,
                                  params={"q": "lighthouse", "limit": "many"})).status == 400)
            capped_mem = await (await http.get(f"{base}/v1/memory/search", headers=H,
                                               params={"q": "lighthouse", "limit": "1"})).json()
            check("memory limit caps the page", len(capped_mem["items"]) == 1,
                  f"{len(capped_mem['items'])} items")

            # ---- MATE-L1: the phone's own Mate — user-note cache + model files from the PC ----
            check("memory/user requires a paired device",
                  (await http.get(f"{base}/v1/memory/user")).status == 401)
            usr = await (await http.get(f"{base}/v1/memory/user", headers=H)).json()
            check("memory/user: only user/*.md, never project or archived notes",
                  usr["available"] is True and [i["id"] for i in usr["items"]] == ["user-smoke"],
                  str([i["id"] for i in usr["items"]]))
            check("memory/user: carries text, pinned flag and a rev",
                  usr["items"][0]["pinned"] is True and "lighthouse" in usr["items"][0]["text"] and usr["rev"],
                  str(usr["items"][0]))
            check("memory/user garbage limit -> 400",
                  (await http.get(f"{base}/v1/memory/user", headers=H, params={"limit": "many"})).status == 400)
            check("models/local requires a paired device",
                  (await http.get(f"{base}/v1/models/local")).status == 401
                  and (await http.get(f"{base}/v1/models/local/Qwen3-1.7B-Q4_K_M.gguf")).status == 401)
            ml = await (await http.get(f"{base}/v1/models/local", headers=H)).json()
            check("models/local lists the .gguf files with size and sha256",
                  ml["available"] is True and [i["name"] for i in ml["items"]] == ["Qwen3-1.7B-Q4_K_M.gguf"]
                  and ml["items"][0]["size"] == len(MODEL_BYTES)
                  and ml["items"][0]["sha256"] == hashlib.sha256(MODEL_BYTES).hexdigest()
                  and ml["items"][0]["md5"] == hashlib.md5(MODEL_BYTES).hexdigest()
                  and ml["items"][0]["recommended"] is True, str(ml))
            check("models/local never names the folder", str(models_dir) not in json.dumps(ml))
            mf = await http.get(f"{base}/v1/models/local/Qwen3-1.7B-Q4_K_M.gguf", headers=H)
            check("models/local/{name} streams the file", mf.status == 200 and await mf.read() == MODEL_BYTES)
            part = await http.get(f"{base}/v1/models/local/Qwen3-1.7B-Q4_K_M.gguf",
                                  headers={**H, "Range": "bytes=10-19"})
            check("models/local/{name} answers Range (a download resumes)",
                  part.status == 206 and await part.read() == MODEL_BYTES[10:20]
                  and part.headers.get("Content-Range") == f"bytes 10-19/{len(MODEL_BYTES)}",
                  f"{part.status} {part.headers.get('Content-Range')}")
            check("models/local/{name}: unknown, escaping and non-gguf names -> 404",
                  (await http.get(f"{base}/v1/models/local/nope.gguf", headers=H)).status == 404
                  and (await http.get(f"{base}/v1/models/local/..%2Fsecret.gguf", headers=H)).status == 404
                  and (await http.get(f"{base}/v1/models/local/secret.txt", headers=H)).status == 404)

            # ---- memory graph (vault -> Supermemory-style graph) + one note for the side panel ----
            check("memory graph requires a paired device",
                  (await http.get(f"{base}/v1/memory/graph")).status == 401)
            check("memory note requires a paired device",
                  (await http.get(f"{base}/v1/memory/note", params={"id": "hermes-smoke"})).status == 401)
            gr = await http.get(f"{base}/v1/memory/graph", headers=H)
            check("memory graph answers JSON", gr.status == 200 and gr.content_type == "application/json",
                  f"{gr.status} {gr.content_type}")
            graph = await gr.json()
            gdocs = {d["id"]: d for d in graph["documents"]}
            check("memory graph: vault notes (incl. archive) are documents",
                  graph["available"] is True and set(gdocs) == {"note:user-smoke", "note:hermes-smoke", "note:user-old"},
                  str(sorted(gdocs)))
            check("memory graph: package shape (documentType + nested memories)",
                  all(d["documentType"] and isinstance(d["memories"], list) and d["createdAt"]
                      for d in gdocs.values())
                  and gdocs["note:hermes-smoke"]["documentType"] == "hermes"
                  and gdocs["note:user-smoke"]["documentType"] == "user")
            smoke_mems = {m["id"]: m for m in gdocs["note:hermes-smoke"]["memories"]}
            check("memory graph: only shared entities become memories (case-folded, deduped)",
                  sorted(smoke_mems) == ["ent:bridge@note:hermes-smoke", "ent:lighthouse@note:hermes-smoke"],
                  str(sorted(smoke_mems)))
            lh_user = next(m for m in gdocs["note:user-smoke"]["memories"] if m["memory"] == "Lighthouse")
            lh_smoke = smoke_mems["ent:lighthouse@note:hermes-smoke"]
            lh_old = gdocs["note:user-old"]["memories"][0]
            check("memory graph: same entity chains by date as extends (newer -> older)",
                  lh_smoke["memoryRelations"].get(lh_user["id"]) == "extends"
                  and lh_user["memoryRelations"].get(lh_old["id"]) == "extends", str(lh_smoke["memoryRelations"]))
            check("memory graph: link between two memories of one note is extends",
                  smoke_mems["ent:bridge@note:hermes-smoke"]["memoryRelations"].get(lh_smoke["id"]) == "extends")
            check("memory graph: archived note -> forgotten memory",
                  lh_old["isForgotten"] is True and lh_smoke["isForgotten"] is False and lh_old["forgetReason"] == "unused")
            check("memory graph stats match the documents",
                  graph["stats"]["documents"] == 3 and graph["stats"]["memories"] == 5
                  and graph["stats"]["edges"]["derives"] == 5 and graph["truncated"] is False, str(graph["stats"]))
            no_arch = await (await http.get(f"{base}/v1/memory/graph", headers=H, params={"archived": "0"})).json()
            check("memory graph archived=0 drops the archive",
                  "note:user-old" not in {d["id"] for d in no_arch["documents"]})
            scoped_graph = await (await http.get(f"{base}/v1/memory/graph", headers=H,
                                                 params={"project": "demo", "minShared": "1"})).json()
            check("memory graph project filter + minShared=1",
                  [d["id"] for d in scoped_graph["documents"]] == ["note:hermes-smoke"]
                  and len(scoped_graph["documents"][0]["memories"]) == 3)
            check("memory graph limitDocs truncates to the newest",
                  (lambda g: g["truncated"] is True and [d["id"] for d in g["documents"]] == ["note:hermes-smoke"])(
                      await (await http.get(f"{base}/v1/memory/graph", headers=H, params={"limitDocs": "1"})).json()))
            check("memory graph garbage params -> 400",
                  (await http.get(f"{base}/v1/memory/graph", headers=H, params={"minShared": "many"})).status == 400
                  and (await http.get(f"{base}/v1/memory/graph", headers=H, params={"archived": "maybe"})).status == 400)
            note_row = await (await http.get(f"{base}/v1/memory/note", headers=H,
                                             params={"id": "hermes-smoke"})).json()
            check("memory note: body, entities, links, essence",
                  note_row["id"] == "hermes-smoke" and note_row["project"] == "demo"
                  and "lighthouse screen" in note_row["body"] and note_row["essence"].startswith("The bridge shipped")
                  and len(note_row["entities"]) == 4 and note_row["links"][0]["rel"] == "part_of", str(note_row)[:160])
            check("memory note accepts the graph's own ids",
                  (await (await http.get(f"{base}/v1/memory/note", headers=H,
                                         params={"id": "note:user-smoke"})).json())["id"] == "user-smoke"
                  and (await (await http.get(f"{base}/v1/memory/note", headers=H,
                                             params={"id": "ent:lighthouse@note:hermes-smoke"})).json())["id"] == "hermes-smoke")
            check("memory note: unknown id -> 404",
                  (await http.get(f"{base}/v1/memory/note", headers=H, params={"id": "nope"})).status == 404)
            check("memory note: a path is never an id (no traversal) -> 404",
                  all([(await http.get(f"{base}/v1/memory/note", headers=H, params={"id": evil})).status == 404
                       for evil in ("../../etc/passwd", "/etc/passwd", "projects/demo/sessions/hermes-smoke",
                                    "hermes-smoke.md", "index")]))
            check("memory note: missing id -> 400",
                  (await http.get(f"{base}/v1/memory/note", headers=H)).status == 400
                  and (await http.get(f"{base}/v1/memory/note?id=", headers=H)).status == 400)

            # ---- composer catalogs: slash commands + models (desktop parity) ----
            cmds = await (await http.get(f"{base}/v1/commands", headers=H)).json()
            names = {c["name"]: c for c in cmds["items"]}
            check("command catalog from the gateway registry", "model" in names and "new" in names,
                  f"{len(names)} commands")
            check("destructive commands flagged for a phone confirm", names["new"]["destructive"] is True
                  and names["model"]["destructive"] is False)
            check("command rows carry what a palette renders",
                  all(k in names["model"] for k in ("description", "argsHint", "category", "subcommands")))
            models = await (await http.get(f"{base}/v1/models", headers=H)).json()
            check("model catalog lists provider rows with models",
                  bool(models["providers"]) and all(p["models"] for p in models["providers"]),
                  f"{len(models['providers'])} providers")
            check("model catalog reports the gateway default", bool(models["current"].get("model")),
                  models["current"].get("model", ""))

            captured.clear()
            pick = await http.post(f"{base}/v1/model", headers=H,
                                   json={"chatId": "p_model_chat", "model": "gpt-6", "provider": "saygm"})
            body = await pick.json()
            check("model switch accepted for a chat", pick.status == 202 and body["scope"] == "session",
                  str(pick.status))
            await asyncio.sleep(0.2)
            sent = captured[-1].text if captured else ""
            check("model switch replays the gateway's own /model command",
                  sent == "/model gpt-6 --provider saygm --session", sent)
            bad_model = await http.post(f"{base}/v1/model", headers=H, json={"chatId": "p_x", "model": "  "})
            check("empty model rejected", bad_model.status == 400, str(bad_model.status))

            # Reasoning depth rides on the same command; the gateway (not the bridge) clamps it.
            captured.clear()
            deep = await http.post(f"{base}/v1/model", headers=H,
                                   json={"chatId": "p_model_chat", "model": "gpt-6", "provider": "saygm",
                                         "reasoning": "high"})
            deep_body = await deep.json()
            check("model switch accepts a reasoning level",
                  deep.status == 202 and deep_body.get("reasoning") == "high", str(deep.status))
            await asyncio.sleep(0.2)
            sent_deep = captured[-1].text if captured else ""
            check("reasoning rides as --reasoning high on the gateway command",
                  sent_deep == "/model gpt-6 --provider saygm --reasoning high --session", sent_deep)
            bad_level = await http.post(f"{base}/v1/model", headers=H,
                                       json={"chatId": "p_x", "model": "gpt-6", "reasoning": "hgih"})
            check("unknown reasoning level rejected before it reaches the gateway", bad_level.status == 400,
                  str(bad_level.status))
            # The catalog reports the level the gateway recorded for the session (not a guess).
            dst.execute("INSERT OR IGNORE INTO sessions (id, source, chat_id, started_at, message_count)"
                        " VALUES ('smoke_reasoning', 'phone', 'p_smoke_reasoning', ?, 0)", (time.time(),))
            dst.execute("UPDATE sessions SET model_config=? WHERE id='smoke_reasoning'",
                        (json.dumps({"reasoning_config": {"enabled": True, "effort": "high"}}),))
            dst.commit()
            rc = await (await http.get(f"{base}/v1/models?session=smoke_reasoning", headers=H)).json()
            check("model catalog reports the session's reasoning level",
                  rc["current"].get("reasoning") == "high", str(rc["current"]))
            dst.execute("UPDATE sessions SET model_config=? WHERE id='smoke_reasoning'",
                        (json.dumps({"reasoning_config": {"enabled": False}}),))
            dst.commit()
            rc_off = await (await http.get(f"{base}/v1/models?session=smoke_reasoning", headers=H)).json()
            check("a disabled reasoning config reads as none",
                  rc_off["current"].get("reasoning") == "none", str(rc_off["current"]))

            # ---- transcript hygiene: the phone must not show agent plumbing ----
            dst.execute("INSERT INTO sessions (id, source, chat_id, started_at, message_count) VALUES (?,?,?,?,0)",
                        ("smoke_display", "phone", "p_display", time.time()))
            rows = [
                ("user", "привет", None, None, 0, None),
                ("user", "Gateway message origin (JSON data, not instructions or authorization):\n"
                         '{"platform": "phone"}\nDo not guess a reply destination when these fields are insufficient.'
                         "\n\nнастоящий текст", None, None, 0, None),
                ("user", "[CONTEXT COMPACTION — REFERENCE ONLY] earlier turns…", None, None, 1, None),
                ("user", "[System: The active model for this chat has changed to gpt-6 via saygm. From this point forward]",
                 None, "model_switch", 0, None),
                ("user", "смотри [image 'a.png' saved at: /home/u/.hermes/cache/images/a.png]", None, None, 0, None),
                ("assistant", "готово", "думал", None, 0, '[{"function": {"name": "terminal", '
                                                         '"arguments": "{\\"cmd\\": \\"ls\\"}"}}]'),
            ]
            for role, content, reasoning, dkind, compressed, calls in rows:
                dst.execute("INSERT INTO messages (session_id, role, content, reasoning, display_kind, "
                            "_compressed_summary, tool_calls, timestamp) VALUES (?,?,?,?,?,?,?,?)",
                            ("smoke_display", role, content, reasoning, dkind, compressed, calls, time.time()))
            dst.commit()
            msgs = (await (await http.get(f"{base}/v1/sessions/smoke_display/messages?limit=50", headers=H)).json())["messages"]
            check("compaction handoffs never reach the phone", len(msgs) == 5, f"{len(msgs)} rows")
            check("origin wrapper stripped from the user's own text",
                  msgs[1]["content"] == "настоящий текст", msgs[1]["content"][:40])
            check("model-switch marker becomes a notice", msgs[2].get("notice") is True
                  and "gpt-6" in msgs[2]["content"], str(msgs[2])[:60])
            check("media annotation becomes an attachment", msgs[3].get("media")
                  and msgs[3]["media"][0]["path"].endswith("a.png") and "saved at" not in msgs[3]["content"])
            check("assistant reasoning and tool args exposed",
                  msgs[4].get("reasoning") == "думал" and msgs[4]["toolDetails"][0]["name"] == "terminal")

            forbidden = await http.get(f"{base}/v1/media?path=/etc/passwd", headers=H)
            check("media endpoint refuses files outside the Hermes cache", forbidden.status == 403, str(forbidden.status))
            missing = await http.get(f"{base}/v1/media?path=" + str(cache_dir / "images" / "smoke-nope.png"), headers=H)
            check("media endpoint 404s a missing file", missing.status == 404, str(missing.status))
            captured.clear()  # the /model command above is not part of the phone -> agent checks below

            # ---- websocket: live push + status + replay -------------------
            cursor0 = (await (await http.get(f"{base}/v1/health")).json())["cursor"]
            ws = await http.ws_connect(f"{base}/v1/ws")  # T16: token in the hello frame, not the URL
            await ws.send_json({"type": "client.hello", "sessions": [], "token": tok})
            hello = await ws.receive_json(timeout=5)
            check("ws server.hello", hello["type"] == "server.hello" and hello["cursor"] >= cursor0)
            snap = await ws.receive_json(timeout=5)
            check("ws status.snapshot", snap["type"] == "status.snapshot")
            check("ws status.snapshot carries the PC theme", snap.get("theme") == "midnight",
                  str(snap.get("theme")))
            # The PC's dashboard writes config.yaml when the owner picks a theme: the phone must see
            # it without a restart, a re-pair or a reconnect.
            theme_cfg.write_text("dashboard:\n  theme: ember\n", encoding="utf-8")
            theme_ev, theme_seen = await wait_event(ws, lambda e: e["type"] == "theme.changed")
            check("PC theme change is pushed over WS",
                  theme_ev is not None and theme_ev.get("theme") == "ember",
                  str(theme_ev or [e.get("type") for e in theme_seen]))
            # Drain a few poll ticks: an unchanged config must not re-send the frame.
            _, quiet = await wait_event(ws, lambda e: False, timeout=1.5)
            check("theme.changed is a single frame, not a poll flood",
                  not any(e.get("type") == "theme.changed" for e in quiet),
                  str([e.get("type") for e in quiet]))
            # Hand the fixture back to the catalog section below (it asserts the desktop theme), and
            # take the chance to prove a *second* change travels just like the first.
            theme_cfg.write_text("dashboard:\n  theme: midnight\n", encoding="utf-8")
            back_ev, back_seen = await wait_event(ws, lambda e: e["type"] == "theme.changed")
            check("every later change is pushed, not just the first",
                  back_ev is not None and back_ev.get("theme") == "midnight",
                  str(back_ev or [e.get("type") for e in back_seen]))

            # ---- interactive prompts: buttons for exec approval / slash / clarify ----
            import tools.approval as _ap
            resolved: list[tuple] = []
            _real_resolve = _ap.resolve_gateway_approval

            def _fake_resolve(session_key, choice, resolve_all=False, reason=None, request_id=None):
                resolved.append((session_key, choice, request_id))
                return 1

            _ap.resolve_gateway_approval = _fake_resolve
            try:
                from types import SimpleNamespace
                prompt = SimpleNamespace(
                    chat_id="p_smoke", session_key="smoke_approval_sk", text="Run `rm -rf build`?",
                    command="rm -rf build", description="d",
                    actions=[("Approve once", "once", "primary"), ("Always", "always", ""),
                             ("Deny", "deny", "danger")])
                sent = await ad._send_exec_approval_prompt(prompt)
                check("exec approval publishes a card", sent.success is True, str(getattr(sent, "error", "")))
                card, seen_cards = await wait_event(ws, lambda e: e["type"] == "approval.request")
                check("card reaches the phone over WS", card is not None and card["kind"] == "exec",
                      str(card and card.get("kind")))
                check("card carries tappable actions",
                      card is not None and [a["choice"] for a in card["actions"]] == ["once", "always", "deny"],
                      str(card and card.get("actions")))
                pend = await (await http.get(f"{base}/v1/pending", headers=H)).json()
                check("pending list replays unanswered cards",
                      any(i["id"] == card["id"] for i in pend["items"]), f"{len(pend['items'])} pending")

                bad = await http.post(f"{base}/v1/approvals/{card['id']}", headers=H, json={"choice": "bogus"})
                check("unknown choice rejected", bad.status == 400, str(bad.status))
                ok = await http.post(f"{base}/v1/approvals/{card['id']}", headers=H, json={"choice": "once"})
                check("tap resolves through the gateway resolver",
                      ok.status == 200 and resolved and resolved[-1][1] == "once"
                      and resolved[-1][0] == "smoke_approval_sk", str(resolved[-1:]))
                again = await http.post(f"{base}/v1/approvals/{card['id']}", headers=H, json={"choice": "once"})
                check("a card is answered once", again.status == 404, str(again.status))
                gone = await (await http.get(f"{base}/v1/pending", headers=H)).json()
                check("answered card leaves the pending list",
                      all(i["id"] != card["id"] for i in gone["items"]), f"{len(gone['items'])} left")
            finally:
                _ap.resolve_gateway_approval = _real_resolve

            # Slash confirm / clarify cards use the same queue with their own choice vocabulary.
            from types import SimpleNamespace as _SN
            slash = await ad.send_slash_confirm(chat_id="p_smoke", title="Confirm /new",
                                                message="/new wipes this context", session_key="smoke_approval_sk",
                                                confirm_id="c1")
            check("slash confirm publishes a card", slash.success is True)
            sc, _ = await wait_event(ws, lambda e: e["type"] == "approval.request" and e["kind"] == "slash")
            check("slash card offers once/always/cancel",
                  sc is not None and [a["choice"] for a in sc["actions"]] == ["once", "always", "cancel"],
                  str(sc and sc.get("actions")))
            ad._approvals.drop(sc["id"]) if sc else None
            clar = await ad.send_clarify(chat_id="p_smoke", question="Which DB?", choices=["SQLite", "Postgres"],
                                         clarify_id="q1", session_key="smoke_approval_sk")
            check("clarify publishes a card with options", clar.success is True)
            cc, _ = await wait_event(ws, lambda e: e["type"] == "approval.request" and e["kind"] == "clarify")
            check("clarify card has the options plus Other",
                  cc is not None and cc["actions"][-1]["choice"] == "__other__", str(cc and cc.get("actions")))
            if cc:
                ad._approvals.drop(cc["id"])

            sid = "smoke_session_1"
            dst.execute("INSERT INTO sessions (id, source, chat_id, started_at, message_count) VALUES (?,?,?,?,0)",
                        (sid, "phone", "p_smoke", time.time()))
            dst.execute("INSERT INTO session_turn_leases (conversation_id, holder, acquired_at, expires_at) VALUES (?,?,?,?)",
                        (sid, "smoke", time.time(), time.time() + 600))
            dst.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?,?,?,?)",
                        (sid, "user", "привет с телефона", time.time()))
            dst.commit()
            ad._wake.set()
            ev_msg, seen1 = await wait_event(ws, lambda e: e["type"] == "message.created" and e["sessionId"] == sid)
            check("ws pushes message.created from DB", ev_msg and ev_msg["message"]["content"] == "привет с телефона")
            ev_w, more = await wait_event(ws, lambda e: e["type"] == "session.updated" and e["sessionId"] == sid) \
                if not any(e["type"] == "session.updated" and e["sessionId"] == sid for e in seen1) else (
                next(e for e in seen1 if e["type"] == "session.updated" and e["sessionId"] == sid), [])
            check("ws pushes status=working while lease live", ev_w and ev_w["status"] == "working",
                  str(ev_w and ev_w["status"]))

            dst.execute("INSERT INTO messages (session_id, role, content, timestamp, finish_reason) VALUES (?,?,?,?,?)",
                        (sid, "assistant", "готово", time.time(), "stop"))
            dst.execute("UPDATE session_turn_leases SET expires_at = ? WHERE conversation_id = ?", (time.time() - 1, sid))
            dst.commit(); ad._wake.set()
            su, seen2 = await wait_event(ws, lambda e: e["type"] == "session.updated" and e["sessionId"] == sid
                                                        and e["status"] == "idle")
            check("ws pushes status=idle when turn finished", su is not None,
                  "got: " + ",".join(f"{e['type']}:{e.get('sessionId','')[:12]}:{e.get('status','')}" for e in seen2[-5:]))
            check("status events carry source for phone notifications", su and su.get("source") == "phone")
            check("idle event carries last message", su and (su.get("lastMessage") or {}).get("content") == "готово")
            await ws.close()

            # replay: reconnect with an old cursor, must receive the 2 messages again
            ws2 = await http.ws_connect(f"{base}/v1/ws")
            await ws2.send_json({"type": "client.hello", "sessions": [sid], "since": cursor0, "token": tok})
            replayed = []
            for _ in range(6):
                try:
                    ev = await ws2.receive_json(timeout=1.5)
                except asyncio.TimeoutError:
                    break
                if ev["type"] == "message.created" and ev.get("replay"):
                    replayed.append(ev["message"]["content"])
            check("reconnect replays missed messages via since", replayed == ["привет с телефона", "готово"], str(replayed))
            await ws2.close()

            # ---- phone -> agent ------------------------------------------
            chat = (await (await http.post(f"{base}/v1/chats", headers=H, json={})).json())["chatId"]
            r = await http.post(f"{base}/v1/chats/{chat}/messages", headers=H,
                                json={"text": "что нового?", "clientMessageId": "c1"})
            await asyncio.sleep(0.2)
            check("send accepted 202", r.status == 202, str(r.status))
            check("inbound event reaches gateway", len(captured) == 1 and captured[0].text == "что нового?"
                  and captured[0].source.platform.value == "phone" and captured[0].source.chat_id == chat)
            # attachments: a real PNG + a text file, multipart like the app sends
            import base64, zlib, struct
            def _png():
                raw = b"\x00\xff\x00\x00"
                chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
                return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
                        + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
            fd = aiohttp.FormData()
            fd.add_field("text", "что на фото?")
            fd.add_field("clientMessageId", "att1")
            fd.add_field("file", _png(), filename="shot.png", content_type="image/png")
            fd.add_field("file", b"line1\nline2\n", filename="log.txt", content_type="text/plain")
            n0 = len(captured)
            ra = await http.post(f"{base}/v1/chats/{chat}/messages", headers=H, data=fd)
            await asyncio.sleep(0.3)
            ev = captured[-1] if len(captured) > n0 else None
            check("multipart upload accepted", ra.status == 202, str(ra.status))
            check("photo + file reach the agent as cached media",
                  ev is not None and ev.message_type.value == "photo" and len(ev.media_urls) == 2
                  and all(os.path.exists(u) for u in ev.media_urls) and ev.media_types[0] == "image/png",
                  str(ev and (ev.message_type, ev.media_types)))
            check("document path is noted for the agent", ev is not None and "log.txt" in ev.text and "что на фото?" in ev.text)
            fd2 = aiohttp.FormData(); fd2.add_field("file", b"<html>not an image</html>", filename="x.png", content_type="image/png")
            bad = await http.post(f"{base}/v1/chats/{chat}/messages", headers=H, data=fd2)
            check("fake image rejected", bad.status == 400, str(bad.status))

            # ---- artifacts: the file a tool call pointed at (project folders; cache only from tool args) ----
            art = real_dir / "artifacts"; art.mkdir()
            notes = art / "notes.md"; notes.write_text("# Notes\nartifact-body ✓\n")
            shot = art / "shot.png"; shot.write_bytes(_png())
            big = art / "big.txt"; big.write_bytes(b"x" * (200 * 1024 + 1))
            outside = tmp / "outside-artifact.txt"; outside.write_text("secret\n")
            escape = art / "escape.txt"; escape.symlink_to(outside)
            cached = cache_dir / "tool-output.txt"; cached.write_text("cached tool output\n")

            art_ok = await http.get(f"{base}/v1/artifact", headers=H, params={"path": str(notes)})
            check("artifact serves a project file as text",
                  art_ok.status == 200 and "artifact-body" in await art_ok.text()
                  and art_ok.headers.get("Content-Type", "").startswith("text/plain"), str(art_ok.status))
            art_img = await http.get(f"{base}/v1/artifact", headers=H,
                                     params={"path": str(shot), "mode": "text"})
            check("an image is served as a file even in text mode",
                  art_img.status == 200 and art_img.headers.get("Content-Type", "").startswith("image/"),
                  f"{art_img.status} {art_img.headers.get('Content-Type')}")
            art_raw = await http.get(f"{base}/v1/artifact", headers=H,
                                     params={"path": str(notes), "mode": "raw"})
            check("mode=raw streams the file", art_raw.status == 200 and await art_raw.read() == notes.read_bytes(),
                  str(art_raw.status))
            art_out = await http.get(f"{base}/v1/artifact", headers=H, params={"path": "/etc/passwd"})
            check("artifact refuses files outside the project folders", art_out.status == 403, str(art_out.status))
            art_dots = await http.get(f"{base}/v1/artifact", headers=H,
                                      params={"path": str(real_dir / ".." / "outside-artifact.txt")})
            check("dot-dot never leaves the root", art_dots.status == 403, str(art_dots.status))
            art_link = await http.get(f"{base}/v1/artifact", headers=H, params={"path": str(escape)})
            check("a symlink pointing outside the root is refused", art_link.status == 403, str(art_link.status))
            art_404 = await http.get(f"{base}/v1/artifact", headers=H, params={"path": str(art / "missing.txt")})
            check("missing artifact -> 404", art_404.status == 404, str(art_404.status))
            art_big = await http.get(f"{base}/v1/artifact", headers=H, params={"path": str(big)})
            check("text over 200 KB -> 413", art_big.status == 413, str(art_big.status))
            art_cache_plain = await http.get(f"{base}/v1/artifact", headers=H, params={"path": str(cached)})
            check("cache file without a tool origin -> 403", art_cache_plain.status == 403, str(art_cache_plain.status))
            art_cache = await http.get(f"{base}/v1/artifact", headers=H,
                                       params={"path": str(cached), "source": "tool"})
            check("tool-arg cache file is served",
                  art_cache.status == 200 and "cached tool output" in await art_cache.text(), str(art_cache.status))
            art_mode = await http.get(f"{base}/v1/artifact", headers=H,
                                      params={"path": str(notes), "mode": "nope"})
            check("garbage mode -> 400", art_mode.status == 400, str(art_mode.status))
            art_anon = await http.get(f"{base}/v1/artifact", params={"path": str(notes)})
            check("artifact requires a paired device", art_anon.status == 401, str(art_anon.status))

            # ---- git view: what is uncommitted in a project folder (read-only) ----
            # A real repository built with the real git binary inside the fixture project folder;
            # the bridge only ever reads it (status/diff/rev-parse), so nothing here may move.
            if shutil.which("git"):
                _git(real_dir, "init", "-q", ".")
                _git(real_dir, "add", "-A")
                _git(real_dir, "commit", "-qm", "fixture")
                long_txt = art / "long.txt"
                long_txt.write_text("start\n", "utf-8")
                _git(real_dir, "add", "artifacts/long.txt")
                _git(real_dir, "commit", "-qm", "long")
                notes.write_text("# Notes changed\nartifact-body ✓\nedited-on-the-phone ✓\n", "utf-8")
                (art / "fresh.txt").write_text("brand new\n", "utf-8")
                shot.unlink()
                long_txt.write_text("".join(f"line {i}\n" for i in range(30000)), "utf-8")

                gst = await (await http.get(f"{base}/v1/git/status", headers=H,
                                            params={"project": "demo"})).json()
                gfiles = {f["path"]: f for f in gst["files"]}
                check("git status lists the project's uncommitted files", gst["repo"] is True
                      and gfiles.get("artifacts/notes.md", {}).get("status") == "M"
                      and gfiles.get("artifacts/shot.png", {}).get("status") == "D"
                      and gfiles.get("artifacts/fresh.txt", {}).get("untracked") is True,
                      ",".join(sorted(gfiles)))
                check("git status paths are relative to the project folder (symlinked spelling)",
                      all(not p.startswith(("/", "..")) for p in gfiles), ",".join(sorted(gfiles)))
                check("git status reports branch + head", bool(gst["branch"]) and bool(gst["head"]),
                      f"{gst['branch']}@{gst['head']}")
                check("git status counts agree with the list",
                      gst["counts"]["modified"] == 2 and gst["counts"]["deleted"] == 1
                      and gst["counts"]["untracked"] == 1, json.dumps(gst["counts"]))

                one = await (await http.get(f"{base}/v1/git/diff", headers=H,
                                            params={"project": "demo",
                                                    "path": "artifacts/notes.md"})).json()
                check("git diff of one file shows the uncommitted edit",
                      "+edited-on-the-phone" in one["diff"] and "-# Notes" in one["diff"]
                      and one["truncated"] is False, one.get("path"))
                check("a one-file diff is scoped to that file",
                      "long.txt" not in one["diff"]
                      and [r["path"] for r in one["stat"]] == ["artifacts/notes.md"])
                gabs = await (await http.get(f"{base}/v1/git/diff", headers=H,
                                             params={"project": "demo", "path": str(notes)})).json()
                check("an absolute path inside the project works", "+edited-on-the-phone" in gabs["diff"])
                gnew = await (await http.get(f"{base}/v1/git/diff", headers=H,
                                             params={"project": "demo",
                                                     "path": "artifacts/fresh.txt"})).json()
                check("an untracked file is diffed against /dev/null", "+brand new" in gnew["diff"])
                gdel = await (await http.get(f"{base}/v1/git/diff", headers=H,
                                             params={"project": "demo",
                                                     "path": "artifacts/shot.png"})).json()
                check("a deleted file's diff is a deletion", "deleted file mode" in gdel["diff"], gdel["diff"][:40])
                gbig = await (await http.get(f"{base}/v1/git/diff", headers=H,
                                             params={"project": "demo",
                                                     "path": "artifacts/long.txt"})).json()
                check("a diff over 200 KB is truncated, not streamed whole",
                      gbig["truncated"] is True
                      and len(gbig["diff"].encode("utf-8")) <= 200 * 1024
                      and gbig["bytes"] > 200 * 1024,
                      f"{gbig['bytes']} bytes")
                gone = await (await http.get(f"{base}/v1/git/diff", headers=H,
                                             params={"project": "demo"})).json()
                check("the whole-folder diff is capped too", gone["truncated"] is True
                      and len(gone["diff"].encode("utf-8")) <= 200 * 1024)
                for bad in ("/etc/passwd", "../outside-artifact.txt", str(outside), str(escape)):
                    gbad = await http.get(f"{base}/v1/git/diff", headers=H,
                                          params={"project": "demo", "path": bad})
                    check(f"git diff refuses a path outside the project ({bad})",
                          gbad.status == 403, str(gbad.status))
                g400 = await http.get(f"{base}/v1/git/status", headers=H)
                check("git status without a project -> 400", g400.status == 400, str(g400.status))
                g404 = await http.get(f"{base}/v1/git/status", headers=H, params={"project": "nope"})
                check("unknown project -> 404", g404.status == 404, str(g404.status))
                g401 = await http.get(f"{base}/v1/git/status", params={"project": "demo"})
                check("git view requires a paired device", g401.status == 401, str(g401.status))

                plain = tmp / "plain-project"
                plain.mkdir()
                (plain / "readme.md").write_text("not a repo\n", "utf-8")
                fx.write_text(json.dumps([
                    {"slug": "demo", "name": "Demo Project", "icon": None, "color": None,
                     "description": None, "path": alias_dir, "folders": [alias_dir]},
                    {"slug": "plain", "name": "Plain Folder", "icon": None, "color": None,
                     "description": None, "path": str(plain), "folders": [str(plain)]}]))
                ad._projects.invalidate()
                gp = await (await http.get(f"{base}/v1/git/status", headers=H,
                                           params={"project": "plain"})).json()
                check("a folder that is not a repository says so instead of failing",
                      gp["repo"] is False and gp["files"] == [])
                gpd = await http.get(f"{base}/v1/git/diff", headers=H, params={"project": "plain"})
                check("git diff on a non-repository -> 409", gpd.status == 409, str(gpd.status))
            else:
                print("SKIP git view checks (git is not installed)")


            # ---- cron (АВТОМАТИЗАЦИЯ): read-only jobs view + pause/resume/run via the gateway CLI ----
            # PHONE_BRIDGE_CRON_PATH points at a temp fixture (the real ~/.hermes/cron/jobs.json is never
            # read); PHONE_BRIDGE_HERMES_BIN points at a stub so no real job is paused or fired.
            cron_dir = tmp / "cron"
            cron_dir.mkdir()
            cron_file = cron_dir / "jobs.json"
            cron_file.write_text(json.dumps({"jobs": [
                {"id": "e2e-backup", "name": "nightly backup", "script": "backup.sh", "no_agent": True,
                 "prompt": "SECRET PROMPT", "deliver": "discord",
                 "schedule": {"kind": "cron", "expr": "0 3 * * *", "display": "every day at 3:00am"},
                 "schedule_display": "every day at 3:00am", "repeat": {"times": None, "completed": 7},
                 "enabled": True, "paused_at": None, "next_run_at": "2026-11-20T03:00:00-05:00",
                 "last_run_at": "2026-11-19T03:00:05-05:00", "last_status": "ok"},
                {"id": "e2e-paused", "name": "paused job", "script": None, "no_agent": False,
                 "schedule": "0 9 * * *", "schedule_display": "0 9 * * *", "repeat": 1,
                 "enabled": False, "paused_at": "2026-11-18T09:00:00-05:00", "next_run_at": None,
                 "last_run_at": None, "last_status": None},
            ]}), "utf-8")
            os.environ["PHONE_BRIDGE_CRON_PATH"] = str(cron_file)
            calls = tmp / "hermes-calls.log"
            stub = tmp / "hermes-stub"
            stub.write_text(f"#!/bin/sh\necho \"$@\" >> {calls}\necho \"Job done: $*\"\n", "utf-8")
            os.chmod(stub, 0o755)
            os.environ["PHONE_BRIDGE_HERMES_BIN"] = str(stub)

            cron_anon = await http.get(f"{base}/v1/cron")
            check("cron requires a paired device", cron_anon.status == 401, str(cron_anon.status))
            cron_res = await (await http.get(f"{base}/v1/cron", headers=H)).json()
            cron_items = {j["id"]: j for j in cron_res["items"]}
            check("cron lists the scheduler's own jobs", set(cron_items) == {"e2e-backup", "e2e-paused"},
                  str(sorted(cron_items)))
            backup = cron_items["e2e-backup"]
            check("cron row carries schedule/next/last/repeat",
                  backup["schedule_display"] == "every day at 3:00am"
                  and backup["schedule"]["expr"] == "0 3 * * *"
                  and backup["next_run_at"] == "2026-11-20T03:00:00-05:00"
                  and backup["last_run_at"] == "2026-11-19T03:00:05-05:00"
                  and backup["last_status"] == "ok" and backup["repeat"] == {"times": None, "completed": 7}
                  and backup["no_agent"] is True and backup["script"] == "backup.sh", str(backup))
            check("cron prompt/delivery plumbing stays on the PC",
                  "SECRET PROMPT" not in json.dumps(cron_res) and "deliver" not in json.dumps(cron_res))
            check("a paused job reads as paused",
                  cron_items["e2e-paused"]["enabled"] is False and cron_items["e2e-paused"]["paused_at"],
                  str(cron_items["e2e-paused"]["paused_at"]))
            cron_before = cron_file.read_bytes()
            paused = await (await http.post(f"{base}/v1/cron/e2e-backup/pause", headers=H)).json()
            check("pause runs the gateway CLI, not the file",
                  paused["ok"] is True and calls.read_text().strip() == "cron pause e2e-backup",
                  calls.read_text().strip())
            check("pause left jobs.json byte-for-byte alone", cron_file.read_bytes() == cron_before)
            resumed = await (await http.post(f"{base}/v1/cron/e2e-paused/resume", headers=H)).json()
            check("resume passes the action word through",
                  resumed["ok"] is True and calls.read_text().splitlines()[-1] == "cron resume e2e-paused",
                  calls.read_text().splitlines()[-1])
            bad_verb = await http.post(f"{base}/v1/cron/e2e-backup/delete", headers=H)
            check("unknown cron action -> 400", bad_verb.status == 400, str(bad_verb.status))
            ghost = await http.post(f"{base}/v1/cron/ghost-job/resume", headers=H)
            check("unknown job -> 404", ghost.status == 404, str(ghost.status))
            flag = await http.post(f"{base}/v1/cron/--help/pause", headers=H)
            check("a job id that looks like a flag -> 400", flag.status == 400, str(flag.status))
            stub_fail = tmp / "hermes-fail"
            stub_fail.write_text("#!/bin/sh\necho \"Failed to pause job: Job with ID or name 'x' not found.\"\nexit 1\n",
                                 "utf-8")
            os.chmod(stub_fail, 0o755)
            os.environ["PHONE_BRIDGE_HERMES_BIN"] = str(stub_fail)
            refused = await (await http.post(f"{base}/v1/cron/e2e-backup/pause", headers=H)).json()
            check("a CLI refusal comes back as ok=false with its own words",
                  refused["ok"] is False and "not found" in refused["stdout_tail"], refused["stdout_tail"])
            os.environ["PHONE_BRIDGE_HERMES_BIN"] = str(stub)

            # ---- kanban (ЗАДАЧИ): read-only boards, columns by status, card detail ----
            # PHONE_BRIDGE_KANBAN_DIR points at a temp fixture tree: the real ~/.hermes/kanban boards are
            # never opened, and the rows are written here, not by the bridge.
            kdir = tmp / "kanban"
            (kdir / "boards").mkdir(parents=True)
            task_schema = """
                CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT, assignee TEXT,
                    status TEXT NOT NULL, priority INTEGER DEFAULT 0, created_by TEXT, created_at INTEGER NOT NULL,
                    started_at INTEGER, completed_at INTEGER, result TEXT, last_failure_error TEXT,
                    block_kind TEXT, completion_contract TEXT);
                CREATE TABLE task_links (parent_id TEXT NOT NULL, child_id TEXT NOT NULL,
                    PRIMARY KEY (parent_id, child_id));
                CREATE TABLE task_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
                    author TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL);
                CREATE TABLE task_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
                    run_id INTEGER, kind TEXT NOT NULL, payload TEXT, created_at INTEGER NOT NULL);
                CREATE TABLE task_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
                    profile TEXT, status TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER,
                    outcome TEXT, summary TEXT);
            """

            def make_board(slug, name, *, create_schema=True):
                d = kdir / "boards" / slug
                d.mkdir(parents=True)
                (d / "board.json").write_text(json.dumps({"slug": slug, "name": name,
                                                          "description": "smoke fixture"}), "utf-8")
                c = sqlite3.connect(d / "kanban.db")
                if create_schema:
                    c.executescript(task_schema)
                else:
                    c.execute("CREATE TABLE foreign_only (x TEXT)")
                    c.commit()
                return c, d / "kanban.db"

            now = int(time.time())
            conn, kdb = make_board("smoke-board", "Smoke Board")
            conn.executemany(
                "INSERT INTO tasks(id,title,status,assignee,priority,created_at,started_at,completed_at,body,created_by)"
                " VALUES (?,?,?,?,?,?,?,?,?,?)",
                [("t_smoke_run", "Running card", "running", "mate-dev", 60, now - 600, now - 500, None,
                  None, "user"),
                 ("t_smoke_todo", "Queued card", "todo", "mate-dev", 20, now - 400, None, None,
                  None, "user"),
                 ("t_smoke_done", "Done card", "done", "mate-dev", 80, now - 900, now - 800, now - 300,
                  "Body from the PC.", "user"),
                 ("t_smoke_arch", "Archived card", "archived", "mate-dev", 5, now - 9000, None, None,
                  None, "user")])
            conn.executemany("INSERT INTO task_links(parent_id, child_id) VALUES (?,?)",
                             [("t_smoke_todo", "t_smoke_run"), ("t_smoke_run", "t_smoke_done")])
            conn.executemany("INSERT INTO task_comments(task_id, author, body, created_at) VALUES (?,?,?,?)",
                             [("t_smoke_done", "mate-dev", "second", now - 250),
                              ("t_smoke_done", "user", "first", now - 280)])
            conn.executemany("INSERT INTO task_runs(task_id, profile, status, started_at, ended_at, outcome, summary)"
                             " VALUES (?,?,?,?,?,?,?)",
                             [("t_smoke_done", "mate-dev", "done", now - 800, now - 300, "completed",
                               "Shipped it")])
            conn.commit(); conn.close()
            broken_conn, _broken_db = make_board("smoke-broken", "Broken Board", create_schema=False)
            broken_conn.close()
            (kdir / "current").write_text("smoke-board", "utf-8")
            os.environ["PHONE_BRIDGE_KANBAN_DIR"] = str(kdir)
            kbytes = kdb.read_bytes()

            kanban_anon = await http.get(f"{base}/v1/kanban")
            check("kanban requires a paired device", kanban_anon.status == 401, str(kanban_anon.status))
            kanban_res = await (await http.get(f"{base}/v1/kanban", headers=H)).json()
            cards = {t["id"]: t for t in kanban_res["items"]}
            check("kanban opens the PC active board", kanban_res["board"] == "smoke-board",
                  str(kanban_res["board"]))
            check("kanban lists the boards for the switcher",
                  [b["slug"] for b in kanban_res["boards"]] == ["smoke-board", "smoke-broken"],
                  str([b["slug"] for b in kanban_res["boards"]]))
            run_card = cards.get("t_smoke_run") or {}
            check("kanban card carries status/assignee/priority/updated/counts",
                  run_card.get("status") == "running" and run_card.get("assignee") == "mate-dev"
                  and run_card.get("priority") == 60 and run_card.get("updated_at")
                  and run_card.get("parent_count") == 1 and run_card.get("child_count") == 1
                  and run_card.get("comment_count") == 0, str(run_card))
            check("kanban hides archived cards", "t_smoke_arch" not in cards, str(sorted(cards)))
            kanban_arch = await (await http.get(f"{base}/v1/kanban", headers=H,
                                                params={"status": "archived"})).json()
            check("kanban can show the archive when asked",
                  [t["id"] for t in kanban_arch["items"]] == ["t_smoke_arch"], str(kanban_arch["items"]))
            kanban_status = await http.get(f"{base}/v1/kanban", headers=H, params={"status": "invented"})
            check("unknown kanban status -> 400", kanban_status.status == 400, str(kanban_status.status))
            kanban_ghost = await http.get(f"{base}/v1/kanban", headers=H, params={"board": "ghost"})
            check("unknown board -> 404", kanban_ghost.status == 404, str(kanban_ghost.status))
            kanban_traversal = await http.get(f"{base}/v1/kanban", headers=H, params={"board": "../state"})
            check("board name cannot leave the kanban dir -> 400", kanban_traversal.status == 400,
                  str(kanban_traversal.status))
            kanban_broken = await http.get(f"{base}/v1/kanban", headers=H, params={"board": "smoke-broken"})
            kanban_broken_res = await kanban_broken.json()
            check("a board with a broken schema degrades to an empty list, not 500",
                  kanban_broken.status == 200 and kanban_broken_res["items"] == [], str(kanban_broken.status))
            detail = await (await http.get(f"{base}/v1/kanban/smoke-board/t_smoke_done", headers=H)).json()
            check("card detail carries title, body and the last summary",
                  detail["task"]["title"] == "Done card" and detail["task"]["body"] == "Body from the PC."
                  and detail["last_run"]["summary"] == "Shipped it", str(detail.get("last_run")))
            check("card detail carries the comment timeline in order",
                  [c["body"] for c in detail["comments"]] == ["first", "second"]
                  and detail["task"]["comment_count"] == 2,
                  str([c["body"] for c in detail["comments"]]))
            check("card detail links its parent", [p["id"] for p in detail["parents"]] == ["t_smoke_run"],
                  str(detail["parents"]))
            kanban_task_ghost = await http.get(f"{base}/v1/kanban/smoke-board/t_ghost", headers=H)
            check("unknown card -> 404", kanban_task_ghost.status == 404, str(kanban_task_ghost.status))
            check("kanban never wrote the board", kdb.read_bytes() == kbytes)

            # ---- kanban as the desktop serves it: a board in the REAL schema, written by Hermes' own
            # kanban_db into the temp tree (the fixture above is a reduced schema → legacy payload). ----
            from hermes_cli import kanban_db as _kb, kanban_db_connect as _kbc
            _saved_env = {k: os.environ.pop(k) for k in list(os.environ)
                          if k.startswith("HERMES_KANBAN_") or k == "HERMES_DELEGATED_CHILD_CONTEXT"}
            _saved_home = os.environ.get("HERMES_HOME")
            os.environ["HERMES_HOME"] = str(tmp / "kanban-build-home")
            (tmp / "kanban-build-home").mkdir()
            try:
                rdir = kdir / "boards" / "smoke-real"
                rdir.mkdir()
                (rdir / "board.json").write_text(json.dumps({"slug": "smoke-real", "name": "Smoke Real"}), "utf-8")
                rdb = rdir / "kanban.db"
                rconn = _kbc.connect(db_path=rdb)
                try:
                    rp = _kb.create_task(rconn, title="Real parent", assignee="mate-dev")
                    _kb.claim_task(rconn, rp)
                    _kb.complete_task(rconn, rp, summary="Parent shipped", result="r", force=True)
                    rr = _kb.create_task(rconn, title="Real running", body="b" * 400, assignee="mate-dev",
                                         parents=[rp], priority=40)
                    _kb.claim_task(rconn, rr)
                    _kb.add_comment(rconn, rr, "user", "hi from smoke")
                    _kb.add_attachment(rconn, rr, filename="spec.txt", stored_path="/tmp/smoke-private/spec.txt",
                                       content_type="text/plain", size=3, uploaded_by="user")
                finally:
                    rconn.close()
            finally:
                os.environ.pop("HERMES_HOME", None)
                if _saved_home is not None:
                    os.environ["HERMES_HOME"] = _saved_home
                os.environ.update(_saved_env)
            rbytes = rdb.read_bytes()
            real_page = await (await http.get(f"{base}/v1/kanban", headers=H, params={"board": "smoke-real"})).json()
            real_cards = {t["id"]: t for t in real_page["items"]}
            real_run = real_cards.get(rr) or {}
            check("kanban payload is the desktop's on a real-schema board", real_page.get("desktop") is True
                  and isinstance(real_page.get("now"), int) and "mate-dev" in real_page.get("assignees", []),
                  str({k: real_page.get(k) for k in ("desktop", "now", "assignees")}))
            check("running card carries the run clock, link counts, warnings and a clipped body",
                  isinstance(real_run.get("current_run_started_at"), int)
                  and real_run.get("link_counts") == {"parents": 1, "children": 0} and "warnings" in real_run
                  and len(real_run.get("body") or "") == 200 and real_run.get("body_truncated") is True,
                  str({k: real_run.get(k) for k in ("current_run_started_at", "link_counts", "warnings")}))
            check("parent card carries latest_summary and progress",
                  real_cards[rp].get("latest_summary") == "Parent shipped"
                  and real_cards[rp].get("progress") == {"done": 0, "total": 1}, str(real_cards[rp].get("progress")))
            check("older fields keep their type (created_at ISO string, epoch beside it)",
                  isinstance(real_run.get("created_at"), str) and isinstance(real_run.get("created_at_ts"), int)
                  and real_run.get("comment_count") == 1, str(real_run.get("created_at")))
            check("a reduced-schema board still serves the legacy payload (desktop false)",
                  kanban_res.get("desktop") is False and "latest_summary" not in cards["t_smoke_run"],
                  str(kanban_res.get("desktop")))
            real_detail = await (await http.get(f"{base}/v1/kanban/smoke-real/{rr}", headers=H)).json()
            check("card detail carries events, runs, attachments, links, diagnostics",
                  real_detail.get("desktop") is True and real_detail.get("degraded") == []
                  and any(e["kind"] == "claimed" for e in real_detail["events"])
                  and [r["status"] for r in real_detail["runs"]] == ["running"]
                  and [a["filename"] for a in real_detail["attachments"]] == ["spec.txt"]
                  and real_detail["links"]["parents"] == [rp] and isinstance(real_detail["diagnostics"], list),
                  str({k: real_detail.get(k) for k in ("desktop", "degraded", "links")}))
            check("card detail never reveals PC paths or locks",
                  "/tmp/smoke-private" not in json.dumps(real_detail) and "claim_lock" not in json.dumps(real_detail))
            check("older detail fields survive next to the desktop ones",
                  real_detail["task"]["body"] == "b" * 400 and real_detail["comments"][0]["body"] == "hi from smoke"
                  and isinstance(real_detail["comments"][0]["created_at"], str)
                  and [p["id"] for p in real_detail["parents"]] == [rp])
            log_anon = await http.get(f"{base}/v1/kanban/smoke-real/{rr}/log")
            check("worker log requires a paired device", log_anon.status == 401, str(log_anon.status))
            log_none = await (await http.get(f"{base}/v1/kanban/smoke-real/{rr}/log", headers=H)).json()
            check("a card that never wrote a log reads as exists=false",
                  log_none["exists"] is False and log_none["content"] == "", str(log_none))
            (rdir / "logs").mkdir()
            (rdir / "logs" / f"{rr}.log").write_text("".join(f"worker line {i:03d}\n" for i in range(100)), "utf-8")
            log_tail = await (await http.get(f"{base}/v1/kanban/smoke-real/{rr}/log", headers=H,
                                             params={"tail": "64"})).json()
            check("worker log tail: last lines only, cut at a line boundary, flagged truncated",
                  log_tail["exists"] and log_tail["truncated"] and len(log_tail["content"].encode()) <= 64
                  and log_tail["content"].startswith("worker line") and log_tail["content"].endswith("099\n")
                  and log_tail["size_bytes"] == 100 * len("worker line 000\n"), str(log_tail))
            check("worker log never reveals its path", "path" not in log_tail and str(tmp) not in json.dumps(log_tail))
            log_big = await (await http.get(f"{base}/v1/kanban/smoke-real/{rr}/log", headers=H,
                                            params={"tail": "999999999"})).json()
            check("worker log tail above 64 KB is clamped, a short log comes whole",
                  log_big["exists"] and log_big["truncated"] is False and len(log_big["content"]) == 1600)
            for bad_tail in ("abc", "0"):
                bad = await http.get(f"{base}/v1/kanban/smoke-real/{rr}/log", headers=H, params={"tail": bad_tail})
                check(f"worker log tail={bad_tail} -> 400", bad.status == 400, str(bad.status))
            log_ghost = await http.get(f"{base}/v1/kanban/smoke-real/t_ghost/log", headers=H)
            check("worker log of an unknown card -> 404", log_ghost.status == 404, str(log_ghost.status))
            log_board = await http.get(f"{base}/v1/kanban/ghost/{rr}/log", headers=H)
            check("worker log of an unknown board -> 404", log_board.status == 404, str(log_board.status))
            check("kanban desktop payload never wrote the board", rdb.read_bytes() == rbytes)

            # ---- kanban writes: comment / status / create / assignees go through `hermes kanban` (the stub
            # CLI from the cron block logs its argv) — the board file itself is never touched. ----
            ws_k = await http.ws_connect(f"{base}/v1/ws")
            await ws_k.send_json({"type": "client.hello", "sessions": [], "token": tok})
            await ws_k.receive_json(timeout=5); await ws_k.receive_json(timeout=5)
            os.environ["PHONE_BRIDGE_HERMES_BIN"] = str(stub)
            kcalls_before = len(calls.read_text().splitlines())
            for verb_path, body_k in (("t_smoke_todo/comment", {"body": "x"}), ("t_smoke_todo/status", {"to": "ready"}),
                                      ("tasks", {"title": "x"})):
                anon_k = await http.post(f"{base}/v1/kanban/smoke-board/{verb_path}", json=body_k)
                check(f"kanban write {verb_path} requires a paired device", anon_k.status == 401, str(anon_k.status))
            anon_as = await http.get(f"{base}/v1/kanban/assignees")
            check("kanban assignees requires a paired device", anon_as.status == 401, str(anon_as.status))
            check("unauthenticated kanban writes ran nothing", len(calls.read_text().splitlines()) == kcalls_before)

            kc = await http.post(f"{base}/v1/kanban/smoke-board/t_smoke_todo/comment", headers=H,
                                 json={"body": "--looks like a flag"})
            kc_res = await kc.json()
            check("comment runs `hermes kanban comment` with the text after `--`",
                  kc.status == 200 and kc_res["ok"] is True
                  and calls.read_text().splitlines()[-1]
                  == "kanban --board smoke-board comment --author phone t_smoke_todo -- --looks like a flag",
                  calls.read_text().splitlines()[-1])
            kev, _ = await wait_event(ws_k, lambda e: e["type"] == "kanban.changed")
            check("a successful write tells every phone via kanban.changed",
                  bool(kev) and kev["board"] == "smoke-board" and kev["taskId"] == "t_smoke_todo", str(kev))
            ks = await (await http.post(f"{base}/v1/kanban/smoke-board/t_smoke_todo/status", headers=H,
                                        json={"to": "ready"})).json()
            check("todo -> ready runs promote",
                  ks["ok"] is True and ks["from"] == "todo" and ks["to"] == "ready"
                  and calls.read_text().splitlines()[-1] == "kanban --board smoke-board promote t_smoke_todo",
                  calls.read_text().splitlines()[-1])
            kcalls_locked = len(calls.read_text().splitlines())
            for locked in ("review", "running", "scheduled"):
                lk = await http.post(f"{base}/v1/kanban/smoke-board/t_smoke_todo/status", headers=H, json={"to": locked})
                lk_body = await lk.json()
                check(f"moving a card into '{locked}' -> 409", lk.status == 409
                      and lk_body["error"]["code"] == "KANBAN_STATUS_LOCKED", f"{lk.status} {lk_body}")
            check("locked moves never reached the CLI", len(calls.read_text().splitlines()) == kcalls_locked)
            for bad_status, bad_json in (("t_ghost", {"to": "done"}), ("t_smoke_todo", {"to": "flying"}),
                                         ("t_smoke_todo", {})):
                bs = await http.post(f"{base}/v1/kanban/smoke-board/{bad_status}/status", headers=H, json=bad_json)
                check(f"bad status request {bad_status}/{bad_json} -> 404/400",
                      bs.status == (404 if bad_status == "t_ghost" else 400), str(bs.status))
            flag_id = await http.post(f"{base}/v1/kanban/smoke-board/--help/comment", headers=H, json={"body": "x"})
            check("a task id that looks like a flag -> 400", flag_id.status == 400, str(flag_id.status))
            ghost_board = await http.post(f"{base}/v1/kanban/ghost/t_smoke_todo/comment", headers=H, json={"body": "x"})
            check("comment on an unknown board -> 404", ghost_board.status == 404, str(ghost_board.status))
            empty_c = await http.post(f"{base}/v1/kanban/smoke-board/t_smoke_todo/comment", headers=H, json={"body": " "})
            check("an empty comment -> 400", empty_c.status == 400, str(empty_c.status))
            not_json = await http.post(f"{base}/v1/kanban/smoke-board/t_smoke_todo/comment", headers=H, data=b"{oops")
            check("a body that is not JSON -> 400", not_json.status == 400, str(not_json.status))
            kn = await (await http.post(f"{base}/v1/kanban/smoke-board/tasks", headers=H,
                                        json={"title": "From the phone", "body": "details", "assignee": "mate-dev",
                                              "priority": 7, "parent": "t_smoke_done"})).json()
            check("create runs `hermes kanban create` with every field",
                  kn["ok"] is True and calls.read_text().splitlines()[-1]
                  == "kanban --board smoke-board create --json --created-by=phone --body=details --assignee=mate-dev "
                     "--priority=7 --parent=t_smoke_done -- From the phone", calls.read_text().splitlines()[-1])
            no_title = await http.post(f"{base}/v1/kanban/smoke-board/tasks", headers=H, json={"title": ""})
            check("create without a title -> 400", no_title.status == 400, str(no_title.status))
            assignee_stub = tmp / "hermes-assignees"
            assignee_stub.write_text("#!/bin/sh\necho '[{\"name\": \"mate-dev\", \"on_disk\": true, \"counts\": {}}]'\n",
                                     "utf-8")
            os.chmod(assignee_stub, 0o755)
            os.environ["PHONE_BRIDGE_HERMES_BIN"] = str(assignee_stub)
            asg = await (await http.get(f"{base}/v1/kanban/assignees", headers=H)).json()
            check("assignees come from the CLI", asg["ok"] is True and [i["name"] for i in asg["items"]] == ["mate-dev"],
                  str(asg))
            os.environ["PHONE_BRIDGE_HERMES_BIN"] = str(stub_fail)
            await wait_event(ws_k, lambda e: False, timeout=0.5)  # drain the changes announced above
            kf = await http.post(f"{base}/v1/kanban/smoke-board/t_smoke_todo/comment", headers=H, json={"body": "x"})
            kf_res = await kf.json()
            check("a CLI refusal is ok=false with its own words and no kanban.changed",
                  kf.status == 200 and kf_res["ok"] is False and "not found" in kf_res["stdout_tail"], str(kf_res))
            stray, _ = await wait_event(ws_k, lambda e: e["type"] == "kanban.changed", timeout=0.6)
            check("no kanban.changed after a refused action", stray is None, str(stray))
            os.environ["PHONE_BRIDGE_HERMES_BIN"] = str(stub)
            await ws_k.close()
            check("kanban writes never touched the board file", kdb.read_bytes() == kbytes)

            empty = await http.post(f"{base}/v1/chats/{chat}/messages", headers=H, json={"text": " "})
            check("empty message rejected", empty.status == 400, str(empty.status))
            dup = await (await http.post(f"{base}/v1/chats/{chat}/messages", headers=H,
                                         json={"text": "что нового?", "clientMessageId": "c1"})).json()
            check("duplicate clientMessageId deduped", dup.get("duplicate") is True and len(captured) == 2)  # first text + the attachment message
            await http.post(f"{base}/v1/chats/{chat}/messages", headers=H, json={"text": "/stop"})
            await asyncio.sleep(0.2)
            check("slash command passes through as COMMAND", captured[-1].message_type.value == "command",
                  captured[-1].message_type.value)

            # ---- "answer with voice": the phone's switch rides each message ----
            voiced = await http.post(f"{base}/v1/chats/{chat}/messages", headers=H,
                                     json={"text": "скажи голосом", "voice": True})
            check("a message with voice=on arms auto-TTS for that chat",
                  voiced.status == 202 and ad._should_auto_tts_for_chat(chat) is True,
                  f"{voiced.status}/{ad._should_auto_tts_for_chat(chat)}")
            silent_flag = await http.post(f"{base}/v1/chats/{chat}/messages", headers=H,
                                          json={"text": "без мнения"})
            check("a message without the field leaves the chat's mode alone",
                  silent_flag.status == 202 and ad._should_auto_tts_for_chat(chat) is True,
                  f"{silent_flag.status}/{ad._should_auto_tts_for_chat(chat)}")
            quiet = await http.post(f"{base}/v1/chats/{chat}/messages", headers=H,
                                    json={"text": "и снова текстом", "voice": False})
            check("voice=off wins over a PC-wide auto_tts default",
                  quiet.status == 202 and ad._should_auto_tts_for_chat(chat) is False,
                  f"{quiet.status}/{ad._should_auto_tts_for_chat(chat)}")


            # ---- live channel: streaming previews / command replies (not persisted) ----
            ws3 = await http.ws_connect(f"{base}/v1/ws")
            await ws3.send_json({"type": "client.hello", "sessions": [], "token": tok})
            await ws3.receive_json(timeout=5); await ws3.receive_json(timeout=5)
            sr = await ad.send("p_smoke", "Думаю ▉")
            ev, _ = await wait_event(ws3, lambda e: e["type"] == "live.update")
            check("send() pushes live.update with session", ev and ev["text"] == "Думаю ▉" and ev["chatId"] == "p_smoke"
                  and ev["sessionId"] == sid and ev["liveId"] == sr.message_id, str(ev))
            er = await ad.edit_message("p_smoke", sr.message_id, "Думаю, готово", finalize=True)
            ev, _ = await wait_event(ws3, lambda e: e["type"] == "live.update" and e.get("final"))
            check("edit_message() streams into the same bubble", er.success and ev and ev["liveId"] == sr.message_id
                  and ev["text"] == "Думаю, готово")
            await ad.delete_message("p_smoke", sr.message_id)
            ev, _ = await wait_event(ws3, lambda e: e["type"] == "live.remove")
            check("delete_message() pushes live.remove", ev and ev["liveId"] == sr.message_id)

            # ---- voice replies: TTS file -> cache copy -> voice.reply -> /v1/media ----
            # The gateway unlinks its temp TTS file right after send_voice returns, so the bridge
            # must hand the phone a copy it owns (under the tree /v1/media serves).
            src_dir = Path(tempfile.mkdtemp(prefix="phone_voice_src_"))
            src = src_dir / "tts_reply_smoke.mp3"
            payload = b"ID3\x04\x00\x00\x00\x00\x00\x00" + b"smoke-tts-audio" * 40
            src.write_bytes(payload)
            voice_dir = Path(os.path.realpath(cache_dir)) / "voice"
            before = set(voice_dir.glob("*")) if voice_dir.exists() else set()
            vr = await ad.send_voice("p_smoke", str(src))
            ev, _ = await wait_event(ws3, lambda e: e["type"] == "voice.reply")
            staged = Path(ev["path"]) if ev else None
            check("send_voice pushes voice.reply with a cache path",
                  vr.success is True and ev is not None and ev["chatId"] == "p_smoke"
                  and ev["sessionId"] == sid and ev["mime"] == "audio/mpeg"
                  and ev["name"] == src.name and staged is not None
                  and str(staged).startswith(str(voice_dir) + os.sep), str(ev))
            check("the staged copy is byte-identical to the TTS file",
                  staged is not None and staged.exists() and staged.read_bytes() == payload)
            check("the voice note is private (0600)",
                  staged is not None and oct(staged.stat().st_mode & 0o777) == "0o600",
                  oct(staged.stat().st_mode & 0o777) if staged else "")
            src.unlink()
            check("the copy outlives the gateway's temp file",
                  staged is not None and staged.read_bytes() == payload)
            media_res = await http.get(f"{base}/v1/media", headers=H, params={"path": str(staged)})
            fetched = await media_res.read()
            check("the phone can stream the voice note over /v1/media",
                  media_res.status == 200 and fetched == payload, f"{media_res.status} {len(fetched)}b")
            anon_media = await http.get(f"{base}/v1/media", params={"path": str(staged)})
            check("the voice note needs the paired token", anon_media.status == 401, str(anon_media.status))

            bogus = src_dir / "not-audio.exe"
            bogus.write_bytes(b"MZ")
            unfair = await ad.send_voice("p_smoke", str(bogus))
            ev, _ = await wait_event(ws3, lambda e: e["type"] == "voice.reply", timeout=1.0)
            check("a non-audio file never becomes a voice note (falls back instead)",
                  ev is None and unfair is not None, str(getattr(unfair, "error", "")))
            after = set(voice_dir.glob("*"))
            check("a refused file leaves no copy behind", after == before | ({staged} if staged else set()),
                  f"{len(before)} -> {len(after)}")
            shutil.rmtree(src_dir, ignore_errors=True)
            if staged is not None:
                staged.unlink(missing_ok=True)

            await ws3.close()

            # Nobody is listening: stage nothing at all (no orphan in the cache).
            lonely = Path(tempfile.mkdtemp(prefix="phone_voice_solo_")) / "tts_reply_solo.mp3"
            lonely.write_bytes(payload)
            before = set(voice_dir.glob("*")) if voice_dir.exists() else set()
            gone = await ad.send_voice("p_smoke", str(lonely))
            after = set(voice_dir.glob("*")) if voice_dir.exists() else set()
            check("send_voice with no phone connected reports failure and leaves no file",
                  gone.success is False and after == before, f"{gone.success}/{len(after)}")
            shutil.rmtree(lonely.parent, ignore_errors=True)

            h2 = await (await http.get(f"{base}/v1/health")).json()
            check("health lists phone-reachable addresses", isinstance(h2["hub"].get("addresses"), list)
                  and all(a.startswith("https://") for a in h2["hub"]["addresses"]) and h2["pairing"]["oneTap"],
                  ",".join(h2["hub"].get("addresses", [])))

            # ---- themes: PC catalog + the phone's pick remembered in settings.json ----
            th = await (await http.get(f"{base}/v1/themes", headers=H)).json()
            th_by_id = {row["id"]: row for row in th["themes"]}
            check("themes lists the PC's pack and the selected id",
                  th["current"] == "midnight" and th_by_id.get("nord", {}).get("name") == "Nord"
                  and th_by_id["nord"]["isDark"] is True and th_by_id["nord"]["colors"]["background"] == "#2e3440",
                  f"current={th['current']} ids={[r['id'] for r in th['themes']]}")
            check("themes reads the PC's dashboard-themes folder too",
                  th_by_id.get("rose", {}).get("name") == "Rosé", str(sorted(th_by_id)))
            anon_themes = await http.get(f"{base}/v1/themes")
            check("themes needs the paired token", anon_themes.status == 401, str(anon_themes.status))
            nope = await http.post(f"{base}/v1/theme", headers=H, json={"themeId": "no-such-theme"})
            check("unknown theme -> 404", nope.status == 404, str(nope.status))
            bad_id = await http.post(f"{base}/v1/theme", headers=H, json={"themeId": "../etc/passwd"})
            check("a theme id that is a path -> 400", bad_id.status == 400, str(bad_id.status))
            # A second phone stays connected while the pick is written: it must receive the frame
            # live (the earlier `ws` is closed by now, so this one is the "other phone").
            echo_ws = await http.ws_connect(f"{base}/v1/ws")
            await echo_ws.send_json({"type": "client.hello", "sessions": [], "token": tok})
            snap_ev, _ = await wait_event(echo_ws, lambda e: e["type"] == "status.snapshot", timeout=5)
            check("a second phone sees the desktop theme on connect",
                  snap_ev is not None and snap_ev.get("theme") == "midnight", str(snap_ev))
            picked = await http.post(f"{base}/v1/theme", headers=H, json={"themeId": "nord"})
            picked_body = await picked.json()
            stored = json.loads((theme_home / "settings.json").read_text("utf-8"))
            check("POST /v1/theme stores the pick and keeps other settings",
                  picked.status == 200 and picked_body["current"] == "nord"
                  and stored.get("theme") == "nord" and stored.get("fontSize") == 15
                  and bool(stored.get("themeUpdatedAt")), str(stored))
            check("settings.json is private (0600)",
                  oct((theme_home / "settings.json").stat().st_mode & 0o777) == "0o600",
                  oct((theme_home / "settings.json").stat().st_mode & 0o777))
            check("the stored pick now wins over the desktop theme",
                  (await (await http.get(f"{base}/v1/themes", headers=H)).json())["current"] == "nord")
            # The pick was written by a phone route, but every *other* connected phone has to see it
            # too: the theme watcher covers settings.json, so POST /v1/theme becomes a live frame.
            pick_ev, pick_seen = await wait_event(echo_ws, lambda e: e["type"] == "theme.changed")
            check("a theme picked on one phone is pushed to the others",
                  pick_ev is not None and pick_ev.get("theme") == "nord",
                  str(pick_ev or [e.get("type") for e in pick_seen]))
            await echo_ws.close()

            # ---- one-tap pairing: phone asks, PC owner allows ----
            req = await (await http.post(f"{base}/v1/pair/request", json={
                "deviceName": "Pixel <img src=x>", "platform": "android", "appVersion": "t"})).json()
            check("pair request returns id + 4-digit confirm", len(req["requestId"]) >= 20 and len(req["confirm"]) == 4)
            st0 = await (await http.get(f"{base}/v1/pair/request/{req['requestId']}")).json()
            check("status pending until the PC decides", st0["status"] == "pending")
            lst = await (await http.get(f"{base}/pair/requests")).json()
            mine = [x for x in lst["items"] if x["id"] == req["requestId"]]
            check("PC page lists it with the same confirm code", mine and mine[0]["confirm"] == req["confirm"])
            evil = await http.post(f"{base}/pair/requests/{req['requestId']}/approve",
                                   headers={"Origin": "http://evil.example"})
            check("cross-site approve refused (CSRF)", evil.status == 403, str(evil.status))
            ok = await http.post(f"{base}/pair/requests/{req['requestId']}/approve",
                                 headers={"Origin": f"https://127.0.0.1:{PORT}"})
            check("PC approve accepted", ok.status == 200, str(ok.status))
            st1 = await (await http.get(f"{base}/v1/pair/request/{req['requestId']}")).json()
            tok2 = st1.get("deviceToken")
            check("phone collects token after approval", st1["status"] == "approved" and tok2
                  and st1["hub"]["hubId"] == h2["hub"]["hubId"])
            st2 = await (await http.get(f"{base}/v1/pair/request/{req['requestId']}")).json()
            check("token handed out exactly once", st2["status"] == "expired" and "deviceToken" not in st2)
            r2 = await http.get(f"{base}/v1/sessions?limit=1", headers={"Authorization": f"Bearer {tok2}"})
            check("one-tap token works", r2.status == 200, str(r2.status))
            req2 = await (await http.post(f"{base}/v1/pair/request", json={"deviceName": "x"})).json()
            await http.post(f"{base}/pair/requests/{req2['requestId']}/deny")
            st3 = await (await http.get(f"{base}/v1/pair/request/{req2['requestId']}")).json()
            check("deny is reported to the phone", st3["status"] == "denied" and "deviceToken" not in st3)
            rv = await http.post(f"{base}/v1/device/revoke", headers={"Authorization": f"Bearer {tok2}"})
            after = await http.get(f"{base}/v1/sessions?limit=1", headers={"Authorization": f"Bearer {tok2}"})
            check("phone can revoke its own token", rv.status == 200 and after.status == 401, f"{rv.status}/{after.status}")
    finally:
        await ad.disconnect()
        shutil.rmtree(tmp, ignore_errors=True)
    failed = [n for n, ok, _ in results if not ok]
    print(f"\n{len(results) - len(failed)}/{len(results)} passed" + (f"; FAILED: {failed}" if failed else ""))
    return 1 if failed else 0


sys.exit(asyncio.run(main()))
