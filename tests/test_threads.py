"""The first accepted delegation binds one expert to the entire conversation."""
import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from unittest.mock import patch

from astral.delegation import IntentConflict
from astral.experts import TEMPLATE
from astral.local import Local


def request(op, expert="e1", thread="main", project="p1"):
    return dict(action="delegate", op=op, mode="read", text="整理摘要", project=project,
                expert=expert, revision=0, thread=thread)


class ThreadTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name)
        self.app = Local(self.path)
        self.app.command(dict(action="import", template=json.dumps(TEMPLATE), op="new"))

    def test_competing_first_confirmations_bind_only_one_expert(self):
        hosts = [self.app, Local(self.path)]
        gate = Barrier(2)

        def compete(n):
            cmd = request(str(n), "e" + str(n + 1))
            gate.wait(timeout=5)
            try:
                return hosts[n].command(cmd)["task"]
            except IntentConflict:
                return None

        with ThreadPoolExecutor(2) as pool:
            replies = list(pool.map(compete, [0, 1]))
        self.assertEqual(replies.count(None), 1)
        self.app.tick()
        self.app.tick()
        state = self.app.state()
        self.assertEqual(len(state["messages"]), 1)
        self.assertEqual([t["calls"] for t in state["tasks"]], [1])

    def test_cancel_and_restart_do_not_release_binding(self):
        self.app.command(dict(action="message", op="pa", text="普通消息"))
        first = self.app.command(request("one", "e2"))
        self.app.command(dict(action="cancel", op="stop", task=first["task"]))
        self.app.tick()
        app = Local(self.path)
        with self.assertRaises(IntentConflict):
            app.command(request("other", "e1", project="p2"))
        with self.assertRaises(IntentConflict):
            app.command(dict(action="delegate", op="legacy", mode="read", text="旧请求"))
        self.assertEqual(first, app.command(request("one", "e2")))
        with self.assertRaises(IntentConflict):
            app.command(request("one", "e2", "different"))
        app.command(request("same", "e2", project="p2"))
        app.command(request("other", "e1", "second"))
        self.assertEqual([m["thread"] for m in app.state()["messages"]],
                         ["main", "main", "main", "second"])

    def test_failed_transaction_does_not_bind(self):
        with patch("astral.store.Conversation._send", side_effect=ValueError):
            with self.assertRaises(ValueError):
                self.app.command(request("fail"))
        self.app.command(request("ok", "e2"))
        self.assertEqual(len(self.app.state()["tasks"]), 1)

    def test_mixed_v4_history_preserved_without_reassigning(self):
        self.app.command(request("a"))
        self.app.command(request("b", "e2", "second"))
        with self.app.store._transaction(write=True) as db:
            db.execute("ALTER TABLE local_messages RENAME TO newer")
            db.execute("""CREATE TABLE local_messages AS
                SELECT chat_id,position,op,mode,task FROM newer""")
            db.execute("DROP TABLE newer")
            db.execute("PRAGMA user_version=4")
        app = Local(self.path)
        for e in ("e1", "e2"):
            with self.assertRaises(IntentConflict):
                app.command(request("blocked", e))
        app.command(request("ok", "e2", "fresh"))
        self.assertEqual([t["expert"] for t in app.state()["tasks"]], ["e1", "e2", "e2"])
