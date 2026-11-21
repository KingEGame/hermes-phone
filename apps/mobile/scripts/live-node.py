#!/usr/bin/env python3
"""Live check of the node channel client against a REAL Mate node gateway (MP-N2a), on a test port.

Starts the gateway from the Mate repo on 127.0.0.1:<free port> with its own self-signed certificate, a temp
devices.json, a temp config.yaml, a temp state dir and a temp bus DB — nothing under ~/.hermes or ~/mate-data is
read or written — then runs `live-node.ts` (the app's own NodeChannel, outbox and status code over a real
WebSocket) against it and reads the bus.

PASS means: hello → gw.hello → config applied and acked → status on the bus → an express published on the bus
reaches the client's face events → the client's outbox drained (acks arrived).

    MATE_REPO=/mnt/data/projects/Mate  /usr/bin/python3 apps/mobile/scripts/live-node.py
(/usr/bin/python3 is the interpreter of the gateway unit: websockets and PyYAML live there.)
"""
import asyncio
import hashlib
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time
import uuid

MATE = pathlib.Path(os.environ.get("MATE_REPO", "/mnt/data/projects/Mate"))
sys.path.insert(0, str(MATE / "src"))
sys.path.insert(0, str(MATE / "scripts"))
sys.path.insert(0, str(MATE / "tests"))

import yaml  # noqa: E402
import core_testutil as util  # noqa: E402
import node_fake_client as fc  # noqa: E402
from core import SqliteBus  # noqa: E402
from outputs import node_gateway as ng  # noqa: E402

HERE = pathlib.Path(__file__).resolve().parent
NAME = "Mate Pixel 7"
SECONDS = int(os.environ.get("LIVE_NODE_SECONDS", "14"))


def check(ok, what, detail=""):
    print(("PASS  " if ok else "FAIL  ") + what + (f"  [{detail}]" if detail else ""))
    return ok


async def main() -> int:
    with tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR")) as tmp:
        root = pathlib.Path(tmp)
        tls = root / "tls"
        cert, _ = fc.make_self_signed(str(tls))
        token = "live-" + uuid.uuid4().hex
        token_file = root / "token"
        token_file.write_text(token)
        token_file.chmod(0o600)
        devices = root / "devices.json"
        devices.write_text(json.dumps({"devices": {"dev_live": {
            "name": NAME, "platform": "android", "appVersion": "0.0.0",
            "tokenHash": hashlib.sha256(token.encode()).hexdigest(),
            "createdAt": "2026-11-21T10:00:00+00:00", "lastSeen": None,
            "expiresAt": time.time() + 86400, "revoked": False}}}))
        data = root / "data"
        data.mkdir()
        (data / "config.yaml").write_text(yaml.safe_dump({"quiet_hours": "23:00-07:00", "nodes": {"pixel7": {
            "enabled": True, "device_name": NAME, "face": {"enabled": True}, "notify": {"enabled": True},
            "mic": {"enabled": False, "consent_ref": ""}, "camera": {"enabled": False, "consent_ref": ""},
            "sensors": {"enabled": False, "consent_ref": ""}}}}))
        db = util.make_db_path(str(root))

        gw = ng.Gateway(host="127.0.0.1", port=0, tls_dir=str(tls), devices_path=str(devices),
                        config_path=str(data / "config.yaml"), state_path=str(data / "state" / "node_gateway.json"),
                        bus_factory=lambda: SqliteBus(db), tick_s=0.2)
        await gw.start()
        url = f"wss://127.0.0.1:{gw.port}/v1/node"
        print(f"gateway up on test port {gw.port}")

        env = dict(os.environ, LIVE_NODE_URL=url, LIVE_NODE_TOKEN_FILE=str(token_file),
                   NODE_EXTRA_CA_CERTS=cert, LIVE_NODE_SECONDS=str(SECONDS))
        client = await asyncio.create_subprocess_exec(
            "node", "--import", "tsx", str(HERE / "live-node.ts"),
            cwd=str(HERE.parent), env=env, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)

        bus = SqliteBus(db)
        await asyncio.sleep(5)
        express_id = bus.publish("cmd.body.express", {
            "expression": "thinking", "speaking": False, "intensity": 0.8, "gaze": "up_side",
            "mouth": "normal", "hold_ms": 29850, "reason": "live-node-check"}, source="live-node-check")
        print(f"published cmd.body.express bus_id={express_id}")
        out, _ = await asyncio.wait_for(client.communicate(), timeout=SECONDS + 30)
        lines = [json.loads(l) for l in out.decode().splitlines() if l.startswith("{")]
        other = [l for l in out.decode().splitlines() if not l.startswith("{")]
        for l in other[:20]:
            print("  client(raw):", l[:200])
        for l in lines:
            print("  client:", json.dumps(l, ensure_ascii=False))

        statuses = bus.query("fact.node.status", limit=50)
        events = bus.query("fact.node.event", limit=50)
        print(f"bus: {len(statuses)} fact.node.status, {len(events)} fact.node.event")
        kinds = [e.payload.get("kind") for e in events]
        done = [l for l in lines if l.get("k") == "done"]
        states = [l["state"] for l in lines if l.get("k") == "link"]
        faces = [l for l in lines if l.get("k") == "face"]
        acks = [l for l in lines if l.get("k") == "config_ack"]
        ok = True
        ok &= check("live" in states, "hello → gw.hello: the client reached the live state", ",".join(states))
        ok &= check(bool(acks) and acks[0]["applied"], "node.config applied and acked by the client")
        ok &= check(bool(statuses), "fact.node.status is on the bus")
        if statuses:
            p = statuses[-1].payload
            ok &= check(p.get("node_id") == "pixel7" and p.get("battery", {}).get("pct") == 77,
                        "status carries node_id and the battery of the test snapshot",
                        f"node_id={p.get('node_id')} pct={p.get('battery', {}).get('pct')}")
            ok &= check(p.get("sensors_on") == {"mic": False, "camera": False, "sensors": False}, "sensors_on all false")
        ok &= check("app_started" in kinds, "fact.node.event app_started is on the bus", ",".join(map(str, kinds)))
        ok &= check(any(f.get("expression") == "thinking" and f.get("bus_id") == express_id for f in faces),
                    "the express published on the bus reached the client's face events")
        ok &= check(bool(done) and done[0]["pending"] == 0, "the client's outbox drained (cumulative acks arrived)",
                    f"pending={done[0]['pending'] if done else '?'}")
        await gw.stop()
        print("RESULT:", "PASS" if ok else "FAIL")
        return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
