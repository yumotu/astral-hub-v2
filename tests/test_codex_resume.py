"""Offline regression tests for the T05 probe's verdicts. No installed CLI needed."""

import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from tools.codex_fixture import ProbeError, authorize
from tools.probe_codex_resume import BRIDGE, FIRST, OPERATION, TITLE, read_thread


class ResumeChecks(unittest.TestCase):
    def setUp(self):
        self.meta = {
            "thread": {
                "id": "a",
                "sessionId": "a",
                "name": TITLE,
                "cwd": "/sample",
                "source": "exec",
                "modelProvider": "fixture",
                "ephemeral": False,
                "createdAt": 10,
            }
        }
        self.turns = []
        for i, (prompt, answer) in enumerate([FIRST, BRIDGE]):
            self.turns.append(
                {
                    "id": str(i),
                    "startedAt": 10 + i,
                    "status": "completed",
                    "itemsView": "full",
                    "items": [
                        {
                            "type": "userMessage",
                            "content": [{"text": prompt}],
                            "clientId": OPERATION if i else None,
                        },
                        {"type": "agentMessage", "text": answer},
                    ],
                }
            )

    def read(self, first_cursor="next", last_cursor=None, **kwargs):
        rpc = Mock()
        rpc.call.side_effect = [
            self.meta,
            {"data": self.turns[:1], "nextCursor": first_cursor},
            {"data": self.turns[1:], "nextCursor": last_cursor},
        ]
        return read_thread(rpc, "a", Path("/sample"), [FIRST, BRIDGE], **kwargs)

    def test_tracked_turn_checks_each_command_and_original_receipt(self):
        command = {"type": "commandExecution", "id": "c", "status": "completed", "exitCode": 0}
        items = self.turns[1]["items"]
        items.insert(1, command)
        self.read(operations={1: OPERATION})
        for operations in (None, {1: "different"}):
            with self.assertRaises(ProbeError):
                self.read(operations=operations)
        for change in ({"status": "inProgress"}, {"exitCode": 1}, {"type": "agentMessage"}):
            with patch.dict(command, change), self.assertRaises(ProbeError):
                self.read(operations={1: OPERATION})
        items.insert(1, command)
        with self.assertRaises(ProbeError):
            self.read(operations={1: OPERATION})

    def test_native_identity_and_time_are_retained(self):
        self.assertEqual(self.read(), (("a", 10, "a"), [("0", 10), ("1", 11)]))

    def test_same_title_is_not_identity(self):
        for field, value in (
            ("id", "b"),
            ("sessionId", None),
            ("cwd", "/other"),
            ("forkedFromId", "other"),
            ("modelProvider", "unknown"),
            ("ephemeral", True),
        ):
            change = patch.dict(self.meta["thread"], {field: value})
            with self.subTest(field=field), self.assertRaises(ProbeError), change:
                self.read()

    def test_reject_missing_or_extra_pages(self):
        with self.assertRaises(ProbeError):
            self.read(first_cursor=None)
        with self.assertRaises(ProbeError):
            self.read(last_cursor="more")

    def test_reject_duplicates_or_reordered_history(self):
        self.turns[1]["id"] = ""
        with self.assertRaises(ProbeError):
            self.read()
        self.turns[1]["id"] = "0"
        with self.assertRaises(ProbeError):
            self.read()
        self.turns[1]["id"] = "1"
        self.turns[1]["startedAt"] = 9
        with self.assertRaises(ProbeError):
            self.read()
        self.turns[1]["startedAt"] = 11
        self.turns[1]["items"].append(self.turns[1]["items"][0])
        with self.assertRaises(ProbeError):
            self.read()
        self.turns[1]["items"].pop()
        self.turns[1]["items"].reverse()
        with self.assertRaises(ProbeError):
            self.read()

    def test_same_prompt_without_original_receipt_is_not_success(self):
        self.turns[1]["items"][0]["clientId"] = "another-operation"
        with self.assertRaises(ProbeError):
            self.read()

    def test_read_only_and_unknown_actions_are_blocked_before_transport(self):
        for method in ("turn/start", "thread/resume", "turn/interrupt", "approval/accept", "unknown"):
            with self.subTest(method=method), self.assertRaises(PermissionError):
                authorize(method, {"threadId": "a"}, "a", "b", False)
        for method, params in (
            ("thread/list", {}),
            ("thread/read", {"threadId": "unrelated"}),
            ("turn/start", {"threadId": "b"}),
            ("unknown", {"threadId": "a"}),
        ):
            with self.subTest(method=method), self.assertRaises(PermissionError):
                authorize(method, params, "a", "b", True)
