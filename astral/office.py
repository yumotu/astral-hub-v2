"""S19/S20. Local fixture sources only. No transport, credentials or send operation."""
from uuid import uuid4

from .delegation import IntentConflict

PACKAGES = {"mail": {"mail_unread", "mail_inbox"}, "calendar": {"calendar_today", "calendar_next"}}
BOOKS = ("work", "personal")
GRANTS = {
    "mail": ["mail_read", "mail_state", "mail_draft"],
    "calendar": [b + suffix for b in BOOKS for suffix in ("_read", "_write")],
}
PARENT = {"mail_state": "mail_read", "mail_draft": "mail_read",
          **{b + "_write": b + "_read" for b in BOOKS}}
EVENT = "app revision book entry version text start minutes"
ACTIONS = {
    "app_mail_receive": "app revision",
    "app_mail_read": "app revision entry version",
    "app_mail_draft": "app revision entry version text",
    "app_event_preview": EVENT,
    "app_event_save": EVENT + " proof",
}
LETTERS = (
    ("林澄", "阅读访谈的三个发现", "整理了通勤、午休和睡前三个阅读场景。周五之前能一起过一遍访谈提纲吗？"),
    ("顾言", "工作台走查记录", "桌面和手机的操作记录已整理好。请帮忙核对一下空状态下的引导文案。"),
    ("周岚", "下周交流会安排", "交流会预留了十分钟展示双端体验。请确认演示的先后顺序。"),
)


def initialize(db):
    db.execute("""CREATE TABLE IF NOT EXISTS sample_mail(
        chat TEXT, id TEXT, received INTEGER, sender TEXT, subject TEXT, body TEXT,
        unread INTEGER, draft TEXT, version INTEGER, PRIMARY KEY(chat,id))""")
    db.execute("""CREATE TABLE IF NOT EXISTS sample_calendar(
        chat TEXT, book TEXT, id TEXT, title TEXT, start INTEGER, minutes INTEGER,
        version INTEGER, PRIMARY KEY(chat,book,id))""")
    db.execute("""CREATE TABLE IF NOT EXISTS office_changes(
        chat TEXT, op TEXT, digest TEXT, app TEXT, PRIMARY KEY(chat,op))""")


def snapshot(db, chat, app, grants):
    if app == "mail":
        if "mail_read" not in grants:
            return
        rows = db.execute("""SELECT id,received,sender,subject,body,unread,draft,version
            FROM sample_mail WHERE chat=? ORDER BY received DESC,rowid DESC""", (chat,))
        return dict(kind=app, state="mail_state" in grants, draft="mail_draft" in grants,
                    capacity=len(LETTERS), items=[
                        dict(id=k, received=r, sender=s, subject=t, body=b, unread=bool(u),
                             draft=d if "mail_draft" in grants else None, version=v)
                        for k, r, s, t, b, u, d, v in rows])
    calendars = []
    for book in BOOKS:
        if book + "_read" not in grants:
            continue
        rows = db.execute("""SELECT id,title,start,minutes,version FROM sample_calendar
            WHERE chat=? AND book=? ORDER BY start,id""", (chat, book))
        calendars.append(dict(id=book, write=book + "_write" in grants, items=[
            dict(id=k, title=t, start=s, minutes=m, version=v) for k, t, s, m, v in rows]))
    if calendars:
        return dict(kind=app, books=calendars)


def change(db, chat, cmd, grants, now, digest):
    action, app = cmd["action"], cmd["app"]
    if action.startswith("app_mail_"):
        if app != "mail" or "mail_read" not in grants:
            raise PermissionError
        if action == "app_mail_receive":
            index = db.execute("SELECT count(*) FROM sample_mail WHERE chat=?", (chat,)).fetchone()[0]
            if index >= len(LETTERS):
                raise ValueError
            db.execute("INSERT INTO sample_mail VALUES(?,?,?,?,?,?,1,'',1)",
                       (chat, uuid4().hex, int(now), *LETTERS[index]))
        else:
            key = (chat, cmd["entry"], cmd["version"])
            if action == "app_mail_read" and "mail_state" in grants:
                result = db.execute("""UPDATE sample_mail SET unread=0,version=version+1
                    WHERE chat=? AND id=? AND version=? AND unread=1""", key)
            elif action == "app_mail_draft" and "mail_draft" in grants:
                if len(cmd["text"]) > 1500:
                    raise ValueError
                result = db.execute("""UPDATE sample_mail SET draft=?,version=version+1
                    WHERE chat=? AND id=? AND version=?""", (cmd["text"], *key))
            else:
                raise PermissionError
            if not result.rowcount:
                raise IntentConflict(cmd["op"])
    else:
        book = cmd["book"]
        if (app != "calendar" or book not in BOOKS or book + "_read" not in grants
                or book + "_write" not in grants):
            raise PermissionError
        return _calendar(db, chat, cmd, digest)


def _calendar(db, chat, cmd, digest):
    book, key, version = cmd["book"], cmd["entry"], cmd["version"]
    start, minutes, title = cmd["start"], cmd["minutes"], cmd["text"]
    if (not 946684800 <= start < 4102444800 or start % 60 or minutes not in (15, 30, 45, 60, 90, 120)
            or len(title) > 80 or not title.isprintable()):
        raise ValueError
    if key == "new":
        if version != 0:
            raise ValueError
    elif not db.execute("""SELECT 1 FROM sample_calendar WHERE chat=? AND book=? AND id=?
                            AND version=?""", (chat, book, key, version)).fetchone():
        raise IntentConflict(cmd["op"])
    conflicts = [dict(title=t, start=s, minutes=m) for t, s, m in db.execute(
        """SELECT title,start,minutes FROM sample_calendar
           WHERE chat=? AND book=? AND id!=? AND start<? AND start+minutes*60>? ORDER BY start""",
        (chat, book, key, start + minutes * 60, start))]
    # Bind the confirmation to the same account, operation, event, version and interval.
    proof = digest([chat, {k: cmd[k] for k in (*EVENT.split(), "op")}])
    if cmd["action"] == "app_event_preview":
        return dict(conflicts=conflicts, proof=None if conflicts else proof)
    if conflicts or cmd["proof"] != proof:
        raise IntentConflict(cmd["op"])
    if key == "new":
        db.execute("INSERT INTO sample_calendar VALUES(?,?,?,?,?,?,1)",
                   (chat, book, uuid4().hex, title, start, minutes))
    else:
        db.execute("""UPDATE sample_calendar SET title=?,start=?,minutes=?,version=version+1
                      WHERE chat=? AND book=? AND id=? AND version=?""",
                   (title, start, minutes, chat, book, key, version))
