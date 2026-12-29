"""Unit tests for the pending-decision queue. Run: python3 -m unittest approvals_test"""
import time
import unittest

import approvals


def _add(q, **over):
    kw = dict(kind="exec", session_key="sk1", chat_id="c1", title="Approve?", text="run rm -rf build",
              actions=approvals.exec_actions([("Approve once", "once", "primary"), ("Deny", "deny", "danger")]),
              command="rm -rf build")
    kw.update(over)
    return q.add(**kw)


class QueueTests(unittest.TestCase):
    def test_add_and_take(self):
        q = approvals.ApprovalQueue()
        p = _add(q)
        self.assertEqual(len(q), 1)
        got = q.take(p.id)
        self.assertIsNotNone(got)
        self.assertIsNone(q.take(p.id), "a card is answered once")
        self.assertEqual(len(q), 0)

    def test_unknown_id(self):
        q = approvals.ApprovalQueue()
        self.assertIsNone(q.take("nope"))

    def test_expiry(self):
        q = approvals.ApprovalQueue()
        p = _add(q, ttl_s=0.01)
        time.sleep(0.05)
        self.assertIsNone(q.take(p.id))
        self.assertEqual(q.list(), [])

    def test_list_is_ordered_and_filterable(self):
        q = approvals.ApprovalQueue()
        a = _add(q)
        b = _add(q, session_key="sk2")
        self.assertEqual([x.id for x in q.list()], [a.id, b.id])
        self.assertEqual([x.id for x in q.list("sk2")], [b.id])

    def test_cap_drops_the_oldest(self):
        q = approvals.ApprovalQueue(max_items=3)
        ids = [_add(q).id for _ in range(5)]
        self.assertEqual(len(q), 3)
        self.assertNotIn(ids[0], [p.id for p in q.list()])

    def test_event_shape(self):
        q = approvals.ApprovalQueue()
        ev = _add(q).event()
        for key in ("id", "kind", "sessionKey", "chatId", "title", "text", "command", "actions", "expiresAt"):
            self.assertIn(key, ev)
        self.assertEqual(ev["actions"][0]["choice"], "once")
        self.assertGreater(ev["expiresAt"], time.time())


class ChoiceTests(unittest.TestCase):
    def test_exec_choices(self):
        q = approvals.ApprovalQueue()
        p = _add(q)
        for ok in ("once", "session", "always", "deny"):
            self.assertTrue(approvals.valid_choice(p, ok), ok)
        self.assertFalse(approvals.valid_choice(p, "cancel"))

    def test_slash_choices(self):
        q = approvals.ApprovalQueue()
        p = _add(q, kind="slash", actions=approvals.slash_actions(), confirm_id="7")
        self.assertTrue(approvals.valid_choice(p, "always"))
        self.assertFalse(approvals.valid_choice(p, "deny"))

    def test_clarify_choices_and_free_text(self):
        q = approvals.ApprovalQueue()
        p = _add(q, kind="clarify", actions=approvals.clarify_actions(["SQLite", "Postgres"]))
        self.assertTrue(approvals.valid_choice(p, "Postgres"))
        self.assertTrue(approvals.valid_choice(p, approvals.OTHER))
        self.assertTrue(approvals.valid_choice(p, "моя собственная формулировка"))
        self.assertFalse(approvals.valid_choice(p, ""))

    def test_action_builders(self):
        self.assertEqual([a["choice"] for a in approvals.slash_actions()], ["once", "always", "cancel"])
        clar = approvals.clarify_actions(["a", "b"])
        self.assertEqual(clar[-1]["choice"], approvals.OTHER)
        self.assertEqual(approvals.exec_actions([("Run", "once", "primary")]),
                         [{"label": "Run", "choice": "once", "style": "primary"}])


if __name__ == "__main__":
    unittest.main(verbosity=2)
