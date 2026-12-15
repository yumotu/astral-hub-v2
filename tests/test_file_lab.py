import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from astral import file_lab
from astral.local import Local, IntentConflict

SPACE = "mac_notes"
NAME = file_lab.SAMPLE


class Files(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.now = 10000
        self.app = self.open()
        self.path = self.app.files.root / SPACE / NAME
        self.original = self.path.read_bytes()

    def open(self):
        return Local(self.dir, file_lab_enabled=True, clock=lambda: self.now)

    def view(self, space=SPACE):
        return self.app.files.view(space)

    def latest(self, space=SPACE):
        return self.view(space)["requests"][0]

    def preview(self, mode="modify", text="改稿\n", name=NAME, space=SPACE):
        view = self.view(space)
        current = next((f for f in view["files"] if f["name"] == name), {})
        return dict(action="file_preview", op=uuid4().hex, mode=mode, space=space, name=name,
                    revision=view["revision"], base=current.get("version", "absent"), text=text)

    def act(self, action, request=None, **extra):
        r = request or self.latest()
        return dict(action="file_" + action, op=uuid4().hex, space=r["space"], request=r["id"],
                    proof=r["proof"], **extra)

    def approve(self, cmd=None):
        self.app.command(cmd or self.preview())
        self.app.command(self.act("approve"))
        self.assertEqual(self.latest()["state"], "approved")

    def test_default_off_and_scope(self):
        cmd = self.preview()
        with self.assertRaises(PermissionError):
            Local(self.dir).command(cmd)
        self.assertIsNone(Local(self.dir).state()["fileSpaces"])
        for name in ("../a.txt", "/tmp/example.md", "a/b.txt", "a.py", ".hidden.md", "a.md\n"):
            with self.assertRaises(ValueError):
                self.app.command(dict(cmd, name=name))
        with self.assertRaises(PermissionError):
            self.app.command(dict(cmd, space="outside"))
        self.app.command(cmd)
        request = self.act("approve")
        for change in (dict(space="windows_notes"), dict(proof="wrong")):
            with self.assertRaises(PermissionError):
                self.app.command(dict(request, **change))
        for change in (dict(text="替换内容"), dict(action="service_start")):
            with self.assertRaises(ValueError):
                self.app.command(dict(request, **change))
        with self.assertRaises(IntentConflict):
            self.app.command(self.act("apply"))
        self.assertEqual(self.path.read_bytes(), self.original)

    def test_blocked_targets_and_missing_folder(self):
        other = self.dir / "outside.txt"
        other.write_text("不应显示")
        self.path.unlink()
        self.path.symlink_to(other)
        self.assertNotIn("不应显示", str(self.view()))
        self.assertTrue(any(f.get("blocked") for f in self.view()["files"]))
        self.path.unlink()
        os.link(other, self.path)
        self.assertNotIn("不应显示", str(self.view()))
        self.path.unlink()
        self.path.write_bytes(b"\xff")
        self.assertTrue(any(f.get("blocked") for f in self.view()["files"]))
        self.path.parent.rename(self.dir / "old")
        self.path.parent.mkdir()
        with self.assertRaises(PermissionError):
            self.view()
        self.assertEqual(other.read_text(), "不应显示")

    def test_preview_decline_expire_and_cancel(self):
        cmd = self.preview()
        self.assertEqual(self.app.command(cmd), self.app.command(cmd))
        self.assertEqual(len(self.view()["requests"]), 1)
        with self.assertRaises(IntentConflict):
            self.app.command(dict(cmd, text="改动"))
        with self.assertRaises(ValueError):
            self.app.command(self.preview(text=self.original.decode()))
        self.assertEqual(self.latest()["rows"][-1], ["+", None, 1, "改稿\n"])
        self.app.command(self.act("reject"))
        with self.assertRaises(IntentConflict):
            self.app.command(self.act("approve"))
        self.approve()
        self.app.command(self.act("cancel"))
        with self.assertRaises(IntentConflict):
            self.app.command(self.act("apply"))
        self.approve()
        self.now += file_lab.TTL
        self.assertEqual(self.latest()["state"], "expired")
        with self.assertRaises(IntentConflict):
            self.app.command(self.act("apply"))
        self.assertEqual(self.path.read_bytes(), self.original)

    def test_concurrent_delivery_and_restart(self):
        self.approve()
        other = self.open()
        cmd = self.act("apply")
        windows = (self.app.files.root / "windows_notes" / NAME)
        untouched = windows.read_bytes()
        with patch.object(file_lab, "write_once", wraps=file_lab.write_once) as write:
            with ThreadPoolExecutor(4) as pool:
                delivered = list(pool.map(lambda h: h.command(cmd), [other, self.app] * 3))
            self.assertEqual(len({r["target"] for r in delivered}), 1)
            self.open().command(cmd)
            with self.assertRaises(IntentConflict):
                self.app.command(self.act("apply"))
            self.assertEqual(write.call_count, 1)
        self.assertEqual(self.latest()["writes"], 1)
        self.assertEqual(self.latest()["observed"], file_lab.digest(self.path.read_text()))
        self.assertEqual(windows.read_bytes(), untouched)

    def test_changed_target_requires_fresh_review(self):
        self.approve()
        apply = self.act("apply")
        self.path.write_text("其他人已修改")
        with self.assertRaises(IntentConflict):
            self.app.command(apply)
        self.assertEqual(self.latest()["state"], "conflict")
        self.path.write_bytes(self.original)
        with self.assertRaises(IntentConflict):
            self.app.command(apply)
        self.assertEqual(self.path.read_bytes(), self.original)

    def test_terminal_reasons_survive_refresh_regrant_and_clock_rollback(self):
        self.approve()
        expired = self.act("apply")
        self.now += file_lab.TTL
        with self.assertRaises(IntentConflict):
            self.app.command(expired)
        self.now -= 20
        self.assertEqual(self.latest()["state"], "expired")
        with self.assertRaises(IntentConflict):
            self.app.command(expired)
        self.approve()
        self.path.write_text("另一版本")
        self.assertEqual(self.app.state()["fileSpaces"][0]["active"], 0)
        self.app.command(dict(action="file_access", op="off", space=SPACE, revision=1, mode="revoke"))
        self.app.command(dict(action="file_access", op="on", space=SPACE, revision=2, mode="grant"))
        self.assertEqual([r["state"] for r in self.view()["requests"]], ["conflict", "expired"])

    def test_revoked_after_claim_and_regranted(self):
        self.approve()
        execute = self.app.files._execute

        def revoke(cmd):
            self.open().command(dict(action="file_access", op="stop", revision=1, mode="revoke", space=SPACE))
            execute(cmd)
        with patch.object(self.app.files, "_execute", side_effect=revoke):
            self.app.command(self.act("apply"))
        self.assertEqual(self.view()["files"], [])
        self.assertEqual(self.view()["requests"], [])
        self.app.command(dict(action="file_access", op="resume", revision=2, mode="grant", space=SPACE))
        self.assertEqual(self.latest()["state"], "cancelled")
        self.assertEqual(self.latest()["writes"], 0)
        self.assertEqual(self.path.read_bytes(), self.original)

    def test_crash_after_write_before_receipt(self):
        self.approve()
        cmd = self.act("apply")
        real = file_lab.write_once

        def stop(*args):
            real(*args)
            raise OSError("interrupted")
        with patch.object(file_lab, "write_once", side_effect=stop) as call:
            with self.assertRaises(OSError):
                self.app.command(cmd)
            self.open().command(cmd)
            self.assertEqual(call.call_count, 1)
        self.assertEqual(self.path.read_text(), "改稿\n")
        self.assertEqual(self.latest()["state"], "unknown")
        self.assertIsNone(self.latest()["writes"])
        self.app.command(self.act("check"))
        self.assertEqual(self.latest()["observed"], self.latest()["afterSha"])
        self.assertEqual(self.latest()["state"], "unknown")

    def test_empty_workspace_and_new_restore_approval(self):
        space = "mac_review"
        self.assertEqual(self.view(space)["files"], [])
        cmd = self.preview("create", "", "空白.txt", space)
        self.app.command(cmd)
        self.app.command(self.act("approve", self.latest(space)))
        self.app.command(self.act("apply", self.latest(space)))
        self.assertEqual(self.view(space)["files"][0]["text"], "")
        self.approve(self.preview("remove", ""))
        self.app.command(self.act("apply"))
        self.assertFalse(self.path.exists())
        old = self.latest()
        self.app.command(self.act("restore"))
        self.assertEqual(self.latest()["parent"], old["id"])
        self.assertEqual(self.latest()["state"], "pending")
        with self.assertRaises(IntentConflict):
            self.app.command(self.act("apply"))
        self.app.command(self.act("approve"))
        self.app.command(self.act("apply"))
        self.assertEqual(self.path.read_bytes(), self.original)
        self.assertEqual(len(self.view()["requests"]), 2)
