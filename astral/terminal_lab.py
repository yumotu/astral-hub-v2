"""Opt-in terminal lab. A claim is durable before handing off any snapshot."""
import json
import subprocess
import sys
import threading
from pathlib import Path
from uuid import uuid4

from .delegation import IntentConflict
from .file_lab import SPACES, TTL, digest, pack, read
from .terminal_worker import LIMIT_SECONDS, MAX_LINES

ACTIONS = {
    "term_preview": "space revision recipe name base",
    **{action: "space request proof" for action in
       ("term_approve", "term_start", "term_reject", "term_cancel")},
}
RECIPES = {
    "stats": "统计行数与摘要",
    "outline": "检查一级标题",
    "slow": "超时演练",
}
WAIT = 2
OPEN = ("pending", "approved")


class TerminalLab:
    def __init__(self, files):
        self.files = files
        self.store, self.chat = files.store, files.chat
        with self.store._transaction(write=True) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS terminal_jobs(
                chat TEXT, space TEXT, job TEXT PRIMARY KEY, record TEXT,
                run TEXT UNIQUE, report TEXT)""")
            db.execute("""CREATE TABLE IF NOT EXISTS terminal_actions(
                chat TEXT, space TEXT, op TEXT, digest TEXT, job TEXT,
                PRIMARY KEY(chat,op))""")

    def _inputs(self, db, space):
        with self.files._folder(db, space) as fd:
            for name in sorted(self.files.names(db, space)):
                try:
                    text, version = read(fd, name)
                except (ValueError, OSError, IntentConflict):
                    continue
                if text is not None:
                    yield dict(name=name, version=version)

    def _save(self, db, r):
        db.execute("""INSERT INTO terminal_jobs(chat,space,job,record,run) VALUES (?,?,?,?,?)
            ON CONFLICT(job) DO UPDATE SET record=excluded.record, run=excluded.run""",
                   (self.chat, r["space"], r["id"], pack(r), r.get("run")))

    def _phase(self, db, r, revision):
        if r["revision"] != revision or r["binding"] != SPACES[r["space"]]:
            return "cancelled"
        if not r["created"] <= self.store.clock() < r["expires"]:
            return "expired"
        if (r["recipe"] not in RECIPES or r["limit"] != LIMIT_SECONDS or
                r["lines"] != MAX_LINES or r["label"] != RECIPES[r["recipe"]]):
            return "conflict"
        try:
            with self.files._folder(db, r["space"]) as fd:
                if read(fd, r["name"])[1] != r["base"]:
                    return "conflict"
        except (OSError, ValueError, IntentConflict):
            return "conflict"
        return r["state"]

    def _records(self, db, space, revision, selected=None):
        for raw, report in db.execute("""SELECT record,report FROM terminal_jobs
                WHERE chat=? AND space=? ORDER BY rowid DESC""", (self.chat, space)):
            r = json.loads(raw)
            if r["state"] in OPEN:
                phase = self._phase(db, r, revision)
                if phase != r["state"]:
                    r["state"] = phase
                    self._save(db, r)
            elif r["state"] == "sent":
                result = json.loads(report) if report else {}
                if "exit" in result:
                    r["state"] = ("timeout" if result["stopped"] else
                                  "failed" if result["exit"] else "done")
                elif result.get("unavailable"):
                    r["state"] = "unavailable"
                elif r.get("waitExpired") or not 0 <= self.store.clock() - r["sent"] < WAIT:
                    if not r.get("waitExpired"):
                        r["waitExpired"] = True
                        self._save(db, r)
                    r["state"] = "unknown"
                elif "started" in result:
                    r["state"] = "running"
                if r["id"] == selected:
                    r["report"] = result
            yield r

    def catalog(self, db):
        counts = {}
        for space in SPACES:
            _, enabled, rev = self.files._grant(db, space)
            counts[space] = sum(
                r["state"] in (*OPEN, "sent", "running", "unknown")
                for r in self._records(db, space, rev)) if enabled else 0
        return dict(counts=counts, recipes=RECIPES, limit=LIMIT_SECONDS, lines=MAX_LINES, wait=WAIT)

    def view(self, space, selected=None):
        with self.store._transaction(write=True) as db:
            _, enabled, rev = self.files._grant(db, space)
            view = dict(revision=rev, enabled=bool(enabled), jobs=[], inputs=[], receipts={})
            if not enabled:
                return view
            jobs = list(self._records(db, space, rev, selected))
            if selected and not any(r["id"] == selected for r in jobs):
                raise PermissionError
            view["jobs"] = jobs
            view["receipts"] = dict(db.execute(
                "SELECT op,job FROM terminal_actions WHERE chat=? AND space=?", (self.chat, space)))
            try:
                view["inputs"] = list(self._inputs(db, space))
            except OSError:
                view["missing"] = True
            return view

    def _request(self, db, data):
        row = db.execute("SELECT record FROM terminal_jobs WHERE chat=? AND space=? AND job=?",
                         (self.chat, data["space"], data["request"])).fetchone()
        if not row:
            raise PermissionError
        r = json.loads(row[0])
        if r["proof"] != data["proof"]:
            raise PermissionError
        return r

    def change(self, data, available):
        action, op, space = data["action"], data["op"], data["space"]
        signature = digest(pack(data))
        conflict = False
        with self.store._transaction(write=True) as db:
            _, enabled, rev = self.files._grant(db, space)
            if not enabled:
                raise PermissionError
            prior = db.execute("SELECT digest,job FROM terminal_actions WHERE chat=? AND op=?",
                               (self.chat, op)).fetchone()
            if prior:
                if prior[0] != signature:
                    raise IntentConflict(op)
                return dict(target=prior[1])
            if action == "term_preview":
                recipe, name = data["recipe"], data["name"]
                if recipe not in RECIPES:
                    raise ValueError
                if name not in self.files.names(db, space):
                    raise PermissionError
                with self.files._folder(db, space) as fd:
                    text, base = read(fd, name)
                if rev != data["revision"] or text is None or base != data["base"]:
                    raise IntentConflict(op)
                now = self.store.clock()
                r = dict(id=uuid4().hex, space=space, binding=SPACES[space], revision=rev,
                         name=name, base=base, sha=digest(text), created=now, expires=now+TTL,
                         recipe=recipe, label=RECIPES[recipe], limit=LIMIT_SECONDS, lines=MAX_LINES)
                r.update(proof=digest(pack([self.chat, r])), state="pending")
            else:
                r = self._request(db, data)
                if r["state"] not in OPEN:
                    raise IntentConflict(op)
                r["state"] = self._phase(db, r, rev)
                if r["state"] not in OPEN:
                    conflict = True  # Commit observed invalidations even on refusal.
                elif action == "term_reject" and r["state"] == "pending":
                    r.update(state="rejected")
                elif action == "term_cancel":
                    r.update(state="cancelled")
                elif action == "term_approve" and r["state"] == "pending":
                    if not available:
                        raise PermissionError
                    r.update(state="approved", approved=self.store.clock())
                elif action == "term_start" and r["state"] == "approved":
                    if not available:
                        raise PermissionError
                    r.update(state="sent", run=uuid4().hex, sent=self.store.clock())
                else:
                    raise IntentConflict(op)
            self._save(db, r)
            if not conflict:
                db.execute("INSERT INTO terminal_actions VALUES (?,?,?,?,?)",
                           (self.chat, space, op, signature, r["id"]))
        if conflict:
            raise IntentConflict(op)
        if action == "term_start":
            self._launch(data)
        return dict(target=r["id"])

    def _launch(self, data):
        # Only the winning request enters here. No retry path dispatches a claim.
        with self.store._transaction(write=True) as db:
            r = self._request(db, data)
            space = r["space"]
            _, enabled, rev = self.files._grant(db, space)
            phase = self._phase(db, r, rev) if enabled else "cancelled"
            if phase != "sent":
                r.update(state=phase)
                self._save(db, r)
                return
            with self.files._folder(db, space) as fd:
                text, version = read(fd, r["name"])
                if version != r["base"]:
                    r.update(state="conflict")
                    self._save(db, r)
                    return
                worker = Path(__file__).resolve().with_name("terminal_worker.py")
                try:
                    proc = subprocess.Popen(
                        [sys.executable, "-I", "-S", "-B", str(worker), str(self.store.path.resolve()),
                         r["id"], r["run"], str(fd), r["recipe"], r["sha"]], pass_fds=(fd,),
                        stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        start_new_session=True, env={})
                except OSError:
                    r.update(state="unavailable")
                    self._save(db, r)
                    return
                threading.Thread(target=proc.wait, daemon=True).start()
                with proc.stdin:
                    proc.stdin.write(text.encode("utf-8"))
