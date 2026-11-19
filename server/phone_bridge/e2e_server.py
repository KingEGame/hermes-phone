"""E2E server for the mobile client: real PhoneBridgeAdapter + REAL gateway SessionStore (routing,
switch_session) on a COPY of state.db under a temp HERMES_HOME. A fake agent resolves the route the
way the gateway does and writes like it (user msg, turn lease, tool call, tool result, reply, lease
released). Prints PAIR <pairId> <code> when ready.

    <gateway venv python> e2e_server.py <port>
"""
import asyncio, json, os, sqlite3, sys, tempfile, time
from pathlib import Path

TMP = Path(tempfile.mkdtemp(prefix="phone_bridge_e2e_"))
os.environ["HERMES_HOME"] = str(TMP)   # before any hermes import
_src = sqlite3.connect("file:" + os.path.expanduser("~/.hermes/state.db") + "?mode=ro", uri=True)
_dst = sqlite3.connect(TMP / "state.db"); _src.backup(_dst); _src.close()
_dst.execute("PRAGMA journal_mode=WAL"); _dst.execute("DELETE FROM session_turn_leases"); _dst.commit(); _dst.close()

sys.path.insert(0, os.path.expanduser("~/.hermes/hermes-agent"))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # this checkout's server/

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
_stub.write_text('#!/bin/sh\necho "Job $2 $3: ok"\n', "utf-8")
_stub.chmod(0o755)
os.environ["PHONE_BRIDGE_HERMES_BIN"] = str(_stub)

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


class Runner:
    """The subset of GatewayRunner the bridge uses, backed by the real SessionStore."""
    def __init__(self, store):
        self.session_store, self.async_session_store, self._session_db = store, AsyncSessionStore(store), None

    def _session_key_for_source(self, source):
        return self.session_store._generate_session_key(source)

    def _profile_name_for_source(self, source, adapter_profile=None):
        return adapter_profile

    def _evict_cached_agent(self, key): pass
    def _clear_conversation_scope(self, key, reason): pass


async def main() -> None:
    cfg = GatewayConfig()
    cfg.sessions_dir = TMP / "sessions"; cfg.sessions_dir.mkdir(exist_ok=True)
    runner = Runner(SessionStore(cfg.sessions_dir, cfg))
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

    ad.handle_message = fake_agent
    assert await ad.connect(), "adapter failed to start"
    p = ad._devices.start_pair()
    print(f"PAIR {p['pairId']} {p['code']}", flush=True)
    while True:
        await asyncio.sleep(3600)


asyncio.run(main())
