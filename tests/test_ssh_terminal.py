import base64
import os
from pathlib import Path
import sys
import time
import unittest
from uuid import uuid4

from astral.delegation import IntentConflict
from astral.ssh_terminal import SSH, DETACH_SECONDS, HISTORY, profile
from tools.ssh_fixture import loopback


@unittest.skipUnless(sys.platform == "darwin" and os.getuid() and Path("/usr/bin/sandbox-exec").exists(),
                     "requires an unprivileged macOS account and an isolated OpenSSH fixture")
class SshTests(unittest.TestCase):
    def setUp(self):
        target = loopback()
        self.host = target.__enter__()
        self.addCleanup(target.__exit__, None, None, None)
        self.ssh = SSH([self.host])
        self.addCleanup(self.ssh.expire, True)
        self.key = str(uuid4())
        self.offset = 0
        self.screen = b""

    def call(self, action, **data):
        return self.ssh.request(dict(action=action, session=self.key, **data))

    def start(self):
        self.call("connect", pin=self.ssh.pin, target=self.host["id"], cols=81, rows=19)

    def until(self, predicate):
        end = time.monotonic() + 7
        while time.monotonic() < end:
            data = self.call("read", offset=self.offset)
            self.screen += base64.b64decode(data["output"])
            self.offset = data["end"]
            if predicate(data):
                return data
            if data["exit"] is not None:
                break
        self.fail("unexpected SSH state " + data["status"])

    def test_publickey_real_pty_state_resize_and_input_dedup(self):
        self.start()
        self.until(lambda d: b"astral $" in self.screen)
        self.start()
        self.assertEqual(self.ssh.catalog()["active"], 1)
        self.call("resize", cols=75, rows=23)
        command = "x=100; x=$((x+1)); stty size\r"
        self.call("input", text=command, seq=1)
        self.call("input", text=command, seq=1)
        for seq in (1, 3):
            with self.assertRaises(IntentConflict):
                self.call("input", text="echo wrong\r", seq=seq)
        self.until(lambda d: b"23 75" in self.screen)
        self.call("input", text='echo value=$x; cat notes.txt; exit 7\r', seq=2)
        result = self.until(lambda d: d["exit"] is not None)
        self.assertEqual(result["exit"], 7)
        self.assertIn(b"value=101", self.screen)
        self.assertEqual(self.screen.count(b"23 75"), 1)
        self.assertIn("星屿测试".encode(), self.screen)
        self.assertEqual(base64.b64decode(self.call("read", offset=0)["output"]), self.screen)
        self.call("close")
        with self.assertRaises(PermissionError):
            self.call("read", offset=0)

    def test_target_pinning_and_detach_timeout(self):
        public = str(self.ssh.catalog())
        for value in (self.host["identity"], self.host["knownHosts"], self.ssh.pin):
            self.assertNotIn(value, public)
        for target, pin in (("other", self.ssh.pin), ("loopback", "invalid")):
            with self.assertRaises(PermissionError):
                self.call("connect", pin=pin, target=target, cols=80, rows=24)
        for field in [dict(port=0), dict(user="bad user"), dict(host="-other"), dict(args="extra")]:
            with self.assertRaises(ValueError):
                profile(dict(self.host, **field))
        self.start()
        self.until(lambda d: b"astral $" in self.screen)
        session = self.ssh.sessions[self.key]
        session.last -= DETACH_SECONDS+1
        self.ssh.expire()
        with self.assertRaises(PermissionError):
            self.call("read", offset=0)
        self.assertIsNotNone(session.proc.wait(timeout=3))

    def test_unknown_host_key_refused(self):
        Path(self.host["knownHosts"]).write_text("")
        self.start()
        result = self.until(lambda d: d["exit"] is not None)
        self.assertEqual(result["status"], "hostKey")
        self.assertFalse(self.screen)

    def test_detached_output_bounded_and_readable_in_chunks(self):
        self.start()
        self.until(lambda d: b"astral $" in self.screen)
        self.call("input", seq=1, text="i=0; while [ $i -lt 300 ]; do printf '%01024d' 7; "
                  "i=$((i+1)); done; echo done; exit 0\r")
        session = self.ssh.sessions[self.key]
        with session.lock:
            self.assertTrue(session.lock.wait_for(lambda: session.exit is not None, 7))
        data = self.call("read", offset=0)
        self.assertGreater(data["start"], 0)
        result = bytearray()
        while True:
            chunk = base64.b64decode(data["output"])
            self.assertLessEqual(len(chunk), 32768)
            result.extend(chunk)
            if not data["more"]:
                break
            data = self.call("read", offset=data["end"])
        self.assertEqual(len(result), HISTORY)
        self.assertTrue(result.endswith((b"7done\r\n", b"7done\r\nexit\r\n")))
        self.assertEqual(data["exit"], 0)
