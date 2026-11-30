// Tests for SMS notes & reminders. Run: node --test test/
// D1 is stood in for by node:sqlite (same SQLite dialect), wrapped in the small
// slice of the D1 API the code uses: prepare().bind().run()/all()/first(), batch().

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHmac } from "node:crypto";

import {
  normalizePhone, splitCode, codeProblem, twilioConfig, twilioSignature, validTwilioRequest, zonedToUtc, zonedParts,
  classify, parseWhen, reminderText, sendDueReminders, interpretWithModel,
  parseRepeat, normalizeRepeat, nextOccurrence, firstOccurrence, describeRepeat,
} from "../functions/api/sms/_lib.js";
import { handle, onRequestPost } from "../functions/api/sms/inbound.js";

const TZ = "America/New_York";

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    async run() {
      const r = db.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
    async all() { return { results: db.prepare(sql).all(...args) }; },
    async first() { return db.prepare(sql).get(...args) || null; },
  });
  return {
    raw: db,
    prepare: (sql) => stmt(sql),
    async batch(list) { for (const s of list) await s.run(); },
  };
}

// 10:00am ET on Wednesday 11 Nov 2026 (EST, UTC-5).
const NOW = new Date("2026-11-11T15:00:00Z");
const et = (d) => { const p = zonedParts(d, TZ); return [p.y, p.m, p.d, p.h, p.min]; };

test("normalizePhone", () => {
  assert.equal(normalizePhone("(555) 123-4567"), "+15551234567");
  assert.equal(normalizePhone("+1 555 123 4567"), "+15551234567");
  assert.equal(normalizePhone("(339) 300-5973"), "+13393005973");
});

test("splitCode reads a leading code only when it is registered", () => {
  const codes = new Set(["jp7", "ops"]);
  assert.deepEqual(splitCode("jp7 remind me at 3pm", codes), { code: "jp7", rest: "remind me at 3pm" });
  assert.deepEqual(splitCode("JP7: list", codes), { code: "jp7", rest: "list" });
  assert.deepEqual(splitCode("#jp7 note", codes), { code: "jp7", rest: "note" });
  assert.deepEqual(splitCode("jp7", codes), { code: "jp7", rest: "" });
  assert.deepEqual(splitCode("jp77 hello", codes), { code: null, rest: "jp77 hello" });
  assert.deepEqual(splitCode("remind me at 3pm", codes), { code: null, rest: "remind me at 3pm" });
});

test("codeProblem rejects bad and reserved codes", () => {
  assert.equal(codeProblem("jp7"), "");
  assert.match(codeProblem("j"), /2–12/);
  assert.match(codeProblem("jp-7"), /2–12/);
  assert.match(codeProblem("remind"), /command word/);
});

test("Twilio signature matches a reference HMAC-SHA1 of url + sorted params", async () => {
  // Spec: https://www.twilio.com/docs/usage/security#validating-requests
  const url = "https://example.com/myapp.php?foo=1&bar=2";
  const params = { To: "+18005551212", CallSid: "CA1234567890ABCDE", Digits: "1234", From: "+12349013030", Caller: "+12349013030" };
  const data = url + "CallSidCA1234567890ABCDE" + "Caller+12349013030" + "Digits1234" + "From+12349013030" + "To+18005551212";
  const expected = createHmac("sha1", "12345").update(data).digest("base64");
  assert.equal(await twilioSignature("12345", url, params), expected);
  assert.equal(await validTwilioRequest("12345", url, params, expected), true);
  assert.equal(await validTwilioRequest("wrong", url, params, expected), false);
  assert.equal(await validTwilioRequest("12345", url, params, "bad"), false);
  assert.equal(await validTwilioRequest("12345", url, params, null), false);
});

test("zonedToUtc handles EST and EDT", () => {
  assert.equal(zonedToUtc(2026, 11, 12, 9, 0, TZ).toISOString(), "2026-11-12T14:00:00.000Z");
  assert.equal(zonedToUtc(2026, 7, 1, 9, 0, TZ).toISOString(), "2026-07-01T13:00:00.000Z");
});

test("classify", () => {
  assert.equal(classify("list").command, "list");
  assert.equal(classify("cancel 12").id, 12);
  assert.equal(classify("Remind me tomorrow at 9am to call Scott").kind, "reminder");
  assert.equal(classify("reminder: send the deck friday").kind, "reminder");
  assert.equal(classify("Howard U wants a pilot in Jan").kind, "note");
});

test("parseWhen reads common shapes in ET", () => {
  assert.equal(parseWhen("remind me in 20 minutes", NOW, TZ).toISOString(), "2026-11-11T15:20:00.000Z");
  assert.deepEqual(et(parseWhen("remind me in 2 hours", NOW, TZ)), [2026, 11, 11, 12, 0]);
  assert.deepEqual(et(parseWhen("remind me tomorrow at 9am to call Scott", NOW, TZ)), [2026, 11, 12, 9, 0]);
  assert.deepEqual(et(parseWhen("remind me tomorrow to call Scott", NOW, TZ)), [2026, 11, 12, 9, 0]);
  assert.deepEqual(et(parseWhen("remind me at 3pm", NOW, TZ)), [2026, 11, 11, 15, 0]);
  assert.deepEqual(et(parseWhen("remind me at 3", NOW, TZ)), [2026, 11, 11, 15, 0]);
  assert.deepEqual(et(parseWhen("remind me at 9am", NOW, TZ)), [2026, 11, 12, 9, 0], "passed today → tomorrow");
  assert.deepEqual(et(parseWhen("remind me tonight", NOW, TZ)), [2026, 11, 11, 20, 0]);
  assert.deepEqual(et(parseWhen("remind me friday 2:30pm", NOW, TZ)), [2026, 11, 13, 14, 30]);
  assert.deepEqual(et(parseWhen("remind me wednesday", NOW, TZ)), [2026, 11, 18, 9, 0], "same weekday → next week");
  assert.deepEqual(et(parseWhen("remind me 12/1 at 10am", NOW, TZ)), [2026, 12, 1, 10, 0]);
  assert.equal(parseWhen("remind me to call Scott", NOW, TZ), null);
});

test("reminderText strips the scaffolding", () => {
  assert.equal(reminderText("Remind me tomorrow at 9am to call Scott"), "call Scott");
  assert.equal(reminderText("remind me in 2 hours to send Barika the deck"), "send Barika the deck");
  assert.equal(reminderText("Reminder: follow up with Spelman friday"), "follow up with Spelman");
});

test("handle(): notes, reminders, list, cancel", async () => {
  const env = { DB: fakeD1() };
  const { ensureSmsSchema } = await import("../functions/api/sms/_lib.js");
  await ensureSmsSchema(env);
  const u = "john@latimer.ai", ph = "+15551234567";

  // Replies match the samples registered with carriers word for word.
  assert.equal(await handle(env, u, ph, "Howard wants a pilot in Jan", NOW), "Latimer: Saved note #1. Reply STOP to opt out.");
  const r = await handle(env, u, ph, "remind me tomorrow at 9am to call Scott", NOW);
  assert.equal(r, "Latimer: Got it, I'll text you Thu, Nov 12, 9:00 AM: call Scott (#2). Reply \"cancel 2\" to stop it, STOP to opt out.");
  assert.match(await handle(env, u, ph, "remind me to call Scott", NOW), /couldn't tell when/);

  const list = await handle(env, u, ph, "list", NOW);
  assert.match(list, /^Latimer: Your reminders: #2 Thu, Nov 12, 9:00 AM - call Scott\. Latest notes: /);
  assert.match(list, /#1 Howard wants a pilot/);
  assert.match(await handle(env, u, ph, "help", NOW), /^Latimer\.AI notes & reminders\..*Reply STOP to opt out\.$/);
  assert.match(await handle({ ...env, SMS_SUPPORT_CONTACT: "help@example.com" }, u, ph, "help", NOW), /Help: help@example\.com\./);

  assert.equal(await handle(env, "other@latimer.ai", ph, "cancel 2", NOW), "Latimer: No pending reminder #2.");
  assert.equal(await handle(env, u, ph, "cancel 2", NOW), "Latimer: Cancelled reminder #2.");
  assert.equal(env.DB.raw.prepare("SELECT status FROM sms_notes WHERE id = 2").get().status, "cancelled");
});

// Signed POST to /api/sms/inbound, as Twilio would send it.
const HOOK = "https://ledger.example/api/sms/inbound";
async function inbound(env, params, sig) {
  const request = new Request(HOOK, {
    method: "POST",
    body: new URLSearchParams(params),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": sig ?? (await twilioSignature("tok", HOOK, params)) },
  });
  const res = await onRequestPost({ request, env });
  return { status: res.status, xml: await res.text() };
}
async function routedEnv(extra = {}) {
  const env = { DB: fakeD1(), TWILIO_AUTH_TOKEN: "tok", ...extra };
  const { ensureSmsSchema } = await import("../functions/api/sms/_lib.js");
  await ensureSmsSchema(env);
  const ins = env.DB.raw.prepare("INSERT INTO sms_routes (code, user_email, phone, forward_url, label) VALUES (?,?,?,?,?)");
  ins.run("jp7", "john@latimer.ai", "+15551234567", null, null);
  ins.run("bk", "barika@latimer.ai", null, null, null);
  ins.run("ops", null, null, "https://ops.example/sms", "Ops bot");
  return env;
}

test("inbound: people are known by phone; codes are optional", async () => {
  const env = await routedEnv();
  const JP = "+15551234567", STRANGER = "+19998887777";

  assert.equal((await inbound(env, { From: JP, Body: "hi" }, "forged")).status, 403);

  // JP's registered phone, no code → saved under JP.
  const ok = await inbound(env, { From: JP, Body: "note to self <b>&</b>" });
  assert.match(ok.xml, /<Message>Latimer: Saved note #1\. Reply STOP to opt out\.<\/Message>/);
  assert.deepEqual({ ...env.DB.raw.prepare("SELECT user_email, body FROM sms_notes WHERE id = 1").get() },
    { user_email: "john@latimer.ai", body: "note to self <b>&</b>" });

  // JP's phone with his code also works; the code is stripped.
  await inbound(env, { From: JP, Body: "jp7 remind me in 2 hours to call Scott" });
  assert.equal(env.DB.raw.prepare("SELECT remind_text FROM sms_notes WHERE id = 2").get().remind_text, "call Scott");

  // From another phone, the code is how JP is recognised; replies go to that phone.
  const away = await inbound(env, { From: STRANGER, Body: "jp7 remind me in 1 hour to pay invoice" });
  assert.match(away.xml, /jp7 cancel 3/);
  assert.deepEqual({ ...env.DB.raw.prepare("SELECT user_email, phone FROM sms_notes WHERE id = 3").get() },
    { user_email: "john@latimer.ai", phone: STRANGER });

  // Barika has a code but no phone → her code works from any phone.
  await inbound(env, { From: STRANGER, Body: "bk call Spelman" });
  assert.equal(env.DB.raw.prepare("SELECT user_email FROM sms_notes WHERE id = 4").get().user_email, "barika@latimer.ai");

  // Unregistered phone, no code → silence, nothing stored.
  assert.doesNotMatch((await inbound(env, { From: STRANGER, Body: "hello" })).xml, /<Message>/);

  // Empty text from JP's phone → help without a code prefix.
  assert.match((await inbound(env, { From: JP, Body: "" })).xml, /&quot;remind me tomorrow 9am/);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) n FROM sms_notes").get().n, 4);
});

test("inbound: another app's code is forwarded, re-signed, and its reply relayed", async () => {
  const env = await routedEnv();
  const realFetch = globalThis.fetch;
  let got = null;
  globalThis.fetch = async (url, init) => {
    got = { url, sig: init.headers["X-Twilio-Signature"], params: Object.fromEntries(new URLSearchParams(init.body)) };
    return new Response("<Response><Message>ops ok</Message></Response>", { headers: { "Content-Type": "text/xml" } });
  };
  try {
    const r = await inbound(env, { From: "+15551234567", Body: "ops status please", MessageSid: "SM1" });
    assert.equal(r.xml, "<Response><Message>ops ok</Message></Response>");
    assert.equal(got.url, "https://ops.example/sms");
    assert.equal(got.params.Body, "status please");
    assert.equal(got.sig, await twilioSignature("tok", "https://ops.example/sms", got.params), "re-signed for the target URL");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("inbound: texts from unregistered phones go to the fallback app when one is set", async () => {
  const env = await routedEnv();
  env.DB.raw.prepare("INSERT INTO sms_settings (id, fallback_url) VALUES (1, 'https://legacy.example/hook')").run();
  const realFetch = globalThis.fetch;
  let url = null, body = null;
  globalThis.fetch = async (u, init) => { url = u; body = Object.fromEntries(new URLSearchParams(init.body)).Body; return new Response("<Response/>"); };
  try {
    await inbound(env, { From: "+15551234567", Body: "mine" });
    assert.equal(url, null, "a registered phone is never sent to the fallback");
    await inbound(env, { From: "+19998887777", Body: "plain text" });
    assert.equal(url, "https://legacy.example/hook");
    assert.equal(body, "plain text");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("settings API: saves codes and an encrypted token, never returns the token", async () => {
  const { onRequest } = await import("../functions/api/sms/settings.js");
  const env = { DB: fakeD1(), RECAP_ENC_KEY: "k".repeat(40) };
  const call = async (method, body, who = "john@latimer.ai") => {
    const res = await onRequest({ env, request: new Request("https://ledger.example/api/sms/settings", {
      method, body: body ? JSON.stringify(body) : undefined,
      headers: { "Content-Type": "application/json", "Cf-Access-Authenticated-User-Email": who },
    }) });
    return { status: res.status, j: await res.json() };
  };
  const token = "0123456789abcdef0123456789abcdef";
  let r = await call("PUT", {
    twilio: { accountSid: "AC" + "a".repeat(32), authToken: token, fromNumber: "(339) 300-5973" },
    me: { code: "JP7", phone: "555 123 4567" },
    apps: [{ code: "ops", label: "Ops", forward_url: "https://ops.example/sms" }],
  });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  assert.equal(r.j.twilio.fromNumber, "+13393005973");
  assert.equal(r.j.twilio.hasAuthToken, true);
  const firstConsent = r.j.me.consentAt;
  assert.ok(firstConsent, "saving a phone records consent");
  assert.deepEqual(r.j.me, { code: "jp7", phone: "+15551234567", consentAt: firstConsent });
  assert.match(r.j.consentText, /^By saving your number you agree to receive notes and reminder texts from Latimer\.AI\..*Reply STOP to opt out, HELP for help\.$/);
  assert.deepEqual(r.j.apps, [{ code: "ops", label: "Ops", forward_url: "https://ops.example/sms" }]);
  assert.ok(!JSON.stringify(r.j).includes(token), "token never echoed");
  const stored = env.DB.raw.prepare("SELECT enc_auth_token FROM sms_settings").get().enc_auth_token;
  assert.ok(stored && !stored.includes(token), "stored encrypted");
  assert.equal((await twilioConfig(env)).authToken, token, "decrypts for sending");

  // Saving again without a token keeps the saved one.
  await call("PUT", { twilio: { accountSid: "AC" + "a".repeat(32), fromNumber: "+13393005973" } });
  assert.equal((await twilioConfig(env)).authToken, token);

  // Re-saving the same phone keeps the original consent date.
  await new Promise((res) => setTimeout(res, 5));
  r = await call("PUT", { me: { code: "jp7", phone: "+15551234567" } });
  assert.equal(r.j.me.consentAt, firstConsent);

  // Someone else can't take JP's code or an app's code.
  assert.match((await call("PUT", { me: { code: "jp7" } }, "barika@latimer.ai")).j.error, /already in use/);
  assert.match((await call("PUT", { apps: [{ code: "jp7", forward_url: "https://x.example" }] }, "barika@latimer.ai")).j.error, /personal code/);
  assert.match((await call("PUT", { me: { code: "remind" } }, "barika@latimer.ai")).j.error, /command word/);
  assert.match((await call("PUT", { me: { phone: "(555) 123-4567" } }, "barika@latimer.ai")).j.error, /already registered/);

  // Phone only, no code, is a full registration.
  r = await call("PUT", { me: { phone: "+15557654321" } }, "barika@latimer.ai");
  assert.equal(r.j.me.phone, "+15557654321");
  assert.equal(r.j.me.code, "");
  assert.ok(r.j.me.consentAt);

  // Env vars win over Settings.
  env.TWILIO_AUTH_TOKEN = "f".repeat(32);
  assert.equal((await twilioConfig(env)).authToken, "f".repeat(32));
});

test("sendDueReminders sends once, retries failures, gives up after 3", async () => {
  const env = { DB: fakeD1(), TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "tok", TWILIO_FROM_NUMBER: "+18005550000" };
  const { ensureSmsSchema } = await import("../functions/api/sms/_lib.js");
  await ensureSmsSchema(env);
  const ins = env.DB.raw.prepare(
    "INSERT INTO sms_notes (user_email, phone, body, kind, remind_text, remind_at, status, created_at) VALUES (?,?,?,?,?,?,?,?)"
  );
  ins.run("j", "+15551234567", "b1", "reminder", "call Scott", "2026-11-11T14:59:00.000Z", "pending", NOW.toISOString());
  ins.run("j", "+15551234567", "b2", "reminder", "later", "2026-11-11T16:00:00.000Z", "pending", NOW.toISOString());

  const sent = [];
  let fail = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    if (fail) return new Response(JSON.stringify({ message: "nope" }), { status: 400 });
    sent.push(Object.fromEntries(new URLSearchParams(init.body)));
    return new Response(JSON.stringify({ sid: "SM1" }), { status: 201 });
  };
  try {
    assert.deepEqual(await sendDueReminders(env, NOW), [{ id: 1, sent: true, next: null }]);
    assert.deepEqual(sent, [{ To: "+15551234567", Body: "Latimer: Reminder: call Scott", From: "+18005550000" }]);
    assert.deepEqual(await sendDueReminders(env, NOW), [], "already sent → not resent");

    fail = true;
    const later = new Date("2026-11-11T16:01:00Z");
    for (let i = 0; i < 3; i++) await sendDueReminders(env, later);
    const row = env.DB.raw.prepare("SELECT status, attempts, detail FROM sms_notes WHERE id = 2").get();
    assert.equal(row.status, "error");
    assert.equal(row.attempts, 3);
    assert.match(row.detail, /twilio 400 nope/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("interpretWithModel: Haiku 5.5 request shape, ET conversion, and fallbacks", async () => {
  const realFetch = globalThis.fetch;
  let sent = null, reply = null;
  globalThis.fetch = async (url, init) => {
    sent = { url, headers: init.headers, body: JSON.parse(init.body) };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    assert.equal(await interpretWithModel({}, "remind me monday afternoon", NOW, TZ), null, "no key → rules only");
    assert.equal(sent, null);

    const env = { ANTHROPIC_API_KEY: "sk-test" };
    reply = { stop_reason: "end_turn", content: [{ type: "text", text: '{"text":"call Scott","local":"2026-11-16T14:00"}' }] };
    const m = await interpretWithModel(env, "remind me monday afternoon to call Scott", NOW, TZ);
    assert.equal(sent.url, "https://api.anthropic.com/v1/messages");
    assert.equal(sent.headers["x-api-key"], "sk-test");
    assert.equal(sent.body.model, "claude-haiku-5-5");
    assert.deepEqual(sent.body.thinking, { type: "disabled" });
    assert.ok(sent.body.max_tokens >= 512);
    assert.match(sent.body.system, /afternoon = 14:00/);
    assert.equal(m.text, "call Scott");
    assert.equal(m.at.toISOString(), "2026-11-16T19:00:00.000Z", "Mon 2pm EST");

    // Another model via SMS_MODEL keeps its own thinking default.
    await interpretWithModel({ ...env, SMS_MODEL: "claude-sonnet-5-5" }, "remind me friday", NOW, TZ);
    assert.equal(sent.body.thinking, undefined);

    // Refusals, junk and past times fall back to the rule parser (null / no time).
    reply = { stop_reason: "refusal", content: [] };
    assert.equal(await interpretWithModel(env, "x", NOW, TZ), null);
    reply = { stop_reason: "end_turn", content: [{ type: "text", text: "sorry" }] };
    assert.equal(await interpretWithModel(env, "x", NOW, TZ), null);
    reply = { stop_reason: "end_turn", content: [{ type: "text", text: '{"text":"old","local":"2026-11-01T09:00"}' }] };
    assert.equal((await interpretWithModel(env, "remind me to old", NOW, TZ)).at, null);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---- repeating reminders -------------------------------------------------------------
// NOW is Wed 11 Nov 2026, 10:00 AM ET.

test("parseRepeat reads common repeat phrases", () => {
  const r = (t) => parseRepeat(t, NOW, TZ);
  assert.deepEqual(r("remind me every 12 hours starting at 8:30am tomorrow to take my meds").repeat, { every_minutes: 720 });
  assert.deepEqual(r("remind me every weekday at 9am to check the pipeline").repeat, { days: [1, 2, 3, 4, 5], times: ["09:00"] });
  assert.deepEqual(r("remind me every Monday at 2pm to send the report").repeat, { days: [1], times: ["14:00"] });
  assert.deepEqual(r("remind me every monday and thursday at 2pm to stand up").repeat, { days: [1, 4], times: ["14:00"] });
  assert.deepEqual(r("remind me daily at 10pm for 2 weeks to stretch"), { repeat: { days: [0, 1, 2, 3, 4, 5, 6], times: ["22:00"] }, untilDays: 14, untilDate: null });
  assert.deepEqual(r("remind me every 30 min to stand up").repeat, { every_minutes: 30 });
  assert.deepEqual(r("remind me every other day to water the plants").repeat, { every_minutes: 2880 });
  assert.deepEqual(r("remind me every night to lock up").repeat, { days: [0, 1, 2, 3, 4, 5, 6], times: ["20:00"] });
  assert.equal(r("remind me every day until 12/1 to log hours").untilDate.toISOString(), "2026-12-02T04:59:00.000Z");
  // Not repeats:
  assert.equal(r("remind me monday to email every board member"), null);
  assert.equal(r("remind me tomorrow to call everyone"), null);
  assert.equal(r("remind me friday at 3pm to call Scott"), null);
});

test("normalizeRepeat turns day-dividing intervals into wall-clock times and rejects junk", () => {
  const anchor = zonedToUtc(2026, 11, 12, 8, 30, TZ);
  assert.deepEqual(normalizeRepeat({ every_minutes: 720 }, anchor, TZ), { days: [0, 1, 2, 3, 4, 5, 6], times: ["08:30", "20:30"] });
  assert.deepEqual(normalizeRepeat({ every_minutes: 480 }, anchor, TZ).times, ["00:30", "08:30", "16:30"]);
  assert.deepEqual(normalizeRepeat({ every_minutes: 100 }, anchor, TZ), { every_minutes: 100 }, "doesn't divide a day");
  assert.equal(normalizeRepeat({ every_minutes: 90 }, anchor, TZ).times.length, 16, "divides a day → 16 fixed times");
  assert.deepEqual(normalizeRepeat({ days: [5, 1, 1], times: ["14:00", "9:00", "09:00"] }, anchor, TZ), { days: [1, 5], times: ["09:00", "14:00"] });
  assert.equal(normalizeRepeat({ every_minutes: 5 }, anchor, TZ), null, "too frequent");
  assert.equal(normalizeRepeat({ days: [], times: ["09:00"] }, anchor, TZ), null);
  assert.equal(normalizeRepeat({ days: [1], times: ["25:00"] }, anchor, TZ), null);
  assert.equal(normalizeRepeat("every day", anchor, TZ), null);
});

test("nextOccurrence keeps local times across DST and handles weekdays", () => {
  const daily830 = { days: [0, 1, 2, 3, 4, 5, 6], times: ["08:30", "20:30"] };
  // DST starts Sun 14 Mar 2027: 8:30 AM stays 8:30 AM local (13:30Z → 12:30Z).
  const sat = zonedToUtc(2027, 3, 13, 8, 30, TZ);
  assert.deepEqual(et(nextOccurrence(daily830, sat, TZ)), [2027, 3, 13, 20, 30]);
  const n2 = nextOccurrence(daily830, nextOccurrence(daily830, sat, TZ), TZ);
  assert.deepEqual(et(n2), [2027, 3, 14, 8, 30]);
  assert.equal(n2.toISOString(), "2027-03-14T12:30:00.000Z");
  // Weekdays from Friday 9:00 → Monday 9:00.
  const fri = zonedToUtc(2026, 11, 13, 9, 0, TZ);
  assert.deepEqual(et(nextOccurrence({ days: [1, 2, 3, 4, 5], times: ["09:00"] }, fri, TZ)), [2026, 11, 16, 9, 0]);
  // Whole-day intervals keep the local time too.
  assert.deepEqual(et(nextOccurrence({ every_minutes: 2880 }, sat, TZ)), [2027, 3, 15, 8, 30]);
  assert.equal(nextOccurrence({ every_minutes: 90 }, NOW, TZ).toISOString(), "2026-11-11T16:30:00.000Z");
});

test("describeRepeat reads naturally", () => {
  assert.equal(describeRepeat({ days: [0, 1, 2, 3, 4, 5, 6], times: ["08:30", "20:30"] }, null, TZ), "every day at 8:30 AM and 8:30 PM");
  assert.equal(describeRepeat({ days: [1, 2, 3, 4, 5], times: ["09:00"] }, null, TZ), "every weekday at 9:00 AM");
  assert.equal(describeRepeat({ days: [1, 4], times: ["14:00"] }, null, TZ), "every Monday and Thursday at 2:00 PM");
  assert.equal(describeRepeat({ every_minutes: 30 }, null, TZ), "every 30 minutes");
  assert.equal(describeRepeat({ every_minutes: 2880 }, "2026-11-25T04:59:00.000Z", TZ), "every 2 days until Tue, Nov 24");
});

test("handle(): the meds example end to end, then list, sends and cancel", async () => {
  const env = { DB: fakeD1(), TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "tok", TWILIO_FROM_NUMBER: "+18005550000" };
  const { ensureSmsSchema } = await import("../functions/api/sms/_lib.js");
  await ensureSmsSchema(env);
  const u = "john@latimer.ai", ph = "+15551234567";

  const reply = await handle(env, u, ph, "Can you remind me every 12 hours starting at 8:30am tomorrow to take my meds?", NOW);
  assert.equal(reply, 'Latimer: Got it, I\'ll text you every day at 8:30 AM and 8:30 PM starting Thu, Nov 12, 8:30 AM: take my meds (#1). Reply "cancel 1" to stop it, STOP to opt out.');
  const row = env.DB.raw.prepare("SELECT remind_at, repeat_rule, status FROM sms_notes WHERE id = 1").get();
  assert.equal(row.remind_at, "2026-11-12T13:30:00.000Z");
  assert.deepEqual(JSON.parse(row.repeat_rule), { days: [0, 1, 2, 3, 4, 5, 6], times: ["08:30", "20:30"] });

  assert.match(await handle(env, u, ph, "list", NOW), /#1 Thu, Nov 12, 8:30 AM - take my meds \(repeats every day at 8:30 AM and 8:30 PM\)/);

  // Each send moves the same row on to the next time.
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push(Object.fromEntries(new URLSearchParams(init.body)).Body); return new Response("{}", { status: 201 }); };
  try {
    const t1 = new Date("2026-11-12T13:30:30Z");
    assert.deepEqual(await sendDueReminders(env, t1), [{ id: 1, sent: true, next: "2026-11-13T01:30:00.000Z" }]);
    const t2 = new Date("2026-11-13T01:31:00Z");
    assert.deepEqual(await sendDueReminders(env, t2), [{ id: 1, sent: true, next: "2026-11-13T13:30:00.000Z" }]);
    assert.deepEqual(sent, ["Latimer: Reminder: take my meds", "Latimer: Reminder: take my meds"]);
    // Missed runs don't send a backlog: three days later it sends once and moves on.
    const late = new Date("2026-11-16T15:00:00Z");
    assert.deepEqual(await sendDueReminders(env, late), [{ id: 1, sent: true, next: "2026-11-17T01:30:00.000Z" }]);
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.equal(await handle(env, u, ph, "cancel 1", NOW), "Latimer: Cancelled reminder #1.");
  assert.equal(env.DB.raw.prepare("SELECT status FROM sms_notes WHERE id = 1").get().status, "cancelled");
});

test("repeating reminders stop at their end date, and failures skip ahead instead of ending", async () => {
  const env = { DB: fakeD1(), TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "tok", TWILIO_FROM_NUMBER: "+18005550000" };
  const { ensureSmsSchema } = await import("../functions/api/sms/_lib.js");
  await ensureSmsSchema(env);
  const u = "john@latimer.ai", ph = "+15551234567";

  assert.match(await handle(env, u, ph, "remind me daily at 10pm for 2 days to stretch", NOW),
    /every day at 10:00 PM until Thu, Nov 12 starting Wed, Nov 11, 10:00 PM: stretch \(#1\)/);
  const realFetch = globalThis.fetch;
  let fail = false;
  globalThis.fetch = async () => fail ? new Response('{"message":"nope"}', { status: 400 }) : new Response("{}", { status: 201 });
  try {
    await sendDueReminders(env, new Date("2026-11-12T03:00:30Z")); // Wed 10 PM → next Thu 10 PM
    await sendDueReminders(env, new Date("2026-11-13T03:00:30Z")); // Thu 10 PM → next Fri 10 PM is past the end
    assert.equal(env.DB.raw.prepare("SELECT status FROM sms_notes WHERE id = 1").get().status, "sent", "series finished");

    await handle(env, u, ph, "remind me every day at 9am to check email", NOW);
    fail = true;
    const due = new Date("2026-11-12T14:00:30Z");
    for (let i = 0; i < 3; i++) await sendDueReminders(env, due);
    const row = env.DB.raw.prepare("SELECT status, remind_at, detail FROM sms_notes WHERE id = 2").get();
    assert.equal(row.status, "pending", "still active after 3 failures");
    assert.equal(row.remind_at, "2026-11-13T14:00:00.000Z", "moved to the next morning");
    assert.match(row.detail, /twilio 400/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("interpretWithModel passes the model's repeat and until through", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text",
    text: '{"text":"take my meds","local":"2026-11-12T08:30","repeat":{"days":[0,1,2,3,4,5,6],"times":["08:30","20:30"]},"until":null}' }] }), { status: 200 });
  try {
    const m = await interpretWithModel({ ANTHROPIC_API_KEY: "k" }, "remind me every 12 hours from 8:30 tomorrow to take my meds", NOW, TZ);
    assert.deepEqual(m.repeat, { days: [0, 1, 2, 3, 4, 5, 6], times: ["08:30", "20:30"] });
    assert.equal(m.until, null);
    assert.equal(m.at.toISOString(), "2026-11-12T13:30:00.000Z");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("per-person numbers: existing rows renumbered once, then stable", async () => {
  const env = { DB: fakeD1() };
  // A database from before numbering existed, with gaps and two people mixed in.
  env.DB.raw.exec(
    "CREATE TABLE sms_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, user_email TEXT NOT NULL, phone TEXT NOT NULL, " +
    "body TEXT NOT NULL, kind TEXT NOT NULL, remind_text TEXT, remind_at TEXT, status TEXT NOT NULL, attempts INTEGER DEFAULT 0, " +
    "detail TEXT, created_at TEXT NOT NULL, sent_at TEXT)"
  );
  const ins = env.DB.raw.prepare("INSERT INTO sms_notes (id, user_email, phone, body, kind, status, created_at) VALUES (?,?,?,?,?,?,?)");
  ins.run(6, "john@latimer.ai", "+1", "Thelmo at pastis", "note", "saved", "2026-11-14T19:20:00Z");
  ins.run(7, "barika@latimer.ai", "+2", "B first", "note", "saved", "2026-11-15T10:00:00Z");
  ins.run(8, "john@latimer.ai", "+1", "Schedule HeyGen call", "note", "saved", "2026-11-17T15:55:00Z");
  ins.run(34, "john@latimer.ai", "+1", "Pay coned", "note", "saved", "2026-11-25T15:57:00Z");

  const { ensureSmsSchema } = await import("../functions/api/sms/_lib.js");
  await ensureSmsSchema(env);
  const nums = env.DB.raw.prepare("SELECT id, num FROM sms_notes ORDER BY id").all().map((r) => [r.id, r.num]);
  assert.deepEqual(nums, [[6, 1], [7, 1], [8, 2], [34, 3]], "per person, oldest first");

  const u = "john@latimer.ai", ph = "+1";
  assert.equal(await handle(env, u, ph, "Call Marc", NOW), "Latimer: Saved note #4. Reply STOP to opt out.");
  assert.equal(await handle(env, "barika@latimer.ai", "+2", "B second", NOW), "Latimer: Saved note #2. Reply STOP to opt out.");

  // Clearing an item leaves the others' numbers alone; new ones keep counting up.
  env.DB.raw.prepare("DELETE FROM sms_notes WHERE id = 8").run();
  await ensureSmsSchema(env);
  assert.match(await handle(env, u, ph, "remind me tomorrow at 9am to call Marc", NOW), /\(#5\)\. Reply "cancel 5"/);
  const list = await handle(env, u, ph, "list", NOW);
  assert.match(list, /Your reminders: #5 Thu, Nov 12, 9:00 AM - call Marc\./);
  for (const n of ["#4 Call Marc", "#3 Pay coned", "#1 Thelmo at pastis"]) assert.ok(list.includes(n), n);
  assert.ok(!list.includes("#2 "), "the cleared #2 stays gone; nothing renumbered");

  // "cancel 5" means John's #5, not row id 5 and not someone else's #5.
  assert.equal(await handle(env, "barika@latimer.ai", "+2", "cancel 5", NOW), "Latimer: No pending reminder #5.");
  assert.equal(await handle(env, u, ph, "cancel 5", NOW), "Latimer: Cancelled reminder #5.");
});

test("interpretWithModel: Latimer API (Claude Haiku 4.5) first, Claude API as backup", async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  let latimerReply = null, latimerStatus = 200;
  const anthropicReply = { stop_reason: "end_turn", content: [{ type: "text", text: '{"text":"call Marc","local":"2026-11-12T14:00","repeat":null,"until":null}' }] };
  globalThis.fetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (url.includes("latimer.ai")) return new Response(JSON.stringify(latimerReply), { status: latimerStatus });
    return new Response(JSON.stringify(anthropicReply), { status: 200 });
  };
  try {
    const both = { LATIMER_API_KEY: "lat", ANTHROPIC_API_KEY: "ant" };

    // Latimer answers (its reply text in `response`, wrapped in a code fence) → used, no Claude call.
    latimerReply = { response: '```json\n{"text":"take my meds","local":"2026-11-12T08:30","repeat":{"days":[0,1,2,3,4,5,6],"times":["08:30","20:30"]},"until":null}\n```' };
    let m = await interpretWithModel(both, "remind me every 12 hours from 8:30 tomorrow to take my meds", NOW, TZ);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.latimer.ai/v2/api/completion");
    assert.equal(calls[0].headers.Authorization, "Bearer lat");
    assert.equal(calls[0].headers["Latimer-Version"], "2026-01-02");
    assert.equal(calls[0].body.model, "claude-haiku-4-5-20251001");
    assert.match(calls[0].body.additionalInstructions, /Reply with ONLY a JSON object/);
    assert.equal(calls[0].body.message, "remind me every 12 hours from 8:30 tomorrow to take my meds");
    assert.equal(m.text, "take my meds");
    assert.deepEqual(m.repeat, { days: [0, 1, 2, 3, 4, 5, 6], times: ["08:30", "20:30"] });

    // Latimer fails → falls back to the Claude API.
    calls.length = 0; latimerStatus = 500;
    m = await interpretWithModel(both, "remind me tomorrow afternoon to call Marc", NOW, TZ);
    assert.deepEqual(calls.map((c) => new URL(c.url).host), ["api.latimer.ai", "api.anthropic.com"]);
    assert.equal(m.at.toISOString(), "2026-11-12T19:00:00.000Z");

    // SMS_ENGINE forces one engine; Latimer-only with no answer → null (rules take over).
    calls.length = 0;
    assert.equal(await interpretWithModel({ ...both, SMS_ENGINE: "latimer" }, "remind me friday", NOW, TZ), null);
    assert.deepEqual(calls.map((c) => new URL(c.url).host), ["api.latimer.ai"]);
    calls.length = 0; latimerStatus = 200;
    await interpretWithModel({ ...both, SMS_ENGINE: "anthropic" }, "remind me friday", NOW, TZ);
    assert.deepEqual(calls.map((c) => new URL(c.url).host), ["api.anthropic.com"]);

    // A different Latimer model can be picked with SMS_LATIMER_MODEL.
    calls.length = 0;
    await interpretWithModel({ LATIMER_API_KEY: "lat", SMS_LATIMER_MODEL: "claude-sonnet-4-6" }, "remind me friday", NOW, TZ);
    assert.equal(calls[0].body.model, "claude-sonnet-4-6");
  } finally {
    globalThis.fetch = realFetch;
  }
});
