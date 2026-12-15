"""Single local simulation host. Only its owner and recipient views are provisioned."""
import re
import sqlite3
import time
from dataclasses import asdict, replace
from pathlib import Path
from threading import RLock

from . import apps, collab, file_lab, routing, runtime_lab, terminal_lab, workbench, workspace_git
from .delegation import Intent, IntentConflict
from .experts import ACTIONS, PROJECTS, Experts, preferred_source
from .store import Principal, Store
from .synthetic import CountingExecutor, resolve_read

OWNER = Principal("local", "user-a")
RECIPIENT = Principal("local", "user-b")
WRITE = ("d1", "写入一次", "合成设备的摘要副本")
FIELDS = {
    **ACTIONS, **workbench.ACTIONS, **apps.ACTIONS, **collab.ACTIONS, **file_lab.ACTIONS,
    **terminal_lab.ACTIONS, **workspace_git.ACTIONS, **runtime_lab.ACTIONS,
    "route_scene": "scene revision",
    "message": "text", "delegate": "text mode", "preview": "task",
    "approve": "task request expires", "reject": "task request", "cancel": "task",
    "share": "task preview expires", "unshare": "share",
}


class Local:
    def __init__(self, directory: Path, *, available=True, clock=time.time,
                 file_lab_enabled=False, terminal_lab_enabled=False, git_lab_enabled=False,
                 runtime_lab_enabled=False):
        self.available = available
        self.lock = RLock()
        self.store = Store(directory / "local.sqlite", clock=clock)
        self.store.initialize()
        self.chat = self.store.provision(OWNER)
        with_files = file_lab_enabled or terminal_lab_enabled or git_lab_enabled or runtime_lab_enabled
        self.files = file_lab.FileLab(self.store, self.chat.chat_id) if with_files else None
        self.git = workspace_git.WorkspaceGit(self.files) if git_lab_enabled else None
        self.terminal = terminal_lab.TerminalLab(self.files) if terminal_lab_enabled else None
        self.store.provision(RECIPIENT)
        for name in PROJECTS:
            self.store.provision_project(OWNER, name)
        self.experts = Experts(self.store, OWNER)
        self.experts.provision()
        self.projects = {name: self.store.project(OWNER, name) for name in PROJECTS}
        self.pa = self.store.bind(OWNER)
        self.project = self.projects["p1"]
        self.controls = self.project.controls
        self.inbox = self.store.inbox(RECIPIENT)
        self.executor = CountingExecutor(directory / "effects.sqlite")
        self.executor.initialize()
        with self.store._transaction(write=True) as db:
            workbench.initialize(db)
            apps.initialize(db)
            collab.initialize(db)
            routing.initialize(db)
        self.runtime = runtime_lab.RuntimeLab(self.files, self.lock) if runtime_lab_enabled else None

    def _message(self, op, text, mode, project="p1", expert="e1", revision=0, thread="main",
                 rules=None):
        # One commit binds the original PA message to the unique accepted task.
        with self.store._transaction(write=True) as db:
            key = (self.chat.chat_id, op)
            old = db.execute("""SELECT position, body, mode, task, thread FROM local_messages
                JOIN messages USING(chat_id,position) WHERE chat_id=? AND op=?""", key).fetchone()
            if old:
                if old[1:3] != (text, mode) or old[4] != thread:
                    raise IntentConflict(op)
                if old[3] and self._binding(db, old[3]) != (project, expert, revision):
                    raise IntentConflict(op)
                if old[3]:
                    routing.verify_retry(db, old[3], rules)
                return dict(position=old[0], task=old[3])
            task = None
            if mode:
                # BEGIN IMMEDIATE serializes concurrent first confirmations. A cancelled
                # run still binds its thread. Mixed legacy history stays readable only.
                other = db.execute("""SELECT 1 FROM local_messages m JOIN tasks t ON t.task_id=m.task
                    WHERE m.chat_id=? AND m.thread=? AND t.expert<>? LIMIT 1""",
                                   (self.chat.chat_id, thread, expert)).fetchone()
                if other:
                    raise IntentConflict(op)
                self.experts._scope(db, expert, project)
                if revision and not self.experts.recall(db, expert, project, revision):
                    raise PermissionError
                version = routing.intent_version(rules, revision)
                intent = Intent(text, version, mode, expert, tuple(PROJECTS[project]["sources"]))
                accepted = self.projects[project]._confirm(db, "delegate", op, intent)
                task = accepted.task_id
                routing.bind(db, self.chat.chat_id, accepted.run_id, rules, project, revision,
                             mode, self.store.clock())
                db.execute("INSERT INTO expert_inputs(run_id,revision) VALUES (?,?)",
                           (accepted.run_id, revision))
            pos = self.pa._send(db, self.chat.chat_id, text)
            db.execute("INSERT INTO local_messages(chat_id,position,op,mode,task,thread) VALUES (?,?,?,?,?,?)",
                       (self.chat.chat_id, pos, op, mode, task, thread))
            return dict(position=pos, task=task)

    def _binding(self, db, task):
        row = db.execute("""SELECT project,expert,COALESCE(revision,0)
            FROM operations JOIN tasks USING(task_id) JOIN runs USING(task_id)
            LEFT JOIN expert_inputs USING(run_id)
            WHERE instance=? AND account=? AND task_id=?""",
            (OWNER.instance, OWNER.account, task)).fetchone()
        if not row:
            raise PermissionError
        return row

    def _controls(self, task, share):
        with self.store._transaction() as db:
            if share:
                row = db.execute("""SELECT task_id FROM shares JOIN previews USING(preview_id)
                    JOIN runs USING(run_id) WHERE share_id=?""", (share,)).fetchone()
                if not row:
                    raise PermissionError
                task = row[0]
            return self.projects[self._binding(db, task)[0]].controls

    def command(self, data):
        if not isinstance(data, dict) or not isinstance(data.get("action"), str):
            raise ValueError
        action = data["action"]
        fields = {"action", "op", *FIELDS.get(action, "").split()}
        if action in ("delegate", "message") and "thread" in data:
            fields.add("thread")
        if action == "delegate" and "project" in data:
            fields.update(("project", "expert", "revision"))
        if action == "delegate":
            fields.update(routing.DEFAULT.keys() & data.keys())
        if action not in FIELDS or set(data) != fields:
            raise ValueError
        for k, v in data.items():
            if action in ("file_preview", "term_preview") and k in ("name", "text"):
                if not isinstance(v, str) or len(v) > 4000:
                    raise ValueError
            elif k in ("expires", "revision", "rights", "budget", "start", "minutes", "version"):
                if type(v) is not int or not 0 <= v < 2**63:
                    raise ValueError
            elif not isinstance(v, str) or not v.strip() or len(v) > 4000:
                raise ValueError
            elif k not in ("text", "template") and not re.fullmatch("[a-zA-Z0-9_-]{1,64}", v):
                raise ValueError
        op, task = data["op"], data.get("task")
        with self.lock:
            if action in runtime_lab.ACTIONS:
                if not self.runtime:
                    raise PermissionError
                return self.runtime.change(data, self.available)
            if action in workspace_git.ACTIONS:
                if not self.git:
                    raise PermissionError
                return self.git.change(data, self.available)
            if action in terminal_lab.ACTIONS:
                if not self.terminal:
                    raise PermissionError
                return self.terminal.change(data, self.available)
            if action in file_lab.ACTIONS:
                if not self.files:
                    raise PermissionError
                return self.files.change(data, self.available)
            if action in collab.ACTIONS:
                with self.store._transaction(write=True) as db:
                    return collab.change(db, self.chat.chat_id, self._work_tasks(db), data)
            if action == "route_scene":
                with self.store._transaction(write=True) as db:
                    return routing.change(db, self.chat.chat_id, data)
            if action in apps.ACTIONS:
                with self.store._transaction(write=action not in ("app_preview", "app_event_preview")) as db:
                    return apps.change(db, self.chat.chat_id, data, self.store.clock())
            if action in workbench.ACTIONS:
                with self.store._transaction(write=True) as db:
                    return workbench.change(db, self.chat.chat_id, data)
            if action in ACTIONS:
                return self.experts.command(data)
            if action in ("message", "delegate"):
                if action == "delegate" and data["mode"] not in ("read", "approval"):
                    raise ValueError
                return self._message(op, data["text"], data.get("mode"), data.get("project", "p1"),
                                     data.get("expert", "e1"), data.get("revision", 0),
                                     data.get("thread", "main"), routing.policy(data))
            c = self._controls(task, data.get("share"))
            if action in ("preview", "share"):
                snapshot = c.project.snapshot(task)
                if snapshot.sources != tuple(PROJECTS[c.project.name]["sources"]) or len(snapshot.sources) != 2:
                    raise PermissionError("Sources unavailable")
            if action == "preview":
                return asdict(c.preview(task))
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

    def _messages(self, db):
        return [dict(position=p, text=text, time=t, op=op, task=task, mode=mode, thread=thread)
                    for p, text, t, op, task, mode, thread in db.execute("""SELECT position,body,
                    created_at,op,task,mode,thread FROM messages JOIN local_messages USING(chat_id,position)
                    WHERE chat_id=? ORDER BY position""", (self.chat.chat_id,))]

    def tick(self):
        # First claim starts only the read. The extra write has its own one-shot grant.
        with self.lock:
            if self.runtime:
                self.runtime.reap()
            with self.store._transaction() as db:
                modes = {m["task"]: m["mode"] for m in self._messages(db)}
            self.experts.expire()
            for project in self.projects.values():
                self._advance(project, modes)

    def _advance(self, project, modes):
        controls = project.controls
        for t in project.tasks():
            key = t.task_id
            if key not in modes or t.state in ("cancelled", "failed", "conflict"):
                continue
            if t.state == "completed":
                if not controls.lookup("publish:" + key):
                    self._publish(project, t)
            elif t.cancel_requested:
                if t.state != "queued":
                    t, result = resolve_read(project, self.executor, t)
                    if not result:
                        # A seal already settled cancellation, or evidence is still missing.
                        continue
                project.record(key, t.run_id, t.seq + 1, "cancelled", "已停止后续动作")
            elif not self.available:
                continue
            elif t.state == "queued":
                self._dispatch(project, key, modes[key])
            else:
                t, result = resolve_read(project, self.executor, t)
                if not result or t.cancel_requested or t.state not in ("running", "waiting"):
                    continue
                if modes[key] == "approval":
                    grant = t.approval
                    if not grant or grant.status == "expired":
                        suffix = grant.request_id if grant else key
                        controls.request("request:" + suffix, key, *WRITE)
                        continue
                    if grant.status == "approved":
                        def allow(db):
                            return routing.allow_write(db, self.chat.chat_id, t.run_id,
                                                       WRITE[0], self.store.clock())
                        if not controls.execute_once(key, grant.request_id, *WRITE, allow=allow):
                            continue
                    elif grant.status != "consumed":
                        continue
                t = project.record(key, t.run_id, t.seq + 1, "completed", result=result)
                self._publish(project, t)

    def _dispatch(self, project, key, mode):
        path = None

        def reserve(db, current):
            nonlocal path
            _, _, revision = self._binding(db, key)
            path = routing.reserve(db, self.chat.chat_id, current, project.name,
                                   revision, mode, self.store.clock())
            return bool(path)

        try:
            claim = project.claim(key, prepare=self.executor.prepare, guard=reserve)
        except (ConnectionError, TimeoutError, sqlite3.Error, PermissionError):
            return  # No claim committed. Retry the queued item next tick.
        if claim:
            try:
                replace(self.executor, profile=path).execute(claim)
            except (ConnectionError, TimeoutError, sqlite3.Error, PermissionError):
                project.mark_unknown(claim)

    def _publish(self, project, task):
        summary = self.experts.compose(project, task)
        if summary:
            project.controls.publish("publish:" + task.task_id, task.task_id, *summary)

    def _work_tasks(self, db, messages=None):
        if messages is None:
            messages = self._messages(db)
        positions = {m["task"]: m["position"] for m in messages if m["task"]}
        tasks = [self._describe(db, project, t) for project in self.projects.values()
                 for t in project._tasks(db) if t.task_id in positions]
        tasks.sort(key=lambda t: positions[t["task_id"]])
        return tasks

    def member(self, invite):
        with self.lock, self.store._transaction() as db:
            return collab.member(db, self.chat.chat_id, self._work_tasks(db), invite)

    def lookup(self, key):
        with self.lock, self.store._transaction() as db:
            messages = self._messages(db)
            return collab.lookup(db, self.chat.chat_id, self._work_tasks(db, messages),
                                 messages, self.available, key)

    def state(self):
        # The file lab persists observed expirations/conflicts before reporting counts.
        with self.lock, self.store._transaction(write=bool(self.files)) as db:
            scope = (OWNER.instance, OWNER.account)
            receipts = [dict(op=o, action=a, target=k, outcome=r) for o, a, k, r in db.execute(
                """SELECT operation_id,action,target,outcome FROM controls
                WHERE instance=? AND account=? ORDER BY rowid""", scope)]
            receipts.extend(dict(op=o, action=a, target=t, outcome="saved") for o, a, t in db.execute(
                "SELECT op,action,target FROM expert_receipts WHERE chat_id=?", (self.chat.chat_id,)))
            shares = [dict(id=i, task=k, version=v, expires=e, revoked=bool(r))
                      for i, k, v, e, r in db.execute("""SELECT share_id,task_id,version,expires,revoked
                      FROM shares s JOIN previews USING(preview_id) JOIN runs USING(run_id)
                      JOIN operations o USING(task_id) WHERE o.instance=? AND account=?
                      AND s.instance=o.instance AND s.recipient=?""", (*scope, RECIPIENT.account))]
            messages = self._messages(db)
            tasks = self._work_tasks(db, messages)
            board = workbench.snapshot(db, self.chat.chat_id)
            return dict(messages=messages, tasks=tasks, shares=shares,
                        workspaceGit=bool(self.git),
                        workspaceRuntime=self.runtime.catalog(db) if self.runtime else None,
                        terminal=self.terminal.catalog(db) if self.terminal else None,
                        fileSpaces=self.files.catalog(db) if self.files else None,
                        collaboration=collab.catalog(db, self.chat.chat_id, tasks, self.available),
                        taskIndex=workbench.task_index(tasks),
                        boardReceipts=dict(db.execute(
                            "SELECT op,thread FROM board_changes WHERE chat_id=?", (self.chat.chat_id,))),
                        board=board,
                        routing=routing.catalog(db, self.chat.chat_id, self.store.clock()),
                        tileCatalog=apps.catalog(db, self.chat.chat_id, workbench.TILES,
                                                 tasks, board, PROJECTS),
                        workspaces=workbench.WORKSPACES,
                        projects={key: dict(name=p["name"], sources=list(p["sources"]))
                                  for key, p in PROJECTS.items()},
                        sources={k: v for p in PROJECTS.values() for k, v in p["sources"].items()},
                        experts=self.experts.catalog(db), preferences=self.experts.preferences(db),
                        available=self.available, receipts=receipts,
                        now=int(self.store.clock()), chat=self.chat.chat_id)

    def _describe(self, db, project, task):
        _, expert, revision = self._binding(db, task.task_id)
        valid = task.sources == tuple(PROJECTS[project.name]["sources"]) and len(task.sources) == 2
        version = db.execute("""SELECT version,title,body FROM versions WHERE run_id=?
            ORDER BY version DESC LIMIT 1""", (task.run_id,)).fetchone()
        usage = db.execute("SELECT used,input_chars FROM expert_inputs WHERE run_id=?",
                           (task.run_id,)).fetchone()
        used, chars = usage or (None, None)
        note = None
        if used and valid and task.state == "completed":
            note = self.experts.recall(db, expert, project.name, revision)
        renewal = bool(task.approval and db.execute(
            "SELECT COUNT(*) FROM approvals WHERE run_id=?", (task.run_id,)).fetchone()[0] > 1)
        try:
            calls = self.executor.count(task.run_id)
        except sqlite3.Error:
            calls = None  # Missing evidence is not zero calls.
        try:
            meter = self.executor.meter(task.run_id) if calls else None
        except sqlite3.Error:
            meter = None
        activity = db.execute("""SELECT COALESCE(a.changed,CAST(strftime('%s',m.created_at) AS INTEGER))
            FROM local_messages l JOIN messages m USING(chat_id,position)
            LEFT JOIN run_activity a ON a.run_id=? WHERE l.task=? AND l.chat_id=?""",
            (task.run_id, task.task_id, self.chat.chat_id)).fetchone()[0]
        snapshot = asdict(task)
        if not valid:
            snapshot["sources"] = ()
        writes = db.execute("""SELECT COUNT(*) FROM synthetic_writes
            JOIN approvals USING(request_id) WHERE run_id=?""", (task.run_id,)).fetchone()[0]
        return dict(**snapshot, calls=calls, writes=writes,
                    route=routing.describe(db, task.run_id, calls, meter), activity=activity,
                    project=project.name, expert=expert, revision=revision, preference=note,
                    renewal=renewal, firstSource=preferred_source(project.name, note),
                    used=bool(used) if used is not None else None, inputChars=chars,
                    artifact=dict(zip(("version", "title", "body"), version))
                    if valid and version and task.state == "completed" else None)
