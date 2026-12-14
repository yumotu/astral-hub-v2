"""Leader acceptance test using independent application connections and effect counts."""
import tempfile
import unittest
from concurrent.futures import ProcessPoolExecutor
from dataclasses import replace
from pathlib import Path

from astral.delegation import Intent, IntentConflict
from astral.store import Principal, Store
from astral.synthetic import CountingExecutor, dispatch, recover

OWNER = Principal("i1", "user-a")
REQUEST = Intent("整理", "v1", "read", "e1", ("f1", "f2"))


def attempt(root):
    project = Store(root / "app.sqlite").project(OWNER, "p")
    executor = CountingExecutor(root / "effects.sqlite")
    task = project.confirm("act", "o", REQUEST)
    dispatch(project, executor, task.task_id)
    return task.task_id, task.run_id


class ProcessAcceptance(unittest.TestCase):
    def test_repeated_confirmation_and_dispatch(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            store = Store(root / "app.sqlite")
            store.initialize()
            store.provision(OWNER)
            store.provision_project(OWNER, "p")
            project = store.project(OWNER, "p")
            executor = CountingExecutor(root / "effects.sqlite")
            executor.initialize()
            with ProcessPoolExecutor(max_workers=8) as pool:
                keys = set(pool.map(attempt, [root] * 64, timeout=30))
            self.assertEqual(len(keys), 1)
            task_id, run_id = keys.pop()
            final = project.snapshot(task_id)
            self.assertEqual((final.state, final.sources), ("completed", REQUEST.sources))
            for _ in range(10):
                self.assertEqual(recover(project, executor, "act", "o"), final)
                with self.assertRaises(IntentConflict):
                    project.confirm("act", "o", replace(REQUEST, version="v2"))
            self.assertEqual(project.tasks(), [final])
            self.assertEqual(executor.count(run_id), 1)
