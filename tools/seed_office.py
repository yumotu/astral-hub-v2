"""Create a new local S19/S20 rehearsal using the same commands as the owner UI."""
import argparse
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

from astral.local import Local


def seed(path):
    path.mkdir(parents=True, exist_ok=False)
    host = Local(path)

    def command(kind, **fields):
        return host.command(dict(action="app_" + kind, op=uuid4().hex,
                                 revision=host.state()["tileCatalog"]["revision"], **fields))

    for app, scopes in (("mail", ["mail_read", "mail_state", "mail_draft"]),
                        ("calendar", ["work_read", "work_write", "personal_read", "personal_write"])):
        text = (Path(__file__).resolve().parents[1] / "fixtures/apps" / f"{app}-v1.json").read_text()
        preview = host.command(dict(action="app_preview", op=uuid4().hex, text=text))
        if preview["kind"] != "install":
            raise ValueError("Expected a new package")
        command("install", text=text)
        for scope in scopes:
            command("grant", app=app, scope=scope)
    for _ in range(2):
        command("mail_receive", app="mail")
    today = datetime.now(timezone(timedelta(hours=8))).replace(minute=0, second=0, microsecond=0)
    for title, offset, hour in [("阅读访谈复盘", 0, 10), ("设计走查", 0, 15),
                                ("下周选题讨论", 1, 9), ("原型评审", 2, 14)]:
        payload = dict(app="calendar", op=uuid4().hex, book="work", entry="new", version=0,
                       revision=host.state()["tileCatalog"]["revision"], text=title, minutes=30,
                       start=int((today + timedelta(days=offset)).replace(hour=hour).timestamp()))
        preview = host.command(dict(action="app_event_preview", **payload))
        host.command(dict(action="app_event_save", proof=preview["proof"], **payload))
    for i, text in enumerate(["汇总阅读场景", "梳理工作台操作记录"]):
        host.command(dict(action="delegate", op=f"example{i}", thread="rehearsal", text=text,
                          project="p1", mode="read", expert="e1", revision=0))
    host.tick()
    return host.state()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path, required=True, help="仅接受新目录")
    state = seed(parser.parse_args().data_dir)
    print("已准备合成演示", [app["name"] for app in state["tileCatalog"]["apps"]])
