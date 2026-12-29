"""Integration test: /v1/uploads needs the device token; the tus answer carries the real offset.

Real adapter, real HTTPS, a paired device, a throw-away HERMES_HOME and a throw-away mate-data (``mate_data``
extra). Nothing of the owner's is touched: not ~/mate-data, not the live port 8097.

    ~/.hermes/hermes-agent/venv/bin/python uploads_auth_test.py
"""
import asyncio, hashlib, os, socket, ssl, sys, tempfile
from pathlib import Path

TMP = Path(tempfile.mkdtemp(prefix="phone_uploads_"))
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


def check(name, ok, detail=""):
    global fails
    fails += not ok
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail else ""))


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def make_adapter(port: int) -> PhoneBridgeAdapter:
    ad = PhoneBridgeAdapter(PlatformConfig(enabled=True, extra={
        "notify": False, "port": port, "host": "127.0.0.1", "db_path": str(TMP / "state.db"),
        "devices_path": str(HOME / "phone_bridge" / "devices.json"), "projects_path": str(TMP / "projects.json"),
        "mate_data": str(MATE_DATA)}))

    async def fake_handle(ev):   # uploads never reach the agent from this test
        pass
    ad.handle_message = fake_handle
    return ad


def staged_files() -> list:
    d = MATE_DATA / "tmp" / "uploads"
    return sorted(p.name for p in d.iterdir()) if d.exists() else []


def inbox_files() -> list:
    d = MATE_DATA / "inbox"
    return sorted(p.name for p in d.iterdir()) if d.exists() else []


def make_state_db(path: Path) -> None:
    """An empty gateway state.db made by the gateway's own SessionDB (fresh file, no owner data)."""
    from hermes_state import SessionDB
    db = SessionDB(path)
    close = getattr(db, "close", None)
    if close:
        close()


async def main():
    make_state_db(TMP / "state.db")
    port = free_port()
    ad = make_adapter(port)
    assert await ad.connect()
    vctx = ssl.create_default_context(cafile=str(ad._tls_dir / "root-ca.pem"))
    base = f"https://127.0.0.1:{port}"
    p = ad._devices.start_pair()
    async with aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=vctx)) as http:
        tok = (await (await http.post(f"{base}/v1/pair/complete", json={
            "code": p["code"], "pairId": p["pairId"], "deviceName": "t", "platform": "t", "appVersion": "t"})).json())["deviceToken"]
        H = {"Authorization": f"Bearer {tok}"}
        NO = {}

        data = os.urandom(3000)
        half = len(data) // 2
        sha = hashlib.sha256(data).hexdigest()

        # ── no token: every method on /v1/uploads is refused, nothing is written ──
        r = await http.post(f"{base}/v1/uploads", headers=NO, json={"sha256": sha, "size": len(data), "recordingId": "r1", "kind": "audio"})
        check("POST /v1/uploads without token -> 401", r.status == 401, str(r.status))
        check("POST without token wrote nothing", staged_files() == [] and inbox_files() == [],
              f"staged={staged_files()} inbox={inbox_files()}")
        r = await http.get(f"{base}/v1/uploads", headers=NO)
        check("GET /v1/uploads without token -> 401", r.status == 401, str(r.status))

        # ── with token: the same create goes through and answers as before ──
        r = await http.post(f"{base}/v1/uploads", headers=H, json={"sha256": sha, "size": len(data), "recordingId": "r1", "kind": "audio"})
        b = await r.json()
        check("POST /v1/uploads with token -> 201, offset 0", r.status == 201 and b.get("offset") == 0 and b.get("complete") is False,
              f"{r.status} {b}")
        uid = b.get("uploadId", "")

        r = await http.head(f"{base}/v1/uploads/{uid}", headers=NO)
        check("HEAD /v1/uploads/{id} without token -> 401", r.status == 401, str(r.status))
        r = await http.head(f"{base}/v1/uploads/{uid}", headers=H)
        check("HEAD with token -> 200, Upload-Offset 0, Upload-Length size",
              r.status == 200 and r.headers.get("Upload-Offset") == "0" and r.headers.get("Upload-Length") == str(len(data)),
              f"{r.status} {dict(r.headers)}")

        chunk1, chunk2 = data[:half], data[half:]
        cs1 = hashlib.sha256(chunk1).hexdigest()
        cs2 = hashlib.sha256(chunk2).hexdigest()
        r = await http.patch(f"{base}/v1/uploads/{uid}", headers={**NO, "Upload-Offset": "0", "Upload-Checksum": f"sha256 {cs1}",
                                                              "Content-Type": "application/octet-stream"}, data=chunk1)
        check("PATCH without token -> 401", r.status == 401, str(r.status))
        check("PATCH without token wrote no bytes", (MATE_DATA / "tmp" / "uploads" / f"{uid}.part").stat().st_size == 0)

        r = await http.patch(f"{base}/v1/uploads/{uid}", headers={**H, "Upload-Offset": "0", "Upload-Checksum": f"sha256 {cs1}",
                                                             "Content-Type": "application/octet-stream"}, data=chunk1)
        check("PATCH first half with token -> 200, Upload-Offset = half, not completed",
              r.status == 200 and r.headers.get("Upload-Offset") == str(half) and "Upload-Completed" not in r.headers,
              f"{r.status} {dict(r.headers)}")

        r = await http.patch(f"{base}/v1/uploads/{uid}", headers={**H, "Upload-Offset": str(half), "Upload-Checksum": f"sha256 {cs2}",
                                                             "Content-Type": "application/octet-stream"}, data=chunk2)
        check("PATCH last chunk with token -> 200, Upload-Offset = size, Upload-Completed: 1",
              r.status == 200 and r.headers.get("Upload-Offset") == str(len(data)) and r.headers.get("Upload-Completed") == "1",
              f"{r.status} {dict(r.headers)}")
        check("completed file reached the inbox under its sha256", f"{sha}.wav" in inbox_files(), str(inbox_files()))

        # ── DELETE: refused without token, works with it ──
        other = os.urandom(100)
        r = await http.post(f"{base}/v1/uploads", headers=H, json={"sha256": hashlib.sha256(other).hexdigest(), "size": len(other), "kind": "audio"})
        uid2 = (await r.json())["uploadId"]
        r = await http.delete(f"{base}/v1/uploads/{uid2}", headers=NO)
        check("DELETE without token -> 401", r.status == 401, str(r.status))
        r = await http.delete(f"{base}/v1/uploads/{uid2}", headers=H)
        check("DELETE with token -> 200", r.status == 200, str(r.status))

    await ad.disconnect()
    print("OK" if not fails else f"{fails} FAILED")
    return fails


if __name__ == "__main__":
    sys.exit(1 if asyncio.run(main()) else 0)
