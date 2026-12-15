"""Private supervisor and fixed, read-only commands for the local terminal demo.

Both processes run with isolated Python. Only the supervisor receives the
database location. The task sees a single approved text snapshot on stdin.
"""
import hashlib
import json
import os
import selectors
import signal
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

LIMIT_SECONDS = 6
MAX_LINES = 24
MAX_WIDTH = 160


def task(recipe):
    text = sys.stdin.buffer.read().decode("utf-8")
    print("已载入只读快照 · UTF-8")
    if recipe == "stats":
        print(f"{len(text.splitlines())} 行 · {len(text)} 字符 · {len(text.encode())} 字节")
        print("SHA-256 " + hashlib.sha256(text.encode()).hexdigest())
    elif recipe == "outline":
        print("正在检查 Markdown 标题")
        for step in range(1, 5):
            time.sleep(1)
            print(f"检查进度 {step * 25}%")
        headings = [n for n, line in enumerate(text.splitlines(), 1) if line.startswith("# ")]
        if not headings:
            print("未找到一级标题", file=sys.stderr)
            return 2
        for n in headings:
            print(f"第 {n} 行 · 一级标题")
    elif recipe == "slow":
        print("正在模拟长时间等待")
        time.sleep(12)
    else:
        return 1
    return 0


def supervise(database, job, run, folder, recipe, sha):
    os.fchdir(int(folder))
    os.close(int(folder))
    snapshot = sys.stdin.buffer.read()
    if hashlib.sha256(snapshot).hexdigest() != sha:
        return
    report = dict(lines=[], dropped=0)
    db = sqlite3.connect(Path(database).as_uri() + "?mode=rw", uri=True, timeout=0.1)

    def publish(final=False):
        try:
            with db:
                if final:
                    db.execute("PRAGMA busy_timeout=5000")
                db.execute("UPDATE terminal_jobs SET report=? WHERE job=? AND run=?",
                           (json.dumps(report), job, run))
        except sqlite3.OperationalError:
            # Never let a contended progress write prevent the deadline check.
            if final:
                raise

    def append(stream, line):
        line = line.decode("utf-8", "replace").rstrip("\r")
        if len(report["lines"]) == MAX_LINES:
            report["dropped"] += 1
        else:
            report["lines"].append([stream, line[:MAX_WIDTH]])

    try:
        with subprocess.Popen(
            [sys.executable, "-I", "-S", "-B", "-u", "-X", "utf8", __file__, "task", recipe],
            env={}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        ) as proc, selectors.DefaultSelector() as poll:
            deadline = time.monotonic() + LIMIT_SECONDS
            report.update(started=time.time(), pid=proc.pid)
            try:
                proc.stdin.write(snapshot)
                proc.stdin.close()
                publish()
                pending = {}
                for pipe, label in ((proc.stdout, "stdout"), (proc.stderr, "stderr")):
                    poll.register(pipe, selectors.EVENT_READ, label)
                    pending[label] = b""
                exceeded = False
                while poll.get_map():
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 and not exceeded and proc.poll() is None:
                        proc.kill()
                        exceeded = True
                    for key, _ in poll.select(max(0, remaining) if not exceeded else 1):
                        chunk = os.read(key.fd, 4096)
                        parts = (pending[key.data] + chunk).split(b"\n")
                        pending[key.data] = parts.pop()
                        if not chunk:
                            poll.unregister(key.fileobj)
                            if pending[key.data]:
                                parts.append(pending[key.data])
                        for line in parts:
                            append(key.data, line)
                        if parts:
                            publish()
                try:
                    code = proc.wait(timeout=max(0, deadline-time.monotonic()))
                except subprocess.TimeoutExpired:
                    proc.kill()
                    exceeded = True
                    code = proc.wait()
                report.update(exit=code, stopped=exceeded and code == -signal.SIGKILL,
                              finished=time.time())
            finally:
                if proc.poll() is None:
                    proc.kill()
    except OSError:
        if "started" not in report:
            report.update(unavailable=True)
        # No observed exit means unknown. Do not manufacture an exit code.
    publish(final=True)
    db.close()


if __name__ == "__main__":
    if sys.argv[1] == "task":
        sys.exit(task(sys.argv[2]))
    supervise(*sys.argv[1:])
