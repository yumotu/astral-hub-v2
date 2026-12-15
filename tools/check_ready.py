"""Offline preparation checks. No product, network, user data or linked worktrees."""
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import os

ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT / "tools" / "skills" / "project-lead"
PREFLIGHT = SKILL / "scripts" / "check_checkout.py"
CLOSEOUT = ROOT / ".agents" / "skills" / "gemini-node-review"


def require(condition, message):
    if not condition:
        raise SystemExit("FAIL " + message)


def check_docs():
    docs = [ROOT / n for n in ("README.md", "AGENTS.md", "docs/product.md", "docs/legacy.md",
                              "docs/architecture.md", "docs/plan.md", "docs/acceptance.md",
                              "docs/t05.md", "docs/t06.md", "docs/t07.md", "docs/t08.md")]
    docs.extend(sorted(SKILL.rglob("*.md")))
    docs.append(CLOSEOUT / "SKILL.md")
    links = 0
    for doc in docs:
        for target in re.findall(r"\]\(([^)]+)\)", doc.read_text(encoding="utf-8")):
            if target.startswith(("http://", "https://", "#")):
                continue
            path = (doc.parent / target.split("#")[0]).resolve()
            require(ROOT in path.parents and path.is_file(), f"{doc.name} link {target}")
            links += 1
    print("Local links", links, "documents", len(docs))


def check_cases():
    data = json.loads((ROOT / "fixtures/scenarios.json").read_text(encoding="utf-8"))
    require(data["synthetic"] is True and len(set(data["actors"])) >= 2, "synthetic actors")
    cases = data["cases"]
    ids = [c["id"] for c in cases]
    require(len(ids) == len(set(ids)), "duplicate case")
    require({c["kind"] for c in cases} == {"normal", "empty", "error"}, "coverage kinds")
    for c in cases:
        require(c["given"].strip() and all(
            isinstance(c[k], list) and c[k] and all(v.strip() for v in c[k])
            for k in ("when", "expect")), "empty input or expectation " + c["id"])
    for name in ("plan", "acceptance"):
        text = (ROOT / "docs" / (name + ".md")).read_text(encoding="utf-8")
        referenced = set()
        for first, last in re.findall(r"S(\d+)(?:–S(\d+))?", text):
            referenced.update(f"S{i:02d}" for i in range(int(first), int(last or first) + 1))
        require(referenced == set(ids), name + " / case mismatch " + str(referenced ^ set(ids)))
    print("Scenario definitions and cross-references", len(cases), "(not product tests)")


def check_install():
    required = ["SKILL.md", "agents/openai.yaml", "references/routing.md",
                "references/dispatch.md", "scripts/check_checkout.py"]
    installed = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "skills/project-lead"
    for name in required:
        require((SKILL / name).is_file(), "missing " + name)
        if installed.exists():
            require((installed / name).is_file() and
                    (installed / name).read_bytes() == (SKILL / name).read_bytes(),
                    "installed skill differs " + name)
    print("Skill", "installed copy matches" if installed.exists() else "repository only")
    for name in ("agents/openai.yaml", "closeout.py", "claim.py", "usage.py"):
        require((CLOSEOUT / name).is_file(), "missing closeout file " + name)


def check_guard():
    # A disposable Git fixture with no network, global hooks, or real author identity.
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0",
               GIT_AUTHOR_NAME="Fixture", GIT_AUTHOR_EMAIL="fixture@example.invalid",
               GIT_COMMITTER_NAME="Fixture", GIT_COMMITTER_EMAIL="fixture@example.invalid")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp).resolve() / "repo"
        other = root.parent / "other"
        for p in (root, other):
            p.mkdir()
            subprocess.run(["git", "init", "-q", "-b", "codex/test"], cwd=p, env=env, check=True)

        def git(*args):
            return subprocess.check_output(["git", *args], cwd=root, env=env, text=True).strip()

        git("commit", "-q", "--allow-empty", "-m", "fixture")
        base = git("rev-parse", "HEAD")
        results = []

        def trial(label, ok=False, cwd=root, main=root, branch="codex/test", sha=base, later=False):
            cmd = [sys.executable, str(PREFLIGHT), "--root", str(main), "--target", str(root),
                   "--branch", branch, "--base", sha]
            if later:
                cmd.append("--descendant")
            result = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=30)
            require(result.returncode == (0 if ok else 2) and
                    (result.stdout.startswith("OK ") if ok else result.stderr.startswith("STOP ")),
                    "preflight " + label)
            results.append(label)

        trial("clean", True)
        trial("wrong cwd", cwd=other)
        trial("unrelated repo", main=other)
        trial("wrong branch", branch="codex/other")
        trial("short SHA", sha=base[:8])
        trial("wrong base", sha="0" * len(base))
        (root / "sample").write_text("test")
        trial("untracked")
        git("add", "sample")
        trial("staged")
        git("commit", "-q", "-m", "next")
        trial("ahead")
        trial("descendant", True, later=True)
        # A local path provides ls-remote with a real branch without a network or push.
        git("remote", "add", "fixture", str(root))
        head = git("rev-parse", "HEAD")

        def claim(sha, node):
            cmd = [sys.executable, str(CLOSEOUT / "claim.py"), "fixture", "codex/test", sha, node]
            return subprocess.run(cmd, cwd=root, env=env, text=True, capture_output=True, timeout=30)

        records = root / ".git" / "gemini-reviews"
        require(claim(base, "T04").returncode != 0 and not records.exists(), "wrong remote SHA")
        first = claim(head, "T04")
        second = claim(head, "T04")
        require(first.returncode == second.returncode == 0 and first.stdout.startswith("NEW ")
                and second.stdout == first.stdout.replace("NEW ", "EXISTS ", 1), "duplicate claim")
        require(claim(head, "R00").stdout.startswith("NEW ") and len(list(records.iterdir())) == 2,
                "independent review nodes")
        print("Offline review checks passed: remote SHA, deduplication, independent nodes")
        git("checkout", "--detach", "-q")
        trial("detached", sha=git("rev-parse", "HEAD"))
        print("Isolated checkout checks", len(results), ", ".join(results))


if __name__ == "__main__":
    check_docs()
    check_cases()
    check_install()
    check_guard()
