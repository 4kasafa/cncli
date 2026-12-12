import test from "node:test";
import assert from "node:assert/strict";
import { buildItems, noUrutText, txKind, txTime } from "../dist/txmerge.js";

const row = (id: number, no_urut: string, created_at: string, extra: Record<string, unknown> = {}) => ({
  server_id: id,
  no_transaksi: "T" + id,
  no_urut,
  total: 1000,
  tunai: 1000,
  nontunai: 0,
  bank: "",
  kategori: "Tunai",
  created_at,
  pc_id: "c1",
  pc_name: "kasir 1",
  ...extra,
});

test("gap chain: baris HILANG + fill manual duduk tepat di bawah tx penggantinya", () => {
  const rows = [
    row(1, "1", "2026-07-10T08:00:00"),
    row(2, "2", "2026-07-10T08:05:00"),
    row(3, "5", "2026-07-10T08:20:00"),
  ];
  const fills = {
    "||3": {
      day: "",
      n: 3,
      tunai: 500,
      nontunai: 0,
      total: 500,
      kategori: "Tunai",
      edited: 1,
      manual: 1,
      filled_at: "2026-07-10T08:10:00",
    },
  };
  const items = buildItems(rows as never[], fills as never);
  const hilang = items.filter((i) => i.t === "hilang");
  assert.equal(hilang.length, 1);
  assert.equal(hilang[0].t === "hilang" ? hilang[0].n : 0, 4);
  const fillTx = items.filter((i) => i.t === "tx" && (i as { fill?: string }).fill);
  assert.equal(fillTx.length, 1);
  assert.equal(fillTx[0].t === "tx" ? fillTx[0].r.total : 0, 500);
  const seqs = items.slice(0, 4).map((i) => i.seq);
  assert.deepEqual(seqs, [5, 4, 3, 2]);
});

test("txKind: CASH/NONCASH/SPLIT/- dari nominal", () => {
  assert.equal(txKind(1000, 0), "CASH");
  assert.equal(txKind(0, 500), "NONCASH");
  assert.equal(txKind(1000, 500), "SPLIT");
  assert.equal(txKind(0, 0), "-");
});

test("txTime: HH:MM:SS dari dua format, fallback tanggal saja", () => {
  assert.equal(txTime("2026-07-10 08:05:09"), "08:05:09");
  assert.equal(txTime("2026-07-10T08:05:09"), "08:05:09");
  assert.equal(txTime("2026-07-10"), "--:--:--");
  assert.equal(txTime(""), "--:--:--");
});

test("noUrutText: leading zero tetap, gap dan fill ikut lebar", () => {
  const rows = [
    row(1, "001519", "2026-07-10T08:00:00"),
    row(2, "001522", "2026-07-10T08:20:00"),
  ];
  const items = buildItems(rows as never[], {});
  const txs = items.filter((i) => i.t === "tx" && !i.fill);
  const first = txs.find((i) => i.t === "tx" && i.r.no_urut === "001519");
  const second = txs.find((i) => i.t === "tx" && i.r.no_urut === "001522");
  assert.ok(first && second);
  assert.equal(noUrutText(first), "001519");
  assert.equal(noUrutText(second), "001522");
  const hilang = items.filter((i) => i.t === "hilang").map(noUrutText).sort();
  assert.deepEqual(hilang, ["001520", "001521"]);

  const fills = {
    "||1520": {
      day: "",
      n: 1520,
      tunai: 500,
      nontunai: 0,
      total: 500,
      kategori: "Tunai",
      edited: 1,
      manual: 1,
      filled_at: "2026-07-10T08:10:00",
    },
  };
  const withFill = buildItems(rows as never[], fills as never);
  const fill = withFill.find((i) => i.t === "tx" && i.fill);
  assert.ok(fill);
  assert.equal(noUrutText(fill), "001520");
});

test("noUrutText: no_urut kosong tampil dash", () => {
  const items = buildItems([row(1, "", "2026-07-10T08:00:00")] as never[], {});
  assert.equal(noUrutText(items[0]), "-");
});

test("sequence is shared across PCs and duplicate real numbers remain visible", () => {
  const rows = [
    row(1, "1", "2026-07-10T08:00:00", { pc_id: "a", pc_name: "A" }),
    row(1, "1", "2026-07-10T08:00:00", { pc_id: "b", pc_name: "B" }),
    row(2, "3", "2026-07-10T08:10:00", { pc_id: "a", pc_name: "A" }),
    row(2, "2", "2026-07-10T08:12:00", { pc_id: "b", pc_name: "B" }),
  ];
  const items = buildItems(rows as never[], {});
  assert.equal(items.filter((i) => i.t === "hilang").length, 0);
  assert.equal(items.filter((i) => i.t === "tx").length, 4);
});

test("cross-PC, cross-date gaps and fills disappear when the real number arrives", () => {
  const rows = [
    row(1, "0023", "2026-07-10T08:00:00", { pc_id: "c1", pc_name: "PC 1" }),
    row(1, "0025", "2026-07-11T08:00:00", { pc_id: "c2", pc_name: "PC 2" }),
  ];
  const items = buildItems(rows as never[], {});
  const gaps = items.filter((i) => i.t === "hilang");
  assert.equal(gaps.length, 1);
  assert.equal(noUrutText(gaps[0]), "0024");
  assert.deepEqual(gaps[0], {
    t: "hilang", day: "", n: 24, w: 4, hkey: "||24", pc_id: "", pc_name: "",
    sortKey: "2026-07-11T08:00:00", seq: 24,
  });
  assert.deepEqual(items.map((i) => i.seq), [25, 24, 23]);

  const fills = { "||24": { day: "", n: 24, tunai: 300, nontunai: 200, total: 500, kategori: "Split", edited: 1, manual: 1, filled_at: "2026-07-11T09:00:00" } };
  const filled = buildItems(rows as never[], fills as never);
  assert.equal(filled.filter((i) => i.t === "hilang").length, 0);
  const manual = filled.filter((i) => i.t === "tx" && i.fill);
  assert.equal(manual.length, 1);
  assert.equal(manual[0].t === "tx" && manual[0].r.total, 500);
  assert.equal(noUrutText(manual[0]), "0024");

  const arrived = row(2, "0024", "2026-07-12T08:00:00", { pc_id: "c2", pc_name: "PC 2" });
  const resolved = buildItems([...rows, arrived] as never[], fills as never);
  assert.equal(resolved.filter((i) => i.t === "hilang" || (i.t === "tx" && i.fill)).length, 0);
  assert.deepEqual(resolved.filter((i) => i.t === "tx").map((i) => [i.r.no_urut, i.pc_id, i.pc_name]).sort(), [
    ["0023", "c1", "PC 1"], ["0024", "c2", "PC 2"], ["0025", "c2", "PC 2"],
  ]);
});

test("blank and invalid numbers remain visible without changing gaps", () => {
  const rows = [
    row(1, "0023", "2026-07-10T08:00:00"),
    row(2, "0025", "2026-07-11T08:00:00"),
    row(3, "", "2026-07-11T09:00:00"),
    row(4, "24x", "2026-07-11T09:01:00"),
    row(5, "0", "2026-07-11T09:02:00"),
    row(6, "-24", "2026-07-11T09:03:00"),
    row(7, "24.0", "2026-07-11T09:04:00"),
  ];
  const items = buildItems(rows as never[], {});
  assert.deepEqual(items.filter((i) => i.t === "hilang").map(noUrutText), ["0024"]);
  assert.equal(items.filter((i) => i.t === "tx").length, rows.length);
});
