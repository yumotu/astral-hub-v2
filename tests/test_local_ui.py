import json
import sqlite3
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import Mock, patch

from astral.local import Local, RECIPIENT
from astral.local_ui import Handler, Server


class Simulation(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.app = Local(self.root)

    def delegate(self, op="d", mode="approval"):
        return self.app.command(dict(action="delegate", text="合成委派", mode=mode, op=op))["task"]

    def test_transaction_and_concurrent_confirmation(self):
        with patch("astral.store.Conversation._send", side_effect=ValueError):
            with self.assertRaises(ValueError):
                self.delegate()
        self.assertEqual(self.app.project.tasks(), [])
        with ThreadPoolExecutor(6) as pool:
            tasks = list(pool.map(lambda _: self.delegate(), range(12)))
        self.assertEqual(len(set(tasks)), 1)
        with self.assertRaises(ValueError):
            self.delegate(mode="read")
        self.app.tick()
        other = Local(self.root)
        other.tick()
        state = other.state()
        self.assertEqual(len(state["messages"]), 1)
        self.assertEqual(state["tasks"][0]["calls"], 1)
        self.assertEqual(state["tasks"][0]["state"], "waiting")
        self.assertEqual(Local(self.root / "other").state()["messages"], [])

    def test_mixed_controls_and_restart(self):
        app = self.app
        keys = [self.delegate(str(i)) for i in range(3)]
        app.tick()
        app.tick()
        app.command(dict(action="message", text="独立消息", op="m"))
        for i, action in enumerate(("approve", "reject", "cancel")):
            cmd = dict(action=action, op=action, task=keys[i])
            if i < 2:
                cmd["request"] = app.project.snapshot(keys[i]).approval.request_id
            if not i:
                cmd["expires"] = int(time.time()) + 120
            self.assertEqual(app.command(cmd), app.command(cmd))
        self.assertTrue(app.project.snapshot(keys[1]).cancel_requested)
        app = Local(self.root)
        app.tick()
        app.tick()
        snapshot = app.state()
        self.assertEqual(len(snapshot["messages"]), 4)
        self.assertEqual([t["state"] for t in snapshot["tasks"]], ["completed", "cancelled", "cancelled"])
        self.assertEqual([t["writes"] for t in snapshot["tasks"]], [1, 0, 0])
        self.assertEqual(snapshot["tasks"][0]["sources"], ("A", "B"))
        self.assertEqual(app.store.bind(RECIPIENT).history(app.store.bind(RECIPIENT).main().chat_id), [])

    def test_no_replay_after_lost_claim(self):
        task = self.delegate(mode="read")
        self.app.project.claim(task)
        app = Local(self.root)
        app.tick()
        app.tick()
        t = app.state()["tasks"][0]
        self.assertEqual((t["state"], t["calls"]), ("unknown", 0))

    def test_disconnected_response_and_database_error(self):
        handler = Handler.__new__(Handler)
        handler.send_response = Mock()
        handler.send_header = Mock()
        handler.end_headers = Mock()
        handler.wfile = Mock()
        handler.wfile.write.side_effect = BrokenPipeError
        handler.route = lambda: handler.respond({"ok": True})
        handler.do_GET()
        handler.send_response.assert_called_once_with(200)
        self.assertTrue(handler.close_connection)
        handler.route = Mock(side_effect=sqlite3.OperationalError)
        handler.respond = Mock()
        with patch("builtins.print") as log:
            handler.do_GET()
            log.assert_called_once()
        self.assertEqual(handler.respond.call_args.args[1], 503)

    def test_http_scope_and_revocation(self):
        key = self.delegate(mode="read")
        self.app.tick()
        self.app.tick()
        server = Server(self.root, 0)
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        origin = "http://127.0.0.1:%d" % server.server_port

        def call(status, path="/api/action", body=None, source=origin):
            conn = HTTPConnection(*server.server_address, timeout=3)
            try:
                conn.request("GET" if body is None else "POST", path,
                             json.dumps(body) if body else None,
                             {"Origin": source, "Content-Type": "application/json"})
                response = conn.getresponse()
                self.assertEqual(response.status, status)
                self.assertEqual(response.getheader("Cache-Control"), "no-store")
                return json.loads(response.read())
            finally:
                conn.close()

        call(400, body=dict(action="message", op="x", text="x", account="user-b"))
        call(403, body=dict(action="message", op="x", text="x"), source="null")
        preview = call(200, body=dict(action="preview", op="p", task=key))
        share = call(200, body=dict(action="share", op="s", task=key,
                                    preview=preview["preview_id"], expires=int(time.time())+300))
        path = "/api/inbox/" + share["target"]
        self.assertEqual(call(200, path), dict(share_id=share["target"], title=preview["title"],
                                               body=preview["body"]))
        call(200, body=dict(action="unshare", op="u", share=share["target"]))
        self.assertEqual(set(call(403, path)), {"error"})
        self.assertTrue(call(200, "/api/state")["shares"][0]["revoked"])
        self.assertEqual(Local(self.root).inbox.count(), 0)
