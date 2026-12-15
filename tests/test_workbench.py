import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from astral import workbench
from astral.local import RECIPIENT, IntentConflict, Local


class BoardTest(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.app = Local(self.root)
        self.new = {
            "action": "board_create",
            "project": "solo",
            "thread": "a",
            "op": "first",
            "text": json.dumps(["合成笔记"]),
        }
        self.move = {
            "action": "board_move",
            "project": "p2",
            "thread": "a",
            "op": "move",
            "revision": 1,
        }

    def test_tile_catalog_is_scoped_to_the_owner_view_without_layout_payloads(self):
        state = self.app.state()
        catalog = state["tileCatalog"]
        self.assertEqual(catalog["version"], 1)
        self.assertEqual(catalog["defaults"], ["tasks", "approvals", "projects", "usage"])
        self.assertEqual(catalog["columns"], {"desktop": 3, "mobile": 1})
        self.assertNotIn("layout", state)
        self.assertEqual(len(catalog["modules"]), 6)
        for spec in catalog["modules"].values():
            self.assertIn(spec["height"], catalog["heights"])
            self.assertTrue(1 <= spec["width"] <= catalog["columns"]["desktop"])
        self.assertEqual(Local(self.root).state()["tileCatalog"], catalog)
        with self.assertRaises(ValueError):
            self.app.command({"action": "delegate", "op": "tiles", "text": "合成",
                              "mode": "read", "layout": "mobile"})

    def test_directory_identity_and_restart(self):
        folders = self.app.state()["workspaces"]
        self.assertFalse(folders["p1"])
        self.assertEqual(len({(w["device"], w["workspace"]) for w in folders["p2"]}), 3)
        for cmd in (self.new, self.move, self.move):
            self.app.command(cmd)
        self.assertEqual(
            Local(self.root).state()["board"],
            [{"id": "a", "project": "p2", "revision": 2, "messages": ["合成笔记"]}],
        )
        self.assertFalse(self.app.state()["messages"])
        with self.app.store._transaction() as db:
            other = db.execute(
                "SELECT chat_id FROM main_chats WHERE account=?", (RECIPIENT.account,)
            ).fetchone()[0]
            self.assertEqual(workbench.snapshot(db, other), [])
            with self.assertRaises(PermissionError):
                workbench.change(db, other, self.move)

    def test_preview_revision_and_idempotent_append(self):
        self.app.command(self.new)
        append = {
            "action": "board_append",
            "project": "solo",
            "thread": "a",
            "op": "add",
            "revision": 1,
            "text": "补充",
        }
        with ThreadPoolExecutor(2) as pool:
            list(pool.map(self.app.command, [append, append]))
        for cmd in [self.move, dict(append, text="changed")]:
            with self.assertRaises(IntentConflict):
                self.app.command(cmd)
        (row,) = self.app.state()["board"]
        self.assertEqual((row["project"], row["messages"]), ("solo", ["合成笔记", "补充"]))

    def test_invalid_scope_or_injected_fields(self):
        for target in ["temporary", "p3"]:
            with self.assertRaises(PermissionError):
                self.app.command(dict(self.new, project=target))
        for cmd in [dict(self.new, text="[]"), dict(self.new, account="user-b")]:
            with self.assertRaises(ValueError):
                self.app.command(cmd)
        self.assertEqual(self.app.state()["board"], [])
