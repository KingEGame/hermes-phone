"""Integration test: audio attachments reach the gateway as TEXT, audio goes to the corpus.

Real adapter + real HTTP (multipart POST like the phone's share sheet), fake STT, throw-away corpus,
temp HERMES_HOME with a COPY of state.db. Nothing of the owner's is touched.

    <gateway venv python> voice_adapter_test.py
"""
import asyncio, os, shutil, sqlite3, ssl, struct, sys, tempfile, threading, wave
from pathlib import Path

TMP = Path(tempfile.mkdtemp(prefix="phone_voice_"))
os.environ["HERMES_HOME"] = str(TMP)          # before any hermes import
os.environ["PHONE_BRIDGE_CACHE_DIR"] = str(TMP / "cache")
os.environ["PHONE_BRIDGE_DB_PATH"] = str(TMP / "state.db")
os.environ["PHONE_BRIDGE_PROJECTS_PATH"] = str(TMP / "projects.json")
(TMP / "cache").mkdir()
src = sqlite3.connect("file:" + os.path.expanduser("~/.hermes/state.db") + "?mode=ro", uri=True)
dst = sqlite3.connect(TMP / "state.db"); src.backup(dst); src.close(); dst.close()

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.expanduser("~/.hermes/hermes-agent"))
sys.path.insert(0, os.path.dirname(HERE))      # this checkout's server/
sys.path.insert(0, HERE)                       # voice_test (stand-in corpus helper)
import aiohttp
from gateway.config import PlatformConfig
from gateway.platform_registry import PlatformEntry, platform_registry
from gateway.platforms.event import MessageType
from phone_bridge.adapter import PhoneBridgeAdapter, register
import phone_bridge.voice as pv
import voice_test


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


def wav_bytes(seconds=1.0):
    p = TMP / "src.wav"
    with wave.open(str(p), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(8000)
        w.writeframes(struct.pack("<h", 0) * int(8000 * seconds))
    return p.read_bytes()


async def post(http, base, H, chat, cmid, text=None, files=()):
    if not files:      # the phone sends JSON for text-only messages
        return await http.post(f"{base}/v1/chats/{chat}/messages", headers=H,
                               json={"text": text or "", "clientMessageId": cmid})
    form = aiohttp.FormData()
    form.add_field("clientMessageId", cmid)
    if text is not None:
        form.add_field("text", text)
    for name, data, mime in files:
        form.add_field("file", data, filename=name, content_type=mime)
    return await http.post(f"{base}/v1/chats/{chat}/messages", headers=H, data=form)


async def wait_for(events, n, timeout=8.0):
    for _ in range(int(timeout / 0.05)):
        if len(events) >= n:
            return True
        await asyncio.sleep(0.05)
    return False



def _free_port() -> int:
    """A port the kernel says is free now: fixed test ports clash with long-lived local tunnels."""
    import socket
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]

async def main():
    corpus = voice_test.make_corpus(TMP)
    port = int(os.environ.get("PB_TEST_PORT") or _free_port())
    ad = PhoneBridgeAdapter(PlatformConfig(enabled=True, extra={
        "notify": False, "port": port, "host": "127.0.0.1", "db_path": str(TMP / "state.db"),
        "devices_path": str(TMP / "devices.json"), "projects_path": str(TMP / "projects.json"),
        "voice_corpus": str(corpus)}))
    events = []

    async def fake_handle(ev):
        events.append(ev)
    ad.handle_message = fake_handle
    gate = threading.Event(); gate.set()
    calls = []

    def stt(path):
        calls.append(path)
        gate.wait(10)
        if stt.mode == "boom":
            raise RuntimeError("engine exploded")
        if stt.mode == "empty":
            return {"success": True, "transcript": ""}
        return {"success": True, "transcript": "включи свет на кухне"}
    stt.mode = "ok"
    ad._voice.stt = stt

    assert await ad.connect()
    vctx = ssl.create_default_context(cafile=str(ad._tls_dir / "root-ca.pem"))
    base = f"https://127.0.0.1:{port}"
    p = ad._devices.start_pair()
    archive = corpus / "data" / "phone-upload"
    try:
        async with aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=vctx)) as http:
            tok = (await (await http.post(f"{base}/v1/pair/complete", json={
                "code": p["code"], "pairId": p["pairId"], "deviceName": "t", "platform": "t", "appVersion": "t"})).json())["deviceToken"]
            H = {"Authorization": f"Bearer {tok}"}

            # 1. success: the session gets text, not audio
            r = await post(http, base, H, "chat-v1", "m1", files=[("memo.wav", wav_bytes(3), "audio/wav")])
            check("audio upload accepted (202)", r.status == 202, f"{r.status}")
            check("event reached the gateway", await wait_for(events, 1))
            ev = events[-1]
            check("TEXT, not AUDIO", ev.message_type == MessageType.TEXT, str(ev.message_type))
            check("text carries 🎙 + transcript", "🎙 включи свет на кухне" in ev.text, ev.text)
            check("caption line with duration and name", "(голосовое, 0:03, memo.wav)" in ev.text, ev.text)
            check("file is linked in the text", "saved at:" in ev.text and ".wav" in ev.text, ev.text)
            check("no audio/* media left for the gateway to transcribe twice",
                  not any(str(t).startswith("audio/") for t in ev.media_types) and ev.media_urls == [],
                  f"{ev.media_urls} {ev.media_types}")
            files = (ev.raw_message or {}).get("voiceFiles") or []
            check("voiceFiles points at the cached original", len(files) == 1 and Path(files[0]).is_file(), str(files))
            check("copy landed in the (temp) corpus", archive.is_dir() and len(list(archive.iterdir())) == 1)
            check("STT ran exactly once", len(calls) == 1, str(calls))

            # 2. a caption typed with the audio stays in front
            await post(http, base, H, "chat-v1", "m2", text="Вот запись:", files=[("b.wav", wav_bytes(), "audio/wav")])
            await wait_for(events, 2)
            check("caption kept before the transcript", events[-1].text.startswith("Вот запись:\n🎙 "), events[-1].text)

            # 3. STT blows up: stub text, file stays attached, message not lost, audio still archived
            stt.mode = "boom"
            before = len(list(archive.iterdir()))
            r = await post(http, base, H, "chat-v1", "m3", files=[("c.wav", wav_bytes(2), "audio/wav")])
            check("202 even when STT will fail", r.status == 202)
            await wait_for(events, 3)
            ev = events[-1]
            check("stub text instead of a transcript", "🎙 (не удалось расшифровать, файл приложен)" in ev.text, ev.text)
            check("file attached as before (AUDIO + audio/* media)",
                  ev.message_type == MessageType.AUDIO and len(ev.media_urls) == 1
                  and str(ev.media_types[0]).startswith("audio/"), f"{ev.message_type} {ev.media_types}")
            check("failed-STT audio still archived", len(list(archive.iterdir())) == before + 1)

            # 4. silence
            stt.mode = "empty"
            await post(http, base, H, "chat-v1", "m4", files=[("d.wav", wav_bytes(), "audio/wav")])
            await wait_for(events, 4)
            check("empty transcript → its own stub", "речь не распознана" in events[-1].text, events[-1].text)

            # 5. the POST must not wait for a slow recording
            stt.mode = "ok"; gate.clear()
            n = len(events)
            r = await asyncio.wait_for(post(http, base, H, "chat-v1", "m5", files=[("long.wav", wav_bytes(), "audio/wav")]), 3)
            await asyncio.sleep(0.4)
            check("202 returned while STT still running; nothing delivered yet", r.status == 202 and len(events) == n)
            gate.set()
            check("transcript delivered once STT finishes", await wait_for(events, n + 1))
            check("…as text", "🎙 включи свет" in events[-1].text)

            # 6. plain text and non-audio files behave exactly as before
            n = len(events)
            await post(http, base, H, "chat-v1", "m6", text="просто текст")
            await wait_for(events, n + 1)
            check("plain text untouched", events[-1].text == "просто текст" and events[-1].message_type == MessageType.TEXT,
                  repr(events[-1].text[:30]))
            n = len(events); calls.clear()
            await post(http, base, H, "chat-v1", "m7", text="лог", files=[("log.txt", b"hello", "text/plain")])
            await wait_for(events, n + 1)
            check("document upload does not touch STT",
                  not calls and events[-1].message_type == MessageType.DOCUMENT, str(events[-1].message_type))

            # 7. duplicate id is still deduped (before any STT work)
            n = len(events); calls.clear()
            d = await (await post(http, base, H, "chat-v1", "m1", files=[("memo.wav", wav_bytes(), "audio/wav")])).json()
            await asyncio.sleep(0.3)
            check("duplicate clientMessageId deduped, no second STT", d.get("duplicate") is True and not calls and len(events) == n)

            # 8. no STT engine at all (module missing in this environment): still a delivered message
            ad._voice.stt = None
            orig, pv.default_stt = pv.default_stt, (lambda: None)
            try:
                n = len(events)
                await post(http, base, H, "chat-v1", "m8", files=[("e.wav", wav_bytes(), "audio/wav")])
                await wait_for(events, n + 1)
                check("no STT engine → stub + file, message delivered",
                      "не удалось расшифровать" in events[-1].text and len(events[-1].media_urls) == 1)
            finally:
                pv.default_stt = orig
    finally:
        await ad.disconnect()
        shutil.rmtree(TMP, ignore_errors=True)
    print("\nALL PASSED" if not fails else f"\n{fails} FAILED")
    return 1 if fails else 0


sys.exit(asyncio.run(main()))
