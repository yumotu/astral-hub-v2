"""Local-only route planner. All profiles run against the same synthetic ledger."""

import hashlib
import json

from .delegation import IntentConflict

DIMENSIONS = ("provider", "model", "executor", "device")
DEFAULT = dict.fromkeys(DIMENSIONS, "auto")
DEFAULT.update(reach="local", priority="cost", budget=8)
SCENES = {
    "normal": "正常",
    "offline": "本地资源离线",
    "readonly": "d1 暂停写入",
    "failure": "首选轻量模型启动失败",
    "revoked": "订阅能力未核验",
    "unmetered": "缺少用量回执",
}


def profile(key, kind, provider, model, executor, device, cost, latency, writable=False):
    # Fixture cost for one run over the two authorized summaries, not token pricing.
    return {
        "id": key,
        "kind": kind,
        "provider": provider,
        "model": model,
        "executor": executor,
        "device": device,
        "priceVersion": "sim-v1",
        "cost": cost,
        "latency": latency,
        "writable": writable,
    }


PROFILES = (
    profile("mini", "本地", "Local", "Mini", "Native", "d1", 2, 480, True),
    profile("pro", "本地", "Local", "Pro", "Native", "d1", 4, 180, True),
    profile("reader", "本地", "Local", "Mini", "Reader", "d2", 2, 600),
    profile("pool", "管理员分配", "Pool", "Pro", "Reader", "d2", 4, 130),
    profile("own", "自有 API", "Owned", "Nova", "Bridge", "d2", 8, 80),
    profile("plan", "授权订阅", "Plan", "Swift", "Reader", "d2", 2, 210),
)
POOL_LIMIT = 3
COOLDOWN = 5


def initialize(db):
    db.execute("""CREATE TABLE IF NOT EXISTS route_settings(
        chat_id TEXT PRIMARY KEY, scene TEXT NOT NULL, revision INTEGER NOT NULL)""")
    db.execute("""CREATE TABLE IF NOT EXISTS route_runs(
        run_id TEXT PRIMARY KEY REFERENCES runs(run_id), chat_id TEXT NOT NULL,
        policy TEXT NOT NULL, preferred TEXT NOT NULL, selected TEXT, dispatched INTEGER,
        reason TEXT NOT NULL DEFAULT '', blocked TEXT NOT NULL DEFAULT '')""")
    db.execute("""CREATE INDEX IF NOT EXISTS route_reservations
        ON route_runs(chat_id, dispatched)""")
    db.execute("""CREATE TABLE IF NOT EXISTS run_activity(
        run_id TEXT PRIMARY KEY REFERENCES runs(run_id), changed INTEGER NOT NULL)""")
    for table, event in (
        ("events", "INSERT"),
        ("runs", "UPDATE"),
        ("approvals", "INSERT"),
        ("approvals", "UPDATE"),
        ("versions", "INSERT"),
        ("route_runs", "UPDATE"),
    ):
        db.execute(f"""CREATE TRIGGER IF NOT EXISTS activity_{table}_{event}
            AFTER {event} ON {table} BEGIN
            INSERT OR REPLACE INTO run_activity VALUES (NEW.run_id, CAST(strftime('%s','now') AS INTEGER));
            END""")


def settings(db, chat):
    return db.execute(
        "SELECT scene,revision FROM route_settings WHERE chat_id=?", (chat,)
    ).fetchone() or ("normal", 0)


def change(db, chat, data):
    if data["scene"] not in SCENES:
        raise ValueError
    scene, revision = settings(db, chat)
    if data["revision"] != revision:
        if data["revision"] + 1 == revision and data["scene"] == scene:
            return {"target": scene}
        raise IntentConflict(data["op"])
    db.execute(
        "INSERT OR REPLACE INTO route_settings VALUES (?,?,?)", (chat, data["scene"], revision + 1)
    )
    return {"target": data["scene"]}


def catalog(db, chat, now):
    scene, revision = settings(db, chat)
    used, last = db.execute(
        """SELECT COUNT(*),MAX(dispatched) FROM route_runs
        WHERE chat_id=? AND dispatched IS NOT NULL AND json_extract(selected,'$.id')='pool'""",
        (chat,),
    ).fetchone()
    items = []
    for p in PROFILES:
        key = p["id"]
        unavailable = ""
        if (
            (scene == "offline" and p["provider"] == "Local")
            or (scene == "failure" and key == "mini")
            or (scene == "revoked" and key == "plan")
        ):
            unavailable = SCENES[scene]
        elif key == "pool":
            if used >= POOL_LIMIT:
                unavailable = "分配配额已用尽"
            elif last is not None and now < last + COOLDOWN:
                unavailable = "分配资源限流中"
        items.append(
            dict(
                p,
                selectable=not (
                    (scene == "revoked" and key == "plan") or (key == "pool" and used >= POOL_LIMIT)
                ),
                unavailable=unavailable,
                writable=p["writable"] and scene != "readonly",
            )
        )
    return {
        "scene": scene,
        "scenes": SCENES,
        "revision": revision,
        "items": items,
        "remaining": max(0, POOL_LIMIT - used),
        "limit": POOL_LIMIT,
        "cooldown": COOLDOWN,
    }


def policy(data):
    result = {k: data.get(k, v) for k, v in DEFAULT.items()}
    if result["reach"] not in ("local", "extended") or result["priority"] not in ("cost", "speed"):
        raise ValueError
    if type(result["budget"]) is not int or not 0 <= result["budget"] <= 100:
        raise ValueError
    return result


def candidates(items, rules, project, revision, mode):
    if rules["reach"] == "extended" and (project != "p2" or revision or mode != "read"):
        raise PermissionError
    eligible = [
        p
        for p in items
        if (rules["reach"] == "extended" or p["provider"] == "Local")
        and (mode == "read" or (p["writable"] and p["device"] == "d1"))
        and p["cost"] <= rules["budget"]
        and all(rules[k] in ("auto", p[k]) for k in DIMENSIONS)
    ]
    return sorted(
        eligible,
        key=lambda p: (
            (p["cost"], p["latency"]) if rules["priority"] == "cost" else (p["latency"], p["cost"])
        ),
    )


def intent_version(rules, revision):
    digest = hashlib.sha256(json.dumps(rules, sort_keys=True).encode()).hexdigest()
    return f"v2-route-{revision}-{digest}"


def original(db, run):
    row = db.execute(
        """SELECT intent, COALESCE(revision,0) FROM operations
        JOIN runs USING(task_id) LEFT JOIN expert_inputs USING(run_id) WHERE run_id=?""",
        (run,),
    ).fetchone()
    version = json.loads(row[0])[1]
    legacy = version == (f"v1-pref-{row[1]}" if row[1] else "v1")
    return version, legacy


def verify_retry(db, task, rules):
    run, saved = db.execute(
        "SELECT run_id,policy FROM runs LEFT JOIN route_runs USING(run_id) WHERE task_id=?", (task,)
    ).fetchone()
    if (json.loads(saved) if saved else DEFAULT) != rules or (
        not saved and not original(db, run)[1]
    ):
        raise IntentConflict(task)


def bind(db, chat, run, rules, project, revision, mode, now):
    items = catalog(db, chat, now)["items"]
    allowed = candidates(items, rules, project, revision, mode)
    if not any(p["selectable"] for p in allowed):
        raise PermissionError
    db.execute(
        "INSERT INTO route_runs(run_id,chat_id,policy,preferred) VALUES (?,?,?,?)",
        (run, chat, json.dumps(rules), allowed[0]["id"]),
    )


def block(db, run, reason):
    db.execute(
        "UPDATE route_runs SET blocked=? WHERE run_id=? AND blocked<>?", (reason, run, reason)
    )
    return False


def reserve(db, chat, task, project, revision, mode, now):
    """Recheck under the same write lock that consumes pending. Never retry a sent run."""
    run = task.run_id
    row = db.execute(
        "SELECT policy,preferred FROM route_runs WHERE run_id=? AND chat_id=?", (run, chat)
    ).fetchone()
    version, legacy = original(db, run)
    if not row:
        if not legacy:
            return False
        # Local queues created before T07 have only the original local default.
        db.execute(
            "INSERT INTO route_runs(run_id,chat_id,policy,preferred) VALUES (?,?,?,?)",
            (run, chat, json.dumps(DEFAULT), "mini"),
        )
        row = json.dumps(DEFAULT), "mini"
    rules, preferred = json.loads(row[0]), row[1]
    if not legacy and version != intent_version(rules, revision):
        return block(db, run, "委派策略无法核对")
    live = catalog(db, chat, now)
    allowed = candidates(live["items"], rules, project, revision, mode)
    chosen = next((p for p in allowed if not p["unavailable"]), None)
    if not chosen:
        return block(db, run, allowed[0]["unavailable"] if allowed else "当前无获准的设备或能力")
    reason = ""
    if chosen["id"] != preferred:
        first = next((p for p in allowed if p["id"] == preferred), None)
        reason = first["unavailable"] if first else "首选能力已变化"
    path = dict(chosen, metered=live["scene"] != "unmetered")
    if not db.execute(
        """UPDATE route_runs SET selected=?,dispatched=?,reason=?,blocked=''
        WHERE run_id=? AND dispatched IS NULL""",
        (json.dumps(path), now, reason, run),
    ).rowcount:
        raise PermissionError
    return path


def allow_write(db, chat, run, device, now):
    row = db.execute(
        "SELECT selected FROM route_runs WHERE run_id=? AND chat_id=?", (run, chat)
    ).fetchone()
    # A pre-routing approval only covers the original synthetic d1.
    if not (row and row[0]) and not original(db, run)[1]:
        return block(db, run, "缺少原设备分派记录")
    key = json.loads(row[0])["id"] if row and row[0] else "mini"
    for p in catalog(db, chat, now)["items"]:
        if p["id"] == key and p["device"] == device and p["writable"] and not p["unavailable"]:
            db.execute("UPDATE route_runs SET blocked='' WHERE run_id=? AND blocked<>''", (run,))
            return True
    return block(db, run, "原设备离线或写入能力已暂停")


def describe(db, run, calls, meter):
    row = db.execute(
        """SELECT policy,selected,reason,blocked FROM route_runs WHERE run_id=?""", (run,)
    ).fetchone()
    if not row:
        return None
    path = json.loads(row[1]) if row[1] else None
    cost, missing = None, ""
    if calls is None:
        missing = "调用记录不可用"
    elif calls == 0 and not path:
        cost = 0
    elif calls == 0:
        missing = "已分派，尚无执行凭据"
    elif calls != 1 or not path or not meter or meter[0] != path["id"]:
        missing = "缺少匹配的资源回执"
    elif meter[1] is None:
        missing = "执行器未返回用量"
    elif meter[1] != path["cost"]:
        missing = "用量与计价记录不符"
    else:
        cost = meter[1]
    return {
        "policy": json.loads(row[0]),
        "path": path,
        "reason": row[2],
        "blocked": row[3],
        "cost": cost,
        "missing": missing,
    }
