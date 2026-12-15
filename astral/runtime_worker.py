"""Disposable read-only fixtures. No user commands, files or network listeners."""
import hashlib
import json
import os
import select
import sys
import time


def main(kind, instance):
    # A private parent pipe owns the lifetime of each fixture. EOF ends it.
    notes = ("阅读研究", "跨端访谈", "日程复核")
    index = {s: hashlib.sha256(s.encode()).hexdigest() for s in notes}
    checks = 0
    tick = time.monotonic()
    while True:
        if kind == "process" and time.monotonic() >= tick:
            if checks == 90:
                return
            assert all(hashlib.sha256(s.encode()).hexdigest() == index[s] for s in notes)
            checks += 1
            tick += 1
        timeout = max(0, tick - time.monotonic()) if kind == "process" else None
        if not select.select([sys.stdin], [], [], timeout)[0]:
            continue
        line = sys.stdin.readline()
        if not line:
            return
        cmd, nonce = line.strip().split()
        if cmd not in ("probe", "stop"):
            return
        print(json.dumps(dict(instance=instance, pid=os.getpid(), nonce=nonce,
                              count=checks if kind == "process" else len(index), command=cmd)))
        if cmd == "stop":
            return


if __name__ == "__main__":
    main(*sys.argv[1:])
