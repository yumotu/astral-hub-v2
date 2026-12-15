from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from uuid import uuid4

from astral.file_lab import TTL, SAMPLE
from astral.local import Local, IntentConflict
from astral.runtime_lab import Child

MAC = "mac_notes"
OTHER = "windows_notes"


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)
        self.now = 10
        self.open()

    def open(self):
        self.app = Local(self.path, clock=lambda: self.now, runtime_lab_enabled=True)
        self.lab = self.app.runtime
        self.addCleanup(self.lab.close)

    def preview(self, kind="service", space=MAC):
        view = self.lab.view(space)
        target = next(t for t in view["targets"] if t["kind"] == kind)
        return dict(action="runtime_preview", space=space, revision=view["revision"],
                    base=target["base"], mode="stop" if target["running"] else "start",
                    kind=kind, op=uuid4().hex)

    def get(self, key):
        return next(r for r in self.lab.view(MAC)["requests"] if r["id"] == key)

    def propose(self, kind="service"):
        return self.get(self.app.command(self.preview(kind))["target"])

    def cmd(self, r, action):
        return dict(action="runtime_"+action, op=uuid4().hex, space=MAC, request=r["id"], proof=r["proof"])

    def approve(self, kind="service"):
        r = self.propose(kind)
        self.app.command(self.cmd(r, "approve"))
        return self.cmd(r, "apply")

    def run_one(self, kind="service"):
        cmd = self.approve(kind)
        self.app.command(cmd)
        return self.get(cmd["request"])

    def access(self, rev, action):
        self.app.command(dict(action="file_access", mode=action, space=MAC,
                              revision=rev, op=uuid4().hex))

    def test_only_owned_children_and_readback(self):
        self.assertFalse(self.lab.children)
        for k in ("process", "service"):
            start = self.run_one(k)
            self.assertEqual(start["state"], "done")
            self.assertTrue(start["after"]["running"])
            self.assertGreater(start["after"]["count"], 0)
            self.assertTrue(self.app.state()["workspaceRuntime"][MAC]["active"])
            self.assertFalse(any(t["running"] for t in self.lab.view(OTHER)["targets"]))
            stop = self.run_one(k)
            self.assertEqual(stop["before"]["instance"], start["id"])
            self.assertEqual(stop["after"]["exit"], 0)
            self.assertFalse(stop["after"]["running"])
            self.assertEqual(self.lab.children[MAC, k].proc.poll(), 0)

    def test_file_approval_never_grants_runtime(self):
        file = self.app.files.view(MAC)
        target = next(f for f in file["files"] if f["name"] == SAMPLE)
        reply = self.app.command(dict(action="file_preview", op=uuid4().hex, revision=file["revision"],
                                      space=MAC, name=SAMPLE, text="新笔记", base=target["version"], mode="modify"))
        request = next(r for r in self.app.files.view(MAC)["requests"] if r["id"] == reply["target"])
        cmd = self.cmd(request, "apply")
        self.app.command(dict(cmd, action="file_approve"))
        with self.assertRaises(PermissionError):
            self.app.command(cmd)
        self.assertFalse(self.lab.children)

    def test_scope_no_raw_process_control_or_replay(self):
        preview = self.preview()
        for bad, exc in ((dict(pid=1), ValueError), (dict(kind="other"), PermissionError),
                         (dict(space=OTHER), IntentConflict), (dict(mode="stop"), IntentConflict)):
            with self.assertRaises(exc):
                self.app.command(dict(preview, **bad))
        with self.assertRaises(PermissionError):
            Local(self.path).command(preview)
        request = self.propose()
        cmd = self.cmd(request, "apply")
        with self.assertRaises(IntentConflict):
            self.app.command(cmd)
        self.app.command(self.cmd(request, "reject"))
        self.assertEqual(self.get(request["id"])["state"], "rejected")
        cmd = self.approve()
        for bad in (dict(space=OTHER), dict(proof="wrong")):
            with self.assertRaises(PermissionError):
                self.app.command(dict(cmd, **bad))
        self.app.command(self.cmd(self.get(cmd["request"]), "cancel"))
        with self.assertRaises(IntentConflict):
            self.app.command(cmd)
        self.assertFalse(self.lab.children)

    def test_approved_expires_and_unavailable_refuses(self):
        cmd = self.approve()
        self.app.available = False
        with self.assertRaises(IntentConflict):
            self.app.command(cmd)
        self.app.available = True
        self.now += TTL
        with self.assertRaises(IntentConflict):
            self.app.command(cmd)
        self.now -= TTL
        self.assertEqual(self.get(cmd["request"])["state"], "expired")
        self.assertFalse(self.lab.children)

    def test_revoked_after_claim_then_granted(self):
        cmd = self.approve()
        execute = self.lab._execute
        def revoked(data):
            self.access(1, "revoke")
            self.assertEqual(self.lab.view(MAC)["requests"], [])
            self.assertNotIn(MAC, self.app.state()["workspaceRuntime"])
            self.access(2, "grant")
            execute(data)
        with patch.object(self.lab, "_execute", revoked):
            self.app.command(cmd)
        self.assertEqual(self.get(cmd["request"])["state"], "cancelled")
        self.assertFalse(self.lab.children)

    def test_concurrent_launch_and_competing_approval(self):
        cmd = self.approve()
        other = self.approve()
        with patch.object(self.lab, "_apply", wraps=self.lab._apply) as apply:
            with ThreadPoolExecutor(max_workers=6) as pool:
                result = list(pool.map(self.app.command, [cmd]*6))
            self.assertEqual(result, [dict(target=cmd["request"])]*6)
            with self.assertRaises(IntentConflict):
                self.app.command(other)
            apply.assert_called_once()
        self.assertEqual(self.get(other["request"])["state"], "conflict")
        with self.assertRaises(IntentConflict):
            self.app.command(dict(cmd, action="runtime_cancel"))

    def test_confirmed_effect_before_database_interruption(self):
        cmd = self.approve()
        save = self.lab._save
        def write(db, r):
            if r["state"] == "done":
                raise ConnectionError
            save(db, r)
        with patch.object(self.lab, "_save", write), self.assertRaises(ConnectionError):
            self.app.command(cmd)
        proc = self.lab.children[MAC, "service"]
        self.app.command(cmd)
        self.assertEqual(self.get(cmd["request"])["after"]["instance"], proc.instance)
        self.assertIs(self.lab.children[MAC, "service"], proc)

    def test_probe_timeout_no_false_success_or_repeated_start(self):
        cmd = self.approve()
        with patch.object(Child, "query", side_effect=TimeoutError):
            self.app.command(cmd)
            self.assertEqual(self.get(cmd["request"])["state"], "unknown")
            self.app.command(cmd)
            self.assertEqual(self.app.state()["workspaceRuntime"][MAC]["pending"], 1)
        self.assertEqual(self.get(cmd["request"])["state"], "done")

    def test_interruption_before_effect_restart_and_exclusive_ownership(self):
        cmd = self.approve()
        approved = self.approve("process")
        with self.assertRaises(BlockingIOError):
            Local(self.path, runtime_lab_enabled=True)
        with patch.object(self.lab, "_execute", side_effect=ConnectionError), self.assertRaises(ConnectionError):
            self.app.command(cmd)
        self.lab.close()
        self.open()
        self.app.command(cmd)
        self.assertEqual(self.get(cmd["request"])["state"], "unknown")
        with self.assertRaises(IntentConflict):
            self.app.command(approved)
        self.assertEqual(self.get(approved["request"])["state"], "conflict")
        self.assertFalse(self.lab.children)

    def test_b09_timeout_then_same_pid_and_start_timestamp(self):
        # Lose a real stop receipt, replace the child before reconnect. Force only
        # the displayed PID/time to collide; no changes to actual OS handles.
        start = self.run_one("process")
        stale, stop = self.approve("process"), self.approve("process")
        old = self.lab.children[MAC, "process"]
        def lost():
            self.assertEqual(Child.stop(old), 0)
            raise TimeoutError
        with patch.object(old, "stop", lost):
            self.app.command(stop)
        self.assertIsNotNone(old.proc.poll())
        # Install a new fixture before the first observation of the old exit.
        old.close()
        new = Child("process", uuid4().hex)
        new.pid = old.pid
        new.started = old.started
        self.lab.children[MAC, "process"] = new
        self.assertNotEqual(start["id"], new.instance)
        with patch.object(new, "stop", wraps=new.stop) as terminate:
            self.app.command(stop)
            with self.assertRaises(IntentConflict):
                self.app.command(stale)
            self.assertEqual(self.get(stale["request"])["state"], "conflict")
            self.assertEqual(self.get(stop["request"])["state"], "unknown")
            terminate.assert_not_called()
        self.assertIsNone(new.proc.poll())
        self.assertGreater(new.query(), 0)

    def test_stop_and_restore_require_separate_approval(self):
        self.run_one()
        stop = self.approve()
        self.app.command(stop)
        self.app.command(stop)
        self.assertFalse(self.get(stop["request"])["after"]["running"])
        restore = self.propose()
        with self.assertRaises(IntentConflict):
            self.app.command(self.cmd(restore, "apply"))
        self.app.command(self.cmd(restore, "approve"))
        self.app.command(self.cmd(restore, "apply"))
        self.assertNotEqual(self.get(restore["id"])["after"]["instance"],
                            self.get(stop["request"])["before"]["instance"])
        child = self.lab.children[MAC, "service"]
        self.lab.close()
        self.assertEqual(child.proc.poll(), 0)

    def test_no_child_created_when_unavailable(self):
        cmd = self.approve()
        with patch("astral.runtime_lab.subprocess.Popen", side_effect=OSError) as spawn:
            self.app.command(cmd)
            self.app.command(cmd)
            spawn.assert_called_once()
        self.assertEqual(self.get(cmd["request"])["state"], "unavailable")
        self.assertFalse(self.lab.children)

    def test_directory_replaced_after_approval(self):
        cmd = self.approve()
        original = self.app.files.root / MAC
        old = self.path / "original"
        original.rename(old)
        original.mkdir()
        self.app.command(cmd)
        self.assertFalse(self.lab.children)
        original.rmdir()
        old.rename(original)
        self.assertEqual(self.get(cmd["request"])["state"], "conflict")
