"""S18–S20. Declarative local packages, owned by one synthetic main chat.

No package code or file paths cross the registry boundary. Each module selects
one host projection. The host derives its required grant from that projection.
"""
import hashlib
import json
import re
from uuid import uuid4

from . import office
from .delegation import IntentConflict

ACTIONS = {
    **office.ACTIONS,
    "app_preview": "text",
    "app_install": "text revision",
    "app_grant": "app scope revision",
    "app_revoke": "app scope revision",
    "app_disable": "app revision",
    "app_enable": "app revision",
    "app_rollback": "app revision",
    "app_remove": "app revision",
}
SCOPES = {"progress": "tasks", "results": "tasks", "projects": "projects"}
LIMIT = 12


class PackageError(ValueError):
    pass


def initialize(db):
    office.initialize(db)
    db.execute("""CREATE TABLE IF NOT EXISTS local_apps(
        chat_id TEXT REFERENCES main_chats(chat_id), app TEXT, installation TEXT NOT NULL,
        package TEXT NOT NULL, previous TEXT, enabled INTEGER NOT NULL, grants TEXT NOT NULL,
        PRIMARY KEY(chat_id,app))""")
    db.execute("""CREATE TABLE IF NOT EXISTS app_changes(
        chat_id TEXT REFERENCES main_chats(chat_id), op TEXT, digest TEXT NOT NULL,
        app TEXT NOT NULL, PRIMARY KEY(chat_id,op))""")


def digest(obj):
    body = json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(body.encode()).hexdigest()


def _unique(pairs):
    obj = dict(pairs)
    if len(pairs) != len(obj):
        raise PackageError("应用包包含重复字段")
    return obj


def _key(value):
    return isinstance(value, str) and re.fullmatch("[a-z][a-z0-9-]{0,31}", value)


def _label(value, size):
    return (isinstance(value, str) and 0 < len(value) <= size
            and value.isprintable() and value == value.strip())


def unpack(text):
    try:
        if len(text.encode()) > 4000:
            raise PackageError("应用包超过 4000 字节")
        packet = json.loads(text, object_pairs_hook=_unique)
        if not isinstance(packet, dict) or set(packet) != {"manifest", "sha256"}:
            raise PackageError("请选择星屿 JSON 应用包")
        m = packet["manifest"]
        if digest(m) != packet["sha256"]:
            raise PackageError("应用包校验值不匹配，请重新选择文件")
    except PackageError:
        raise
    except (ValueError, RecursionError) as exc:
        raise PackageError("无法读取应用清单") from exc
    if (not isinstance(m, dict) or set(m) != {"id", "name", "source", "version", "requires", "modules"}
            or not _key(m["id"]) or not _label(m["name"], 20) or not _label(m["source"], 48)
            or type(m["version"]) is not int or not 1 <= m["version"] <= 99999):
        raise PackageError("应用清单字段或版本无效")
    if type(m["requires"]) is not int or m["requires"] != 1:
        raise PackageError("应用不兼容，当前仅支持星屿模块接口 v1")
    if not isinstance(m["modules"], list) or not 1 <= len(m["modules"]) <= 6:
        raise PackageError("每个应用需提供 1 至 6 个模块")
    ids = set()
    metrics = office.PACKAGES.get(m["id"], SCOPES)
    for tile in m["modules"]:
        if (not isinstance(tile, dict) or set(tile) != {"id", "name", "metric"}
                or not _key(tile["id"]) or tile["id"] in ids or not _label(tile["name"], 12)
                or not isinstance(tile["metric"], str) or tile["metric"] not in metrics):
            raise PackageError("模块编号重复、能力不支持或字段无效")
        ids.add(tile["id"])
    return m


def scopes(m):
    if m["id"] in office.GRANTS:
        return office.GRANTS[m["id"]][:]
    return sorted({SCOPES[t["metric"]] for t in m["modules"]})


def _version(db, chat):
    return db.execute("SELECT count(*) FROM app_changes WHERE chat_id=?", (chat,)).fetchone()[0]


def _preview(db, chat, m, current):
    if current:
        if current == m:
            return "duplicate"
        if current["source"] != m["source"] or m["version"] <= current["version"]:
            raise PackageError("应用编号已占用，请核对来源与升级版本")
        old = {t["id"]: t["metric"] for t in current["modules"]}
        new = {t["id"]: t["metric"] for t in m["modules"]}
        if not old.items() <= new.items():
            raise PackageError("升级不能移除或替换现有模块，请保留原模块编号和能力")
        return "upgrade"
    if db.execute("SELECT count(*) FROM local_apps WHERE chat_id=?", (chat,)).fetchone()[0] >= LIMIT:
        raise PackageError("当前仿真最多安装 12 个应用")
    return "install"


def change(db, chat, cmd, now=0):
    action, op = cmd["action"], cmd["op"]
    business = action in office.ACTIONS
    if action not in ("app_preview", "app_event_preview"):
        old = db.execute("""SELECT digest,app FROM app_changes WHERE chat_id=? AND op=?
                            UNION ALL SELECT digest,app FROM office_changes WHERE chat=? AND op=?""",
                         (chat, op, chat, op)).fetchone()
        if old:
            if old[0] != digest(cmd):
                raise IntentConflict(op)
            return {"target": old[1], "revision": _version(db, chat)}
    revision = _version(db, chat)
    if action != "app_preview" and revision != cmd["revision"]:
        raise IntentConflict(op)
    incoming = unpack(cmd["text"]) if action in ("app_preview", "app_install") else None
    app = incoming["id"] if incoming else cmd["app"]
    key = (chat, app)
    row = db.execute("""SELECT package,previous,enabled,grants FROM local_apps
                         WHERE chat_id=? AND app=?""", key).fetchone()
    current, grants = None, set()
    if row and action != "app_remove":
        current, grants = _read(app, row[0], row[3])
    if business:
        if not row or not row[2]:
            raise PermissionError
        result = office.change(db, chat, cmd, grants, now, digest)
        if action == "app_event_preview":
            return result
        db.execute("INSERT INTO office_changes VALUES(?,?,?,?)", (chat, op, digest(cmd), app))
        return {"target": app, "revision": revision}
    if incoming:
        kind = _preview(db, chat, incoming, current)
        if action == "app_preview":
            return dict(manifest=incoming, kind=kind, revision=revision, sha256=digest(incoming),
                        scopes=scopes(incoming), previous=current["version"] if current else None,
                        added=sorted(set(scopes(incoming)) - set(scopes(current) if current else [])))
        if kind == "duplicate":
            return {"target": app, "revision": revision}
        if row:
            db.execute("""UPDATE local_apps SET previous=package,package=?
                          WHERE chat_id=? AND app=?""", (cmd["text"], *key))
        else:
            db.execute("INSERT INTO local_apps VALUES(?,?,?,?,NULL,1,'[]')",
                       (*key, uuid4().hex, cmd["text"]))
    elif not row:
        raise IntentConflict(op)
    elif action == "app_remove":
        db.execute("DELETE FROM local_apps WHERE chat_id=? AND app=?", key)
    elif action == "app_rollback":
        if not row[1]:
            raise PackageError("没有可回退的版本")
        grants.intersection_update(scopes(unpack(row[1])))
        db.execute("""UPDATE local_apps SET package=previous,previous=NULL,grants=?
                      WHERE chat_id=? AND app=?""", (json.dumps(sorted(grants)), *key))
    elif action in ("app_enable", "app_disable"):
        enable = action == "app_enable"
        if bool(row[2]) == enable:
            raise IntentConflict(op)
        db.execute("UPDATE local_apps SET enabled=?,grants='[]' WHERE chat_id=? AND app=?",
                   (enable, *key))
    else:
        scope = cmd["scope"]
        if not row[2] or scope not in scopes(current):
            raise PermissionError
        if action == "app_grant":
            if scope in office.PARENT and office.PARENT[scope] not in grants:
                raise PermissionError
            grants.add(scope)
        else:
            grants.discard(scope)
            grants.difference_update(k for k, parent in office.PARENT.items() if parent == scope)
        db.execute("UPDATE local_apps SET grants=? WHERE chat_id=? AND app=?",
                   (json.dumps(sorted(grants)), *key))
    db.execute("INSERT INTO app_changes VALUES(?,?,?,?)", (chat, op, digest(cmd), app))
    return {"target": app, "revision": revision + 1}


def _read(app, package, saved):
    try:
        m = unpack(package)
        grants = json.loads(saved)
        if (m["id"] != app or not isinstance(grants, list)
                or not all(scope in scopes(m) for scope in grants)):
            raise ValueError
        return m, set(grants)
    except (ValueError, RecursionError) as exc:
        raise PackageError("本地应用记录异常，请移除后重新安装") from exc


def _project(metric, tasks, board, projects):
    if metric == "projects":
        return [[p["name"], sum(t["project"] == key for t in board)] for key, p in projects.items()]
    if metric == "results":
        return [["已有成果", sum(bool(t["artifact"]) for t in tasks)], ["全部任务", len(tasks)]]
    return [["已完成", sum(t["state"] == "completed" for t in tasks)],
            ["进行中", sum(t["state"] in ("queued", "running", "waiting", "unknown") for t in tasks)]]


def catalog(db, chat, builtins, tasks, board, projects):
    modules = dict(builtins["modules"])
    apps = []
    for app, installation, package, previous, enabled, saved in db.execute(
        """SELECT app,installation,package,previous,enabled,grants FROM local_apps
           WHERE chat_id=? ORDER BY rowid""", (chat,)
    ):
        try:
            m, allowed = _read(app, package, saved)
            rollback = _read(app, previous, "[]")[0]["version"] if previous else None
        except PackageError:
            # Leave a removal entry, but expose neither data nor broken module references.
            apps.append(dict(id=app, name=app, version=0, source="本地记录异常", requires=1,
                             modules=[], enabled=False, grants=[], scopes=[], previous=None,
                             unavailable=True))
            continue
        grants = sorted(allowed) if enabled else []
        apps.append(dict(**m, enabled=bool(enabled), grants=grants, scopes=scopes(m),
                         previous=rollback))
        if app in office.PACKAGES:
            try:
                content = office.snapshot(db, chat, app, grants) if enabled else None
                status = "disabled" if not enabled else "ready" if content else "locked"
            except Exception:
                # Fail just this app closed, never substitute the preceding private projection.
                content, status = None, "error"
            for tile in m["modules"]:
                modules["app:" + installation + ":" + tile["id"]] = dict(
                    name=tile["name"], width=1 if tile["metric"] in ("mail_unread", "calendar_today") else 2,
                    height=2, extension=dict(app=app, name=m["name"], scope=scopes(m)[0],
                                             status=status, metric=tile["metric"], office=content))
            continue
        for tile in m["modules"]:
            metric = tile["metric"]
            scope = SCOPES[metric]
            extension = dict(app=app, name=m["name"], scope=scope, metric=metric,
                             status="locked" if enabled else "disabled")
            if scope in grants:
                try:
                    lines = _project(metric, tasks, board, projects)
                except Exception:
                    # Keep a failed projection local to its tile.
                    extension.update(status="error")
                else:
                    extension.update(status="ready", lines=lines)
            modules["app:" + installation + ":" + tile["id"]] = dict(
                name=tile["name"], width=1, height=2, extension=extension)
    return dict(builtins, modules=modules, apps=apps, revision=_version(db, chat),
                receipts=dict(db.execute("""SELECT op,app FROM app_changes WHERE chat_id=?
                    UNION ALL SELECT op,app FROM office_changes WHERE chat=?""", (chat, chat))),
                officeVersion=1)
