import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from astral import apps, workbench
from astral.local import Local, RECIPIENT, IntentConflict


def sample(version=1, **changes):
    folder = Path(__file__).resolve().parents[1] / "fixtures" / "apps"
    packet = json.loads((folder / f"brief-v{version}.json").read_text())
    if changes:
        packet["manifest"].update(changes)
        packet["sha256"] = apps.digest(packet["manifest"])
    return json.dumps(packet, ensure_ascii=False)


class AppTest(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.host = Local(self.folder)
        self.install = dict(action="app_install", op="install", revision=0, text=sample())

    def state(self):
        return self.host.state()["tileCatalog"]

    def change(self, action, **kw):
        rev = self.state()["revision"]
        return self.host.command(dict(action="app_" + action, op=f"op{rev}", revision=rev,
                                      **(kw if action == "install" else dict(app="brief", **kw))))

    def modules(self):
        return {tile["extension"]["metric"]: tile["extension"]
                for tile in self.state()["modules"].values() if "extension" in tile}

    def test_preview_and_invalid_packages_leave_no_trace(self):
        empty = self.state()
        preview = self.host.command(dict(action="app_preview", op="view", text=sample()))
        self.assertEqual(preview["scopes"], ["tasks"])
        self.assertEqual(preview["kind"], "install")
        tile = dict(name="简报", id="report", metric="progress")
        for text in ["{}", "{", sample().replace("任务进度", "进度"),
                     sample().replace('"requires": 1', '"requires": 1,"requires":1'),
                     sample(requires=True), sample(requires=2), sample(modules=[tile, tile]),
                     sample(modules=[dict(tile, metric="unknown")]), sample(modules=[]),
                     sample(extra="other"), sample(id="中文"), sample(modules=[dict(tile, width=0)])]:
            with self.subTest(text=text), self.assertRaises(apps.PackageError):
                self.host.command(dict(self.install, text=text))
        self.assertEqual(self.state(), empty)

    def test_concurrent_replay_restart_and_stale_install(self):
        another = Local(self.folder)
        with ThreadPoolExecutor(max_workers=4) as pool:
            replies = list(pool.map(lambda host: host.command(self.install),
                                    [self.host, another] * 4))
        self.assertEqual(replies, [{"target": "brief", "revision": 1}] * 8)
        state = self.state()
        self.assertEqual(state["revision"], 1)
        self.assertEqual(len(state["modules"]), 8)
        self.assertEqual(Local(self.folder).state()["tileCatalog"], state)
        self.host.command(dict(self.install, op="again", revision=1))
        self.assertEqual(self.state(), state)
        for cmd in [dict(self.install, text=sample(2)), dict(self.install, op="late")]:
            with self.assertRaises(IntentConflict):
                self.host.command(cmd)
        self.assertEqual(self.state(), state)

    def test_upgrade_rollback_grants_and_failure_atomicity(self):
        self.host.command(self.install)
        self.assertTrue(all("lines" not in m for m in self.modules().values()))
        with self.assertRaises(PermissionError):
            self.change("grant", scope="projects")
        self.change("grant", scope="tasks")
        before = self.state()
        for text in [sample(2, requires=2), sample(2, source="其他来源"),
                     sample(2, modules=[dict(id="progress", metric="projects", name="新模块")])]:
            with self.assertRaises(apps.PackageError):
                self.change("install", text=text)
        self.assertEqual(self.state(), before)
        self.change("install", text=sample(2))
        self.assertEqual(self.modules()["progress"]["status"], "ready")
        self.assertNotIn("lines", self.modules()["projects"])
        self.change("grant", scope="projects")
        self.assertIn("lines", self.modules()["projects"])
        self.change("rollback")
        self.assertEqual(self.state()["modules"], before["modules"])
        self.change("install", text=sample(2))
        self.assertNotIn("lines", self.modules()["projects"])
        self.change("revoke", scope="tasks")
        self.assertTrue(all("lines" not in m for m in self.modules().values()))

    def test_stop_reenable_and_reinstall_have_no_implicit_access(self):
        self.host.command(self.install)
        keys = set(self.state()["modules"]) - set(workbench.TILES["modules"])
        self.change("grant", scope="tasks")
        self.change("disable")
        self.assertTrue(all(m["status"] == "disabled" and "lines" not in m
                            for m in self.modules().values()))
        with self.assertRaises(PermissionError):
            self.change("grant", scope="tasks")
        self.change("enable")
        self.assertTrue(all(m["status"] == "locked" for m in self.modules().values()))
        self.change("remove")
        self.host.command(self.install)  # late receipt does not reinstall
        self.assertEqual(self.state()["modules"], workbench.TILES["modules"])
        self.change("install", text=sample())
        self.assertFalse(keys.intersection(self.state()["modules"]))

    def test_namespaces_and_independent_projections(self):
        self.host.command(self.install)
        self.change("grant", scope="tasks")
        self.change("install", text=sample(id="another", name="另一个应用"))
        self.assertEqual(len(self.state()["modules"]), 10)
        with self.host.store._transaction() as db:
            other = db.execute("SELECT chat_id FROM main_chats WHERE account=?",
                               (RECIPIENT.account,)).fetchone()[0]
            catalog = apps.catalog(db, other, workbench.TILES, [], [], {})
            self.assertEqual(catalog["apps"], [])
            self.assertEqual(catalog["receipts"], {})
        original = apps._project

        def partial(metric, *args):
            if metric == "results":
                raise RuntimeError
            return original(metric, *args)

        with patch.object(apps, "_project", partial):
            items = [v["extension"] for v in self.state()["modules"].values() if "extension" in v]
            self.assertEqual([m["status"] for m in items], ["ready", "error", "locked", "locked"])
        self.change("remove")
        self.assertEqual(len(self.state()["modules"]), 8)

    def test_unreadable_installation_does_not_block_core_or_other_apps(self):
        self.host.command(self.install)
        self.change("install", text=sample(id="another"))
        with self.host.store._transaction(write=True) as db:
            db.execute("UPDATE local_apps SET package='{' WHERE app='brief'")
        catalog = self.state()
        self.assertEqual(len(catalog["modules"]), 8)
        self.assertTrue(catalog["apps"][0]["unavailable"])
        self.change("remove")
        self.assertEqual([item["id"] for item in self.state()["apps"]], ["another"])
