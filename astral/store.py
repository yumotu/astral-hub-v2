"""Private PA conversations. Only trusted host code constructs a Principal."""
import sqlite3
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Callable
from uuid import uuid4

from .controls import CONTROL_SCHEMA
from .experts import EXPERT_SCHEMA
from .sharing import SHARE_SCHEMA, Inbox
from .delegation import Project, PROJECT_SCHEMA, identifier


@dataclass(frozen=True)
class Principal:
    instance: str
    account: str

    def __post_init__(self):
        for value in (self.instance, self.account):
            if not isinstance(value, str) or not value.strip() or value != value.strip():
                raise ValueError("Invalid identity")


@dataclass(frozen=True)
class MainChat:
    pa_id: str
    chat_id: str
    persona: str


@dataclass(frozen=True)
class Message:
    position: int
    text: str
    created_at: str


_SCHEMA = (
    """CREATE TABLE main_chats(
        instance TEXT NOT NULL, account TEXT NOT NULL,
        pa_id TEXT NOT NULL UNIQUE, chat_id TEXT NOT NULL UNIQUE,
        persona TEXT NOT NULL DEFAULT '',
        PRIMARY KEY(instance, account)
    )""",
    """CREATE TABLE messages(
        chat_id TEXT NOT NULL REFERENCES main_chats(chat_id),
        position INTEGER NOT NULL CHECK(position > 0),
        body TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(chat_id, position)
    )""",
)


@dataclass(frozen=True)
class Store:
    path: Path
    clock: Callable[[], float] = time.time

    def inbox(self, owner: Principal):
        return Inbox(self, owner)

    @contextmanager
    def _transaction(self, *, write=False, initialize=False):
        mode = "rwc" if initialize else "rw"
        db = sqlite3.connect(self.path.resolve().as_uri() + "?mode=" + mode, uri=True)
        try:
            with db:
                db.execute("PRAGMA foreign_keys=ON")
                db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
                version = db.execute("PRAGMA user_version").fetchone()[0]
                if initialize and version == 0:
                    if db.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone():
                        raise ValueError("Expected an empty database")
                    for statement in _SCHEMA:
                        db.execute(statement)
                    db.execute("PRAGMA application_id=1095976018")
                    db.execute("PRAGMA user_version=1")
                    version = 1
                if version not in (1, 2, 3, 4, 5) or db.execute("PRAGMA application_id").fetchone()[0] != 1095976018:
                    raise ValueError("Unsupported database")
                if initialize and version == 1:
                    for statement in PROJECT_SCHEMA:
                        db.execute(statement)
                    db.execute("PRAGMA user_version=2")
                    version = 2
                if initialize and version == 2:
                    for statement in CONTROL_SCHEMA + SHARE_SCHEMA:
                        db.execute(statement)
                    db.execute("PRAGMA user_version=3")
                    version = 3
                if initialize and version == 3:
                    for statement in EXPERT_SCHEMA:
                        db.execute(statement)
                    db.execute("PRAGMA user_version=4")
                    version = 4
                if initialize and version == 4:
                    db.execute("""CREATE TABLE IF NOT EXISTS local_messages(
                        chat_id TEXT, position INTEGER, op TEXT, mode TEXT, task TEXT UNIQUE,
                        PRIMARY KEY(chat_id, op), FOREIGN KEY(chat_id,position)
                        REFERENCES messages(chat_id,position), FOREIGN KEY(task) REFERENCES tasks(task_id))""")
                    columns = {r[1] for r in db.execute("PRAGMA table_info(local_messages)")}
                    if "thread" not in columns:
                        db.execute("ALTER TABLE local_messages ADD COLUMN thread TEXT NOT NULL DEFAULT 'main'")
                    db.execute("CREATE INDEX IF NOT EXISTS messages_by_thread ON local_messages(chat_id,thread)")
                    db.execute("PRAGMA user_version=5")
                elif version != 5:
                    raise ValueError("Initialize before using the database")
                yield db
        finally:
            db.close()

    def initialize(self):
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with self._transaction(write=True, initialize=True):
            pass

    def snapshot(self, destination: Path):
        """Back up or restore to a new standalone file, never over an existing one."""
        with self._transaction() as source:
            destination.touch(mode=0o600, exist_ok=False)
            try:
                target = sqlite3.connect(destination)
                try:
                    source.backup(target)
                    if target.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                        raise ValueError("Invalid snapshot")
                    if target.execute("PRAGMA foreign_key_check").fetchone():
                        raise ValueError("Broken references")
                finally:
                    target.close()
            except BaseException:
                destination.unlink()
                raise

    def provision(self, owner: Principal) -> MainChat:
        """Host-only account setup. Ordinary reads never create an account."""
        with self._transaction(write=True) as db:
            db.execute(
                """INSERT INTO main_chats(instance, account, pa_id, chat_id)
                   VALUES (?, ?, ?, ?) ON CONFLICT(instance, account) DO NOTHING""",
                (owner.instance, owner.account, uuid4().hex, uuid4().hex),
            )
            return _main(db, owner)

    def provision_project(self, owner: Principal, project: str):
        """Host-only setup for a private project in this account's namespace."""
        with self._transaction(write=True) as db:
            _main(db, owner)
            db.execute("""INSERT INTO projects VALUES (?, ?, ?)
                          ON CONFLICT DO NOTHING""",
                       (owner.instance, owner.account, identifier(project)))

    def project(self, owner: Principal, project: str):
        return Project(self, owner, identifier(project))

    def bind(self, owner: Principal):
        return Conversation(self, owner)


_DEFAULT = object()


def _main(db, owner, chat_id=_DEFAULT):
    row = db.execute(
        "SELECT pa_id, chat_id, persona FROM main_chats WHERE instance=? AND account=?",
        (owner.instance, owner.account),
    ).fetchone()
    if row is None or (chat_id is not _DEFAULT and chat_id != row[1]):
        raise PermissionError("Conversation unavailable")
    return MainChat(*row)


@dataclass(frozen=True)
class Conversation:
    store: Store
    owner: Principal

    def main(self) -> MainChat:
        with self.store._transaction() as db:
            return _main(db, self.owner)

    def set_persona(self, chat_id: str, persona: str):
        if not isinstance(persona, str):
            raise ValueError("Expected persona text")
        with self.store._transaction(write=True) as db:
            chat = _main(db, self.owner, chat_id)
            db.execute("UPDATE main_chats SET persona=? WHERE chat_id=?", (persona, chat.chat_id))

    def send(self, chat_id: str, text: str) -> int:
        """Append a user message only. Delegation is a separate action."""
        with self.store._transaction(write=True) as db:
            return self._send(db, chat_id, text)

    def _send(self, db, chat_id, text):
        if not isinstance(text, str) or not text.strip():
            raise ValueError("Empty message")
        chat = _main(db, self.owner, chat_id)
        position = db.execute(
            "SELECT COALESCE(MAX(position), 0)+1 FROM messages WHERE chat_id=?",
            (chat.chat_id,),
        ).fetchone()[0]
        db.execute("INSERT INTO messages(chat_id, position, body) VALUES (?, ?, ?)",
                   (chat.chat_id, position, text))
        return position

    def history(self, chat_id: str) -> list[Message]:
        with self.store._transaction() as db:
            chat = _main(db, self.owner, chat_id)
            return [Message(*row) for row in db.execute(
                "SELECT position, body, created_at FROM messages WHERE chat_id=? ORDER BY position",
                (chat.chat_id,),
            )]
