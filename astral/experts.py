"""Local expert identities and revision-bound, explicit project preferences.

Only the owner can manage these records. No preference text in task intents,
receipts, exported templates, shared artifacts or the executor ledger.
"""
import hashlib
import json
from dataclasses import dataclass
from typing import TYPE_CHECKING

from .delegation import IntentConflict

if TYPE_CHECKING:
    from .store import Principal, Store

EXPERT_SCHEMA = (
    """CREATE TABLE experts(
        chat_id TEXT NOT NULL REFERENCES main_chats(chat_id), expert TEXT NOT NULL,
        capability TEXT NOT NULL, instruction TEXT NOT NULL,
        PRIMARY KEY(chat_id, expert))""",
    """CREATE TABLE preferences(
        chat_id TEXT NOT NULL, expert TEXT NOT NULL, project TEXT NOT NULL,
        revision INTEGER NOT NULL, status TEXT NOT NULL, body TEXT,
        rights INTEGER NOT NULL, changed INTEGER NOT NULL, expires INTEGER NOT NULL,
        PRIMARY KEY(chat_id,expert,project,revision),
        FOREIGN KEY(chat_id,expert) REFERENCES experts(chat_id,expert))""",
    """CREATE TABLE expert_receipts(
        chat_id TEXT NOT NULL REFERENCES main_chats(chat_id), op TEXT NOT NULL,
        action TEXT NOT NULL, digest TEXT NOT NULL, target TEXT NOT NULL,
        PRIMARY KEY(chat_id,op))""",
    """CREATE TABLE expert_inputs(
        run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(run_id),
        revision INTEGER NOT NULL, used INTEGER, input_chars INTEGER)""",
)

READ, RETAIN, HANDOFF, MODEL = 1, 2, 4, 8
TEMPLATE = dict(version=1, capability="summarize", instruction="concise")
# Fixed, versioned fixtures. Confirmation supplies a per-run read and handoff
# for the two named abstracts only. They are never imported into memory.
PROJECTS = {
    "p1": dict(name="交互研究", title="跨端工作观察", sources={
        "A": "手机访谈：用户希望在对话里发起委派，离开后仍能继续工作。",
        "B": "桌面观察：核对成果时，用户需要逐条追溯原始资料。",
    }, findings=["手机端用对话发起任务，后台持续处理。", "桌面端集中核对成果，并保留逐条追溯的入口。"]),
    "p2": dict(name="阅读研究", title="阅读习惯观察", sources={
        "C": "阅读访谈：读者在通勤时先标记重点段落。",
        "D": "复盘观察：读者晚间按主题整理书签，补充读书笔记。",
    }, findings=["通勤时先标记重点。", "晚间按主题归纳书签并补充笔记。"]),
}
ACTIONS = {
    "import": "template",
    "preference": "project expert revision text rights expires",
    "revoke": "project expert revision",
    "delete": "project expert revision",
}


def permits(rights, purpose):
    """An additional permission never implies access to the source."""
    required = READ | purpose
    return rights & required == required


def preferred_source(project, note):
    """Only reorder private citations on an unambiguous match of adjacent characters."""
    if not note:
        return None

    def pairs(text):
        return set(zip(text, text[1:]))

    terms = pairs(note)
    ranks = sorted((len(terms & pairs(body)), key)
                   for key, body in PROJECTS[project]["sources"].items())
    return ranks[-1][1] if ranks[-1][0] > ranks[-2][0] else None


def parse_template(raw):
    template = json.loads(raw)
    if (not isinstance(template, dict) or set(template) != set(TEMPLATE)
            or type(template["version"]) is not int or template["version"] != 1
            or template["capability"] not in ("summarize", "compare")
            or template["instruction"] not in ("concise", "cited")):
        raise ValueError("Unsupported template")
    return template


@dataclass(frozen=True)
class Experts:
    store: "Store"
    owner: "Principal"

    def _chat(self, db):
        row = db.execute("SELECT chat_id FROM main_chats WHERE instance=? AND account=?",
                         (self.owner.instance, self.owner.account)).fetchone()
        if not row:
            raise PermissionError
        return row[0]

    def provision(self):
        with self.store._transaction(write=True) as db:
            db.execute("INSERT OR IGNORE INTO experts VALUES (?, 'e1', ?, ?)",
                       (self._chat(db), TEMPLATE["capability"], TEMPLATE["instruction"]))

    def _scope(self, db, expert, project):
        if project not in PROJECTS:
            raise PermissionError
        self.store.project(self.owner, project)._scope(db)
        chat = self._chat(db)
        if not db.execute("SELECT 1 FROM experts WHERE chat_id=? AND expert=?",
                          (chat, expert)).fetchone():
            raise PermissionError
        return chat, expert, project

    def current(self, db, expert, project):
        scope = self._scope(db, expert, project)
        row = db.execute("""SELECT revision,status,body,rights,changed,expires FROM preferences
            WHERE chat_id=? AND expert=? AND project=? ORDER BY revision DESC LIMIT 1""",
                         scope).fetchone()
        if not row:
            return None
        revision, status, body, rights, changed, expires = row
        if status == "active" and expires <= self.store.clock():
            status = "expired"
        active = status == "active"
        return dict(revision=revision, status=status, changed=changed, expires=expires,
                    rights=rights if active else 0, text=body if active and permits(rights, READ) else None)

    def recall(self, db, expert, project, revision, purpose=HANDOFF):
        if purpose not in (READ, RETAIN, HANDOFF, MODEL):
            raise ValueError("Unknown use")
        source = self.current(db, expert, project)
        if (source and source["revision"] == revision and source["text"]
                and permits(source["rights"], purpose)):
            return source["text"]
        return None

    def _change(self, db, data):
        project, expert = data["project"], data["expert"]
        scope = self._scope(db, expert, project)
        old = self.current(db, expert, project)
        if data["revision"] != (old["revision"] if old else 0):
            raise IntentConflict(data["op"])
        now = int(self.store.clock())
        action = data["action"]
        if action == "preference":
            rights, text, expires = data["rights"], data["text"], data["expires"]
            if (not 0 <= rights <= 15 or not permits(rights, RETAIN)
                    or not now < expires <= now + 30 * 86400 or len(text) > 300):
                raise PermissionError
            status = "active"
        else:
            if not old or old["status"] == "deleted" or (
                    action == "revoke" and old["status"] != "active"):
                raise PermissionError
            status = "deleted" if action == "delete" else "revoked"
            rights, text, expires = 0, None, now
        # Retain audit metadata, not superseded content. Revisions are never reused.
        db.execute("""UPDATE preferences SET body=NULL,
                     status=CASE WHEN expires<=? THEN 'expired' ELSE 'replaced' END
                     WHERE chat_id=? AND expert=? AND project=? AND status='active'""",
                   (now, *scope))
        db.execute("INSERT INTO preferences VALUES (?,?,?,?,?,?,?,?,?)",
                   (*scope, data["revision"] + 1, status, text, rights, now, expires))
        return expert

    def command(self, data):
        action, op = data["action"], data["op"]
        if action not in ACTIONS:
            raise ValueError("Unknown action")
        digest = hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()
        with self.store._transaction(write=True) as db:
            chat = self._chat(db)
            old = db.execute("SELECT digest,target FROM expert_receipts WHERE chat_id=? AND op=?",
                             (chat, op)).fetchone()
            if old:
                if old[0] != digest:
                    raise IntentConflict(op)
                return dict(target=old[1])
            if action == "import":
                template = parse_template(data["template"])
                count, = db.execute("SELECT COUNT(*) FROM experts WHERE chat_id=?", (chat,)).fetchone()
                target = "e" + str(count + 1)
                db.execute("INSERT INTO experts VALUES (?,?,?,?)",
                           (chat, target, template["capability"], template["instruction"]))
            else:
                target = self._change(db, data)
            db.execute("INSERT INTO expert_receipts VALUES (?,?,?,?,?)",
                       (chat, op, action, digest, target))
            return dict(target=target)

    def expire(self):
        with self.store._transaction(write=True) as db:
            db.execute("""UPDATE preferences SET body=NULL,status='expired'
                WHERE chat_id=? AND status='active' AND expires<=?""",
                       (self._chat(db), int(self.store.clock())))

    def catalog(self, db):
        chat = self._chat(db)
        records = db.execute("SELECT expert,capability,instruction FROM experts WHERE chat_id=? ORDER BY rowid",
                             (chat,))
        return [dict(id=e, template=dict(version=1, capability=c, instruction=i))
                for e, c, i in records]

    def preferences(self, db):
        chat = self._chat(db)
        result = []
        for e, p in db.execute("SELECT DISTINCT expert,project FROM preferences WHERE chat_id=?", (chat,)):
            history = [dict(revision=v, status=s, changed=t) for v, s, t in db.execute(
                """SELECT revision,status,changed FROM preferences
                   WHERE chat_id=? AND expert=? AND project=? ORDER BY revision DESC""", (chat, e, p))]
            current = self.current(db, e, p)
            history[0]["status"] = current["status"]
            result.append(dict(expert=e, project=p, history=history, **current))
        return result

    def compose(self, project, task):
        """Synthesize a public summary and bind a private reading guide by reference.

        Run after the independent read receipt. Recovery can publish again but
        must not reselect a preference or recompute usage with a newer version.
        """
        if project.owner != self.owner or project.store != self.store:
            raise PermissionError
        with self.store._transaction(write=True) as db:
            current = project._task(db, task.task_id)
            if current.run_id != task.run_id or current.state != "completed":
                raise PermissionError
            binding = db.execute("""
                SELECT t.expert,e.capability,e.instruction,i.revision,i.used FROM tasks t
                JOIN runs r USING(task_id) JOIN experts e ON e.expert=t.expert AND e.chat_id=?
                LEFT JOIN expert_inputs i USING(run_id) WHERE r.run_id=?""",
                (self._chat(db), task.run_id)).fetchone()
            if not binding:
                raise PermissionError("Expert unavailable")
            expert, capability, instruction, revision, used = binding
            source = PROJECTS[project.name]
            if current.sources != tuple(source["sources"]) or len(current.sources) != 2:
                return None  # Do not substitute unrelated material or publish a partial report.
            if used is None and revision is not None:
                note = self.recall(db, expert, project.name, revision) if revision else None
                chars = sum(map(len, source["sources"].values())) + len(note or "")
                db.execute("UPDATE expert_inputs SET used=?, input_chars=? WHERE run_id=?",
                           (int(bool(note)), chars, task.run_id))
            a, b = source["findings"]
            if instruction == "cited":
                a, b = (f"〔{key}〕{line}" for key, line in zip(task.sources, (a, b)))
            body = f"对照一 · {a}\n对照二 · {b}" if capability == "compare" else a + b
            return source["title"], body
