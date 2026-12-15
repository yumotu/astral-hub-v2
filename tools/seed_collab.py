"""Prepare fresh synthetic work, with duplicate titles and different execution paths."""
import argparse
from pathlib import Path

from astral.local import Local
from tools.seed_office import seed as office


def seed(path):
    office(path)
    host = Local(path)
    host.command(dict(action="delegate", op="example2", thread="second", text="对照整理第二项目",
                      project="p2", mode="read", expert="e1", revision=0, executor="Reader"))
    for _ in range(3):
        host.tick()
    return host.state()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path, required=True)
    state = seed(parser.parse_args().data_dir)
    print("合成项目已准备", state["taskIndex"]["artifacts"], "份成果")
