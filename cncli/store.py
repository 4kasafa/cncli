"""SQLite backend, port of CNmobile www/js/store.js. Stdlib only.

Default db: ~/.cncli/cncli.db. Session ids are human: YYYY-MM-DDN.
All data functions take a connection from open_db(); TUI helpers
(active_status, list_sessions, session_totals) open the default db.
"""

import datetime
import json
import os
import sqlite3
import sys

SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions(
  id TEXT PRIMARY KEY, base_url TEXT, started_at TEXT,
  closed_at TEXT, status TEXT, complete INTEGER,
  last_seen INTEGER, count INTEGER);
CREATE TABLE IF NOT EXISTS tx(
  session_id TEXT, server_id INTEGER, no_transaksi TEXT,
  no_urut TEXT, total INTEGER, tunai INTEGER, nontunai INTEGER,
  bank TEXT, kategori TEXT, created_at TEXT, edited INTEGER DEFAULT 0,
  PRIMARY KEY(session_id, server_id));
CREATE TABLE IF NOT EXISTS fills(
  session_id TEXT, day TEXT, n INTEGER,
  tunai INTEGER, nontunai INTEGER, total INTEGER, kategori TEXT,
  PRIMARY KEY(session_id, day, n));
CREATE TABLE IF NOT EXISTS session_log(
  id INTEGER PRIMARY KEY, session_id TEXT NOT NULL,
  at TEXT NOT NULL, event TEXT NOT NULL, details TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS session_log_latest ON session_log(session_id, id DESC);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS setoran_cache(email TEXT PRIMARY KEY,
  payload TEXT, fetched_at TEXT);
"""

MAX_TX = 500
MAX_SESSIONS = 50


def _home():
    return os.path.expanduser("~")


def default_path():
    return os.path.join(_home(), ".cncli", "cncli.db")


def open_db(path=None):
    path = path or default_path()
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    conn.executescript(SCHEMA)
    return conn


def append_session_event(conn, session_id, event, details):
    at = datetime.datetime.now(datetime.timezone.utc).isoformat(
        timespec="milliseconds").replace("+00:00", "Z")
    try:
        with conn:
            cur = conn.execute(
                "INSERT INTO session_log(session_id, at, event, details) "
                "SELECT id, ?, ?, ? FROM sessions WHERE id=?",
                (at, event, json.dumps(details), session_id))
        if cur.rowcount:
            return True
    except (sqlite3.Error, TypeError, ValueError):
        pass
    print("warning: activity log could not be saved", file=sys.stderr)
    return False


def list_session_events(conn, session_id):
    rows = conn.execute(
        "SELECT session_id, at, event, details FROM session_log "
        "WHERE session_id=? ORDER BY id DESC", (session_id,))
    return [{**row, "details": json.loads(row["details"])} for row in rows]


def latest_session_pc_event(conn, session_id, pc_id):
    rows = conn.execute(
        "SELECT event, details FROM session_log WHERE session_id=? "
        "AND event IN ('pc_failed', 'pc_recovered') ORDER BY id DESC", (session_id,))
    for row in rows:
        if json.loads(row["details"]).get("pc_id") == pc_id:
            return row["event"]


def _today():
    return datetime.date.today().isoformat()


def _now():
    return datetime.datetime.now().isoformat(timespec="seconds")


def _to_int(v):
    try:
        n = int(v)
    except (TypeError, ValueError):
        return 0
    return n


def create_session(conn, base_url):
    day = _today()
    with conn:
        n = conn.execute(
            "SELECT COALESCE(MAX(CAST(SUBSTR(id, 12) AS INTEGER)), 0) "
            "FROM sessions WHERE id GLOB ?", (day + "_[0-9]*",)
        ).fetchone()[0] + 1
        sid = "%s_%d" % (day, n)
        conn.execute(
            "INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?)",
            (sid, base_url or "", _now(), None, "open", 1, 0, 0),
        )
        expired = conn.execute(
            "SELECT id FROM sessions ORDER BY started_at DESC, rowid DESC "
            "LIMIT -1 OFFSET ?", (MAX_SESSIONS,)).fetchall()
        for row in expired:
            _delete_session_rows(conn, row["id"])
    return get_session(conn, sid)


def get_session(conn, sid):
    return conn.execute(
        "SELECT * FROM sessions WHERE id=?", (sid,)).fetchone()


def list_sessions(conn, limit=20):
    return conn.execute(
        "SELECT * FROM sessions ORDER BY started_at DESC, rowid DESC LIMIT ?",
        (limit,)).fetchall()


def patch_session(conn, sid, patch):
    patch = dict(patch or {})
    cols = [k for k in patch
            if k in ("status", "complete", "closed_at", "last_seen",
                     "count", "base_url")]
    if not cols:
        return get_session(conn, sid)
    conn.execute(
        "UPDATE sessions SET %s WHERE id=?" %
        ",".join("%s=?" % c for c in cols),
        tuple(patch[c] for c in cols) + (sid,))
    conn.commit()
    return get_session(conn, sid)


def resume_session(conn, sid):
    with conn:
        return conn.execute(
            "UPDATE sessions SET status='open', closed_at=NULL "
            "WHERE id=? AND status='closed'", (sid,)).rowcount == 1


def close_session(conn, sid, complete):
    return patch_session(conn, sid, {
        "status": "closed", "closed_at": _now(),
        "complete": 1 if complete else 0})

def _delete_session_rows(conn, sid):
    conn.execute("DELETE FROM tx WHERE session_id=?", (sid,))
    conn.execute("DELETE FROM fills WHERE session_id=?", (sid,))
    conn.execute("DELETE FROM session_log WHERE session_id=?", (sid,))
    conn.execute("DELETE FROM sessions WHERE id=?", (sid,))



def delete_session(conn, sid):
    s = get_session(conn, sid)
    if s is None or s["status"] == "open":
        return False
    with conn:
        _delete_session_rows(conn, sid)
    return True


def get_last_seen(conn, sid):
    s = get_session(conn, sid)
    return _to_int(s["last_seen"]) if s else 0


def _fill_key(row):
    try:
        n = int(str(row.get("no_urut") or ""))
    except (TypeError, ValueError):
        return ""
    if n <= 0:
        return ""
    day = str(row.get("created_at") or "")[:10] or "??"
    return "%s|%d" % (day, n)


def upsert_tx(conn, session_id, rows):
    seen_id = {r["server_id"] for r in conn.execute(
        "SELECT server_id FROM tx WHERE session_id=?", (session_id,))}
    seen_no = {r["no_transaksi"] for r in conn.execute(
        "SELECT no_transaksi FROM tx WHERE session_id=? "
        "AND no_transaksi<>''", (session_id,))}
    fills = get_fills(conn, session_id)
    ids, inserted_indexes, max_id = [], [], get_last_seen(conn, session_id)
    for index, src in enumerate(rows or []):
        r = src or {}
        sid = _to_int(r.get("server_id"))
        max_id = max(max_id, sid)
        if sid in seen_id:
            continue  # drain never overwrites local edits
        no = str(r.get("no_transaksi") or "")
        if no and no in seen_no:
            continue
        if _fill_key(r) in fills:
            continue  # manual fill wins over late PC data
        seen_id.add(sid)
        if no:
            seen_no.add(no)
        conn.execute(
            "INSERT INTO tx VALUES(?,?,?,?,?,?,?,?,?,?,0)",
            (session_id, sid, no, str(r.get("no_urut") or ""),
             _to_int(r.get("total")), _to_int(r.get("tunai")),
             _to_int(r.get("nontunai")), str(r.get("bank") or ""),
             str(r.get("kategori") or ""),
             str(r.get("created_at") or "")))
        ids.append(sid)
        inserted_indexes.append(index)
    conn.execute(
        "DELETE FROM tx WHERE session_id=? AND server_id NOT IN "
        "(SELECT server_id FROM tx WHERE session_id=? "
        "ORDER BY server_id DESC LIMIT ?)",
        (session_id, session_id, MAX_TX))
    count = conn.execute(
        "SELECT COUNT(*) FROM tx WHERE session_id=?",
        (session_id,)).fetchone()[0]
    patch_session(conn, session_id, {"last_seen": max_id, "count": count})
    return {"added": len(ids), "last_seen": max_id, "ids": ids,
            "inserted_indexes": inserted_indexes}


def list_tx(conn, session_id):
    return conn.execute(
        "SELECT * FROM tx WHERE session_id=? ORDER BY server_id DESC",
        (session_id,)).fetchall()


def get_tx(conn, session_id, server_id):
    return conn.execute(
        "SELECT * FROM tx WHERE session_id=? AND server_id=?",
        (session_id, _to_int(server_id))).fetchone()


def _kategori(t, nt, fallback=""):
    if t > 0 and nt > 0:
        return "Split"
    if t > 0:
        return "Tunai"
    if nt > 0:
        return "Nontunai"
    return fallback


def patch_tx(conn, session_id, server_id, tunai, nontunai):
    t, nt = _to_int(tunai), _to_int(nontunai)
    if t < 0 or nt < 0:
        return None
    cur = get_tx(conn, session_id, server_id)
    if cur is None:
        return None
    conn.execute(
        "UPDATE tx SET tunai=?, nontunai=?, total=?, kategori=?, "
        "edited=1 WHERE session_id=? AND server_id=?",
        (t, nt, t + nt, _kategori(t, nt, cur["kategori"]),
         session_id, _to_int(server_id)))
    conn.commit()
    return get_tx(conn, session_id, server_id)


def get_fills(conn, session_id):
    return {"%s|%s" % (r["day"], r["n"]): r for r in conn.execute(
        "SELECT * FROM fills WHERE session_id=?", (session_id,))}


def get_fill(conn, session_id, day, n):
    return conn.execute(
        "SELECT * FROM fills WHERE session_id=? AND day=? AND n=?",
        (session_id, day, n)).fetchone()


def upsert_fill(conn, session_id, day, n, tunai, nontunai):
    t, nt = _to_int(tunai), _to_int(nontunai)
    try:
        n = int(n)
    except (TypeError, ValueError):
        return None
    if n <= 0 or not day or t < 0 or nt < 0:
        return None
    conn.execute(
        "INSERT OR REPLACE INTO fills VALUES(?,?,?,?,?,?,?)",
        (session_id, day, n, t, nt, t + nt, _kategori(t, nt, "")))
    conn.commit()
    return get_fill(conn, session_id, day, n)


def set_meta(conn, k, v):
    conn.execute("INSERT OR REPLACE INTO meta VALUES(?,?)", (k, v or ""))
    conn.commit()


def get_meta(conn, k, default=""):
    r = conn.execute("SELECT v FROM meta WHERE k=?", (k,)).fetchone()
    return r["v"] if r else default


def _cred_path(home=None):
    d = os.path.join(home or _home(), ".cncli")
    os.makedirs(d, exist_ok=True)
    return os.path.join(d, "credentials")


def save_creds(email, password, home=None):
    path = _cred_path(home)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"email": email, "password": password}))
    os.chmod(path, 0o600)


def load_creds(home=None):
    try:
        with open(_cred_path(home), encoding="utf-8") as fh:
            data = json.load(fh)
        return data.get("email", ""), data.get("password", "")
    except (OSError, ValueError, AttributeError):
        return "", ""


def forget_creds(home=None):
    try:
        os.remove(_cred_path(home))
        return True
    except OSError:
        return False


def save_setoran_cache(conn, email, payload):
    conn.execute("INSERT OR REPLACE INTO setoran_cache VALUES(?,?,?)",
                 (email, json.dumps(payload), _now()))
    conn.commit()


def load_setoran_cache(conn, email):
    r = conn.execute("SELECT payload FROM setoran_cache WHERE email=?",
                     (email,)).fetchone()
    if not r:
        return None
    try:
        return json.loads(r["payload"])
    except ValueError:
        return None


def _open_session(conn):
    return conn.execute(
        "SELECT * FROM sessions WHERE status='open' "
        "ORDER BY started_at DESC, rowid DESC LIMIT 1").fetchone()


def session_totals(conn=None, session_id=None):
    own = conn is None
    conn = conn or open_db()
    try:
        if session_id is None:
            s = _open_session(conn)
            if s is None:
                return (0, 0, 0)
            session_id = s["id"]
        total = cash = noncash = 0
        for r in list_tx(conn, session_id):
            k = (r["kategori"] or "").lower()
            if k == "tunai":
                cash += _to_int(r["total"])
            elif k == "nontunai":
                noncash += _to_int(r["total"])
            else:
                cash += _to_int(r["tunai"])
                noncash += _to_int(r["nontunai"])
            total += _to_int(r["total"])
        for f in get_fills(conn, session_id).values():
            k = (f["kategori"] or "").lower()
            if k == "tunai":
                cash += _to_int(f["total"])
            elif k == "nontunai":
                noncash += _to_int(f["total"])
            else:
                cash += _to_int(f["tunai"])
                noncash += _to_int(f["nontunai"])
            total += _to_int(f["total"])
        return (total, cash, noncash)
    finally:
        if own:
            conn.close()


def active_status(db=None):
    """(pc, session) for the TUI banner. Never raises."""
    conn = None
    try:
        conn = db or open_db()
        s = _open_session(conn)
        if s is None:
            return ("--", "--")
        return (s["base_url"] or "--", s["id"])
    except Exception:
        return ("--", "--")
    finally:
        if db is None and conn is not None:
            try:
                conn.close()
            except Exception:
                pass
