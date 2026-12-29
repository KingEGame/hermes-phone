"""Integration test: the agent's phone tools through the REAL adapter (MATE-A3).

Real adapter + real HTTPS loopback endpoint + the real blocking ``call_local`` the tool handlers use, against a FAKE
phone (an aiohttp WebSocket client that speaks ``client.hello{phoneTools}`` / ``phone.cmd`` / ``phone.ack`` /
``phone.result``). Temp HERMES_HOME, throw-away devices/projects, ``notify: False`` — nothing of the owner's is touched.

    bash scripts/run-on-hermes.sh server/phone_bridge/phone_tools_adapter_test.py
"""
import asyncio, os, ssl, stat, sys, tempfile, time
from pathlib import Path

TMP = Path(tempfile.mkdtemp(prefix="phone_tools_"))
os.environ["HERMES_HOME"] = str(TMP)          # before any hermes import
os.environ["PHONE_BRIDGE_CACHE_DIR"] = str(TMP / "cache")
os.environ["PHONE_BRIDGE_DB_PATH"] = str(TMP / "state.db")
os.environ["PHONE_BRIDGE_PROJECTS_PATH"] = str(TMP / "projects.json")
(TMP / "cache").mkdir()
# A COPY of the owner's state.db (read-only source): the poll loop wants the real schema; no session is touched.
import sqlite3
src = sqlite3.connect("file:" + os.path.expanduser("~/.hermes/state.db") + "?mode=ro", uri=True)
dst = sqlite3.connect(TMP / "state.db"); src.backup(dst); src.close(); dst.close()

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.expanduser("~/.hermes/hermes-agent"))
sys.path.insert(0, os.path.dirname(HERE))      # this checkout's server/
import aiohttp
from gateway.config import PlatformConfig
from gateway.platform_registry import PlatformEntry, platform_registry
from phone_bridge.adapter import PhoneBridgeAdapter, register
import phone_bridge.phone_tools as pt


class _Ctx:
    def __init__(self):
        self.tools = {}

    def register_platform(self, name, label, adapter_factory, check_fn, validate_config=None,
                          required_env=None, install_hint="", **kw):
        platform_registry.register(PlatformEntry(name=name, label=label, adapter_factory=adapter_factory,
                                                 check_fn=check_fn, validate_config=validate_config,
                                                 required_env=required_env or [], install_hint=install_hint,
                                                 source="plugin", **kw))

    def register_tool(self, **kw):
        self.tools[kw["name"]] = kw


ctx = _Ctx()
register(ctx)
fails = 0


def check(name, ok, detail=""):
    global fails
    fails += not ok
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail else ""))


async def phone(http, base, tok, tools, behave):
    """A fake phone: says hello, then answers every phone.cmd with ``behave(cmd) -> list of frames``."""
    ws = await http.ws_connect(f"{base}/v1/ws")
    hello = {"type": "client.hello", "sessions": [], "token": tok}
    if tools is not None:
        hello["phoneTools"] = tools
    await ws.send_json(hello)
    seen = []

    async def pump():
        async for msg in ws:
            if msg.type != aiohttp.WSMsgType.TEXT:
                continue
            frame = msg.json()
            if frame.get("type") == "phone.cmd":
                seen.append(frame)
                for out in behave(frame):
                    if out == "close":
                        await ws.close()
                        return
                    await ws.send_json(out)
    task = asyncio.create_task(pump())
    for _ in range(100):                      # server.hello went out ⇒ the hello was processed
        await asyncio.sleep(0.02)
        if any(c.phone_tools == set(tools or []) and c.device_id != "pending" for c in ad_ref[0]._clients):
            break
    return ws, seen, task


ad_ref = []


def answer(status="done", ok=True, result=None, error=None, ack=True):
    def behave(cmd):
        out = [{"type": "phone.ack", "id": cmd["id"]}] if ack else []
        out.append({"type": "phone.result", "id": cmd["id"], "ok": ok, "status": status,
                    **({"result": result} if result is not None else {}), **({"error": error} if error else {})})
        return out
    return behave



def _free_port() -> int:
    """A port the kernel says is free now: fixed test ports clash with long-lived local tunnels."""
    import socket
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]

async def main():
    port = int(os.environ.get("PB_TEST_PORT") or _free_port())
    ad = PhoneBridgeAdapter(PlatformConfig(enabled=True, extra={
        "notify": False, "port": port, "host": "127.0.0.1", "db_path": str(TMP / "state.db"),
        "devices_path": str(TMP / "devices.json"), "projects_path": str(TMP / "projects.json")}))
    ad_ref.append(ad)
    assert await ad.connect()
    home = TMP / "phone_bridge"
    rt = pt.runtime_path(home)
    check("runtime file written, 0600", rt.is_file() and stat.S_IMODE(rt.stat().st_mode) == 0o600)
    check("check_fn sees a running bridge", pt.bridge_running(home))
    check("all tools registered on the Hermes context", sorted(ctx.tools) == sorted(f"phone_{t}" for t in pt.TOOLS),
          str(sorted(ctx.tools)))

    vctx = ssl.create_default_context(cafile=str(ad._tls_dir / "root-ca.pem"))
    vctx.check_hostname = False
    base = f"https://127.0.0.1:{port}"
    p = ad._devices.start_pair()
    secret = pt._read_runtime(home)["secret"]

    def call(tool, args):                       # exactly what a tool handler does, from a worker thread
        return asyncio.to_thread(pt.call_local, home, tool, args)

    try:
        async with aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=vctx)) as http:
            tok = (await (await http.post(f"{base}/v1/pair/complete", json={
                "code": p["code"], "pairId": p["pairId"], "deviceName": "t", "platform": "t", "appVersion": "t"})).json())["deviceToken"]

            # 1. no phone connected: an immediate «offline», not a hang
            t0 = time.monotonic()
            res = await call("notify", {"text": "hi"})
            check("no phone → offline, fast", res["status"] == "offline" and not res["ok"] and time.monotonic() - t0 < 2, str(res))

            # 2. endpoint auth
            r = await http.post(f"{base}{pt.CALL_PATH}", json={"tool": "notify", "args": {"text": "x"}})
            check("endpoint refuses a call without the secret (403)", r.status == 403, str(r.status))
            r = await http.post(f"{base}{pt.CALL_PATH}", headers={pt.SECRET_HEADER: "wrong"}, json={"tool": "notify"})
            check("…and with a wrong secret (403)", r.status == 403, str(r.status))
            r = await http.post(f"{base}{pt.CALL_PATH}", headers={"Authorization": f"Bearer {tok}"}, json={"tool": "notify", "args": {"text": "x"}})
            check("a paired phone's token is NOT enough (403)", r.status == 403, str(r.status))
            r = await http.post(f"{base}{pt.CALL_PATH}", headers={pt.SECRET_HEADER: secret}, json={"tool": "snapshot"})
            check("unknown tool → 400", r.status == 400, str(r.status))
            r = await http.post(f"{base}{pt.CALL_PATH}", headers={pt.SECRET_HEADER: secret, "Origin": "https://evil.example"},
                                json={"tool": "notify", "args": {"text": "x"}})
            check("a browser page (foreign Origin) is refused (403)", r.status == 403, str(r.status))

            # 3. a phone that never advertised tools (the background service's socket) is not asked
            quiet, seen_q, task_q = await phone(http, base, tok, None, answer())
            res = await call("notify", {"text": "hi"})
            check("a socket without phoneTools → offline", res["status"] == "offline", str(res))
            check("…and it was sent nothing", seen_q == [])
            await quiet.close(); task_q.cancel()

            # 4. the real round trips
            ws, seen, task = await phone(http, base, tok, list(pt.TOOLS), answer(result={"shown": True}))
            res = await call("notify", {"title": "T", "text": "hello", "urgent": True})
            check("notify → done", res == {"ok": True, "status": "done", "shown": True}, str(res))
            check("phone got the normalized command",
                  seen and seen[0]["tool"] == "notify" and seen[0]["args"] == {"title": "T", "text": "hello", "urgent": True}
                  and seen[0]["ttlMs"] == 10_000, str(seen[:1]))

            res = await call("timer", {"minutes": 2, "label": "tea"})
            check("timer: minutes become seconds on the wire", res["ok"] and seen[-1]["args"] == {"seconds": 120, "label": "tea"}, str(seen[-1]))

            res = await call("timer", {})
            check("bad arguments are refused before the phone", res["status"] == "invalid" and len(seen) == 2, str(res))

            res = await call("alarm", {"time": "07:30", "label": "gym"})
            check("alarm: HH:MM becomes hour/minute on the wire", res["ok"] and seen[-1]["tool"] == "alarm"
                  and seen[-1]["args"] == {"hour": 7, "minute": 30, "label": "gym"}, str(seen[-1]))
            res = await call("event", {"title": "Врач", "start": "2026-12-01T15:30:00+00:00", "duration_minutes": 30})
            check("event: ISO start becomes epoch ms, end = start + duration", res["ok"] and seen[-1]["tool"] == "event"
                  and seen[-1]["args"]["startMs"] == 1796139000000 and seen[-1]["args"]["endMs"] == 1796140800000, str(seen[-1]))
            res = await call("event", {"title": "x", "start": "soon"})
            check("a bad event time is refused before the phone", res["status"] == "invalid" and len(seen) == 4, str(res))

            res = await call("open_url", {"url": "javascript:alert(1)"})
            check("a non-http link never reaches the phone", res["status"] == "invalid" and len(seen) == 4, str(res))

            ws.phone_behave = None
            await ws.close(); task.cancel()

            ws, seen, task = await phone(http, base, tok, list(pt.TOOLS),
                                         answer(status="denied", ok=False, error="owner declined"))
            res = await call("location", {"reason": "weather"})
            check("location denied on the phone → ok:false, status denied",
                  (res["ok"], res["status"], res.get("error")) == (False, "denied", "owner declined"), str(res))
            await ws.close(); task.cancel()

            ws, seen, task = await phone(http, base, tok, list(pt.TOOLS),
                                         answer(result={"choice": "Да"}))
            res = await call("ask", {"question": "Ok?", "options": ["Да", "Нет"], "timeout_s": 30})
            check("ask → the tapped choice", res == {"ok": True, "status": "done", "choice": "Да"}, str(res))
            check("ask waits for the owner: ttl = timeout + 5 s", seen[-1]["ttlMs"] == 35_000, str(seen[-1]["ttlMs"]))
            await ws.close(); task.cancel()

            # 5. a phone that hears the command but never acks: unreachable after ~4 s, not a hang
            ws, seen, task = await phone(http, base, tok, list(pt.TOOLS), lambda cmd: [])
            t0 = time.monotonic()
            res = await call("speak", {"text": "привет"})
            check("no ack → unreachable in ≈4 s", res["status"] == "unreachable" and 3 < time.monotonic() - t0 < 8,
                  f"{res['status']} {time.monotonic() - t0:.1f}s")
            await ws.close(); task.cancel()

            # 6. the phone drops the socket mid-call: the call ends at once
            ws, seen, task = await phone(http, base, tok, list(pt.TOOLS),
                                         lambda cmd: [{"type": "phone.ack", "id": cmd["id"]}, "close"])
            t0 = time.monotonic()
            res = await call("ask", {"question": "still there?"})
            check("socket closed mid-call → offline now (not after the 125 s wait)",
                  res["status"] == "offline" and time.monotonic() - t0 < 5, f"{res['status']} {time.monotonic() - t0:.1f}s")
            task.cancel()

            # 7. an unauthenticated socket cannot answer for the phone
            ws_bad = await http.ws_connect(f"{base}/v1/ws")
            ws, seen, task = await phone(http, base, tok, list(pt.TOOLS), lambda cmd: [])
            pending = asyncio.create_task(call("notify", {"text": "x"}))
            for _ in range(100):
                await asyncio.sleep(0.02)
                if seen:
                    break
            await ws_bad.send_json({"type": "phone.result", "id": seen[0]["id"], "ok": True, "status": "done"})
            await asyncio.sleep(0.3)
            check("a result from an unauthenticated socket is ignored", not pending.done())
            await ws.send_json({"type": "phone.result", "id": seen[0]["id"], "ok": True, "status": "done"})
            res = await asyncio.wait_for(pending, 5)
            check("…the phone itself still can answer", res["ok"] and res["status"] == "done", str(res))
            await ws_bad.close(); await ws.close(); task.cancel()
    finally:
        await ad.disconnect()
    check("runtime file removed on disconnect", not rt.exists())
    check("check_fn: bridge gone → tools hidden", not pt.bridge_running(home))
    print(f"\n{'ALL PASS' if not fails else str(fails) + ' FAILED'}")
    return fails


sys.exit(1 if asyncio.run(main()) else 0)
