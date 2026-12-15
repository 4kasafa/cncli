import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "@opentui/react/jsx-runtime";
import { useEffect, useRef, useState } from "react";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { TextAttributes } from "@opentui/core";
import { T } from "../theme.js";
import { KpiGrid, Msg, Panel } from "../ui.js";
import { clip, formatRow } from "../layout.js";
import * as Lan from "../lan.js";
import * as Store from "../store.js";
import * as Comps from "../comps.js";
import * as TxMerge from "../txmerge.js";
import { cleanNum, dots, rupiah } from "../fmt.js";
const LOG_SAVE_WARNING = "activity log could not be saved";
function clampIndex(index, count) {
    return Math.max(0, Math.min(index, count - 1));
}
function pcLabel(pcs) {
    const names = (pcs || []).map((p) => p.name || p.comp_id);
    if (!names.length)
        return "--";
    if (names.length <= 2)
        return names.join(" + ");
    return names[0] + " + " + names[1] + " (+" + (names.length - 2) + ")";
}
function statusTone(s) {
    if (s === "OPEN")
        return "ok";
    if (s === "PARTIAL")
        return "warn";
    if (s === "DOWN")
        return "bad";
    return "dim";
}
function Row({ on, bad, width, spec, tone, }) {
    const line = formatRow(Math.max(0, width - 2), spec);
    const marker = bad ? "!" : on ? ">" : " ";
    const fg = bad ? T.warn : on ? T.text : T[tone || "dim"];
    return (_jsxs("box", { flexDirection: "row", children: [_jsx("text", { fg: bad || on ? (bad ? T.warn : T.accent) : T.faint, children: marker }), _jsx("text", { fg: fg, attributes: on ? TextAttributes.BOLD : undefined, children: " " + line })] }));
}
function txSpec(it, compact) {
    const no = TxMerge.noUrutText(it);
    if (it.t === "hilang") {
        return compact
            ? [
                { key: "no", min: 6, align: "right", text: no },
                { key: "amount", min: 17, align: "right", text: "? -" },
                { key: "whenpc", min: 0, flex: 1, text: `--:--:-- ${it.pc_name || ""}` },
            ]
            : [
                { key: "no", min: 6, align: "right", text: no },
                { key: "amount", min: 12, align: "right", text: "?" },
                { key: "kind", min: 7, text: "-" },
                { key: "whenpc", min: 0, flex: 1, text: `--:--:-- ${it.pc_name || ""}` },
            ];
    }
    const r = it.r;
    if (compact) {
        return [
            { key: "no", min: 6, align: "right", text: no },
            { key: "amount", min: 17, align: "right", text: `${dots(r.total)} ${TxMerge.txKind(r.tunai, r.nontunai)}` },
            { key: "whenpc", min: 0, flex: 1, text: `${TxMerge.txTime(r.created_at)} ${it.pc_name || ""}`.trim() },
        ];
    }
    return [
        { key: "no", min: 6, align: "right", text: no },
        { key: "amount", min: 12, align: "right", text: rupiah(r.total) },
        { key: "kind", min: 7, text: TxMerge.txKind(r.tunai, r.nontunai) },
        { key: "whenpc", min: 0, flex: 1, text: `${TxMerge.txTime(r.created_at)} ${it.pc_name || ""}`.trim() },
    ];
}
export function LiveView({ onBack }) {
    const st = useRef({
        sessionId: null,
        pcs: [],
        seq: 0,
        polling: null,
        cursor: 0,
        items: [],
        totals: { tunai: 0, nontunai: 0, all: 0, count: 0 },
        status: "--",
        editingTid: null,
        editingFill: null,
        editT: "",
        editN: "",
        editFocus: "t",
        picker: null,
        history: [],
        histCursor: 0,
        log: null,
        pendingDelete: null,
        msg: { t: "", tone: "dim" },
    });
    const [, bump] = useState(0);
    const rerender = () => bump((n) => n + 1);
    const dims = useTerminalDimensions();
    const timerRef = useRef(null);
    function say(t, tone) {
        st.current.msg = { t, tone };
    }
    function record(sessionId, event, details) {
        if (Store.appendSessionEvent(sessionId, event, details))
            return true;
        say(LOG_SAVE_WARNING, "bad");
        rerender();
        return false;
    }
    function showLog(id) {
        st.current.log = { id, cursor: 0, ...Store.listSessionEvents(id) };
        rerender();
    }
    function stopTimer() {
        if (timerRef.current) {
            clearInterval(timerRef.current);
            timerRef.current = null;
        }
    }
    function startTimer(my) {
        stopTimer();
        timerRef.current = setInterval(() => void pollOnce(my), 2000);
    }
    function paintStatus() {
        const s = st.current;
        if (!s.sessionId) {
            s.status = "--";
            return;
        }
        let n = 0;
        let alive = 0;
        for (const p of s.pcs) {
            n++;
            if (p.alive)
                alive++;
        }
        if (!n)
            s.status = "--";
        else if (alive === n)
            s.status = "OPEN";
        else if (!alive)
            s.status = "DOWN";
        else
            s.status = "PARTIAL";
    }
    async function reload() {
        const s = st.current;
        if (!s.sessionId) {
            s.items = [];
            s.totals = { tunai: 0, nontunai: 0, all: 0, count: 0 };
            s.history = await Store.listSessions(50);
            paintStatus();
            rerender();
            return;
        }
        const rows = await Store.listTx(s.sessionId);
        const fills = await Store.getFills(s.sessionId);
        s.items = TxMerge.buildItems(rows, fills);
        let t = 0;
        let nt = 0;
        let all = 0;
        let nf = 0;
        for (const r of rows) {
            t += r.tunai || 0;
            nt += r.nontunai || 0;
            all += r.total || 0;
        }
        for (const k of Object.keys(fills)) {
            nf++;
            t += fills[k].tunai || 0;
            nt += fills[k].nontunai || 0;
            all += fills[k].total || 0;
        }
        s.totals = { tunai: t, nontunai: nt, all, count: rows.length + nf };
        paintStatus();
        rerender();
    }
    async function drainPc(my, pc) {
        const s = st.current;
        const sessionId = s.sessionId;
        if (!sessionId)
            return;
        let since = pc.last_seen || 0;
        for (;;) {
            if (my !== s.seq)
                return;
            const r = await Lan.fetchTx(pc.base, since, 50);
            if (my !== s.seq)
                return;
            if (!r.ok) {
                if (!pc.failure_logged &&
                    record(sessionId, "pc_failed", { pc_id: pc.comp_id, status: r.status, category: r.category, error: r.error })) {
                    pc.failure_logged = true;
                }
                pc.alive = 0;
                pc.complete = 0;
                await Store.patchPc(sessionId, pc.comp_id, { alive: 0, complete: 0, failure_logged: pc.failure_logged });
                return;
            }
            if (pc.failure_logged && record(sessionId, "pc_recovered", { pc_id: pc.comp_id })) {
                pc.failure_logged = false;
                await Store.patchPc(sessionId, pc.comp_id, { failure_logged: false });
            }
            if (r.rows.length) {
                const up = await Store.upsertTx(sessionId, pc.comp_id, r.rows).catch(() => {
                    say("could not save transactions.", "bad");
                    return null;
                });
                if (!up)
                    return;
                pc.last_seen = up.lastSeen;
                if (up.ids.length) {
                    record(sessionId, "transactions_added", {
                        pc_id: pc.comp_id,
                        transactions: up.insertedIndexes.map((i) => {
                            const row = r.rows[i];
                            return { server_id: row.server_id, sequence: row.no_urut, ...Store.amounts(row) };
                        }),
                    });
                }
            }
            if (r.rows.length < 50)
                break;
            since = pc.last_seen || 0;
        }
        pc.alive = 1;
        pc.complete = 1;
        await Store.patchPc(sessionId, pc.comp_id, { alive: 1, complete: 1, last_seen: pc.last_seen, failure_logged: pc.failure_logged });
    }
    async function pollOnce(my) {
        const s = st.current;
        if (my !== s.seq || s.polling === my)
            return;
        s.polling = my;
        try {
            for (const pc of s.pcs) {
                if (my !== s.seq)
                    return;
                await drainPc(my, pc);
            }
            if (my === s.seq)
                await reload();
        }
        finally {
            if (s.polling === my)
                s.polling = null;
        }
    }
    async function openSession(picks) {
        const s = st.current;
        if (!picks.length)
            return;
        const my = ++s.seq;
        stopTimer();
        s.editingTid = null;
        s.editingFill = null;
        s.pendingDelete = null;
        let sess;
        try {
            sess = await Store.createSession(picks);
        }
        catch {
            say("could not save new session.", "bad");
            rerender();
            return;
        }
        s.sessionId = sess.id;
        s.pcs = sess.pcs;
        s.status = "draining...";
        for (const p of picks)
            Comps.touch(p.id);
        say(`session ${sess.id} opened (${sess.pcs.length} pc)`, "ok");
        record(sess.id, "session_opened", { pcs: sess.pcs.map((p) => ({ pc_id: p.comp_id, pc_name: p.name })) });
        await reload();
        await pollOnce(my);
        if (my !== s.seq)
            return;
        startTimer(my);
        rerender();
    }
    async function closeCurrent() {
        const s = st.current;
        const my = ++s.seq;
        stopTimer();
        s.editingTid = null;
        s.editingFill = null;
        const id = s.sessionId;
        if (id) {
            const sess = await Store.getSession(id);
            const closed = await Store.closeSession(id, !!sess?.complete);
            if (!closed) {
                say("could not close session.", "bad");
                startTimer(my);
                rerender();
                return;
            }
            say(`session closed${closed.complete ? "" : " (incomplete)"}`, "ok");
            record(id, "session_closed", {});
            s.sessionId = null;
        }
        s.pcs = [];
        if (my !== s.seq)
            return;
        await reload();
    }
    async function reopenSession(id) {
        const s = st.current;
        if (s.sessionId)
            return;
        const reopened = await Store.patchSession(id, { status: "open", closed_at: null }, "closed");
        if (!reopened) {
            if (s.sessionId)
                return;
            say("could not resume session.", "bad");
            rerender();
            return;
        }
        const my = ++s.seq;
        s.sessionId = id;
        s.pcs = reopened.pcs || [];
        s.status = "draining...";
        say(`session ${id} resumed`, "ok");
        const saved = await Store.reconcileSessionFailures(reopened);
        if (!saved)
            say("could not save PC activity state.", "bad");
        record(id, "session_resumed", {});
        await reload();
        await pollOnce(my);
        if (my !== s.seq)
            return;
        startTimer(my);
        rerender();
    }
    async function deleteSession(id) {
        const ok = await Store.deleteSession(id);
        const s = st.current;
        say(ok ? "session deleted" : "could not delete session.", ok ? "ok" : "bad");
        s.pendingDelete = null;
        await reload();
    }
    function openPicker(mode) {
        const s = st.current;
        const exclude = {};
        if (mode === "add")
            for (const p of s.pcs)
                exclude[p.comp_id] = true;
        const sel = {};
        if (mode === "open") {
            const lu = Comps.lastUsed();
            if (lu && !exclude[lu.id])
                sel[lu.id] = true;
        }
        s.picker = { mode, list: null, sel, cursor: 0 };
        rerender();
        void (async () => {
            const list = await Comps.online();
            const sx = st.current;
            if (!sx.picker)
                return;
            sx.picker.list = list.filter((c) => !exclude[c.id]);
            rerender();
        })();
    }
    async function confirmPicker() {
        const s = st.current;
        if (!s.picker)
            return;
        const list = s.picker.list || [];
        const picks = list.filter((c) => s.picker?.sel[c.id]);
        const mode = s.picker.mode;
        s.picker = null;
        rerender();
        if (!picks.length) {
            say("no pc selected: cancelled.", "bad");
            rerender();
            return;
        }
        if (mode === "open") {
            await openSession(picks);
        }
        else if (s.sessionId) {
            const id = s.sessionId;
            for (const c of picks) {
                const sess = await Store.addPc(id, c);
                if (!sess) {
                    say("could not add PC to session.", "bad");
                    continue;
                }
                const pc = sess.pcs[sess.pcs.length - 1];
                s.pcs.push(pc);
                Comps.touch(c.id);
                say(`+${pc.name}`, "ok");
                record(id, "pc_added", { pc_id: pc.comp_id, pc_name: pc.name });
            }
            await pollOnce(s.seq);
            rerender();
        }
    }
    async function saveEdit() {
        const s = st.current;
        const id = s.sessionId;
        if (!id)
            return;
        const ct = cleanNum(s.editT);
        const cn = cleanNum(s.editN);
        if (ct === null || cn === null) {
            say("negative numbers are not valid.", "bad");
            rerender();
            return;
        }
        if (s.editingFill) {
            const key = s.editingFill;
            const fn = parseInt(key.split("|").pop() || "", 10);
            const before = (await Store.getFills(id))[key];
            const f = await Store.upsertFill(id, "", "", fn, ct, cn);
            if (!f) {
                say("fill is not valid.", "bad");
                rerender();
                return;
            }
            say("fill saved.", "ok");
            const target = { pc_id: "", day: f.day, sequence: f.n };
            if (before)
                record(id, "fill_edited", { ...target, before: Store.amounts(before), after: Store.amounts(f) });
            else
                record(id, "fill_created", { ...target, ...Store.amounts(f) });
        }
        else if (s.editingTid) {
            const key = s.editingTid;
            const edit = await Store.patchTx(id, key, ct, cn);
            if (!edit) {
                say("edit failed.", "bad");
                rerender();
                return;
            }
            say("edit saved.", "ok");
            record(id, "transaction_edited", {
                pc_id: Store.splitTid(key).comp_id, server_id: edit.after.server_id,
                before: edit.before, after: Store.amounts(edit.after),
            });
        }
        s.editingTid = null;
        s.editingFill = null;
        await reload();
    }
    async function retryNow() {
        const s = st.current;
        if (!s.sessionId || s.polling === s.seq)
            return;
        const my = s.seq;
        s.status = "retrying...";
        rerender();
        await pollOnce(my);
        rerender();
    }
    useEffect(() => {
        const s = st.current;
        const my = ++s.seq;
        void (async () => {
            const open = await Store.openSessionOf();
            if (my !== s.seq)
                return;
            if (open) {
                const saved = await Store.reconcileSessionFailures(open);
                if (my !== s.seq)
                    return;
                s.sessionId = open.id;
                s.pcs = open.pcs || [];
                if (!saved)
                    say("could not save PC activity state.", "bad");
                await reload();
                await pollOnce(my);
                if (my === s.seq)
                    startTimer(my);
            }
            else {
                await reload();
            }
        })();
        return () => {
            ++s.seq;
            stopTimer();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    const s = st.current;
    const width = Math.max(20, dims.width - 2);
    const innerWidth = Math.max(10, width - 4);
    const kpiRows = 2;
    const listLines = Math.max(1, dims.height - 10 - 2 * kpiRows);
    const cursor = clampIndex(s.cursor, s.items.length);
    const start = Math.max(0, Math.min(cursor - Math.floor(listLines / 2), s.items.length - listLines));
    const visible = s.items.slice(start, start + listLines);
    const histCursor = clampIndex(s.histCursor, s.history.length);
    const histLines = Math.max(1, dims.height - 8);
    const histStart = Math.max(0, Math.min(histCursor - Math.floor(histLines / 2), s.history.length - histLines));
    useKeyboard((key) => {
        if (key.eventType === "release")
            return;
        const sx = st.current;
        if (sx.log) {
            if (key.name === "escape" || key.name === "h") {
                sx.log = null;
                rerender();
            }
            else if (key.name === "j" || key.name === "k") {
                key.preventDefault(); // The focused scrollbox also binds j/k.
                const next = sx.log.cursor + (key.name === "j" ? 1 : -1);
                sx.log.cursor = clampIndex(next, sx.log.events.length);
                rerender();
            }
            return;
        }
        if (sx.editingTid !== null || sx.editingFill !== null) {
            if (key.name === "escape") {
                sx.editingTid = null;
                sx.editingFill = null;
                rerender();
                return;
            }
            if (key.name === "tab") {
                sx.editFocus = sx.editFocus === "t" ? "n" : "t";
                rerender();
                return;
            }
            if (key.name === "return") {
                void saveEdit();
                return;
            }
            if (key.name === "backspace") {
                if (sx.editFocus === "t")
                    sx.editT = sx.editT.slice(0, -1);
                else
                    sx.editN = sx.editN.slice(0, -1);
                rerender();
                return;
            }
            if (!key.ctrl && !key.meta && key.sequence && key.sequence.length === 1 && /[0-9]/.test(key.sequence)) {
                key.preventDefault();
                if (sx.editFocus === "t")
                    sx.editT += key.sequence;
                else
                    sx.editN += key.sequence;
                rerender();
            }
            return;
        }
        if (sx.picker) {
            const p = sx.picker;
            if (key.name === "escape") {
                sx.picker = null;
                rerender();
                return;
            }
            if (p.list) {
                if (key.name === "up" || key.name === "k") {
                    p.cursor = Math.max(0, p.cursor - 1);
                    rerender();
                    return;
                }
                if (key.name === "down" || key.name === "j") {
                    p.cursor = Math.min(p.list.length - 1, p.cursor + 1);
                    rerender();
                    return;
                }
                if (key.name === "space" && p.mode === "open") {
                    const c = p.list[p.cursor];
                    if (c)
                        p.sel[c.id] = !p.sel[c.id];
                    rerender();
                    return;
                }
                if (key.name === "return") {
                    if (p.mode === "add") {
                        const c = p.list[p.cursor];
                        if (c)
                            p.sel = { [c.id]: true };
                    }
                    void confirmPicker();
                    return;
                }
            }
            return;
        }
        if (sx.sessionId) {
            const selected = clampIndex(sx.cursor, sx.items.length);
            switch (key.name) {
                case "up":
                case "k":
                    sx.cursor = clampIndex(selected - 1, sx.items.length);
                    rerender();
                    break;
                case "down":
                case "j":
                    sx.cursor = clampIndex(selected + 1, sx.items.length);
                    rerender();
                    break;
                case "l":
                    showLog(sx.sessionId);
                    break;
                case "x":
                    void closeCurrent();
                    break;
                case "a":
                    openPicker("add");
                    break;
                case "r":
                    void retryNow();
                    break;
                case "e": {
                    const it = sx.items[selected];
                    if (!it)
                        break;
                    if (it.t === "hilang") {
                        sx.editingFill = it.hkey;
                        sx.editingTid = null;
                        sx.editT = "";
                        sx.editN = "";
                        sx.editFocus = "t";
                    }
                    else if (it.t === "tx") {
                        if (it.fill) {
                            sx.editingFill = it.fill;
                            sx.editingTid = null;
                            sx.editT = String(it.r.tunai || 0);
                            sx.editN = String(it.r.nontunai || 0);
                            sx.editFocus = "t";
                        }
                        else {
                            sx.editingTid = it.r.tid || null;
                            sx.editingFill = null;
                            sx.editT = String(it.r.tunai || 0);
                            sx.editN = String(it.r.nontunai || 0);
                            sx.editFocus = "t";
                        }
                    }
                    rerender();
                    break;
                }
                case "escape":
                case "h":
                    onBack();
                    break;
            }
            return;
        }
        const selected = clampIndex(sx.histCursor, sx.history.length);
        switch (key.name) {
            case "up":
            case "k":
                sx.histCursor = clampIndex(selected - 1, sx.history.length);
                rerender();
                break;
            case "down":
            case "j":
                sx.histCursor = clampIndex(selected + 1, sx.history.length);
                rerender();
                break;
            case "o":
                openPicker("open");
                break;
            case "l": {
                const sess = sx.history[selected];
                if (sess)
                    showLog(sess.id);
                break;
            }
            case "return": {
                const sess = sx.history[selected];
                if (sess && sess.status !== "open")
                    void reopenSession(sess.id);
                else if (sess)
                    say("session is already active.", "dim");
                rerender();
                break;
            }
            case "d": {
                key.preventDefault();
                const sess = sx.history[selected];
                if (!sess || sess.status === "open")
                    break;
                if (sx.pendingDelete === sess.id)
                    void deleteSession(sess.id);
                else {
                    sx.pendingDelete = sess.id;
                    say("delete session? press d again to confirm.", "bad");
                    rerender();
                }
                break;
            }
            case "escape":
            case "h":
                onBack();
                break;
        }
    });
    if (s.log) {
        const log = s.log;
        const selected = log.events[log.cursor];
        const lines = Math.max(1, Math.min(6, Math.floor((dims.height - 5) / 3)));
        const first = Math.max(0, Math.min(log.cursor - Math.floor(lines / 2), log.events.length - lines));
        return (_jsxs("box", { flexGrow: 1, minHeight: 0, flexDirection: "column", children: [_jsx("text", { flexShrink: 0, fg: T.text, attributes: TextAttributes.BOLD, children: clip(`activity log · ${log.id}`, width) }), log.warning ? _jsx("text", { flexShrink: 0, fg: T.warn, children: clip("warning: some activity could not be read", width) }) : null, selected ? (_jsxs(_Fragment, { children: [log.events.slice(first, first + lines).map((entry, i) => {
                            const on = first + i === log.cursor;
                            return (_jsx("text", { flexShrink: 0, fg: on ? T.accent : T.dim, attributes: on ? TextAttributes.BOLD : undefined, children: clip(`${on ? ">" : " "} ${entry.event}  ${entry.at}`, width) }, first + i));
                        }), _jsx("text", { flexShrink: 0, fg: T.faint, children: selected.at }), _jsx("scrollbox", { flexBasis: 0, flexGrow: 1, flexShrink: 1, minHeight: 0, width: "100%", focused: true, children: _jsx("text", { fg: T.text, wrapMode: "char", children: JSON.stringify(selected.details, null, 2) }) }, log.cursor)] })) : (_jsx("box", { flexGrow: 1, children: _jsx("text", { fg: T.faint, children: log.warning ? "no readable activity" : "no activity recorded" }) })), s.msg.t === LOG_SAVE_WARNING ? _jsx(Msg, { text: clip(s.msg.t, width), tone: s.msg.tone }) : null, _jsx("text", { flexShrink: 0, fg: T.faint, children: clip("j/k event · ↑/↓ PgUp/PgDn scroll · Esc/h back", width) })] }));
    }
    if (s.picker) {
        const p = s.picker;
        return (_jsxs("box", { flexDirection: "column", flexGrow: 1, children: [_jsx("text", { fg: T.text, attributes: TextAttributes.BOLD, children: p.mode === "open" ? "select computers — online only" : "add pc — online only" }), _jsx("box", { flexGrow: 1, flexDirection: "column", paddingTop: 1, children: p.list === null ? (_jsx("text", { fg: T.dim, children: "checking PCs..." })) : !p.list.length ? (_jsx("text", { fg: T.dim, children: "no PCs online. check wifi or add one in PCs (3)." })) : (p.list.map((c, i) => (_jsxs("box", { flexDirection: "row", children: [_jsx("text", { fg: i === p.cursor ? T.accent : T.faint, children: i === p.cursor ? ">" : " " }), _jsx("text", { fg: i === p.cursor ? T.text : T.dim, children: " " + clip(`${p.mode === "open" ? `[${p.sel[c.id] ? "x" : " "}] ` : ""}${c.name}  ${c.base}`, width - 2) })] }, c.id)))) }), _jsx("text", { fg: T.faint, children: clip(p.mode === "open" ? "space toggle · enter start · esc back" : "enter add · esc back", width) })] }));
    }
    if (!s.sessionId) {
        return (_jsxs("box", { flexDirection: "column", flexGrow: 1, children: [_jsxs("box", { flexDirection: "row", justifyContent: "space-between", children: [_jsx("text", { fg: T.text, attributes: TextAttributes.BOLD, children: "session history" }), _jsx("text", { fg: T.faint, children: "o new session" })] }), _jsx("box", { flexGrow: 1, flexDirection: "column", paddingTop: 1, children: s.history.length ? (s.history.slice(histStart, histStart + histLines).map((h, i) => {
                        const on = histStart + i === histCursor;
                        const spec = [
                            { key: "state", min: 8, text: h.status === "open" ? "[open]" : "[closed]" },
                            { key: "when", min: 16, text: String(h.started_at || "").replace("T", " ").slice(0, 16) },
                            { key: "tx", min: 5, align: "right", text: `${h.count || 0} tx` },
                            { key: "pcs", min: 5, flex: 1, text: pcLabel(h.pcs) },
                            { key: "flag", min: 0, text: h.complete ? "" : "incomplete" },
                        ];
                        return _jsx(Row, { on: on, bad: !h.complete, width: width, spec: spec }, h.id);
                    })) : (_jsx("text", { fg: T.faint, children: "history is empty \u2014 press o to open a session." })) }), _jsx(Msg, { text: s.msg.t, tone: s.msg.tone }), _jsx("text", { fg: T.faint, children: clip("l log · j/k move · enter resume · d delete (2x) · o new", width) })] }));
    }
    const kpis = [
        { label: "tx", value: String(s.totals.count) },
        { label: "total", value: rupiah(s.totals.all) },
        { label: "cash", value: rupiah(s.totals.tunai) },
        { label: "noncash", value: rupiah(s.totals.nontunai) },
    ];
    const closeHint = innerWidth < 40 ? "x close" : "x close session";
    const pcRoom = Math.max(0, innerWidth - closeHint.length - 10);
    return (_jsxs("box", { flexDirection: "column", flexGrow: 1, children: [_jsxs(Panel, { title: "session", children: [_jsxs("box", { flexDirection: "row", justifyContent: "space-between", children: [_jsxs("box", { flexDirection: "row", gap: 1, children: [_jsx("text", { fg: T[statusTone(s.status)], attributes: TextAttributes.BOLD, children: `[${s.status}]` }), _jsx("text", { fg: T.dim, children: clip(pcLabel(s.pcs), pcRoom) })] }), _jsx("text", { fg: T.faint, children: closeHint })] }), _jsx(KpiGrid, { items: kpis, width: innerWidth, cols: 2 })] }), _jsxs(Panel, { title: "transactions", grow: true, children: [_jsx("box", { flexGrow: 1, flexDirection: "column", children: !s.items.length ? (_jsx("text", { fg: T.faint, children: clip("no transactions in this session yet.", innerWidth) })) : (visible.map((it, i) => {
                            const idx = start + i;
                            const on = idx === cursor;
                            const isEditing = it.t === "hilang" ? s.editingFill === it.hkey : it.fill ? s.editingFill === it.fill : s.editingTid !== null && s.editingTid === it.r.tid;
                            return (_jsxs("box", { flexDirection: "column", children: [_jsx(Row, { on: on, bad: it.t === "hilang", width: innerWidth, spec: txSpec(it, innerWidth < 40) }), isEditing ? (_jsxs("box", { flexDirection: "row", children: [_jsx("text", { children: " " }), _jsx("text", { fg: s.editFocus === "t" ? T.text : T.dim, children: "T:" }), _jsx("text", { fg: T.text, children: s.editT + (s.editFocus === "t" ? "█" : "") }), _jsx("text", { fg: s.editFocus === "n" ? T.text : T.dim, children: " NT:" }), _jsx("text", { fg: T.text, children: s.editN + (s.editFocus === "n" ? "█" : "") }), _jsx("text", { fg: T.faint, children: "  " + clip("enter save · tab switch · esc cancel", Math.max(0, innerWidth - 10 - s.editT.length - s.editN.length)) })] })) : null] }, it.t === "hilang" ? "h" + it.hkey : it.fill || it.r.tid || "tx" + idx));
                        })) }), _jsx(Msg, { text: clip(s.msg.t, innerWidth), tone: s.msg.tone })] })] }));
}
