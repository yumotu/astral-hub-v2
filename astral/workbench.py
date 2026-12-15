"""Owner-only workbench conversations, task index and built-in tile definitions."""

import hashlib
import json

from .delegation import IntentConflict
from .experts import PROJECTS

# Same folder and workspace name on two devices, plus a second checkout.
WORKSPACES = {
    "p1": [],
    "p2": [
        {
            "device": "Mac",
            "workspace": "notes",
            "folder": "研究笔记",
            "repo": "reading",
            "branch": "main",
        },
        {
            "device": "Windows",
            "workspace": "notes",
            "folder": "研究笔记",
            "repo": "archive",
            "branch": "main",
        },
        {
            "device": "Mac",
            "workspace": "review",
            "folder": "笔记复核",
            "repo": "reading",
            "branch": "review",
        },
    ],
}
# The host supplies size limits and defaults, never a different device's arrangements.
# One instance of each built-in module is available per layout in this rehearsal.
TILES = {
    "version": 1,
    "columns": {"desktop": 3, "mobile": 1},
    "heights": [1, 2, 3],
    "modules": {
        "tasks": {"name": "任务与成果", "width": 2, "height": 2},
        "approvals": {"name": "待审批", "width": 1, "height": 2},
        "projects": {"name": "项目与对话", "width": 1, "height": 2},
        "usage": {"name": "资源与用量", "width": 2, "height": 2},
        "results": {"name": "近期成果", "width": 2, "height": 2},
        "shares": {"name": "分享记录", "width": 1, "height": 2},
    },
    "defaults": ["tasks", "approvals", "projects", "usage"],
}

ACTIONS = {
    "board_create": "thread project text",
    "board_append": "thread project revision text",
    "board_move": "thread project revision",
}


def initialize(db):
    db.execute("""CREATE TABLE IF NOT EXISTS board_threads(
        chat_id TEXT REFERENCES main_chats(chat_id), thread TEXT, project TEXT NOT NULL,
        revision INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY(chat_id,thread))""")
    db.execute("""CREATE TABLE IF NOT EXISTS board_changes(
        chat_id TEXT, op TEXT, thread TEXT, digest TEXT NOT NULL, PRIMARY KEY(chat_id,op),
        FOREIGN KEY(chat_id,thread) REFERENCES board_threads(chat_id,thread))""")


def task_index(tasks):
    """Page only authorized references, preserving the original PA order for history."""
    size = 5
    # Equal timestamps use descending message position.
    ordered = sorted(reversed(tasks), key=lambda task: task["activity"], reverse=True)
    keys = [task["task_id"] for task in ordered]
    return {
        "pages": [keys[i:i + size] for i in range(0, len(keys), size)],
        "pageSize": size,
        "total": len(keys),
        "artifacts": sum(t["artifact"] is not None for t in ordered),
    }


def snapshot(db, chat):
    return [
        {"id": t, "project": p, "revision": r, "messages": json.loads(content)}
        for t, p, r, content in db.execute(
            """SELECT thread,project,revision,content
            FROM board_threads WHERE chat_id=? ORDER BY rowid DESC""",
            (chat,),
        )
    ]


def change(db, chat, cmd):
    action, thread, target = cmd["action"], cmd["thread"], cmd["project"]
    key = (chat, thread)
    digest = hashlib.sha256(json.dumps(cmd, sort_keys=True).encode()).hexdigest()
    old = db.execute(
        "SELECT digest FROM board_changes WHERE chat_id=? AND op=?", (chat, cmd["op"])
    ).fetchone()
    if old:
        if old[0] != digest:
            raise IntentConflict(cmd["op"])
        return {"target": thread}
    if target != "solo" and (
        target not in PROJECTS
        or not db.execute(
            """SELECT 1 FROM projects JOIN main_chats
                USING(instance,account) WHERE chat_id=? AND project=?""",
            (chat, target),
        ).fetchone()
    ):
        raise PermissionError
    row = db.execute(
        "SELECT project,revision,content FROM board_threads WHERE chat_id=? AND thread=?", key
    ).fetchone()
    if action == "board_create":
        if row:
            raise IntentConflict(thread)
        messages = json.loads(cmd["text"])
        if (
            not isinstance(messages, list)
            or not messages
            or not all(isinstance(m, str) and m.strip() and len(m) <= 500 for m in messages)
        ):
            raise ValueError
        db.execute(
            "INSERT INTO board_threads VALUES (?,?,?,1,?)",
            (*key, target, json.dumps(messages, ensure_ascii=False)),
        )
    else:
        if not row or row[1] != cmd["revision"]:
            raise IntentConflict(thread)
        if action == "board_move":
            if row[0] != "solo" or target == "solo":
                raise PermissionError
            content = row[2]
        else:
            if row[0] != target or len(cmd["text"]) > 500:
                raise ValueError
            content = json.dumps([*json.loads(row[2]), cmd["text"]], ensure_ascii=False)
        db.execute(
            """UPDATE board_threads SET project=?,revision=revision+1,content=?
                   WHERE chat_id=? AND thread=?""",
            (target, content, *key),
        )
    db.execute("INSERT INTO board_changes VALUES (?,?,?,?)", (chat, cmd["op"], thread, digest))
    return {"target": thread}
