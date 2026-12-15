"""Private local delegations. The host binds the principal and supplies trusted run receipts."""
import json
from dataclasses import dataclass
from typing import TYPE_CHECKING, Optional
from uuid import uuid4

if TYPE_CHECKING:
    from .store import Principal, Store


PROJECT_SCHEMA = (
    """CREATE TABLE projects(
        instance TEXT NOT NULL, account TEXT NOT NULL, project TEXT NOT NULL,
        PRIMARY KEY(instance, account, project),
        FOREIGN KEY(instance, account) REFERENCES main_chats(instance, account)
    )""",
    """CREATE TABLE operations(
        instance TEXT NOT NULL, account TEXT NOT NULL, project TEXT NOT NULL,
        action TEXT NOT NULL, operation_id TEXT NOT NULL, intent TEXT NOT NULL,
        task_id TEXT NOT NULL UNIQUE,
        PRIMARY KEY(instance, account, project, action, operation_id),
        FOREIGN KEY(instance, account, project) REFERENCES projects(instance, account, project)
    )""",
    """CREATE TABLE tasks(
        task_id TEXT PRIMARY KEY NOT NULL REFERENCES operations(task_id),
        expert TEXT NOT NULL
    )""",
    """CREATE TABLE runs(
        run_id TEXT PRIMARY KEY NOT NULL,
        task_id TEXT NOT NULL UNIQUE REFERENCES tasks(task_id),
        uncertain INTEGER NOT NULL DEFAULT 0 CHECK(uncertain IN (0,1))
    )""",
    """CREATE TABLE pending(
        run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(run_id)
    )""",
    """CREATE TABLE events(
        run_id TEXT NOT NULL REFERENCES runs(run_id),
        seq INTEGER NOT NULL CHECK(seq > 0), state TEXT NOT NULL,
        detail TEXT NOT NULL,
        PRIMARY KEY(run_id, seq)
    )""",
    """CREATE TABLE results(
        run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(run_id),
        reference TEXT NOT NULL, sources TEXT NOT NULL
    )""",
)


def identifier(value):
    if not isinstance(value, str) or not value or value.strip() != value:
        raise ValueError("Invalid identifier")
    return value


@dataclass(frozen=True)
class Intent:
    text: str
    version: str
    scope: str
    expert: str
    sources: tuple[str, ...]

    def encode(self):
        for value in (self.version, self.scope, self.expert):
            identifier(value)
        if not isinstance(self.text, str) or not self.text.strip():
            raise ValueError("Empty instruction")
        if not isinstance(self.sources, tuple):
            raise ValueError("Expected immutable source references")
        for source in self.sources:
            identifier(source)
        return json.dumps([self.text, self.version, self.scope, self.expert, self.sources])


@dataclass(frozen=True)
class Approval:
    request_id: str
    device: str
    action: str
    scope: str
    status: str
    expires: Optional[int]


@dataclass(frozen=True)
class Snapshot:
    task_id: str
    run_id: str
    seq: int
    state: str
    detail: str
    result: Optional[str]
    sources: tuple[str, ...]
    cancel_requested: bool = False
    approval: Optional[Approval] = None


class IntentConflict(ValueError):
    def __init__(self, original):
        super().__init__("内容已变，请重新确认")
        self.original = original


class SequenceGap(ValueError):
    """Read a snapshot before consuming more incremental receipts."""


_SELECT = """
    SELECT t.task_id, r.run_id, e.seq, e.state, e.detail,
           a.reference, a.sources, r.uncertain, r.cancel_requested,
           g.request_id, g.device, g.action, g.scope, g.status, g.expires
    FROM projects p JOIN operations o USING(instance, account, project)
    JOIN tasks t USING(task_id) JOIN runs r USING(task_id)
    JOIN events e USING(run_id)
    LEFT JOIN approvals g ON g.rowid=(
        SELECT MAX(rowid) FROM approvals WHERE run_id=r.run_id)
    LEFT JOIN results a ON a.run_id=r.run_id AND e.state IN ('completed','conflict')
    WHERE p.instance=? AND p.account=? AND p.project=?
"""
_LATEST = " AND e.seq=(SELECT MAX(seq) FROM events WHERE run_id=r.run_id)"
_TERMINAL = ("completed", "failed", "cancelled")


def _snapshot(row, now=None):
    # Worker history has no local control overlay and never borrows future approvals.
    state = row[3]
    approval = None
    cancel = False
    if now is not None:
        cancel = bool(row[8])
        if row[9]:
            status = row[13]
            if status == "approved" and now >= row[14]:
                status = "expired"
            approval = Approval(*row[9:13], status, row[14])
            if state == "running" and status in ("pending", "expired", "revoked", "rejected"):
                state = "waiting"
        if row[7]:
            state = "unknown"
    return Snapshot(*row[:3], state, row[4], row[5],
                    tuple(json.loads(row[6])) if row[6] else (), cancel, approval)


def _append(db, run_id, seq, state, detail=""):
    db.execute("INSERT INTO events VALUES (?, ?, ?, ?)", (run_id, seq, state, detail))


@dataclass(frozen=True)
class Project:
    store: "Store"
    owner: "Principal"
    name: str

    @property
    def controls(self):
        from .sharing import ProjectControls
        return ProjectControls(self)

    def _scope(self, db):
        key = (self.owner.instance, self.owner.account, self.name)
        if not db.execute("SELECT 1 FROM projects WHERE instance=? AND account=? AND project=?",
                          key).fetchone():
            raise PermissionError("Project unavailable")
        return key

    def _task(self, db, task_id):
        row = db.execute(_SELECT + _LATEST + " AND t.task_id=?",
                         (*self._scope(db), identifier(task_id))).fetchone()
        if not row:
            raise PermissionError("Task unavailable")
        return _snapshot(row, self.store.clock())

    def _operation(self, db, action, operation_id):
        key = (*self._scope(db), identifier(action), identifier(operation_id))
        row = db.execute("""SELECT task_id, intent FROM operations WHERE instance=?
                            AND account=? AND project=? AND action=? AND operation_id=?""",
                         key).fetchone()
        return key, row

    def lookup(self, action, operation_id) -> Optional[Snapshot]:
        with self.store._transaction() as db:
            _, row = self._operation(db, action, operation_id)
            return self._task(db, row[0]) if row else None

    def confirm(self, action, operation_id, intent: Intent) -> Snapshot:
        with self.store._transaction(write=True) as db:
            return self._confirm(db, action, operation_id, intent)

    def _confirm(self, db, action, operation_id, intent):
        encoded = intent.encode()
        key, row = self._operation(db, action, operation_id)
        if row:
            current = self._task(db, row[0])
            if encoded != row[1]:
                raise IntentConflict(current)
            return current
        task, run = uuid4().hex, uuid4().hex
        db.execute("INSERT INTO operations VALUES (?, ?, ?, ?, ?, ?, ?)",
                   (*key, encoded, task))
        db.execute("INSERT INTO tasks VALUES (?, ?)", (task, intent.expert))
        db.execute("INSERT INTO runs(run_id, task_id) VALUES (?, ?)", (run, task))
        db.execute("INSERT INTO pending VALUES (?)", (run,))
        _append(db, run, 1, "queued")
        return self._task(db, task)

    def snapshot(self, task_id) -> Snapshot:
        with self.store._transaction() as db:
            return self._task(db, task_id)

    def tasks(self, expert=None) -> list[Snapshot]:
        with self.store._transaction() as db:
            return self._tasks(db, expert)

    def _tasks(self, db, expert=None):
        args = self._scope(db)
        sql = _SELECT + _LATEST
        if expert is not None:
            sql += " AND t.expert=?"
            args += (identifier(expert),)
        now = self.store.clock()
        return [_snapshot(row, now) for row in db.execute(sql + " ORDER BY t.rowid", args)]

    def events(self, task_id, after=0) -> list[Snapshot]:
        with self.store._transaction() as db:
            current = self._task(db, task_id)
            return [_snapshot(row) for row in db.execute(
                _SELECT + " AND r.run_id=? AND e.seq>? ORDER BY e.seq",
                (*self._scope(db), current.run_id, after))]

    def claim(self, task_id, *, prepare=None, guard=None) -> Optional[Snapshot]:
        """Consume the dispatch right permanently, before any external work."""
        with self.store._transaction(write=True) as db:
            current = self._task(db, task_id)
            if guard is not None:
                if current.state != "queued" or current.cancel_requested or not db.execute(
                        "SELECT 1 FROM pending WHERE run_id=?", (current.run_id,)).fetchone():
                    return None
                if not guard(db, current):
                    return None
            if not db.execute("DELETE FROM pending WHERE run_id=?", (current.run_id,)).rowcount:
                return None
            # A crash after prepare but before commit leaves a queued, retryable run.
            # The callback must be idempotent and never perform the work itself.
            if prepare is not None:
                prepare(current)
            _append(db, current.run_id, current.seq + 1, "running")
            return self._task(db, task_id)

    def mark_unknown(self, observed: Snapshot) -> Snapshot:
        """A failed lookup is local uncertainty, never a worker sequence number."""
        with self.store._transaction(write=True) as db:
            current = self._task(db, observed.task_id)
            if current == observed and current.state in ("running", "waiting"):
                db.execute("UPDATE runs SET uncertain=1 WHERE run_id=?", (current.run_id,))
                return self._task(db, observed.task_id)
            return current

    def reconcile_read(self, observed: Snapshot, *, sealed=False) -> Snapshot:
        """Apply a trusted read receipt or a durable refusal, respecting newer controls."""
        with self.store._transaction(write=True) as db:
            current = self._task(db, observed.task_id)
            if (current.run_id != observed.run_id or current.seq != observed.seq
                    or current.state not in ("running", "unknown", "waiting")):
                return current
            db.execute("UPDATE runs SET uncertain=0 WHERE run_id=?", (current.run_id,))
            if sealed:
                state = "cancelled" if current.cancel_requested else "failed"
                _append(db, current.run_id, current.seq + 1, state,
                        "执行器已封存，确认未受理" if current.cancel_requested else
                        "执行器已封存，确认未受理，可重新委派")
            return self._task(db, observed.task_id)

    def record(self, task_id, run_id, seq, state, detail="", result=None) -> Snapshot:
        """Trusted worker only. Unknown work stays unclaimable until a reliable receipt."""
        if type(seq) is not int or seq < 1 or not isinstance(detail, str):
            raise ValueError("Invalid event")
        if state not in (*_TERMINAL, "running"):
            raise ValueError("Invalid state")
        if state == "completed":
            identifier(result)
        elif result is not None:
            raise ValueError("Unexpected result")
        with self.store._transaction(write=True) as db:
            current = self._task(db, task_id)
            if run_id != current.run_id or (current.state == "queued" and not (
                    current.cancel_requested and state == "cancelled")):
                raise PermissionError("Run unavailable")
            if seq < current.seq or current.state == "conflict":
                return current
            if current.state in _TERMINAL:
                if state not in _TERMINAL or (state, result, detail) == (
                        current.state, current.result, current.detail):
                    return current
                # Preserve the original evidence while flagging inconsistent final receipts.
                _append(db, run_id, current.seq + 1, "conflict",
                        json.dumps([seq, state, detail, result]))
                return self._task(db, task_id)
            if seq <= current.seq:
                return current
            if seq != current.seq + 1:
                raise SequenceGap("Refresh snapshot")
            if current.state == "unknown":
                db.execute("UPDATE runs SET uncertain=0 WHERE run_id=?", (run_id,))
            if result is not None:
                encoded, = db.execute("SELECT intent FROM operations WHERE task_id=?",
                                      (task_id,)).fetchone()
                db.execute("INSERT INTO results VALUES (?, ?, ?)",
                           (run_id, result, json.dumps(json.loads(encoded)[4])))
            _append(db, run_id, seq, state, detail)
            return self._task(db, task_id)
