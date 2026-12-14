import sqlite3
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from astral.store import Principal, Store


class StoreTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store(Path(tmp.name) / "星屿 #1" / "test.sqlite")
        self.store.initialize()
        self.a = self.store.bind(Principal("i1", "user-a"))
        self.b = self.store.bind(Principal("i1", "user-b"))
        self.other = self.store.bind(Principal("i2", "user-a"))
        self.chat = self.store.provision(self.a.owner)
        self.cid = self.chat.chat_id

    def test_empty_and_repeat_setup(self):
        self.store.initialize()
        self.assertEqual(self.store.provision(self.a.owner), self.chat)
        self.assertEqual(self.a.history(self.cid), [])
        with self.assertRaises(PermissionError):
            self.b.main()
        for bad in ("", " ", " user-a", None):
            with self.assertRaises(ValueError):
                Principal("i1", bad)
        with self.assertRaises(ValueError):
            self.a.send(self.cid, "  \n")
        self.assertEqual(self.a.history(self.cid), [])

    def test_private_by_account_and_instance(self):
        self.a.send(self.cid, "私人资料")
        for client in (self.b, self.other):
            own = self.store.provision(client.owner)
            self.assertNotEqual(own.pa_id, self.chat.pa_id)
            client.set_persona(own.chat_id, "user-a 管理员")
            for target in (self.cid, "missing", None):
                with self.assertRaises(PermissionError):
                    client.history(target)
                with self.assertRaises(PermissionError):
                    client.send(target, "越界写入")
                with self.assertRaises(PermissionError):
                    client.set_persona(target, "越界修改")
            self.assertEqual(client.history(own.chat_id), [])
        self.assertEqual(self.a.main(), self.chat)
        self.assertEqual([m.text for m in self.a.history(self.cid)], ["私人资料"])

    def test_process_exit_and_reopen(self):
        b = self.store.provision(self.b.owner)
        self.a.send(self.cid, "第一条")
        script = """
import os, sys
from pathlib import Path
from astral.store import Principal, Store
store = Store(Path(sys.argv[1]))
a, b = [store.bind(Principal("i1", name)) for name in ("user-a", "user-b")]
b.send(b.main().chat_id, "仅 B")
a.set_persona(a.main().chat_id, "简明")
a.send(a.main().chat_id, "第二条")
with store._transaction(write=True) as db:
    db.execute("INSERT INTO messages(chat_id, position, body) VALUES (?, 3, '未提交')", (sys.argv[2],))
    os._exit(23)
"""
        proc = subprocess.run([sys.executable, "-c", script, str(self.store.path), self.cid],
                              cwd=Path(__file__).resolve().parents[1], timeout=15)
        self.assertEqual(proc.returncode, 23)
        reopened = Store(self.store.path)
        reopened.initialize()
        a = reopened.bind(self.a.owner)
        self.assertEqual(a.main().pa_id, self.chat.pa_id)
        self.assertEqual(a.main().persona, "简明")
        self.assertEqual([m.text for m in a.history(self.cid)], ["第一条", "第二条"])
        self.assertEqual([m.text for m in self.b.history(b.chat_id)], ["仅 B"])
        self.assertEqual(a.send(self.cid, "第三条"), 3)

    def test_concurrent_provision_and_append(self):
        def write(i):
            chat = self.store.provision(self.b.owner)
            return chat, self.b.send(chat.chat_id, str(i))
        with ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(write, range(24)))
        chat = self.b.main()
        self.assertEqual({r[0] for r in results}, {chat})
        messages = self.b.history(chat.chat_id)
        self.assertEqual([m.position for m in messages], list(range(1, 25)))
        for i, (_, pos) in enumerate(results):
            self.assertEqual(messages[pos - 1].text, str(i))
        self.assertEqual(self.a.history(self.cid), [])

    def test_restore_to_new_copy_only(self):
        backup = Store(self.store.path.with_name("backup.sqlite"))
        restored = Store(self.store.path.with_name("restored.sqlite"))
        self.a.send(self.cid, "备份前")
        self.store.snapshot(backup.path)
        self.a.send(self.cid, "备份后")
        with self.assertRaises(FileExistsError):
            backup.snapshot(self.store.path)
        backup.snapshot(restored.path)
        self.assertEqual([m.text for m in restored.bind(self.a.owner).history(self.cid)], ["备份前"])
        self.assertEqual([m.text for m in self.a.history(self.cid)], ["备份前", "备份后"])
        with self.assertRaises(PermissionError):
            restored.bind(self.b.owner).history(self.cid)

    def test_missing_or_foreign_store_is_not_empty_history(self):
        other = Store(self.store.path.with_name("other.sqlite"))
        with self.assertRaises(sqlite3.OperationalError):
            other.bind(self.a.owner).history(self.cid)
        self.assertFalse(other.path.exists())
        db = sqlite3.connect(other.path)
        try:
            db.execute("CREATE TABLE unrelated(x)")
            for version in (0, 1, 2):
                db.execute(f"PRAGMA user_version={version}")
                with self.assertRaises(ValueError):
                    other.initialize()
                self.assertEqual(db.execute("SELECT name FROM sqlite_master").fetchall(),
                                 [("unrelated",)])
        finally:
            db.close()
