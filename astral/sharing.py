"""Immutable local result versions and recipient-only pull subscriptions."""
from dataclasses import dataclass
from threading import RLock
from typing import TYPE_CHECKING
from uuid import uuid4

from .controls import Controls, deadline
from .delegation import identifier


if TYPE_CHECKING:
    from .store import Principal, Store


SHARE_SCHEMA = (
    """CREATE TABLE versions(
        run_id TEXT NOT NULL REFERENCES results(run_id), version INTEGER NOT NULL,
        title TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(run_id, version)
    )""",
    """CREATE TABLE previews(
        preview_id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL, version INTEGER NOT NULL,
        FOREIGN KEY(run_id, version) REFERENCES versions(run_id, version)
    )""",
    """CREATE TABLE shares(
        share_id TEXT PRIMARY KEY NOT NULL, preview_id TEXT NOT NULL REFERENCES previews(preview_id),
        instance TEXT NOT NULL, recipient TEXT NOT NULL, expires INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY(instance, recipient) REFERENCES main_chats(instance, account)
    )""",
    "CREATE INDEX inbox_by_owner ON shares(instance, recipient, revoked, expires)",
)


@dataclass(frozen=True)
class Preview:
    preview_id: str
    version: int
    title: str
    body: str


@dataclass(frozen=True)
class Shared:
    share_id: str
    title: str
    body: str


class ProjectControls(Controls):
    def publish(self, operation_id, task_id, title, body):
        """Trusted local result editor. Append only, even on identical content."""
        if not all(isinstance(s, str) and s.strip() for s in (title, body)):
            raise ValueError("Expected title and body")

        def apply(db):
            task = self.project._task(db, task_id)
            if task.state != "completed":
                raise PermissionError("Result unavailable")
            version, = db.execute("SELECT COALESCE(MAX(version),0)+1 FROM versions WHERE run_id=?",
                                  (task.run_id,)).fetchone()
            db.execute("INSERT INTO versions VALUES (?, ?, ?, ?)", (task.run_id, version, title, body))
            return task_id, str(version)

        return self._submit(operation_id, "publish", (identifier(task_id), title, body), apply)

    def preview(self, task_id):
        with self.project.store._transaction(write=True) as db:
            task = self.project._task(db, task_id)
            row = db.execute("""SELECT version, title, body FROM versions
                                WHERE run_id=? ORDER BY version DESC LIMIT 1""",
                             (task.run_id,)).fetchone()
            if task.state != "completed" or not row:
                raise PermissionError("Result unavailable")
            preview_id = uuid4().hex
            db.execute("INSERT INTO previews VALUES (?, ?, ?)", (preview_id, task.run_id, row[0]))
            return Preview(preview_id, *row)

    def share(self, operation_id, task_id, preview_id, recipient, expires):
        """Recipient is an account in the current instance, never a caller-supplied instance."""
        args = (identifier(task_id), identifier(preview_id), identifier(recipient), deadline(expires))

        def apply(db):
            task = self.project._task(db, task_id)
            instance = self.project.owner.instance
            if task.state != "completed" or not db.execute("""SELECT 1 FROM previews
                    WHERE preview_id=? AND run_id=? AND version=(
                        SELECT MAX(version) FROM versions WHERE run_id=?)""",
                    (preview_id, task.run_id, task.run_id)).fetchone():
                raise PermissionError("请重新预览")
            if expires <= self.project.store.clock() or not db.execute(
                    "SELECT 1 FROM main_chats WHERE instance=? AND account=?",
                    (instance, recipient)).fetchone():
                raise PermissionError("Share unavailable")
            share_id = uuid4().hex
            db.execute("INSERT INTO shares VALUES (?, ?, ?, ?, ?, 0)",
                       (share_id, preview_id, instance, recipient, expires))
            return share_id, "shared"

        return self._submit(operation_id, "share", args, apply)

    def unshare(self, operation_id, share_id):
        def apply(db):
            changed = db.execute("""UPDATE shares SET revoked=1 WHERE share_id=? AND preview_id IN (
                SELECT preview_id FROM previews JOIN runs USING(run_id)
                JOIN operations USING(task_id) WHERE instance=? AND account=? AND project=?)""",
                                 (share_id, *self.project._scope(db))).rowcount
            if not changed:
                raise PermissionError("Share unavailable")
            return share_id, "revoked"

        return self._submit(operation_id, "unshare", (identifier(share_id),), apply)


@dataclass(frozen=True)
class Inbox:
    store: "Store"
    owner: "Principal"

    def _visible(self, query="", share_id=None):
        sql = """SELECT s.share_id, v.title, v.body FROM shares s JOIN previews USING(preview_id)
                 JOIN versions v USING(run_id, version)
                 WHERE s.instance=? AND s.recipient=? AND s.revoked=0 AND s.expires>?
                 AND (instr(v.title,?) OR instr(v.body,?))"""
        with self.store._transaction() as db:
            args = (self.owner.instance, self.owner.account, self.store.clock(), query, query)
            if share_id is not None:
                sql += " AND s.share_id=?"
                args += (identifier(share_id),)
            return [Shared(*row) for row in db.execute(sql + " ORDER BY s.rowid", args)]

    def items(self, query=""):
        return self._visible(query)

    def count(self, query=""):
        return len(self._visible(query))

    def read(self, share_id):
        rows = self._visible(share_id=identifier(share_id))
        if not rows:
            raise PermissionError("分享不可用")
        return rows[0]

    def subscribe(self, share_id):
        return Subscription(self, identifier(share_id))


class Subscription:
    """One local view per account and link. Close on logout, never reuse across accounts.

    Retain no payload between reads. Every render and delayed delivery rechecks the
    immutable link against the live store, including revocations by other processes.
    """
    def __init__(self, inbox, share_id):
        self._lock = RLock()
        self._inbox = inbox
        self._share_id = share_id
        self.poll()

    def close(self):
        with self._lock:
            self._inbox = None

    def poll(self):
        with self._lock:
            if self._inbox is None:
                return None
            try:
                return self._inbox.read(self._share_id)
            except PermissionError:
                self.close()
                return None

    @property
    def content(self):
        return self.poll()

    @property
    def active(self):
        return self.poll() is not None

    def deliver(self, response):
        with self._lock:
            current = self.poll()
            return current if current is not None and current == response else None
