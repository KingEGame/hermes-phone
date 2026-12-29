#!/usr/bin/env python3
"""Live check of the phone's sensors channel against a REAL Mate node gateway (MATE-A4 -> MATE-A4-GW), on a test port.

What runs for real:
  * the app's own NodeChannel and outbox over a real wss:// WebSocket (`live-node-sensors.ts`); the sensors are a script that
    offers one snapshot every 2.5 s to `channel.sendSensors` — the phone's own gate (link live, gw.hello.features.sensors >= 1,
    config.consent.sensors) decides whether it goes out;
  * a REAL gateway (src/outputs/node_gateway.py + node_sensors.py from the Mate repo, temp certificate, devices, config, state
    dir, bus DB; nothing under ~/.hermes or ~/mate-data).

The owner's consent is flipped in the gateway's config while the client runs: off at the start, on at 30 % of the run, off again
at 65 %. PASS means: with the consent off the phone sends nothing and the bus is empty; with the consent on the gateway pushes the
config and reconnects the node (close 1012), the new gw.hello lists features.sensors, `fact.sensor.node` reaches the bus with the
labels the script offered and nothing else, `state/node_sensors.json` is fresh, `picked_up` reaches the bus as `fact.node.event`;
with the consent off again the phone stops, the state file goes stale (consent_off), and the gateway had nothing to drop
(no consent_violation).

    MATE_REPO=/mnt/data/projects/Mate  /usr/bin/python3 apps/mobile/scripts/live-node-sensors.py
(/usr/bin/python3 is the interpreter of the gateway unit: websockets and PyYAML live there.)
"""
import asyncio
import hashlib
import json
import os
import pathlib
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
SECONDS = int(os.environ.get("LIVE_NODE_SECONDS", "20"))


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
        cfg = data / "config.yaml"

        def write_cfg(sensors_on: bool):
            cfg.write_text(yaml.safe_dump({"quiet_hours": "", "nodes": {"pixel7": {
                "enabled": True, "device_name": NAME, "face": {"enabled": True}, "notify": {"enabled": True},
                "mic": {"enabled": False, "consent_ref": ""},
                "camera": {"enabled": False, "consent_ref": ""},
                "sensors": {"enabled": sensors_on, "consent_ref": "#live" if sensors_on else ""}}}}))
        write_cfg(False)
        db = util.make_db_path(str(root))

        gw = ng.Gateway(host="127.0.0.1", port=0, tls_dir=str(tls), devices_path=str(devices),
                        config_path=str(cfg), state_path=str(data / "state" / "node_gateway.json"),
                        bus_factory=lambda: SqliteBus(db), tick_s=0.2, config_reload_s=0.3)
        await gw.start()
        url = f"wss://127.0.0.1:{gw.port}/v1/node"
        print(f"gateway up on test port {gw.port}")

        env = dict(os.environ, LIVE_NODE_URL=url, LIVE_NODE_TOKEN_FILE=str(token_file),
                   NODE_EXTRA_CA_CERTS=cert, LIVE_NODE_SECONDS=str(SECONDS))
        client = await asyncio.create_subprocess_exec(
            "node", "--import", "tsx", str(HERE / "live-node-sensors.ts"),
            cwd=str(HERE.parent), env=env, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)

        bus = SqliteBus(db)
        state_file = data / "state" / "node_sensors.json"
        await asyncio.sleep(SECONDS * 0.28)
        n_off_facts = len(bus.query("fact.sensor.node", limit=500))
        write_cfg(True)                                   # the owner says yes on the PC
        await asyncio.sleep(SECONDS * 0.37)
        n_on_facts = len(bus.query("fact.sensor.node", limit=500))
        on_state = json.loads(state_file.read_text()) if state_file.exists() else None
        write_cfg(False)                                  # and no again
        out, _ = await asyncio.wait_for(client.communicate(), timeout=SECONDS + 30)
        lines = [json.loads(l) for l in out.decode().splitlines() if l.startswith("{")]
        for l in [l for l in out.decode().splitlines() if not l.startswith("{")][:20]:
            print("  client(raw):", l[:200])

        sends = [i for i, l in enumerate(lines) if l.get("k") == "send"]
        links = [(i, l) for i, l in enumerate(lines) if l.get("k") == "link"]
        configs = [(i, l) for i, l in enumerate(lines) if l.get("k") == "config"]
        on_cfg = [i for i, l in configs if l["sensors"] is True]
        off_cfg_late = [i for i, l in configs if l["sensors"] is False and on_cfg and i > on_cfg[0]]
        lives = [(i, l) for i, l in links if l["state"] == "live"]
        facts = bus.query("fact.sensor.node", limit=500)
        node_events = bus.query("fact.node.event", limit=50)
        late = len(facts) - n_on_facts
        print(f"client: {len(sends)} send attempts, {sum(1 for i in sends if lines[i]['ok'])} went out; "
              f"bus: {len(facts)} fact.sensor.node")

        ok = True
        first_ok = next((i for i in sends if lines[i]["ok"]), None)
        ok &= check(n_off_facts == 0 and all(not lines[i]["ok"] for i in sends if first_ok is None or i < first_ok),
                    "consent off: the phone sends nothing and the bus is empty", f"{n_off_facts} facts before the flip")
        first_live = lives[0][1] if lives else None
        ok &= check(first_live is not None and "sensors" not in (first_live.get("features") or {}),
                    "gw.hello without the consent does not list features.sensors", json.dumps(first_live and first_live.get("features")))
        ok &= check(bool(on_cfg), "the gateway pushed config.consent.sensors = true (and the phone applied it)")
        reconnect = [l for i, l in lives if on_cfg and i > on_cfg[0] and (l.get("features") or {}).get("sensors") == 1]
        ok &= check(bool(reconnect), "consent on: the node reconnected (1012) and the new gw.hello lists features.sensors = 1",
                    json.dumps(reconnect[0].get("features") if reconnect else None))
        ok &= check(first_ok is not None and n_on_facts >= 2, "fact.sensor.node reached the bus after the reconnect",
                    f"{n_on_facts} facts in the on window")
        got = [e.payload for e in facts]
        ok &= check(bool(got) and all(set(p) <= {"motion", "light", "notif", "usage", "node_id", "received_ms", "node_ts_ms",
                                                 "stale_after_s", "link"} for p in got),
                    "the bus payload carries only the sensors' fields and the gateway's stamp")
        ok &= check(any(p.get("node_id") == "pixel7" and p.get("motion") == {"state": "still"}
                        and p.get("light") == {"bucket": "normal", "lux": 180}
                        and p.get("notif") == {"total": 7, "apps": [{"app": "Telegram", "n": 4}, {"app": "Gmail", "n": 3}]}
                        and p.get("usage", {}).get("window_min") == 60 for p in got),
                    "the labels and counts arrived intact (labels and numbers, nothing else)")
        ok &= check(on_state is not None and on_state.get("source") == "node.pixel7" and on_state.get("stale_after_s") == 180
                    and "reason" not in on_state, "state/node_sensors.json is fresh while the consent is on",
                    json.dumps(on_state)[:160] if on_state else "no file")
        ok &= check(any(e.payload.get("kind") == "picked_up" and e.payload.get("node_id") == "pixel7" for e in node_events),
                    "picked_up reached the bus as fact.node.event (no other field)",
                    json.dumps([e.payload for e in node_events if e.payload.get("kind") == "picked_up"][:1])[:160])
        ok &= check(bool(off_cfg_late), "consent off again: the phone applied config.consent.sensors = false")
        last_sends = [lines[i]["ok"] for i in sends if off_cfg_late and i > off_cfg_late[0]]
        ok &= check(not any(last_sends), "after the flip the phone's gate refuses to send", f"{len(last_sends)} attempts")
        ok &= check(late <= 1, "after the flip no further sensors fact reaches the bus", f"{late} after")
        stale = json.loads(state_file.read_text()) if state_file.exists() else {}
        ok &= check(stale.get("reason") == "consent_off" and stale.get("stale_after_s") == 1,
                    "state/node_sensors.json went stale with reason consent_off", json.dumps(stale)[:160])
        ok &= check(not [e for e in node_events if e.payload.get("kind") == "consent_violation"],
                    "no consent_violation: the phone stopped on its own, the gateway had nothing to drop")
        await gw.stop()
        print("RESULT:", "PASS" if ok else "FAIL")
        return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
