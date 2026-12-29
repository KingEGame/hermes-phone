"""E2E server for the mobile client: real PhoneBridgeAdapter + REAL gateway SessionStore (routing,
switch_session) on a COPY of state.db under a temp HERMES_HOME. A fake agent resolves the route the
way the gateway does and writes like it (user msg, turn lease, tool call, tool result, reply, lease
released). Prints PAIR <pairId> <code> when ready.

    <gateway venv python> e2e_server.py <port>
"""
import asyncio, atexit, json, os, shutil, signal, sqlite3, sys, tempfile, time
from pathlib import Path

TMP = Path(tempfile.mkdtemp(prefix="phone_bridge_e2e_"))
# The throwaway HERMES_HOME (seeded state.db, fixtures, voice copies) goes away with the server;
# SIGTERM (what e2e-bridge.sh sends) is turned into a normal exit so atexit runs.
atexit.register(shutil.rmtree, TMP, ignore_errors=True)
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
os.environ["HERMES_HOME"] = str(TMP)   # before any hermes import
# Voice replies are staged into the bridge's cache and streamed back over /v1/media. Point that cache
# at the throwaway dir so a gate/e2e run never drops a TTS copy into the operator's real
# ~/.hermes/cache/voice (artifacts.cache_root() reads PHONE_BRIDGE_CACHE_DIR; _stage_voice creates
# <root>/voice itself).
os.environ["PHONE_BRIDGE_CACHE_DIR"] = str(TMP / "cache")
sys.path.insert(0, os.path.expanduser("~/.hermes/hermes-agent"))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # this checkout's server/


def _fresh_state_db() -> None:
    """Create TMP/state.db with the schema of the Hermes install that runs this server: the storage
    interface on Hermes >= 1.0, the legacy ``SessionDB`` before it."""
    try:
        from persistence_assembly import open_persistence, profile_scope
    except ImportError:
        from hermes_state import SessionDB
        SessionDB(TMP / "state.db").close()
        return
    with open_persistence(profile_scope(), eager=True):   # HERMES_HOME is the temp dir -> TMP/state.db
        pass


def _seed_state_db(dst_path: Path, src_path: Path, keep: int = 40, max_messages: int = 400) -> tuple[int, int]:
    """Fill the throwaway state.db with a slice of the operator's real history: the ``keep`` newest
    non-empty sessions (not the phone's own) and all their messages.

    The live state.db is multi-GB (a full copy took minutes and the server came up late); the E2E only
    needs real rows to list, open and write next to, not the whole history. The source is opened
    read-only and the column lists are intersected, so a Hermes whose schema moved on still seeds.
    Foreign keys that point outside the slice (parent session, system prompt, project) are nulled."""
    conn = sqlite3.connect("file:" + str(dst_path) + "?mode=rw", uri=True)
    conn.execute("ATTACH DATABASE ? AS src", ("file:" + str(src_path) + "?mode=ro",))

    def cols(schema: str, table: str) -> list[str]:
        return [r[1] for r in conn.execute(f"PRAGMA {schema}.table_info({table})")]

    src_s, src_m = set(cols("src", "sessions")), set(cols("src", "messages"))
    shared_s = [c for c in cols("main", "sessions") if c in src_s]
    shared_m = [c for c in cols("main", "messages") if c in src_m]
    nulled = {"parent_session_id", "system_prompt_hash", "system_prompt", "project_id"}
    conn.execute(
        f"INSERT INTO main.sessions ({', '.join(shared_s)}) "
        f"SELECT {', '.join('NULL' if c in nulled else 's.' + c for c in shared_s)} FROM src.sessions s "
        "WHERE s.message_count > 0 AND s.message_count <= ? AND s.source != 'phone' "
        "ORDER BY s.started_at DESC LIMIT ?", (max_messages, keep))
    conn.execute(
        f"INSERT INTO main.messages ({', '.join(shared_m)}) "
        f"SELECT {', '.join('m.' + c for c in shared_m)} FROM src.messages m "
        "WHERE m.session_id IN (SELECT id FROM main.sessions)")
    conn.commit()
    n_s = conn.execute("SELECT COUNT(*) FROM main.sessions").fetchone()[0]
    n_m = conn.execute("SELECT COUNT(*) FROM main.messages").fetchone()[0]
    conn.execute("DETACH DATABASE src")
    conn.close()
    return n_s, n_m


_t0 = time.time()
_fresh_state_db()
_n_sessions, _n_messages = _seed_state_db(TMP / "state.db", Path(os.path.expanduser("~/.hermes/state.db")))
print(f"SEED {_n_sessions} sessions, {_n_messages} messages, {time.time() - _t0:.1f}s", flush=True)

# Cron: the bridge reads the scheduler's own <hermes home>/cron/jobs.json (here: the temp HERMES_HOME)
# and controls jobs by running `hermes cron <action> <id>`. A fixture + a stub CLI keep the E2E from
# touching, pausing or firing any real job on this PC.
(TMP / "cron").mkdir(exist_ok=True)
(TMP / "cron" / "jobs.json").write_text(json.dumps({"jobs": [
    {"id": "e2e-backup", "name": "nightly backup", "script": "backup.sh", "no_agent": True,
     "schedule": {"kind": "cron", "expr": "0 3 * * *", "display": "every day at 3:00am"},
     "schedule_display": "every day at 3:00am", "repeat": {"times": None, "completed": 7},
     "enabled": True, "paused_at": None, "next_run_at": "2026-11-20T03:00:00-05:00",
     "last_run_at": "2026-11-19T03:00:05-05:00", "last_status": "ok"},
    {"id": "e2e-paused", "name": "paused job", "script": None, "no_agent": False,
     "schedule": "0 9 * * *", "schedule_display": "0 9 * * *", "repeat": 1, "enabled": False,
     "paused_at": "2026-11-18T09:00:00-05:00", "next_run_at": None, "last_run_at": None,
     "last_status": None},
]}), "utf-8")
_stub = TMP / "hermes-stub"
# `hermes cron <action> <id>` → "Job <action> <id>: ok". `hermes kanban …` (the phone's card actions) echoes its
# own argv so a test can prove what the bridge ran; `create --json` answers with a card id and `assignees --json`
# with two profiles — the same shapes the real CLI prints.
_stub.write_text(
    '#!/bin/sh\n'
    'if [ "$1" = "kanban" ]; then\n'
    '  case " $* " in\n'
    '    *" create "*) echo \'{"id": "t_e2e_new", "title": "stub"}\';;\n'
    '    *" assignees "*) echo \'[{"name": "mate-dev", "on_disk": true, "counts": {"running": 1}},'
    ' {"name": "planner", "on_disk": true, "counts": {}}]\';;\n'
    '    *) echo "kanban-stub: $*";;\n'
    '  esac\n'
    'else\n'
    '  echo "Job $2 $3: ok"\n'
    'fi\n', "utf-8")
_stub.chmod(0o755)
os.environ["PHONE_BRIDGE_HERMES_BIN"] = str(_stub)

# Kanban: the bridge reads <hermes home>/kanban/boards/<slug>/kanban.db read-only (the same files the
# dispatcher and `hermes kanban` write). Fixture boards here: one real board with cards/links/comments,
# an empty second board (the switcher), and one with a foreign schema (must degrade, not 500).
_KANBAN_SCHEMA = """
CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT, assignee TEXT,
    status TEXT NOT NULL, priority INTEGER DEFAULT 0, created_by TEXT, created_at INTEGER NOT NULL,
    started_at INTEGER, completed_at INTEGER, result TEXT, last_failure_error TEXT, block_kind TEXT,
    completion_contract TEXT);
CREATE TABLE task_links (parent_id TEXT NOT NULL, child_id TEXT NOT NULL, PRIMARY KEY (parent_id, child_id));
CREATE TABLE task_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, author TEXT NOT NULL,
    body TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE task_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, run_id INTEGER,
    kind TEXT NOT NULL, payload TEXT, created_at INTEGER NOT NULL);
CREATE TABLE task_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, profile TEXT,
    status TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, outcome TEXT, summary TEXT);
"""
_NOW = int(time.time())
_kanban = TMP / "kanban"
(_kanban / "boards").mkdir(parents=True, exist_ok=True)


def _board(slug: str, name: str, *, schema: bool = True) -> sqlite3.Connection:
    d = _kanban / "boards" / slug
    d.mkdir(parents=True, exist_ok=True)
    (d / "board.json").write_text(json.dumps({"slug": slug, "name": name, "description": "e2e fixture"}), "utf-8")
    conn = sqlite3.connect(d / "kanban.db")
    if schema:
        conn.executescript(_KANBAN_SCHEMA)
    else:
        conn.execute("CREATE TABLE foreign_only (x TEXT)")
        conn.commit()
    return conn


_b = _board("e2e-board", "E2E Board")
_b.executemany(
    "INSERT INTO tasks(id,title,status,assignee,priority,created_at,started_at,completed_at,body,created_by)"
    " VALUES (?,?,?,?,?,?,?,?,?,?)",
    [("t_e2e_run", "Live card on the phone", "running", "mate-dev", 50, _NOW - 600, _NOW - 500, None,
      "Card description from the PC.", "user"),
     ("t_e2e_todo", "Queued card", "todo", "mate-dev", 10, _NOW - 400, None, None, None, "user"),
     ("t_e2e_done", "Finished card", "done", "mate-dev", 90, _NOW - 900, _NOW - 800, _NOW - 300,
      "Done description.", "user"),
     ("t_e2e_arch", "Archived card", "archived", "mate-dev", 5, _NOW - 9000, None, None, None, "user")])
_b.executemany("INSERT INTO task_links(parent_id, child_id) VALUES (?,?)",
               [("t_e2e_todo", "t_e2e_run"), ("t_e2e_run", "t_e2e_done")])
_b.executemany("INSERT INTO task_comments(task_id, author, body, created_at) VALUES (?,?,?,?)",
               [("t_e2e_done", "mate-dev", "second comment", _NOW - 250),
                ("t_e2e_done", "user", "first comment", _NOW - 280)])
_b.execute("INSERT INTO task_events(task_id, kind, created_at) VALUES ('t_e2e_run','heartbeat',?)", (_NOW - 100,))
_b.executemany("INSERT INTO task_runs(task_id, profile, status, started_at, ended_at, outcome, summary)"
               " VALUES (?,?,?,?,?,?,?)",
               [("t_e2e_done", "mate-dev", "done", _NOW - 800, _NOW - 300, "completed", "Shipped the thing")])
_b.commit(); _b.close()
_second = _board("e2e-second", "Second Board"); _second.commit(); _second.close()
_broken = _board("e2e-broken", "Broken Board", schema=False); _broken.close()
(_kanban / "current").write_text("e2e-board", "utf-8")

# Projects: the bridge reads its project list through ProjectIndex (PHONE_BRIDGE_PROJECTS_FIXTURE
# stands in for the PC's projects.db), and remembers phone chat → project in ``projects_path``.
# The folder is real, so the session cwd pin lands on a directory and state.db can prove the row.
_PROJECT_DIR = TMP / "project-folder"
_PROJECT_DIR.mkdir()
(_PROJECT_DIR / "README.md").write_text("# E2E project\n", "utf-8")
(TMP / "project-list.json").write_text(json.dumps([{
    "slug": "e2e-project", "name": "E2E Project", "icon": None, "color": None,
    "description": "e2e fixture project", "path": str(_PROJECT_DIR), "folders": [str(_PROJECT_DIR)],
}]), "utf-8")
os.environ["PHONE_BRIDGE_PROJECTS_FIXTURE"] = str(TMP / "project-list.json")

from gateway.config import GatewayConfig, PlatformConfig
from gateway.platform_registry import PlatformEntry, platform_registry
from gateway.session import AsyncSessionStore, SessionStore
from phone_bridge.adapter import PhoneBridgeAdapter, register


class _Ctx:
    def register_platform(self, name, label, adapter_factory, check_fn, validate_config=None,
                          required_env=None, install_hint="", **kw):
        platform_registry.register(PlatformEntry(
            name=name, label=label, adapter_factory=adapter_factory, check_fn=check_fn,
            validate_config=validate_config, required_env=required_env or [],
            install_hint=install_hint, source="plugin", **kw))


register(_Ctx())
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 18098
DB = TMP / "state.db"
# A stand-in for the gateway's text-to-speech output: send_voice must copy it into the served cache.
_TTS_BYTES = b"ID3\x04\x00\x00\x00\x00\x00\x00" + b"e2e-tts-audio" * 32
TTS_SRC = TMP / "tts_reply_e2e.mp3"


class Runner:
    """The subset of GatewayRunner the bridge uses, backed by the real SessionStore and the real
    session store handle the gateway hands out as ``_session_db``: the storage-interface handle the
    SessionStore itself writes through on Hermes >= 1.0, a ``SessionDB`` behind the ``AsyncSessionDB``
    facade before that."""
    def __init__(self, store, session_db=None):
        self.session_store, self.async_session_store, self._session_db = store, AsyncSessionStore(store), session_db

    def _session_key_for_source(self, source):
        return self.session_store._generate_session_key(source)

    def _profile_name_for_source(self, source, adapter_profile=None):
        return adapter_profile

    def _evict_cached_agent(self, key): pass
    def _clear_conversation_scope(self, key, reason): pass


async def main() -> None:
    cfg = GatewayConfig()
    cfg.sessions_dir = TMP / "sessions"; cfg.sessions_dir.mkdir(exist_ok=True)
    store = SessionStore(cfg.sessions_dir, cfg)
    db = store._scoped_persistence() if hasattr(store, "_scoped_persistence") else None
    if db is None:   # Hermes before the storage interface
        from hermes_state import AsyncSessionDB, SessionDB
        db = AsyncSessionDB(SessionDB(DB))
    runner = Runner(store, db)
    ad = PhoneBridgeAdapter(PlatformConfig(enabled=True, extra={"notify": False, 
        "port": PORT, "host": "127.0.0.1", "db_path": str(DB), "devices_path": str(TMP / "devices.json"), "projects_path": str(TMP / "projects.json")}))
    ad.gateway_runner = runner

    async def fake_agent(event):
        sid = (await runner.async_session_store.get_or_create_session(event.source)).session_id
        text, now = event.text, time.time()
        c = sqlite3.connect(DB)
        c.execute("INSERT INTO messages(session_id, role, content, timestamp) VALUES (?, 'user', ?, ?)", (sid, text, now))
        c.execute("INSERT OR REPLACE INTO session_turn_leases VALUES (?, 'pid=0:turn=e2e:platform=phone', ?, ?)",
                  (sid, now, now + 60))
        c.commit()
        # "[e2e-card] …" — a turn that blocks on a REAL clarify card: the gateway's own clarify_gateway
        # registers the question, the phone gets the usual approval.request, and the turn only goes on
        # after POST /v1/approvals/{id}. Used by scripts/live-status.ts; plain text never hits this.
        if text.startswith("[e2e-card]"):
            from tools import clarify_gateway
            cid = f"e2e-clarify-{int(now * 1000)}"
            sk = runner._session_key_for_source(event.source)
            clarify_gateway.register(cid, sk, "Снять карточку?", ["Yes", "No"])
            await ad.send_clarify(event.source.chat_id, "Снять карточку?", ["Yes", "No"], cid, session_key=sk)
            answer = await asyncio.to_thread(clarify_gateway.wait_for_response, cid, 60.0) or "timeout"
            text = f"{text} → ответ: {answer}"
        await asyncio.sleep(1.2)
        calls = json.dumps([{"id": "t1", "function": {"name": "terminal", "arguments": "{}"}}])
        c.execute("INSERT INTO messages(session_id, role, content, tool_calls, timestamp) VALUES (?, 'assistant', '', ?, ?)",
                  (sid, calls, time.time()))
        c.execute("INSERT INTO messages(session_id, role, content, tool_name, tool_call_id, timestamp)"
                  " VALUES (?, 'tool', 'ok', 'terminal', 't1', ?)", (sid, time.time()))
        c.commit()
        # Stream the reply like the gateway stream consumer: send() a preview, then edit it.
        chat, final_text = event.source.chat_id, f"**echo:** {text}"
        mid = (await ad.send(chat, "**echo:** ▉")).message_id
        for cut in (len(final_text) // 3, 2 * len(final_text) // 3):
            await asyncio.sleep(0.35)
            await ad.edit_message(chat, mid, final_text[:cut] + " ▉")
        await asyncio.sleep(0.35)
        c.execute("INSERT INTO messages(session_id, role, content, finish_reason, timestamp)"
                  " VALUES (?, 'assistant', ?, 'stop', ?)", (sid, final_text, time.time()))
        c.execute("UPDATE sessions SET message_count = message_count + 4 WHERE id=?", (sid,))
        c.execute("DELETE FROM session_turn_leases WHERE conversation_id=?", (sid,))
        c.commit(); c.close()
        await ad.edit_message(chat, mid, final_text, finalize=True)
        # "Answer with voice" (the app's Settings switch rides each message): the gateway would run
        # its own TTS here and hand the file to send_voice, which deletes it right after. Same here.
        if ad._should_auto_tts_for_chat(chat):
            TTS_SRC.write_bytes(_TTS_BYTES)
            try:
                await ad.send_voice(chat, str(TTS_SRC))
            finally:
                TTS_SRC.unlink(missing_ok=True)

    ad.handle_message = fake_agent
    assert await ad.connect(), "adapter failed to start"
    p = ad._devices.start_pair()
    print(f"PAIR {p['pairId']} {p['code']}", flush=True)
    # Proof sources for the project-context E2E: the copied state.db (session cwd) and the bridge's
    # own chat → project map. The client reads them directly instead of trusting the API echo.
    print(f"DB {DB}", flush=True)
    print(f"PROJECTS {TMP / 'projects.json'}", flush=True)
    # The phone-visible cache root (what /v1/media and /v1/artifact?source=tool serve). The E2E client
    # aims its own fixture paths there instead of assuming the operator's ~/.hermes/cache.
    print(f"CACHE {os.environ['PHONE_BRIDGE_CACHE_DIR']}", flush=True)
    while True:
        await asyncio.sleep(3600)


asyncio.run(main())
