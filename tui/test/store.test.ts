import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Store from "../dist/store.js";
import { buildItems, noUrutText } from "../dist/txmerge.js";

process.env.CNCLI_TUI_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cncli-tui-test-"));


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
  assert.equal(patched.total, 1000);
  assert.equal(patched.kategori, "Split");
  assert.equal(patched.edited, 1);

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
