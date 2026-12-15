"""T05. Run from the repository root with python3 -m tools.probe_codex_resume."""

import json
import platform
import sys
from uuid import UUID

from tools.codex_fixture import ProbeError, app_server, isolated_codex, require

TITLE = "T05 同名合成会话"
FIRST = ("T05-A-native", "fixture-A")
CONTROL = ("T05-X-control", "fixture-X")
BRIDGE = ("T05-B-bridge", "fixture-B")
RETURN = ("T05-C-native", "fixture-C")
OPERATION = "t05-synthetic-bridge"


def native(lab, pair, history=(), thread_id=None):
    lab.expect(history, *pair)
    args = ["exec"] + (["resume"] if thread_id else []) + ["--json", "--skip-git-repo-check"]
    code, out, _ = lab.run(*args, *([thread_id] if thread_id else []), pair[0])
    lab.verified()
    require(code == 0, "Native CLI did not complete")
    events = [json.loads(line) for line in out.splitlines()]
    started = [e["thread_id"] for e in events if e["type"] == "thread.started"]
    require(len(started) == 1 and str(UUID(started[0])) == started[0], "Missing native ID")
    require(thread_id is None or started[0] == thread_id, "Native CLI switched threads")
    items = [e["item"] for e in events if e["type"] == "item.completed"]
    require(
        events[-1]["type"] == "turn.completed"
        and [i["text"] for i in items if i["type"] == "agent_message"] == [pair[1]],
        "Native CLI output does not match the fixture",
    )
    return started[0]


def identity(thread, expected_id, work):
    require(
        thread["id"] == expected_id
        and bool(thread["sessionId"])
        and thread["name"] == TITLE
        and thread["cwd"] == str(work)
        and thread["source"] == "exec"
        and thread["modelProvider"] == "fixture"
        and not thread["ephemeral"]
        and not thread.get("forkedFromId"),
        "Unexpected thread, workspace or provider",
    )
    return thread["id"], thread["createdAt"], thread["sessionId"]


def read_thread(client, thread_id, work, pairs, *, operations=None):
    key, turns, _ = read_history(client, thread_id, work, pairs, operations=operations)
    return key, turns


def read_history(client, thread_id, work, pairs, *, operations=None):
    """Read only the fixed ID. One turn per page exercises the continuation cursor."""
    meta = client.call("thread/read", threadId=thread_id)["thread"]
    key = identity(meta, thread_id, work)
    turns = []
    receipts = {}
    cursor = None
    for prompt, answer in pairs:
        page = client.call(
            "thread/turns/list",
            threadId=thread_id,
            itemsView="full",
            limit=1,
            cursor=cursor,
            sortDirection="asc",
        )
        require(len(page["data"]) == 1, "Missing or ambiguous turn")
        turn = page["data"][0]
        require(
            turn["status"] == "completed" and turn["itemsView"] == "full" and not turn.get("error"),
            "Incomplete native turn",
        )
        items = turn["items"]
        require(
            len(items) >= 2
            and items[0].get("type") == "userMessage"
            and items[-1].get("type") == "agentMessage",
            "Missing or reordered native messages",
        )
        user, agent = items[0], items[-1]
        operation = (operations or {}).get(len(turns))
        if operation:
            require(user.get("clientId") == operation, "Incorrect operation receipt")
            require(operation not in receipts, "Duplicate operation receipt")
            receipts[operation] = agent["text"]
        # Only an explicitly tracked adapter turn can contain command results.
        commands = items[1:-1]
        require(
            not commands
            or (
                operation
                and all(
                    i.get("type") == "commandExecution"
                    and i.get("id")
                    and i.get("status") == "completed"
                    and i.get("exitCode") == 0
                    for i in commands
                )
                and len({i["id"] for i in commands}) == len(commands)
            ),
            "Unexpected or incomplete command result",
        )
        require(
            [i.get("text") for i in user["content"]] == [prompt] and agent["text"] == answer,
            "Native message missing, repeated or out of order",
        )
        if prompt == BRIDGE[0]:
            require(user.get("clientId") == OPERATION, "Missing operation receipt")
        stamp = turn["startedAt"]
        require(
            isinstance(stamp, int) and stamp >= (turns[-1][1] if turns else key[1]),
            "Native timestamps regressed",
        )
        require(bool(turn["id"]), "Missing native turn ID")
        turns.append((turn["id"], stamp))
        cursor = page.get("nextCursor")
        require(bool(cursor) == (len(turns) < len(pairs)), "Truncated or extra history")
    require(len({t[0] for t in turns}) == len(turns), "Duplicate turn ID")
    require(len(receipts) == len(operations or {}), "Missing operation receipt")
    return key, turns, receipts


def run():
    with isolated_codex() as lab:
        code, version, _ = lab.run("--version")
        require(code == 0 and version.startswith("codex-cli "), "Missing Codex CLI version")
        primary = native(lab, FIRST)
        other = native(lab, CONTROL)
        require(primary != other, "Control must have its own ID")
        with app_server(lab, primary, other, writable=True) as client:
            for tid in (primary, other):
                client.call("thread/name/set", threadId=tid, name=TITLE)
            found = client.call("thread/list", includedThreadIds=[primary, other], sourceKinds=["exec"])
            require(
                {t["id"] for t in found["data"] if t["name"] == TITLE} == {primary, other},
                "Same-name control missing from native listing",
            )
            key, original = read_thread(client, primary, lab.work, [FIRST])
            control = read_thread(client, other, lab.work, [CONTROL])
            resumed = client.call(
                "thread/resume",
                threadId=primary,
                excludeTurns=True,
                cwd=str(lab.work),
                approvalPolicy="never",
                sandbox="read-only",
            )
            require(identity(resumed["thread"], primary, lab.work) == key, "Resume changed identity")

            # Force a genuine contention between two native processes, with no
            # mock reply available for a competing write.
            rc, _, err = lab.run(
                "exec", "resume", "--json", "--skip-git-repo-check", primary, "T05-conflicting-writer"
            )
            lab.verified()
            require(
                rc != 0 and primary + " already has an active writer" in err,
                "Expected an explicit busy-writer conflict",
            )
            require(
                read_thread(client, primary, lab.work, [FIRST]) == (key, original),
                "Competing writer changed history",
            )

            # Deliberately withhold the turn/start result from the caller. Drain
            # the completion only to stop this fixture cleanly. The next client
            # must recover the operation from stored items without resending it.
            lab.expect([FIRST], *BRIDGE)
            client.notify(
                "turn/start",
                {
                    "threadId": primary,
                    "clientUserMessageId": OPERATION,
                    "input": [{"type": "text", "text": BRIDGE[0]}],
                },
                id=client.sequence + 1,
            )
            client.wait(
                lambda m: m.get("method") == "turn/completed" and m["params"]["threadId"] == primary
            )
            lab.verified()

        with app_server(lab, primary, other) as fresh:
            for method in ("turn/start", "turn/interrupt", "approval/accept"):
                try:
                    fresh.call(method, threadId=primary)
                except PermissionError:
                    continue
                raise ProbeError("Read-only probe attempted a write")
            restored, after = read_thread(fresh, primary, lab.work, [FIRST, BRIDGE])
            require(restored == key and after[:1] == original, "Restart lost original identity or turn")
        native(lab, RETURN, [FIRST, BRIDGE], primary)
        with app_server(lab, primary, other) as final:
            last, turns = read_thread(final, primary, lab.work, [FIRST, BRIDGE, RETURN])
            require(last == key and turns[:2] == after, "Native return changed earlier turns")
            require(read_thread(final, other, lab.work, [CONTROL]) == control, "Control thread changed")
        lab.verified()
        return {
            "system": platform.mac_ver()[0],
            "arch": platform.machine(),
            "cli": version.strip(),
            "model": "local scripted responses",
            "thread": primary,
            "session": key[2],
            "control": other,
            "created_at": key[1],
            "turns": turns,
            "control_turns": control[1],
            "same_identity": True,
            "history_verified": True,
            "concurrent_writer": "rejected",
            "bridge_client_id": OPERATION,
            "bridge_receipt": "recovered once by clientId",
            "native_return": "verified",
            "probe_read_only": "write, interrupt and approval requests blocked locally",
        }


if __name__ == "__main__":
    try:
        print(json.dumps(run(), indent=2))
    except ProbeError as exc:
        sys.exit("STOP " + str(exc))
    except (KeyError, TypeError, ValueError, IndexError, OSError) as exc:
        sys.exit("STOP incompatible response or unavailable environment: " + type(exc).__name__)
