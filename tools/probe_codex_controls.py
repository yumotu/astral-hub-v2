"""T05 native controls. Run only against disposable macOS fixture threads."""

import json
import os
import platform
import signal
import sys
import threading

from tools.codex_fixture import (
    AppServer,
    ProbeError,
    app_server,
    isolated_codex,
    require,
)
from tools.probe_codex_resume import (
    CONTROL,
    FIRST,
    TITLE,
    identity,
    native,
    read_thread,
)

VERSION = "0.172.0"
APPROVAL = "item/commandExecution/requestApproval"
FILE = "t05-only.txt"
MARK = "T05-OK"
COMMAND = f"printf {MARK} >> {FILE}"
CASES = ("stream-interrupt", "pending-interrupt", "cancel", "accept", "kill-pending", "kill-written")
RECOVERY = ("T05-new-operation", "fixture-recovered")


def check_file(work, written):
    path = work / FILE
    require(not path.is_symlink(), "Unexpected link in synthetic workspace")
    require(set(work.iterdir()) == ({path} if written else set()), "Unexpected synthetic files")
    if not written:
        return 0
    require(path.is_file(), "Missing synthetic file")
    data = path.read_bytes()
    require(data == MARK.encode(), "Missing or repeated effect")
    return data.count(MARK.encode())


def validate_request(packet, work, thread, turn, item):
    params = packet["params"]
    require(
        packet["method"] == APPROVAL
        and type(packet["id"]) is int
        and params["threadId"] == thread
        and params["turnId"] == turn
        and params["itemId"] == item
        and params["kind"] == "command"
        and params["environmentId"] == "local"
        and params["cwd"] == str(work)
        and params["command"] == f"/bin/zsh -c '{COMMAND}'"
        and not params.get("networkApprovalContext")
        and all(d in params["availableDecisions"] for d in ("accept", "cancel")),
        "Unexpected native approval target or action",
    )
    check_file(work, False)


class Controls(AppServer):
    """A pending decision is bound to one live connection, turn and command."""

    active = None
    pending = None
    policy = None

    def restrict(self):
        self.scope = (*self.scope[:2], False)
        self.active = self.pending = None

    def resume(self, work, key, policy="untrusted"):
        if not self.scope[2] or self.active:
            raise PermissionError("This connection cannot take the writer")
        if self.user_agent.split(" ", 1)[0] != f"astral_t05/{VERSION}":
            self.restrict()
            return False
        result = self.call(
            "thread/resume",
            threadId=key[0],
            cwd=str(work),
            excludeTurns=True,
            sandbox="read-only",
            approvalPolicy=policy,
        )
        require(identity(result["thread"], key[0], work) == key, "Native resume changed identity")
        self.policy = result.get("approvalPolicy")
        if self.policy != "untrusted" or result.get("sandbox") != {
            "type": "readOnly",
            "networkAccess": False,
        }:
            self.restrict()
            return False
        return True

    def start(self, operation, text):
        if not self.scope[2] or self.policy != "untrusted" or self.active:
            raise PermissionError("No available writer")
        result = self.call(
            "turn/start",
            threadId=self.scope[0],
            clientUserMessageId=operation,
            input=[{"type": "text", "text": text}],
        )
        turn = result["turn"]
        require(turn["status"] == "inProgress" and turn["id"], "Expected an active native turn")
        self.active = turn["id"]
        return self.active

    def approval(self, work, item):
        if not self.scope[2] or not self.active or self.pending is not None:
            raise PermissionError("Unexpected approval state")
        packet = self.wait(lambda m: m.get("method") == APPROVAL, request=APPROVAL)
        validate_request(packet, work, self.scope[0], self.active, item)
        self.pending = packet
        return packet

    def decide(self, packet, decision):
        if not self.scope[2] or self.active is None or self.pending is not packet or packet is None:
            raise PermissionError("Expired or unbound approval")
        require(decision in ("accept", "cancel"), "Only one-time decisions are supported")
        self.pending = None
        self._send(id=packet["id"], result={"decision": decision})

    def interrupt(self, turn):
        if not self.scope[2] or not turn or turn != self.active:
            raise PermissionError("No matching active turn")
        self.pending = None
        self.sequence += 1
        self._send(
            id=self.sequence, method="turn/interrupt", params={"threadId": self.scope[0], "turnId": turn}
        )
        seen = set()

        def received(m):
            if m.get("id") == self.sequence and m.get("result") == {}:
                seen.add("ack")
            if self.terminal(m, "interrupted"):
                seen.add("terminal")
            return len(seen) == 2

        self.wait(received)

    def terminal(self, message, status):
        if message.get("method") != "turn/completed":
            return False
        params = message["params"]
        turn = params["turn"]
        require(
            params["threadId"] == self.scope[0]
            and turn["id"] == self.active
            and turn["status"] == status
            and not turn.get("error"),
            "Wrong terminal notification",
        )
        self.active = self.pending = None
        return True

    def kill_fixture(self):
        # Sandbox.process creates a new session per child. Never target the host or another CLI.
        require(
            self.proc.poll() is None and os.getpgid(self.proc.pid) == self.proc.pid,
            "Not an isolated native process group",
        )
        self.restrict()
        os.killpg(self.proc.pid, signal.SIGKILL)
        require(self.proc.wait(timeout=5) == -signal.SIGKILL, "Native process did not die by SIGKILL")
        self.expected_exit = -signal.SIGKILL


def expect_blocked(action, *args):
    try:
        action(*args)
    except PermissionError:
        return
    raise ProbeError("An unavailable or stale action was not blocked")


def check_command(item, item_id, written):
    require(
        item["type"] == "commandExecution"
        and item["id"] == item_id
        and item["status"] == ("completed" if written else "declined")
        and item["exitCode"] == (0 if written else None),
        "Unexpected native command result",
    )


def run_action(lab, client, case, operation):
    require(case in CASES, "Unknown synthetic action")
    prompt = "T05-" + case
    item_id = "call_" + case
    held = threading.Event()
    command = {
        "type": "function_call",
        "id": "fc_" + case,
        "call_id": item_id,
        "name": "exec_command",
        "arguments": json.dumps({"cmd": COMMAND, "login": False}),
        "status": "completed",
    }
    lab.expect([FIRST], prompt, held if case == "stream-interrupt" else command)
    turn = client.start(operation, prompt)
    if case == "stream-interrupt":
        require(held.wait(6), "No live model stream")
        client.interrupt(turn)
        return turn, None
    packet = client.approval(lab.work, item_id)
    if case == "pending-interrupt":
        client.interrupt(turn)
    elif case == "kill-pending":
        client.kill_fixture()
    else:
        written = case in ("accept", "kill-written")
        if written:
            lab.expect([FIRST], prompt, held if case == "kill-written" else "fixture-accepted")
        client.decide(packet, "accept" if written else "cancel")
        client.wait(
            lambda m: (
                m.get("method") == "serverRequest/resolved"
                and m["params"]["requestId"] == packet["id"]
                and m["params"]["threadId"] == client.scope[0]
            )
        )
        result = client.wait(
            lambda m: (
                m.get("method") == "item/completed"
                and m["params"]["threadId"] == client.scope[0]
                and m["params"]["turnId"] == turn
                and m["params"]["item"]["id"] == item_id
            )
        )
        check_command(result["params"]["item"], item_id, written)
        check_file(lab.work, written)
        if case == "kill-written":
            require(held.wait(6), "Expected a pending final response")
            client.kill_fixture()
        else:
            client.wait(lambda m: client.terminal(m, "completed" if written else "interrupted"))
    expect_blocked(client.decide, packet, "accept")
    return turn, packet


def verify_history(client, work, key, original, case, turn_id, operation, recovery=None):
    thread = key[0]
    require(
        identity(client.call("thread/read", threadId=thread)["thread"], thread, work) == key,
        "Restart changed original thread",
    )
    page = client.call(
        "thread/turns/list", threadId=thread, itemsView="full", limit=5, sortDirection="asc"
    )
    turns = page["data"]
    require(
        not page.get("nextCursor") and len(turns) == (3 if recovery else 2), "Lost or duplicated a turn"
    )
    require(
        all(t["itemsView"] == "full" and not t.get("error") for t in turns)
        and len({t["id"] for t in turns}) == len(turns),
        "Incomplete or duplicate turn",
    )
    first, action = turns[:2]
    require(
        (first["id"], first["startedAt"]) == original and first["status"] == "completed",
        "Original turn changed",
    )
    require(
        action["id"] == turn_id
        and action["status"] == ("completed" if case == "accept" else "interrupted"),
        "Unconfirmed action state",
    )
    expected = [
        (None, *FIRST),
        (operation, "T05-" + case, "fixture-accepted" if case == "accept" else None),
    ]
    if recovery:
        require(
            turns[-1]["id"] == recovery and turns[-1]["status"] == "completed", "Recovery did not finish"
        )
        expected.append(("fresh-" + case, *RECOVERY))
    for turn, (op, text, answer) in zip(turns, expected):
        items = turn["items"]
        types = ["userMessage"]
        if turn is action and case in ("accept", "kill-written"):
            types.append("commandExecution")
        if answer:
            types.append("agentMessage")
        require([i["type"] for i in items] == types, "Unexpected native items after restart")
        require(
            items[0].get("clientId") == op
            and [part.get("text") for part in items[0]["content"]] == [text],
            "Wrong operation or message",
        )
        if "commandExecution" in types:
            check_command(items[1], "call_" + case, True)
        if answer:
            require(items[-1]["text"] == answer, "Wrong native answer")
    return action["status"], next(
        (i["status"] for i in action["items"] if i["type"] == "commandExecution"), None
    )


def run_case(case):
    with isolated_codex() as lab:
        rc, version, _ = lab.run("--version")
        require(
            rc == 0 and version.strip() == f"codex-cli {VERSION}",
            "Unverified version, controls disabled",
        )
        primary = native(lab, FIRST)
        other = native(lab, CONTROL)
        require(primary != other, "Missing independent control")

        def connect():
            return app_server(lab, primary, other, writable=True, client_type=Controls)

        operation = "op-" + case
        written = case in ("accept", "kill-written")
        with connect() as client:
            for tid in (primary, other):
                client.call("thread/name/set", threadId=tid, name=TITLE)
            key, original = read_thread(client, primary, lab.work, [FIRST])
            control = read_thread(client, other, lab.work, [CONTROL])
            require(client.resume(lab.work, key), "Native controls unavailable")
            turn, packet = run_action(lab, client, case, operation)
        lab.verified()
        check_file(lab.work, written)
        args = (lab.work, key, original[0], case, turn, operation)
        with connect() as restored:
            status, command_status = verify_history(restored, *args)
            require(restored.resume(lab.work, key), "Cannot resume original thread")
            # A fresh operation proves the writer was released. Never retry the first operation.
            history = [FIRST, ("T05-" + case, "fixture-accepted" if case == "accept" else None)]
            if case in ("cancel", "stream-interrupt", "pending-interrupt"):
                history.append(("<turn_aborted>", None))
            lab.expect(history, *RECOVERY)
            new_turn = restored.start("fresh-" + case, RECOVERY[0])
            expect_blocked(restored.interrupt, turn)
            expect_blocked(restored.decide, packet, "accept")
            restored.wait(lambda m: restored.terminal(m, "completed"))
        with connect() as reduced:
            require(
                not reduced.resume(lab.work, key, policy="never") and reduced.policy == "never",
                "No confirmed change of native approval policy",
            )
            expect_blocked(reduced.start, "stale", "T05-stale")
            expect_blocked(reduced.interrupt, new_turn)
            expect_blocked(reduced.decide, packet, "accept")
            expect_blocked(reduced.resume, lab.work, key)
            require(
                verify_history(reduced, *args, new_turn) == (status, command_status),
                "Recovery changed the action state",
            )
            require(
                read_thread(reduced, other, lab.work, [CONTROL]) == control, "Control thread changed"
            )
        lab.verified()
        writes = check_file(lab.work, written)
        return {
            "case": case,
            "thread": primary,
            "turn": turn,
            "status_after_restart": status,
            "command_after_restart": command_status,
            "writes": writes,
            "native_process_exit": client.proc.returncode,
            "approval_policy": [client.policy, reduced.policy],
            "recovery_turn": new_turn,
            "control_unchanged": True,
            "read_only_after_policy_change": True,
        }


def run():
    return {
        "system": platform.mac_ver()[0],
        "arch": platform.machine(),
        "cli": "codex-cli " + VERSION,
        "model": "local scripted responses",
        "cases": [run_case(case) for case in CASES],
    }


if __name__ == "__main__":
    try:
        print(json.dumps(run(), indent=2))
    except ProbeError as exc:
        sys.exit("STOP " + str(exc))
    except (KeyError, TypeError, ValueError, IndexError, OSError) as exc:
        sys.exit("STOP incompatible response or unavailable environment: " + type(exc).__name__)
