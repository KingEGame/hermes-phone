"""Admin revoke: the CLI edits devices.json, the RUNNING bridge honours it with no restart.

Real adapter over real HTTPS, a throw-away HERMES_HOME and devices.json. Nothing of the owner's is touched.

    ~/.hermes/hermes-agent/venv/bin/python revoke_test.py
"""
import asyncio, json, os, socket, ssl, subprocess, sys, tempfile, time
from pathlib import Path

TMP = Path(tempfile.mkdtemp(prefix="phone_revoke_"))
HOME = TMP / "home"
HOME.mkdir()
MATE_DATA = TMP / "mate-data"          # the upload store and inbox live here, never in ~/mate-data
os.environ["HERMES_HOME"] = str(HOME)  # before any hermes import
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


class _Ctx:
    def register_platform(self, name, label, adapter_factory, check_fn, validate_config=None,
                          required_env=None, install_hint="", **kw):
        platform_registry.register(PlatformEntry(name=name, label=label, adapter_factory=adapter_factory,
                                                 check_fn=check_fn, validate_config=validate_config,
                                                 required_env=required_env or [], install_hint=install_hint,
                                                 source="plugin", **kw))


register(_Ctx())
fails = 0
CLI = Path(HERE) / "cli.py"


def check(name, ok, detail=""):
    global fails
    fails += not ok
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail else ""))


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def make_state_db(path: Path) -> None:
    from hermes_state import SessionDB
    db = SessionDB(path)
    close = getattr(db, "close", None)
    if close:
        close()


def cli(devices: Path, *args):
    """The CLI exactly as an admin runs it: plain python3 subprocess, --devices-path, no Hermes on its path."""
    env = {k: v for k, v in os.environ.items() if k not in ("HERMES_HOME", "PYTHONPATH")}
    return subprocess.run(["python3", str(CLI), "--devices-path", str(devices), *args],
                          capture_output=True, text=True, env=env, timeout=30)


def mode(p: Path) -> int:
    return p.stat().st_mode & 0o777


async def hello(http, base, tok):
    ws = await http.ws_connect(f"{base}/v1/ws")
    await ws.send_json({"type": "client.hello", "sessions": [], "token": tok})
    msg = await ws.receive(timeout=5)
    return ws, msg


async def pair(http, base, ad, name):
    p = ad._devices.start_pair()
    d = await (await http.post(f"{base}/v1/pair/complete", json={
        "code": p["code"], "pairId": p["pairId"], "deviceName": name, "platform": "t", "appVersion": "t"})).json()
    return d["deviceId"], d["deviceToken"]


async def main():
    from phone_bridge.adapter import DeviceStore
    devices_path = HOME / "phone_bridge" / "devices.json"

    # ── CLI alone (no bridge): list / revoke / unknown id / mode ──
    cdir = TMP / "cli"
    cdir.mkdir()
    cpath = cdir / "devices.json"
    st = DeviceStore(cpath)
    a = st.issue("alpha", "android", "1")["deviceId"]
    b = st.issue("beta", "android", "1")["deviceId"]
    r = cli(cpath, "list")
    check("cli list shows both devices", r.returncode == 0 and a in r.stdout and b in r.stdout, r.stderr[-200:])
    r = cli(cpath, "revoke", a)
    check("cli revoke exits 0 and says so", r.returncode == 0 and "Revoked alpha" in r.stdout, r.stdout + r.stderr[-200:])
    r = cli(cpath, "list")
    check("cli list marks alpha REVOKED, beta active", r.stdout.count("REVOKED") == 1 and r.stdout.count("active") == 1)
    r = cli(cpath, "revoke", "dev_nope")
    check("cli revoke unknown id -> exit 1, not found", r.returncode == 1 and "not found" in r.stderr, r.stderr[-200:])
    check("devices.json stays 0600 after cli revoke", mode(cpath) == 0o600, oct(mode(cpath)))
    check("no stray .tmp files", not list(cdir.glob("*.tmp")), str(list(cdir.iterdir())))

    # ── live DeviceStore sees an on-disk revoke ──
    live = DeviceStore(cpath)
    tok_c = live.issue("gamma", "android", "1")
    g = tok_c["deviceId"]
    keep = live.issue("delta", "android", "1")
    check("fresh devices authenticate", live.authenticate(tok_c["deviceToken"]) == g)
    cli(cpath, "revoke", g)
    check("revoke on disk is seen by the live store (no restart)", live.authenticate(tok_c["deviceToken"]) is None)
    check("un-revoked device is unaffected", live.authenticate(keep["deviceToken"]) == keep["deviceId"])
    # a stale in-memory copy then writes: the revoke must survive
    live2 = DeviceStore(cpath)
    tok_e = live2.issue("eps", "android", "1")
    live3 = DeviceStore(cpath)                      # loads eps as active
    cli(cpath, "revoke", tok_e["deviceId"])         # revoke happens after live3 loaded
    live3.issue("zeta", "android", "1")             # pairing -> _save() from a stale copy
    disk = json.loads(cpath.read_text())["devices"]
    check("_save after on-disk revoke keeps it revoked", disk[tok_e["deviceId"]]["revoked"] is True)
    check("... and the new pairing is on disk too", any(d["name"] == "zeta" for d in disk.values()))
    live3.authenticate_with_rotation(keep["deviceToken"])   # rotation/lastSeen save
    check("rotation/lastSeen save keeps revokes", json.loads(cpath.read_text())["devices"][g]["revoked"] is True)
    check("devices.json stays 0600 after bridge saves", mode(cpath) == 0o600, oct(mode(cpath)))
    live3.revoke(keep["deviceId"])
    check("self-revoke keeps earlier revokes", json.loads(cpath.read_text())["devices"][tok_e["deviceId"]]["revoked"] is True)

    # ── the real bridge: socket closes, next request is 401 ──
    make_state_db(TMP / "state.db")
    port = free_port()
    ad = PhoneBridgeAdapter(PlatformConfig(enabled=True, extra={
        "notify": False, "port": port, "host": "127.0.0.1", "db_path": str(TMP / "state.db"),
        "devices_path": str(devices_path), "projects_path": str(TMP / "projects.json")}))
    assert await ad.connect()
    vctx = ssl.create_default_context(cafile=str(ad._tls_dir / "root-ca.pem"))
    base = f"https://127.0.0.1:{port}"
    async with aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=vctx)) as http:
        dev_a, tok_a = await pair(http, base, ad, "phone-a")
        dev_b, tok_b = await pair(http, base, ad, "phone-b")
        ha, hb = {"Authorization": f"Bearer {tok_a}"}, {"Authorization": f"Bearer {tok_b}"}
        ws_a, m = await hello(http, base, tok_a)
        ws_b, _ = await hello(http, base, tok_b)
        check("both phones connected", m.type == aiohttp.WSMsgType.TEXT and len(ad._clients) == 2, str(len(ad._clients)))
        check("HTTP works before revoke", (await http.get(f"{base}/v1/devices", headers=ha)).status == 200)

        r = await asyncio.to_thread(cli, devices_path, "revoke", dev_a)
        check("cli revoke against the bridge's file", r.returncode == 0, r.stderr[-200:])
        t0 = time.time()
        closed = False
        while time.time() - t0 < 5:
            msg = await ws_a.receive(timeout=5)
            if msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSING):
                closed = True
                break
        check("revoked device's WebSocket is closed within 5 s", closed, f"{time.time() - t0:.1f}s")
        check("its next HTTP request -> 401", (await http.get(f"{base}/v1/devices", headers=ha)).status == 401)
        check("other device's HTTP still 200", (await http.get(f"{base}/v1/devices", headers=hb)).status == 200)
        await asyncio.sleep(1.5)
        check("other device's WebSocket still open", not ws_b.closed and len(ad._clients) == 1, str(len(ad._clients)))
        # a pairing right after the revoke must not bring phone-a back
        await pair(http, base, ad, "phone-c")
        check("pairing after revoke does not un-revoke", (await http.get(f"{base}/v1/devices", headers=ha)).status == 401)
        check("devices.json 0600 on the live bridge", mode(devices_path) == 0o600, oct(mode(devices_path)))
        await ws_b.close()
    await ad.disconnect()
    print("OK" if not fails else f"{fails} FAILED")
    return fails


if __name__ == "__main__":
    sys.exit(1 if asyncio.run(main()) else 0)
