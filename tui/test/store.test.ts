import test, { after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fetchTx } from "../dist/lan.js";
import * as Store from "../dist/store.js";
import { buildItems, noUrutText } from "../dist/txmerge.js";

const originalTuiDir = process.env.CNCLI_TUI_DIR;
const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cncli-tui-test-"));
process.env.CNCLI_TUI_DIR = storeDir;
after(() => {
  fs.rmSync(storeDir, { recursive: true, force: true });
  if (originalTuiDir === undefined) delete process.env.CNCLI_TUI_DIR;
  else process.env.CNCLI_TUI_DIR = originalTuiDir;
});


const tx = (id: number, opts: Record<string, unknown> = {}) => ({
  server_id: id,
  no_transaksi: "T" + id,
  no_urut: String(id),
  total: 1000,
  tunai: 1000,
  nontunai: 0,
  bank: "",
  kategori: "Tunai",
  created_at: "2026-07-10T08:0" + id + ":00",
  ...opts,
});

test("store roundtrip: sesi, upsert tx dedupe, patchTx, fills, hapus", async () => {
  const s = await Store.createSession([{ id: "c1", name: "kasir 1", base: "http://127.0.0.1:8765" }]);
  assert.ok(s.id.startsWith("s_"));

  const up1 = await Store.upsertTx(s.id, "c1", [tx(1), tx(2)]);
  assert.equal(up1.added, 2);
  const up2 = await Store.upsertTx(s.id, "c1", [tx(2), tx(3)]);
  assert.equal(up2.added, 1);

  const fill = await Store.upsertFill(s.id, "c1", "2026-07-10", 4, 500, 0);
  assert.ok(fill);
  const up3 = await Store.upsertTx(s.id, "c1", [tx(4, { no_urut: "4" })]);
  assert.equal(up3.added, 1);

  const patched = await Store.patchTx(s.id, Store.tid("c1", 1), 700, 300);
  assert.ok(patched);
  assert.deepEqual(patched.before, { tunai: 1000, nontunai: 0, total: 1000 });
  assert.equal(patched.after.total, 1000);
  assert.equal(patched.after.kategori, "Split");
  assert.equal(patched.after.edited, 1);

  const rows = await Store.listTx(s.id);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].server_id, 4);

  const fills = await Store.getFills(s.id);
  assert.equal(Object.keys(fills).length, 0);

  assert.equal(await Store.deleteSession(s.id), false);
  await Store.closeSession(s.id, true);
  assert.equal(await Store.deleteSession(s.id), true);
  assert.equal((await Store.listSessions(10)).length, 0);
  assert.equal((await Store.listTx(s.id)).length, 0);
});

test("session-owned fill is replaced by a real transaction from another PC and date", async () => {
  const s = await Store.createSession([
    { id: "c1", name: "PC 1", base: "http://127.0.0.1:8765" },
    { id: "c2", name: "PC 2", base: "http://127.0.0.1:8766" },
  ]);
  await Store.upsertTx(s.id, "c1", [tx(1, { no_urut: "0023", created_at: "2026-07-10T08:00:00" })]);
  await Store.upsertTx(s.id, "c2", [tx(1, { no_urut: "0025", created_at: "2026-07-11T08:00:00", total: 2000, tunai: 2000 })]);
  let rows = await Store.listTx(s.id);
  let fills = await Store.getFills(s.id);
  let items = buildItems(rows, fills);
  assert.deepEqual(items.filter((i) => i.t === "hilang").map(noUrutText), ["0024"]);

  assert.ok(await Store.upsertFill(s.id, "", "", 24, 300, 200));
  const persisted = JSON.parse(fs.readFileSync(path.join(process.env.CNCLI_TUI_DIR!, "fills.json"), "utf8"));
  assert.equal(persisted[s.id + "|"]["||24"].day, "");
  fills = await Store.getFills(s.id);
  items = buildItems(rows, fills);
  assert.deepEqual(Object.keys(fills), ["||24"]);
  assert.equal(fills["||24"].pc_id, "");
  assert.equal(fills["||24"].pc_name, "");
  assert.equal(items.filter((i) => i.t === "hilang").length, 0);
  assert.equal(items.filter((i) => i.t === "tx" && i.fill).length, 1);
  assert.equal(rows.reduce((sum, r) => sum + r.total, 0) + Object.values(fills).reduce((sum, f) => sum + f.total, 0), 3500);

  const late = tx(2, { no_urut: "0024", created_at: "2026-07-12T08:00:00", total: 700, tunai: 250, nontunai: 450 });
  assert.equal((await Store.upsertTx(s.id, "c2", [late])).added, 1);
  rows = await Store.listTx(s.id);
  fills = await Store.getFills(s.id);
  items = buildItems(rows, fills);
  assert.deepEqual(Object.keys(fills), []);
  assert.equal(items.filter((i) => i.t === "hilang" || (i.t === "tx" && i.fill)).length, 0);
  assert.deepEqual(rows.map((r) => [r.no_urut, r.pc_id, r.pc_name]).sort(), [
    ["0023", "c1", "PC 1"], ["0024", "c2", "PC 2"], ["0025", "c2", "PC 2"],
  ]);
  assert.equal(rows.reduce((sum, r) => sum + r.total, 0) + Object.values(fills).reduce((sum, f) => sum + f.total, 0), 3700);
  assert.equal(await Store.upsertFill(s.id, "", "", 24, 300, 200), null);
  assert.deepEqual(await Store.getFills(s.id), {});
});

test("legacy fills normalize once with deterministic ties and are removed across session buckets", async () => {
  const s = await Store.createSession([
    { id: "a", name: "A", base: "http://127.0.0.1:8765" },
    { id: "b", name: "B", base: "http://127.0.0.1:8766" },
  ]);
  const other = await Store.createSession([{ id: "a", base: "http://127.0.0.1:8765" }]);
  const file = path.join(process.env.CNCLI_TUI_DIR!, "fills.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  const fill = (n: unknown, total: number, filled_at: string, day = "2026-07-10") => ({
    day, n, tunai: total, nontunai: 0, total, kategori: "Tunai", edited: 1, manual: 1, filled_at,
  });
  const old = "2026-07-10T08:00:00.000Z";
  const recent = "2026-07-11T08:00:00.000Z";
  saved[s.id + "|a"] = {
    "a|2026-07-10|24": fill(24, 100, old),
    "a|2026-07-10|25": fill(25, 111, recent),
    "a|2026-07-11|25": fill(25, 222, recent, "2026-07-11"),
    "a|2026-07-10|26": fill(26, 333, recent),
    "a|invalid|0": fill(0, 9999, recent),
    "a|invalid|fraction": fill(1.5, 9999, recent),
    "a|invalid|text": fill("24x", 9999, recent),
  };
  saved[s.id + "|b"] = {
    "b|2026-07-11|24": fill(24, 500, recent, "2026-07-11"),
    "b|2026-07-11|25": fill(25, 444, recent, "2026-07-11"),
  };
  saved[s.id + "|"] = { "||24": fill(24, 900, old, ""), "||26": fill(26, 888, recent, "") };
  saved[other.id + "|a"] = { "a|2026-07-10|24": fill(24, 777, recent) };
  fs.writeFileSync(file, JSON.stringify(saved));

  let fills = await Store.getFills(s.id);
  assert.deepEqual(Object.keys(fills).sort(), ["||24", "||25", "||26"]);
  assert.equal(fills["||24"].total, 500);
  assert.equal(fills["||25"].total, 111);
  assert.equal(fills["||26"].total, 888);
  assert.equal(Object.values(fills).reduce((sum, f) => sum + f.total, 0), 1499);

  await Store.upsertTx(s.id, "b", [tx(1, { no_urut: "0024", created_at: "2026-07-12T08:00:00" })]);
  fills = await Store.getFills(s.id);
  assert.deepEqual(Object.keys(fills).sort(), ["||25", "||26"]);
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(after[s.id + "|"]["||24"], undefined);
  assert.equal(after[s.id + "|a"]["a|2026-07-10|24"], undefined);
  assert.equal(after[s.id + "|b"]["b|2026-07-11|24"], undefined);
  assert.equal(after[other.id + "|a"]["a|2026-07-10|24"].total, 777);
});

test("persisted legacy fills never add to an already stored real transaction", async () => {
  const s = await Store.createSession([{ id: "a", base: "http://127.0.0.1:8765" }]);
  await Store.upsertTx(s.id, "a", [tx(1, { no_urut: "0024" })]);
  const file = path.join(process.env.CNCLI_TUI_DIR!, "fills.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  saved[s.id + "|b"] = { "b|2026-07-10|24": { day: "2026-07-10", n: 24, total: 500, filled_at: "2026-07-10T08:00:00Z" } };
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.deepEqual(await Store.getFills(s.id), {});
});

test("invalid transaction and fill numbers do not consume a valid fill", async () => {
  const s = await Store.createSession([{ id: "a", base: "http://127.0.0.1:8765" }]);
  assert.equal(await Store.upsertFill(s.id, "", "", 0, 500, 0), null);
  assert.equal(await Store.upsertFill(s.id, "", "", 24.5, 500, 0), null);
  assert.ok(await Store.upsertFill(s.id, "", "", 24, 500, 0));
  await Store.upsertTx(s.id, "a", [tx(1, { no_urut: "24x" })]);
  assert.equal((await Store.getFills(s.id))["||24"].total, 500);
});

test("creds roundtrip", () => {
  Store.saveCreds("a@b.c", "rahasia");
  const c = Store.loadCreds();
  assert.equal(c?.email, "a@b.c");
  assert.equal(c?.password, "rahasia");
  Store.clearCreds();
  assert.equal(Store.loadCreds(), null);
});

function isolateStore(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cncli-tui-log-"));
  process.env.CNCLI_TUI_DIR = dir;
  t.after(() => {
    process.env.CNCLI_TUI_DIR = storeDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const logPath = (dir: string, id: string) => path.join(dir, "session-logs", id + ".jsonl");
const testPc = { id: "a", name: "Register A", base: "http://127.0.0.1:8765" };

test("activity JSONL round trips, skips bad lines and appends after an unterminated line", async (t) => {
  const dir = isolateStore(t);
  const { id } = await Store.createSession([testPc]);
  assert.deepEqual(Store.listSessionEvents(id), { events: [], warning: false });
  assert.equal(Store.appendSessionEvent("../outside", "session_closed", {}), false);
  assert.equal(Store.appendSessionEvent(id + "\n", "session_closed", {}), false);
  const details = { pcs: [{ pc_id: testPc.id, pc_name: "É".repeat(40_000) }] };
  assert.ok(Store.appendSessionEvent(id, "session_opened", details));
  const file = logPath(dir, id);
  const first = fs.readFileSync(file);
  // A complete record lacking its terminator must survive the next append.
  fs.truncateSync(file, first.length - 1);
  assert.ok(Store.appendSessionEvent(id, "session_resumed", {}));
  const before = Store.listSessionEvents(id);
  assert.equal(before.warning, false);
  assert.deepEqual(before.events[1].details, details);
  fs.appendFileSync(file, Buffer.from([0xff, 10]));
  fs.appendFileSync(file, '{"unfinished":');
  assert.ok(Store.appendSessionEvent(id, "session_closed", {}));
  const { events, warning } = Store.listSessionEvents(id);
  assert.equal(warning, true);
  assert.deepEqual(events.map(({ event }) => event), ["session_closed", "session_resumed", "session_opened"]);
  assert.deepEqual(events.slice(1), before.events);
  for (const e of events) {
    assert.deepEqual(Object.keys(e).sort(), ["at", "details", "event", "session_id"]);
    assert.equal(e.session_id, id);
    assert.match(e.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  }
});

test("activity reader keeps complete records when a later chunk cannot be read", async (t) => {
  isolateStore(t);
  const { id } = await Store.createSession([]);
  assert.ok(Store.appendSessionEvent(id, "session_opened", { pcs: [] }));
  const [opened] = Store.listSessionEvents(id).events;
  assert.ok(Store.appendSessionEvent(id, "transactions_added", { transactionData: "x".repeat(70_000) }));
  const realRead = fs.readSync;
  let reads = 0;
  t.mock.method(fs, "readSync", (...args: Parameters<typeof fs.readSync>) => {
    if (++reads === 2) throw new Error("read failed");
    return realRead(...args);
  });
  assert.deepEqual(Store.listSessionEvents(id), { events: [opened], warning: true });
});

test("reattaching repairs both sides of a log/PC-marker crash", async (t) => {
  isolateStore(t);
  const { id } = await Store.createSession([testPc, { ...testPc, id: "b" }]);
  await Store.patchPc(id, "b", { failure_logged: true });
  for (const pc_id of ["a", "b"]) {
    assert.ok(Store.appendSessionEvent(id, "pc_failed", { pc_id, status: 503, category: "http", error: "HTTP 503" }));
  }
  assert.ok(Store.appendSessionEvent(id, "pc_recovered", { pc_id: "b" }));
  assert.ok(Store.appendSessionEvent(id, "session_closed", {}));
  assert.ok(await Store.reconcileSessionFailures((await Store.getSession(id))!));
  assert.deepEqual((await Store.getSession(id))?.pcs.map((p) => p.failure_logged), [true, false]);
  assert.ok(Store.appendSessionEvent(id, "pc_recovered", { pc_id: "a" }));
  assert.ok(await Store.reconcileSessionFailures((await Store.getSession(id))!));
  assert.deepEqual((await Store.getSession(id))?.pcs.map((p) => p.failure_logged), [false, false]);
  assert.deepEqual(Store.listSessionEvents(id).events.map((e) => e.event),
    ["pc_recovered", "session_closed", "pc_recovered", "pc_failed", "pc_failed"]);
});

test("fetchTx distinguishes HTTP status, timeout and connection without exposing raw errors", async (t) => {
  const responses = [
    new Response('{"error":"private body"}', { status: 503 }),
    new DOMException("private diagnostic", "TimeoutError"),
    new TypeError("private URL"),
  ];
  t.mock.method(globalThis, "fetch", async () => {
    const result = responses.shift();
    if (result instanceof Response) return result;
    throw result;
  });
  for (const [status, category, error] of [[503, "http", "HTTP 503"],
    [null, "timeout", "timeout"], [null, "connection", "connection failed"]]) {
    assert.deepEqual(await fetchTx(testPc.base, 0), { ok: false, rows: [], status, category, error });
  }
});

async function loggedSession() {
  const s = await Store.createSession([testPc]);
  await Store.upsertTx(s.id, testPc.id, [tx(1)]);
  await Store.upsertFill(s.id, "", "", 2, 40, 10);
  const closed = await Store.closeSession(s.id, true);
  assert.ok(closed);
  assert.ok(Store.appendSessionEvent(s.id, "session_closed", {}));
  return closed;
}

test("delete and prune remove session data and logs without touching other sessions", async (t) => {
  const dir = isolateStore(t);
  const doomed = await loggedSession();
  const retained = await loggedSession();
  assert.ok(await Store.deleteSession(doomed.id));
  assert.equal(fs.existsSync(logPath(dir, doomed.id)), false);
  assert.deepEqual(await Store.listTx(doomed.id), []);
  assert.deepEqual(await Store.getFills(doomed.id), {});
  const last = await loggedSession();
  const sessions = path.join(dir, "sessions.json");
  const fillers = Array.from({ length: 48 }, (_, i) => ({ ...last, id: `s_0_${i}` }));
  fs.writeFileSync(sessions, JSON.stringify([last, ...fillers, retained]));
  const newest = await Store.createSession([]);
  assert.equal((await Store.listSessions(51)).length, 50);
  assert.equal((await Store.listSessions(1))[0].id, newest.id);
  assert.equal(await Store.getSession(retained.id), null);
  assert.equal(fs.existsSync(logPath(dir, retained.id)), false);
  assert.deepEqual(await Store.listTx(retained.id), []);
  assert.deepEqual(await Store.getFills(retained.id), {});
  assert.equal((await Store.listTx(last.id))[0].total, 1000);
  assert.equal((await Store.getFills(last.id))["||2"].total, 50);
  assert.equal(Store.listSessionEvents(last.id).events[0].event, "session_closed");
});

test("failed staging, replacement, or log removal rolls back all session files", async (t) => {
  const dir = isolateStore(t);
  const old = await loggedSession();
  const file = logPath(dir, old.id);
  const sessions = path.join(dir, "sessions.json");
  const files = [sessions, path.join(dir, "tx.json"), path.join(dir, "fills.json"), file];
  const snapshot = () => files.map((p) => fs.readFileSync(p));
  const before = snapshot();
  const rename = fs.renameSync;
  const staging = t.mock.method(fs, "renameSync", (src, dst) => {
    if (src === file) throw new Error("cannot stage activity");
    rename(src, dst);
  });
  assert.equal(await Store.deleteSession(old.id), false);
  assert.deepEqual(snapshot(), before);
  staging.mock.restore();
  const replacement = t.mock.method(fs, "renameSync", (src, dst) => {
    if (src === files[2] + ".tmp") throw new Error("cannot replace fills");
    rename(src, dst);
  });
  assert.equal(await Store.deleteSession(old.id), false);
  assert.deepEqual(snapshot(), before);
  replacement.mock.restore();

  const fillers = Array.from({ length: 49 }, (_, i) => ({ ...old, id: `s_0_${i}` }));
  fs.writeFileSync(sessions, JSON.stringify([...fillers, old]));
  const beforePrune = snapshot();
  const unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", (p) => {
    if (String(p).startsWith(file)) throw new Error("cannot remove activity");
    unlink(p);
  });
  assert.equal(await Store.deleteSession(old.id), false);
  await assert.rejects(Store.createSession([]), /Failed to save new session/);
  assert.deepEqual(snapshot(), beforePrune);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test("failed prune restores logs already removed, and failed restore retains the original", async (t) => {
  const dir = isolateStore(t);
  const old = await loggedSession();
  const older = { ...old, id: "s_0_100" };
  const file = logPath(dir, old.id), earlier = logPath(dir, older.id);
  const sessions = path.join(dir, "sessions.json");
  const fillers = Array.from({ length: 49 }, (_, i) => ({ ...old, id: `s_0_${i}` }));
  const originalSessions = JSON.stringify([...fillers, old, older]);
  fs.writeFileSync(sessions, originalSessions);
  assert.ok(Store.appendSessionEvent(older.id, "session_closed", {}));
  const originalLog = fs.readFileSync(file, "utf8");
  const earlierLog = fs.readFileSync(earlier, "utf8");
  const unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", (p) => {
    if (String(p).startsWith(earlier)) throw new Error("cannot remove older log");
    unlink(p);
  });
  await assert.rejects(Store.createSession([]), /Failed to save new session/);
  assert.equal(fs.readFileSync(sessions, "utf8"), originalSessions);
  assert.equal(fs.readFileSync(file, "utf8"), originalLog);
  assert.equal(fs.readFileSync(earlier, "utf8"), earlierLog);

  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst === earlier) throw new Error("cannot restore older log");
    rename(src, dst);
  });
  assert.equal(await Store.deleteSession(older.id), false);
  assert.equal(fs.readFileSync(sessions, "utf8"), originalSessions);
  const staged = fs.readdirSync(path.dirname(earlier)).find((name) => name.startsWith(path.basename(earlier) + "."));
  assert.ok(staged);
  assert.equal(fs.readFileSync(path.join(path.dirname(earlier), staged), "utf8"), earlierLog);
});
