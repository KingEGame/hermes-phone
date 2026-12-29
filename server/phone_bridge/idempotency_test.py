"""Integration test: a repeat of a phone request is a duplicate, also after the bridge restarted.

Real adapter, real HTTPS, a paired device, a throw-away HERMES_HOME and a kanban fixture. The PC's ``hermes`` is a
fake that records every ``kanban create`` and answers with a new card id. Nothing of the owner's is touched.

    ~/.hermes/hermes-agent/venv/bin/python idempotency_test.py
"""
import asyncio, json, os, ssl, sqlite3, stat, sys, tempfile
from pathlib import Path

TMP = Path(tempfile.mkdtemp(prefix="phone_idem_"))
HOME = TMP / "home"
HOME.mkdir()
os.environ["HERMES_HOME"] = str(HOME)          # before any hermes import
os.environ["PHONE_BRIDGE_CACHE_DIR"] = str(TMP / "cache")
os.environ["PHONE_BRIDGE_KANBAN_DIR"] = str(TMP / "kanban")
(TMP / "cache").mkdir()

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.expanduser("~/.hermes/hermes-agent"))
sys.path.insert(0, os.path.dirname(HERE))      # this checkout's server/
import aiohttp
from gateway.config import PlatformConfig
from gateway.platform_registry import PlatformEntry, platform_registry
from phone_bridge.adapter import PhoneBridgeAdapter, register

# A fake `hermes`: records each `kanban create` (one JSON line) and answers like the real CLI with --json.
CALLS = TMP / "calls.jsonl"
FAKE = TMP / "bin" / "hermes"
FAKE.parent.mkdir()
FAKE.write_text(
    f"#!{sys.executable}\n"
    "import json, sys\n"
    "argv = sys.argv[1:]\n"
    "if 'create' in argv:\n"
    f"    with open({str(CALLS)!r}, 'a') as f:\n"
    "        f.write(json.dumps(argv) + '\\n')\n"
    "    with open(" + repr(str(CALLS)) + ") as f:\n"
    "        n = sum(1 for _ in f)\n"
    "    print(json.dumps({'id': f't_new{n}'}))\n"
    "else:\n"
    "    print('ok')\n", "utf-8")
FAKE.chmod(FAKE.stat().st_mode | 0o111)
os.environ["PHONE_BRIDGE_HERMES_BIN"] = str(FAKE)

KDIR = TMP / "kanban" / "boards" / "b1"
KDIR.mkdir(parents=True)
sqlite3.connect(KDIR / "kanban.db").close()    # the board exists; the fake CLI does the writing


class _Ctx:
    def register_platform(self, name, label, adapter_factory, check_fn, validate_config=None,
                          required_env=None, install_hint="", **kw):
        platform_registry.register(PlatformEntry(name=name, label=label, adapter_factory=adapter_factory,
                                                 check_fn=check_fn, validate_config=validate_config,
                                                 required_env=required_env or [], install_hint=install_hint,
                                                 source="plugin", **kw))


register(_Ctx())
fails = 0


def check(name, ok, detail=""):
    global fails
    fails += not ok
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail else ""))


def make_adapter(port: int) -> PhoneBridgeAdapter:
    ad = PhoneBridgeAdapter(PlatformConfig(enabled=True, extra={
        "notify": False, "port": port, "host": "127.0.0.1", "db_path": str(TMP / "state.db"),
        "devices_path": str(HOME / "phone_bridge" / "devices.json"), "projects_path": str(TMP / "projects.json")}))

    async def fake_handle(ev):
        seen_msgs.append(ev)
    ad.handle_message = fake_handle
    return ad


seen_msgs: list = []


def calls() -> list:
    return [json.loads(line) for line in CALLS.read_text().splitlines()] if CALLS.exists() else []


def make_state_db(path: Path) -> None:
    """An empty gateway state.db made by the gateway's own SessionDB (fresh file, no owner data)."""
    from hermes_state import SessionDB
    db = SessionDB(path)
    close = getattr(db, "close", None)
    if close:
        close()



def _free_port() -> int:
    """A port the kernel says is free now: fixed test ports clash with long-lived local tunnels."""
    import socket
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]

async def main():
    make_state_db(TMP / "state.db")
    port = int(os.environ.get("PB_TEST_PORT") or _free_port())
    ad = make_adapter(port)
    assert await ad.connect()
    vctx = ssl.create_default_context(cafile=str(ad._tls_dir / "root-ca.pem"))
    p = ad._devices.start_pair()
    async with aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=vctx)) as http:
        tok = (await (await http.post(f"https://127.0.0.1:{port}/v1/pair/complete", json={
            "code": p["code"], "pairId": p["pairId"], "deviceName": "t", "platform": "t", "appVersion": "t"})).json())["deviceToken"]
        H = {"Authorization": f"Bearer {tok}"}
        base = f"https://127.0.0.1:{port}"

        async def create(key, title="собрать"):
            r = await http.post(f"{base}/v1/kanban/b1/tasks", headers=H,
                                json={"title": title, "body": "подробно", "triage": True, "idempotency_key": key})
            return r.status, await r.json()

        s, a = await create("id9")
        check("first create makes the card", s == 200 and a.get("ok") is True and a.get("taskId") == "t_new1", f"{s} {a}")
        check("first create is not a duplicate", not a.get("duplicate"), str(a))
        s, b = await create("id9")
        check("same key again answers the first card, duplicate:true",
              s == 200 and b.get("duplicate") is True and b.get("taskId") == "t_new1" and b.get("ok") is True, f"{s} {b}")
        check("the PC got ONE create for one key", len(calls()) == 1, str(calls()))
        s, c = await create("id10", "другое")
        check("another key is another card", c.get("taskId") == "t_new2" and len(calls()) == 2, f"{c} calls={len(calls())}")

        msg_url = f"{base}/v1/chats/p_chat1/messages"
        r1 = await http.post(msg_url, headers=H, json={"text": "раз", "clientMessageId": "c1"})
        check("message accepted", r1.status == 202, str(r1.status))
        r2 = await http.post(msg_url, headers=H, json={"text": "раз", "clientMessageId": "c1"})
        check("repeat message is duplicate:true", (await r2.json()).get("duplicate") is True)

    await ad.disconnect()

    # ── the bridge restarts: a new process-level object on the same HERMES_HOME ──
    ad2 = make_adapter(port + 1)
    assert await ad2.connect()
    vctx = ssl.create_default_context(cafile=str(ad2._tls_dir / "root-ca.pem"))
    base2 = f"https://127.0.0.1:{port + 1}"
    async with aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=vctx)) as http:
        H = {"Authorization": f"Bearer {tok}"}
        r = await http.post(f"{base2}/v1/kanban/b1/tasks", headers=H,
                            json={"title": "собрать", "body": "подробно", "triage": True, "idempotency_key": "id9"})
        b = await r.json()
        check("after restart: the same create key is still duplicate:true, same card",
              b.get("duplicate") is True and b.get("taskId") == "t_new1", str(b))
        check("after restart: the PC got no new create", len(calls()) == 2, str(calls()))
        r = await http.post(f"{base2}/v1/chats/p_chat1/messages", headers=H,
                            json={"text": "раз", "clientMessageId": "c1"})
        check("after restart: repeat message is duplicate:true", (await r.json()).get("duplicate") is True)
        check("after restart: the duplicate message was not delivered again", len(seen_msgs) == 1, str(len(seen_msgs)))
    await ad2.disconnect()

    print("OK" if not fails else f"{fails} FAILED")
    return fails


if __name__ == "__main__":
    sys.exit(1 if asyncio.run(main()) else 0)
