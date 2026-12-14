"""Crash boundaries between the local scheduler and the independent effect ledger."""
import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from threading import Barrier
from unittest.mock import patch

from astral.local import Local
from astral.synthetic import CountingExecutor, dispatch, recover


CRASH = """
import os
import sys
from pathlib import Path
from unittest.mock import patch
from astral.local import Local
from astral.synthetic import CountingExecutor

app = Local(Path(sys.argv[1]))
point = sys.argv[2]
prepare = app.executor.prepare
def interrupt_prepare(self, task):
    prepare(task)
    os._exit(11)
def interrupt_send(self, task):
    if point == "sealed":
        assert self.seal(task)
        os._exit(13)
    os._exit(12)
if point == "registered":
    with patch.object(CountingExecutor, "prepare", interrupt_prepare):
        app.tick()
else:
    with patch.object(CountingExecutor, "execute", interrupt_send):
        app.tick()
"""


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.app = Local(self.root)

    def delegate(self, op="d", mode="read"):
        return self.app.command(dict(action="delegate", op=op, mode=mode, text="整理"))["task"]

    def interrupt(self, point):
        proc = subprocess.run([sys.executable, "-c", CRASH, str(self.root), point],
                              cwd=Path(__file__).resolve().parents[1], timeout=15)
        self.assertEqual(proc.returncode, {"registered": 11, "claimed": 12, "sealed": 13}[point])
        self.app = Local(self.root)

    def test_prepare_committed_claim_rolled_back(self):
        key = self.delegate()
        self.interrupt("registered")
        self.assertEqual(self.app.project.snapshot(key).state, "queued")
        self.app.tick()
        self.app.tick()
        task = self.app.state()["tasks"][0]
        self.assertEqual((task["state"], task["calls"]), ("completed", 1))

    def test_claimed_before_send_fails_and_new_operation_succeeds(self):
        key = self.delegate()
        self.interrupt("claimed")
        app = self.app
        old = app.project.snapshot(key)
        self.assertEqual(old.state, "running")
        app.tick()
        failed = app.project.snapshot(key)
        self.assertEqual(failed.state, "failed")
        self.assertIn("未受理", failed.detail)
        self.assertIsNone(app.project.claim(key))
        self.assertEqual(self.delegate(), key)
        with self.assertRaises(PermissionError):
            app.executor.execute(old)
        self.assertNotEqual(self.delegate("retry"), key)
        app.tick()
        app.tick()
        self.assertEqual([(t["state"], t["calls"]) for t in app.state()["tasks"]],
                         [("failed", 0), ("completed", 1)])

    def test_crash_after_seal_before_failure_receipt(self):
        key = self.delegate(mode="approval")
        self.interrupt("sealed")
        self.app.tick()
        Local(self.root).tick()
        task = self.app.project.snapshot(key)
        self.assertEqual((task.state, task.seq, task.approval), ("failed", 3, None))
        self.assertEqual(self.app.executor.count(task.run_id), 0)

    def test_missing_ledger_does_not_prove_refusal(self):
        key = self.delegate()
        self.interrupt("claimed")
        old = self.app.project.snapshot(key)
        self.app.executor.path.unlink()
        app = Local(self.root)
        app.tick()
        with self.assertRaises(PermissionError):
            app.executor.execute(old)
        self.delegate("next")
        app.tick()
        app.tick()
        self.assertEqual([(t["state"], t["calls"]) for t in app.state()["tasks"]],
                         [("unknown", 0), ("completed", 1)])

    def test_lost_ledger_after_execution_cannot_authorize_replay(self):
        key = self.delegate()
        self.app.tick()
        old = self.app.project.snapshot(key)
        ledger = self.app.executor
        self.assertEqual(ledger.count(old.run_id), 1)
        ledger.path.rename(self.root / "detached.sqlite")
        app = Local(self.root)
        with patch.object(CountingExecutor, "execute", side_effect=AssertionError):
            app.tick()
            app.tick()
            self.assertEqual(app.project.snapshot(key).state, "unknown")
            self.assertEqual(self.delegate(), key)
        with self.assertRaises(PermissionError):
            app.executor.execute(old)
        self.assertEqual(CountingExecutor(self.root / "detached.sqlite").count(old.run_id), 1)

    def test_timeout_alone_is_not_proof(self):
        key = self.delegate()
        p, executor = self.app.project, self.app.executor
        with patch.object(CountingExecutor, "execute", side_effect=TimeoutError):
            old = dispatch(p, executor, key)
        self.assertEqual(old.state, "unknown")
        with patch.object(CountingExecutor, "query", side_effect=TimeoutError):
            self.assertEqual(recover(p, executor, "delegate", "d"), old)
        failed = recover(p, executor, "delegate", "d")
        self.assertEqual(failed.state, "failed")
        self.assertEqual(dispatch(p, executor, key), failed)
        self.assertEqual(executor.count(old.run_id), 0)

    def test_cancel_waits_for_hidden_receipt_then_stops_before_approval(self):
        app = self.app
        key = self.delegate(mode="approval")
        old = app.project.claim(key, prepare=app.executor.prepare)
        app.executor.execute(old, visible=False)
        app.tick()
        self.assertEqual(app.project.snapshot(key).state, "unknown")
        app.command(dict(action="cancel", op="stop", task=key))
        for host in (app, Local(self.root)):
            host.tick()
            task = host.project.snapshot(key)
            self.assertEqual((task.state, task.cancel_requested, task.seq), ("unknown", True, 2))
        with closing(app.executor._connect()) as db, db:
            db.execute("UPDATE effects SET visible=1 WHERE run_id=?", (old.run_id,))
        app.tick()
        app.tick()
        task = app.state()["tasks"][0]
        self.assertEqual((task["state"], task["cancel_requested"], task["calls"], task["writes"]),
                         ("cancelled", True, 1, 0))
        self.assertIsNone(task["approval"])
        self.assertIsNone(task["artifact"])

    def test_cancel_waits_for_missing_ledger_but_queued_cancel_finishes(self):
        key = self.delegate()
        self.app.tick()
        path = self.app.executor.path
        saved = path.rename(self.root / "saved.sqlite")
        app = Local(self.root)
        queued = self.delegate("queued")
        for op, task in (("stop", key), ("stop2", queued)):
            app.command(dict(action="cancel", op=op, task=task))
        app.tick()
        app.tick()
        pending, stopped = app.state()["tasks"]
        self.assertEqual((pending["state"], pending["cancel_requested"]), ("unknown", True))
        self.assertEqual((stopped["state"], stopped["calls"]), ("cancelled", 0))
        saved.replace(path)
        app = Local(self.root)
        app.tick()
        final = app.state()["tasks"][0]
        self.assertEqual((final["state"], final["calls"], final["writes"]), ("cancelled", 1, 0))

    def test_cancel_fences_late_holder(self):
        key = self.delegate()
        self.interrupt("claimed")
        old = self.app.project.snapshot(key)
        self.app.command(dict(action="cancel", op="stop", task=key))
        self.app.tick()
        with self.assertRaises(PermissionError):
            self.app.executor.execute(old)
        self.assertEqual(self.app.project.snapshot(key).state, "cancelled")
        self.assertEqual(self.app.executor.count(old.run_id), 0)

    def test_cancel_during_recovery_and_failed_seal_do_not_block_other_work(self):
        app = self.app
        key = self.delegate()
        old = app.project.claim(key, prepare=app.executor.prepare)
        seal = app.executor.seal

        def cancel_after_seal(executor, task):
            sealed = seal(task)
            app.command(dict(action="cancel", op="stop", task=key))
            return sealed

        with patch.object(CountingExecutor, "seal", cancel_after_seal):
            app.tick()
        self.assertEqual(app.project.snapshot(key).state, "cancelled")
        with self.assertRaises(PermissionError):
            app.executor.execute(old)

        blocked = self.delegate("blocked")
        app.project.claim(blocked, prepare=app.executor.prepare)
        app.command(dict(action="cancel", op="stop2", task=blocked))
        other = self.delegate("other")
        with patch.object(CountingExecutor, "seal", side_effect=TimeoutError):
            app.tick()
            app.tick()
        self.assertEqual(app.project.snapshot(blocked).state, "unknown")
        self.assertEqual(app.project.snapshot(other).state, "completed")
        app.tick()
        self.assertEqual(app.project.snapshot(blocked).state, "cancelled")

    def test_hidden_effect_and_approval_reconnect(self):
        app = self.app
        first = self.delegate()
        old = app.project.claim(first, prepare=app.executor.prepare)
        app.executor.execute(old, visible=False)
        key = self.delegate("second", "approval")
        app.tick()
        with patch.object(CountingExecutor, "query", side_effect=TimeoutError):
            app.tick()
        self.assertEqual(app.project.snapshot(key).state, "unknown")
        app.tick()
        waiting = app.project.snapshot(key)
        self.assertEqual(waiting.state, "waiting")
        app.command(dict(action="approve", op="yes", task=key,
                         request=waiting.approval.request_id, expires=int(time.time()) + 60))
        app.tick()
        Local(self.root).tick()
        self.assertEqual([(t["state"], t["calls"], t["writes"]) for t in app.state()["tasks"]],
                         [("unknown", 1, 0), ("completed", 1, 1)])

    def test_execution_and_multiple_recoveries_have_one_winner(self):
        app = self.app
        for i in range(10):
            op = str(i)
            key = self.delegate(op)
            old = app.project.claim(key, prepare=app.executor.prepare)
            gate = Barrier(5)

            def compete(index):
                gate.wait(timeout=5)
                if index:
                    return recover(app.project, app.executor, "delegate", op).state
                try:
                    app.executor.execute(old)
                    return "completed"
                except PermissionError:
                    return "failed"

            with ThreadPoolExecutor(5) as pool:
                outcomes = list(pool.map(compete, range(5)))
            final = app.project.snapshot(key)
            self.assertEqual(set(outcomes), {final.state})
            self.assertEqual(final.seq, 3)
            self.assertEqual(app.executor.count(old.run_id), int(final.state == "completed"))
            with self.assertRaises(PermissionError):
                app.executor.execute(old)
