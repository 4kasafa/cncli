from contextlib import ExitStack, closing, redirect_stderr, redirect_stdout
from io import BytesIO, StringIO
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

from cncli import cli, lan, store, tui


BASE = "http://user:private@127.0.0.1:8765"
DAY = "2026-01-20"


def row(server_id, sequence, amount, number):
    return {"server_id": server_id, "no_urut": sequence, "no_transaksi": number,
            "tunai": amount, "nontunai": 0, "total": amount,
            "created_at": DAY + "T09:00:00", "bank": "private"}


class SessionLogTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.tui_dir = root / "tui"
        self.tui_dir.mkdir()
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.dict(os.environ, CNCLI_TUI_DIR=str(self.tui_dir)))
        stack.enter_context(patch.object(store, "default_path", return_value=str(root / "cli.db")))
        stack.enter_context(patch.object(cli, "_saved_base", return_value=BASE))
        self.db = stack.enter_context(closing(store.open_db()))

    def cli(self, *argv, code=0):
        out, err = StringIO(), StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            actual = cli.main(argv)
        self.assertEqual(actual, code, (argv, out.getvalue(), err.getvalue()))
        return out.getvalue(), err.getvalue()

    def js(self, source):
        # Exercise the actual JSON store from the CLI compatibility tests.
        root = Path(__file__).resolve().parents[1]
        bun, node = shutil.which("bun"), shutil.which("node")
        if bun:
            command, module = [bun, "--eval"], "./tui/src/store.ts"
        elif node and (root / "tui/dist/store.js").is_file():
            command, module = [node, "--input-type=module", "--eval"], "./tui/dist/store.js"
        else:
            self.skipTest("TUI integration requires Bun or Node with a built tui/dist")
        script = 'import assert from "node:assert/strict"; import fs from "node:fs";\n'
        script += "import * as Store from " + json.dumps(module) + ";\n" + source
        result = subprocess.run([*command, script], cwd=root, capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def tui_sessions(self, ids):
        sessions = [{"id": sid, "status": "closed", "pcs": [], "complete": 1, "count": 0}
                    for sid in ids]
        (self.tui_dir / "sessions.json").write_text(json.dumps(sessions), encoding="utf-8")

    def json_log(self, sid):
        out, err = self.cli("--json", "ses", "--log", sid)
        self.assertEqual(err, "")
        return json.loads(out)

    def check_text_log(self, sid, events):
        out, err = self.cli("ses", "--log", sid)
        self.assertEqual(err, "")
        self.assertEqual(len(out.splitlines()), len(events))
        for line, event in zip(out.splitlines(), events):
            at, name, details = line.split(" ", 2)
            self.assertEqual((at, name, json.loads(details)),
                             (event["at"], event["event"], event["details"]))

    def test_sqlite_migration_and_order(self):
        session_id = store.create_session(self.db, BASE)["id"]
        self.db.execute("DROP TABLE session_log")
        self.db.commit()
        self.assertEqual(self.json_log(session_id), [])  # Reopens the legacy DB.
        self.assertEqual(self.cli("ses", "--log", session_id)[0], "no activity recorded\n")
        details = {"pcs": [{"pc_id": "pc", "pc_name": "PC test \u00e9"}]}
        store.append_session_event(self.db, session_id, "session_opened", details)
        other = store.create_session(self.db, BASE)["id"]
        store.append_session_event(self.db, other, "session_opened", {})
        store.append_session_event(self.db, session_id, "session_closed", {})
        events = self.json_log(session_id)
        self.assertEqual([(e["event"], e["details"]) for e in events],
                         [("session_closed", {}), ("session_opened", details)])
        for event in events:
            self.assertEqual(event.keys(), {"session_id", "at", "event", "details"})
            self.assertEqual(event["session_id"], session_id)
            self.assertRegex(event["at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.check_text_log(session_id, events)

    def test_inserted_batch_edits_and_fills(self):
        sid = store.create_session(self.db, BASE)["id"]
        key = DAY + "|0007"
        self.cli("fix", key, "--tunai", "30", "--nontunai", "2")
        first = row(1, "0001", 50, "a")
        accepted = row(2, "0005", 200, "b")
        rows = [first, row(2, "0002", 999, "a"), accepted,
                row(2, "0005", 888, "b"), row(3, "0007", 777, "c")]
        with patch.object(lan, "fetch_tx", return_value={"ok": True, "rows": rows}):
            self.cli("watch", "--once")
            self.cli("watch", "--once")
        self.cli("fix", "2", "--tunai", "60", "--nontunai", "10")
        self.cli("fix", key, "--tunai", "32", "--nontunai", "7")
        self.cli("fix", key, "--tunai", "-32", "--nontunai", "7", code=1)
        a, b, c, d = self.json_log(sid)
        self.assertEqual([e["event"] for e in (a, b, c, d)],
                         ["fill_edited", "transaction_edited", "transactions_added", "fill_created"])
        self.assertEqual(a["details"], {"pc_id": "pc", "day": DAY, "sequence": 7,
                         "before": {"tunai": 30, "nontunai": 2, "total": 32},
                         "after": {"tunai": 32, "nontunai": 7, "total": 39}})
        self.assertEqual(b["details"], {"pc_id": "pc", "server_id": 2,
                         "before": {"tunai": 200, "nontunai": 0, "total": 200},
                         "after": {"tunai": 60, "nontunai": 10, "total": 70}})
        self.assertEqual(c["details"], {"pc_id": "pc", "transactions": [
            {"server_id": 1, "sequence": "0001", "tunai": 50, "nontunai": 0, "total": 50},
            {"server_id": 2, "sequence": "0005", "tunai": 200, "nontunai": 0, "total": 200},
        ]})
        self.assertEqual(d["details"], {"pc_id": "pc", "day": DAY, "sequence": 7,
                         "tunai": 30, "nontunai": 2, "total": 32})
        self.cli("fix", "99", "--tunai", "3", "--nontunai", "4")
        self.cli("fix", "99", "--tunai", "5", "--nontunai", "6")
        self.assertEqual([e["event"] for e in self.json_log(sid)[:2]], ["fill_edited", "fill_created"])

    def test_failure_episodes_survive_watch_invocations(self):
        def http_failure():
            return HTTPError(BASE, 503, "private", {}, BytesIO(b'{"error":"private body"}'))

        responses = [BytesIO(b'{"ok":false,"error":"private"}'),
                     http_failure(), BytesIO(b'{"rows":[]}'),
                     URLError(TimeoutError("private")), http_failure(), BytesIO(b'{"rows":[]}'),
                     URLError("private"), BytesIO(b'{"rows":[]}'),
                     http_failure(), BytesIO(b'{"rows":[]}')]
        with patch.object(lan.urllib.request, "urlopen", side_effect=responses):
            self.cli("ses", "--new")
            sid = store.list_sessions(self.db)[0]["id"]
            for _ in responses[1:]:
                self.cli("watch", "--once")
        events = self.json_log(sid)[::-1]
        self.assertEqual(events[0]["details"], {"pcs": [{"pc_id": "pc", "pc_name": "pc"}]})
        self.assertEqual([e["event"] for e in events], ["session_opened"] + ["pc_failed", "pc_recovered"] * 4)
        self.assertEqual([e["details"] for e in events[1::2]], [
            {"pc_id": "pc", "status": None, "category": "unhealthy", "error": "PC reports unhealthy"},
            {"pc_id": "pc", "status": None, "category": "timeout", "error": "timeout"},
            {"pc_id": "pc", "status": None, "category": "connection", "error": "connection failed"},
            {"pc_id": "pc", "status": 503, "category": "http", "error": "HTTP 503"},
        ])
        self.assertEqual([e["details"] for e in events[2::2]], [{"pc_id": "pc"}] * 4)

    def test_explicit_lifecycle_and_deletion(self):
        with patch.object(lan, "health", return_value={"ok": True}):
            self.cli("ses", "--new")
        sid = store.list_sessions(self.db)[0]["id"]
        self.cli("ses", "--resume", sid)
        self.cli("ses", "--close", "--session", sid)
        self.cli("ses", "--resume", sid)
        self.assertEqual([e["event"] for e in self.json_log(sid)],
                         ["session_resumed", "session_closed", "session_opened"])
        self.cli("ses", "--delete", sid, code=1)
        self.assertEqual(len(self.json_log(sid)), 3)
        self.cli("ses", "--close", "--session", sid)
        self.cli("ses", "--delete", sid)
        self.assertEqual(store.list_session_events(self.db, sid), [])
        self.assertIn("unknown session", self.cli("ses", "--log", sid, code=1)[1])

    def test_plain_wizard_does_not_log_reattach_as_resume(self):
        with patch.object(store, "open_db", return_value=self.db), \
                patch.object(tui, "_saved_base", return_value=BASE), \
                patch.object(cli, "open_and_watch", return_value=0), redirect_stdout(StringIO()):
            with patch.object(tui, "_read", return_value="y"):
                tui.session_wizard()
            sid = store.list_sessions(self.db)[0]["id"]
            with patch.object(tui, "_read", side_effect=["1", "y"]):
                tui.session_wizard()
            store.close_session(self.db, sid, True)
            with patch.object(tui, "_read", side_effect=["1", "y"]):
                tui.session_wizard()
        self.assertEqual([e["event"] for e in self.json_log(sid)], ["session_resumed", "session_opened"])

    def test_sqlite_prune_preserves_new_sessions_and_removes_expired_logs(self):
        with patch.object(store, "_now", return_value=DAY + "T09:00:00"), \
                patch.object(store, "_today", return_value=DAY):
            first = store.create_session(self.db, BASE)["id"]
            second = store.create_session(self.db, BASE)["id"]
            store.append_session_event(self.db, first, "session_opened", {})
            store.append_session_event(self.db, second, "session_opened", {})
            for _ in range(49):
                newest = store.create_session(self.db, BASE)["id"]
        sessions = store.list_sessions(self.db, 60)
        self.assertEqual(len(sessions), 50)
        self.assertEqual(sessions[0]["id"], newest)
        self.assertIsNone(store.get_session(self.db, first))
        self.assertEqual(store.list_session_events(self.db, first), [])
        self.assertEqual(self.json_log(second)[0]["event"], "session_opened")

    def test_log_failure_does_not_undo_edit(self):
        sid = store.create_session(self.db, BASE)["id"]
        store.upsert_tx(self.db, sid, [row(1, "0001", 50, "a")])
        self.db.execute("CREATE TRIGGER fail_log BEFORE INSERT ON session_log "
                        "BEGIN SELECT RAISE(ABORT, 'private'); END")
        _, err = self.cli("fix", "1", "--tunai", "20", "--nontunai", "10")
        self.assertIn("activity log could not be saved", err)
        self.assertNotIn("private", err)
        self.assertEqual(store.get_tx(self.db, sid, 1)["total"], 30)
        self.assertEqual(self.json_log(sid), [])

    def test_tui_log_lookup_ambiguity_and_conflicting_options(self):
        sid, invalid = "s_123_4", "../outside"
        self.tui_sessions([sid, invalid])
        self.assertEqual(self.json_log(sid), [])
        for missing in ("s_123_5", invalid, "s_123_4\n"):
            self.assertIn("unknown session", self.cli("ses", "--log", missing, code=1)[1])
        for conflict in (("--all",), ("--open",), ("--watch",), ("--new",), ("--close",),
                         ("--resume", sid), ("--delete", sid), ("--interval", "2"), ("--session", sid)):
            self.assertIn("cannot be combined", self.cli("ses", "--log", sid, *conflict, code=2)[1])
        cli_id = store.create_session(self.db, BASE)["id"]
        self.db.execute("UPDATE sessions SET id=? WHERE id=?", (sid, cli_id))
        self.db.commit()
        self.assertIn("ambiguous session", self.cli("ses", "--log", sid, code=1)[1])

    def test_tui_jsonl_skips_malformed_lines_and_keeps_valid_entries(self):
        sid = "s_123_4"
        self.tui_sessions([sid])
        folder = self.tui_dir / "session-logs"
        folder.mkdir()
        file = folder / (sid + ".jsonl")
        first = {"session_id": sid, "at": DAY + "T09:00:00.000Z", "event": "session_opened", "details": {"pcs": []}}
        last = {**first, "at": DAY + "T09:00:01.000Z", "event": "session_closed", "details": {}}
        file.write_bytes(json.dumps(first).encode() + b'\n\xff\n{"details":[]}\n' + json.dumps(last).encode())
        out, warning = self.cli("ses", "--log", sid, "--json")
        self.assertEqual(json.loads(out), [last, first])
        self.assertIn("malformed", warning)
        text, warning = self.cli("ses", "--log", sid)
        self.assertEqual([line.split()[1] for line in text.splitlines()], ["session_closed", "session_opened"])
        self.assertIn("malformed", warning)

    def test_actual_tui_append_after_unterminated_record(self):
        sid = "s_123_4"
        self.tui_sessions([sid])
        folder = self.tui_dir / "session-logs"
        folder.mkdir()
        old = {"session_id": sid, "at": DAY + "T09:00:00.000Z", "event": "session_opened", "details": {"pcs": []}}
        (folder / (sid + ".jsonl")).write_text(json.dumps(old), encoding="utf-8")
        self.js('assert.ok(Store.appendSessionEvent("s_123_4", "session_closed", {}));')
        events = self.json_log(sid)
        self.assertEqual(events[0]["event"], "session_closed")
        self.assertEqual(events[1:], [old])
        self.check_text_log(sid, events)

    def test_tui_log_removal_failure_rolls_back_delete_and_prune(self):
        sid = "s_123_4"
        self.tui_sessions([f"s_123_{n}" for n in range(5, 54)] + [sid])
        log_dir = self.tui_dir / "session-logs"
        log_dir.mkdir()
        event = {"session_id": sid, "at": DAY + "T09:00:00.000Z", "event": "session_closed", "details": {}}
        log = log_dir / (sid + ".jsonl")
        log.write_text(json.dumps(event) + "\n", encoding="utf-8")
        self.js('''
const unlink = fs.unlinkSync;
fs.unlinkSync = (file) => {
  if (String(file).endsWith("s_123_4.jsonl.rollback")) throw new Error("log removal denied");
  unlink(file);
};
try {
  assert.equal(await Store.deleteSession("s_123_4"), false);
  await assert.rejects(Store.createSession([]));
  assert.equal((await Store.listSessions(51)).length, 50);
} finally {
  fs.unlinkSync = unlink;
}
''')
        self.assertEqual(self.json_log(sid), [event])


if __name__ == "__main__":
    unittest.main()
