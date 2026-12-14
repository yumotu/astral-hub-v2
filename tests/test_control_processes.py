"""Independent controls acceptance with separate SQLite connections."""
import tempfile
import unittest
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from astral.controls import Controls
from astral.delegation import Intent
from astral.store import Principal, Store

OWNER = Principal("i1", "user-a")
TARGET = ("device-1", "write", "document-a")


def consume(args):
    path, task, request = args
    controls = Controls(Store(path, clock=lambda: 101).project(OWNER, "p"))
    try:
        controls.execute_once(task, request, *TARGET)
    except PermissionError:
        return 0
    return 1


def revoke_link(path, link):
    return Store(path, clock=lambda: 101).project(OWNER, "p").controls.unshare("remove", link)


class ProcessControls(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "app.sqlite"
        self.now = 100
        store = Store(self.path, clock=lambda: self.now)
        store.initialize()
        store.provision(OWNER)
        store.provision_project(OWNER, "p")
        self.project = store.project(OWNER, "p")
        self.controls = Controls(self.project)

    def grant(self, key):
        p, c = self.project, self.controls
        task = p.confirm("delegate", key, Intent("整理", "v1", "read", "e1", ("a",))).task_id
        p.claim(task)
        request = c.request("request-" + key, task, *TARGET).target
        c.approve("approve-" + key, task, request, 102)
        return task, request

    def test_delayed_response_after_remote_revocation(self):
        store, project = self.project.store, self.project
        recipient = Principal("i1", "user-b")
        store.provision(recipient)
        inbox = store.inbox(recipient)
        task = project.confirm("delegate", "o", Intent("汇总", "v1", "read", "e", ("x",)))
        running = project.claim(task.task_id)
        project.record(task.task_id, task.run_id, running.seq + 1, "completed", result="r")
        controls = project.controls
        controls.publish("a", task.task_id, "标题", "版本 A")
        preview = controls.preview(task.task_id)
        link = controls.share("send", task.task_id, preview.preview_id, "user-b", 200).target
        view = inbox.subscribe(link)
        response = view.content
        self.assertEqual(response.body, "版本 A")
        controls.publish("b", task.task_id, "标题", "版本 B")
        self.assertEqual(inbox.read(link), response)
        self.assertEqual(inbox.count("版本 B"), 0)
        with ProcessPoolExecutor(max_workers=1) as pool:
            pool.submit(revoke_link, self.path, link).result(timeout=10)
        self.assertIsNone(view.deliver(response))
        self.assertIsNone(view.content)
        self.assertFalse(view.active)
        self.assertEqual(inbox.count(), 0)
        self.assertEqual(inbox.items(), [])
        with self.assertRaises(PermissionError):
            inbox.read(link)

    def test_exclusive_grant(self):
        task, request = self.grant("race")
        with ProcessPoolExecutor(max_workers=6) as pool:
            success = sum(pool.map(consume, [(self.path, task, request)] * 36, timeout=30))
        self.assertEqual(success, 1)
        self.assertEqual(self.controls.writes(task), [(request, *TARGET)])

    def test_denied_before_write(self):
        c = self.controls
        for reason in ("cancel", "revoke", "expired"):
            task, request = self.grant(reason)
            with self.assertRaises(PermissionError):
                c.execute_once(task, request, "other", *TARGET[1:])
            if reason == "cancel":
                c.cancel("cancel", task)
            elif reason == "revoke":
                c.revoke("revoke", task, request)
            else:
                self.now = 102
            with self.assertRaises(PermissionError):
                c.execute_once(task, request, *TARGET)
            self.assertEqual(c.writes(task), [])


if __name__ == "__main__":
    unittest.main()
