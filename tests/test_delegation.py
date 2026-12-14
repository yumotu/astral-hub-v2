import sqlite3
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace
from pathlib import Path
from threading import Barrier, Event

from astral.delegation import Intent, IntentConflict, SequenceGap
from astral.store import Principal, Store, _SCHEMA
from astral.synthetic import CountingExecutor, dispatch, recover


INTENT = Intent("整理", "v1", "read-only", "e1", ("a@1", "b@2"))
ACTION = "summarize"


class DelegationTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store(Path(tmp.name) / "星屿 #1.sqlite")
        self.store.initialize()
        self.owner = Principal("i1", "user-a")
        self.chat = self.store.provision(self.owner)
        self.store.provision_project(self.owner, "p1")
        self.project = self.store.project(self.owner, "p1")
        self.executor = CountingExecutor(self.store.path.with_name("effects.sqlite"))
        self.executor.initialize()

    def counts(self):
        with self.store._transaction() as db:
            return tuple(db.execute("SELECT COUNT(*) FROM " + name).fetchone()[0]
                         for name in ("operations", "tasks", "runs", "pending", "events", "results"))

    def race(self, fn):
        barrier = Barrier(8)

        def worker(_):
            barrier.wait(timeout=10)
            return fn()

        with ThreadPoolExecutor(max_workers=8) as pool:
            return list(pool.map(worker, range(8)))

    def test_upgrade_v1_preserves_existing_conversation(self):
        old = Store(self.store.path.with_name("old.sqlite"))
        with closing(sqlite3.connect(old.path)) as db, db:
            for sql in _SCHEMA:
                db.execute(sql)
            db.execute("PRAGMA application_id=1095976018")
            db.execute("PRAGMA user_version=1")
            db.execute("INSERT INTO main_chats VALUES ('i1','user-a','pa','chat','简明')")
            db.execute("INSERT INTO messages VALUES ('chat',1,'第一条','2026-12-13')")
        self.race(old.initialize)
        client = old.bind(self.owner)
        self.assertEqual(client.main(), replace(self.chat, pa_id="pa", chat_id="chat", persona="简明"))
        self.assertEqual(client.history("chat")[0].text, "第一条")
        self.assertEqual(client.send("chat", "第二条"), 2)
        old.provision_project(self.owner, "p1")
        old.project(self.owner, "p1").confirm(ACTION, "o1", INTENT)
        with old._transaction() as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (3,))
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_s03_concurrent_confirm_lost_response_and_conflicts(self):
        replies = self.race(lambda: self.project.confirm(ACTION, "o1", INTENT))
        self.assertEqual(len(set(replies)), 1)
        self.assertEqual(self.counts(), (1, 1, 1, 1, 1, 0))
        # Drop the original response, reconnect using only the scoped operation key.
        client = Store(self.store.path).project(self.owner, "p1")
        task = client.lookup(ACTION, "o1")
        self.assertEqual(task, replies[0])
        for field, value in (("text", "不同"), ("version", "v2"), ("scope", "write"),
                             ("expert", "e2"), ("sources", ("c@1",))):
            with self.assertRaises(IntentConflict) as ctx:
                client.confirm(ACTION, "o1", replace(INTENT, **{field: value}))
            self.assertEqual(ctx.exception.original, task)
        self.assertEqual(client.confirm(ACTION, "o1", INTENT), task)
        self.race(lambda: dispatch(client, self.executor, task.task_id))
        final = client.confirm(ACTION, "o1", INTENT)
        self.assertEqual(final.state, "completed")
        self.assertEqual(final.sources, INTENT.sources)
        self.assertEqual(self.executor.count(task.run_id), 1)
        self.assertEqual(self.counts(), (1, 1, 1, 0, 3, 1))

    def test_private_project_and_action_namespaces(self):
        task = self.project.confirm(ACTION, "o1", INTENT)
        self.assertNotEqual(self.project.confirm("review", "o1", INTENT).task_id, task.task_id)
        for owner, name in ((Principal("i2", "user-a"), "p1"),
                            (Principal("i1", "user-b"), "p1"), (self.owner, "p2")):
            self.store.provision(owner)
            client = self.store.project(owner, name)
            with self.assertRaises(PermissionError):
                client.confirm(ACTION, "o1", INTENT)
            self.store.provision_project(owner, name)
            self.assertIsNone(client.lookup(ACTION, "o1"))
            self.assertEqual(client.tasks(), [])
            for read in (client.snapshot, client.events, client.claim):
                with self.assertRaises(PermissionError):
                    read(task.task_id)
            with self.assertRaises(PermissionError):
                client.record(task.task_id, task.run_id, 2, "failed")
            self.assertNotEqual(client.confirm(ACTION, "o1", INTENT).task_id, task.task_id)
        self.assertEqual(self.project.snapshot(task.task_id), task)

    def test_s04_gap_reordered_duplicates_and_conflict(self):
        p = self.project
        task = p.confirm(ACTION, "o1", INTENT)
        t, r = task.task_id, task.run_id
        p.claim(t)
        with self.assertRaises(PermissionError):
            p.record(t, "different-run", 3, "running")
        with self.assertRaises(SequenceGap):
            p.record(t, r, 6, "completed", result="result-1")
        self.assertEqual(p.snapshot(t).seq, 2)
        for seq in range(3, 6):
            p.record(t, r, seq, "running", str(seq))
        final = p.record(t, r, 6, "completed", result="result-1")
        # A disconnected reader last saw 2. Notification 6 skips three events.
        reader = Store(self.store.path).project(self.owner, "p1")
        self.assertEqual(reader.snapshot(t), final)
        self.assertEqual(reader.events(t, after=2)[-1], final)
        self.assertEqual(p.record(t, r, 5, "running", "5"), final)
        self.assertEqual(p.record(t, r, 6, "completed", result="result-1"), final)
        self.assertEqual(p.record(t, r, 7, "running"), final)
        self.assertEqual(p.tasks(), [p.snapshot(t)])
        self.assertEqual([e.seq for e in p.events(t, after=3)], [4, 5, 6])
        self.assertIsNone(p.events(t)[4].result)
        self.assertEqual(self.counts(), (1, 1, 1, 0, 6, 1))
        conflict = p.record(t, r, 6, "failed", "异常")
        self.assertEqual(conflict.state, "conflict")
        self.assertEqual(conflict.result, "result-1")
        self.assertEqual(p.tasks(), [conflict])
        self.assertEqual(p.record(t, r, 6, "failed", "异常"), conflict)
        self.assertIsNone(p.claim(t))

    def test_expert_filter_and_main_chat_remain_independent(self):
        p = self.project
        first = p.confirm(ACTION, "o1", INTENT)
        client = self.store.bind(self.owner)
        client.send(self.chat.chat_id, "明天的计划")
        second = p.confirm(ACTION, "o2", replace(INTENT, expert="e2"))
        self.assertEqual(p.tasks("e1"), [first])
        self.assertEqual(p.tasks("e2"), [second])
        self.assertEqual(p.tasks(), [first, second])

    def interrupt(self, point):
        script = """
import os, sys
from pathlib import Path
from contextlib import contextmanager
from unittest.mock import patch
from astral.store import Principal, Store
from astral.delegation import Intent
from astral.synthetic import CountingExecutor

store = Store(Path(sys.argv[1]))
executor = CountingExecutor(Path(sys.argv[2]))
point = sys.argv[3]
p = store.project(Principal("i1", "user-a"), "p1")
intent = Intent("整理", "v1", "read-only", "e1", ("a@1", "b@2"))
original = Store._transaction
@contextmanager
def stop_before_commit(self, **kwargs):
    with original(self, **kwargs) as db:
        yield db
        assert db.execute("SELECT COUNT(*) FROM pending").fetchone() == (1,)
        os._exit(31)

if point == "before":
    with patch.object(Store, "_transaction", stop_before_commit):
        p.confirm("summarize", "o1", intent)
task = p.confirm("summarize", "o1", intent)
if point == "queued":
    os._exit(32)
claim = p.claim(task.task_id, prepare=None if point == "claimed" else executor.prepare)
if point == "claimed":
    os._exit(33)
result = executor.execute(claim, visible=point != "lost")
if point in ("lost", "queryable"):
    os._exit(34)
p.record(task.task_id, task.run_id, 3, "completed", result=result)
os._exit(35)
"""
        proc = subprocess.run([sys.executable, "-c", script, str(self.store.path),
                               str(self.executor.path), point],
                              cwd=Path(__file__).resolve().parents[1], timeout=15)
        self.assertEqual(proc.returncode, {"before": 31, "queued": 32, "claimed": 33,
                                           "lost": 34, "queryable": 34, "done": 35}[point])
        self.store = Store(self.store.path)
        self.store.initialize()
        self.project = self.store.project(self.owner, "p1")

    def test_exit_before_commit_rolls_back_all_rows(self):
        self.interrupt("before")
        self.assertIsNone(self.project.lookup(ACTION, "o1"))
        self.assertEqual(self.counts(), (0, 0, 0, 0, 0, 0))
        task = self.project.confirm(ACTION, "o1", INTENT)
        dispatch(self.project, self.executor, task.task_id)
        self.assertEqual(self.executor.count(task.run_id), 1)

    def test_exit_after_commit_exclusive_claim(self):
        self.interrupt("queued")
        task = self.project.lookup(ACTION, "o1")
        self.assertEqual(self.executor.count(task.run_id), 0)
        claims = self.race(lambda: self.project.claim(task.task_id, prepare=self.executor.prepare))
        winner, = [claim for claim in claims if claim]
        result = self.executor.execute(winner)
        self.assertEqual(recover(self.project, self.executor, ACTION, "o1").result, result)
        self.assertEqual(self.executor.count(task.run_id), 1)

    def test_exit_before_send_conservatively_unknown(self):
        self.interrupt("claimed")
        task = recover(self.project, self.executor, ACTION, "o1")
        self.assertEqual(task.state, "unknown")
        self.assertEqual(dispatch(self.project, self.executor, task.task_id), task)
        self.assertEqual(self.executor.count(task.run_id), 0)

    def test_s09_unknown_never_replayed_independent_task_completes(self):
        self.interrupt("lost")
        p = self.project
        task = p.lookup(ACTION, "o1")
        self.assertEqual(self.executor.count(task.run_id), 1)
        second = p.confirm(ACTION, "o2", INTENT)
        unknown = recover(p, self.executor, ACTION, "o1")
        self.assertEqual(unknown.state, "unknown")
        self.assertEqual(p.confirm(ACTION, "o1", INTENT), unknown)
        self.assertEqual(recover(p, self.executor, ACTION, "o1"), unknown)
        self.assertEqual(dispatch(p, self.executor, task.task_id), unknown)
        done = dispatch(p, self.executor, second.task_id)
        self.assertEqual(p.tasks(), [unknown, done])
        self.assertEqual(done.state, "completed")
        for item in (task, second):
            self.assertEqual(self.executor.count(item.run_id), 1)

    def test_exit_lost_receipt_queryable(self):
        self.interrupt("queryable")
        task = recover(self.project, self.executor, ACTION, "o1")
        self.assertEqual(task.state, "completed")
        self.assertEqual(self.executor.count(task.run_id), 1)

    def test_exit_before_display_preserves_result_and_sources(self):
        self.interrupt("done")
        task = self.project.lookup(ACTION, "o1")
        self.assertEqual(task.result, "result-" + task.run_id)
        self.assertEqual(task.sources, INTENT.sources)
        self.assertEqual(recover(self.project, self.executor, ACTION, "o1"), task)
        self.assertEqual(self.executor.count(task.run_id), 1)

    def test_unknown_does_not_consume_worker_sequence(self):
        p = self.project
        queued = p.confirm(ACTION, "o1", INTENT)
        claim = p.claim(queued.task_id, prepare=self.executor.prepare)
        t, r = claim.task_id, claim.run_id
        result = self.executor.execute(claim, visible=False)
        replies = self.race(lambda: recover(p, self.executor, ACTION, "o1"))
        unknown = replace(claim, state="unknown")
        self.assertEqual(set(replies), {unknown})
        self.assertEqual(p.tasks(), [unknown])
        self.assertEqual(p.events(t), [queued, claim])
        self.assertEqual(p.record(t, r, 2, "running"), unknown)
        final = p.record(t, r, 3, "completed", result=result)
        self.assertEqual((final.seq, final.state, final.result), (3, "completed", result))
        self.assertEqual(p.record(t, r, 2, "running"), final)
        self.assertEqual(p.events(t), [queued, claim, final])
        self.assertEqual(dispatch(p, self.executor, t), final)
        self.assertEqual(self.executor.count(r), 1)

    def test_stale_negative_lookup_cannot_overwrite_late_receipt(self):
        p = self.project
        task = p.confirm(ACTION, "o1", INTENT)
        claim = p.claim(task.task_id, prepare=self.executor.prepare)
        result = self.executor.execute(claim, visible=False)
        started, resume = Event(), Event()

        class SlowLookup:
            def query(self, observed):
                started.set()
                if not resume.wait(timeout=5):
                    raise TimeoutError()
                return None

        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(recover, p, SlowLookup(), ACTION, "o1")
            self.assertTrue(started.wait(timeout=5))
            try:
                final = p.record(task.task_id, task.run_id, 3, "completed", result=result)
            finally:
                resume.set()
            self.assertEqual(future.result(), final)
        self.assertEqual(p.tasks(), [final])
        self.assertEqual(final.state, "completed")
        self.assertIsNone(p.claim(task.task_id))
        self.assertEqual(self.executor.count(task.run_id), 1)

    def test_upgrade_failure_rolls_back_schema_and_version(self):
        old = Store(self.store.path.with_name("blocked.sqlite"))
        with closing(sqlite3.connect(old.path)) as db, db:
            for sql in _SCHEMA:
                db.execute(sql)
            db.execute("PRAGMA application_id=1095976018")
            db.execute("PRAGMA user_version=1")
            db.execute("CREATE TABLE results(legacy TEXT)")
            db.execute("INSERT INTO results VALUES ('keep')")
        with self.assertRaises(sqlite3.OperationalError):
            old.initialize()
        with closing(sqlite3.connect(old.path)) as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (1,))
            self.assertEqual(db.execute("SELECT * FROM results").fetchall(), [("keep",)])
            self.assertEqual(db.execute("SELECT name FROM sqlite_master WHERE type='table' "
                                        "ORDER BY name").fetchall(),
                             [("main_chats",), ("messages",), ("results",)])

    def test_connection_reset_after_effect_then_timeout_and_reconnect(self):
        class Disconnected(CountingExecutor):
            def execute(self, claim, **kwargs):
                super().execute(claim, **kwargs)
                raise ConnectionResetError()

            def query(self, task):
                raise TimeoutError()

        p = self.project
        offline = Disconnected(self.executor.path)
        task = p.confirm(ACTION, "o1", INTENT)
        unknown = dispatch(p, offline, task.task_id)
        self.assertEqual((unknown.state, unknown.seq), ("unknown", 2))
        self.assertEqual(offline.count(task.run_id), 1)
        self.assertEqual(recover(p, offline, ACTION, "o1"), unknown)
        self.assertEqual(dispatch(p, self.executor, task.task_id), unknown)
        final = recover(p, self.executor, ACTION, "o1")
        self.assertEqual((final.state, final.seq, final.result),
                         ("completed", 3, "result-" + task.run_id))
        self.assertEqual(p.tasks(), [final])
        self.assertEqual(self.executor.count(task.run_id), 1)

    def test_timeout_on_first_recovery_marks_running_unknown(self):
        class Offline(CountingExecutor):
            def query(self, task):
                raise TimeoutError()

        self.interrupt("queryable")
        p = self.project
        unknown = recover(p, Offline(self.executor.path), ACTION, "o1")
        self.assertEqual(unknown.state, "unknown")
        self.assertIsNone(p.claim(unknown.task_id))
        self.assertEqual(recover(p, self.executor, ACTION, "o1").state, "completed")
        self.assertEqual(self.executor.count(unknown.run_id), 1)
