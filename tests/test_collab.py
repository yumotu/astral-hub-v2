import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from astral.local import Local, IntentConflict


class Collaboration(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.app = Local(self.path)
        self.delegate("first")

    def delegate(self, op, project="p1", **kwargs):
        self.app.command(dict(action="delegate", text="仅限本人" + op, mode="read", op=op,
                              project=project, expert="e1", revision=0, **kwargs))
        self.app.tick()
        self.app.tick()

    def invite(self, role="comment"):
        preview = self.app.state()["collaboration"]["projects"]["p1"]
        return dict(op="invite", action="member_invite", role=role, project="p1",
                    proof=preview["proofs"][role])

    def test_versioned_preview_and_independent_access(self):
        old = self.invite()
        self.delegate("second")
        with self.assertRaises(IntentConflict):
            self.app.command(old)
        cmd = self.invite()
        with self.assertRaises(IntentConflict):
            self.app.command(dict(cmd, role="read"))
        key = self.app.command(cmd)["target"]
        self.assertFalse(self.app.member(key)["items"])
        self.delegate("later")
        self.delegate("private", "p2")
        self.app.command(dict(action="member_accept", op="accept", invite=key))
        guest = self.app.member(key)
        self.assertEqual(len(guest["items"]), 2)
        for text in ("仅限本人", "device", "sources", "run_id", "task_id", "preference"):
            self.assertNotIn(text, json.dumps(guest, ensure_ascii=False))
        self.assertEqual(set(guest["items"][0]), {"title", "body", "version"})
        with self.assertRaises(PermissionError):
            Local(self.path / "other").member(key)
        task = self.app.state()["tasks"][0]
        self.app.project.controls.publish("next", task["task_id"], "第二版本", "新内容")
        self.assertEqual(len(self.app.member(key)["items"]), 1)
        self.assertNotIn("新内容", str(self.app.member(key)))

    def test_revocation_closes_notes_and_replay(self):
        key = self.app.command(self.invite())["target"]
        comment = dict(action="member_comment", invite=key, op="note", text="请核对第二段")
        with self.assertRaises(PermissionError):
            self.app.command(comment)
        self.app.command(dict(action="member_accept", op="join", invite=key))
        other = Local(self.path)
        with ThreadPoolExecutor(2) as pool:
            list(pool.map(lambda h: h.command(comment), [self.app, other]))
        self.assertEqual(len(self.app.member(key)["notes"]), 1)
        with self.assertRaises(IntentConflict):
            other.command(dict(comment, text="重复操作"))
        revoke = dict(action="member_revoke", invite=key, op="stop")
        self.assertEqual(self.app.command(revoke), other.command(revoke))
        with self.assertRaises(PermissionError):
            other.command(dict(comment, op="replay"))
        with self.assertRaises(PermissionError):
            Local(self.path).member(key)
        fresh = self.app.command(dict(self.invite(), op="again"))["target"]
        self.assertNotEqual(key, fresh)
        self.assertEqual(self.app.member(fresh)["notes"], [])

    def test_read_only_and_empty(self):
        empty = Local(self.path / "empty")
        with self.assertRaises(IntentConflict):
            empty.command(self.invite())
        key = self.app.command(self.invite("read"))["target"]
        self.app.command(dict(action="member_accept", op="join", invite=key))
        with self.assertRaises(PermissionError):
            self.app.command(dict(action="member_comment", invite=key, op="bad", text="只读"))
        with self.assertRaises(ValueError):
            self.app.command(dict(action="member_accept", op="join", invite=key, role="comment"))

    def test_original_lookup_and_copy_dedup(self):
        self.delegate("same")
        self.delegate("reader", executor="Reader")
        a, b, c = self.app.state()["tasks"]
        self.assertEqual(a["artifact"], b["artifact"])
        self.assertNotEqual(self.app.lookup(a["run_id"])["text"], self.app.lookup(b["run_id"])["text"])
        with self.assertRaises(PermissionError):
            self.app.lookup(c["run_id"])
        proof = self.app.state()["collaboration"]["links"][a["task_id"]]["proof"]
        cmd = dict(action="native_copy", op="copy", task=a["task_id"], version=1, proof=proof)
        with self.assertRaises(IntentConflict):
            self.app.command(dict(cmd, task=b["task_id"]))
        key = self.app.command(cmd)["target"]
        self.assertEqual(self.app.command(dict(cmd, op="other"))["target"], key)
        self.assertNotEqual(key, a["run_id"])
        self.app.command(dict(action="route_scene", op="down", scene="offline", revision=0))
        with self.assertRaises(PermissionError):
            self.app.lookup(a["run_id"])
        copy = Local(self.path).lookup(key)
        self.assertIsNone(copy["origin"])
        self.assertNotIn("text", copy)
        self.assertNotIn("sources", copy)
        self.assertEqual(copy["artifact"], a["artifact"])
        self.app.project.controls.publish("next", a["task_id"], "更新", "已过期")
        with self.assertRaises(PermissionError):
            self.app.lookup(key)
        with self.assertRaises(IntentConflict):
            self.app.command(dict(cmd, op="stale"))
        self.assertEqual([t["calls"] for t in self.app.state()["tasks"]], [1, 1, 1])
