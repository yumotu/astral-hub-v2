"""Recheck a pinned synthetic legacy fixture and the local CLI schema only."""
import argparse
import gzip
import json
from pathlib import Path
import sqlite3
import subprocess
from tempfile import TemporaryDirectory

BASE = "137bc1518ee1c31eac9c0e545805c0cd251909fa"
FIXTURE = "tests/fixtures/sqlite-v0.12.1.sqlite.gz"


def read_methods(folder, name):
    schema = json.loads((folder / (name + ".json")).read_text())
    return {m for row in schema["oneOf"] for m in row["properties"]["method"]["enum"]}


def probe(root):
    data = subprocess.check_output(["git", "--no-lazy-fetch", "-C", str(root),
                                    "show", BASE + ":" + FIXTURE], timeout=20)
    with TemporaryDirectory() as tmp:
        db = Path(tmp) / "sample.db"
        db.write_bytes(gzip.decompress(data))
        connection = sqlite3.connect(db.as_uri() + "?immutable=1&mode=ro", uri=True)
        try:
            tables = connection.execute(
                "select count(*) from sqlite_schema where type='table' and name!='sqlite_sequence'"
            ).fetchone()[0]
            indices = connection.execute(
                "select count(*) from sqlite_schema where type='index'"
            ).fetchone()[0]
            ok = connection.execute("pragma integrity_check").fetchall() == [("ok",)]
            violations = len(connection.execute("pragma foreign_key_check").fetchall())
        finally:
            connection.close()
        print("fixture", BASE, "tables", tables, "indices", indices,
              "integrity", ok, "foreign key errors", violations)
        if (tables, indices, ok, violations) != (123, 182, True, 0):
            raise SystemExit("Unexpected fixture result")
        schema = Path(tmp) / "schema"
        schema.mkdir()
        subprocess.run(["codex", "--version"], check=True, timeout=15)
        subprocess.run(["codex", "app-server", "generate-json-schema", "--out", str(schema)],
                       check=True, timeout=30)
        for source, expected in {
            "ClientRequest": {"thread/list", "thread/read", "thread/resume", "turn/start",
                              "turn/steer", "turn/interrupt"},
            "ServerRequest": {"item/commandExecution/requestApproval", "item/fileChange/requestApproval"},
        }.items():
            missing = expected - read_methods(schema, source)
            if missing:
                raise SystemExit("Missing schema methods " + str(sorted(missing)))
            print(source, "schema only", sorted(expected))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--legacy", type=Path, required=True)
    probe(parser.parse_args().legacy.resolve(strict=True))
