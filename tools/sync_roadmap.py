"""Update the offline plan tree from the reviewed Markdown and synthetic cases."""
import argparse
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / "docs"
PAGE = DOCS / "roadmap.html"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def rows(section, header):
    lines = [line.split("|")[1:-1] for line in section.splitlines() if line.startswith("|")]
    require(lines and lines[0][0] == header and len(lines) >= 3, "表头或内容缺失 " + header)
    for row in lines[2:]:
        require(len(row) == len(lines[0]) and all(row), f"表格列不完整 {row}")
    return lines[2:]


def build():
    md = (DOCS / "blueprint.md").read_text(encoding="utf-8")
    intro, rest = md.split("## 任务拆解")
    tasks, rest = rest.split("## 补充测试提案")
    extra, decisions = rest.split("## 决策与验收记录")
    cases = json.loads((ROOT / "fixtures/scenarios.json").read_text(encoding="utf-8"))["cases"]
    test_ids = {c["id"] for c in cases}
    require(len(test_ids) == len(cases), "场景编号重复")
    stages = rows(intro, "阶段")
    phase_ids = [row[0] for row in stages]
    require(len(phase_ids) == len(set(phase_ids)), "阶段编号重复")
    items = {}
    used = set()
    for block in tasks.split("### ")[1:]:
        code, name = block.splitlines()[0].split(" ", 1)
        require(code not in items and re.fullmatch("[RTX][0-9]{2}", code), code)
        info = dict(re.findall(r"^- (\S+) (.+)$", block, re.M))
        phase, state, goal, dep, proof, back = [info[k] for k in "归属 状态 目标 依赖 证据 回退".split()]
        steps = re.findall(r"^\d+\. (.+)$", block, re.M)
        require(phase in phase_ids and steps, "缺少阶段或步骤 " + code)
        features = []
        for row in rows(block, "功能"):
            if code == "R00":
                title, action, result, refs = row
                frontend = backend = None
            else:
                title, action, frontend, backend, result, refs = row
                require(frontend.strip() and backend.strip(), f"{code} {title} 分工缺失")
            ids = [] if refs == "—" else refs.split()
            require(set(ids) <= test_ids, f"{code} 错误场景编号 {refs}")
            used.update(ids)
            features.append([title, action, result, ids, frontend, backend])
        items[code] = dict(id=code, name=name, phase=phase, state=state, goal=goal,
                           dep=dep, proof=proof, back=back, steps=steps, features=features)
    require(used == test_ids, f"缺少场景 {test_ids - used}")
    require(set(phase_ids) == {t["phase"] for t in items.values()}, "存在空阶段")
    require({f"T{i:02}" for i in range(1, 10)} <= items.keys(), "任务缺失")
    proposals = rows(extra, "编号")
    require(len({r[0] for r in proposals}) == len(proposals), "补测编号重复")
    for bid, code, _, _ in proposals:
        require(code in items and re.fullmatch("B[0-9]{2}", bid), bid)
    current = [k for k, t in items.items() if t["state"] in ("待验收", "进行中", "待授权")]
    require(len(current) == 1, "请明确当前任务")
    date = re.search(r"^\d{4}-\d\d-\d\d", intro, re.M).group()
    acceptance = (DOCS / "acceptance.md").read_text(encoding="utf-8")
    proof = {}
    for phase in ("P2", "P3", "P4", "P5"):
        heading = f"### {phase} 仿真证据"
        require(acceptance.count(heading) == 1, f"缺少或重复的证据表 {phase}")
        section = acceptance.split(heading, 1)[1].split("\n#", 1)[0]
        evidence = rows(section, "编号")
        require(len(dict(evidence)) == len(evidence), f"{phase} 验收记录编号重复")
        for code, result in evidence:
            # Shared scenarios can have separate verdicts for different phases.
            proof[code] = (proof.get(code, "") + f" {phase} · {result}").strip()
    require(set(proof) <= test_ids | {b[0] for b in proposals}, "验收记录编号未定义")
    return dict(date=date, current=current[0], stages=stages, tasks=list(items.values()), proof=proof,
                cases=cases, extra=proposals, rules=re.findall(r"^\d+\. (.+)$", decisions, re.M)[:4])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    data = build()
    raw = PAGE.read_text(encoding="utf-8")
    start = '<script type="application/json" id="data">'
    head, tail = raw.split(start)
    _, foot = tail.split("</script>", 1)
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("<", r"\u003c")
    result = head + start + payload + "</script>" + foot
    if args.check and result != raw:
        raise SystemExit("计划树过期，请运行 python3 tools/sync_roadmap.py")
    if result != raw:
        PAGE.write_text(result, encoding="utf-8")
    print("current", data["current"], "features", sum(len(t["features"]) for t in data["tasks"]),
          "scenarios", len(data["cases"]), "proposed", len(data["extra"]))


if __name__ == "__main__":
    main()
