// Tests for the Microsoft (Outlook) mailbox connection. Run: node --test test/
// D1 is stood in for by node:sqlite; Microsoft's token and Graph endpoints by a
// fake fetch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import { gmailToKql, saveMsToken, msStatus } from "../functions/api/ms/_lib.js";
import { onRequestGet as search } from "../functions/api/ms/search.js";
import { onRequestGet as message } from "../functions/api/ms/message.js";
import { onRequestGet as calendar } from "../functions/api/ms/calendar.js";
import { onRequestGet as status } from "../functions/api/ms/status.js";

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    async run() { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
    async all() { return { results: db.prepare(sql).all(...args) }; },
    async first() { return db.prepare(sql).get(...args) || null; },
  });
  return { raw: db, prepare: (sql) => stmt(sql) };
}
const ENV = () => ({ DB: fakeD1(), MS_CLIENT_ID: "cid", MS_CLIENT_SECRET: "sec", RECAP_ENC_KEY: "k".repeat(40) });
const req = (path) => ({ request: new Request("https://ledger.example" + path) });

test("gmailToKql translates Gmail-style queries for Outlook", () => {
  assert.equal(gmailToKql('from:outwardbound.org board after:2026/09/01'), "from:outwardbound.org board received>=2026-09-01");
  assert.equal(gmailToKql('"Outward Bound USA" OR OBUSA before:2027/01/01 has:attachment'), "Outward Bound USA OR OBUSA received<2027-01-01 hasattachments:true");
  assert.equal(gmailToKql('board -from:family.com in:inbox label:x'), "board");
});

test("status, search, message and calendar through Graph with token refresh", async () => {
  const env = ENV();
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    url = String(url); calls.push(url);
    if (url.includes("/oauth2/v2.0/token")) {
      const body = new URLSearchParams(init.body);
      assert.equal(body.get("grant_type"), "refresh_token");
      assert.equal(body.get("refresh_token"), "R1");
      return new Response(JSON.stringify({ access_token: "A1", refresh_token: "R2" }), { status: 200 });
    }
    assert.equal(init.headers.Authorization, "Bearer A1");
    if (url.includes("/me/messages?$search=")) {
      assert.match(decodeURIComponent(url), /\$search="from:outwardbound\.org board"/);
      return new Response(JSON.stringify({ value: [{ id: "AAMkAGI2THVSAAA=", subject: "Board Meeting & OBUSA Staff Dinner 2-19-27", receivedDateTime: "2026-12-03T15:00:00Z",
        from: { emailAddress: { name: "Susie Boeckel", address: "sboeckel@outwardbound.org" } }, toRecipients: [{ emailAddress: { name: "John Pasmore", address: "john@johnpasmore.com" } }],
        bodyPreview: "Greetings Board member Friends: Thank you for sending your travel arrangements" }] }), { status: 200 });
    }
    if (url.includes("/me/messages/AAMkAGI2THVSAAA%3D")) {
      assert.equal(init.headers.Prefer, 'outlook.body-content-type="text"');
      return new Response(JSON.stringify({ id: "AAMkAGI2THVSAAA=", subject: "Board Meeting & OBUSA Staff Dinner 2-19-27", receivedDateTime: "2026-12-03T15:00:00Z",
        from: { emailAddress: { name: "Susie Boeckel", address: "sboeckel@outwardbound.org" } }, toRecipients: [],
        body: { contentType: "text", content: "the Board meeting will end on February 19th at approximately 4:30 PM MT." } }), { status: 200 });
    }
    if (url.includes("/me/calendarView")) {
      return new Response(JSON.stringify({ value: [
        { subject: "OBUSA Board Meeting", start: { dateTime: "2027-02-18T09:00:00.0000000" }, end: { dateTime: "2027-02-19T18:30:00.0000000" }, location: { displayName: "Golden, CO" }, attendees: [], bodyPreview: "", isAllDay: false, isCancelled: false },
        { subject: "Dentist", start: { dateTime: "2027-01-05T09:00:00" }, end: { dateTime: "2027-01-05T10:00:00" }, location: {}, attendees: [], bodyPreview: "", isAllDay: false, isCancelled: false },
        { subject: "OBUSA Board Meeting (old)", start: { dateTime: "2026-09-10T09:00:00" }, end: { dateTime: "2026-09-10T10:00:00" }, location: {}, attendees: [], bodyPreview: "", isAllDay: false, isCancelled: true } ] }), { status: 200 });
    }
    throw new Error("unexpected " + url);
  };
  try {
    // Not connected yet.
    let r = await search({ ...req("/api/ms/search?q=board"), env });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).notConnected, true);
    assert.deepEqual(await (await status({ env })).json(), { configured: true, connected: false });

    await saveMsToken(env, "john@johnpasmore.com", "R1", "Mail.Read Calendars.Read");
    const stored = env.DB.raw.prepare("SELECT enc_refresh FROM ms_auth").get().enc_refresh;
    assert.ok(stored && !stored.includes("R1"), "refresh token stored encrypted");
    assert.equal((await msStatus(env)).email, "john@johnpasmore.com");

    r = await search({ ...req("/api/ms/search?q=" + encodeURIComponent("from:outwardbound.org board") + "&limit=5"), env });
    const sj = await r.json();
    assert.equal(sj.ok, true);
    assert.deepEqual(sj.messages[0], { id: "AAMkAGI2THVSAAA=", date: "2026-12-03", dateISO: "2026-12-03T15:00:00Z", from: "Susie Boeckel <sboeckel@outwardbound.org>",
      to: "John Pasmore <john@johnpasmore.com>", cc: "", subject: "Board Meeting & OBUSA Staff Dinner 2-19-27", snippet: "Greetings Board member Friends: Thank you for sending your travel arrangements" });

    // Microsoft rotated the refresh token (R1 → R2): the new one replaces the stored one, email kept.
    const now = env.DB.raw.prepare("SELECT enc_refresh, ms_email FROM ms_auth").get();
    assert.notEqual(now.enc_refresh, stored);
    assert.equal(now.ms_email, "john@johnpasmore.com");

    // Next call refreshes with R2 — make the fake accept it.
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("/token")) { assert.equal(new URLSearchParams(init.body).get("refresh_token"), "R2"); return new Response(JSON.stringify({ access_token: "A1" }), { status: 200 }); }
      return prevFetch(url, init);
    };
    r = await message({ ...req("/api/ms/message?id=AAMkAGI2THVSAAA="), env });
    const mj = await r.json();
    assert.match(mj.message.body, /February 19th at approximately 4:30 PM MT/);

    r = await calendar({ ...req("/api/ms/calendar?q=OBUSA%20board&ahead=400"), env });
    const cj = await r.json();
    assert.equal(cj.events.length, 1, "matches every word, skips cancelled");
    assert.equal(cj.events[0].summary, "OBUSA Board Meeting");
    assert.equal(cj.events[0].location, "Golden, CO");
    assert.equal(cj.events[0].start, "2027-02-18T09:00 (Eastern)");

    assert.equal((await message({ ...req("/api/ms/message?id=bad%20id!"), env })).status, 400);
  } finally {
    globalThis.fetch = real;
  }
});

test("not configured → status says so and search reports notConnected", async () => {
  const env = { DB: fakeD1() };
  const st = await (await status({ env })).json();
  assert.equal(st.configured, false);
  assert.ok(st.missing.includes("MS_CLIENT_ID"));
  assert.equal((await (await search({ ...req("/api/ms/search?q=x"), env })).json()).notConnected, true);
});
