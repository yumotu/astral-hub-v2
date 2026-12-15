import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from astral.delegation import IntentConflict
from astral.local import Local
from astral.synthetic import CountingExecutor


class RoutingTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.now = 1_800_000_000
        self.app = self.open()

    def open(self):
        return Local(self.root, clock=lambda: self.now)

    def scene(self, name):
        revision = self.app.state()["routing"]["revision"]
        return self.app.command(
            {"action": "route_scene", "op": name, "scene": name, "revision": revision}
        )

    def send(self, op="a", project="p2", mode="read", **fields):
        return self.app.command(
            dict(
                action="delegate",
                op=op,
                project=project,
                mode=mode,
                text="两份合成摘要",
                expert="e1",
                revision=0,
                **fields,
            )
        )["task"]

    def task(self, n=0):
        return self.app.state()["tasks"][n]

    def test_hard_bounds_and_idempotent_policy(self):
        for bad in [
            {"reach": "extended", "project": "p1"},
            {"provider": "Owned"},
            {"budget": 1},
            {"mode": "approval", "executor": "Reader"},
            {"model": "Nova", "executor": "Reader", "reach": "extended"},
            {"mode": "approval", "reach": "extended"},
            {"device": "d9"},
        ]:
            with self.assertRaises(PermissionError):
                self.send(**bad)
        for bad in [{"budget": True}, {"budget": 101}, {"priority": "other"}, {"cost": 1}]:
            with self.assertRaises(ValueError):
                self.send(**bad)
        self.assertFalse(self.app.state()["messages"])
        key = self.send(reach="extended", provider="Plan")
        self.scene("revoked")
        self.assertEqual(self.send(reach="extended", provider="Plan"), key)
        with self.assertRaises(IntentConflict):
            self.send(budget=2)
        with self.assertRaises(PermissionError):
            self.send("b", reach="extended", provider="Plan")
        self.app.tick()
        self.assertIn("未核验", self.task()["route"]["blocked"])
        self.assertEqual(self.task()["calls"], 0)

    def test_local_only_and_failure_with_pins(self):
        self.send(project="p1", budget=2)
        self.send("b", project="p1", device="d1", model="Mini")
        self.scene("offline")
        self.app.tick()
        self.assertTrue(
            all(t["state"] == "queued" and t["calls"] == 0 for t in self.app.state()["tasks"])
        )
        self.scene("failure")
        self.app.tick()
        self.app.tick()
        route = self.task()["route"]
        self.assertEqual((route["path"]["id"], route["cost"]), ("reader", 2))
        self.assertIn("失败", route["reason"])
        self.assertIsNone(self.task(1)["route"]["path"])
        self.assertEqual(self.task(1)["calls"], 0)
        self.app.command({"action": "cancel", "op": "c", "task": self.task(1)["task_id"]})
        self.scene("normal")
        self.app.tick()
        self.assertEqual(self.task(1)["state"], "cancelled")
        self.assertEqual(self.task(1)["calls"], 0)

    def test_usage_receipt_and_reopen(self):
        self.send(reach="extended", priority="speed")
        self.scene("unmetered")
        self.app.tick()
        self.app = self.open()
        self.scene("normal")
        self.app.tick()
        row = self.task()
        self.assertEqual(row["route"]["path"]["id"], "own")
        self.assertIsNone(row["route"]["cost"])
        self.assertIn("未返回", row["route"]["missing"])
        self.assertEqual(row["calls"], 1)
        self.assertEqual(row["sources"], ("C", "D"))
        self.assertTrue(row["artifact"])
        self.assertEqual(self.open().state()["tasks"], [row])

    def test_pool_limits_under_contention_and_failed_prepare(self):
        for i in range(4):
            self.send(str(i), provider="Pool", reach="extended")
        with patch.object(CountingExecutor, "prepare", side_effect=TimeoutError):
            self.app.tick()
        self.assertEqual(self.app.state()["routing"]["remaining"], 3)
        peer = self.open()
        for i in range(3):
            with ThreadPoolExecutor(2) as pool:
                list(pool.map(lambda x: x.tick(), [self.app, peer]))
            rows = self.app.state()["tasks"]
            self.assertEqual(sum(t["calls"] for t in rows), i + 1)
            self.assertIn("限流" if i < 2 else "配额", rows[-1]["route"]["blocked"])
            self.now += 6
        with self.assertRaises(PermissionError):
            self.send("exhausted", provider="Pool", reach="extended")
        self.send("fallback", priority="speed", budget=4, reach="extended")
        self.app.tick()
        route = self.task(-1)["route"]
        self.assertEqual(route["path"]["id"], "pro")
        self.assertIn("配额", route["reason"])
        self.assertEqual(self.open().state()["routing"]["remaining"], 0)

    def test_write_checks_original_device_and_current_capability(self):
        key = self.send(mode="approval")
        self.app.tick()
        self.app.tick()
        request = self.task()["approval"]["request_id"]
        self.app.command(
            {
                "action": "approve",
                "op": "allow",
                "task": key,
                "request": request,
                "expires": self.now + 30,
            }
        )
        self.scene("readonly")
        self.app.tick()
        row = self.task()
        self.assertEqual((row["writes"], row["approval"]["status"]), (0, "approved"))
        self.assertIn("暂停", row["route"]["blocked"])
        with self.assertRaises(IntentConflict):
            self.app.command(
                {"action": "route_scene", "op": "stale", "scene": "normal", "revision": 0}
            )
        self.scene("normal")
        self.app.tick()
        self.app.tick()
        self.assertEqual((self.task()["writes"], self.task()["calls"]), (1, 1))
        self.assertFalse(self.task()["route"]["blocked"])

    def test_legacy_pending_and_missing_new_policy_are_distinct(self):
        legacy = self.send()
        self.send("manual", provider="Owned", reach="extended")
        with self.app.store._transaction(write=True) as db:
            db.execute("DELETE FROM route_runs")
            db.execute(
                "UPDATE operations SET intent=json_set(intent,'$[1]','v1') WHERE task_id=?",
                (legacy,),
            )
        self.app = self.open()
        self.app.tick()
        self.app.tick()
        first, second = self.app.state()["tasks"]
        self.assertEqual(first["route"]["path"]["provider"], "Local")
        self.assertEqual((second["state"], second["calls"], second["route"]), ("queued", 0, None))
        self.assertEqual(self.send(), legacy)
        with self.assertRaises(IntentConflict):
            self.send("manual")

    def test_index_invalid_source_and_missing_execution_evidence(self):
        keys = [self.send(str(i)) for i in range(6)]
        self.app.tick()
        self.app.tick()
        with self.app.store._transaction(write=True) as db:
            db.execute(
                """UPDATE results SET sources='["A","B"]'
                WHERE run_id=(SELECT run_id FROM runs WHERE task_id=?)""",
                (keys[0],),
            )
            db.execute(
                """UPDATE run_activity SET changed=1 WHERE run_id=(
                SELECT run_id FROM runs WHERE task_id=?)""",
                (keys[-1],),
            )
        state = self.app.state()
        index = state["taskIndex"]
        self.assertEqual((index["total"], index["artifacts"]), (6, 5))
        self.assertEqual(list(map(len, index["pages"])), [5, 1])
        self.assertEqual(index["pages"][-1], [keys[-1]])
        self.assertEqual({key for page in index["pages"] for key in page}, set(keys))
        self.assertFalse(state["tasks"][0]["sources"])
        self.assertIsNone(state["tasks"][0]["artifact"])
        self.app.executor.path.rename(self.root / "detached.sqlite")
        self.app = self.open()
        self.app.tick()
        self.assertIsNone(self.task()["route"]["cost"])
        self.assertIn("尚无执行凭据", self.task()["route"]["missing"])

    def test_preference_limits_and_price_snapshot(self):
        self.app.command(
            {
                "action": "preference",
                "op": "save",
                "project": "p2",
                "expert": "e1",
                "revision": 0,
                "rights": 7,
                "text": "按顺序",
                "expires": self.now + 60,
            }
        )
        with self.assertRaises(PermissionError):
            self.app.command(
                {
                    "action": "delegate",
                    "op": "x",
                    "text": "合成",
                    "project": "p2",
                    "expert": "e1",
                    "revision": 1,
                    "mode": "read",
                    "reach": "extended",
                }
            )
        self.send()
        self.app.tick()
        self.app.tick()
        self.assertEqual(self.task()["route"]["path"]["priceVersion"], "sim-v1")
        with patch("astral.routing.PROFILES", ()):
            self.assertEqual(self.task()["route"]["cost"], 2)
