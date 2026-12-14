"""Read-only local Git preflight. Run at the expected checkout root."""
import argparse
import os
from pathlib import Path
import re
import subprocess
import sys


def verify(args):
    if any(os.environ.get(key) for key in (
        "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    )):
        raise ValueError("Git path override is active")
    if not args.root.is_absolute() or not args.target.is_absolute():
        raise ValueError("use absolute paths")
    root, target = (p.resolve(strict=True) for p in (args.root, args.target))
    if Path.cwd() != target:
        raise ValueError("wrong cwd")
    if not re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", args.base):
        raise ValueError("expected a full lowercase commit id")

    def git(directory, *words):
        result = subprocess.run(
            ["git", "--no-optional-locks", "-c", "core.fsmonitor=false", "-C",
             str(directory), *words], capture_output=True, text=True, timeout=15,
            env=dict(os.environ, GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0",
                     GIT_NO_REPLACE_OBJECTS="1"),
        )
        if result.returncode:
            raise ValueError("cannot verify " + words[0])
        return result.stdout.rstrip("\n")

    def common(path):
        if Path(git(path, "rev-parse", "--show-toplevel")).resolve() != path:
            raise ValueError("not a checkout root")
        return (path / git(path, "rev-parse", "--git-common-dir")).resolve(strict=True)

    if common(root) != common(target):
        raise ValueError("unrelated repository")
    if git(target, "symbolic-ref", "--quiet", "HEAD") != "refs/heads/" + args.branch:
        raise ValueError("branch mismatch")
    head = git(target, "rev-parse", "--verify", "HEAD^{commit}")
    if args.descendant:
        if git(target, "cat-file", "-t", args.base) != "commit":
            raise ValueError("not a commit")
        git(target, "merge-base", "--is-ancestor", args.base, head)
    elif head != args.base:
        raise ValueError("base mismatch")
    if git(target, "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"):
        raise ValueError("uncommitted or untracked changes")
    print(f"OK {target} {args.branch} {head}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--target", type=Path, required=True)
    parser.add_argument("--branch", required=True)
    parser.add_argument("--base", required=True)
    parser.add_argument("--descendant", action="store_true")
    try:
        verify(parser.parse_args())
    except (ValueError, OSError, subprocess.TimeoutExpired) as error:
        print("STOP", error, file=sys.stderr)
        sys.exit(2)
