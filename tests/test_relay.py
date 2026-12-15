from concurrent.futures import ThreadPoolExecutor
from tempfile import TemporaryDirectory
from unittest import TestCase

from astral.relay import (
    GRANT_TTL,
    HEARTBEAT,
    HOST,
    PAIR_TTL,
    PHONE,
    REVIEW_TTL,
    SUMMARY,
    Relay,
)


class RelayTest(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.now = 5000
        self.root = tmp.name
        self.open()
        self.db.setup()
        for device in ("mac", "win"):
            self.db.tick(device)

    def open(self):
        self.db = Relay(self.root, lambda: self.now)

    def view(self, device="mac", actor=PHONE, **kw):
        return self.db.sync(device, actor, **kw)

    def send(self, action, *, device="mac", actor=PHONE, **params):
        self.db.action(device, actor, {"workspace": "p1-" + device, "action": action, **params})

    def pair(self, device="mac", readonly=False, copy=False):
        self.send("pair", device=device)
        ticket = self.view(device)["ticket"]
        self.send(
            "confirm", device=device, actor=HOST, ticket=ticket["id"], readonly=readonly, allowCopy=copy
        )
        v = self.view(device)
        return {
            "thread": v["thread"],
            "grant": v["grant"]["id"],
            "op": "one",
            "after": v["messages"][-1]["id"],
        }

    def note(self, body):
        self.send("note", **body, text="保存合成摘要")

    def test_pair_target_owner_and_expiry(self):
        self.assertNotIn("messages", self.view())
        self.send("pair")
        ticket = self.view()["ticket"]["id"]
        for actor, device in [(PHONE, "mac"), (HOST, "win")]:
            with self.assertRaises(ValueError):
                self.send("confirm", actor=actor, device=device, ticket=ticket, readonly=False)
        self.now += PAIR_TTL
        self.db.tick("mac")
        with self.assertRaises(ValueError):
            self.send("confirm", actor=HOST, ticket=ticket, readonly=False)
        with self.assertRaises(ValueError):
            self.view(owner="user-b")
        body = self.pair()
        for change in [{"workspace": "p1-win"}, {"thread": "other"}, {"grant": "old"}]:
            with self.assertRaises(ValueError):
                self.send("send", **{**body, **change}, text="hello")
        self.now += GRANT_TTL
        self.db.tick("mac")
        self.assertNotIn("messages", self.view())

    def test_duplicate_intent_competing_claim_and_original_return(self):
        body = self.pair()

        def enqueue(_):
            self.send("send", **body, text="mobile")

        with ThreadPoolExecutor(max_workers=5) as pool:
            list(pool.map(enqueue, range(12)))
            self.now += 2
            self.assertEqual(list(pool.map(lambda _: self.db.claim("mac"), range(8))).count("one"), 1)
        with self.assertRaises(ValueError):
            self.send("send", **body, text="changed")
        self.db.execute("mac", "one")
        self.open()
        self.assertEqual(self.view()["jobs"][0]["state"], "unknown")
        self.send("query", **body)
        enqueue(0)
        self.send("query", **body)
        self.assertEqual(len(self.view()["messages"]), 2)
        with self.assertRaises(ValueError):
            self.send("send", actor=HOST, text="old cursor", **{**body, "op": "old"})
        self.send("send", actor=HOST, text="back", **{**body, "op": "two", "after": "one"})
        self.now += 2
        self.db.tick("mac")
        self.assertEqual(self.view()["messages"][-1]["text"], "back")
        self.assertEqual(self.view()["thread"], body["thread"])
        self.assertEqual(len(self.view("win", HOST)["messages"]), 1)

    def test_one_time_approval_and_wrong_device(self):
        b = self.pair()
        self.pair("win")
        self.note(b)
        with self.assertRaises(ValueError):
            self.send("approve", device="win", **b)
        self.send("approve", **b)
        self.send("approve", **b)
        with self.assertRaises(ValueError):
            self.send("reject", **b)
        self.now += 2
        for _ in range(3):
            self.db.tick("mac")
        self.assertEqual(self.view()["notes"], 1)

    def test_revoke_fences_already_claimed_operation(self):
        b = self.pair()
        self.note(b)
        self.send("approve", **b)
        self.now += 2
        self.assertEqual(self.db.claim("mac"), "one")
        self.send("revoke", actor=HOST, **b)
        self.assertNotIn("jobs", self.view())
        self.pair()
        self.db.execute("mac", "one", lambda _: self.fail("late write"))
        self.assertEqual(self.view()["notes"], 0)
        self.assertEqual(self.view()["jobs"][-1]["state"], "expired")
        with self.assertRaises(ValueError):
            self.send("approve", **b)

    def test_reject_interrupt_expiry_and_capability_narrowing(self):
        b = self.pair()
        self.note(b)
        self.send("reject", **b)
        b["op"] = "two"
        self.note(b)
        self.now += REVIEW_TTL
        self.db.tick("mac")
        with self.assertRaises(ValueError):
            self.send("approve", **b)
        b["op"] = "three"
        self.send("send", **b, text="cancel")
        self.send("interrupt", **b)
        b["op"] = "four"
        self.note(b)
        self.send("approve", **b)
        self.send("restrict", actor=HOST, readonly=True)
        self.send("restrict", actor=HOST, readonly=False)
        self.now += 2
        self.db.tick("mac")
        view = self.view()
        self.assertTrue(view["grant"]["readonly"])
        self.assertEqual(view["notes"], 0)
        self.assertEqual(
            [r["state"] for r in view["jobs"]], ["rejected", "expired", "cancelled", "expired"]
        )

    def test_explicit_copy_is_scoped_and_not_a_native_resume(self):
        b = self.pair(readonly=True)
        with self.assertRaises(ValueError):
            self.send("copy", **b, summary=SUMMARY)
        self.send("revoke", **b)
        b = self.pair(readonly=True, copy=True)
        with self.assertRaises(ValueError):
            self.send("copy", **b, summary="full transcript")
        with self.assertRaises(ValueError):
            self.send("send", **b, text="not allowed")
        for _ in range(2):
            self.send("copy", **b, summary=SUMMARY)
        (copy,) = self.view()["copies"]
        self.assertEqual((copy["at"], copy["source"], copy["summary"]), (self.now, b["thread"], SUMMARY))
        self.assertNotEqual(copy["id"], b["thread"])
        self.assertEqual(len(self.view()["messages"]), 1)
        self.send("revoke", **b)
        self.pair()
        self.assertFalse(self.view()["copies"])

    def test_offline_expiry_and_last_confirmed_position(self):
        b = self.pair()
        before = self.view()["seq"]
        self.send("send", **b, text="pending")
        self.send("power", actor=HOST, on=False)
        self.now += REVIEW_TTL
        self.db.tick("mac")
        v = self.view(since=before, link=b["grant"])
        self.assertFalse(v["online"])
        self.assertEqual(v["ack"], before)
        self.assertEqual(v["mode"], "delta")
        self.assertEqual(v["events"][0]["seq"], before + 1)
        self.send("power", actor=HOST, on=True)
        self.db.tick("mac")
        self.assertEqual(len(self.view()["messages"]), 1)
        self.assertEqual(self.view(since=1, link=b["grant"])["ack"], before)
        for _ in range(10):
            self.send("power", actor=HOST, on=False)
            self.send("power", actor=HOST, on=True)
        self.assertEqual(self.view(since=before, link=b["grant"])["mode"], "snapshot")
        self.now += HEARTBEAT
        self.assertFalse(self.view()["online"])

    def test_crash_no_receipt_stays_unknown_never_redispatched(self):
        b = self.pair()
        self.send("send", **b, text="do once")
        self.now += 2
        self.db.claim("mac")

        def lose_receipt(_):
            raise ConnectionError

        with self.assertRaises(ConnectionError):
            self.db.execute("mac", "one", lose_receipt)
        self.open()
        self.now += 100
        self.db.tick("mac")
        self.send("query", **b)
        self.assertEqual(self.view()["jobs"][0]["state"], "unknown")
        self.assertIsNone(self.db.claim("mac"))
        with self.assertRaises(ValueError):
            self.db.execute("mac", "one")

    def test_abandoned_claim_cannot_dispatch_after_timeout(self):
        b = self.pair()
        self.send("send", **b, text="lost worker")
        self.now += 2
        self.db.claim("mac")
        self.now += HEARTBEAT + 1
        self.db.tick("mac")
        with self.assertRaises(ValueError):
            self.db.execute("mac", "one")
        self.assertEqual(self.view()["jobs"][0]["state"], "expired")

    def test_reconcile_before_admission_blocks_late_arrival(self):
        b = self.pair()
        body = {"action": "locate", "workspace": "p1-mac", **b}
        self.assertEqual(self.db.action("mac", PHONE, body), "absent")
        with self.assertRaises(ValueError):
            self.send("send", **b, text="late")
        body["op"] = b["op"] = "new"
        self.send("send", **b, text="new intent")
        self.assertEqual(self.db.action("mac", PHONE, body), "queued")
        self.now += 2
        self.db.tick("mac")
        self.assertEqual(self.db.action("mac", PHONE, body), "done")
        self.assertEqual(len(self.view()["messages"]), 2)

    def test_unknown_recovery_via_reconcile_and_host_audit_unblocks_device(self):
        b = self.pair()
        self.send("send", **b, text="may apply")
        self.now += 2
        self.db.claim("mac")
        with self.assertRaises(ConnectionError):
            self.db.execute("mac", "one", lambda _: (_ for _ in ()).throw(ConnectionError()))
        # Device is blocked while unknown
        with self.assertRaises(ValueError):
            self.send("send", actor=HOST, **{**b, "op": "two"}, text="blocked")
        # Native reconcile reports T05 kill-written signature: command applied, turn interrupted
        self.db.tick("mac", reconcile=lambda j: {"status": "applied_interrupted", "reply": "partial"})
        v = self.view()
        self.assertEqual(v["jobs"][0]["state"], "applied_interrupted")
        self.assertIsNone(v["current"])
        self.assertEqual(len(v["messages"]), 2)
        # Original op can never be executed again, while a new op succeeds
        with self.assertRaises(ValueError):
            self.db.execute("mac", "one")
        self.send("send", actor=HOST, **{**b, "op": "two", "after": "one"}, text="next")
        self.now += 2
        self.db.tick("mac")
        self.assertEqual(len(self.view()["messages"]), 3)

    def test_host_resolve_unknown_unblocks_without_replaying(self):
        b = self.pair()
        self.send("send", **b, text="lost")
        self.now += 2
        self.db.claim("mac")
        with self.assertRaises(ConnectionError):
            self.db.execute("mac", "one", lambda _: (_ for _ in ()).throw(ConnectionError()))
        with self.assertRaises(ValueError):
            self.send("resolve_unknown", **b, outcome="audited_absent")
        self.send("resolve_unknown", actor=HOST, **b, outcome="audited_absent")
        self.assertEqual(self.view()["jobs"][0]["state"], "audited_absent")
        self.assertIsNone(self.view()["current"])
        self.send("send", **{**b, "op": "two"}, text="fresh after audit")
        self.now += 2
        self.db.tick("mac")
        self.assertEqual(len(self.view()["messages"]), 2)

    def test_stale_grant_link_fenced_and_query_checks_owner(self):
        b1 = self.pair()
        self.send("send", **b1, text="first")
        self.now += 2
        self.db.claim("mac")
        self.db.execute("mac", "one")
        self.send("revoke", actor=HOST, **b1)
        b2 = self.pair()
        # A stale phone tab sending old grant id must not receive the new grant or messages
        stale = self.view(link=b1["grant"])
        self.assertFalse(stale["available"])
        self.assertIsNone(stale["grant"])
        self.assertNotIn("messages", stale)
        # New grant cannot query an old grant's operation
        with self.assertRaises(ValueError):
            self.send("query", **{**b2, "op": "one"})
