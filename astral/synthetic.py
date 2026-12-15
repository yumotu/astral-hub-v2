"""Counting test executor. Its durable effects are independent of the application DB."""
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from .delegation import Project, Snapshot


@dataclass(frozen=True)
class CountingExecutor:
    path: Path
    profile: Optional[dict] = None

    def initialize(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS registrations(
                run_id TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('ready','sealed','executed'))
            )""")
            db.execute("""CREATE TABLE IF NOT EXISTS meters(
                run_id TEXT PRIMARY KEY, profile TEXT NOT NULL, points INTEGER
            )""")
            db.execute("""CREATE TABLE IF NOT EXISTS effects(
                task_id TEXT NOT NULL, run_id TEXT NOT NULL, result TEXT NOT NULL,
                visible INTEGER NOT NULL
            )""")

    def _connect(self):
        return sqlite3.connect(self.path.resolve().as_uri() + "?mode=rw", uri=True)

    def prepare(self, task: Snapshot):
        if task.state != "queued" or task.cancel_requested:
            raise PermissionError("Expected a pending run")
        key = task.run_id, task.task_id
        with closing(self._connect()) as db, db:
            db.execute("INSERT OR IGNORE INTO registrations VALUES (?, ?, 'ready')", key)
            if not db.execute("""SELECT 1 FROM registrations WHERE run_id=? AND task_id=?
                    AND status='ready' AND NOT EXISTS (SELECT 1 FROM effects WHERE run_id=?)""",
                              (*key, task.run_id)).fetchone():
                raise PermissionError("Run unavailable")

    def seal(self, task: Snapshot) -> bool:
        """Compete with execute under the same write lock. Absence proves nothing."""
        with closing(self._connect()) as db, db:
            return bool(db.execute("""UPDATE registrations SET status='sealed'
                WHERE run_id=? AND task_id=? AND status IN ('ready','sealed')
                AND NOT EXISTS (SELECT 1 FROM effects WHERE run_id=?)""",
                (task.run_id, task.task_id, task.run_id)).rowcount)

    def execute(self, claim: Snapshot, *, visible=True):
        result = "result-" + claim.run_id
        with closing(self._connect()) as db, db:
            if not db.execute("""UPDATE registrations SET status='executed'
                    WHERE run_id=? AND task_id=? AND status='ready'""",
                              (claim.run_id, claim.task_id)).rowcount:
                raise PermissionError("Run unavailable")
            db.execute("INSERT INTO effects VALUES (?, ?, ?, ?)",
                       (claim.task_id, claim.run_id, result, visible))
            if self.profile:
                points = self.profile["cost"] if self.profile["metered"] else None
                db.execute("INSERT INTO meters VALUES (?,?,?)",
                           (claim.run_id, self.profile["id"], points))
        return result

    def meter(self, run_id):
        with closing(self._connect()) as db:
            return db.execute("SELECT profile,points FROM meters WHERE run_id=?", (run_id,)).fetchone()

    def count(self, run_id):
        with closing(self._connect()) as db:
            return db.execute("SELECT COUNT(*) FROM effects WHERE run_id=?", (run_id,)).fetchone()[0]

    def query(self, task):
        with closing(self._connect()) as db:
            rows = db.execute("SELECT result, visible FROM effects WHERE task_id=? AND run_id=?",
                              (task.task_id, task.run_id)).fetchall()
        return rows[0][0] if len(rows) == 1 and rows[0][1] else None


def resolve_read(project: Project, executor: CountingExecutor, current: Snapshot):
    """Resolve the read only. Approval and publication belong to the local host."""
    try:
        result = executor.query(current)
        if result is None:
            seal = getattr(executor, "seal", None)
            if seal and seal(current):
                return project.reconcile_read(current, sealed=True), None
            # Execution may have won the race since the first query.
            if seal:
                result = executor.query(current)
    except (ConnectionError, TimeoutError, sqlite3.Error):
        result = None
    if result is None:
        return project.mark_unknown(current), None
    if current.state == "unknown" and not current.cancel_requested:
        current = project.reconcile_read(current)
    return current, result


def recover(project: Project, executor: CountingExecutor, action, operation_id):
    """Resolve the original mapping. May fence an unsent run, never send."""
    current = project.lookup(action, operation_id)
    if current is None or current.state not in ("running", "unknown"):
        return current
    current, result = resolve_read(project, executor, current)
    if not result or current.cancel_requested or current.approval:
        return current
    return project.record(current.task_id, current.run_id, current.seq + 1,
                          "completed", result=result)


def dispatch(project: Project, executor: CountingExecutor, task_id):
    claim = project.claim(task_id, prepare=executor.prepare)
    if claim is None:
        return project.snapshot(task_id)
    try:
        result = executor.execute(claim)
    except PermissionError:
        return project.snapshot(task_id)
    except (ConnectionError, TimeoutError, sqlite3.Error):
        # The executor may have committed the effect before losing the connection.
        return project.mark_unknown(claim)
    return project.record(task_id, claim.run_id, claim.seq + 1, "completed", result=result)
