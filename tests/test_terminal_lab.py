import subprocess
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from astral.file_lab import SAMPLE, TTL, digest
from astral.local import IntentConflict, Local
from astral.runtime_lab import Child
from astral.terminal_lab import WAIT, MAX_LINES, LIMIT_SECONDS

SPACE = "mac_notes"


class TerminalTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.now = time.time()
        self.app = self.open()
        self.path = self.app.files.root / SPACE / SAMPLE

    def open(self):
        return Local(self.directory, terminal_lab_enabled=True, clock=lambda: self.now)

    def preview(self, recipe="stats", name=SAMPLE, space=SPACE):
        v = self.app.terminal.view(space)
        f = next(f for f in v["inputs"] if f["name"] == name)
        return dict(action="term_preview", op=uuid4().hex, space=space, revision=v["revision"],
                    name=name, recipe=recipe, base=f["version"])

    def get(self, job, space=SPACE):
        view = self.app.terminal.view(space, job)
        return next(r for r in view["jobs"] if r["id"] == job)

    def submit(self, recipe="stats", name=SAMPLE):
        return self.get(self.app.command(self.preview(recipe, name))["target"])

    def cmd(self, job, action):
        return dict(action="term_" + action, op=uuid4().hex, space=job["space"],
                    request=job["id"], proof=job["proof"])

    def approve(self, *args):
        job = self.submit(*args)
        self.app.command(self.cmd(job, "approve"))
        return self.cmd(job, "start")

    def wait(self, job, until=lambda r: "exit" in r["report"]):
        end = time.monotonic() + LIMIT_SECONDS + 4
        while time.monotonic() < end:
            r = self.get(job)
            if until(r):
                return r
            time.sleep(0.05)
        self.fail(str(r))

    def access(self, action, revision):
        self.app.command(dict(action="file_access", op=uuid4().hex, space=SPACE,
                              mode=action, revision=revision))

    def test_opt_in_and_exact_scope(self):
        cmd = self.preview()
        for app in (Local(self.directory), Local(self.directory, file_lab_enabled=True)):
            self.assertIsNone(app.state()["terminal"])
            with self.assertRaises(PermissionError):
                app.command(cmd)
        for changes in [dict(recipe="other"), dict(command="stats"), dict(args="option")]:
            with self.assertRaises(ValueError):
                self.app.command(dict(cmd, **changes))
        for changes in [dict(name="未登记.txt"), dict(space="outside")]:
            with self.assertRaises(PermissionError):
                self.app.command(dict(cmd, **changes))
        for changes in [dict(revision=0), dict(base="old")]:
            with self.assertRaises(IntentConflict):
                self.app.command(dict(cmd, **changes))
        self.assertFalse(self.app.terminal.view("mac_review")["inputs"])
        self.assertEqual(self.app.terminal.view(SPACE)["jobs"], [])

    def test_approval_bound_to_request_and_available_executor(self):
        job = self.submit()
        with self.assertRaises(IntentConflict):
            self.app.command(self.cmd(job, "start"))
        with self.assertRaises(PermissionError):
            self.app.terminal.view("windows_notes", job["id"])
        for change in [dict(space="windows_notes"), dict(proof="wrong")]:
            with self.assertRaises(PermissionError):
                self.app.command(dict(self.cmd(job, "approve"), **change))
        self.app.available = False
        with self.assertRaises(PermissionError):
            self.app.command(self.cmd(job, "approve"))
        self.app.available = True
        self.app.command(self.cmd(job, "approve"))
        self.app.available = False
        with self.assertRaises(PermissionError):
            self.app.command(self.cmd(job, "start"))
        self.app.command(self.cmd(job, "cancel"))
        self.assertEqual(self.get(job["id"])["state"], "cancelled")
        rejected = self.submit()
        self.app.command(self.cmd(rejected, "reject"))
        self.assertEqual(self.get(rejected["id"])["state"], "rejected")

    def test_expired_replaced_revoked_never_spawn(self):
        with patch("astral.terminal_lab.subprocess.Popen") as spawn:
            old = self.approve()
            self.now += TTL
            with self.assertRaises(IntentConflict):
                self.app.command(old)
            self.now -= TTL
            self.assertEqual(self.get(old["request"])["state"], "expired")
            changed = self.approve()
            self.path.write_text("new")
            with self.assertRaises(IntentConflict):
                self.app.command(changed)
            self.assertEqual(self.get(changed["request"])["state"], "conflict")
            revoked = self.approve()
            self.access("revoke", 1)
            self.assertEqual(self.app.terminal.view(SPACE, revoked["request"])["jobs"], [])
            with self.assertRaises(PermissionError):
                self.app.command(revoked)
            self.access("grant", 2)
            with self.assertRaises(IntentConflict):
                self.app.command(revoked)
            self.assertEqual(self.get(revoked["request"])["state"], "cancelled")
            spawn.assert_not_called()

    def test_recheck_access_after_claim(self):
        cmd = self.approve()
        launch = self.app.terminal._launch

        def withdraw(data):
            self.access("revoke", 1)
            launch(data)

        with patch.object(self.app.terminal, "_launch", withdraw), patch("subprocess.Popen") as spawn:
            self.app.command(cmd)
            spawn.assert_not_called()
        self.access("grant", 2)
        self.assertEqual(self.get(cmd["request"])["state"], "cancelled")

    def test_two_hosts_repeat_single_handoff_and_receipt(self):
        cmd = self.approve()
        other = self.open()
        original = self.path.read_text()
        with patch("subprocess.Popen", wraps=subprocess.Popen) as spawn:
            with ThreadPoolExecutor(max_workers=6) as pool:
                responses = list(pool.map(lambda i: (self.app, other)[i % 2].command(cmd), range(6)))
            self.assertEqual(responses, [dict(target=cmd["request"])] * 6)
            spawn.assert_called_once()
        result = self.wait(cmd["request"])
        self.assertEqual(result["state"], "done")
        self.assertEqual(result["report"]["exit"], 0)
        self.assertIn(digest(original), str(result["report"]["lines"]))
        self.assertNotIn(original, str(result["report"]))
        self.assertEqual(self.path.read_text(), original)
        self.assertNotIn("report", self.app.terminal.view(SPACE)["jobs"][0])
        self.app = self.open()
        self.app.command(cmd)
        self.assertEqual(self.get(cmd["request"]), result)
        for replacement in [dict(op=uuid4().hex), dict(action="term_cancel")]:
            with self.assertRaises(IntentConflict):
                self.app.command(dict(cmd, **replacement))

    def test_no_receipt_is_unknown_even_after_restart(self):
        cmd = self.approve()
        with patch.object(self.app.terminal, "_launch", side_effect=ConnectionError):
            with self.assertRaises(ConnectionError):
                self.app.command(cmd)
        self.now += WAIT + 1
        self.app = self.open()
        with patch("subprocess.Popen") as spawn:
            for _ in range(2):
                self.app.command(cmd)
                r = self.get(cmd["request"])
                self.assertEqual((r["state"], r["report"]), ("unknown", {}))
                self.now -= 1
            spawn.assert_not_called()
        self.assertEqual(self.app.state()["terminal"]["counts"][SPACE], 1)
        self.assertEqual(self.wait(self.app.command(self.approve())["target"])["state"], "done")
        self.assertEqual(self.get(cmd["request"])["state"], "unknown")

    def test_unavailable_worker_sealed(self):
        cmd = self.approve()
        with patch("subprocess.Popen", side_effect=OSError) as spawn:
            self.app.command(cmd)
            self.app.command(cmd)
            spawn.assert_called_once()
        self.assertEqual(self.get(cmd["request"])["state"], "unavailable")

    def test_registered_input_only_and_folder_identity(self):
        old = self.approve()
        self.path.parent.rename(self.directory / "old")
        self.path.parent.mkdir()
        self.path.write_text("替换目录")
        self.assertTrue(self.app.terminal.view(SPACE)["missing"])
        with self.assertRaises(IntentConflict):
            self.app.command(old)
        self.assertEqual(self.get(old["request"])["state"], "conflict")

    def test_progress_late_results_bounded_output_and_deadline(self):
        self.path.write_text("# 审查\n" * 60)
        jobs = [self.app.command(self.approve(*args))["target"] for args in
                [("outline",), ("outline", "待办.txt"), ("slow",)]]
        progress = self.wait(jobs[0], lambda r: bool(r["report"].get("lines")))
        self.assertEqual(progress["state"], "running")
        self.now += WAIT
        self.assertEqual(self.get(jobs[0])["state"], "unknown")
        self.access("revoke", 1)
        self.assertFalse(self.app.terminal.view(SPACE, jobs[0])["jobs"])
        self.access("grant", 2)
        self.app = self.open()
        success, failure, limited = [self.wait(job) for job in jobs]
        self.assertEqual([r["state"] for r in [success, failure, limited]], ["done", "failed", "timeout"])
        self.assertEqual(success["run"], progress["run"])
        self.assertEqual(len(success["report"]["lines"]), MAX_LINES)
        self.assertEqual(success["report"]["dropped"], 66 - MAX_LINES)
        self.assertIn(["stderr", "未找到一级标题"], failure["report"]["lines"])
        self.assertEqual(failure["report"]["exit"], 2)
        self.assertLess(limited["report"]["exit"], 0)
        self.assertTrue(limited["report"]["stopped"])
        self.assertEqual(self.app.state()["terminal"]["counts"][SPACE], 0)

    def test_b09_reconnect_to_timed_out_run_with_reused_pid(self):
        # Actual supervision timeout. Only the second fixture's displayed PID
        # is synthetic, so no signal can reach an unrelated operating-system PID.
        cmd = self.approve("slow")
        key = self.app.command(cmd)["target"]
        first = self.wait(key, lambda r: "pid" in r["report"])
        self.now += WAIT
        self.assertEqual(self.get(key)["state"], "unknown")
        limited = self.wait(key)
        self.assertEqual(limited["state"], "timeout")
        self.assertTrue(limited["report"]["stopped"])
        self.app = Local(self.directory, terminal_lab_enabled=True, runtime_lab_enabled=True)
        self.addCleanup(self.app.runtime.close)
        child = Child("process", uuid4().hex)
        child.pid = limited["report"]["pid"]
        self.app.runtime.children[SPACE, "process"] = child
        with patch.object(self.app.terminal, "_launch") as launch, patch.object(child, "stop") as stop:
            self.app.command(cmd)
            with self.assertRaises(IntentConflict):
                self.app.command(dict(cmd, op=uuid4().hex))
            with self.assertRaises(PermissionError):
                self.app.command(dict(cmd, action="runtime_apply", op=uuid4().hex))
            launch.assert_not_called()
            stop.assert_not_called()
        self.assertEqual(self.get(key), limited)
        self.assertEqual(self.get(key)["run"], first["run"])
        self.assertGreater(child.query(), 0)
        self.assertIsNone(child.proc.poll())
