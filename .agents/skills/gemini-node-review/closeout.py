"""Sync and check this checkout's plan, then show the evidence for each delivery."""
import argparse
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[3]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("nodes", nargs="+", metavar="NODE", help="阶段、任务或任务/功能名")
    parser.add_argument("--check", action="store_true", help="仅核对现有计划树")
    args = parser.parse_args()
    if Path.cwd().resolve() != ROOT:
        parser.error("请在该 Skill 所属的仓库根目录执行")

    def run(*command):
        subprocess.run([sys.executable, *command], check=True, cwd=ROOT)

    if not args.check:
        run("tools/sync_roadmap.py")
    run("tools/sync_roadmap.py", "--check")
    run("tools/check_ready.py")
    page = (ROOT / "docs/roadmap.html").read_text(encoding="utf-8")
    payload = page.split('<script type="application/json" id="data">', 1)[1].split("</script>", 1)[0]
    data = json.loads(payload)
    tasks = {t["id"]: t for t in data["tasks"]}
    phases = {s[0]: s for s in data["stages"]}
    print("计划树", data["date"], "当前", data["current"], tasks[data["current"]]["state"])
    for node in dict.fromkeys(args.nodes):
        key, sep, name = node.partition("/")
        if not sep and key in phases:
            print(*phases[key][:3])
            selected = [t for t in tasks.values() if t["phase"] == key]
        elif key in tasks:
            selected = [tasks[key]]
        else:
            parser.error("找不到阶段或任务 " + node)
        for task in selected:
            features = [f for f in task["features"] if not sep or f[0] == name]
            if not features or (sep and len(features) != 1):
                parser.error("无法唯一定位功能 " + node)
            print(task["id"], task["state"], name or task["name"], task["proof"])
            for case in sorted({case for f in features for case in f[3]}):
                print(case, data["proof"].get(case, "未登记实测证据"))


if __name__ == "__main__":
    main()
