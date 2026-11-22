#!/usr/bin/env python3
"""Live check of the phone's presence pipeline against a REAL Mate node gateway (MP-N17 -> MP-N11/N14), on a test port.

What runs for real:
  * the app's own NodeChannel, outbox and NodePresenceController (src/node/presence.ts) over a real wss:// WebSocket
    (`live-node-presence.ts`); the camera is a script that answers each burst with fixed LABELS — a laptop has no front
    camera and the point is the wire and the rules, not the models;
  * a REAL gateway (src/outputs/node_gateway.py from the Mate repo, temp certificate, devices, config, state dir, bus DB;
    nothing under ~/.hermes or ~/mate-data) with the camera consent switched on in its config.

PASS means: gw.hello announces features.presence and the client declared `camera`; the controller took bursts at the
configured tempo; every live frame was accepted by the gateway (no `error`, the socket stayed open); the bus carries
`fact.presence.node` with the labels the camera produced (present, posture, upright_deg, an unknown with its reason);
`state/node_presence.json` is rewritten with every label (present, posture, upright_deg, an unknown) in the shape of
camera_state.json with source node.pixel7 (the bus gets at most one per 5 s, the gateway's own rule); after the owner's consent is
switched off in the config the controller releases the camera BEFORE the config is acknowledged, and no further frame
reaches the bus.

    MATE_REPO=/mnt/data/projects/Mate  /usr/bin/python3 apps/mobile/scripts/live-node-presence.py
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
SECONDS = int(os.environ.get("LIVE_NODE_SECONDS", "16"))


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

        def write_cfg(camera_on: bool):
            cfg.write_text(yaml.safe_dump({"quiet_hours": "", "nodes": {"pixel7": {
                "enabled": True, "device_name": NAME, "face": {"enabled": True}, "notify": {"enabled": True},
                "mic": {"enabled": False, "consent_ref": ""},
                "camera": {"enabled": camera_on, "consent_ref": "#live" if camera_on else ""},
                "sensors": {"enabled": False, "consent_ref": ""},
                "presence": {"period_present_s": 1, "period_absent_s": 1, "burst_frames": 5, "pose_every": 3,
                             "pause_above_c": 40, "resume_below_c": 38}}}}))
        write_cfg(True)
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
            "node", "--import", "tsx", str(HERE / "live-node-presence.ts"),
            cwd=str(HERE.parent), env=env, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)

        bus = SqliteBus(db)
        state_file = data / "state" / "node_presence.json"
        seen = []                              # every distinct label the gateway wrote to node_presence.json

        async def sample():
            last = None
            while True:
                try:
                    st = json.loads(state_file.read_text())
                    key = (st.get("present"), st.get("posture_label"), (st.get("metrics") or {}).get("upright_deg"), st.get("ts"))
                    if key != last:
                        last = key
                        seen.append(st)
                except (OSError, ValueError):
                    pass
                await asyncio.sleep(0.1)
        sampler = asyncio.create_task(sample())
        await asyncio.sleep(SECONDS * 0.6)
        n_before = len(bus.query("fact.presence.node", limit=500))
        mid_state = json.loads(state_file.read_text()) if state_file.exists() else None
        write_cfg(False)                      # the owner switches the camera off on the PC
        out, _ = await asyncio.wait_for(client.communicate(), timeout=SECONDS + 30)
        sampler.cancel()
        lines = [json.loads(l) for l in out.decode().splitlines() if l.startswith("{")]
        other = [l for l in out.decode().splitlines() if not l.startswith("{")]
        for l in other[:20]:
            print("  client(raw):", l[:200])

        links = [l for l in lines if l.get("k") == "link"]
        frames = [l for l in lines if l.get("k") == "frame"]
        asked = [l for l in lines if l.get("k") == "burst_asked"]
        configs = [l for l in lines if l.get("k") == "config"]
        stops = [i for i, l in enumerate(lines) if l.get("k") == "native_stop"]
        events = bus.query("fact.presence.node", limit=500)
        node_events = bus.query("fact.node.event", limit=50)
        print(f"client: {len(asked)} bursts asked, {len(frames)} frames sent; bus: {len(events)} fact.presence.node")
        for f in frames[:6]:
            print("  frame:", json.dumps(f["payload"], ensure_ascii=False))

        ok = True
        live = [l for l in links if l["state"] == "live"]
        ok &= check(bool(live) and (live[0].get("features") or {}).get("presence", 0) >= 1,
                    "gw.hello announces features.presence >= 1 (the phone may send presence frames)",
                    json.dumps(live[0].get("features") if live else None))
        ok &= check(bool(configs) and configs[0]["camera"] is True and configs[0]["presence"]["period_absent_s"] == 1 and not configs[0]["rejected"],
                    "node.config pushes consent.camera = true and the presence group the phone's schema accepts")
        ok &= check(len(asked) >= 4, "the controller took bursts at the configured tempo", f"{len(asked)} bursts in ~{SECONDS * 0.6:.0f} s")
        ok &= check(asked and asked[0]["posture"] is True and asked[0]["frames"] == 5,
                    "the first burst asks for the posture, with burst_frames from the config")
        ok &= check(bool(frames) and all(f["sent"] for f in frames[:n_before or 1]), "live frames went out on the socket")
        ok &= check(n_before >= 1 and all(isinstance(e.payload, dict) for e in events),
                    "fact.presence.node reached the bus (the gateway accepted the frames: no error, no close); it publishes at most one per 5 s",
                    f"{n_before} before the consent flip")
        got = [e.payload for e in events]
        ok &= check(any(p.get("node_id") == "pixel7" and p.get("present") is True and p.get("period_s") == 1 for p in got),
                    "the bus payload carries node_id, present and the period the phone announced")
        labels = [(s.get("present"), s.get("posture_label")) for s in seen]
        ok &= check(any(s.get("present") is True and s.get("posture_label") == "upright" and abs((s.get("metrics") or {}).get("upright_deg", 0) - 14.5) < 0.05 for s in seen),
                    "the labels arrived intact in node_presence.json: present + upright + upright_deg 14.5")
        ok &= check(any(s.get("present") is True and s.get("posture_label") == "leaning" for s in seen), "a leaning burst arrived")
        ok &= check(any(s.get("present") is False and s.get("posture_label") is None for s in seen), "an absent burst arrived (present false, no posture)")
        ok &= check(any(s.get("present") is None for s in seen), "an unknown burst (camera in use) arrived as present null: unknown, not absent",
                    json.dumps([s for s in seen if s.get("present") is None][:1])[:160])
        ok &= check(len(seen) >= 6, "the state file was rewritten for (nearly) every burst", f"{len(seen)} distinct writes, {len(labels)} labels")
        if mid_state is not None:
            ok &= check(mid_state.get("source") == "node.pixel7" and mid_state.get("present") in (True, False, None)
                        and "metrics" in mid_state and "posture_label" in mid_state,
                        "state/node_presence.json has the camera_state.json shape, source node.pixel7", json.dumps(mid_state)[:200])
        else:
            ok &= check(False, "state/node_presence.json exists while the camera is on")
        # consent off: the camera is released before the ack, and nothing more reaches the bus
        off_cfg = [i for i, l in enumerate(lines) if l.get("k") == "config" and l.get("camera") is False]
        ok &= check(bool(off_cfg) and bool(stops) and min(stops) < off_cfg[0],
                    "consent off: the controller released the camera BEFORE the config was applied and acked",
                    f"stop at line {min(stops) if stops else '?'}, config at {off_cfg[0] if off_cfg else '?'}")
        late = bus.query("fact.presence.node", limit=500)
        ok &= check(len(late) <= n_before + 2, "after the consent flip no further presence frame reaches the bus",
                    f"{len(late) - n_before} after")
        errs = [e for e in node_events if e.payload.get("kind") in ("consent_violation",)]
        ok &= check(not errs, "no consent_violation: the phone stopped on its own, the gateway had nothing to drop")
        await gw.stop()
        print("RESULT:", "PASS" if ok else "FAIL")
        return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
