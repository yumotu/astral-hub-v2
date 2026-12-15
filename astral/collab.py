"""Local project grants and read-only lookups over the synthetic execution ledger."""
import hashlib
import json
from uuid import uuid4

from . import routing
from .delegation import IntentConflict
from .experts import PROJECTS

GUEST = {"member_accept": "invite", "member_comment": "invite text"}
ACTIONS = {
    **GUEST, "member_invite": "project role proof", "member_revoke": "invite",
    "member_reply": "invite text", "native_copy": "task version proof",
}


def initialize(db):
    db.execute("""CREATE TABLE IF NOT EXISTS project_members(
        chat TEXT, invite TEXT PRIMARY KEY, project TEXT, role TEXT, state TEXT, refs TEXT)""")
    db.execute("""CREATE TABLE IF NOT EXISTS member_notes(
        invite TEXT, author TEXT, body TEXT)""")
    db.execute("""CREATE TABLE IF NOT EXISTS handoffs(
        chat TEXT, task TEXT, version INTEGER, proof TEXT, copy TEXT UNIQUE, created INTEGER,
        PRIMARY KEY(chat,task,version))""")
    db.execute("""CREATE TABLE IF NOT EXISTS collaboration_ops(
        chat TEXT, actor TEXT, op TEXT, digest TEXT, target TEXT, PRIMARY KEY(chat,actor,op))""")


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def reference(task):
    return digest([task["project"], task["task_id"], task["run_id"], task["artifact"]])


def projects(db, chat, tasks):
    results = {}
    for key in PROJECTS:
        selected = [t for t in tasks if t["project"] == key and t["artifact"]]
        last = db.execute("""SELECT invite,state FROM project_members
            WHERE chat=? AND project=? ORDER BY rowid DESC LIMIT 1""", (chat, key)).fetchone()
        refs = [reference(t) for t in selected]
        results[key] = dict(tasks=[t["task_id"] for t in selected], proofs={
            role: digest([chat, key, last, refs, role]) for role in ("read", "comment")
        })
    return results


def member(db, chat, tasks, invite):
    row = db.execute("""SELECT project,role,state,refs FROM project_members
        WHERE chat=? AND invite=? AND state!='revoked'""", (chat, invite)).fetchone()
    if not row:
        raise PermissionError
    project, role, state, raw = row
    refs = set(json.loads(raw))
    # Omit the private message, other versions, workspace and run metadata entirely.
    items = [t["artifact"] for t in tasks if t["project"] == project and t["artifact"]
             and reference(t) in refs] if state == "active" else []
    notes = [dict(author=a, text=b) for a, b in db.execute(
        "SELECT author,body FROM member_notes WHERE invite=? ORDER BY rowid", (invite,))]
    return dict(id=invite, project=project, name=PROJECTS[project]["name"], role=role,
                state=state, total=len(refs), items=items, notes=notes if items else [])


def binding(db, chat, task, available):
    # Synthetic Native has one session per run. Never resolve by title or by the
    # user's requested route (the actual executor may have changed at dispatch).
    path = (task["route"] or {}).get("path")
    scene, _ = routing.settings(db, chat)
    native = bool(path and path["executor"] == "Native" and path["device"] == "d1")
    live = (native and available and scene != "offline" and not
            (scene == "failure" and path["id"] == "mini") and task["calls"] == 1)
    proof = reference(task) if task["artifact"] else None
    row = db.execute("SELECT copy,created FROM handoffs WHERE chat=? AND task=? AND proof=?",
                     (chat, task["task_id"], proof)).fetchone() if proof else None
    return dict(origin=task["run_id"] if live else None, native=native, proof=proof,
                copy=row[0] if row else None, created=row[1] if row else None)


def lookup(db, chat, tasks, messages, available, key):
    for task in tasks:
        link = binding(db, chat, task, available)
        if not key or key not in (link["origin"], link["copy"]):
            continue
        result = dict(id=key, project=task["project"], task=task["task_id"],
                      artifact=task["artifact"], original=key == link["origin"])
        if result["original"]:
            message = next(m for m in messages if m["task"] == task["task_id"])
            result.update(text=message["text"], time=message["time"], device="d1",
                          sources=[PROJECTS[task["project"]]["sources"][k] for k in task["sources"]])
        else:
            result.update(created=link["created"], origin=link["origin"])
        return result
    raise PermissionError


def catalog(db, chat, tasks, available):
    return dict(projects=projects(db, chat, tasks), members=[
        member(db, chat, tasks, row[0]) for row in db.execute(
            "SELECT invite FROM project_members WHERE chat=? AND state!='revoked'", (chat,))],
        links={t["task_id"]: binding(db, chat, t, available)
               for t in tasks if t["state"] == "completed"},
        receipts=dict(db.execute("SELECT op,target FROM collaboration_ops WHERE chat=? AND actor='A'",
                                 (chat,))))


def change(db, chat, tasks, data):
    action, op = data["action"], data["op"]
    actor = "B" if action in GUEST else "A"
    key = (chat, actor, op)
    previous = db.execute("SELECT digest,target FROM collaboration_ops WHERE chat=? AND actor=? AND op=?",
                          key).fetchone()
    target = data.get("invite")
    if previous:
        if previous[0] != digest(data):
            raise IntentConflict(op)
        return dict(target=previous[1])
    if target:
        grant = member(db, chat, tasks, target)
    if action == "member_invite":
        project, role = data["project"], data["role"]
        preview = projects(db, chat, tasks).get(project)
        if not preview or not preview["tasks"] or preview["proofs"].get(role) != data["proof"]:
            raise IntentConflict(op)
        if db.execute("""SELECT 1 FROM project_members WHERE chat=? AND project=?
                       AND state!='revoked'""", (chat, project)).fetchone():
            raise IntentConflict(op)
        target = uuid4().hex
        refs = [reference(t) for t in tasks if t["task_id"] in preview["tasks"]]
        db.execute("INSERT INTO project_members VALUES (?,?,?,?,'pending',?)",
                   (chat, target, project, role, json.dumps(refs)))
    elif action == "member_revoke":
        db.execute("UPDATE project_members SET state='revoked' WHERE invite=?", (target,))
        db.execute("DELETE FROM member_notes WHERE invite=?", (target,))
    elif action == "member_accept":
        if grant["state"] != "pending":
            raise IntentConflict(op)
        db.execute("UPDATE project_members SET state='active' WHERE invite=?", (target,))
    elif action in ("member_comment", "member_reply"):
        if grant["role"] != "comment" or not grant["items"]:
            raise PermissionError
        db.execute("INSERT INTO member_notes VALUES (?,?,?)", (target, actor, data["text"]))
    elif action == "native_copy":
        task = next((t for t in tasks if t["task_id"] == data["task"]), None)
        if (not task or not task["artifact"] or task["artifact"]["version"] != data["version"]
                or reference(task) != data["proof"]):
            raise IntentConflict(op)
        record = (chat, data["task"], data["version"], data["proof"])
        db.execute("""INSERT OR IGNORE INTO handoffs VALUES (?,?,?,?,?,strftime('%s','now'))""",
                   (*record, uuid4().hex))
        row = db.execute("SELECT copy FROM handoffs WHERE chat=? AND task=? AND version=? AND proof=?",
                         record).fetchone()
        if not row:
            raise IntentConflict(op)
        target = row[0]
    else:
        raise ValueError
    db.execute("INSERT INTO collaboration_ops VALUES (?,?,?,?,?)", (*key, digest(data), target))
    return dict(target=target)
