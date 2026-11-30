// The one-off fill-in of 30 Nov 2026's Offline time.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { runCycle } from "../src/worker.js";

function fakeD1() {
    const db = new DatabaseSync(":memory:");
    const wrap = (sql, params = []) => ({
        sql, params, bind: (...p) => wrap(sql, p),
        async all() { return { results: db.prepare(sql).all(...params) }; },
        async run() { const r = db.prepare(sql).run(...params); return { meta: { changes: Number(r.changes) } }; },
        exec() { return /^\s*(SELECT|WITH)/i.test(sql) ? { results: db.prepare(sql).all(...params) } : (() => { const r = db.prepare(sql).run(...params); return { meta: { changes: Number(r.changes) }, results: [] }; })(); }
    });
    return { raw: db, prepare: (s) => wrap(s), async batch(st) { db.exec("BEGIN"); try { const o = st.map((x) => x.exec()); db.exec("COMMIT"); return o; } catch (e) { db.exec("ROLLBACK"); throw e; } } };
}

const t = (hhmm) => Date.parse(`2026-11-30T${hhmm}:00Z`); // UK time = UTC in November
const A = "aaaaaaaa-0000-0000-0000-00000000000a", B = "aaaaaaaa-0000-0000-0000-00000000000b", C = "aaaaaaaa-0000-0000-0000-00000000000c";

test("fills this morning's Offline stretches once, without double-counting", async () => {
    const DB = fakeD1();
    const env = { DB }; // no Microsoft secrets: the check itself just records an error, which is fine here
    globalThis.fetch = async () => new Response("{}", { status: 500 });
    await runCycle(env, t("06:00")); // creates tables (and runs the backfill before the window: nothing to add)
    DB.raw.exec("DELETE FROM meta WHERE key = 'backfill_offline_2026_11_30'");
    for (const id of [A, B, C]) DB.raw.prepare("INSERT INTO people (id, display_name, added_at) VALUES (?, ?, 0)").run(id, id.slice(-1));
    const seg = DB.raw.prepare("INSERT INTO segments (user_id, s, e, st, adj) VALUES (?, ?, ?, ?, 0)");
    const log = DB.raw.prepare("INSERT INTO logs (ts, user_id, from_av, to_av) VALUES (?, ?, ?, ?)");
    // A: the case from the screenshot — Friday ended Available, Offline at 08:30, Available 08:41.
    log.run(t("08:30") + 4000, A, "Available", "Offline"); log.run(t("08:41"), A, "Offline", "Available");
    seg.run(A, t("08:41"), t("09:40"), "Available");
    // B: started Offline (no 08:30 log), on at 09:05, signed out 11:00–11:20.
    log.run(t("09:05"), B, "Offline", "Busy"); log.run(t("11:00"), B, "Busy", "Offline"); log.run(t("11:20"), B, "Offline", "Available");
    seg.run(B, t("09:05"), t("11:00"), "Busy"); seg.run(B, t("11:20"), t("11:40"), "Available");
    // C: Offline 08:50–09:10, but the new code already recorded 09:00–09:10.
    log.run(t("08:50"), C, "Available", "Offline"); log.run(t("09:10"), C, "Offline", "Available");
    seg.run(C, t("08:30"), t("08:50"), "Available"); seg.run(C, t("09:00"), t("09:10"), "Offline"); seg.run(C, t("09:10"), t("11:40"), "Available");

    await runCycle(env, t("11:41"));
    await runCycle(env, t("11:42")); // second run must not add anything again

    const offline = (id) => DB.raw.prepare("SELECT s, e FROM segments WHERE user_id = ? AND st = 'Offline' ORDER BY s").all(id)
        .map((r) => [new Date(r.s).toISOString().slice(11, 16), new Date(r.e).toISOString().slice(11, 16)]);
    assert.deepEqual(offline(A), [["08:30", "08:41"]]);
    assert.deepEqual(offline(B), [["08:30", "09:05"], ["11:00", "11:20"]]);
    assert.deepEqual(offline(C), [["08:50", "09:00"], ["09:00", "09:10"]]);
    const flag = JSON.parse(DB.raw.prepare("SELECT value FROM meta WHERE key = 'backfill_offline_2026_11_30'").get().value);
    assert.equal(flag.added.length, 4);
});
