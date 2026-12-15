import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GasItem } from "./conflict.js";
import { positiveInt } from "./fmt.js";

export interface Pc {
  comp_id: string;
  name: string;
  base: string;
  last_seen: number;
  complete: number;
  alive: number;
  failure_logged?: boolean;
}

export interface Session {
  id: string;
  pcs: Pc[];
  started_at: string;
  closed_at: string | null;
  status: "open" | "closed";
  complete: number;
  count: number;
}

export type SessionEvent = {
  session_id: string;
  at: string;
  event: string;
  details: Record<string, unknown>;
};

export interface TxRow {
  server_id: number;
  no_transaksi: string;
  no_urut: string;
  total: number;
  tunai: number;
  nontunai: number;
  bank: string;
  kategori: string;
  created_at: string;
  tid?: string;
  pc_id?: string;
  pc_name?: string;
  edited?: number;
  manual?: number;
  day?: string;
  n?: number;
}

type Amounts = Pick<TxRow, "tunai" | "nontunai" | "total">;

export function amounts({ tunai, nontunai, total }: Amounts): Amounts {
  return { tunai, nontunai, total };
}

export interface Fill {
  day: string;
  n: number;
  tunai: number;
  nontunai: number;
  total: number;
  kategori: string;
  edited: number;
  manual: number;
  filled_at: string;
  pc_id?: string;
  pc_name?: string;
  tid?: string;
}

export interface Cred {
  email: string;
  password: string;
}

export interface ArchiveBucket {
  cashier: string;
  last_sync: string | null;
  data: GasItem[];
}

export interface PrintMeta {
  kasir: string;
  kasir_id: string;
  cabang: string;
  shift: string;
  size: "58" | "80";
  qty: Record<string, number>;
  expense: number;
  note: string;
  fold?: number;
}

function baseDir(): string {
  return process.env.CNCLI_TUI_DIR || path.join(os.homedir(), ".cncli", "tui");
}

function filePath(name: string): string {
  return path.join(baseDir(), name);
}

function readJson<T>(name: string, fb: T): T {
  try {
    const v = JSON.parse(fs.readFileSync(filePath(name), "utf8"));
    return v == null ? fb : (v as T);
  } catch {
    return fb;
  }
}

function writeJson(name: string, v: unknown): boolean {
  try {
    fs.mkdirSync(baseDir(), { recursive: true });
    const p = filePath(name);
    const tmp = p + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(v));
    fs.renameSync(tmp, p);
    return true;
  } catch {
    return false;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function sessionLogPath(sessionId: string): string | null {
  return /^s_[0-9]+_[0-9]+$/.test(sessionId) ? filePath("session-logs/" + sessionId + ".jsonl") : null;
}

export function appendSessionEvent(sessionId: string, event: string, details: SessionEvent["details"]): boolean {
  const p = sessionLogPath(sessionId);
  if (!p) return false;
  try {
    const record: SessionEvent = { session_id: sessionId, at: nowIso(), event, details };
    const json = JSON.stringify(record);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const fd = fs.openSync(p, "a+");
    try {
      const size = fs.fstatSync(fd).size;
      let prefix = "";
      if (size) {
        const last = Buffer.allocUnsafe(1);
        if (fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10) prefix = "\n";
      }
      fs.writeFileSync(fd, prefix + json + "\n");
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

export function listSessionEvents(sessionId: string): { events: SessionEvent[]; warning: boolean } {
  const p = sessionLogPath(sessionId);
  const events: SessionEvent[] = [];
  let warning = !p;
  if (!p) return { events, warning };
  let fd: number | undefined;
  try {
    fd = fs.openSync(p, "r");
    try {
      const buf = Buffer.allocUnsafe(64 * 1024);
      const pending: Buffer[] = [];
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      const readLine = (bytes: Buffer) => {
        try {
          const v = JSON.parse(decoder.decode(bytes));
          if (v?.session_id === sessionId && typeof v.at === "string" && typeof v.event === "string"
            && v.details && typeof v.details === "object" && !Array.isArray(v.details) && Object.keys(v).length === 4) {
            events.push(v);
            return;
          }
        } catch {
          // Keep going after malformed JSON or UTF-8.
        }
        warning = true;
      };
      let n: number;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        const chunk = buf.subarray(0, n);
        let start = 0;
        for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
          const line = chunk.subarray(start, end);
          if (pending.length) {
            pending.push(line);
            readLine(Buffer.concat(pending));
            pending.length = 0;
          } else readLine(line);
          start = end + 1;
        }
        if (start < n) pending.push(Buffer.from(chunk.subarray(start)));
      }
      if (pending.length) readLine(pending.length === 1 ? pending[0] : Buffer.concat(pending));
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if (fd !== undefined || (err as NodeJS.ErrnoException).code !== "ENOENT") warning = true;
  }
  return { events: events.reverse(), warning };
}

export function toInt(v: unknown): number {
  const n = parseInt(String(v == null ? "" : v), 10);
  return isNaN(n) ? 0 : n;
}

export function tid(compId: string, sid: unknown): string {
  return String(compId) + ":" + toInt(sid);
}

export function splitTid(t: unknown): { comp_id: string; sid: string } {
  const s = String(t == null ? "" : t);
  const i = s.lastIndexOf(":");
  return i < 0 ? { comp_id: "", sid: s } : { comp_id: s.slice(0, i), sid: s.slice(i + 1) };
}

export function fillKey(compId: string, day: string, n: number | string): string {
  return compId + "|" + day + "|" + n;
}

function bKey(sessionId: string, compId: string): string {
  return sessionId + "|" + compId;
}

export const CAP_PER_PC = 500;

function sessions(): Session[] {
  const a = readJson<Session[]>("sessions.json", []);
  return Array.isArray(a) ? a : [];
}

function saveSessions(a: Session[]): boolean {
  return writeJson("sessions.json", a);
}

function txAll(): Record<string, TxRow[]> {
  const v = readJson<Record<string, TxRow[]>>("tx.json", {});
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

function fillsAll(): Record<string, Record<string, Fill>> {
  const v = readJson<Record<string, Record<string, Fill>>>("fills.json", {});
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

export async function createSession(comps: { id?: string; name?: string; base?: string }[]): Promise<Session> {
  const pcs: Pc[] = [];
  const seen: Record<string, boolean> = {};
  for (const c of comps || []) {
    if (!c || !c.id || !c.base || seen[c.id]) continue;
    seen[c.id] = true;
    pcs.push({ comp_id: c.id, name: c.name || c.id, base: c.base, last_seen: 0, complete: 1, alive: 1, failure_logged: false });
  }
  const a = sessions();
  const s: Session = {
    id: "s_" + Date.now() + "_" + Math.floor(Math.random() * 1000000),
    pcs,
    started_at: nowIso(),
    closed_at: null,
    status: "open",
    complete: 1,
    count: 0,
  };
  a.unshift(s);
  const saved = a.length > 50
    ? removeSessions(a.slice(0, 50), a.slice(50).map((x) => x.id))
    : saveSessions(a);
  if (!saved) throw new Error("Failed to save new session");
  return s;
}

export async function getSession(id: string | null): Promise<Session | null> {
  if (!id) return null;
  for (const s of sessions()) if (s.id === id) return s;
  return null;
}

export async function listSessions(limit?: number): Promise<Session[]> {
  return sessions().slice(0, limit || 20);
}

export async function patchSession(id: string, patch: Partial<Session>, from?: Session["status"]): Promise<Session | null> {
  const a = sessions();
  let hit: Session | null = null;
  for (const s of a) {
    if (s.id !== id || (from && s.status !== from)) continue;
    Object.assign(s, patch);
    hit = s;
    break;
  }
  return hit && saveSessions(a) ? hit : null;
}

export async function closeSession(id: string, complete: boolean): Promise<Session | null> {
  return patchSession(id, { status: "closed", closed_at: nowIso(), complete: complete ? 1 : 0 }, "open");
}

export async function reconcileSessionFailures(session: Session): Promise<boolean> {
  const { events, warning } = listSessionEvents(session.id);
  const latest = new Map<string, boolean>();
  for (const { event, details } of events) {
    if ((event === "pc_failed" || event === "pc_recovered") &&
        typeof details.pc_id === "string" && !latest.has(details.pc_id)) {
      latest.set(details.pc_id, event === "pc_failed");
    }
  }
  let changed = false;
  for (const pc of session.pcs || []) {
    const failed = latest.get(pc.comp_id) ?? (warning && !!pc.failure_logged);
    if (pc.failure_logged !== failed) {
      pc.failure_logged = failed;
      changed = true;
    }
  }
  return !changed || !!(await patchSession(session.id, { pcs: session.pcs }));
}

export async function addPc(sessionId: string, comp: { id: string; name?: string; base: string }): Promise<Session | null> {
  const a = sessions();
  let hit: Session | null = null;
  for (const s of a) {
    if (s.id !== sessionId) continue;
    if (!s.pcs) s.pcs = [];
    if (s.pcs.some((p) => p.comp_id === comp.id)) return null;
    s.pcs.push({ comp_id: comp.id, name: comp.name || comp.id, base: comp.base, last_seen: 0, complete: 1, alive: 1, failure_logged: false });
    hit = s;
    break;
  }
  return hit && saveSessions(a) ? hit : null;
}

export async function patchPc(sessionId: string, compId: string, patch: Partial<Pc>): Promise<Pc | null> {
  const a = sessions();
  let hit: Pc | null = null;
  for (const s of a) {
    if (s.id !== sessionId) continue;
    const pcs = s.pcs || [];
    for (const p of pcs) {
      if (p.comp_id !== compId) continue;
      Object.assign(p, patch);
      hit = p;
      break;
    }
    s.pcs = pcs;
    s.complete = pcs.every((p) => toInt(p.complete)) ? 1 : 0;
    break;
  }
  return hit && saveSessions(a) ? hit : null;
}

function removeSessions(remaining: Session[], ids: string[]): boolean {
  const removed = new Set(ids);
  const replacements: [string, unknown][] = [["sessions.json", remaining]];
  const staged: { file: string; backup: string; log: boolean; linked?: boolean; unlinked?: boolean }[] = [];

  function stage(file: string, log: boolean) {
    const backup = file + ".rollback";
    if (fs.lstatSync(backup, { throwIfNoEntry: false }) || fs.lstatSync(backup + ".link", { throwIfNoEntry: false })) {
      throw new Error("A staged original still needs recovery");
    }
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat && log) return;
    if (!stat?.isFile()) throw new Error("Cannot stage a non-file");
    fs.renameSync(file, backup);
    staged.push({ file, backup, log });
  }

  try {
    for (const name of ["tx.json", "fills.json"]) {
      const file = filePath(name);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
      // Unlike ordinary reads, an unreadable store must not look empty during removal.
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid session data");
      let changed = false;
      for (const key of Object.keys(data)) {
        const sep = key.indexOf("|");
        if (sep < 0 || !removed.has(key.slice(0, sep))) continue;
        delete data[key];
        changed = true;
      }
      if (changed) replacements.push([name, data]);
    }
    for (const [name] of replacements) stage(filePath(name), false);
    for (const id of ids) {
      const file = sessionLogPath(id);
      if (!file) throw new Error("Invalid session ID");
      stage(file, true);
    }
    for (const [name, data] of replacements) {
      if (!writeJson(name, data)) throw new Error("Failed to replace session data");
    }
    for (let i = replacements.length; i < staged.length; i++) {
      const entry = staged[i];
      // If later log unlinks can still fail, keep this original without copying it.
      if (i + 1 < staged.length) {
        fs.linkSync(entry.backup, entry.backup + ".link");
        entry.linked = true;
      }
      fs.unlinkSync(entry.backup);
      entry.unlinked = true;
    }
  } catch {
    for (const entry of staged.reverse()) {
      try {
        fs.renameSync(entry.backup + (entry.unlinked ? ".link" : ""), entry.file);
        if (entry.linked && !entry.unlinked) fs.unlinkSync(entry.backup + ".link");
      } catch {
        // Leave any un-restored original under its rollback name for recovery.
      }
    }
    return false;
  }

  // The new stores are published and the logs removed; discard rollback copies.
  for (const entry of staged) {
    const obsolete = entry.log ? (entry.linked ? entry.backup + ".link" : null) : entry.backup;
    if (!obsolete) continue;
    try {
      fs.unlinkSync(obsolete);
    } catch {
      // A failed cleanup leaves the old data recoverable, not in the active store.
    }
  }
  return true;
}

export async function deleteSession(id: string): Promise<boolean> {
  const a = sessions();
  const at = a.findIndex((s) => s.id === id);
  if (at < 0 || a[at].status === "open") return false;
  a.splice(at, 1);
  return removeSessions(a, [id]);
}

export async function getLastSeen(sessionId: string, compId: string): Promise<number> {
  for (const s of sessions()) {
    if (s.id !== sessionId) continue;
    for (const p of s.pcs || []) if (p.comp_id === compId) return toInt(p.last_seen);
    return 0;
  }
  return 0;
}

export async function upsertTx(sessionId: string, compId: string, rows: TxRow[]): Promise<{
  added: number; lastSeen: number; ids: string[]; insertedIndexes: number[];
}> {
  const all = txAll();
  const key = bKey(sessionId, compId);
  let cur = all[key] || [];
  const realNumbers = new Set<number>();
  const seenId: Record<string, boolean> = {};
  const seenNo: Record<string, boolean> = {};
  for (const r of cur) {
    const n = positiveInt(r.no_urut);
    if (n) realNumbers.add(n);
    seenId[r.server_id] = true;
    if (r.no_transaksi) seenNo[r.no_transaksi] = true;
  }
  let maxId = 0;
  const ids: string[] = [];
  const insertedIndexes: number[] = [];
  for (const r of cur) maxId = Math.max(maxId, toInt(r.server_id));
  for (const [index, r] of rows.entries()) {
    const sid = toInt(r.server_id);
    if (sid > maxId) maxId = sid;
    if (seenId[sid]) continue;
    if (r.no_transaksi && seenNo[r.no_transaksi]) continue;
    const n = positiveInt(r.no_urut);
    if (n) realNumbers.add(n);
    seenId[sid] = true;
    if (r.no_transaksi) seenNo[r.no_transaksi] = true;
    cur.push(r);
    ids.push(tid(compId, sid));
    insertedIndexes.push(index);
  }
  cur.sort((a, b) => toInt(a.server_id) - toInt(b.server_id));
  if (cur.length > CAP_PER_PC) cur = cur.slice(cur.length - CAP_PER_PC);
  all[key] = cur;
  if (!writeJson("tx.json", all)) throw new Error("Failed to save transactions");
  if (realNumbers.size) {
    const fills = fillsAll();
    let changed = false;
    for (const k of Object.keys(fills)) {
      if (!k.startsWith(sessionId + "|")) continue;
      for (const f of Object.keys(fills[k] || {})) {
        if (!realNumbers.has(positiveInt(fills[k][f]?.n))) continue;
        delete fills[k][f];
        changed = true;
      }
    }
    if (changed && !writeJson("fills.json", fills)) throw new Error("Failed to remove replaced fills");
  }

  const sess = await getSession(sessionId);
  const lastSeen = maxId > 0 ? maxId : await getLastSeen(sessionId, compId);
  if (sess) {
    let count = 0;
    for (const k of Object.keys(all)) if (k.startsWith(sessionId + "|")) count += (all[k] || []).length;
    await patchSession(sessionId, { count });
  }
  await patchPc(sessionId, compId, { last_seen: lastSeen });
  return { added: ids.length, lastSeen, ids, insertedIndexes };
}

export async function patchTx(sessionId: string, t: string, tunai: unknown, nontunai: unknown): Promise<{
  before: Amounts; after: TxRow;
} | null> {
  const parts = splitTid(t);
  const all = txAll();
  const key = bKey(sessionId, parts.comp_id);
  const cur = all[key] || [];
  const tt = toInt(tunai);
  const nt = toInt(nontunai);
  if (tt < 0 || nt < 0) return null;
  for (const r of cur) {
    if (toInt(r.server_id) !== toInt(parts.sid)) continue;
    const before = amounts(r);
    r.tunai = tt;
    r.nontunai = nt;
    r.total = tt + nt;
    r.kategori = tt > 0 && nt > 0 ? "Split" : tt > 0 ? "Tunai" : nt > 0 ? "Nontunai" : r.kategori || "";
    r.edited = 1;
    all[key] = cur;
    return writeJson("tx.json", all) ? { before, after: r } : null;
  }
  return null;
}

export async function listTx(sessionId: string): Promise<TxRow[]> {
  const sess = await getSession(sessionId);
  const all = txAll();
  const names: Record<string, string> = {};
  const out: TxRow[] = [];
  for (const p of sess?.pcs || []) names[p.comp_id] = p.name || p.comp_id;
  const pre = sessionId + "|";
  for (const k of Object.keys(all)) {
    if (!k.startsWith(pre)) continue;
    const cid = k.slice(pre.length);
    for (const r of all[k] || []) {
      r.tid = tid(cid, r.server_id);
      r.pc_id = cid;
      r.pc_name = names[cid] || cid;
      out.push(r);
    }
  }
  out.sort((a, b) => {
    const c = String(b.created_at || "").localeCompare(String(a.created_at || ""));
    if (c !== 0) return c;
    return toInt(b.server_id) - toInt(a.server_id);
  });
  return out;
}

export async function getFills(sessionId: string): Promise<Record<string, Fill>> {
  const sess = await getSession(sessionId);
  const all = fillsAll();
  const out: Record<string, Fill> = {};
  const names: Record<string, string> = {};
  for (const p of sess?.pcs || []) names[p.comp_id] = p.name || p.comp_id;
  const pre = sessionId + "|";
  const real = new Set<number>();
  for (const [k, rows] of Object.entries(txAll())) {
    if (k.startsWith(pre)) for (const r of rows) real.add(positiveInt(r.no_urut));
  }
  // Sorted bucket/key order breaks timestamp ties in favor of the session bucket, then lexical order.
  for (const k of Object.keys(all).sort()) {
    if (!k.startsWith(pre)) continue;
    const cid = k.slice(pre.length);
    const bag = all[k] || {};
    for (const f of Object.keys(bag).sort()) {
      const v = bag[f];
      const n = positiveInt(v?.n);
      if (!n || real.has(n)) continue;
      const fk = fillKey("", "", n);
      if (out[fk] && (Date.parse(out[fk].filled_at) || 0) >= (Date.parse(v.filled_at) || 0)) continue;
      out[fk] = { ...v, n, pc_id: cid, pc_name: names[cid] || cid, tid: "fill:" + fk };
    }
  }
  return out;
}

export async function upsertFill(sessionId: string, compId: string, day: string, n: number, tunai: unknown, nontunai: unknown): Promise<Fill | null> {
  const t = toInt(tunai);
  const nt = toInt(nontunai);
  const nn = positiveInt(n);
  if (!nn || t < 0 || nt < 0) return null;
  for (const [k, rows] of Object.entries(txAll())) {
    if (k.startsWith(sessionId + "|") && rows.some((r) => positiveInt(r.no_urut) === nn)) return null;
  }
  const all = fillsAll();
  const key = bKey(sessionId, compId);
  const cur = all[key] || {};
  const fk = fillKey(compId, day, nn);
  cur[fk] = {
    day,
    n: nn,
    tunai: t,
    nontunai: nt,
    total: t + nt,
    kategori: t > 0 && nt > 0 ? "Split" : t > 0 ? "Tunai" : nt > 0 ? "Nontunai" : "",
    edited: 1,
    manual: 1,
    filled_at: nowIso(),
  };
  all[key] = cur;
  if (!writeJson("fills.json", all)) return null;
  return cur[fk];
}

export async function openSessionOf(): Promise<Session | null> {
  for (const s of sessions()) if (s.status === "open") return s;
  return null;
}

export async function isCompInOpenSession(compId: string): Promise<boolean> {
  for (const s of sessions()) {
    if (s.status !== "open") continue;
    if ((s.pcs || []).some((p) => p.comp_id === compId)) return true;
  }
  return false;
}

export function loadCreds(): Cred | null {
  const c = readJson<Cred | null>("creds.json", null);
  return c && c.email ? c : null;
}

export function saveCreds(email: string, password: string): void {
  writeJson("creds.json", { email, password });
  try {
    fs.chmodSync(filePath("creds.json"), 0o600);
  } catch {
    /* ponytail: chmod no-op di Windows */
  }
}

export function clearCreds(): void {
  try {
    fs.rmSync(filePath("creds.json"), { force: true });
  } catch {
    /* noop */
  }
}

export function loadArchiveBucket(email: string, cashier: string): ArchiveBucket {
  const a = readJson<Record<string, ArchiveBucket>>("archive.json", {});
  let b = a[email];
  if (!b || typeof b !== "object" || Array.isArray(b)) b = { cashier: "", last_sync: null, data: [] };
  if (!Array.isArray(b.data)) b.data = [];
  if (cashier) {
    const hk = "kasir:" + String(cashier).trim().toLowerCase();
    const hold = a[hk];
    if (hold && Array.isArray(hold.data) && hold.data.length) {
      const have: Record<string, boolean> = {};
      b.data.forEach((r) => {
        have[String(r.tanggal || "").trim().toLowerCase() + "|" + String(r.shift || "").trim().toLowerCase() + "|" + String(r.cabang || "").trim().toLowerCase()] = true;
      });
      for (const r of hold.data) {
        const k = String(r.tanggal || "").trim().toLowerCase() + "|" + String(r.shift || "").trim().toLowerCase() + "|" + String(r.cabang || "").trim().toLowerCase();
        if (!have[k]) b.data.push(r);
      }
      if (hold.last_sync && !b.last_sync) b.last_sync = hold.last_sync;
      if (!b.cashier && hold.cashier) b.cashier = hold.cashier;
      delete a[hk];
      writeJson("archive.json", a);
    }
  }
  return b;
}

export function saveArchiveBucket(email: string, bucket: ArchiveBucket): void {
  const a = readJson<Record<string, ArchiveBucket>>("archive.json", {});
  a[email] = bucket;
  writeJson("archive.json", a);
}

export function loadPrintMeta(): Partial<PrintMeta> {
  const m = readJson<Partial<PrintMeta> | null>("print-meta.json", null);
  return m && typeof m === "object" ? m : {};
}

export function savePrintMeta(m: PrintMeta): void {
  writeJson("print-meta.json", m);
}
