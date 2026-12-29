"""Unit tests for the agent's phone tools (no gateway, no network): arguments, the hub on a FAKE socket, the runtime
file and tool registration. Run: python3 -m unittest phone_tools_test   (from server/phone_bridge)"""
import asyncio
import json
import os
import stat
import tempfile
import unittest
from pathlib import Path

import phone_tools as pt


class FakeWs:
    """A phone's socket: records what the server sent."""

    def __init__(self, fail=False):
        self.sent = []
        self.fail = fail

    async def send_str(self, raw):
        if self.fail:
            raise ConnectionError("closed")
        self.sent.append(json.loads(raw))


class FakeClient:
    def __init__(self, device="dev1", tools=pt.TOOLS, at=1.0, ws=None):
        self.ws = ws or FakeWs()
        self.device_id = device
        self.phone_tools = set(tools)
        self.phone_tools_at = at


def run(coro):
    return asyncio.run(coro)


async def settle():
    for _ in range(5):
        await asyncio.sleep(0)


class ArgsTests(unittest.TestCase):
    def test_notify(self):
        self.assertEqual(pt.normalize("notify", {"text": " hi "}), {"title": "Hermes", "text": "hi", "urgent": False})
        with self.assertRaises(pt.ToolArgError):
            pt.normalize("notify", {})
        with self.assertRaises(pt.ToolArgError):
            pt.normalize("notify", {"text": "x" * 1001})

    def test_ask_options_and_free_text(self):
        a = pt.normalize("ask", {"question": "Ok?", "options": ["Да", "Нет", "Да"]})
        self.assertEqual(a["options"], ["Да", "Нет"])
        self.assertFalse(a["freeText"])
        self.assertTrue(pt.normalize("ask", {"question": "Name?"})["freeText"])
        for bad in ({"question": "q", "options": "yes"}, {"question": "q", "options": [""]},
                    {"question": "q", "options": [str(i) for i in range(7)]},
                    {"question": "q", "timeout_s": 5}, {"question": "q", "timeout_s": True}):
            with self.assertRaises(pt.ToolArgError, msg=bad):
                pt.normalize("ask", bad)

    def test_timer_units(self):
        self.assertEqual(pt.normalize("timer", {"minutes": 10})["seconds"], 600)
        self.assertEqual(pt.normalize("timer", {"minutes": 1, "seconds": 5})["seconds"], 65)
        self.assertEqual(pt.normalize("timer", {"seconds": 30, "label": "tea"}), {"seconds": 30, "label": "tea"})
        for bad in ({}, {"seconds": 0}, {"minutes": 24 * 60 + 1}, {"seconds": "5"}, {"seconds": float("nan")}):
            with self.assertRaises(pt.ToolArgError, msg=bad):
                pt.normalize("timer", bad)

    def test_open_url_only_http(self):
        self.assertEqual(pt.normalize("open_url", {"url": "https://example.org/a?b=1"})["url"], "https://example.org/a?b=1")
        for bad in ("javascript:alert(1)", "file:///etc/passwd", "intent://x#Intent;end", "tel:112", "https://", "example.org"):
            with self.assertRaises(pt.ToolArgError, msg=bad):
                pt.normalize("open_url", {"url": bad})

    def test_speak_language(self):
        self.assertEqual(pt.normalize("speak", {"text": "привет", "language": "ru-RU"})["language"], "ru-RU")
        with self.assertRaises(pt.ToolArgError):
            pt.normalize("speak", {"text": "x", "language": "ru RU; rm"})

    def test_alarm_time_forms(self):
        self.assertEqual(pt.normalize("alarm", {"time": "07:30", "label": "gym"}), {"hour": 7, "minute": 30, "label": "gym"})
        self.assertEqual(pt.normalize("alarm", {"time": "7:05"})["hour"], 7)
        self.assertEqual(pt.normalize("alarm", {"hour": 23, "minute": 59}), {"hour": 23, "minute": 59, "label": ""})
        self.assertEqual(pt.normalize("alarm", {"hour": 6}), {"hour": 6, "minute": 0, "label": ""})
        for bad in ({}, {"time": "24:00"}, {"time": "07:60"}, {"time": "7"}, {"time": "07:5"}, {"time": "ab:cd"},
                    {"time": 730}, {"hour": 7.5}, {"hour": True}, {"hour": 25}, {"hour": 7, "minute": -1},
                    {"time": "07:30", "label": "x" * 61}):
            with self.assertRaises(pt.ToolArgError, msg=bad):
                pt.normalize("alarm", bad)

    def test_event_becomes_epoch_milliseconds(self):
        e = pt.normalize("event", {"title": "Врач", "start": "2026-12-01T15:30:00+00:00", "end": "2026-12-01T16:15:00Z",
                                   "location": "Клиника", "description": "взять полис"})
        self.assertEqual(e["startMs"], 1796139000000)
        self.assertEqual(e["endMs"] - e["startMs"], 45 * 60_000)
        self.assertEqual((e["title"], e["location"], e["description"]), ("Врач", "Клиника", "взять полис"))
        d = pt.normalize("event", {"title": "x", "start": "2026-12-01T15:30:00+00:00"})
        self.assertEqual(d["endMs"] - d["startMs"], 60 * 60_000, "one hour by default")
        d = pt.normalize("event", {"title": "x", "start": "2026-12-01T15:30:00+00:00", "duration_minutes": 90})
        self.assertEqual(d["endMs"] - d["startMs"], 90 * 60_000)
        naive = pt.normalize("event", {"title": "x", "start": "2026-12-01T15:30"})
        self.assertEqual(naive["startMs"], int(__import__("datetime").datetime(2026, 12, 1, 15, 30).timestamp() * 1000),
                         "a time without a zone is this PC's local time")

    def test_event_refuses_nonsense(self):
        ok = {"title": "x", "start": "2026-12-01T15:30:00+00:00"}
        for bad in ({}, {"title": "x"}, {"start": ok["start"]}, {**ok, "title": "  "}, {**ok, "title": "x" * 121},
                    {**ok, "start": "tomorrow"}, {**ok, "start": 1796139000}, {**ok, "start": "1999-12-31T23:00:00Z"},
                    {**ok, "end": "2026-12-01T15:30:00+00:00"}, {**ok, "end": "2026-12-01T14:00:00+00:00"},
                    {**ok, "end": "2026-12-01T16:00:00+00:00", "duration_minutes": 30},
                    {**ok, "duration_minutes": 0}, {**ok, "duration_minutes": 1441}, {**ok, "duration_minutes": "5"},
                    {**ok, "location": "x" * 201}, {**ok, "description": "x" * 501}):
            with self.assertRaises(pt.ToolArgError, msg=bad):
                pt.normalize("event", bad)

    def test_location_reason_optional(self):
        self.assertEqual(pt.normalize("location", None), {"reason": ""})
        with self.assertRaises(pt.ToolArgError):
            pt.normalize("location", {"reason": "x" * 121})

    def test_unknown_tool_and_non_object(self):
        with self.assertRaises(pt.ToolArgError):
            pt.normalize("snapshot", {})
        with self.assertRaises(pt.ToolArgError):
            pt.normalize("notify", ["text"])

    def test_timeouts(self):
        self.assertEqual(pt.timeout_for("ask", {"timeoutS": 120}), 125.0)
        self.assertEqual(pt.timeout_for("notify", {}), 10.0)


class HubTests(unittest.TestCase):
    def hub(self, *clients, ack=0.2):
        return pt.PhoneToolHub(lambda: list(clients), ack_timeout=ack)

    def test_offline_when_no_phone_advertises_the_tool(self):
        async def go():
            only_notify = FakeClient(tools=["notify"])
            hub = self.hub(only_notify)
            self.assertEqual((await hub.call("timer", {"seconds": 5}))["status"], "offline")
            self.assertEqual((await self.hub().call("notify", {"text": "x"}))["status"], "offline")
            self.assertEqual(only_notify.ws.sent, [], "nothing is sent to a phone that cannot do it")
        run(go())

    def test_invalid_args_are_answered_without_a_phone(self):
        res = run(self.hub().call("timer", {}))
        self.assertEqual((res["ok"], res["status"]), (False, "invalid"))

    def test_done_round_trip(self):
        async def go():
            c = FakeClient()
            hub = self.hub(c)
            task = asyncio.create_task(hub.call("location", {"reason": "weather"}))
            await settle()
            cmd = c.ws.sent[0]
            self.assertEqual((cmd["type"], cmd["tool"], cmd["args"]), ("phone.cmd", "location", {"reason": "weather"}))
            self.assertEqual(cmd["ttlMs"], 90_000)
            self.assertTrue(hub.on_frame(c, {"type": "phone.ack", "id": cmd["id"]}))
            hub.on_frame(c, {"type": "phone.result", "id": cmd["id"], "ok": True, "status": "done",
                             "result": {"latitude": 1.5, "longitude": 2.5}})
            res = await task
            self.assertEqual(res, {"ok": True, "status": "done", "latitude": 1.5, "longitude": 2.5})
            self.assertEqual(hub.pending(), 0)
        run(go())

    def test_denied_is_not_ok(self):
        async def go():
            c = FakeClient()
            hub = self.hub(c)
            task = asyncio.create_task(hub.call("location", {}))
            await settle()
            hub.on_frame(c, {"type": "phone.result", "id": c.ws.sent[0]["id"], "ok": False, "status": "denied",
                             "error": "owner said no"})
            res = await task
            self.assertEqual((res["ok"], res["status"], res["error"]), (False, "denied", "owner said no"))
        run(go())

    def test_ok_flag_cannot_turn_a_denial_into_success(self):
        res = pt.PhoneToolHub._read_result({"ok": True, "status": "denied"})
        self.assertFalse(res["ok"])
        self.assertEqual(pt.PhoneToolHub._read_result({"ok": True, "status": "weird"})["status"], "done")
        self.assertEqual(pt.PhoneToolHub._read_result({"ok": False, "status": "weird"})["status"], "failed")

    def test_no_ack_is_a_fast_unreachable(self):
        async def go():
            c = FakeClient()
            hub = self.hub(c, ack=0.05)
            res = await asyncio.wait_for(hub.call("notify", {"text": "hi"}), 2)
            self.assertEqual(res["status"], "unreachable")
            self.assertEqual(hub.pending(), 0)
        run(go())

    def test_acked_but_never_answered_times_out(self):
        async def go():
            c = FakeClient()
            hub = self.hub(c)
            orig = pt._SPECS["notify"]
            pt._SPECS["notify"] = (orig[0], 0.3)
            try:
                task = asyncio.create_task(hub.call("notify", {"text": "hi"}))
                await settle()
                hub.on_frame(c, {"type": "phone.ack", "id": c.ws.sent[0]["id"]})
                res = await asyncio.wait_for(task, 3)
            finally:
                pt._SPECS["notify"] = orig
            self.assertEqual(res["status"], "timeout")
            self.assertEqual(hub.pending(), 0)
        run(go())

    def test_a_result_from_another_device_is_ignored(self):
        async def go():
            a, b = FakeClient("a", at=2.0), FakeClient("b", at=1.0)
            hub = self.hub(a, b)
            task = asyncio.create_task(hub.call("notify", {"text": "hi"}))
            await settle()
            cmd = a.ws.sent[0]                      # the newest phone got it
            self.assertEqual(b.ws.sent, [])
            hub.on_frame(b, {"type": "phone.result", "id": cmd["id"], "ok": True, "status": "done"})
            await settle()
            self.assertFalse(task.done(), "a forged result must not complete the call")
            hub.on_frame(a, {"type": "phone.result", "id": cmd["id"], "ok": True, "status": "done"})
            self.assertTrue((await task)["ok"])
        run(go())

    def test_unknown_id_and_other_frames(self):
        hub = self.hub(FakeClient())
        self.assertTrue(hub.on_frame(FakeClient(), {"type": "phone.result", "id": "nope", "ok": True}))
        self.assertFalse(hub.on_frame(FakeClient(), {"type": "ping"}))

    def test_socket_closing_ends_the_call_now(self):
        async def go():
            c = FakeClient()
            hub = self.hub(c)
            task = asyncio.create_task(hub.call("ask", {"question": "q"}))
            await settle()
            hub.on_frame(c, {"type": "phone.ack", "id": c.ws.sent[0]["id"]})
            hub.drop_client(c)
            res = await asyncio.wait_for(task, 1)
            self.assertEqual(res["status"], "offline")
        run(go())

    def test_a_dead_socket_on_send_is_offline(self):
        res = run(self.hub(FakeClient(ws=FakeWs(fail=True))).call("notify", {"text": "x"}))
        self.assertEqual(res["status"], "offline")

    def test_newest_phone_wins(self):
        old, new = FakeClient("old", at=1.0), FakeClient("new", at=5.0)
        self.assertEqual([c.device_id for c in self.hub(old, new).capable("notify")], ["new", "old"])
        self.assertEqual(self.hub(old, new).advertised(), sorted(pt.TOOLS))


class RuntimeTests(unittest.TestCase):
    def test_runtime_file_is_private_and_removed_by_its_owner_only(self):
        with tempfile.TemporaryDirectory() as d:
            home = Path(d)
            secret = pt.write_runtime(home, port=8097, host="0.0.0.0")
            path = pt.runtime_path(home)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            data = json.loads(path.read_text())
            self.assertEqual((data["host"], data["port"], data["pid"]), ("127.0.0.1", 8097, os.getpid()))
            self.assertTrue(pt.bridge_running(home))
            pt.remove_runtime(home, "someone-else")
            self.assertTrue(path.exists(), "a newer gateway's file is not ours to delete")
            pt.remove_runtime(home, secret)
            self.assertFalse(path.exists())
            self.assertFalse(pt.bridge_running(home))

    def test_a_live_foreign_owner_is_not_taken_over(self):
        # A test server started next to the real gateway must leave the gateway's tool endpoint alone.
        with tempfile.TemporaryDirectory() as d:
            home = Path(d)
            pt.write_runtime(home, port=8097, host="")
            data = json.loads(pt.runtime_path(home).read_text())
            data["pid"] = os.getppid()                     # some other process that is alive
            pt.runtime_path(home).write_text(json.dumps(data))
            self.assertIsNone(pt.write_runtime(home, port=9999, host=""))
            self.assertEqual(json.loads(pt.runtime_path(home).read_text())["port"], 8097)
            data["pid"] = 2 ** 22 + 54321                  # a dead owner: replaced
            pt.runtime_path(home).write_text(json.dumps(data))
            self.assertIsNotNone(pt.write_runtime(home, port=9999, host=""))
            self.assertEqual(json.loads(pt.runtime_path(home).read_text())["port"], 9999)

    def test_stale_pid_is_not_running(self):
        with tempfile.TemporaryDirectory() as d:
            home = Path(d)
            pt.write_runtime(home, port=1, host="")
            data = json.loads(pt.runtime_path(home).read_text())
            data["pid"] = 2 ** 22 + 12345
            pt.runtime_path(home).write_text(json.dumps(data))
            self.assertFalse(pt.bridge_running(home))
            res = pt.call_local(home, "notify", {"text": "x"})
            self.assertEqual(res["status"], "offline")

    def test_call_local_without_a_bridge_is_a_fast_offline(self):
        with tempfile.TemporaryDirectory() as d:
            res = pt.call_local(Path(d), "notify", {"text": "x"})
            self.assertEqual((res["ok"], res["status"]), (False, "offline"))
            self.assertEqual(pt.call_local(Path(d), "timer", {})["status"], "invalid")


class RegistrationTests(unittest.TestCase):
    def test_all_async_tools_registered_with_a_health_check(self):
        calls = []

        class Ctx:
            def register_tool(self, **kw):
                calls.append(kw)

        with tempfile.TemporaryDirectory() as d:
            names = pt.register_tools(Ctx(), lambda: Path(d))
            self.assertEqual(names, ["phone_notify", "phone_ask", "phone_speak", "phone_timer", "phone_open_url",
                                     "phone_location", "phone_alarm", "phone_event"])
            for kw in calls:
                self.assertTrue(kw["is_async"])
                self.assertEqual(kw["toolset"], "phone")
                self.assertEqual(kw["schema"]["name"], kw["name"])
                self.assertEqual(kw["schema"]["parameters"]["type"], "object")
                self.assertFalse(kw["check_fn"](), "no bridge running → tool hidden")
            pt.write_runtime(Path(d), port=1, host="")
            self.assertTrue(calls[0]["check_fn"]())
            res = json.loads(run(calls[0]["handler"]({"text": "x"})))   # no CA file → fast offline, no hang
            self.assertEqual(res["status"], "offline")
            bad = json.loads(run(calls[3]["handler"]({})))
            self.assertEqual(bad["status"], "invalid")

    def test_schemas_require_what_the_normalizers_require(self):
        required = {n: set(s["parameters"].get("required", [])) for n, s in pt.SCHEMAS.items()}
        self.assertEqual(required["phone_notify"], {"text"})
        self.assertEqual(required["phone_ask"], {"question"})
        self.assertEqual(required["phone_open_url"], {"url"})
        self.assertEqual(required["phone_alarm"], {"time"})
        self.assertEqual(required["phone_event"], {"title", "start"})
        self.assertEqual(set(pt.SCHEMAS), {f"phone_{t}" for t in pt.TOOLS})


if __name__ == "__main__":
    unittest.main()
