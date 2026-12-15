"""Opt-in, disposable local text workspaces. No user-selected filesystem roots."""
import hashlib
import json
import os
import re
import stat
from contextlib import contextmanager
from difflib import SequenceMatcher
from uuid import uuid4

from .delegation import IntentConflict
from .workbench import WORKSPACES

SPACES = {f["device"].lower() + "_" + f["workspace"]: dict(f, project="p2")
          for f in WORKSPACES["p2"]}
ACTIONS = {
    "file_preview": "space revision name base mode text",
    "file_access": "space revision mode",
    **{action: "space request proof" for action in
       ("file_approve", "file_apply", "file_reject", "file_cancel", "file_restore", "file_check")},
}
TTL = 300
SAMPLE = "访谈纪要.md"
LIMIT = 4000


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def pack(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def check_name(name):
    if not re.fullmatch(r"[a-z0-9_\u4e00-\u9fff][a-z0-9_\u4e00-\u9fff-]{0,47}\.(md|txt)", name):
        raise ValueError


def check_text(text):
    if (len(text) > LIMIT or len(text.split("\n")) > 250 or
            any(not c.isprintable() and c not in "\n\t" for c in text)):
        raise ValueError
    return text


def diff(before, after):
    """Unabridged rows, including final line terminators and empty lines."""
    a = (before or "").splitlines(keepends=True)
    b = (after or "").splitlines(keepends=True)
    rows = []
    for tag, i, j, k, l in SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if tag == "equal":
            rows.extend([" ", n+1, n-i+k+1, a[n]] for n in range(i, j))
        else:
            rows.extend(["-", n+1, None, a[n]] for n in range(i, j))
            rows.extend(["+", None, n+1, b[n]] for n in range(k, l))
    return rows


def fingerprint(s):
    return [s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns]


def read(fd, name):
    check_name(name)
    try:
        handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    except FileNotFoundError:
        return None, "absent"
    with os.fdopen(handle, "rb") as stream:
        info = os.fstat(handle)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > LIMIT * 4:
            raise PermissionError
        text = check_text(stream.read(LIMIT * 4 + 1).decode("utf-8"))
        if fingerprint(info) != fingerprint(os.fstat(handle)):
            raise IntentConflict(name)
        return text, digest(pack([fingerprint(info), text]))


def write_once(fd, name, version, text):
    """All lab writers also hold the same SQLite immediate transaction."""
    temp = ".pending-" + uuid4().hex
    if text is not None:
        handle = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd)
    try:
        if text is not None:
            with os.fdopen(handle, "wb") as stream:
                stream.write(text.encode("utf-8"))
                stream.flush()
                os.fsync(handle)
        if read(fd, name)[1] != version:
            raise IntentConflict(name)
        if text is None:
            os.unlink(name, dir_fd=fd)
        elif version == "absent":
            os.link(temp, name, src_dir_fd=fd, dst_dir_fd=fd)
        else:
            os.replace(temp, name, src_dir_fd=fd, dst_dir_fd=fd)
    finally:
        if text is not None:
            try:
                os.unlink(temp, dir_fd=fd)
            except FileNotFoundError:
                pass


class FileLab:
    def __init__(self, store, chat):
        self.store, self.chat = store, chat
        self.root = store.path.parent / ("files-" + chat)
        with store._transaction(write=True) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS file_spaces(
                chat TEXT, space TEXT, identity TEXT, enabled INTEGER, revision INTEGER,
                PRIMARY KEY(chat,space))""")
            db.execute("""CREATE TABLE IF NOT EXISTS file_requests(
                chat TEXT, space TEXT, request TEXT PRIMARY KEY, record TEXT)""")
            db.execute("""CREATE TABLE IF NOT EXISTS file_actions(
                chat TEXT, op TEXT, digest TEXT, target TEXT, PRIMARY KEY(chat,op))""")
            if not db.execute("SELECT 1 FROM file_spaces WHERE chat=?", (chat,)).fetchone():
                # Only seed a brand-new directory. Never adopt another user's tree.
                self.root.mkdir(mode=0o700)
                for space, meta in SPACES.items():
                    folder = self.root / space
                    folder.mkdir(mode=0o700)
                    if meta["workspace"] == "notes":
                        (folder / SAMPLE).write_text(
                            "# 跨端访谈\n\n设备记录 · " + meta["device"] +
                            "\n- 手机发起委派\n- 桌面复核成果\n", encoding="utf-8")
                        (folder / "待办.txt").write_text("整理访谈提纲\n", encoding="utf-8")
                    db.execute("INSERT INTO file_spaces VALUES (?,?,?,1,1)",
                               (chat, space, pack(fingerprint(folder.stat())[:2])))

    def _grant(self, db, space):
        row = db.execute("SELECT identity,enabled,revision FROM file_spaces WHERE chat=? AND space=?",
                         (self.chat, space)).fetchone()
        if not row or space not in SPACES:
            raise PermissionError
        return row

    @contextmanager
    def _folder(self, db, space):
        identity, enabled, _ = self._grant(db, space)
        if not enabled:
            raise PermissionError
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        base = os.open(self.root, flags)
        try:
            fd = os.open(space, flags, dir_fd=base)
            try:
                if pack(fingerprint(os.fstat(fd))[:2]) != identity:
                    raise PermissionError
                yield fd
            finally:
                os.close(fd)
        finally:
            os.close(base)

    def _records(self, db, space):
        return [json.loads(r[0]) for r in db.execute(
            "SELECT record FROM file_requests WHERE chat=? AND space=? ORDER BY rowid DESC",
            (self.chat, space))]

    def _save(self, db, r):
        db.execute("INSERT INTO file_requests VALUES (?,?,?,?) ON CONFLICT(request) DO UPDATE SET record=excluded.record",
                   (self.chat, r["space"], r["id"], pack(r)))

    def _phase(self, r, revision):
        if r["state"] in ("pending", "approved"):
            if r["revision"] != revision or r["binding"] != SPACES[r["space"]]:
                return "cancelled"
            if not r["created"] <= self.store.clock() < r["expires"]:
                return "expired"
        return r["state"]

    def _settle(self, db, space, revision, records, versions=None):
        # Once the host has observed an expired or replaced target, neither
        # restoring the clock nor re-enabling the folder may revive the grant.
        for r in records:
            if r["state"] not in ("pending", "approved"):
                continue
            phase = self._phase(r, revision)
            if phase in ("pending", "approved"):
                try:
                    if versions is None:
                        with self._folder(db, space) as fd:
                            current = read(fd, r["name"])[1]
                    else:
                        current = versions.get(r["name"])
                except (OSError, ValueError, IntentConflict):
                    current = None
                if current != r["version"]:
                    phase = "conflict"
            if phase != r["state"]:
                r["state"] = phase
                self._save(db, r)

    def catalog(self, db):
        spaces = []
        for key, info in SPACES.items():
            _, enabled, revision = self._grant(db, key)
            records = self._records(db, key) if enabled else []
            self._settle(db, key, revision, records)
            active = sum(r["state"] in ("pending", "approved", "unknown") for r in records)
            spaces.append(dict(info, id=key, enabled=bool(enabled), revision=revision, active=active))
        return spaces

    def names(self, db, space, records=None):
        names = {SAMPLE, "待办.txt"} if SPACES[space]["workspace"] == "notes" else set()
        if records is None:
            records = self._records(db, space)
        names.update(r["name"] for r in records)
        return names

    def view(self, space):
        with self.store._transaction(write=True) as db:
            _, enabled, revision = self._grant(db, space)
            result = dict(space=space, enabled=bool(enabled), revision=revision,
                          files=[], requests=[], now=int(self.store.clock()))
            if not enabled:
                return result
            result["receipts"] = dict(db.execute(
                "SELECT op,target FROM file_actions WHERE chat=?", (self.chat,)))
            records = self._records(db, space)
            names = self.names(db, space, records)
            versions = {}
            with self._folder(db, space) as folder:
                for name in sorted(names):
                    try:
                        text, version = read(folder, name)
                    except (ValueError, OSError, IntentConflict):
                        result["files"].append(dict(name=name, blocked=True))
                        continue
                    versions[name] = version
                    if text is not None:
                        result["files"].append(dict(name=name, version=version, text=text, sha=digest(text)))
            self._settle(db, space, revision, records, versions)
            for r in records:
                reversible = r["state"] == "done" and versions.get(r["name"]) == r["result"]
                result["requests"].append(dict(r, rows=diff(r["before"], r["after"]), restorable=reversible))
            return result

    def _preview(self, db, space, name, mode, version, after, revision, parent=None):
        check_name(name)
        if mode not in ("create", "modify", "remove"):
            raise ValueError
        if after is not None:
            check_text(after)
        with self._folder(db, space) as fd:
            before, base = read(fd, name)
        if base != version or (before is None) != (mode == "create"):
            raise IntentConflict(name)
        if before == after or (after is None) != (mode == "remove"):
            raise ValueError
        now = int(self.store.clock())
        r = dict(id=uuid4().hex, space=space, binding=SPACES[space], name=name, mode=mode, parent=parent,
                 version=base, revision=revision, before=before, after=after, created=now, expires=now+TTL,
                 beforeSha=digest(before) if before is not None else None,
                 afterSha=digest(after) if after is not None else None)
        r.update(proof=digest(pack(r)), state="pending", writes=0)
        self._save(db, r)
        return r["id"]

    def _request(self, db, data):
        row = db.execute("SELECT record FROM file_requests WHERE chat=? AND space=? AND request=?",
                         (self.chat, data["space"], data["request"])).fetchone()
        if not row:
            raise PermissionError
        r = json.loads(row[0])
        if r["proof"] != data["proof"]:
            raise PermissionError
        return r

    def change(self, data, available=True):
        action, op, space = data["action"], data["op"], data["space"]
        signature = digest(pack(data))
        if action in ("file_approve", "file_apply", "file_access"):
            # Persist observations even when the following command is refused.
            with self.store._transaction(write=True) as db:
                _, enabled, rev = self._grant(db, space)
                if enabled:
                    self._settle(db, space, rev, self._records(db, space))
        with self.store._transaction(write=True) as db:
            _, enabled, rev = self._grant(db, space)
            prior = db.execute("SELECT digest,target FROM file_actions WHERE chat=? AND op=?",
                               (self.chat, op)).fetchone()
            if prior:
                if prior[0] != signature:
                    raise IntentConflict(op)
                return dict(target=prior[1])
            if data.get("revision", rev) != rev:
                raise IntentConflict(op)
            if action == "file_access":
                if data["mode"] != ("revoke" if enabled else "grant"):
                    raise ValueError
                db.execute("UPDATE file_spaces SET enabled=?, revision=revision+1 WHERE chat=? AND space=?",
                           (int(not enabled), self.chat, space))
                target = space
            elif not enabled:
                raise PermissionError
            elif action == "file_preview":
                text = data["text"]
                if data["mode"] == "remove":
                    if text:
                        raise ValueError
                    text = None
                target = self._preview(db, space, data["name"], data["mode"], data["base"], text, rev)
            else:
                r = self._request(db, data)
                target = r["id"]
                state = self._phase(r, rev)
                if action == "file_restore" and state == "done":
                    mode = {"create": "remove", "modify": "modify", "remove": "create"}[r["mode"]]
                    target = self._preview(db, space, r["name"], mode, r["result"], r["before"], rev, target)
                elif action == "file_check" and state == "unknown":
                    # A matching file alone cannot prove who changed it. Record the observation only.
                    with self._folder(db, space) as fd:
                        text, _ = read(fd, r["name"])
                    r.update(observed=digest(text) if text is not None else None, checked=int(self.store.clock()))
                elif action == "file_reject" and state == "pending":
                    r["state"] = "rejected"
                elif action == "file_cancel" and state in ("approved", "pending"):
                    r["state"] = "cancelled"
                elif ((action == "file_approve" and state == "pending") or
                      (action == "file_apply" and state == "approved")):
                    if not available:
                        raise PermissionError
                    with self._folder(db, space) as fd:
                        if read(fd, r["name"])[1] != r["version"]:
                            raise IntentConflict(op)
                    if action == "file_approve":
                        r.update(state="approved", approved=int(self.store.clock()))
                    else:
                        # Seal the one-shot grant before touching the filesystem. A crash
                        # between these two commits is unknown and never redispatched.
                        r.update(state="unknown", writes=None, sent=int(self.store.clock()))
                else:
                    raise IntentConflict(op)
                self._save(db, r)
            db.execute("INSERT INTO file_actions VALUES (?,?,?,?)", (self.chat, op, signature, target))
        if action == "file_apply":
            self._execute(data)
        return dict(target=target)

    def _execute(self, data):
        with self.store._transaction(write=True) as db:
            r = self._request(db, data)
            if r["state"] != "unknown" or "checked" in r:
                return
            _, enabled, rev = self._grant(db, r["space"])
            state = self._phase(dict(r, state="approved"), rev)
            if not enabled or state != "approved":
                r.update(state=state if enabled else "cancelled", writes=0)
            else:
                with self._folder(db, r["space"]) as fd:
                    try:
                        write_once(fd, r["name"], r["version"], r["after"])
                    except (IntentConflict, FileExistsError):
                        r.update(state="conflict", writes=0)
                    else:
                        actual, version = read(fd, r["name"])
                        if actual == r["after"]:
                            r.update(state="done", result=version, writes=1,
                                     observed=digest(actual) if actual is not None else None,
                                     finished=int(self.store.clock()))
            self._save(db, r)
