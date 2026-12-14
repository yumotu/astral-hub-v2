import sqlite3
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from threading import Barrier

from astral.delegation import Intent, IntentConflict, PROJECT_SCHEMA
from astral.sharing import Shared
from astral.store import Principal, Store, _SCHEMA

TARGET = ("d1", "write", "p1/report@1")
INTENT = Intent("整理", "1", "read", "e1", ("private-a", "private-b"))


def race(*actions):
    barrier = Barrier(len(actions))

    def invoke(action):
        barrier.wait(timeout=10)
        try:
            return action()
        except PermissionError:
            return "denied"

    with ThreadPoolExecutor(max_workers=len(actions)) as pool:
        return list(pool.map(invoke, actions))


class ControlsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.now = 100
        self.store = Store(Path(tmp.name) / "local.db", lambda: self.now)
        self.store.initialize()
        self.a = Principal("i1", "a")
        self.b = Principal("i1", "b")
        self.other = Principal("i2", "b")
        self.projects = []
        for owner, name in ((self.a, "p1"), (self.a, "p2"), (self.b, "p1"),
                            (Principal("i2", "a"), "p1"), (self.other, "p1")):
            self.store.provision(owner)
            self.store.provision_project(owner, name)
            self.projects.append(self.store.project(owner, name))
        self.p = self.projects[0]
        self.c = self.p.controls
        self.inbox = self.store.inbox(self.b)
        self.t = self.p.confirm("delegate", "o", INTENT).task_id
        self.r = self.p.claim(self.t).run_id

    def ask(self):
        return self.c.request("req", self.t, *TARGET).target

    def grant(self):
        req = self.ask()
        self.c.approve("yes", self.t, req, 110)
        return req

    def complete(self):
        return self.p.record(self.t, self.r, 3, "completed", result="result-1")

    def share(self):
        self.complete()
        self.c.publish("edit", self.t, "标题", "正文A")
        preview = self.c.preview(self.t)
        self.assertEqual((preview.version, preview.title, preview.body), (1, "标题", "正文A"))
        return preview, self.c.share("send", self.t, preview.preview_id, "b", 110).target

    def test_b01_closed_rejected_and_confirmed(self):
        req = self.ask()
        self.assertEqual(self.p.tasks(), [self.p.snapshot(self.t)])
        self.assertEqual(self.p.snapshot(self.t).state, "waiting")
        self.assertEqual(self.p.events(self.t)[-1].state, "running")
        self.assertIsNone(self.c.lookup("yes"))
        self.assertEqual(self.p.record(self.t, self.r, 3, "running").state, "waiting")
        self.c.reject("no", self.t, req)
        task = self.p.snapshot(self.t)
        self.assertTrue(task.cancel_requested)
        self.assertEqual(task.approval.status, "rejected")
        self.assertEqual(task.state, "waiting")
        with self.assertRaises(PermissionError):
            self.c.approve("yes", self.t, req, 110)
        with self.assertRaises(PermissionError):
            self.c.execute_once(self.t, req, *TARGET)
        final = self.p.record(self.t, self.r, 4, "cancelled", "0 writes")
        self.assertEqual((final.state, final.detail), ("cancelled", "0 writes"))
        self.assertEqual(self.c.writes(self.t), [])

    def test_cancel_queued_blocks_dispatch_until_receipt(self):
        t = self.p.confirm("delegate", "two", INTENT)
        self.c.cancel("stop", t.task_id)
        self.assertIsNone(self.p.claim(t.task_id))
        self.assertEqual(self.p.snapshot(t.task_id).state, "queued")
        self.assertEqual(self.p.record(t.task_id, t.run_id, 2, "cancelled").state, "cancelled")

    def test_b01_cancel_racing_completion_keeps_real_effects(self):
        req = self.grant()
        self.c.execute_once(self.t, req, *TARGET)
        cancel, _ = race(lambda: self.c.cancel("stop", self.t), self.complete)
        task = self.p.snapshot(self.t)
        self.assertEqual((task.state, task.result), ("completed", "result-1"))
        self.assertEqual(task.cancel_requested, cancel.outcome == "cancel_requested")
        self.assertEqual(self.c.lookup("stop"), cancel)
        self.assertEqual(self.c.writes(self.t), [(req, *TARGET)])

    def test_cancel_running_blocks_write_but_allows_completion(self):
        req = self.grant()
        self.c.cancel("stop", self.t)
        task = self.p.snapshot(self.t)
        self.assertTrue(task.cancel_requested)
        self.assertEqual(task.state, "running")
        with self.assertRaises(PermissionError):
            self.c.execute_once(self.t, req, *TARGET)
        self.assertEqual(self.complete().result, "result-1")
        self.assertEqual(self.c.writes(self.t), [])

    def test_approval_race_and_control_conflict(self):
        req = self.ask()
        outcomes = race(lambda: self.c.approve("a1", self.t, req, 110),
                        lambda: self.c.reject("a2", self.t, req))
        self.assertEqual(outcomes.count("denied"), 1)
        self.assertEqual(self.ask(), req)
        with self.assertRaises(IntentConflict):
            self.c.request("req", self.t, "d2", *TARGET[1:])
        with self.assertRaises(IntentConflict):
            self.c.cancel("req", self.t)
        self.assertFalse(self.c.writes(self.t))

    def test_s08_expiry_reconfirm_and_revoke(self):
        req = self.grant()
        for wrong in (("d2", *TARGET[1:]), ("d1", "start", TARGET[2]), ("d1", "write", "p2")):
            with self.assertRaises(PermissionError):
                self.c.execute_once(self.t, req, *wrong)
        self.now = 110
        self.assertEqual(self.p.snapshot(self.t).state, "waiting")
        self.assertEqual(self.p.tasks()[0].approval.status, "expired")
        for device in ("d2", "d1"):
            with self.assertRaises(PermissionError):
                self.c.execute_once(self.t, req, device, *TARGET[1:])
        self.assertEqual(self.c.writes(self.t), [])
        self.assertEqual(self.c.approve("yes", self.t, req, 110), self.c.lookup("yes"))
        with self.assertRaises(IntentConflict):
            self.c.approve("yes", self.t, req, 120)
        new = self.c.request("new", self.t, *TARGET).target
        self.c.approve("renew", self.t, new, 120)
        with self.assertRaises(PermissionError):
            self.c.execute_once(self.t, req, *TARGET)
        self.c.revoke("stop", self.t, new)
        for key in (req, new):
            with self.assertRaises(PermissionError):
                self.c.execute_once(self.t, key, *TARGET)
        self.assertEqual(self.c.writes(self.t), [])

    def test_revoke_racing_write_and_completion(self):
        req = self.grant()
        revoke, effect, _ = race(lambda: self.c.revoke("stop", self.t, req),
                                 lambda: self.c.execute_once(self.t, req, *TARGET), self.complete)
        self.assertEqual(self.c.writes(self.t), [] if effect == "denied" else [(req, *TARGET)])
        self.assertEqual(revoke == "denied", effect != "denied")
        self.assertEqual(self.p.snapshot(self.t).state, "completed")

    def test_concurrent_consumption_restart_and_no_replay(self):
        req = self.grant()
        effect = lambda: self.c.execute_once(self.t, req, *TARGET)
        self.assertEqual(race(*([effect] * 12)).count("denied"), 11)
        self.assertEqual(self.c.writes(self.t), [(req, *TARGET)])
        subprocess.run([sys.executable, "-c", """
import sys
from pathlib import Path
from astral.store import Store, Principal
store = Store(Path(sys.argv[1]), lambda: 101)
store.initialize()
c = store.project(Principal("i1", "a"), "p1").controls
t, req = sys.argv[2:4]
assert c.lookup("yes") == c.approve("yes", t, req, 110)
try:
    c.execute_once(t, req, *sys.argv[4:])
except PermissionError:
    pass
else:
    raise AssertionError("replay")
assert len(c.writes(t)) == 1
""", str(self.store.path), self.t, req, *TARGET], check=True, timeout=15)

    def test_control_scope_isolation(self):
        req = self.grant()
        for project in self.projects[1:]:
            c = project.controls
            self.assertIsNone(c.lookup("yes"))
            for fn, args in ((c.cancel, ("stop", self.t)), (c.revoke, ("rev", self.t, req)),
                             (c.writes, (self.t,)), (c.execute_once, (self.t, req, *TARGET))):
                with self.assertRaises(PermissionError):
                    fn(*args)
        self.assertFalse(self.c.writes(self.t))

    def test_s07_b03_stale_preview_and_delayed_delivery(self):
        preview, link = self.share()
        sub = self.inbox.subscribe(link)
        old = sub.poll()
        self.assertEqual(old, Shared(link, "标题", "正文A"))
        self.assertEqual(sub.deliver(old), old)
        self.assertEqual(self.inbox.items("正文"), [old])
        self.assertEqual(self.inbox.count("正文"), 1)
        self.c.publish("edit2", self.t, "新", "正文B")
        self.assertEqual(self.inbox.count("正文B"), 0)
        self.assertEqual(self.inbox.read(link), old)
        with self.assertRaises(PermissionError):
            self.c.share("new", self.t, preview.preview_id, "b", 120)
        new = self.c.share("new", self.t, self.c.preview(self.t).preview_id, "b", 120)
        self.assertEqual(self.inbox.read(new.target).body, "正文B")
        self.assertIsNone(sub.deliver(self.inbox.read(new.target)))
        other = Store(self.store.path, lambda: 105).project(self.a, "p1").controls
        other.unshare("undo", link)
        self.assertIsNone(sub.deliver(old))
        self.assertIsNone(sub.content)
        self.assertFalse(sub.active)
        self.assertEqual(self.inbox.count(), 1)
        self.assertEqual(self.inbox.items("正文A"), [])
        self.assertEqual(self.c.share("send", self.t, preview.preview_id, "b", 110).target, link)
        with self.assertRaises(PermissionError):
            self.inbox.read(link)
        self.assertEqual(self.p.snapshot(self.t).sources, INTENT.sources)

    def test_share_expiry_close_and_scope(self):
        preview, link = self.share()
        for project in self.projects[1:]:
            with self.assertRaises(PermissionError):
                project.controls.unshare("undo", link)
            with self.assertRaises(PermissionError):
                project.controls.preview(self.t)
        for owner in (self.a, self.other):
            inbox = self.store.inbox(owner)
            self.assertEqual(inbox.items(), [])
            with self.assertRaises(PermissionError):
                inbox.read(link)
        with self.assertRaises(IntentConflict):
            self.c.share("send", self.t, preview.preview_id, "a", 110)
        sub = self.inbox.subscribe(link)
        old = sub.content
        sub.close()
        self.assertIsNone(sub.deliver(old))
        sub = self.inbox.subscribe(link)
        self.now = 110
        self.assertFalse(sub.active)
        self.assertIsNone(sub.content)
        self.assertIsNone(sub.deliver(old))
        self.assertEqual(self.inbox.count(), 0)
        with self.assertRaises(PermissionError):
            self.inbox.read(link)

    def test_upgrade_v2_preserves_tasks_and_rolls_back_failed_upgrade(self):
        path = self.store.path.with_name("v2.db")
        store = Store(path)
        with closing(sqlite3.connect(path)) as db, db:
            for statement in _SCHEMA + PROJECT_SCHEMA:
                db.execute(statement)
            db.execute("PRAGMA application_id=1095976018")
            db.execute("PRAGMA user_version=2")
            db.execute("INSERT INTO main_chats VALUES ('i1','a','pa','chat','')")
            db.execute("INSERT INTO projects VALUES ('i1','a','p1')")
            db.execute("INSERT INTO operations VALUES ('i1','a','p1','act','o',?,'t')", (INTENT.encode(),))
            db.execute("INSERT INTO tasks VALUES ('t','e1')")
            db.execute("INSERT INTO runs VALUES ('r','t',0)")
            db.execute("INSERT INTO events VALUES ('r',1,'completed','')")
            db.execute("""INSERT INTO results VALUES ('r','result','["private-a","private-b"]')""")
            db.execute("CREATE TABLE shares(x)")
        with self.assertRaises(sqlite3.OperationalError):
            store.initialize()
        with closing(sqlite3.connect(path)) as db, db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (2,))
            self.assertEqual(len(db.execute("PRAGMA table_info(runs)").fetchall()), 3)
            db.execute("DROP TABLE shares")
        race(store.initialize, store.initialize)
        project = store.project(self.a, "p1")
        task = project.lookup("act", "o")
        self.assertEqual((task.result, task.sources, task.cancel_requested), ("result", INTENT.sources, False))
        project.controls.publish("pub", "t", "标题", "正文")
        with store._transaction() as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (5,))
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_rollback_between_effect_and_consumption(self):
        req = self.grant()
        with self.store._transaction(write=True) as db:
            db.execute("""CREATE TRIGGER interrupt BEFORE UPDATE OF status ON approvals
                WHEN NEW.status='consumed' BEGIN SELECT RAISE(ABORT, 'interrupted'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.c.execute_once(self.t, req, *TARGET)
        self.assertEqual(self.c.writes(self.t), [])
        self.assertEqual(self.p.snapshot(self.t).approval.status, "approved")
        with self.store._transaction(write=True) as db:
            db.execute("DROP TRIGGER interrupt")
        self.c.execute_once(self.t, req, *TARGET)
        self.assertEqual(self.c.writes(self.t), [(req, *TARGET)])

    def test_share_concurrent_retry_and_revoke_from_new_process(self):
        self.complete()
        self.c.publish("edit", self.t, "title", "A")
        preview = self.c.preview(self.t)
        send = lambda: self.c.share("send", self.t, preview.preview_id, "b", 110)
        receipts = race(*([send] * 8))
        self.assertEqual(len(set(receipts)), 1)
        self.assertEqual(self.inbox.count(), 1)
        link = receipts[0].target
        sub = self.inbox.subscribe(link)
        old = sub.poll()
        subprocess.run([sys.executable, "-c", """
import sys
from pathlib import Path
from astral.store import Store, Principal
store = Store(Path(sys.argv[1]), lambda: 105)
c = store.project(Principal("i1", "a"), "p1").controls
link = c.lookup("send").target
assert store.inbox(Principal("i1", "b")).read(link).body == "A"
c.unshare("undo", link)
""", str(self.store.path)], check=True, timeout=15)
        self.assertEqual(self.c.lookup("undo"), self.c.unshare("undo", link))
        self.assertEqual(send(), receipts[0])
        self.assertFalse(sub.active)
        self.assertIsNone(sub.deliver(old))
        self.assertEqual(self.inbox.count(), 0)
        self.assertEqual(self.inbox.items(), [])

    def test_same_device_different_request_cannot_borrow_grant(self):
        req = self.grant()
        second = self.p.confirm("delegate", "second", INTENT)
        self.p.claim(second.task_id)
        other = self.c.request("new", second.task_id, *TARGET).target
        with self.assertRaises(PermissionError):
            self.c.execute_once(second.task_id, req, *TARGET)
        with self.assertRaises(PermissionError):
            self.c.approve("bad", self.t, other, 110)
        self.assertIsNone(self.c.lookup("bad"))
        self.assertEqual(self.c.writes(second.task_id), [])
        self.assertEqual(self.c.writes(self.t), [])
