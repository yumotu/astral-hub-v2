"""P3 native round trip. Only two dedicated CLI binaries, a loopback model and synthetic inputs."""

import json
import platform
from pathlib import Path

from astral.relay import ANSWER, FIRST, HOST, PHONE, SUMMARY, Relay, uid
from tools.codex_fixture import app_server, isolated_codex, require
from tools.probe_codex_controls import VERSION, Controls, expect_blocked
from tools.probe_codex_resume import CONTROL, TITLE, native, read_thread

SECOND = Path("/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex")
MOBILE = ("请从手机继续核对差异", ANSWER)
DESKTOP = ("回到原端继续核对", "原会话已更新。")


def run():
    with isolated_codex() as lab:
        version = lab.run("--version")[1].strip()
        require(version == f"codex-cli {VERSION}", "Unknown primary CLI version")
        main = native(lab, FIRST)
        other = native(lab, CONTROL)
        require(main != other, "Duplicate control")
        with app_server(lab, main, other, writable=True) as client:
            for tid in (main, other):
                client.call("thread/name/set", threadId=tid, name=TITLE)
            key, initial = read_thread(client, main, lab.work, [FIRST])
            control = read_thread(client, other, lab.work, [CONTROL])

        # Only swap the binary inside the same disposable HOME and sandbox.
        primary = lab.command[-1]
        lab.command[-1] = str(SECOND)
        rc, second, _ = lab.run("--version")
        require(rc == 0 and second.strip() != version, "No distinct second CLI")
        with app_server(lab, main, other, writable=True, client_type=Controls) as reduced:
            require(not reduced.resume(lab.work, key), "Unverified CLI accepted control")
            expect_blocked(reduced.start, "old-op", "stale")
            require(
                read_thread(reduced, main, lab.work, [FIRST]) == (key, initial),
                "Second CLI changed original",
            )
        lab.command[-1] = primary

        clock = [1_000_000]
        link = Relay(lab.work.parent, lambda: clock[0])
        link.setup({"mac": main})
        link.tick("mac")

        def read():
            return link.sync("mac", PHONE)

        def act(actor, action, **data):
            link.action("mac", actor, {"action": action, "workspace": "p1-mac", **data})

        act(PHONE, "pair")
        act(HOST, "confirm", ticket=read()["ticket"]["id"], readonly=False, allowCopy=True)
        view = read()
        grant = view["grant"]["id"]
        op = uid()
        body = {
            "thread": main,
            "grant": grant,
            "op": op,
            "text": MOBILE[0],
            "after": view["messages"][-1]["id"],
        }
        act(PHONE, "send", **body)
        clock[0] += 2
        require(link.claim("mac") == op, "No authorized mobile operation")

        def deliver(job):
            require(job["text"] == MOBILE[0] and job["id"] == op, "Wrong synthetic operation")
            lab.expect([FIRST], *MOBILE)
            with app_server(lab, main, other, writable=True, client_type=Controls) as client:
                require(client.resume(lab.work, key), "Native target unavailable")
                client.start(job["id"], job["text"])
                client.wait(lambda packet: client.terminal(packet, "completed"))
            lab.verified()
            with app_server(lab, main, other) as reader:
                meta, turns = read_thread(reader, main, lab.work, [FIRST, MOBILE])
                require(meta == key and turns[:1] == initial, "Mobile append changed original")
                page = reader.call(
                    "thread/turns/list", threadId=main, itemsView="full", sortDirection="desc", limit=1
                )
                items = page["data"][0]["items"]
                user = next((i for i in items if i.get("type") == "userMessage"), None)
                answer = next((i for i in reversed(items) if i.get("type") == "agentMessage"), None)
                require(user and answer and user.get("clientId") == op, "Incorrect native receipt")
                return answer["text"]

        link.execute("mac", op, deliver)
        # Lose the relay ACK and reconstruct it from the committed device receipt.
        link = Relay(lab.work.parent, lambda: clock[0])
        require(read()["jobs"][-1]["state"] == "unknown", "Premature success")
        act(PHONE, "query", op=op, thread=main, grant=grant)
        act(PHONE, "send", **body)
        require(
            read()["jobs"][-1]["state"] == "done" and len(read()["messages"]) == 2,
            "Operation not reconciled once",
        )
        act(HOST, "send", thread=main, op="original", after=op, text=DESKTOP[0])
        clock[0] += 2
        require(link.claim("mac") == "original", "Original writer not restored")

        def back(job):
            require(job["text"] == DESKTOP[0], "Wrong native message")
            native(lab, DESKTOP, [FIRST, MOBILE], main)
            return DESKTOP[1]

        link.execute("mac", "original", back)
        link.tick("mac")
        messages = read()["messages"]
        require(
            [(m["text"], m["reply"]) for m in messages] == [FIRST, MOBILE, DESKTOP], "Views diverged"
        )
        act(HOST, "restrict", readonly=True)
        act(PHONE, "copy", op="excerpt", summary=SUMMARY, thread=main, grant=grant)
        copy = read()["copies"][0]
        require(
            copy["source"] == main and copy["id"] != main and copy["summary"] == SUMMARY,
            "Copy confused with original",
        )
        with app_server(lab, main, other) as final:
            last, turns = read_thread(final, main, lab.work, [FIRST, MOBILE, DESKTOP])
            require(
                last == key
                and turns[:1] == initial
                and read_thread(final, other, lab.work, [CONTROL]) == control,
                "History or control changed",
            )
        lab.verified()
        return {
            "system": platform.mac_ver()[0],
            "primary": version,
            "read_only": second.strip(),
            "thread": main,
            "operation": op,
            "turns": turns,
            "copy": copy["id"],
            "control_turns": len(control[1]),
            "transport": "local SQLite, synthetic mobile controller",
            "native_messages": len(messages),
            "handoff": "separate local excerpt",
            "recovered": "device receipt, no resend",
        }


if __name__ == "__main__":
    print(json.dumps(run(), indent=2))
