#!/usr/bin/env python3
"""Live check of the phone's microphone pipeline against a REAL Mate node gateway (MP-N15 -> MP-N11), on a test port.

What runs for real:
  * the phone's own gate / chunker / frame builders (NodeAudioCore.kt, compiled and run on a JVM by
    scripts/kotlin-jvm-harness.sh; SileroOrt when a real clip + model are given, the RMS gate otherwise) turn a
    deterministic synthetic PCM stream into the exact `audio.*` JSON the phone puts on its node socket;
  * a REAL gateway (src/outputs/node_gateway.py from the Mate repo, temp certificate, devices, config, bus DB;
    nothing under ~/.hermes or ~/mate-data) receives those frames over wss:// from a protocol-1.1 node;
  * a fake `mate-voice-vad` serves the gateway's local Unix link and records what the gateway relays.

PASS means: gw.hello announces features.audio; the gateway accepted every frame (no `error`, no close); the link saw
hello -> seg_start (with the pre-roll) -> pcm records -> seg_end, the PCM it relayed is BYTE-IDENTICAL to what the
phone's frames carried (and to the source samples that the gate opened on); the heartbeat arrived and the state file
says `listening`; once the owner's consent is switched off in the config, a further audio.* frame is answered NOT_ENABLED.
No real voice is stored: the default stream is synthetic and deterministic.

    LIVE_NODE_AUDIO_RAW=/path/clip.raw LIVE_NODE_AUDIO_MODEL=/path/silero_vad.onnx   (optional: a real clip + the model)
    MATE_REPO=/mnt/data/projects/Mate  /usr/bin/python3 apps/mobile/scripts/live-node-audio.py
"""
import asyncio
import hashlib
import json
import math
import os
import pathlib
import random
import struct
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
from core import node_audio_link as L  # noqa: E402
from outputs import node_gateway as ng  # noqa: E402

HERE = pathlib.Path(__file__).resolve().parent
RATE = 16000
FRAME = 480          # samples per 30 ms
NAME = "Mate Pixel 7"


def check(ok, what, detail=""):
    print(("PASS  " if ok else "FAIL  ") + what + (f"  [{detail}]" if detail else ""))
    return ok


def synth_stream() -> bytes:
    """3 s of room noise, 2.4 s of voiced-like sound (three harmonics, a 4 Hz syllable envelope), 3 s of room noise."""
    rnd = random.Random(15)
    out = bytearray()

    def noise(sec):
        for _ in range(int(RATE * sec)):
            out.extend(struct.pack("<h", rnd.randint(-3, 3)))

    def voice(sec):
        for i in range(int(RATE * sec)):
            t = i / RATE
            env = 0.5 * (1 + math.sin(2 * math.pi * 4 * t - math.pi / 2))
            s = sum(a * math.sin(2 * math.pi * f * t) for f, a in ((140, 1.0), (280, 0.6), (420, 0.35), (1200, 0.2)))
            out.extend(struct.pack("<h", int(max(-32000, min(32000, s * env * 6000 + rnd.randint(-3, 3))))))

    noise(3.0)
    voice(2.4)
    noise(3.0)
    return bytes(out[: (len(out) // (FRAME * 2)) * FRAME * 2])


def phone_frames(raw_path: pathlib.Path, model: str) -> list:
    """What the phone would put on the socket for this clip, from the real Kotlin gate (t = 0 at the clip start)."""
    r = subprocess.run(["bash", str(HERE / "kotlin-jvm-harness.sh"), "frames", str(raw_path), model, "--t0", "0"],
                       capture_output=True, text=True, timeout=240)
    if r.returncode != 0:
        print(r.stderr[-2000:])
        raise SystemExit("the Kotlin harness failed")
    return [json.loads(l) for l in r.stdout.splitlines() if l.startswith("{")]


def due_ms(f) -> int:
    """When (clip time) the phone could first have sent this frame."""
    t = f["type"]
    if t == "audio.start":
        return f["t0_ms"]
    if t == "audio.chunk":
        return f["t_ms"] + f["frames"] * 30
    if t == "audio.end":
        return f["t_end_ms"]
    return f["t_ms"]


def shifted(f, delta):
    g = dict(f)
    for k in ("t0_ms", "t_ms", "t_end_ms"):
        if k in g:
            g[k] += delta
    return g


async def main() -> int:
    raw_env = os.environ.get("LIVE_NODE_AUDIO_RAW")
    model = os.environ.get("LIVE_NODE_AUDIO_MODEL", "rms")
    with tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR")) as tmp:
        root = pathlib.Path(tmp)
        raw_path = pathlib.Path(raw_env) if raw_env else root / "synthetic.raw"
        if not raw_env:
            raw_path.write_bytes(synth_stream())
        source = raw_path.read_bytes()
        print(f"stream: {len(source) // (FRAME * 2)} frames ({len(source) / (RATE * 2):.1f} s), gate = {model if model == 'rms' else 'silero'}")
        frames = phone_frames(raw_path, model)
        kinds = [f["type"] for f in frames]
        print("phone frames:", {k: kinds.count(k) for k in sorted(set(kinds))})

        ok = True
        ok &= check(kinds.count("audio.start") >= 1 and kinds.count("audio.end") == kinds.count("audio.start"),
                    "the phone's gate opened on the speech and closed it again", f"starts={kinds.count('audio.start')}")
        if "audio.start" not in kinds:
            print("RESULT: FAIL")
            return 1

        tls = root / "tls"
        cert, _ = fc.make_self_signed(str(tls))
        token = "live-" + uuid.uuid4().hex
        devices = root / "devices.json"
        devices.write_text(json.dumps({"devices": {"dev_live": {
            "name": NAME, "platform": "android", "appVersion": "0.0.0",
            "tokenHash": hashlib.sha256(token.encode()).hexdigest(),
            "createdAt": "2026-11-21T10:00:00+00:00", "lastSeen": None,
            "expiresAt": time.time() + 86400, "revoked": False}}}))
        data = root / "data"
        data.mkdir()
        cfg = data / "config.yaml"

        def write_cfg(mic_on: bool):
            cfg.write_text(yaml.safe_dump({"quiet_hours": "", "nodes": {"pixel7": {
                "enabled": True, "device_name": NAME, "face": {"enabled": True}, "notify": {"enabled": True},
                "mic": {"enabled": mic_on, "consent_ref": "#live" if mic_on else ""},
                "camera": {"enabled": False, "consent_ref": ""}, "sensors": {"enabled": False, "consent_ref": ""}}}}))
        write_cfg(True)
        db = util.make_db_path(str(root))

        sock_path = str(root / "vad.sock")
        records = []
        conns = {"n": 0}

        async def on_conn(reader, writer):
            conns["n"] += 1
            dec = L.RecordDecoder()
            while True:
                chunk = await reader.read(65536)
                if not chunk:
                    return
                for kind, body in dec.feed(chunk):
                    records.append((kind, L.parse(kind, body)))
                    if kind == L.HELLO:
                        writer.write(L.accept(True, ""))
        server = await asyncio.start_unix_server(on_conn, sock_path)

        gw = ng.Gateway(host="127.0.0.1", port=0, tls_dir=str(tls), devices_path=str(devices),
                        config_path=str(cfg), state_path=str(data / "state" / "node_gateway.json"),
                        bus_factory=lambda: SqliteBus(db), tick_s=0.2, config_reload_s=0.3, audio_link_path=sock_path)
        await gw.start()
        url = f"wss://127.0.0.1:{gw.port}/v1/node"
        print(f"gateway up on test port {gw.port}")

        node = fc.FakeNode(url, cert)
        await node.connect()
        gw_hello = await node.hello(token, capabilities=("face", "notify", "status", "mic"), clock_ms=int(time.time() * 1000))
        feats = gw_hello.get("features") or {}
        ok &= check(feats.get("audio", 0) >= 1, "gw.hello announces features.audio >= 1 (the phone may send audio.*)", json.dumps(feats))
        cfg_frame = await node.recv_type("node.config")
        ok &= check(bool(cfg_frame["config"]["consent"]["mic"]), "node.config pushes consent.mic = true", f"v{cfg_frame['config_version']}")
        ok &= check("audio" in cfg_frame["config"], "node.config carries the audio group the phone's schema validates")
        await node.send({"type": "node.config.ack", "config_version": cfg_frame["config_version"], "applied": True, "rejected": []})

        # replay in real time (the 11/s chunk rate is what the gateway's over-rate rule is built around)
        t_start = time.time()
        delta = int(t_start * 1000)
        sent = 0
        for f in frames:
            wait = t_start + due_ms(f) / 1000 - time.time()
            if wait > 0:
                await asyncio.sleep(wait)
            await node.send(shifted(f, delta))
            sent += 1
            await node.drain(0.0)
        print(f"sent {sent} frames in {time.time() - t_start:.1f} s")
        await asyncio.sleep(1.0)
        await node.drain(0.5)

        errors = [f for f in node.received if f.get("type") == "error"]
        ok &= check(not errors, "the gateway accepted every frame (no error frame)", json.dumps(errors[:2]))
        code = None
        try:
            await asyncio.wait_for(node.ws.ping(), 2)
        except Exception as e:  # noqa: BLE001
            code = type(e).__name__
        ok &= check(code is None, "the socket is still open", code or "")

        rk = [k for k, _ in records]
        ok &= check(L.HELLO in rk and rk.count(L.SEG_START) == kinds.count("audio.start") and rk.count(L.SEG_END) == kinds.count("audio.end"),
                    "the link saw hello, then one seg_start / seg_end per stream", f"{[L.KINDS[k] for k in rk[:6]]}…")
        first_start = next(b for k, b in records if k == L.SEG_START)
        ok &= check(first_start["preroll_ms"] >= 300, "the first segment carries the pre-roll the gate kept", f"{first_start['preroll_ms']} ms")
        ok &= check(first_start["aec"] is True and abs(first_start["skew_ms"]) < 5000, "seg_start: aec flag and a sane skew", f"skew={first_start['skew_ms']} ms")

        phone_pcm = b"".join(__import__("base64").b64decode(f["data"]) for f in frames if f["type"] == "audio.chunk")
        link_pcm = b"".join(b["data"] for k, b in records if k == L.PCM)
        ok &= check(phone_pcm == link_pcm and len(link_pcm) > 0, "the PCM the gateway relayed is byte-identical to the phone's chunks",
                    f"{len(link_pcm)} B = {len(link_pcm) // 960} frames")
        # and the chunks are slices of the clip: every 30 ms frame found in the source, in order
        fr = lambda b: [b[i:i + 960] for i in range(0, len(b), 960)]  # noqa: E731
        src_frames, pos, found = fr(source), 0, 0
        for f in fr(link_pcm):
            try:
                pos = src_frames.index(f, pos) + 1
                found += 1
            except ValueError:
                break
        ok &= check(found == len(link_pcm) // 960, "every relayed frame is a frame of the source, in order (nothing altered, nothing reordered)",
                    f"{found}/{len(link_pcm) // 960}")
        ok &= check(len(link_pcm) < len(source) * 0.8, "the gate saved bandwidth: silence did not travel",
                    f"{len(link_pcm)} of {len(source)} B")
        ok &= check(L.HB in rk, "audio.hb reached the link", f"{rk.count(L.HB)} heartbeats")

        state_file = data / "state" / "node_audio.json"
        if state_file.exists():
            st = json.loads(state_file.read_text())
            print("  node_audio.json:", json.dumps(st)[:240])
            ok &= check(json.dumps(st).find("listening") >= 0, "node_audio.json says the microphone is listening")
        else:
            ok &= check(False, "node_audio.json exists", str(state_file))

        # consent off at the PC: the next audio.* frame is refused, the phone must not be able to talk its way in
        write_cfg(False)
        await asyncio.sleep(1.5)
        await node.drain(0.8)
        await node.send(shifted(fc.audio_hb_frame(), 0))
        await node.send(fc.audio_start_frame("a-after-consent"))
        later = await node.drain(1.0)
        refused = [f for f in node.received if f.get("type") == "error"]
        ctl = [f for f in node.received if f.get("type") == "audio.ctl"]
        ok &= check(bool(refused) or bool(ctl), "with the consent switched off the gateway answers audio.* with an error / audio.ctl pause",
                    json.dumps((refused or ctl)[:1])[:160])
        await node.close()
        await gw.stop()
        server.close()
        print("RESULT:", "PASS" if ok else "FAIL")
        return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
