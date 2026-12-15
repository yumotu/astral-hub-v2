"""P3 loopback rehearsal. One synthetic owner, two devices, one mobile controller.

SQLite is the local transport between processes. A dispatch is claimed once,
and the device records its effect separately from the relay's acknowledgement.
"""

import json
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

DEVICES = {"mac": "Mac", "win": "Windows"}
OWNER = "user-a"
PHONE = "android"
HOST = "desktop"
SUMMARY = "两份合成摘要已核对，下一步整理差异。"
FIRST = ("核对两份项目摘要", SUMMARY)
ANSWER = "已收到，继续在原会话整理。"
PAIR_TTL, GRANT_TTL, REVIEW_TTL, HEARTBEAT = 90, 900, 60, 5


def require(condition, message="当前连接或授权无效，请重新核对"):
    if not condition:
        raise ValueError(message)


def uid():
    return uuid4().hex


def event(s, now, detail):
    s["seq"] += 1
    s["events"] = s["events"][-15:] + [{"seq": s["seq"], "at": now, "detail": detail}]


def online(s, now):
    return s["power"] and s["seen"] > 0 and 0 <= now - s["seen"] < HEARTBEAT


def finish(s, job, state, now, detail):
    job.update(state=state, updated=now)
    if s["current"] == job["id"] and state not in ("unknown", "dispatching"):
        s["current"] = None
    event(s, now, detail)


def invalidate(s, now):
    job = s["ops"].get(s["current"])
    if job and job["actor"] == PHONE and job["state"] in ("waiting", "queued"):
        finish(s, job, "expired", now, "原授权失效，未执行")


def expire(s, now):
    if s["ticket"] and now >= s["ticket"]["until"]:
        s["ticket"] = None
        event(s, now, "配对请求已过期")
    if s["grant"] and now >= s["grant"]["until"]:
        s["grant"] = None
        invalidate(s, now)
        event(s, now, "配对已到期")
    job = s["ops"].get(s["current"])
    if job and job["state"] in ("queued", "waiting") and now >= job["until"]:
        finish(s, job, "expired", now, "操作已过期，未执行")


def can_write(s, actor, grant):
    return actor == HOST or (
        actor == PHONE and s["grant"] and grant == s["grant"]["id"] and not s["grant"]["readonly"]
    )


class Relay:
    def __init__(self, directory, clock=time.time):
        self.path = Path(directory) / "p3-synthetic.sqlite"
        self.clock = clock

    @contextmanager
    def transaction(self):
        db = sqlite3.connect(self.path, timeout=5)
        try:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("PRAGMA busy_timeout=5000")
            with db:
                db.execute("BEGIN IMMEDIATE")
                yield db
        finally:
            db.close()

    def setup(self, native_ids=None):
        with self.transaction() as db:
            db.execute("CREATE TABLE IF NOT EXISTS links(device TEXT PRIMARY KEY, body TEXT NOT NULL)")
            db.execute(
                "CREATE TABLE IF NOT EXISTS effects(device TEXT, op TEXT, receipt TEXT NOT NULL, PRIMARY KEY(device,op))"
            )
            for device in DEVICES:
                now = self.clock()
                state = {
                    "owner": OWNER,
                    "device": device,
                    "workspace": "p1-" + device,
                    "project": "交互研究",
                    "thread": (native_ids or {}).get(device) or uid(),
                    "seen": 0,
                    "power": True,
                    "readonly": False,
                    "seq": 0,
                    "ack": 0,
                    "events": [],
                    "ticket": None,
                    "grant": None,
                    "current": None,
                    "ops": {},
                    "messages": [
                        {"id": uid(), "actor": HOST, "text": FIRST[0], "reply": FIRST[1], "at": now}
                    ],
                    "copies": [],
                    "saved": [],
                }
                event(state, now, "已登记合成会话")
                db.execute("INSERT OR IGNORE INTO links VALUES (?,?)", (device, json.dumps(state)))

    @contextmanager
    def edit(self, device):
        require(device in DEVICES)
        with self.transaction() as db:
            row = db.execute("SELECT body FROM links WHERE device=?", (device,)).fetchone()
            require(row)
            raw = row[0]
            s = json.loads(raw)
            now = self.clock()
            expire(s, now)
            yield s, now, db
            updated = json.dumps(s, ensure_ascii=False)
            if updated != raw:
                db.execute("UPDATE links SET body=? WHERE device=?", (updated, device))

    def sync(self, device, actor, since=0, owner=OWNER, link=""):
        require(owner == OWNER and actor in (PHONE, HOST) and type(since) is int and since >= 0)
        with self.edit(device) as (s, now, _):
            grant = s["grant"]
            stale_link = actor == PHONE and bool(link) and (not grant or link != grant["id"])
            visible = actor == HOST or (bool(grant) and not stale_link)
            view = {
                k: s[k]
                for k in (
                    "device",
                    "owner",
                    "project",
                    "workspace",
                    "power",
                    "seen",
                    "seq",
                    "ticket",
                    "grant",
                    "readonly",
                )
            }
            if stale_link:
                view["grant"] = None
            view.update(online=online(s, now), now=now, available=visible)
            if not visible:
                return view
            if actor == PHONE and link != grant["id"]:
                since = 0
            if since > s["seq"]:
                raise ValueError("确认位置超过原端记录")
            if actor == PHONE:
                s["ack"] = max(s["ack"], since)
            full = not since or since < s["events"][0]["seq"] - 1
            view.update(
                mode="snapshot" if full else "delta",
                ack=s["ack"],
                events=[e for e in s["events"] if full or e["seq"] > since],
                thread=s["thread"],
                messages=s["messages"],
                copies=[c for c in s["copies"] if actor == HOST or c["link"] == grant["id"]],
                notes=len(s["saved"]),
                saved=s["saved"],
                current=s["current"],
                jobs=list(s["ops"].values())[-12:],
            )
            return view

    def action(self, device, actor, body, owner=OWNER):
        require(owner == OWNER and actor in (PHONE, HOST) and isinstance(body, dict))
        kind = body.get("action")
        with self.edit(device) as (s, now, db):
            require(body.get("workspace") == s["workspace"])
            if kind == "power":
                require(actor == HOST and type(body.get("on")) is bool)
                s["power"] = body["on"]
                event(s, now, "模拟开机" if s["power"] else "模拟断电")
                return
            if kind == "revoke":
                require(s["grant"] and body.get("grant") == s["grant"]["id"])
                invalidate(s, now)
                s.update(grant=None, ack=0)
                event(s, now, "已解除配对")
                return
            require(online(s, now), "设备离线，请先核对原设备")
            if kind == "pair":
                require(actor == PHONE and not s["ticket"] and not s["grant"])
                ticket = uid()
                s["ticket"] = {"id": ticket, "code": ticket[:6].upper(), "until": now + PAIR_TTL}
                event(s, now, "手机发起配对")
                return
            if kind == "confirm":
                require(
                    actor == HOST
                    and s["ticket"]
                    and s["ticket"]["id"] == body.get("ticket")
                    and type(body.get("readonly")) is bool
                    and type(body.get("allowCopy", False)) is bool
                )
                s["grant"] = {
                    "id": uid(),
                    "until": now + GRANT_TTL,
                    "readonly": body["readonly"] or s["readonly"],
                    "copy": body.get("allowCopy", False),
                }
                s.update(ticket=None, ack=0)
                event(s, now, "桌面已确认配对")
                return
            if kind == "restrict":
                require(actor == HOST and type(body.get("readonly")) is bool)
                s["readonly"] = body["readonly"]
                if s["readonly"] and s["grant"]:
                    s["grant"]["readonly"] = True
                    invalidate(s, now)
                event(s, now, "能力降为只读" if s["readonly"] else "恢复控制需重新配对")
                return
            require(body.get("thread") == s["thread"])
            grant = body.get("grant") if actor == PHONE else None
            if actor == PHONE:
                require(s["grant"] and grant == s["grant"]["id"])
            op = body.get("op")
            require(isinstance(op, str) and 1 <= len(op) <= 80)
            if kind == "locate":
                # A lost HTTP response may precede admission. Atomically fence a
                # missing intent before allowing a new one; never retry here.
                job = s["ops"].get(op)
                if job:
                    require((job["actor"], job["grant"]) == (actor, grant))
                    return job["state"]
                if any(c["op"] == op and c["link"] == grant for c in s["copies"]):
                    return "done"
                s.setdefault("sealed", {})[op] = True
                return "absent"
            require(op not in s.get("sealed", {}), "原请求已封存，不能重复执行")
            if kind == "copy":
                require(actor == PHONE and s["grant"]["copy"] and body.get("summary") == SUMMARY)
                require(op not in s["ops"])
                # Only the approved excerpt is portable. Never import the original transcript.
                prior = next((c for c in s["copies"] if c["op"] == op), None)
                if prior:
                    require(prior["link"] == grant)
                else:
                    s["copies"].append(
                        {
                            "op": op,
                            "id": uid(),
                            "source": s["thread"],
                            "at": now,
                            "summary": SUMMARY,
                            "link": grant,
                        }
                    )
                    event(s, now, "已创建独立交接副本")
                return
            job = s["ops"].get(op)
            if kind == "query":
                require(job)
                if actor == PHONE:
                    require((job["actor"], job["grant"]) == (actor, grant))
                if job["state"] in ("dispatching", "unknown"):
                    self._resolve(s, db, job, now)
                return job["state"]
            if kind == "resolve_unknown":
                require(actor == HOST and job and job["state"] == "unknown")
                outcome = body.get("outcome")
                require(outcome in ("audited_applied", "audited_absent"))
                finish(
                    s,
                    job,
                    outcome,
                    now,
                    "原端核对已执行，释放队列" if outcome == "audited_applied" else "原端核对未执行，释放队列",
                )
                return job["state"]
            require(can_write(s, actor, grant), "连接只读或已失效")
            if kind in ("send", "note"):
                require(not any(c["op"] == op for c in s["copies"]))
                text = body.get("text")
                require(isinstance(text, str) and text.strip() and len(text) <= 300)
                require(kind == "send" or (actor == PHONE and text == "保存合成摘要"))
                if job:
                    require(
                        (kind, text, grant, actor, body.get("after"))
                        == (job["kind"], job["text"], job["grant"], job["actor"], job["after"]),
                        "操作编号已用于其他内容",
                    )
                    return
                require(not s["current"], "已有在途操作，请核对原回执")
                require(body.get("after") == s["messages"][-1]["id"], "会话已更新，请先重新读取")
                waiting = kind == "note"
                s["ops"][op] = {
                    "id": op,
                    "actor": actor,
                    "kind": kind,
                    "after": body["after"],
                    "grant": grant,
                    "text": text,
                    "state": "waiting" if waiting else "queued",
                    "until": now + REVIEW_TTL,
                    "ready": now + 1,
                    "updated": now,
                }
                s["current"] = op
                event(s, now, "等待手机确认" if waiting else "已受理，等待设备")
                return
            require(actor == PHONE and job and job["grant"] == grant and job["actor"] == actor)
            if kind == "interrupt":
                require(job["state"] == "queued")
                finish(s, job, "cancelled", now, "已撤回，尚未执行")
                return
            require(kind in ("approve", "reject") and job["kind"] == "note")
            if job.get("decision"):
                require(job["decision"] == kind)
                return
            require(job["state"] == "waiting")
            job["decision"] = kind
            if kind == "reject":
                finish(s, job, "rejected", now, "已拒绝，未写入")
            else:
                job.update(state="queued", ready=now + 1, updated=now)
                event(s, now, "单次批准，等待设备复核")

    def claim(self, device):
        with self.edit(device) as (s, now, _):
            if not s["power"]:
                return
            if not online(s, now):
                event(s, now, "设备已连接")
            s["seen"] = now
            job = s["ops"].get(s["current"])
            if not job or job["state"] != "queued" or now < job["ready"]:
                return
            require(can_write(s, job["actor"], job["grant"]))
            job.update(state="dispatching", updated=now)
            event(s, now, "设备已领取")
            return job["id"]

    def execute(self, device, op, apply=None):
        """One execution boundary. An uncertain external effect is never retried."""
        with self.edit(device) as (s, now, _):
            job = s["ops"][op]
            require(job["state"] == "dispatching")
            if not online(s, now) or now >= job["until"] or not can_write(s, job["actor"], job["grant"]):
                finish(s, job, "expired", now, "执行前权限或连接已失效")
                return
            require(job["kind"] == "send" or job.get("decision") == "approve")
            job.update(state="unknown", updated=now)
            event(s, now, "已发往原设备，等待回执")
        # Do not hold a relay transaction while an adapter is running.
        reply = apply(job) if apply else (SUMMARY if job["kind"] == "note" else ANSWER)
        receipt = {
            "id": op,
            "actor": job["actor"],
            "text": job["text"],
            "reply": reply,
            "at": self.clock(),
        }
        with self.transaction() as db:
            db.execute("INSERT INTO effects VALUES (?,?,?)", (device, op, json.dumps(receipt)))

    @staticmethod
    def _resolve(s, db, job, now, reconcile=None):
        row = db.execute(
            "SELECT receipt FROM effects WHERE device=? AND op=?", (s["device"], job["id"])
        ).fetchone()
        if row:
            if job["kind"] == "note":
                s["saved"].append(json.loads(row[0]))
            else:
                s["messages"].append(json.loads(row[0]))
            finish(s, job, "done", now, "原设备已确认")
            return
        if reconcile:
            verdict = reconcile(job)
            if isinstance(verdict, dict) and verdict.get("status") in (
                "done",
                "applied_interrupted",
                "aborted",
            ):
                status = verdict["status"]
                if status in ("done", "applied_interrupted") and verdict.get("reply") is not None:
                    receipt = {
                        "id": job["id"],
                        "actor": job["actor"],
                        "text": job["text"],
                        "reply": verdict["reply"],
                        "at": now,
                    }
                    if job["kind"] == "note":
                        s["saved"].append(receipt)
                    else:
                        s["messages"].append(receipt)
                detail = (
                    "原设备已确认"
                    if status == "done"
                    else "原设备命令已执行但轮次中断，禁止重放"
                    if status == "applied_interrupted"
                    else "原设备核对未执行"
                )
                finish(s, job, status, now, detail)

    def tick(self, device, reconcile=None):
        op = self.claim(device)
        if op:
            self.execute(device, op)
        with self.edit(device) as (s, now, db):
            job = s["ops"].get(s["current"])
            if not job or not online(s, now):
                return
            if job["state"] == "unknown":
                self._resolve(s, db, job, now, reconcile=reconcile)
            elif job["state"] == "dispatching" and now - job["updated"] > HEARTBEAT:
                # A dead worker never crossed the dispatch boundary. Fence its old claim.
                finish(s, job, "expired", now, "领取后退出，未发往设备")
