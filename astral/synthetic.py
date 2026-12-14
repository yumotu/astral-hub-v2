"""Counting test executor. Its durable effects are independent of the application DB."""
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path

from .delegation import Project, Snapshot


@dataclass(frozen=True)
class CountingExecutor:
    path: Path

    def initialize(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            # Deliberately count every invocation, including accidental replays.
            db.execute("""CREATE TABLE IF NOT EXISTS effects(
                task_id TEXT NOT NULL, run_id TEXT NOT NULL, result TEXT NOT NULL,
                visible INTEGER NOT NULL
            )""")

    def _connect(self):
        return sqlite3.connect(self.path.resolve().as_uri() + "?mode=rw", uri=True)

    def execute(self, claim: Snapshot, *, visible=True):
        result = "result-" + claim.run_id
        with closing(self._connect()) as db, db:
            db.execute("INSERT INTO effects VALUES (?, ?, ?, ?)",
                       (claim.task_id, claim.run_id, result, visible))
        return result

    def count(self, run_id):
        with closing(self._connect()) as db:
            return db.execute("SELECT COUNT(*) FROM effects WHERE run_id=?", (run_id,)).fetchone()[0]

    def query(self, task):
        with closing(self._connect()) as db:
            rows = db.execute("SELECT result, visible FROM effects WHERE task_id=? AND run_id=?",
                              (task.task_id, task.run_id)).fetchall()
        return rows[0][0] if len(rows) == 1 and rows[0][1] else None


def recover(project: Project, executor: CountingExecutor, action, operation_id):
    """After scheduler restart, resolve the original mapping. Never send on this path."""
    current = project.lookup(action, operation_id)
    if current is None or current.state not in ("running", "unknown"):
        return current
    try:
        result = executor.query(current)
    except (ConnectionError, TimeoutError, sqlite3.Error):
        result = None
    if result is None:
        return project.mark_unknown(current)
    return project.record(current.task_id, current.run_id, current.seq + 1,
                          "completed", result=result)


def dispatch(project: Project, executor: CountingExecutor, task_id):
    claim = project.claim(task_id)
    if claim is None:
        return project.snapshot(task_id)
    try:
        result = executor.execute(claim)
    except (ConnectionError, TimeoutError, sqlite3.Error):
        # The executor may have committed the effect before losing the connection.
        return project.mark_unknown(claim)
    return project.record(task_id, claim.run_id, claim.seq + 1, "completed", result=result)
