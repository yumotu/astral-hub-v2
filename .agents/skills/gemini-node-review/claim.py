"""Confirm the pushed ref and reserve one local review per node and commit."""

import argparse
import hashlib
import os
from pathlib import Path
import re
import subprocess


def git(*args):
    try:
        return subprocess.check_output(
            ["git", *args], text=True, stderr=subprocess.DEVNULL, timeout=30,
            env=dict(os.environ, GIT_TERMINAL_PROMPT="0"),
        ).strip()
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
        raise SystemExit(f"STOP 无法核实 git {args[0]}") from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("remote", "branch", "sha", "node"):
        parser.add_argument(name)
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", args.sha):
        parser.error("需要完整提交 SHA")
    if not args.node.strip() or args.remote not in git("remote").splitlines():
        parser.error("请核实节点和远端名")
    if git("cat-file", "-t", args.sha) != "commit":
        raise SystemExit("STOP 目标不是提交")

    ref = "refs/heads/" + args.branch
    git("check-ref-format", ref)
    push_urls = git("remote", "get-url", "--push", "--all", args.remote).splitlines()
    if push_urls != [git("remote", "get-url", args.remote)]:
        raise SystemExit("STOP 多个推送目标或读写地址不同，需核对实际推送目标")
    remote_ref = git("ls-remote", "--refs", args.remote, ref)
    if remote_ref != f"{args.sha}\t{ref}":
        raise SystemExit("STOP 目标分支与推送 SHA 不匹配")

    common = Path(git("rev-parse", "--git-common-dir")).resolve()
    node_id = hashlib.sha256(args.node.strip().encode()).hexdigest()[:20]
    record = common / "gemini-reviews" / f"{args.sha}-{node_id}"
    try:
        record.mkdir(mode=0o700, parents=True)
    except FileExistsError:
        print("EXISTS", record)
        return
    print("NEW", record)


if __name__ == "__main__":
    main()
