"""P2 acceptance using two local identities and the same counting executor as T03."""
import json
import sqlite3
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from threading import Barrier

from astral.controls import CONTROL_SCHEMA
from astral.delegation import PROJECT_SCHEMA, IntentConflict
from astral.experts import Experts, HANDOFF, MODEL, READ, RETAIN, TEMPLATE, permits
from astral.local import Local, RECIPIENT, WRITE
from astral.sharing import SHARE_SCHEMA
from astral.store import Store, _SCHEMA

SECRET = "优先核对桌面访谈"


class ExpertTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.app = Local(self.path)
        self.now = int(time.time())

    def preference(self, op="save", **kwargs):
        data = dict(action="preference", op=op, project="p1", expert="e1",
                    text=SECRET, rights=7, revision=0, expires=self.now + 1000)
        return self.app.command({**data, **kwargs})

    def delegate(self, op, project="p1", expert="e1", revision=0, mode="read"):
        return self.app.command(dict(action="delegate", op=op, project=project, expert=expert,
                                     text="整理两份摘要", mode=mode, revision=revision))["task"]

    def settle(self):
        self.app.tick()
        self.app.tick()
        return self.app.state()["tasks"]

    def remove(self, revision=1, action="delete"):
        self.app.command(dict(op=action, action=action, project="p1", expert="e1", revision=revision))

    def test_s02_b04_only_read_is_not_retention_handoff_or_external_use(self):
        self.assertTrue(permits(READ, READ))
        for right in (RETAIN, HANDOFF, MODEL):
            self.assertFalse(permits(READ, right))
        for mask in (1, 2, 5, 9, 16):
            with self.assertRaises(PermissionError):
                self.preference(rights=mask)
        self.assertFalse(self.app.state()["preferences"])
        self.preference(rights=3)
        with self.app.store._transaction() as db:
            for purpose in (HANDOFF, MODEL):
                self.assertIsNone(self.app.experts.recall(db, "e1", "p1", 1, purpose))
            self.assertEqual(self.app.experts.recall(db, "e1", "p1", 1, READ), SECRET)
        with self.assertRaises(PermissionError):
            self.delegate("forbidden", revision=1)
        self.assertEqual(self.app.state()["tasks"], [])
        self.remove()
        self.assertNotIn(SECRET, str(Local(self.path).state()))

    def test_s06_template_export_import_and_duplicate(self):
        self.preference()
        template = self.app.state()["experts"][0]["template"]
        self.assertEqual(template, TEMPLATE)
        for bad in (dict(template, memory=SECRET), dict(template, grant="p1"),
                    dict(template, instruction=SECRET), dict(template, version=True)):
            with self.assertRaises(ValueError):
                self.app.command(dict(action="import", op="bad", template=json.dumps(bad)))
        cmd = dict(action="import", op="copy", template=json.dumps(template))
        for _ in range(2):
            self.assertEqual(self.app.command(cmd), {"target": "e2"})
        self.assertEqual(len(self.app.state()["experts"]), 2)
        with self.assertRaises(PermissionError):
            self.delegate("d", expert="e2", revision=1)
        self.delegate("d", expert="e2")
        self.assertFalse(self.settle()[0]["used"])

    def test_s06_concurrent_projects_and_memory_baseline(self):
        self.preference()
        barrier = Barrier(2)
        def submit(p):
            app = Local(self.path)
            barrier.wait(timeout=5)
            return app.command(dict(action="delegate", op=p, project=p, expert="e1",
                                    text="整理两份摘要", mode="read", revision=int(p == "p1")))
        with ThreadPoolExecutor(2) as pool:
            list(pool.map(submit, ["p1", "p2"]))
        self.app.tick()
        self.assertEqual([t["state"] for t in self.app.state()["tasks"]], ["running"] * 2)
        self.delegate("base")
        tasks = self.settle()
        a, b = sorted(tasks[:2], key=lambda t: t["project"])
        base = tasks[2]
        self.assertEqual(len({t["run_id"] for t in tasks}), 3)
        self.assertEqual([t["calls"] for t in tasks], [1, 1, 1])
        self.assertEqual((a["sources"], b["sources"]), (("A", "B"), ("C", "D")))
        self.assertEqual((a["preference"], b["preference"], base["preference"]), (SECRET, None, None))
        self.assertEqual((a["firstSource"], b["firstSource"], base["firstSource"]), ("B", None, None))
        self.assertEqual(a["inputChars"] - base["inputChars"], len(SECRET))
        self.assertIn("通勤", b["artifact"]["body"])
        self.assertNotIn("通勤", a["artifact"]["body"])
        with self.assertRaises(PermissionError):
            self.app.project.snapshot(b["task_id"])
        with self.assertRaises(PermissionError):
            self.delegate("leak", project="p2", revision=1)
        with self.assertRaises(IntentConflict):
            self.delegate("base", revision=1)
        with self.assertRaises(IntentConflict):
            self.delegate("base", project="p2")

    def test_s06_correction_revoke_delete_and_no_revival(self):
        self.preference()
        self.delegate("read", revision=1)
        self.assertEqual(self.settle()[0]["preference"], SECRET)
        self.preference("correct", revision=1, text="先看手机")
        self.assertIsNone(self.app.state()["tasks"][0]["preference"])
        self.assertIsNone(self.app.state()["tasks"][0]["firstSource"])
        self.delegate("new", revision=2)
        self.assertEqual(self.settle()[1]["preference"], "先看手机")
        self.remove(2, "revoke")
        self.assertNotIn("先看手机", str(self.app.state()))
        self.remove(3)
        self.app = Local(self.path)
        self.preference()  # replay of original submission only acknowledges its old receipt
        self.assertEqual(self.app.state()["preferences"][0]["status"], "deleted")
        with self.assertRaises(PermissionError):
            self.delegate("again", revision=1)
        with self.app.store._transaction() as db:
            rows = list(db.iterdump())
            self.assertNotIn(SECRET, str(rows))
            self.assertNotIn("先看手机", str(rows))

    def test_s06_only_one_edit_can_replace_current_revision(self):
        apps = [Local(self.path), Local(self.path)]
        gate = Barrier(2)
        def edit(n):
            gate.wait(timeout=5)
            try:
                apps[n].command(dict(action="preference", op=str(n), expert="e1", project="p1",
                                     revision=0, rights=3, expires=self.now+500, text=str(n)))
                return 1
            except IntentConflict:
                return 0
        with ThreadPoolExecutor(2) as pool:
            self.assertEqual(sum(pool.map(edit, [0, 1])), 1)

    def test_s06_revoked_between_confirmation_and_composition(self):
        self.preference()
        self.delegate("read", revision=1)
        self.app.tick()
        self.remove()
        self.preference("replacement", revision=2, text="不要替换原任务输入")
        t = self.settle()[0]
        self.assertEqual((t["state"], t["used"], t["preference"]), ("completed", False, None))

    def test_s06_expiry_and_principal_scope(self):
        self.preference()
        self.app.store.provision_project(RECIPIENT, "p1")
        other = Experts(self.app.store, RECIPIENT)
        other.provision()
        with self.app.store._transaction() as db:
            self.assertIsNone(other.recall(db, "e1", "p1", 1))
            self.assertFalse(other.preferences(db))
        expired = Store(self.app.store.path, clock=lambda: self.now + 1000)
        other = Experts(expired, self.app.experts.owner)
        with expired._transaction() as db:
            self.assertIsNone(other.recall(db, "e1", "p1", 1))
        other.expire()
        self.assertNotIn(SECRET, str(Local(self.path).state()))

    def test_s07_p2_share_only_fixed_body(self):
        self.preference(project="p2")
        task = self.delegate("d", project="p2", revision=1)
        self.assertEqual(self.settle()[0]["preference"], SECRET)
        v = self.app.command(dict(action="preview", op="v", task=task))
        s = self.app.command(dict(action="share", op="s", task=task,
                                  preview=v["preview_id"], expires=self.now+100))
        self.assertNotIn(SECRET, str(self.app.inbox.read(s["target"])))
        self.app.command(dict(action="unshare", op="u", share=s["target"]))
        self.assertEqual(self.app.inbox.count(), 0)

    def test_paused_executor_and_independent_approval(self):
        self.app = Local(self.path, available=False)
        key = self.delegate("d", project="p2", mode="approval")
        paused = self.settle()[0]
        self.assertEqual((paused["state"], paused["calls"]), ("queued", 0))
        self.app = Local(self.path)
        task = self.settle()[0]
        self.assertEqual(task["run_id"], paused["run_id"])
        self.app.command(dict(action="approve", task=key, op="approve",
                              request=task["approval"]["request_id"], expires=self.now+100))
        done = self.settle()[0]
        self.assertEqual((done["calls"], done["writes"], done["state"]), (1, 1, "completed"))

    def test_missing_reference_is_not_substituted_and_next_run_proceeds(self):
        key = self.delegate("incomplete")
        self.app.tick()
        project = self.app.project
        task = project.snapshot(key)
        project.record(key, task.run_id, 3, "completed", result=self.app.executor.query(task))
        with self.app.store._transaction(write=True) as db:
            db.execute("UPDATE results SET sources=? WHERE run_id=?", ('["C","D"]', task.run_id))
        self.delegate("next", project="p2")
        missing, next_task = self.settle()
        self.assertEqual((missing["sources"], missing["artifact"]), ((), None))
        self.assertIsNotNone(next_task["artifact"])
        with self.assertRaises(PermissionError):
            self.app.command(dict(action="preview", op="v", task=key))

    def test_s08_expired_grant_issues_distinct_reconfirmation(self):
        key = self.delegate("ask", mode="approval")
        req = self.settle()[0]["approval"]["request_id"]
        self.app.command(dict(action="approve", task=key, request=req, op="yes", expires=self.now+60))
        self.app = Local(self.path, clock=lambda: self.now + 60)
        self.app.tick()
        t = self.app.state()["tasks"][0]
        self.assertEqual((t["state"], t["renewal"], t["writes"]), ("waiting", True, 0))
        self.assertNotEqual(req, t["approval"]["request_id"])

    def test_s09_after_write_unknown_does_not_block_next_project(self):
        key = self.delegate("first", mode="approval")
        req = self.settle()[0]["approval"]["request_id"]
        self.app.command(dict(action="approve", task=key, request=req, op="yes", expires=self.now+60))
        self.app.controls.execute_once(key, req, *WRITE)
        with closing(self.app.executor._connect()) as db, db:
            db.execute("UPDATE effects SET visible=0")
        self.delegate("other", project="p2")
        self.app = Local(self.path)
        unknown, other = self.settle()
        self.assertEqual((unknown["state"], unknown["writes"], unknown["calls"]), ("unknown", 1, 1))
        self.assertEqual((other["state"], other["calls"]), ("completed", 1))
        with closing(self.app.executor._connect()) as db, db:
            db.execute("UPDATE effects SET visible=1")
        recovered = self.settle()[0]
        self.assertEqual((recovered["state"], recovered["writes"]), ("completed", 1))

    def test_upgrade_preserves_v3_queued_and_published_records(self):
        self.delegate("old")
        old = self.settle()[0]
        self.delegate("queued")
        # Recreate the v3 boundary without touching any real user directory.
        with self.app.store._transaction(write=True) as db:
            for name in ("expert_inputs", "preferences", "expert_receipts", "experts"):
                db.execute("DROP TABLE " + name)
            db.execute("PRAGMA user_version=3")
        self.app = Local(self.path)
        restored, queued = self.settle()
        self.assertEqual((restored["artifact"], restored["calls"]), (old["artifact"], 1))
        self.assertEqual((queued["state"], queued["calls"], queued["preference"]), ("completed", 1, None))
        self.assertEqual(self.delegate("old"), old["task_id"])

    def test_v3_upgrade_is_atomic(self):
        store = Store(self.path / "old.sqlite")
        with closing(sqlite3.connect(store.path)) as db, db:
            for statement in _SCHEMA + PROJECT_SCHEMA + CONTROL_SCHEMA + SHARE_SCHEMA:
                db.execute(statement)
            db.execute("PRAGMA application_id=1095976018")
            db.execute("PRAGMA user_version=3")
            db.execute("CREATE TABLE preferences(broken)")
        with self.assertRaises(sqlite3.OperationalError):
            store.initialize()
        with closing(sqlite3.connect(store.path)) as db, db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (3,))
            self.assertFalse(db.execute("PRAGMA table_info(experts)").fetchall())
            db.execute("DROP TABLE preferences")
        store.initialize()
        with store._transaction() as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (5,))
