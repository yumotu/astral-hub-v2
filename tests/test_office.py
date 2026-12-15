import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from uuid import uuid4

from astral import office
from astral.local import Local, RECIPIENT, IntentConflict

PACKS = Path(__file__).resolve().parents[1] / "fixtures/apps"


class OfficeTest(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.host = Local(self.folder)
        self.start = 1797296400

    def catalog(self):
        return self.host.state()["tileCatalog"]

    def call(self, kind, **args):
        return self.host.command(dict(action="app_" + kind, op=uuid4().hex,
                                      revision=self.catalog()["revision"], **args))

    def install(self, app, *grants):
        self.call("install", text=(PACKS / (app + "-v1.json")).read_text())
        for scope in grants:
            self.call("grant", app=app, scope=scope)

    def views(self, app):
        return [v["extension"]["office"] for v in self.catalog()["modules"].values()
                if v.get("extension", {}).get("app") == app]

    def event(self, offset=0, **changes):
        payload = dict(action="app_event_preview", app="calendar", op=uuid4().hex, book="work",
                       revision=self.catalog()["revision"], entry="new", version=0,
                       start=self.start + offset, minutes=30, text="访谈")
        payload.update(changes)
        preview = self.host.command(payload)
        if not preview["proof"]:
            return preview
        return dict(payload, action="app_event_save", proof=preview["proof"])

    def test_empty_mail_and_read_draft_separation(self):
        self.install("mail")
        self.assertEqual(self.views("mail"), [None, None])
        with self.assertRaises(PermissionError):
            self.call("grant", app="mail", scope="mail_draft")
        self.call("grant", app="mail", scope="mail_read")
        self.assertEqual(self.views("mail")[0]["items"], [])
        self.call("mail_receive", app="mail")
        letter = self.views("mail")[0]["items"][0]
        self.assertTrue(letter["unread"])
        self.assertIsNone(letter["draft"])
        key = dict(app="mail", entry=letter["id"], version=1)
        with self.assertRaises(PermissionError):
            self.call("mail_read", **key)
        self.call("grant", app="mail", scope="mail_state")
        self.call("mail_read", **key)
        with self.assertRaises(PermissionError):
            self.call("mail_draft", **key, text="草稿")
        self.call("grant", app="mail", scope="mail_draft")
        with self.assertRaises(IntentConflict):
            self.call("mail_draft", **key, text="旧版")
        key["version"] = 2
        self.call("mail_draft", **key, text="草稿")
        self.host = Local(self.folder)
        a, b = self.views("mail")
        self.assertEqual(a, b)
        self.assertEqual(a["items"][0]["draft"], "草稿")
        self.assertFalse(a["items"][0]["unread"])
        with self.assertRaises(ValueError):
            self.call("mail_send", **key)
        self.call("revoke", app="mail", scope="mail_read")
        self.assertEqual(self.views("mail"), [None, None])
        self.assertNotIn(letter["subject"], json.dumps(self.catalog(), ensure_ascii=False))
        self.assertEqual(self.catalog()["apps"][0]["grants"], [])

    def test_conflict_and_concurrent_confirmation(self):
        self.install("calendar", "work_read", "work_write")
        pending = self.event()
        other = self.event(60)
        self.assertEqual(self.views("calendar")[0]["books"][0]["items"], [])
        second = Local(self.folder)
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(lambda host: host.command(pending), [self.host, second] * 4))
        self.assertEqual(len(results), 8)
        self.assertEqual(len(self.views("calendar")[0]["books"][0]["items"]), 1)
        with self.assertRaises(IntentConflict):
            self.host.command(other)
        self.assertIsNone(self.event(900)["proof"])
        self.assertIsNone(self.event(-900)["proof"])
        self.host.command(self.event(1800))
        self.assertEqual(len(self.views("calendar")[0]["books"][0]["items"]), 2)

    def test_reschedule_cannot_replace_a_newer_version(self):
        self.install("calendar", "work_read", "work_write")
        first = self.event()
        self.host.command(first)
        item = self.views("calendar")[0]["books"][0]["items"][0]
        key = dict(entry=item["id"], version=1)
        old = self.event(3600, **key)
        latest = self.event(7200, **key)
        with self.assertRaises(IntentConflict):
            self.host.command(dict(latest, text="篡改预览"))
        self.host.command(latest)
        with self.assertRaises(IntentConflict):
            self.host.command(old)
        self.host.command(first)
        self.host = Local(self.folder)
        updated = self.views("calendar")[0]["books"][0]["items"]
        self.assertEqual(updated, [dict(item, start=self.start + 7200, version=2)])

    def test_independent_calendars_and_scope_expiry(self):
        self.install("calendar", "personal_read")
        with self.assertRaises(PermissionError):
            self.event(book="personal")
        self.call("grant", app="calendar", scope="personal_write")
        self.host.command(self.event(book="personal"))
        with self.assertRaises(PermissionError):
            self.event()
        self.call("grant", app="calendar", scope="work_read")
        self.call("grant", app="calendar", scope="work_write")
        self.host.command(self.event())
        cmd = self.event(3600)
        self.call("revoke", app="calendar", scope="work_read")
        with self.assertRaises(IntentConflict):
            self.host.command(cmd)
        books = self.views("calendar")[0]["books"]
        self.assertEqual([b["id"] for b in books], ["personal"])
        self.assertNotIn("work_write", self.catalog()["apps"][0]["grants"])

    def test_stop_uninstall_and_other_owner(self):
        self.install("mail", "mail_read")
        self.call("mail_receive", app="mail")
        self.install("calendar", "work_read", "work_write")
        self.call("disable", app="calendar")
        self.assertEqual(self.views("calendar"), [None, None])
        with self.assertRaises(PermissionError):
            self.event()
        with self.assertRaises(PermissionError):
            self.call("mail_receive", app="calendar")
        self.assertEqual(len(self.views("mail")[0]["items"]), 1)
        self.call("remove", app="mail")
        self.assertEqual(self.views("mail"), [])
        self.install("mail")
        self.assertEqual(self.views("mail"), [None, None])
        with self.host.store._transaction() as db:
            other = db.execute("SELECT chat_id FROM main_chats WHERE account=?",
                               (RECIPIENT.account,)).fetchone()[0]
            self.assertEqual(office.snapshot(db, other, "mail", ["mail_read"])["items"], [])

    def test_one_app_unavailable_does_not_hide_other_authorized_data(self):
        self.install("mail", "mail_read")
        self.install("calendar", "work_read")
        source = office.snapshot

        def offline(db, chat, app, grants):
            if app == "calendar":
                raise RuntimeError
            return source(db, chat, app, grants)

        with patch.object(office, "snapshot", offline):
            self.assertEqual(self.views("mail")[0]["items"], [])
            self.assertEqual(self.views("calendar"), [None, None])
            self.assertIn("tasks", self.catalog()["modules"])
