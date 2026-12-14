"""Single local simulation host. Only its owner and recipient views are provisioned."""
import json
import re
import sqlite3
from dataclasses import asdict
from pathlib import Path
from threading import RLock

from .delegation import Intent, IntentConflict
from .store import Principal, Store
from .synthetic import CountingExecutor, resolve_read

OWNER = Principal("local", "user-a")
RECIPIENT = Principal("local", "user-b")
SOURCES = {"A": "手机访谈：用户希望在对话里发起委派，离开后仍能继续工作。",
           "B": "桌面观察：核对成果时，用户需要逐条追溯原始资料。"}
TITLE = "跨端工作观察"
BODY = "手机端用对话发起任务，后台持续处理。桌面端集中核对成果，并保留逐条追溯的入口。"
WRITE = ("d1", "写入一次", "合成设备的摘要副本")
FIELDS = {
    "message": "text", "delegate": "text mode", "preview": "task",
    "approve": "task request expires", "reject": "task request", "cancel": "task",
    "share": "task preview expires", "unshare": "share",
}


class Local:
    def __init__(self, directory: Path):
        self.lock = RLock()
        self.store = Store(directory / "local.sqlite")
        self.store.initialize()
        self.chat = self.store.provision(OWNER)
        self.store.provision(RECIPIENT)
        self.store.provision_project(OWNER, "p1")
        self.pa = self.store.bind(OWNER)
        self.project = self.store.project(OWNER, "p1")
        self.controls = self.project.controls
        self.inbox = self.store.inbox(RECIPIENT)
        self.executor = CountingExecutor(directory / "effects.sqlite")
        self.executor.initialize()
        with self.store._transaction(write=True) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS local_messages(
                chat_id TEXT, position INTEGER, op TEXT, mode TEXT, task TEXT UNIQUE,
                PRIMARY KEY(chat_id, op), FOREIGN KEY(chat_id,position)
                REFERENCES messages(chat_id,position), FOREIGN KEY(task) REFERENCES tasks(task_id))""")

    def _message(self, op, text, mode):
        # One commit binds the original PA message to the unique accepted task.
        with self.store._transaction(write=True) as db:
            key = (self.chat.chat_id, op)
            old = db.execute("""SELECT position, body, mode, task FROM local_messages
                JOIN messages USING(chat_id,position) WHERE chat_id=? AND op=?""", key).fetchone()
            if old:
                if old[1:3] != (text, mode):
                    raise IntentConflict(op)
                return dict(position=old[0], task=old[3])
            task = None
            if mode:
                intent = Intent(text, "v1", mode, "e1", tuple(SOURCES))
                task = self.project._confirm(db, "delegate", op, intent).task_id
            pos = self.pa._send(db, self.chat.chat_id, text)
            db.execute("INSERT INTO local_messages VALUES (?,?,?,?,?)",
                       (self.chat.chat_id, pos, op, mode, task))
            return dict(position=pos, task=task)

    def command(self, data):
        if not isinstance(data, dict) or not isinstance(data.get("action"), str):
            raise ValueError
        action = data["action"]
        if action not in FIELDS or set(data) != {"action", "op", *FIELDS[action].split()}:
            raise ValueError
        for k, v in data.items():
            if k == "expires":
                if type(v) is not int:
                    raise ValueError
            elif not isinstance(v, str) or not v.strip() or len(v) > 4000:
                raise ValueError
            elif k != "text" and not re.fullmatch("[a-zA-Z0-9_-]{1,64}", v):
                raise ValueError
        op, task = data["op"], data.get("task")
        c = self.controls
        with self.lock:
            if action == "preview":
                return asdict(c.preview(task))
            if action in ("message", "delegate"):
                if action == "delegate" and data["mode"] not in ("read", "approval"):
                    raise ValueError
                return self._message(op, data["text"], data.get("mode"))
            if "expires" in data:
                limit = 86400 if action == "share" else 300
                if data["expires"] > self.store.clock() + limit:
                    raise ValueError
            if action == "approve":
                receipt = c.approve(op, task, data["request"], data["expires"])
            elif action == "reject":
                receipt = c.reject(op, task, data["request"])
            elif action == "cancel":
                receipt = c.cancel(op, task)
            elif action == "share":
                receipt = c.share(op, task, data["preview"], RECIPIENT.account, data["expires"])
            else:
                receipt = c.unshare(op, data["share"])
            return asdict(receipt)

    def _messages(self):
        with self.store._transaction() as db:
            return [dict(position=p, text=text, time=t, op=op, task=task, mode=mode)
                    for p, text, t, op, task, mode in db.execute("""SELECT position,body,
                    created_at,op,task,mode FROM messages JOIN local_messages USING(chat_id,position)
                    WHERE chat_id=? ORDER BY position""", (self.chat.chat_id,))]

    def tick(self):
        # First claim starts only the read. The extra write has its own one-shot grant.
        with self.lock:
            modes = {m["task"]: m["mode"] for m in self._messages()}
            for t in self.project.tasks():
                key = t.task_id
                if key not in modes or t.state in ("cancelled", "failed", "conflict"):
                    continue
                if t.state == "completed":
                    if not self.controls.lookup("publish:" + key):
                        self.controls.publish("publish:" + key, key, TITLE, BODY)
                elif t.cancel_requested:
                    if t.state != "queued":
                        try:
                            sealed = self.executor.seal(t)
                        except (ConnectionError, TimeoutError, sqlite3.Error):
                            self.project.mark_unknown(t)
                            continue
                        if sealed:
                            self.project.reconcile_read(t, sealed=True)
                            continue
                    self.project.record(key, t.run_id, t.seq + 1, "cancelled", "已停止后续动作")
                elif t.state == "queued":
                    try:
                        claim = self.project.claim(key, prepare=self.executor.prepare)
                    except (ConnectionError, TimeoutError, sqlite3.Error, PermissionError):
                        continue  # No claim committed. Retry the queued item next tick.
                    if claim:
                        try:
                            self.executor.execute(claim)
                        except (ConnectionError, TimeoutError, sqlite3.Error, PermissionError):
                            self.project.mark_unknown(claim)
                else:
                    t, result = resolve_read(self.project, self.executor, t)
                    if not result or t.cancel_requested or t.state not in ("running", "waiting"):
                        continue
                    if modes[key] == "approval":
                        grant = t.approval
                        if not grant or grant.status == "expired":
                            suffix = grant.request_id if grant else key
                            self.controls.request("request:" + suffix, key, *WRITE)
                            continue
                        if grant.status == "approved":
                            self.controls.execute_once(key, grant.request_id, *WRITE)
                        elif grant.status != "consumed":
                            continue
                    self.project.record(key, t.run_id, t.seq + 1, "completed", result=result)
                    self.controls.publish("publish:" + key, key, TITLE, BODY)

    def state(self):
        with self.lock, self.store._transaction() as db:
            scope = self.project._scope(db)
            receipts = [dict(op=o, action=a, target=k, outcome=r) for o, a, k, r in db.execute(
                """SELECT operation_id,action,target,outcome FROM controls
                WHERE instance=? AND account=? AND project=? ORDER BY rowid""", scope)]
            shares = [dict(id=i, task=k, version=v, expires=e, revoked=bool(r))
                      for i, k, v, e, r in db.execute("""SELECT share_id,task_id,version,expires,revoked
                      FROM shares s JOIN previews USING(preview_id) JOIN runs USING(run_id)
                      JOIN operations o USING(task_id) WHERE o.instance=? AND account=? AND project=?
                      AND s.instance=o.instance AND s.recipient=?""", (*scope, RECIPIENT.account))]
            tasks = []
            for t in self.project.tasks():
                version = db.execute("""SELECT version,title,body FROM versions WHERE run_id=?
                    ORDER BY version DESC LIMIT 1""", (t.run_id,)).fetchone()
                tasks.append(dict(**asdict(t), calls=self.executor.count(t.run_id),
                                  writes=len(self.controls.writes(t.task_id)),
                                  artifact=dict(zip(("version", "title", "body"), version))
                                  if version and t.state == "completed" else None))
            return dict(messages=self._messages(), tasks=tasks, sources=SOURCES, shares=shares,
                        receipts=receipts, now=int(self.store.clock()), chat=self.chat.chat_id)
