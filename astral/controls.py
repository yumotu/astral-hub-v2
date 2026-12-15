"""Local controls. Host clock uses Unix seconds. No external I/O inside transactions."""
import json
from dataclasses import dataclass
from uuid import uuid4

from .delegation import IntentConflict, Project, identifier


CONTROL_SCHEMA = (
    "ALTER TABLE runs ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0",
    """CREATE TABLE controls(
        instance TEXT NOT NULL, account TEXT NOT NULL, project TEXT NOT NULL,
        operation_id TEXT NOT NULL, action TEXT NOT NULL, intent TEXT NOT NULL,
        target TEXT NOT NULL, outcome TEXT NOT NULL,
        PRIMARY KEY(instance, account, project, operation_id),
        FOREIGN KEY(instance, account, project) REFERENCES projects(instance, account, project)
    )""",
    """CREATE TABLE approvals(
        request_id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(run_id),
        device TEXT NOT NULL, action TEXT NOT NULL, scope TEXT NOT NULL,
        status TEXT NOT NULL, expires INTEGER
    )""",
    "CREATE INDEX requests_by_run ON approvals(run_id)",
    # Deliberately no uniqueness constraint here. Count every actual synthetic effect.
    """CREATE TABLE synthetic_writes(
        request_id TEXT NOT NULL REFERENCES approvals(request_id),
        device TEXT NOT NULL, action TEXT NOT NULL, scope TEXT NOT NULL
    )""",
)


@dataclass(frozen=True)
class Receipt:
    operation_id: str
    action: str
    target: str
    outcome: str


def deadline(value):
    if type(value) is not int or not 0 < value < 2**63:
        raise ValueError("Expected Unix seconds")
    return value


@dataclass(frozen=True)
class Controls:
    project: Project

    def _lookup(self, db, operation_id):
        key = (*self.project._scope(db), identifier(operation_id))
        row = db.execute("""SELECT action, target, outcome, intent FROM controls
                            WHERE instance=? AND account=? AND project=? AND operation_id=?""",
                         key).fetchone()
        return key, row

    def lookup(self, operation_id):
        """Historical acknowledgment only. Read the task or share for current authority."""
        with self.project.store._transaction() as db:
            _, row = self._lookup(db, operation_id)
            return Receipt(operation_id, *row[:3]) if row else None

    def _submit(self, operation_id, action, args, apply):
        intent = json.dumps(args)
        with self.project.store._transaction(write=True) as db:
            key, row = self._lookup(db, operation_id)
            if row:
                receipt = Receipt(operation_id, *row[:3])
                if (row[0], row[3]) != (action, intent):
                    raise IntentConflict(receipt)
                return receipt
            target, outcome = apply(db)
            db.execute("INSERT INTO controls VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                       (*key, action, intent, target, outcome))
            return Receipt(operation_id, action, target, outcome)

    def request(self, operation_id, task_id, device, action, scope):
        """Trusted worker pauses the run. A replacement request gets a fresh ID."""
        args = tuple(map(identifier, (task_id, device, action, scope)))

        def apply(db):
            task = self.project._task(db, task_id)
            if task.cancel_requested or task.state not in ("running", "waiting"):
                raise PermissionError("Run unavailable")
            if task.approval and task.approval.status in ("pending", "approved"):
                raise ValueError("Request already active")
            request_id = uuid4().hex
            db.execute("INSERT INTO approvals VALUES (?, ?, ?, ?, ?, 'pending', NULL)",
                       (request_id, task.run_id, device, action, scope))
            return request_id, "pending"

        return self._submit(operation_id, "request", args, apply)

    def _active(self, db, task_id, request_id, expected):
        task = self.project._task(db, task_id)
        request = task.approval
        if (task.cancel_requested or task.state not in ("waiting", "running")
                or not request or request.request_id != identifier(request_id)
                or request.status != expected):
            raise PermissionError("请重新核对请求与授权")
        return task

    def approve(self, operation_id, task_id, request_id, expires):
        def apply(db):
            self._active(db, task_id, request_id, "pending")
            if expires <= self.project.store.clock():
                raise PermissionError("请重新授权")
            db.execute("UPDATE approvals SET status='approved', expires=? WHERE request_id=?",
                       (expires, request_id))
            return request_id, "approved"

        return self._submit(operation_id, "approve", (identifier(task_id), identifier(request_id),
                                                       deadline(expires)), apply)

    def reject(self, operation_id, task_id, request_id):
        def apply(db):
            task = self._active(db, task_id, request_id, "pending")
            db.execute("UPDATE approvals SET status='rejected' WHERE request_id=?", (request_id,))
            db.execute("UPDATE runs SET cancel_requested=1 WHERE run_id=?", (task.run_id,))
            return request_id, "rejected"

        return self._submit(operation_id, "reject", (identifier(task_id), identifier(request_id)), apply)

    def revoke(self, operation_id, task_id, request_id):
        def apply(db):
            self.project._task(db, task_id)
            changed = db.execute("""UPDATE approvals SET status='revoked'
                WHERE request_id=? AND run_id=(SELECT run_id FROM runs WHERE task_id=?)
                AND status='approved'""", (request_id, task_id)).rowcount
            if not changed:
                raise PermissionError("Grant unavailable")
            return request_id, "revoked"

        return self._submit(operation_id, "revoke", (identifier(task_id), identifier(request_id)), apply)

    def cancel(self, operation_id, task_id):
        def apply(db):
            task = self.project._task(db, task_id)
            if task.state not in ("queued", "running", "waiting", "unknown"):
                return task_id, "already_" + task.state
            db.execute("UPDATE runs SET cancel_requested=1 WHERE run_id=?", (task.run_id,))
            db.execute("DELETE FROM pending WHERE run_id=?", (task.run_id,))
            return task_id, "cancel_requested"

        return self._submit(operation_id, "cancel", (identifier(task_id),), apply)

    def execute_once(self, task_id, request_id, device, action, scope, *, allow=None):
        """Trusted synthetic device. The actual write and consumption commit together."""
        target = tuple(map(identifier, (device, action, scope)))
        with self.project.store._transaction(write=True) as db:
            request = self._active(db, task_id, request_id, "approved").approval
            if (request.device, request.action, request.scope) != target:
                raise PermissionError("请重新授权")
            if self.project.store.clock() >= request.expires:
                raise PermissionError("请重新授权")
            if allow is not None and not allow(db):
                return False
            db.execute("INSERT INTO synthetic_writes VALUES (?, ?, ?, ?)", (request_id, *target))
            db.execute("UPDATE approvals SET status='consumed' WHERE request_id=?", (request_id,))
            return True

    def writes(self, task_id):
        with self.project.store._transaction() as db:
            task = self.project._task(db, task_id)
            return db.execute("""SELECT w.request_id, w.device, w.action, w.scope
                FROM synthetic_writes w JOIN approvals a USING(request_id)
                WHERE a.run_id=? ORDER BY w.rowid""", (task.run_id,)).fetchall()
