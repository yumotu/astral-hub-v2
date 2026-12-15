"""Git for disposable project workspaces. No remotes, shared index or checkout."""
import json
import os
import stat
import subprocess
from uuid import uuid4

from .delegation import IntentConflict
from .file_lab import SPACES, SAMPLE, TTL, check_name, check_text, diff, digest, pack, read

ACTIONS = {
    "git_preview": "space revision base text",
    **{a: "space request proof" for a in ("git_approve", "git_commit", "git_reject", "git_cancel")},
}
ENV = dict(PATH="/usr/bin:/bin", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
           GIT_AUTHOR_NAME="Astral Lab", GIT_AUTHOR_EMAIL="local@example.invalid",
           GIT_COMMITTER_NAME="Astral Lab", GIT_COMMITTER_EMAIL="local@example.invalid",
           GIT_TERMINAL_PROMPT="0", GIT_NO_REPLACE_OBJECTS="1")
OPEN = ("pending", "approved")


def git(root, *args, content=b""):
    try:
        proc = subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "--git-dir", str(root), *args],
                              env=ENV, cwd=root, input=content, capture_output=True, timeout=5)
    except subprocess.TimeoutExpired as exc:
        raise OSError("Git operation timed out") from exc
    if proc.returncode:
        raise OSError("Git operation unavailable")
    return proc.stdout


def oid(root, *args, content=b""):
    return git(root, *args, content=content).decode("ascii").strip()


def identity(root):
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode):
        raise PermissionError
    return pack([info.st_dev, info.st_ino])


def make_commit(root, entries, updated, message, parent=None):
    # Build the exact approved tree in memory. Never stage worktree files.
    tree = entries.copy()
    for name, text in updated.items():
        check_name(name)
        if text is None:
            tree.pop(name)
        else:
            tree[name] = oid(root, "hash-object", "-w", "--stdin", content=text.encode())
    listing = "".join(f"100644 blob {tree[name]}\t{name}\0" for name in sorted(tree))
    tree_hash = oid(root, "mktree", "-z", content=listing.encode())
    parents = ["-p", parent] if parent else []
    return oid(root, "commit-tree", tree_hash, *parents, content=(message+"\n").encode())


def branch(space):
    return "refs/heads/" + SPACES[space]["branch"]


def publish(root, record, commit):
    # Atomic compare-and-swap and immutable receipt. Neither update can land alone.
    commands = (f"update {branch(record['space'])} {commit} {record['head']}\n"
                f"create refs/astral/receipts/{record['id']} {commit}\n")
    git(root, "update-ref", "--stdin", content=commands.encode())


class WorkspaceGit:
    def __init__(self, files):
        self.files = files
        self.store, self.chat = files.store, files.chat
        self.root = (self.store.path.parent / ("git-" + self.chat)).resolve()
        with self.store._transaction(write=True) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS git_repos(
                chat TEXT, repo TEXT, identity TEXT, PRIMARY KEY(chat,repo))""")
            db.execute("""CREATE TABLE IF NOT EXISTS git_requests(
                chat TEXT, space TEXT, request TEXT PRIMARY KEY, record TEXT)""")
            db.execute("""CREATE TABLE IF NOT EXISTS git_actions(
                chat TEXT, space TEXT, op TEXT, signature TEXT, target TEXT, PRIMARY KEY(chat,op))""")
            if not db.execute("SELECT 1 FROM git_repos WHERE chat=?", (self.chat,)).fetchone():
                self.root.mkdir(mode=0o700)
                for key, meta in SPACES.items():
                    repo = self.root / meta["repo"]
                    if not repo.exists():
                        repo.mkdir(mode=0o700)
                        git(repo, "init", "--bare", "--initial-branch=main", "--template=")
                        db.execute("INSERT INTO git_repos VALUES (?,?,?)",
                                   (self.chat, meta["repo"], identity(repo)))
                    initial = {SAMPLE: "# 跨端访谈\n"} if meta["workspace"] == "notes" else {}
                    commit = make_commit(repo, {}, initial, "初始笔记")
                    git(repo, "update-ref", branch(key), commit)

    def _repo(self, db, space):
        name = SPACES[space]["repo"]
        path = self.root / name
        row = db.execute("SELECT identity FROM git_repos WHERE chat=? AND repo=?",
                         (self.chat, name)).fetchone()
        if not row or identity(path) != row[0]:
            raise PermissionError
        return path

    def _snapshot(self, db, space):
        root = self._repo(db, space)
        head = oid(root, "rev-parse", "--verify", branch(space))
        entries = {}
        for entry in git(root, "ls-tree", "-z", head).decode().split("\0"):
            if not entry:
                continue
            info, name = entry.split("\t", 1)
            check_name(name)
            if not info.startswith("100644 blob "):
                raise PermissionError
            entries[name] = info.split()[-1]
        names = self.files.names(db, space)
        if not entries.keys() <= names:
            raise PermissionError
        changes = []
        with self.files._folder(db, space) as fd:
            for name in sorted(names):
                text, version = read(fd, name)
                old = None
                if name in entries:
                    raw = git(root, "cat-file", "blob", entries[name])
                    old = check_text(raw.decode())
                if old != text:
                    changes.append(dict(name=name, version=version, before=old, after=text,
                                        mode="create" if old is None else "remove" if text is None else "modify"))
        return head, entries, changes

    def _save(self, db, r):
        db.execute("""INSERT INTO git_requests VALUES (?,?,?,?) ON CONFLICT(request)
                   DO UPDATE SET record=excluded.record""", (self.chat, r["space"], r["id"], pack(r)))

    def _refresh(self, db, r, revision, head, changes):
        old = r["state"]
        if old == "unknown":
            root = self._repo(db, r["space"])
            receipt = oid(root, "for-each-ref", "--format=%(objectname)", "refs/astral/receipts/"+r["id"])
            if receipt and oid(root, "rev-parse", receipt+"^") == r["head"]:
                r.update(state="done", commit=receipt)
        elif old in OPEN:
            if revision != r["revision"] or r["binding"] != SPACES[r["space"]]:
                r.update(state="cancelled")
            elif not r["created"] <= self.store.clock() < r["expires"]:
                r.update(state="expired")
            elif r["head"] != head or any(c not in changes for c in r["changes"]):
                r.update(state="conflict")
        if old != r["state"]:
            self._save(db, r)
        return r

    def view(self, space):
        with self.store._transaction(write=True) as db:
            _, enabled, rev = self.files._grant(db, space)
            result = dict(enabled=bool(enabled), revision=rev, changes=[], requests=[], receipts={})
            if not enabled:
                return result
            head, _, changes = self._snapshot(db, space)
            result.update(head=head, base=digest(pack([head, changes])),
                          changes=[dict(name=c["name"], mode=c["mode"]) for c in changes])
            result["receipts"] = dict(db.execute(
                "SELECT op,target FROM git_actions WHERE chat=? AND space=?", (self.chat, space)))
            for row in db.execute("SELECT record FROM git_requests WHERE chat=? AND space=? ORDER BY rowid DESC",
                                  (self.chat, space)):
                r = self._refresh(db, json.loads(row[0]), rev, head, changes)
                r["changes"] = [dict(name=c["name"], mode=c["mode"], rows=diff(c["before"], c["after"]))
                                for c in r["changes"]]
                result["requests"].append(r)
            return result

    def _preview(self, space, data, rev, head, changes):
        if data["revision"] != rev or data["base"] != digest(pack([head, changes])):
            raise IntentConflict("base")
        content = json.loads(data["text"])
        if not isinstance(content, dict) or set(content) != {"message", "names"}:
            raise ValueError
        names, message = content["names"], content["message"]
        if (not isinstance(names, list) or not 1 <= len(names) <= 12
                or not all(isinstance(n, str) for n in names) or len(set(names)) != len(names)
                or not isinstance(message, str) or not message.isprintable() or
                not 1 <= len(message.strip()) <= 100):
            raise ValueError
        selected = [c for c in changes if c["name"] in names]
        if len(selected) != len(names):
            raise IntentConflict("files")
        now = self.store.clock()
        r = dict(id=uuid4().hex, binding=SPACES[space], space=space, head=head, revision=rev,
                 changes=selected, message=message.strip(), created=now, expires=now+TTL)
        r.update(proof=digest(pack([self.chat, r])), state="pending")
        return r

    def _request(self, db, data):
        row = db.execute("SELECT record FROM git_requests WHERE chat=? AND space=? AND request=?",
                         (self.chat, data["space"], data["request"])).fetchone()
        if not row:
            raise PermissionError
        r = json.loads(row[0])
        if r["proof"] != data["proof"]:
            raise PermissionError
        return r

    def change(self, data, available):
        action, space, op = data["action"], data["space"], data["op"]
        signature = digest(pack(data))
        refused = False
        with self.store._transaction(write=True) as db:
            _, enabled, rev = self.files._grant(db, space)
            if not enabled:
                raise PermissionError
            prior = db.execute("SELECT signature,target FROM git_actions WHERE chat=? AND op=?",
                               (self.chat, op)).fetchone()
            if prior:
                if signature != prior[0]:
                    raise IntentConflict(op)
                return dict(target=prior[1])
            head, _, changes = self._snapshot(db, space)
            if action == "git_preview":
                r = self._preview(space, data, rev, head, changes)
            else:
                r = self._refresh(db, self._request(db, data), rev, head, changes)
                if r["state"] not in OPEN:
                    refused = True
                elif action == "git_cancel":
                    r.update(state="cancelled")
                elif action == "git_reject" and r["state"] == "pending":
                    r.update(state="rejected")
                elif action == "git_approve" and r["state"] == "pending" and available:
                    r.update(state="approved")
                elif action == "git_commit" and r["state"] == "approved" and available:
                    r.update(state="unknown")
                else:
                    raise IntentConflict(op)
            if not refused:
                self._save(db, r)
                db.execute("INSERT INTO git_actions VALUES (?,?,?,?,?)", (self.chat, space, op, signature, r["id"]))
        if refused:
            raise IntentConflict(op)
        if action == "git_commit":
            self._execute(data)
        return dict(target=r["id"])

    def _execute(self, data):
        space = data["space"]
        with self.store._transaction(write=True) as db:
            r = self._request(db, data)
            if r["state"] != "unknown":
                return
            _, enabled, rev = self.files._grant(db, space)
            if not enabled or rev != r["revision"]:
                r.update(state="cancelled")
                self._save(db, r)
                return
            head, entries, changes = self._snapshot(db, space)
            check = self._refresh(db, dict(r, state="approved"), rev, head, changes)
            if check["state"] != "approved":
                return
            root = self._repo(db, space)
            selected = {c["name"]: c["after"] for c in r["changes"]}
            commit = make_commit(root, entries, selected, r["message"], head)
            if not r["created"] <= self.store.clock() < r["expires"]:
                r.update(state="expired")
                self._save(db, r)
                return
            try:
                publish(root, r, commit)
            except OSError:
                if oid(root, "rev-parse", branch(space)) != head:
                    # A successful but unacknowledged transaction has its own receipt.
                    self._refresh(db, r, rev, head, changes)
                    if r["state"] == "unknown":
                        r.update(state="conflict")
                        self._save(db, r)
                return
            self._refresh(db, r, rev, head, changes)
