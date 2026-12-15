"""Workspace process/service approvals. Only private child handles have control."""
import json
import os
import select
import subprocess
import sys
import time
from pathlib import Path
from uuid import uuid4

from .delegation import IntentConflict
from .file_lab import SPACES, TTL, digest, pack

ACTIONS = {
    "runtime_preview": "space revision kind mode base",
    **{a: "space request proof" for a in
       ("runtime_approve", "runtime_reject", "runtime_cancel", "runtime_apply")},
}
KINDS = {"process": "样本巡检", "service": "笔记索引"}
OPEN = ("pending", "approved")


class Child:
    def __init__(self, kind, instance):
        self.instance = instance
        self.proc = subprocess.Popen(
            [sys.executable, "-I", "-S", "-B", "-u", str(Path(__file__).with_name("runtime_worker.py")),
             kind, instance], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            cwd="/", env={}, bufsize=0)
        self.pid = self.proc.pid  # display and audit only, never used to deliver a signal
        self.started = time.time()
        self.buffer = b""

    def query(self, command="probe"):
        nonce = uuid4().hex
        self.proc.stdin.write(f"{command} {nonce}\n".encode())
        deadline = time.monotonic() + .65
        while True:
            if b"\n" not in self.buffer:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not select.select([self.proc.stdout], [], [], remaining)[0]:
                    raise TimeoutError
                chunk = os.read(self.proc.stdout.fileno(), 1024)
                if not chunk:
                    raise ConnectionError
                self.buffer += chunk
                continue
            line, self.buffer = self.buffer.split(b"\n", 1)
            result = json.loads(line)
            if result["nonce"] != nonce:
                continue
            if (result["command"] != command or result["instance"] != self.instance
                    or result["pid"] != self.proc.pid):
                raise ConnectionError
            return result["count"]

    def stop(self):
        self.query("stop")
        return self.proc.wait(timeout=1)

    def close(self):
        self.proc.stdin.close()
        try:
            self.proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        finally:
            self.proc.stdout.close()


class RuntimeLab:
    def __init__(self, files, lock):
        import fcntl
        self.files, self.lock = files, lock
        self.store, self.chat = files.store, files.chat
        self.boot = uuid4().hex
        self.children = {}
        self.outcomes = {}
        self.lease = self.store.path.with_suffix(".runtime.lock").open("a")
        try:
            # One host owns the handles. Other views use its loopback HTTP API.
            fcntl.flock(self.lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.store._transaction(write=True) as db:
                db.execute("""CREATE TABLE IF NOT EXISTS runtime_requests(
                    chat TEXT, space TEXT, request TEXT PRIMARY KEY, record TEXT)""")
                db.execute("""CREATE TABLE IF NOT EXISTS runtime_ops(
                    chat TEXT, space TEXT, op TEXT, signature TEXT, target TEXT, PRIMARY KEY(chat,op))""")
        except BaseException:
            self.lease.close()
            raise

    def close(self):
        with self.lock:
            for child in self.children.values():
                child.close()
            self.children.clear()
            self.lease.close()

    def reap(self):
        # No browser needs to stay open to reap a completed inspection.
        for child in self.children.values():
            if child.proc.poll() is not None and not child.proc.stdout.closed:
                child.close()

    def _target(self, space, kind, probe=True):
        if kind not in KINDS or self.lease.closed:
            raise PermissionError
        child = self.children.get((space, kind))
        instance = child.instance if child else None
        running = child is not None and child.proc.poll() is None
        target = dict(kind=kind, label=KINDS[kind], instance=instance,
                      pid=child.pid if child else None, started=child.started if child else None,
                      running=running, verified=True)
        if running and probe:
            try:
                target["count"] = child.query()
            except OSError:
                target.update(verified=False)
        if child and not running:
            target.update(exit=child.proc.returncode)
        target["base"] = digest(pack([self.boot, space, SPACES[space], target["label"],
                                     instance, target["pid"], target["started"], running]))
        return target

    def _save(self, db, r):
        db.execute("""INSERT INTO runtime_requests VALUES(?,?,?,?)
            ON CONFLICT(request) DO UPDATE SET record=excluded.record""",
                   (self.chat, r["space"], r["id"], pack(r)))

    def _check(self, r, rev, current):
        if r["revision"] != rev or r["binding"] != SPACES[r["space"]]:
            return "cancelled"
        if not r["created"] <= self.store.clock() < r["expires"]:
            return "expired"
        if r["before"]["base"] != current["base"]:
            return "conflict"
        return r["state"]

    def _records(self, db, space, rev, targets):
        for raw, in db.execute("""SELECT record FROM runtime_requests
                WHERE chat=? AND space=? ORDER BY rowid DESC""", (self.chat, space)):
            r = json.loads(raw)
            phase = r["state"]
            if phase in OPEN:
                r["state"] = self._check(r, rev, targets[r["kind"]])
            elif phase == "unknown":
                current = targets[r["kind"]]
                if r["id"] in self.outcomes:
                    r.update(self.outcomes[r["id"]])
                elif (r["mode"] == "start" and current["instance"] == r["id"]
                      and current["running"] and "count" in current):
                    # Only an actual probe reply can resolve a lost startup response.
                    r.update(state="done", after=current, checked=self.store.clock())
            if phase != r["state"]:
                self._save(db, r)
            yield r

    def catalog(self, db):
        result = {}
        for space in SPACES:
            _, enabled, rev = self.files._grant(db, space)
            if enabled:
                targets = {k: self._target(space, k, False) for k in KINDS}
                result[space] = dict(active=sum(t["running"] for t in targets.values()),
                                     pending=sum(r["state"] in (*OPEN, "unknown")
                                                 for r in self._records(db, space, rev, targets)))
        return result

    def view(self, space):
        with self.lock, self.store._transaction(write=True) as db:
            _, enabled, rev = self.files._grant(db, space)
            result = dict(enabled=bool(enabled), revision=rev, targets=[], requests=[], receipts={})
            if not enabled:
                return result
            with self.files._folder(db, space):
                targets = {k: self._target(space, k) for k in KINDS}
            result.update(targets=list(targets.values()),
                          requests=list(self._records(db, space, rev, targets)),
                          receipts=dict(db.execute("SELECT op,target FROM runtime_ops WHERE chat=? AND space=?",
                                                   (self.chat, space))))
            return result

    def _load(self, db, data):
        row = db.execute("SELECT record FROM runtime_requests WHERE chat=? AND space=? AND request=?",
                         (self.chat, data["space"], data["request"])).fetchone()
        if not row:
            raise PermissionError
        r = json.loads(row[0])
        if data["proof"] != r["proof"]:
            raise PermissionError
        return r

    def change(self, data, available):
        space, action, op = data["space"], data["action"], data["op"]
        signature = digest(pack(data))
        refused = False
        with self.store._transaction(write=True) as db:
            _, enabled, rev = self.files._grant(db, space)
            if not enabled or self.lease.closed:
                raise PermissionError
            prior = db.execute("SELECT signature,target FROM runtime_ops WHERE chat=? AND op=?",
                               (self.chat, op)).fetchone()
            if prior:
                if prior[0] != signature:
                    raise IntentConflict(op)
                return dict(target=prior[1])
            if action == "runtime_preview":
                kind, mode = data["kind"], data["mode"]
                with self.files._folder(db, space):
                    target = self._target(space, kind)
                if (not target["verified"] or target["base"] != data["base"] or data["revision"] != rev
                        or mode != ("stop" if target["running"] else "start")):
                    raise IntentConflict(op)
                now = self.store.clock()
                r = dict(id=uuid4().hex, revision=rev, space=space, binding=SPACES[space],
                         kind=kind, mode=mode, before=target, created=now, expires=now+TTL)
                r.update(state="pending", proof=digest(pack([self.chat, r])))
            else:
                r = self._load(db, data)
                if r["state"] not in OPEN:
                    raise IntentConflict(op)
                r["state"] = self._check(r, rev, self._target(space, r["kind"], False))
                if r["state"] not in OPEN:
                    refused = True
                elif action == "runtime_cancel":
                    r.update(state="cancelled")
                elif action == "runtime_reject" and r["state"] == "pending":
                    r.update(state="rejected")
                elif action == "runtime_approve" and r["state"] == "pending" and available:
                    r.update(state="approved")
                elif action == "runtime_apply" and r["state"] == "approved" and available:
                    # Commit the one-shot claim before crossing the process boundary.
                    r.update(state="unknown", claimed=self.store.clock())
                else:
                    raise IntentConflict(op)
            self._save(db, r)
            if not refused:
                db.execute("INSERT INTO runtime_ops VALUES(?,?,?,?,?)", (self.chat, space, op, signature, r["id"]))
        if refused:
            raise IntentConflict(op)
        if action == "runtime_apply":
            self._execute(data)
        return dict(target=r["id"])

    def _execute(self, data):
        with self.store._transaction(write=True) as db:
            r = self._load(db, data)
            space, kind = r["space"], r["kind"]
            if r["state"] != "unknown":
                return
            _, enabled, rev = self.files._grant(db, space)
            if not enabled or rev != r["revision"]:
                r.update(state="cancelled")
            else:
                try:
                    with self.files._folder(db, space):
                        current = self._target(space, kind)
                except OSError:
                    r.update(state="conflict")
                else:
                    phase = self._check(dict(r, state="approved"), rev, current)
                    if phase != "approved" or not current["verified"]:
                        r.update(state=phase if phase != "approved" else "conflict")
                    else:
                        self._apply(r)
            self._save(db, r)
        self.outcomes.pop(r["id"], None)

    def _apply(self, r):
        key = r["space"], r["kind"]
        child = self.children.get(key)
        try:
            if r["mode"] == "start":
                if child:
                    child.close()
                try:
                    self.children[key] = Child(r["kind"], r["id"])
                except OSError:
                    r.update(state="unavailable")
                    return
            elif not child or child.instance != r["before"]["instance"] or child.stop() != 0:
                return
            after = self._target(*key)
            if after["verified"] and after["running"] == (r["mode"] == "start"):
                result = dict(state="done", after=after, checked=self.store.clock())
                self.outcomes[r["id"]] = result
                r.update(result)
        except (OSError, subprocess.TimeoutExpired):
            # Unacknowledged effects remain unknown. Never infer them from a PID.
            return
