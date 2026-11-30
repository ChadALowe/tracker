// Per-person tracking hours: someone with their own hours is only checked, and
// only has Offline time counted, inside those hours.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { runCycle } from "../src/worker.js";

function fakeD1() {
    const db = new DatabaseSync(":memory:");
    const wrap = (sql, params = []) => ({
        sql, params,
        bind: (...p) => wrap(sql, p),
        async all() { return { results: db.prepare(sql).all(...params) }; },
        async run() { const r = db.prepare(sql).run(...params); return { meta: { changes: Number(r.changes) } }; },
        exec() { return /^\s*(SELECT|WITH)/i.test(sql) ? { results: db.prepare(sql).all(...params) } : (() => { const r = db.prepare(sql).run(...params); return { meta: { changes: Number(r.changes) }, results: [] }; })(); }
    });
    return {
        raw: db,
        prepare: (sql) => wrap(sql),
        async batch(stmts) {
            db.exec("BEGIN");
            try { const out = stmts.map((s) => s.exec()); db.exec("COMMIT"); return out; }
            catch (e) { db.exec("ROLLBACK"); throw e; }
        }
    };
}

const TEAM = "aaaaaaaa-0000-0000-0000-00000000000a";
const OWN = "aaaaaaaa-0000-0000-0000-00000000000b";

test("a person with their own hours is only tracked inside them", async () => {
    const DB = fakeD1();
    const env = { DB, AZURE_TENANT_ID: "t", AZURE_CLIENT_ID: "c", AZURE_CLIENT_SECRET: "s", GRAPH_BASE_URL: "https://g", LOGIN_BASE_URL: "https://l" };
    let now = Date.parse("2026-11-30T07:00:00Z"); // Monday, GMT
    await runCycle(env, now);
    DB.raw.prepare("INSERT INTO people (id, display_name, added_at) VALUES (?, 'Team', ?), (?, 'Own', ?)").run(TEAM, now, OWN, now);
    const own = { timezone: "Europe/London", days: { mon: { on: true, start: "10:00", end: "11:00" } } };
    DB.raw.prepare("INSERT INTO meta (key, value) VALUES ('person_schedules', ?)").run(JSON.stringify({ [OWN]: own }));
    // Mark the backfill as done so it doesn't run.
    DB.raw.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('backfill_offline_2026_11_30', '{}')").run();

    const realFetch = globalThis.fetch;
    const asked = [];
    globalThis.fetch = async (url, init) => {
        if (String(url).includes("/token")) return new Response(JSON.stringify({ access_token: "x", expires_in: 3600 }));
        const { ids } = JSON.parse(init.body);
        asked.push({ at: now, ids });
        return new Response(JSON.stringify({ value: ids.map((id) => ({ id, availability: id === OWN ? "Offline" : "Available" })) }));
    };
    try {
        for (; now < Date.parse("2026-11-30T17:30:00Z"); now += 60000) await runCycle(env, now);
    } finally { globalThis.fetch = realFetch; }

    const span = (id) => {
        const rows = DB.raw.prepare("SELECT MIN(s) a, MAX(e) b, SUM(e - s) t FROM segments WHERE user_id = ?").get(id);
        return { from: new Date(rows.a).toISOString().slice(11, 16), to: new Date(rows.b).toISOString().slice(11, 16), minutes: rows.t / 60000 };
    };
    assert.deepEqual(span(TEAM), { from: "08:30", to: "16:30", minutes: 480 });
    // Offline the whole time, but only counted inside their own 10:00-11:00.
    assert.deepEqual(span(OWN), { from: "10:00", to: "11:00", minutes: 60 });
    const ownChecks = asked.filter((x) => x.ids.includes(OWN)).map((x) => new Date(x.at).toISOString().slice(11, 16));
    assert.equal(ownChecks[0], "10:00");
    assert.equal(ownChecks[ownChecks.length - 1], "10:59");
});
