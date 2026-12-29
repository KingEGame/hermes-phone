"""Unit tests for the cron jobs view (``cronjobs.py``), stdlib only.

    python3 -m unittest server/phone_bridge/cronjobs_test.py
    python3 server/phone_bridge/cronjobs_test.py

No real ``~/.hermes/cron/jobs.json`` is ever touched: parsing runs on fixture text and file
reads go through ``PHONE_BRIDGE_CRON_PATH`` pointing at a temp file. Actions run a stub binary,
so no real job is paused or fired by the suite.
"""
import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

try:                      # loaded as ``phone_bridge.cronjobs_test``
    from . import cronjobs as phone_cronjobs
except ImportError:       # loaded from the file directly
    import cronjobs as phone_cronjobs  # type: ignore[no-redef]


FIXTURE = {
    "jobs": [
        {
            "id": "7e811a7de748",
            "name": "shared-memory-nightly-backup",
            "prompt": "SECRET PROMPT — never sent to the phone",
            "script": "shared-memory-backup.sh",
            "no_agent": True,
            "schedule": {"kind": "cron", "expr": "0 3 * * *", "display": "every day at 3:00am"},
            "schedule_display": "every day at 3:00am",
            "repeat": {"times": None, "completed": 64},
            "enabled": True,
            "state": "scheduled",
            "paused_at": None,
            "next_run_at": "2026-11-20T03:00:00-05:00",
            "last_run_at": "2026-11-19T03:00:35.433861-05:00",
            "last_status": "ok",
            "deliver": "local",
        },
        {
            "id": "m4unblock",
            "name": "",
            "script": None,
            "no_agent": False,
            "schedule": "0 9 25 11 *",
            "repeat": 1,
            "enabled": False,
            "paused_at": "2026-11-18T21:00:00-05:00",
            "next_run_at": None,
            "last_run_at": None,
            "last_status": None,
        },
    ],
    "updated_at": "2026-11-19T03:00:35.476022-05:00",
}


class ParseTests(unittest.TestCase):
    def parse(self, payload=FIXTURE):
        return phone_cronjobs.parse(json.dumps(payload))

    def test_every_row_carries_exactly_the_phone_fields(self):
        jobs = self.parse()
        self.assertEqual(len(jobs), 2)
        for job in jobs:
            self.assertEqual(tuple(job), phone_cronjobs.JOB_FIELDS)

    def test_prompt_and_origin_never_reach_the_phone(self):
        blob = json.dumps(self.parse(), ensure_ascii=False)
        self.assertNotIn("SECRET PROMPT", blob)
        self.assertNotIn("deliver", blob)

    def test_full_job(self):
        job = self.parse()[0]
        self.assertEqual(job["id"], "7e811a7de748")
        self.assertEqual(job["name"], "shared-memory-nightly-backup")
        self.assertEqual(job["schedule_display"], "every day at 3:00am")
        self.assertEqual(job["schedule"], {"kind": "cron", "expr": "0 3 * * *", "display": "every day at 3:00am"})
        self.assertEqual(job["next_run_at"], "2026-11-20T03:00:00-05:00")
        self.assertTrue(job["enabled"])
        self.assertIsNone(job["paused_at"])
        self.assertEqual(job["last_run_at"], "2026-11-19T03:00:35.433861-05:00")
        self.assertEqual(job["last_status"], "ok")
        self.assertEqual(job["repeat"], {"times": None, "completed": 64})
        self.assertEqual(job["script"], "shared-memory-backup.sh")
        self.assertTrue(job["no_agent"])

    def test_paused_one_shot_with_a_plain_schedule_string(self):
        job = self.parse()[1]
        self.assertEqual(job["name"], job["id"], "a nameless job falls back to its id")
        self.assertEqual(job["schedule"], {"expr": "0 9 25 11 *"})
        self.assertEqual(job["schedule_display"], "0 9 25 11 *")
        self.assertFalse(job["enabled"])
        self.assertEqual(job["paused_at"], "2026-11-18T21:00:00-05:00")
        self.assertIsNone(job["next_run_at"])
        self.assertIsNone(job["last_status"])
        self.assertEqual(job["repeat"], {"times": 1, "completed": 0})
        self.assertIsNone(job["script"])
        self.assertFalse(job["no_agent"])

    def test_a_bare_list_is_accepted_too(self):
        self.assertEqual(len(phone_cronjobs.parse(json.dumps(FIXTURE["jobs"]))), 2)

    def test_rows_without_an_id_are_dropped(self):
        jobs = phone_cronjobs.parse(json.dumps({"jobs": [{"name": "no id"}, "junk", FIXTURE["jobs"][0]]}))
        self.assertEqual([j["id"] for j in jobs], ["7e811a7de748"])

    def test_repeat_shapes_degrade_instead_of_crashing(self):
        shapes = [None, 5, "3", {"times": "2", "completed": "7"}, {"times": "many"}, {"completed": None}, []]
        expected = [None, {"times": 5, "completed": 0}, {"times": 3, "completed": 0},
                    {"times": 2, "completed": 7}, {"times": None, "completed": 0},
                    {"times": None, "completed": 0}, None]
        for value, want in zip(shapes, expected):
            self.assertEqual(phone_cronjobs._repeat(value), want, repr(value))

    def test_missing_enabled_reads_as_on(self):
        job = phone_cronjobs.normalize({"id": "x", "schedule_display": "every hour"})
        self.assertTrue(job["enabled"])
        self.assertEqual(job["schedule_display"], "every hour")
        self.assertIsNone(job["schedule"])

    def test_malformed_json_is_an_error_not_an_empty_list(self):
        for bad in ("{not json", "", "[] trailing"):
            with self.assertRaises(phone_cronjobs.Rejected) as ctx:
                phone_cronjobs.parse(bad)
            self.assertEqual(ctx.exception.status, 503)
            self.assertEqual(ctx.exception.code, "CRON_FILE_BAD")

    def test_a_payload_without_a_job_list_is_an_error(self):
        for bad in ('{"jobs": 3}', '"nope"', 'null'):
            with self.assertRaises(phone_cronjobs.Rejected) as ctx:
                phone_cronjobs.parse(bad)
            self.assertEqual(ctx.exception.code, "CRON_FILE_BAD")


class PathTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(os.path.realpath(self._tmp.name))

    def tearDown(self):
        self._tmp.cleanup()

    def test_default_lives_under_the_gateway_home(self):
        with mock.patch.dict(os.environ, {"HERMES_HOME": str(self.tmp / "home")}):
            os.environ.pop("PHONE_BRIDGE_CRON_PATH", None)
            self.assertEqual(phone_cronjobs.jobs_path(), self.tmp / "home" / "cron" / "jobs.json")

    def test_explicit_home_wins_over_the_env(self):
        with mock.patch.dict(os.environ, {"HERMES_HOME": str(self.tmp / "env-home")}):
            os.environ.pop("PHONE_BRIDGE_CRON_PATH", None)
            self.assertEqual(phone_cronjobs.jobs_path(self.tmp / "given"),
                             self.tmp / "given" / "cron" / "jobs.json")

    def test_override_points_at_a_fixture(self):
        fixture = self.tmp / "fixture.json"
        with mock.patch.dict(os.environ, {"PHONE_BRIDGE_CRON_PATH": str(fixture)}):
            self.assertEqual(phone_cronjobs.jobs_path(), fixture)


class ReadTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(os.path.realpath(self._tmp.name))
        self.path = self.tmp / "jobs.json"
        self._env = mock.patch.dict(os.environ, {"PHONE_BRIDGE_CRON_PATH": str(self.path)})
        self._env.start()

    def tearDown(self):
        self._env.stop()
        self._tmp.cleanup()

    def test_a_pc_with_no_jobs_file_is_empty_not_an_error(self):
        self.assertEqual(phone_cronjobs.read_jobs(), [])

    def test_reads_the_fixture_without_touching_it(self):
        self.path.write_text(json.dumps(FIXTURE), "utf-8")
        before = (self.path.read_bytes(), self.path.stat().st_mtime_ns)
        jobs = phone_cronjobs.read_jobs()
        self.assertEqual(len(jobs), 2)
        self.assertEqual((self.path.read_bytes(), self.path.stat().st_mtime_ns), before,
                         "GET /v1/cron is read-only — nothing on the PC may change")

    def test_unreadable_file_is_503(self):
        self.path.write_text("{}", "utf-8")
        os.chmod(self.path, 0)
        try:
            if os.access(self.path, os.R_OK):      # root ignores the mode; nothing to assert
                self.skipTest("running as a user that can read a 000 file")
            with self.assertRaises(phone_cronjobs.Rejected) as ctx:
                phone_cronjobs.read_jobs()
            self.assertEqual((ctx.exception.status, ctx.exception.code), (503, "CRON_UNAVAILABLE"))
        finally:
            os.chmod(self.path, stat.S_IRUSR | stat.S_IWUSR)

    def test_broken_file_is_503(self):
        self.path.write_text("{broken", "utf-8")
        with self.assertRaises(phone_cronjobs.Rejected) as ctx:
            phone_cronjobs.read_jobs()
        self.assertEqual((ctx.exception.status, ctx.exception.code), (503, "CRON_FILE_BAD"))


class JobIdTests(unittest.TestCase):
    def test_scheduler_ids_pass(self):
        for ok in ("7e811a7de748", "abc", "job_1.2", "A-9", "x" * 64):
            self.assertTrue(phone_cronjobs.valid_job_id(ok), ok)

    def test_shell_food_and_flags_do_not(self):
        for bad in ("", "  ", "--help", "-p", "a b", "id;rm -rf /", "$(id)", "x" * 65, "id\n", "../x"):
            self.assertFalse(phone_cronjobs.valid_job_id(bad), repr(bad))


class ActionTests(unittest.IsolatedAsyncioTestCase):
    """``run_action`` shells out to a stub, so no real job is touched by this suite."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(os.path.realpath(self._tmp.name))
        self.calls = self.tmp / "calls.log"
        self.bin = self.tmp / "hermes"
        self.bin.write_text(
            "#!/bin/sh\n"
            f'echo "$@" >> {self.calls}\n'
            f'echo "HERMES_HOME=$HERMES_HOME" >> {self.calls}\n'
            'case " $* " in\n'
            '  *" fail "*)\n'
            '    echo "Failed to pause job: Job with ID or name \'nope\' not found."\n'
            "    exit 1;;\n"
            "esac\n"
            'case " $* " in\n'
            '  *" slow "*)\n'
            "    sleep 5;;\n"
            "esac\n"
            'echo "Job \'$3\' paused."\n',
            "utf-8")
        os.chmod(self.bin, 0o755)
        self._env = mock.patch.dict(os.environ, {"PHONE_BRIDGE_HERMES_BIN": str(self.bin)})
        self._env.start()

    def tearDown(self):
        self._env.stop()
        self._tmp.cleanup()

    async def test_pause_reports_ok_and_the_cli_words(self):
        res = await phone_cronjobs.run_action("pause", "abc123", home=self.tmp / "home")
        self.assertTrue(res["ok"])
        self.assertEqual(res["code"], 0)
        self.assertFalse(res["timedOut"])
        self.assertIn("paused", res["stdout_tail"])
        # argv is exactly the human CLI: `<hermes> cron pause <id>` — no shell, no extra words
        self.assertEqual(self.calls.read_text().splitlines()[0], "cron pause abc123")

    async def test_the_child_acts_on_the_bridges_own_profile(self):
        home = self.tmp / "profile-home"
        await phone_cronjobs.run_action("resume", "abc123", home=home)
        self.assertIn(f"HERMES_HOME={home}", self.calls.read_text())

    async def test_a_refusal_is_ok_false_with_the_sentence_kept(self):
        res = await phone_cronjobs.run_action("pause", "fail", home=self.tmp / "home")
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], 1)
        self.assertIn("not found", res["stdout_tail"])

    async def test_every_action_word_passes_through(self):
        for action in phone_cronjobs.ACTIONS:
            await phone_cronjobs.run_action(action, "abc123", home=self.tmp / "home")
        calls = self.calls.read_text().splitlines()[::2]
        self.assertEqual(calls, [f"cron {a} abc123" for a in phone_cronjobs.ACTIONS])

    async def test_timeout_kills_the_child(self):
        res = await phone_cronjobs.run_action("run", "slow", home=self.tmp / "home", timeout=0.2)
        self.assertFalse(res["ok"])
        self.assertTrue(res["timedOut"])
        self.assertIn("did not answer", res["stdout_tail"])

    async def test_unknown_action_and_unsafe_id_are_refused_before_spawning(self):
        with self.assertRaises(phone_cronjobs.Rejected) as ctx:
            await phone_cronjobs.run_action("delete", "abc123", home=self.tmp / "home")
        self.assertEqual((ctx.exception.status, ctx.exception.code), (400, "VALIDATION_ERROR"))
        for bad in ("--help", "a b", ""):
            with self.assertRaises(phone_cronjobs.Rejected):
                await phone_cronjobs.run_action("pause", bad, home=self.tmp / "home")
        self.assertFalse(self.calls.exists(), "nothing may run for a refused tap")

    async def test_missing_cli_is_503(self):
        with mock.patch.dict(os.environ, {"PHONE_BRIDGE_HERMES_BIN": "", "HOME": str(self.tmp / "empty")}):
            with mock.patch.object(phone_cronjobs.shutil, "which", return_value=None):
                with self.assertRaises(phone_cronjobs.Rejected) as ctx:
                    await phone_cronjobs.run_action("pause", "abc123", home=self.tmp / "home")
        self.assertEqual((ctx.exception.status, ctx.exception.code), (503, "CRON_CLI_MISSING"))


if __name__ == "__main__":
    unittest.main()
