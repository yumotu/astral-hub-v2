"""Offline verdicts for the isolated controls probe. No CLI or processes started."""

import queue
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from tools.codex_fixture import ProbeError
from tools.probe_codex_controls import (
    APPROVAL,
    COMMAND,
    FILE,
    MARK,
    VERSION,
    Controls,
    check_file,
    validate_request,
)


class NativeControlsTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)
        self.packet = {
            "id": 0,
            "method": APPROVAL,
            "params": {
                "threadId": "main",
                "turnId": "turn",
                "itemId": "fixture",
                "kind": "command",
                "environmentId": "local",
                "cwd": str(self.work),
                "command": f"/bin/zsh -c '{COMMAND}'",
                "availableDecisions": ["accept", "cancel"],
            },
        }
        # Exercise the real dispatcher against a queue without launching its reader threads.
        self.client = Controls.__new__(Controls)
        self.client.scope = ("main", "other", True)
        self.client.sequence = 0
        self.client.inbox = queue.Queue()
        self.client._send = Mock()
        self.client.user_agent = f"astral_t05/{VERSION} (Mac)"
        self.client.active = "turn"

    def pending(self):
        self.client.inbox.put(self.packet)
        return self.client.approval(self.work, "fixture")

    def test_unrelated_approvals_never_reach_transport(self):
        for field, value in [
            ("threadId", "other"),
            ("turnId", "old"),
            ("itemId", "wrong"),
            ("environmentId", "remote"),
            ("cwd", "/other"),
            ("command", "different"),
            ("kind", "network"),
            ("networkApprovalContext", {"host": "sample"}),
            ("availableDecisions", ["acceptForSession"]),
        ]:
            change = patch.dict(self.packet["params"], {field: value})
            with self.subTest(field=field), change, self.assertRaises(ProbeError):
                validate_request(self.packet, self.work, "main", "turn", "fixture")
        self.client._send.assert_not_called()

    def test_server_requests_rejected_without_explicit_match(self):
        self.client.inbox.put(self.packet)
        with self.assertRaises(ProbeError):
            self.client.wait(lambda m: True)
        self.packet["method"] = "item/fileChange/requestApproval"
        with self.assertRaises(ProbeError):
            self.pending()
        self.client._send.assert_not_called()

    def test_decision_once_even_when_another_connection_reuses_id_zero(self):
        packet = self.pending()
        with self.assertRaises(PermissionError):
            self.client.decide(dict(packet), "accept")
        with self.assertRaises(ProbeError):
            self.client.decide(packet, "acceptForSession")
        self.client.decide(packet, "cancel")
        with self.assertRaises(PermissionError):
            self.client.decide(packet, "accept")
        self.client._send.assert_called_once_with(id=0, result={"decision": "cancel"})

    def test_mid_turn_downgrade_invalidates_pending_approval(self):
        ticket = self.pending()
        self.client.restrict()
        with self.assertRaises(PermissionError):
            self.client.decide(ticket, "accept")
        with self.assertRaises(PermissionError):
            self.client.interrupt("turn")
        with self.assertRaises(PermissionError):
            self.client.start("op", "new")
        self.client._send.assert_not_called()

    def test_unknown_version_leaves_only_reads(self):
        self.client.active = None
        self.client.user_agent = "astral_t05/unknown"
        self.assertFalse(self.client.resume(self.work, ("main", 10, "main")))
        with self.assertRaises(PermissionError):
            self.client.start("op", "new")
        with self.assertRaises(PermissionError):
            self.client.call("thread/resume", threadId="main")
        self.client._send.assert_not_called()
        self.client.notify("thread/read", {"threadId": "main"})
        self.client._send.assert_called_once()

    def test_interrupt_needs_matching_terminal_even_before_ack(self):
        with self.assertRaises(PermissionError):
            self.client.interrupt("previous")
        self.client._send.assert_not_called()
        turn = {"id": "turn", "status": "interrupted"}
        packet = {"method": "turn/completed", "params": {"threadId": "other", "turn": turn}}
        with self.assertRaises(ProbeError):
            self.client.terminal(packet, "interrupted")
        packet["params"]["threadId"] = "main"
        self.client.inbox.put(packet)
        self.client.inbox.put({"id": 1, "result": {}})
        self.client.interrupt("turn")
        self.assertIsNone(self.client.active)
        self.client._send.assert_called_once_with(
            id=1, method="turn/interrupt", params={"threadId": "main", "turnId": "turn"}
        )

    def test_missing_unapproved_and_duplicate_effects_fail(self):
        with self.assertRaises(ProbeError):
            check_file(self.work, True)
        path = self.work / FILE
        path.write_text(MARK)
        with self.assertRaises(ProbeError):
            check_file(self.work, False)
        self.assertEqual(check_file(self.work, True), 1)
        path.write_text(MARK * 2)
        with self.assertRaises(ProbeError):
            check_file(self.work, True)

    @patch("tools.probe_codex_controls.os.killpg")
    @patch("tools.probe_codex_controls.os.getpgid", return_value=7)
    def test_never_signal_unrelated_process_group(self, _group, kill):
        self.client.proc = Mock(pid=8)
        self.client.proc.poll.return_value = None
        with self.assertRaises(ProbeError):
            self.client.kill_fixture()
        kill.assert_not_called()
