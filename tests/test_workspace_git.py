import json
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from astral.file_lab import SAMPLE
from astral.local import IntentConflict, Local
from astral import workspace_git as git

MAC = "mac_notes"


class GitTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.now = 100
        self.app = self.open()
        self.root = self.app.git.root / "reading"
        self.files = self.app.files.root / MAC
        self.base = self.view()["head"]

    def open(self):
        return Local(self.path, git_lab_enabled=True, clock=lambda: self.now)

    def view(self, space=MAC):
        return self.app.git.view(space)

    def cmd(self, name, r):
        return dict(action="git_"+name, op=uuid4().hex, space=MAC, request=r["id"], proof=r["proof"])

    def preview(self, *names):
        snap = self.view()
        return dict(action="git_preview", op=uuid4().hex, space=MAC, revision=snap["revision"],
                    base=snap["base"], text=json.dumps(dict(names=names, message="合成提交")))

    def approve(self, *names):
        self.app.command(self.preview(*names))
        r = self.view()["requests"][0]
        self.app.command(self.cmd("approve", r))
        return self.cmd("commit", r)

    def test_only_approved_files_and_concurrent_duplicate(self):
        cmd = self.approve(SAMPLE)
        other = self.open()
        with patch.object(git, "publish", wraps=git.publish) as publish:
            with ThreadPoolExecutor(max_workers=6) as pool:
                results = list(pool.map(lambda i: (self.app, other)[i % 2].command(cmd), range(6)))
            self.assertEqual(results, [dict(target=cmd["request"])] * 6)
            publish.assert_called_once()
        snap = self.view()
        self.assertEqual(snap["changes"], [dict(name="待办.txt", mode="create")])
        self.assertEqual(snap["head"], snap["requests"][0]["commit"])
        self.assertEqual(git.oid(self.root, "rev-parse", "main^"), self.base)
        self.assertEqual(git.git(self.root, "show", "main:"+SAMPLE), (self.files/SAMPLE).read_bytes())
        self.assertFalse((self.root/"index").exists())
        with self.assertRaises(IntentConflict):
            self.app.command(dict(cmd, op=uuid4().hex))

    def test_b08_other_workspace_and_stale_head(self):
        review = self.app.files.root / "mac_review"
        (review / "未提交.md").write_text("我的草稿")
        old = self.approve(SAMPLE)
        original = self.view("mac_review")["head"]
        other = self.view("windows_notes")["head"]
        self.app.command(self.approve("待办.txt"))
        winner = self.view()["head"]
        with self.assertRaises(IntentConflict):
            self.app.command(old)
        self.assertEqual(self.view()["head"], winner)
        self.assertEqual(self.view()["requests"][1]["state"], "conflict")
        self.assertEqual(self.view("mac_review")["head"], original)
        self.assertEqual(self.view("windows_notes")["head"], other)
        self.assertEqual((review / "未提交.md").read_text(), "我的草稿")

    def test_stale_file_and_atomic_ref_competition(self):
        cmd = self.approve(SAMPLE)
        (self.files / SAMPLE).write_text("别人改了")
        with self.assertRaises(IntentConflict):
            self.app.command(cmd)
        self.assertEqual(self.view()["head"], self.base)
        cmd = self.approve(SAMPLE)
        winner = git.make_commit(self.root, {}, {}, "竞争提交", self.base)
        original = git.publish

        def race(repo, r, commit):
            git.git(repo, "update-ref", git.branch(MAC), winner, self.base)
            original(repo, r, commit)

        with patch.object(git, "publish", race):
            self.app.command(cmd)
        self.assertEqual(self.view()["head"], winner)
        self.assertEqual(self.view()["requests"][0]["state"], "conflict")
        self.assertEqual(git.oid(self.root, "for-each-ref", "refs/astral/receipts"), "")

    def test_after_ref_before_db_receipt(self):
        cmd = self.approve(SAMPLE, "待办.txt")
        original = git.publish

        def lost(*args):
            original(*args)
            raise RuntimeError("receipt lost")

        with patch.object(git, "publish", lost), self.assertRaises(RuntimeError):
            self.app.command(cmd)
        self.app = self.open()
        self.app.command(cmd)
        result = self.view()
        self.assertEqual(result["changes"], [])
        self.assertEqual(result["requests"][0]["commit"], result["head"])
        self.assertEqual(git.oid(self.root, "rev-list", "--count", "main"), "2")

    def test_interruption_before_ref_never_replays(self):
        cmd = self.approve(SAMPLE)
        with patch.object(self.app.git, "_execute", side_effect=ConnectionError):
            with self.assertRaises(ConnectionError):
                self.app.command(cmd)
        self.app = self.open()
        self.app.command(cmd)
        self.assertEqual(self.view()["requests"][0]["state"], "unknown")
        self.assertEqual(self.view()["head"], self.base)

    def test_default_off_wrong_scope_and_expiration(self):
        with self.assertRaises(PermissionError):
            Local(self.path).command(self.preview(SAMPLE))
        with self.assertRaises(IntentConflict):
            self.app.command(self.preview("未登记.txt"))
        self.app.command(self.preview(SAMPLE))
        r = self.view()["requests"][0]
        with self.assertRaises(IntentConflict):
            self.app.command(self.cmd("commit", r))
        with self.assertRaises(PermissionError):
            self.app.command(dict(self.cmd("approve", r), space="windows_notes"))
        self.now += 300
        with self.assertRaises(IntentConflict):
            self.app.command(self.cmd("approve", r))
        self.now -= 300
        self.assertEqual(self.view()["requests"][0]["state"], "expired")

    def test_revoke_regrant_and_delete(self):
        cmd = self.approve(SAMPLE)
        for revision, mode in enumerate(("revoke", "grant"), 1):
            self.app.command(dict(action="file_access", op=uuid4().hex, space=MAC,
                                  revision=revision, mode=mode))
            if revision == 1:
                self.assertEqual(self.view()["requests"], [])
        with self.assertRaises(IntentConflict):
            self.app.command(cmd)
        (self.files/SAMPLE).unlink()
        self.app.command(self.approve(SAMPLE))
        self.assertEqual(git.oid(self.root, "ls-tree", "main"), "")

    def test_git_timeout_does_not_publish_or_replay(self):
        cmd = self.approve(SAMPLE)
        run = git.subprocess.run

        def slow(args, **kwargs):
            if "update-ref" in args:
                raise git.subprocess.TimeoutExpired(args, 5)
            return run(args, **kwargs)

        with patch.object(git.subprocess, "run", slow):
            self.app.command(cmd)
        self.app.command(cmd)
        result = self.view()
        self.assertEqual(result["requests"][0]["state"], "unknown")
        self.assertEqual(result["head"], self.base)

    def test_b08_two_work_trees_have_unchanged_indexes_and_drafts(self):
        # Exercise two real Git work trees with separate private indexes. Both
        # are disposable file-lab directories, never the developer checkout.
        work = {"main": self.files, "review": self.app.files.root / "mac_review"}
        def command(branch, *args):
            index = self.path / (branch + ".index")
            return subprocess.check_output(
                ["git", "--git-dir", str(self.root), "--work-tree", str(work[branch]), *args],
                cwd=work[branch], env=dict(git.ENV, GIT_INDEX_FILE=str(index)))

        for branch in work:
            command(branch, "read-tree", branch)
        draft = work["review"] / "review.md"
        draft.write_text("原有的暂存内容")
        command("review", "add", "--", draft.name)
        draft.write_text("尚未提交的新修改")
        def snapshot(branch):
            return (command(branch, "diff", "--no-ext-diff", "--binary"),
                    command(branch, "ls-files", "--stage", "-z"),
                    command(branch, "ls-files", "--others", "-z"),
                    {p.name: p.read_bytes() for p in work[branch].iterdir() if p.is_file()})
        before = {b: snapshot(b) for b in work}
        self.assertTrue(all(v[0] for v in before.values()))
        old = self.approve(SAMPLE)
        self.app.command(self.approve("待办.txt"))
        refs = git.git(self.root, "show-ref")
        with self.assertRaises(IntentConflict):
            self.app.command(old)
        self.assertEqual(git.git(self.root, "show-ref"), refs)
        self.assertEqual(before, {b: snapshot(b) for b in work})
        self.assertEqual(self.view()["requests"][1]["state"], "conflict")
