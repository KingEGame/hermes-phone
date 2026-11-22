#!/usr/bin/env python3
"""Live check of the phone's SPEAKER pipeline against a REAL Mate node gateway (MP-N16 <-> MP-N11), on a test port.

What runs for real:
  * the phone's own speaker engine (SpeakerFrames + SpeakerEngine in NodeSpeakerCore.kt, compiled and run on a JVM by
    scripts/kotlin-jvm-speaker.sh) with a SIMULATED speaker: a head that advances with the real clock (24 frames/ms,
    40 ms output latency) and hashes every byte it is given;
  * a REAL gateway (src/outputs/node_gateway.py + node_audio.py from the Mate repo; temp certificate, devices, config, bus
    DB; nothing under ~/.hermes or ~/mate-data) that turns `cmd.node.speak` into tts.begin/chunk/end over wss://.
The wire between them is this script: every gateway text frame goes to the engine EXACTLY as the gateway wrote it
(unparsed, like the module's onMessage), every `tts.state` the engine prints goes back to the gateway as a node frame.

PASS means: two sentences play in order, gapless, and the bytes the speaker received are exactly the PC's PCM; the gateway
published fact.node.tts started/done for each with a `started` time between the publish and the end of the first sentence;
played_ms matches the audio; a barge-in (`cmd.tts.stop`) stops a third sentence mid-way: the speaker got a small part of
it, the gateway got `stopped` with played_ms well short of the sentence, and nothing of the sentence's text or path is on the
engine's output.   MATE_REPO=/mnt/data/projects/Mate  /usr/bin/python3 apps/mobile/scripts/live-node-speaker.py
"""
import asyncio
import hashlib
import json
import math
import os
import pathlib
import struct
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
RATE = 24000


def check(ok, what, detail=""):
    print(("PASS  " if ok else "FAIL  ") + what + (f"  [{detail}]" if detail else ""))
    return ok


def tone(samples: int, hz: float) -> bytes:
    return b"".join(struct.pack("<h", int(9000 * math.sin(2 * math.pi * hz * i / RATE))) for i in range(samples))


def envelope(n: int):
    return [round(0.5 + 0.4 * math.sin(i / 2), 3) for i in range(n)]


class Phone:
    """The Kotlin speaker engine as a subprocess, wired to one FakeNode."""

    def __init__(self, node):
        self.node = node
        self.proc = None
        self.js = []                 # `#js ...` lines: what JS would hear
        self.sent = []               # tts.state frames the engine produced
        self.tasks = []

    async def start(self):
        self.proc = await asyncio.create_subprocess_exec(
            "bash", str(HERE / "kotlin-jvm-speaker.sh"), stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, limit=1 << 22)
        first = await asyncio.wait_for(self.proc.stdout.readline(), 240)
        if b"#js ready" not in first:
            raise SystemExit("the Kotlin speaker harness did not start: " + first.decode()[:300])
        self.tasks = [asyncio.create_task(self._from_gateway()), asyncio.create_task(self._from_engine())]

    async def _from_gateway(self):
        try:
            while True:
                raw = await self.node.ws.recv()
                frame = json.loads(raw)
                self.node.received.append(frame)
                if str(frame.get("type", "")).startswith("tts."):
                    self.proc.stdin.write(raw.encode("utf-8") + b"\n")
                    await self.proc.stdin.drain()
        except Exception:  # noqa: BLE001
            return

    async def _from_engine(self):
        while True:
            line = await self.proc.stdout.readline()
            if not line:
                return
            text = line.decode().rstrip("\n")
            if text.startswith("{"):
                self.sent.append(json.loads(text))
                await self.node.send(text)
            elif text.startswith("#js"):
                self.js.append(text)

    async def command(self, text):
        self.proc.stdin.write(text.encode() + b"\n")
        await self.proc.stdin.drain()

    async def report(self):
        n = len(self.js)
        await self.command("#report")
        for _ in range(100):
            await asyncio.sleep(0.05)
            for line in self.js[n:]:
                if line.startswith("#js sink "):
                    return dict(p.split("=", 1) for p in line[9:].split())
        raise SystemExit("no #report answer")

    async def stop(self):
        for t in self.tasks:
            t.cancel()
        try:
            await self.command("#quit")
            await asyncio.wait_for(self.proc.wait(), 10)
        except Exception:  # noqa: BLE001
            self.proc.kill()


async def until(fn, what, timeout=15.0):
    end = time.time() + timeout
    while time.time() < end:
        v = fn()
        if v:
            return v
        await asyncio.sleep(0.05)
    raise SystemExit(f"timeout: {what}")


async def main() -> int:
    ok = True
    with tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR")) as tmp:
        root = pathlib.Path(tmp)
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
        (data / "pet" / "speak").mkdir(parents=True)
        cfg = data / "config.yaml"
        cfg.write_text(yaml.safe_dump({"quiet_hours": "", "nodes": {"pixel7": {
            "enabled": True, "device_name": NAME, "face": {"enabled": True}, "notify": {"enabled": True},
            "mic": {"enabled": False, "consent_ref": ""}, "camera": {"enabled": False, "consent_ref": ""},
            "sensors": {"enabled": False, "consent_ref": ""}, "speaker": {"enabled": True}}}}))
        db = util.make_db_path(str(root))
        gw = ng.Gateway(host="127.0.0.1", port=0, tls_dir=str(tls), devices_path=str(devices), config_path=str(cfg),
                        state_path=str(data / "state" / "node_gateway.json"), bus_factory=lambda: SqliteBus(db),
                        tick_s=0.2, config_reload_s=0.3, fast_poll_interval=0.02)
        await gw.start()
        bus = SqliteBus(db)
        print(f"gateway up on test port {gw.port}")

        node = fc.FakeNode(f"wss://127.0.0.1:{gw.port}/v1/node", cert)
        await node.connect()
        gw_hello = await node.hello(token, capabilities=("face", "notify", "status", "speaker"), clock_ms=int(time.time() * 1000))
        print("gw.hello features:", json.dumps(gw_hello.get("features")))
        cfg_frame = await node.recv_type("node.config")
        await node.send({"type": "node.config.ack", "config_version": cfg_frame["config_version"], "applied": True, "rejected": []})

        phone = Phone(node)
        await phone.start()
        print("the Kotlin speaker engine is running")

        def facts(corr):
            return [e.payload for e in bus.query("fact.node.tts", limit=1000) if e.payload.get("correlation_id") == corr]

        def publish_speak(corr, seq, pcm):
            utt = f"{corr}.{seq}"
            path = data / "pet" / "speak" / f"{utt}.s16"
            path.write_bytes(pcm)
            bus.publish("cmd.node.speak", {
                "correlation_id": corr, "seq": seq, "utt": utt, "pcm_path": str(path), "rate": RATE,
                "samples": len(pcm) // 2, "text": "Секретная фраза номер %d." % seq, "envelope": envelope(12)}, source="live")
            return utt

        # ── 1. two sentences, in order, gapless ──────────────────────────────────────────────
        corr = "a" * 32
        pcm0, pcm1 = tone(36000, 440.0), tone(24000, 660.0)       # 1.5 s + 1.0 s
        t_pub = int(time.time() * 1000)
        utt0 = publish_speak(corr, 0, pcm0)
        utt1 = publish_speak(corr, 1, pcm1)
        await until(lambda: len([f for f in facts(corr) if f["state"] == "done"]) == 2, "both sentences done", 20)
        t_done = int(time.time() * 1000)
        fs = facts(corr)
        started = {f["utt"]: f for f in fs if f["state"] == "started"}
        done = {f["utt"]: f for f in fs if f["state"] == "done"}
        ok &= check(set(started) == {utt0, utt1} and set(done) == {utt0, utt1}, "the gateway published started and done for both sentences")
        s0 = started[utt0]["node_ts_ms"]
        ok &= check(t_pub <= s0 <= t_pub + 3000, "started = the first audible sample, within 3 s of the publish (the PC's breaker window)", f"{s0 - t_pub} ms")
        gap = started[utt1]["node_ts_ms"] - s0
        ok &= check(1300 <= gap <= 2000, "the second sentence starts when the first has been heard, gapless", f"+{gap} ms")
        ok &= check(abs(done[utt0]["played_ms"] - 1500) <= 150 and abs(done[utt1]["played_ms"] - 1000) <= 150, "played_ms matches the audio",
                    f"{done[utt0]['played_ms']} / {done[utt1]['played_ms']} ms")
        ok &= check(t_done - t_pub >= 2400, "the audio really took its time (real-time head, not instant)", f"{t_done - t_pub} ms")
        rep = await phone.report()
        want = hashlib.sha256(pcm0 + pcm1).hexdigest()
        ok &= check(rep["sha"] == want and int(rep["bytes"]) == len(pcm0) + len(pcm1), "the speaker received exactly the PC's PCM, in order",
                    f"{rep['bytes']} B")
        ok &= check(any("route enter" in l for l in phone.js), "the communication route was entered for the reply")
        ok &= check(not any("route leave" in l for l in phone.js), "...and is kept through the 3 s tail, so gapless replies do not flap the audio mode")
        await asyncio.sleep(3.4)
        ok &= check(any("route leave" in l for l in phone.js) and any("active false" in l for l in phone.js), "...then left once the reply is over")
        base_bytes = 0   # the speaker was released with the route: the next reply gets a fresh one, its counters start at zero

        # ── 2. barge-in: duck at once, the PC's tts.stop flushes ─────────────────────────────
        corr2 = "b" * 32
        n_js = len(phone.js)
        pcm2 = tone(96000, 330.0)                                   # 4 s
        publish_speak(corr2, 0, pcm2)
        await until(lambda: [f for f in facts(corr2) if f["state"] == "started"], "third sentence started", 15)
        await asyncio.sleep(0.7)
        await phone.command("#duck")
        await asyncio.sleep(0.15)
        t_stop = time.time()
        bus.publish("cmd.tts.stop", {"reason": "barge_in", "correlation_id": corr2}, source="live")
        ended = await until(lambda: [f for f in facts(corr2) if f["state"] in ("stopped", "done", "failed")], "third sentence ended", 10)
        lat = time.time() - t_stop
        ok &= check(ended[0]["state"] == "stopped", "the barge-in stops the sentence (stopped, not done / failed)", ended[0]["state"] + " " + ended[0]["reason"])
        ok &= check(0 < ended[0]["played_ms"] < 2200, "played_ms is what was heard, far short of the 4 s sentence", f"{ended[0]['played_ms']} ms")
        ok &= check(lat < 1.0, "tts.stop on the PC -> stopped on the PC within a second", f"{lat * 1000:.0f} ms")
        rep2 = await phone.report()
        fed = int(rep2["bytes"]) - base_bytes
        ok &= check(int(rep2["flushes"]) >= 1 and fed < len(pcm2) // 2, "the speaker was flushed and never got the rest of the sentence (fed ahead only a little)",
                    f"{fed} of {len(pcm2)} B, flushes={rep2['flushes']}")
        mine = phone.js[n_js:]
        ok &= check(any(l.startswith("#js duck true") for l in mine), "the barge-in duck reached JS (the face/indicator layer)")
        ok &= check(any(l.startswith("#js ended") and "state=stopped" in l for l in mine), "JS heard `ended stopped` (the mouth closes)")

        # ── 3. privacy: nothing of the sentence's text or path left the engine ─────────────────
        everything = json.dumps(phone.sent, ensure_ascii=False) + "\n".join(phone.js)
        ok &= check("Секретная" not in everything and "pet/speak" not in everything and str(data) not in everything,
                    "neither the sentence text nor a path appears on anything the engine printed")
        errors = [f for f in node.received if f.get("type") == "error"]
        ok &= check(not errors, "the gateway sent no error frame", json.dumps(errors[:2]))

        await phone.stop()
        await node.close()
        await gw.stop()
        print("RESULT:", "PASS" if ok else "FAIL")
        return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
