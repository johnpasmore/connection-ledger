// Shared helpers for SMS notes & reminders (Twilio).
// Files beginning with "_" are not served as routes by Cloudflare Pages.
// The cron Worker (worker/recap) imports this file too, so the parsing, storage
// and Twilio send logic lives in exactly one place.
//
// One Twilio number can serve several people and several apps:
//   • People are recognised by the number they text from (Twilio's From), so
//     "remind me tomorrow 9am to call Scott" from JP's cell is JP's reminder.
//   • Other apps sharing the number get a CODE; a text starting with it
//     ("ops status") is forwarded to that app's webhook.
//   • A person may also have an optional code, to text from a phone that isn't
//     registered ("jp7 remind me…" from any phone).
// All of this lives in sms_routes, edited on the Settings tab.
//
// Flow:
//   • someone texts the Twilio number → Twilio POSTs /api/sms/inbound
//   • inbound.js verifies the Twilio signature, then: a leading app code → forward;
//     a leading personal code, or a registered phone → store in sms_notes
//   • the Worker's every-minute cron sends due reminders back by SMS
//
// Twilio credentials come from the Settings tab (sms_settings; the auth token is
// AES-GCM encrypted with RECAP_ENC_KEY) or, if set, these env vars — env wins:
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER / TWILIO_MESSAGING_SERVICE_SID
// Other env:
//   RECAP_ENC_KEY    needed (Pages AND Worker) to store/read the token from Settings
//   SMS_TZ           IANA zone for "tomorrow 9am" (default America/New_York)
//   SMS_WEBHOOK_URL  optional exact public URL Twilio calls (signature check)
//   ANTHROPIC_API_KEY  optional — lets John read free-form times ("next Tues after lunch")

import { encryptToken, decryptToken } from "../recap/_lib.js";

export const DEFAULT_TZ = "America/New_York";

// ---- schema -----------------------------------------------------------------
// Created on first use; remembered per D1 binding so later calls are free.
const schemaReady = new WeakSet();
export async function ensureSmsSchema(env) {
  if (schemaReady.has(env.DB)) return;
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS sms_notes (" +
        "id INTEGER PRIMARY KEY AUTOINCREMENT, user_email TEXT NOT NULL, phone TEXT NOT NULL, " +
        "body TEXT NOT NULL, kind TEXT NOT NULL, remind_text TEXT, remind_at TEXT, " +
        "status TEXT NOT NULL, attempts INTEGER DEFAULT 0, detail TEXT, created_at TEXT NOT NULL, sent_at TEXT)"
    ),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_sms_due ON sms_notes(status, remind_at)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_sms_user ON sms_notes(user_email, created_at DESC)"),
    // Single row (id = 1): the Twilio account this console uses.
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS sms_settings (id INTEGER PRIMARY KEY CHECK (id = 1), account_sid TEXT, " +
        "enc_auth_token TEXT, from_number TEXT, fallback_url TEXT, updated_by TEXT, updated_at TEXT)"
    ),
    // A person (user_email + phone, optional code) or another app (code + forward_url).
    // UNIQUE allows many NULLs, so people without a code are fine.
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS sms_routes (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE, " +
        "user_email TEXT UNIQUE, phone TEXT UNIQUE, forward_url TEXT, label TEXT, updated_at TEXT)"
    ),
  ]);
  // Added after sms_routes first shipped: when the person agreed to texts.
  try { await env.DB.prepare("ALTER TABLE sms_routes ADD COLUMN consent_at TEXT").run(); } catch (e) {}
  // Added for repeating reminders: the rule (JSON, see "repeating reminders" below)
  // and an optional end time. Plain reminders leave both NULL.
  try { await env.DB.prepare("ALTER TABLE sms_notes ADD COLUMN repeat_rule TEXT").run(); } catch (e) {}
  try { await env.DB.prepare("ALTER TABLE sms_notes ADD COLUMN repeat_until TEXT").run(); } catch (e) {}
  // Per-person numbers (#1, #2, …) shown in texts and on the Notes tab; `id` stays
  // the internal key. Rows from before this existed get numbered once, oldest
  // first; after that numbers never change, so "cancel 5" can't hit the wrong item.
  try { await env.DB.prepare("ALTER TABLE sms_notes ADD COLUMN num INTEGER").run(); } catch (e) {}
  await env.DB.prepare(
    "UPDATE sms_notes SET num = (SELECT COUNT(*) FROM sms_notes s2 WHERE s2.user_email = sms_notes.user_email " +
      "AND (s2.created_at < sms_notes.created_at OR (s2.created_at = sms_notes.created_at AND s2.id <= sms_notes.id))) " +
      "WHERE num IS NULL"
  ).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_sms_user_num ON sms_notes(user_email, num)").run();
  schemaReady.add(env.DB);
}

// ---- who may text in ----------------------------------------------------------
// Normalise to E.164-ish: keep digits and a leading +; assume US for 10 digits.
export function normalizePhone(p) {
  const s = String(p || "").trim();
  const digits = s.replace(/\D/g, "");
  if (!digits) return "";
  if (s.startsWith("+")) return "+" + digits;
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits[0] === "1") return "+" + digits;
  return "+" + digits;
}

// ---- codes ------------------------------------------------------------------------
// Words a text can start with that must never be read as a code.
const RESERVED = new Set(["list", "help", "notes", "reminders", "cancel", "delete", "stop", "start",
  "unstop", "remind", "reminder", "remember", "please", "commands", "yes", "no", "info"]);

export function normCode(c) {
  return String(c || "").trim().replace(/^#/, "").toLowerCase();
}

// Returns an error message, or "" if the code is usable.
export function codeProblem(code) {
  if (!/^[a-z0-9]{2,12}$/.test(code)) return "Codes are 2–12 letters or digits.";
  if (RESERVED.has(code)) return "\"" + code + "\" is a command word — pick another code.";
  return "";
}

// Split "jp7: remind me…" / "#JP7 remind me…" into {code, rest}. The first word
// is only a code if it is in `codes`; otherwise code is null and rest is the text.
export function splitCode(body, codes) {
  const t = String(body || "").trim();
  const m = t.match(/^#?([A-Za-z0-9]{2,12})[:,.\-]?(?:\s+|$)([\s\S]*)$/);
  if (m && codes.has(m[1].toLowerCase())) return { code: m[1].toLowerCase(), rest: m[2].trim() };
  return { code: null, rest: t };
}

// { byCode: Map(code → route), byPhone: Map(phone → person route) }
export async function loadRoutes(env) {
  const r = await env.DB.prepare("SELECT code, user_email, phone, forward_url, label FROM sms_routes").all();
  const byCode = new Map(), byPhone = new Map();
  (r.results || []).forEach((x) => {
    if (x.code) byCode.set(x.code, x);
    if (x.user_email && x.phone) byPhone.set(x.phone, x);
  });
  return { byCode, byPhone };
}

// ---- Twilio account ----------------------------------------------------------------
// Env vars win (so a deployment can pin them); otherwise the Settings row.
export async function twilioConfig(env) {
  let row = null;
  try { row = await env.DB.prepare("SELECT * FROM sms_settings WHERE id = 1").first(); } catch (e) {}
  let token = env.TWILIO_AUTH_TOKEN || "";
  let tokenError = "";
  if (!token && row && row.enc_auth_token) {
    if (!env.RECAP_ENC_KEY) tokenError = "RECAP_ENC_KEY not set — can't read the saved Twilio token";
    else {
      try { token = await decryptToken(env.RECAP_ENC_KEY, row.enc_auth_token); }
      catch (e) { tokenError = "saved Twilio token can't be decrypted (RECAP_ENC_KEY changed?)"; }
    }
  }
  return {
    accountSid: env.TWILIO_ACCOUNT_SID || (row && row.account_sid) || "",
    authToken: token,
    fromNumber: env.TWILIO_FROM_NUMBER || (row && row.from_number) || "",
    messagingServiceSid: env.TWILIO_MESSAGING_SERVICE_SID || "",
    fallbackUrl: (row && row.fallback_url) || "",
    fromEnv: !!(env.TWILIO_ACCOUNT_SID || env.TWILIO_AUTH_TOKEN),
    tokenError,
  };
}

export async function saveTwilioSettings(env, { accountSid, authToken, fromNumber, fallbackUrl }, by) {
  const cur = (await env.DB.prepare("SELECT * FROM sms_settings WHERE id = 1").first()) || {};
  let enc = cur.enc_auth_token || null;
  if (authToken) {
    if (!env.RECAP_ENC_KEY) throw new Error("Set the RECAP_ENC_KEY secret on the Pages project first — the token is stored encrypted with it.");
    enc = await encryptToken(env.RECAP_ENC_KEY, authToken);
  }
  await env.DB
    .prepare(
      "INSERT INTO sms_settings (id, account_sid, enc_auth_token, from_number, fallback_url, updated_by, updated_at) " +
        "VALUES (1, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET account_sid = excluded.account_sid, " +
        "enc_auth_token = excluded.enc_auth_token, from_number = excluded.from_number, " +
        "fallback_url = excluded.fallback_url, updated_by = excluded.updated_by, updated_at = excluded.updated_at"
    )
    .bind(
      accountSid !== undefined ? accountSid : cur.account_sid || null,
      enc,
      fromNumber !== undefined ? fromNumber : cur.from_number || null,
      fallbackUrl !== undefined ? fallbackUrl : cur.fallback_url || null,
      by,
      new Date().toISOString()
    )
    .run();
}

// ---- Twilio signature (X-Twilio-Signature) -------------------------------------
// base64(HMAC-SHA1(authToken, url + each POST param name+value, sorted by name)).
export async function twilioSignature(authToken, url, params) {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(authToken), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  let bin = "";
  for (let i = 0; i < sig.length; i++) bin += String.fromCharCode(sig[i]);
  return btoa(bin);
}

export async function validTwilioRequest(authToken, url, params, header) {
  if (!authToken || !header) return false;
  const expected = await twilioSignature(authToken, url, params);
  if (expected.length !== header.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ header.charCodeAt(i);
  return diff === 0;
}

// ---- time zones -----------------------------------------------------------------
// Wall-clock parts of `date` in `tz`.
export function zonedParts(date, tz) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
  });
  const p = {};
  fmt.formatToParts(date).forEach((x) => { p[x.type] = x.value; });
  const wd = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, min: +p.minute, s: +p.second, weekday: wd[p.weekday] };
}

// UTC Date for a wall-clock time in `tz` (DST-safe: corrects the offset twice).
export function zonedToUtc(y, m, d, h, min, tz) {
  const wall = Date.UTC(y, m - 1, d, h, min);
  let guess = wall;
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(new Date(guess), tz);
    const seen = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min);
    guess += wall - seen;
  }
  return new Date(guess);
}

export function formatLocal(date, tz) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  }).format(date);
}

// ---- understanding a text ----------------------------------------------------------
// Returns one of:
//   { kind: 'command', command: 'list' | 'help' }
//   { kind: 'command', command: 'cancel', id }
//   { kind: 'note', text }
//   { kind: 'reminder', text, at: Date }
//   { kind: 'reminder', text, at: null }   ← asked for a reminder but no usable time
export function classify(body) {
  const t = String(body || "").trim();
  const low = t.toLowerCase();
  if (/^(list|notes|reminders|\?)$/.test(low)) return { kind: "command", command: "list" };
  if (/^(help|commands)$/.test(low)) return { kind: "command", command: "help" };
  const c = low.match(/^(cancel|delete|stop reminder)\s*#?(\d+)$/);
  if (c) return { kind: "command", command: "cancel", id: +c[2] };
  if (/\bremind(er)?\b|\bremember to\b.*\b(at|on|in|tomorrow|tonight)\b/.test(low)) return { kind: "reminder" };
  return { kind: "note", text: t };
}

// Rule-based time reader — works with no model key, and is the fallback if the
// model call fails. Understands the common shapes:
//   "in 20 min", "in 2 hours", "in 3 days", "tomorrow", "tomorrow at 9am",
//   "tonight", "at 3pm", "at 15:30", "monday 10am", "on friday", "11/14 at 2pm".
// Unqualified mornings default to 9:00; "tonight" to 20:00.
export function parseWhen(text, now, tz) {
  const low = " " + String(text || "").toLowerCase().replace(/\s+/g, " ") + " ";
  const p = zonedParts(now, tz);

  const rel = low.match(/\bin (an?|\d+(?:\.\d+)?) ?(min(?:ute)?s?|hrs?|hours?|days?|weeks?)\b/);
  if (rel) {
    const n = /^an?$/.test(rel[1]) ? 1 : parseFloat(rel[1]);
    const u = rel[2];
    const ms = u.startsWith("min") ? 60e3 : u.startsWith("h") ? 3600e3 : u.startsWith("d") ? 86400e3 : 7 * 86400e3;
    return new Date(now.getTime() + n * ms);
  }

  let hour = null, minute = 0;
  const clock = low.match(/\b(?:at |@ ?)?(\d{1,2})(?::(\d{2}))? ?(am|pm|a\.m\.|p\.m\.)(?=[\s.,!?])/) ||
                low.match(/\b(?:at|@) ?(\d{1,2}):(\d{2})\b/) ||
                low.match(/\bat (\d{1,2})\b(?!\/)/);
  if (clock) {
    hour = parseInt(clock[1], 10);
    minute = clock[2] ? parseInt(clock[2], 10) : 0;
    const ap = clock[3] ? clock[3][0] : "";
    if (ap === "p" && hour < 12) hour += 12;
    if (ap === "a" && hour === 12) hour = 0;
    // "at 3" with no am/pm: read 1–7 as afternoon (nobody means 3am).
    if (!ap && !clock[2] && hour >= 1 && hour <= 7) hour += 12;
    if (hour > 23 || minute > 59) hour = null;
  }
  if (/\bnoon\b/.test(low)) { hour = 12; minute = 0; }
  if (/\btonight\b/.test(low) && hour === null) { hour = 20; minute = 0; }
  if (/\bthis (evening)\b/.test(low) && hour === null) { hour = 18; minute = 0; }
  if (/\bthis afternoon\b/.test(low) && hour === null) { hour = 14; minute = 0; }

  // Which day?
  let dayOffset = null;
  let ymd = null;
  if (/\btoday\b|\btonight\b|\bthis (morning|afternoon|evening)\b/.test(low)) dayOffset = 0;
  if (/\btomorrow\b|\btmrw\b|\btmr\b/.test(low)) dayOffset = 1;
  const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  const dm = low.match(/\b(?:on |next |this )?(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|rsday|urday|sday)?\b/);
  if (dm && dayOffset === null) {
    const idx = days.findIndex((d) => d.startsWith(dm[1].slice(0, 3)));
    let diff = (idx - p.weekday + 7) % 7;
    if (diff === 0) diff = 7; // "monday" said on a Monday means next Monday
    dayOffset = diff;
  }
  const md = low.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (md) {
    let yy = md[3] ? parseInt(md[3], 10) : p.y;
    if (yy < 100) yy += 2000;
    ymd = { y: yy, m: parseInt(md[1], 10), d: parseInt(md[2], 10) };
  }

  if (hour === null && dayOffset === null && !ymd) return null;
  if (hour === null) { hour = 9; minute = 0; }

  let base;
  if (ymd) base = ymd;
  else {
    const anchor = new Date(Date.UTC(p.y, p.m - 1, p.d + (dayOffset || 0)));
    base = { y: anchor.getUTCFullYear(), m: anchor.getUTCMonth() + 1, d: anchor.getUTCDate() };
  }
  let at = zonedToUtc(base.y, base.m, base.d, hour, minute, tz);
  // A bare time that has already passed today means tomorrow ("at 9am" said at 10am).
  if (dayOffset === null && !ymd && at <= now) at = new Date(at.getTime() + 86400e3);
  // A bare date already past this year means next year.
  if (ymd && !md[3] && at <= now) at = zonedToUtc(base.y + 1, base.m, base.d, hour, minute, tz);
  return at;
}

// What to remind about: strip the "remind me … to" scaffolding and time words.
export function reminderText(body) {
  let t = String(body || "").trim();
  t = t.replace(/^(please\s+)?(set\s+a\s+)?remind(er)?(\s+me)?(\s*:)?\s*/i, "");
  const to = t.match(/\b(?:to|about|that)\s+(.+)$/i);
  if (to) t = to[1];
  t = t
    .replace(/\b(in (an?|\d+(\.\d+)?) ?(min(ute)?s?|hrs?|hours?|days?|weeks?))\b/gi, "")
    .replace(/\b(tomorrow|tmrw|tonight|today|this (morning|afternoon|evening))\b/gi, "")
    .replace(/\b(at|@) ?\d{1,2}(:\d{2})? ?(am|pm)?\b/gi, "")
    .replace(/\b\d{1,2}(:\d{2})? ?(am|pm)\b/gi, "")
    .replace(/\b(on |next )?(sun|mon|tues?|wed(nes)?|thu(rs?)?|fri|sat(ur)?)(day)?\b/gi, "")
    .replace(/\b(on )?\d{1,2}\/\d{1,2}(\/\d{2,4})?\b/g, "")
    .replace(/\b(every (\d+ |other )?\w+|daily|nightly|weekdays|each day|starting( from| on)?|for (\d+|a|one|two) (days?|weeks?|months?)|until)\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s,.:;-]+|[\s,.:;!?-]+$/g, "")
    .trim();
  return t || String(body || "").trim();
}

// Optional: let the model read a free-form reminder. Returns {text, at, repeat, until} or null.
// Bounded to a few seconds so Twilio (15s webhook timeout) always gets an answer.
export async function interpretWithModel(env, body, now, tz) {
  if (!env || !(env.ANTHROPIC_API_KEY || env.LATIMER_API_KEY)) return null;
  const p = zonedParts(now, tz);
  const pad = (n) => String(n).padStart(2, "0");
  const localNow = p.y + "-" + pad(p.m) + "-" + pad(p.d) + "T" + pad(p.h) + ":" + pad(p.min) +
    " (" + ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][p.weekday] + ")";
  const sys =
    "You turn a text message into a reminder. Current local time is " + localNow + " in " + tz + ". " +
    'Reply with ONLY a JSON object: {"text": "<what to remind about, short, imperative, in the sender\'s own words: keep my/I, e.g. take my meds>", "local": "YYYY-MM-DDTHH:MM" or null, ' +
    '"repeat": null or {"every_minutes": N} or {"days": [0-6, Sunday = 0], "times": ["HH:MM", ...]}, "until": "YYYY-MM-DDTHH:MM" or null}. ' +
    "local is the (first) reminder time in that zone. With a day but no time: morning or no time = 09:00, after lunch = 13:00, " +
    "afternoon = 14:00, end of day = 17:00, evening = 18:00, tonight = 20:00. If no time or day is given, local is null. " +
    "repeat is null unless the message asks to repeat. Use days+times for anything tied to a time of day " +
    '("daily at 10pm" = {"days":[0,1,2,3,4,5,6],"times":["22:00"]}, weekdays = [1,2,3,4,5], ' +
    '"every 12 hours starting 8:30am" = all days, times ["08:30","20:30"]); use every_minutes only for intervals ' +
    'like "every 30 minutes" or "every 90 minutes". until is when the repeats stop ("for 2 weeks", "until Friday"), else null.';
  try {
    // Latimer first when it's configured; the direct Claude call is the backup.
    const engine = (env.SMS_ENGINE || "").toLowerCase();
    let raw = "";
    if (engine !== "anthropic" && env.LATIMER_API_KEY) raw = await askLatimer(env, sys, String(body));
    // As a backup, keep the total under Twilio's 15-second webhook limit.
    if (!raw && engine !== "latimer" && env.ANTHROPIC_API_KEY) raw = await askAnthropic(env, sys, String(body), raw === "" && env.LATIMER_API_KEY && engine !== "anthropic" ? 5000 : 6000);
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const o = JSON.parse(m[0]);
    let at = null;
    const lm = typeof o.local === "string" && o.local.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    if (lm) at = zonedToUtc(+lm[1], +lm[2], +lm[3], +lm[4], +lm[5], tz);
    if (at && at <= now) at = null;
    let until = null;
    const um = typeof o.until === "string" && o.until.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    if (um) until = zonedToUtc(+um[1], +um[2], +um[3], +um[4], +um[5], tz);
    const repeat = o.repeat && typeof o.repeat === "object" ? o.repeat : null;
    return { text: String(o.text || "").trim() || reminderText(body), at, repeat, until };
  } catch (e) {
    return null;
  }
}

// One-shot text completion through the Latimer API (api.latimer.ai), with the
// model named in SMS_LATIMER_MODEL (default Claude Haiku 4.5, as listed in the
// Latimer backend's model registry). Returns the reply text, or "" on any failure.
async function askLatimer(env, sys, message) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch("https://api.latimer.ai/v2/api/completion", {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + env.LATIMER_API_KEY,
        "Latimer-Version": env.LATIMER_VERSION || "2026-01-02",
      },
      body: JSON.stringify({
        message,
        model: env.SMS_LATIMER_MODEL || "claude-haiku-4-5-20251001",
        additionalInstructions: sys,
      }),
    });
    if (!r.ok) return "";
    return latimerText(await r.json());
  } catch (e) {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

// Latimer's reply text, wherever the response puts it (mirrors the recap Worker).
export function latimerText(j) {
  if (j == null) return "";
  if (typeof j === "string") return j.trim();
  for (const v of [j.output, j.response, j.completion, j.text, j.answer, j.result, j.reply]) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  if (typeof j.message === "string" && j.message.trim() && j.message !== j.input) return j.message.trim();
  if (j.message && typeof j.message.content === "string") return j.message.content.trim();
  const c = j.choices && j.choices[0];
  const t = c && ((c.message && c.message.content) || c.text || c.content);
  if (typeof t === "string" && t.trim()) return t.trim();
  return j.data ? latimerText(j.data) : "";
}

// The same request straight to the Claude API (Claude Haiku 5.5 by default).
async function askAnthropic(env, sys, message, timeoutMs = 6000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const model = env.SMS_MODEL || "claude-haiku-5-5";
    const req = { model, max_tokens: 512, system: sys, messages: [{ role: "user", content: message }] };
    // Claude Haiku 5.5 thinks by default, and thinking spends the max_tokens the
    // answer needs. This is a one-line extraction, so turn it off (allowed on
    // Haiku 5.5 at its default effort). Other models set via SMS_MODEL keep their
    // own default, since some reject disabling thinking.
    if (/^claude-haiku-5/.test(model)) req.thinking = { type: "disabled" };
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: ctrl.signal,
      headers: { "Content-Type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify(req),
    });
    if (!r.ok) return "";
    const j = await r.json();
    if (j.stop_reason === "refusal") return "";
    return ((j.content || []).find((c) => c.type === "text") || {}).text || "";
  } catch (e) {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

// ---- replies ------------------------------------------------------------------
export function twiml(message) {
  const x = message
    ? "<Response><Message>" + xmlEscape(message) + "</Message></Response>"
    : "<Response></Response>";
  return new Response('<?xml version="1.0" encoding="UTF-8"?>' + x, {
    headers: { "Content-Type": "text/xml; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function xmlEscape(s) {
  return String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" }[c]));
}

// Every text we send starts with this, as registered with carriers (A2P 10DLC).
export const BRAND = "Latimer: ";

// The consent wording shown where people register their phone (Settings → Texting).
// The A2P campaign quotes it word for word, so change both together.
export const CONSENT_TEXT =
  "By saving your number you agree to receive notes and reminder texts from Latimer.AI. " +
  "Message frequency varies with your use. Msg & data rates may apply. Reply STOP to opt out, HELP for help.";

// HELP reply. Carriers expect the program name, how to opt out, and a contact;
// set SMS_SUPPORT_CONTACT (e.g. an email) to include one.
export function helpText(code, env) {
  const c = code ? code + " " : "";
  const contact = env && env.SMS_SUPPORT_CONTACT ? " Help: " + env.SMS_SUPPORT_CONTACT + "." : "";
  return "Latimer.AI notes & reminders. Text anything to save a note; " +
    "\"" + c + "remind me tomorrow 9am to call Scott\" sets a reminder; " +
    "\"" + c + "list\" shows them; \"" + c + "cancel 12\" stops #12." + contact +
    " Msg & data rates may apply. Reply STOP to opt out.";
}

// ---- outbound SMS (Twilio REST) ------------------------------------------------
// `cfg` comes from twilioConfig().
export async function sendSms(cfg, to, body) {
  const sid = cfg.accountSid, token = cfg.authToken;
  if (!sid || !token) throw new Error(cfg.tokenError || "Twilio Account SID / Auth Token not set (Settings → Texting)");
  const form = new URLSearchParams({ To: to, Body: body });
  if (cfg.messagingServiceSid) form.set("MessagingServiceSid", cfg.messagingServiceSid);
  else if (cfg.fromNumber) form.set("From", cfg.fromNumber);
  else throw new Error("Twilio number not set (Settings → Texting)");
  const r = await fetch("https://api.twilio.com/2010-04-01/Accounts/" + encodeURIComponent(sid) + "/Messages.json", {
    method: "POST",
    headers: {
      Authorization: "Basic " + btoa(sid + ":" + token),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("twilio " + r.status + " " + (j.message || JSON.stringify(j)).slice(0, 200));
  return j;
}

// ---- forwarding to another app on the same number ----------------------------------
// Re-signs the request for the target URL with the same auth token, so the other
// app's own Twilio signature check still passes, and relays its TwiML back.
export async function forwardToApp(cfg, url, params) {
  const sig = await twilioSignature(cfg.authToken, url, params);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch(url, {
      method: "POST",
      signal: ctrl.signal,
      headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": sig },
      body: new URLSearchParams(params),
    });
    const text = await r.text();
    if (!r.ok) return twiml("");
    return new Response(text, {
      headers: { "Content-Type": r.headers.get("content-type") || "text/xml; charset=utf-8", "Cache-Control": "no-store" },
    });
  } catch (e) {
    return twiml("");
  } finally {
    clearTimeout(timer);
  }
}

// ---- due reminders (called by the Worker's every-minute cron) -------------------
// Claims each due row (pending → sending) before sending, so two overlapping cron
// runs can never text the same reminder twice. A failed send goes back to pending
// and is retried on the next run, up to 3 attempts.
export async function sendDueReminders(env, now = new Date()) {
  await ensureSmsSchema(env);
  const cfg = await twilioConfig(env);
  const due = await env.DB
    .prepare("SELECT id, phone, remind_text, body, attempts, remind_at, repeat_rule, repeat_until FROM sms_notes WHERE status = 'pending' AND kind = 'reminder' AND remind_at <= ? ORDER BY remind_at LIMIT 25")
    .bind(now.toISOString())
    .all();
  const results = [];
  for (const row of due.results || []) {
    const claim = await env.DB
      .prepare("UPDATE sms_notes SET status = 'sending' WHERE id = ? AND status = 'pending'")
      .bind(row.id)
      .run();
    if (!claim.meta || !claim.meta.changes) continue;
    // For a repeating reminder: the next time after this one (skipping any that
    // were missed while nothing ran), or null when the series is over.
    const nextInSeries = () => {
      let rule = null;
      try { rule = row.repeat_rule ? JSON.parse(row.repeat_rule) : null; } catch (e) {}
      if (!rule) return null;
      const base = new Date(Math.max(new Date(row.remind_at).getTime(), now.getTime()));
      const next = nextOccurrence(rule, base, env.SMS_TZ || DEFAULT_TZ);
      if (!next || (row.repeat_until && next > new Date(row.repeat_until))) return null;
      return next;
    };
    try {
      await sendSms(cfg, row.phone, BRAND + "Reminder: " + (row.remind_text || row.body));
      const sentAt = new Date().toISOString();
      const next = nextInSeries();
      if (next) {
        await env.DB
          .prepare("UPDATE sms_notes SET status = 'pending', remind_at = ?, sent_at = ?, attempts = 0, detail = NULL WHERE id = ?")
          .bind(next.toISOString(), sentAt, row.id)
          .run();
      } else {
        await env.DB
          .prepare("UPDATE sms_notes SET status = 'sent', sent_at = ?, attempts = attempts + 1, detail = NULL WHERE id = ?")
          .bind(sentAt, row.id)
          .run();
      }
      results.push({ id: row.id, sent: true, next: next ? next.toISOString() : null });
    } catch (e) {
      const msg = String(e && e.message ? e.message : e).slice(0, 300);
      const giveUp = (row.attempts || 0) + 1 >= 3;
      // A repeating reminder that keeps failing skips to its next time rather
      // than ending the whole series.
      const next = giveUp ? nextInSeries() : null;
      if (next) {
        await env.DB
          .prepare("UPDATE sms_notes SET status = 'pending', remind_at = ?, attempts = 0, detail = ? WHERE id = ?")
          .bind(next.toISOString(), msg, row.id)
          .run();
      } else {
        await env.DB
          .prepare("UPDATE sms_notes SET status = ?, attempts = attempts + 1, detail = ? WHERE id = ?")
          .bind(giveUp ? "error" : "pending", msg, row.id)
          .run();
      }
      results.push({ id: row.id, sent: false, error: msg });
    }
  }
  return results;
}

// ---- repeating reminders ------------------------------------------------------------
// A repeat rule is stored as JSON in sms_notes.repeat_rule, in one of two shapes:
//   { days: [0..6] (Sun = 0), times: ["HH:MM", …] }   — wall-clock times, DST-safe
//   { every_minutes: N }                               — a fixed interval (N ≥ 15)
// "Every 12 hours from 8:30" (any interval that divides a day) is stored as the
// first shape (08:30 and 20:30 daily) so it stays at 8:30 local through DST.
// The row keeps its id across the series: each send moves remind_at to the next
// occurrence, so "cancel 15" stops the whole series.

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MIN_INTERVAL = 15;

function pad2(n) { return String(n).padStart(2, "0"); }
function localHM(date, tz) { const p = zonedParts(date, tz); return pad2(p.h) + ":" + pad2(p.min); }

// Validate and tidy a rule from the model or the rule parser; null if unusable.
// `anchor` (a Date) turns a day-dividing interval into daily wall-clock times.
export function normalizeRepeat(raw, anchor, tz) {
  if (!raw || typeof raw !== "object") return null;
  const mins = Math.round(Number(raw.every_minutes));
  if (raw.every_minutes != null) {
    if (!(mins >= MIN_INTERVAL && mins <= 60 * 24 * 31)) return null;
    if (mins < 1440 && 1440 % mins === 0 && mins >= 60 && anchor) {
      const [h, m] = localHM(anchor, tz).split(":").map(Number);
      const times = [];
      for (let t = h * 60 + m, k = 0; k < 1440 / mins; k++, t += mins) {
        const x = t % 1440;
        times.push(pad2(Math.floor(x / 60)) + ":" + pad2(x % 60));
      }
      return { days: ALL_DAYS.slice(), times: times.sort() };
    }
    return { every_minutes: mins };
  }
  const days = [...new Set((raw.days || []).map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
  const times = [...new Set((raw.times || []).map(String))].filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)).sort();
  if (!days.length || !times.length || times.length > 24) return null;
  return { days, times };
}

// The first occurrence strictly after `after`.
export function nextOccurrence(rule, after, tz) {
  if (rule.every_minutes) {
    const step = rule.every_minutes;
    if (step % 1440 === 0) {
      // Whole days: keep the same local time of day.
      const p = zonedParts(after, tz);
      for (let k = step / 1440; k < 400; k += step / 1440) {
        const d = new Date(Date.UTC(p.y, p.m - 1, p.d + k));
        const cand = zonedToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), p.h, p.min, tz);
        if (cand > after) return cand;
      }
    }
    return new Date(after.getTime() + step * 60000);
  }
  const p = zonedParts(after, tz);
  for (let k = 0; k <= 8; k++) {
    const d = new Date(Date.UTC(p.y, p.m - 1, p.d + k));
    if (!rule.days.includes(d.getUTCDay())) continue;
    for (const t of rule.times) {
      const [h, m] = t.split(":").map(Number);
      const cand = zonedToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), h, m, tz);
      if (cand > after) return cand;
    }
  }
  return null;
}

// When the series starts: the given start time if it fits the rule, otherwise the
// first matching time after it (or after now when no start was given).
export function firstOccurrence(rule, start, now, tz) {
  if (rule.every_minutes) return start && start > now ? start : new Date(now.getTime() + rule.every_minutes * 60000);
  return nextOccurrence(rule, new Date((start && start > now ? start : now).getTime() - 1), tz);
}

function fmtTime(hm) {
  const [h, m] = hm.split(":").map(Number);
  return ((h % 12) || 12) + ":" + pad2(m) + " " + (h < 12 ? "AM" : "PM");
}
function listJoin(a) { return a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]; }

// "every day at 8:30 AM and 8:30 PM", "every weekday at 9:00 AM", "every 30 minutes".
export function describeRepeat(rule, until, tz) {
  let s;
  if (rule.every_minutes) {
    const n = rule.every_minutes;
    if (n % 10080 === 0) s = n === 10080 ? "every week" : "every " + n / 10080 + " weeks";
    else if (n % 1440 === 0) s = n === 1440 ? "every day" : "every " + n / 1440 + " days";
    else if (n % 60 === 0) s = n === 60 ? "every hour" : "every " + n / 60 + " hours";
    else s = "every " + n + " minutes";
  } else {
    const d = rule.days.join(",");
    const days = d === "0,1,2,3,4,5,6" ? "every day" : d === "1,2,3,4,5" ? "every weekday" : d === "0,6" ? "every weekend day"
      : "every " + listJoin(rule.days.map((x) => DAY_NAMES[x]));
    s = days + " at " + listJoin(rule.times.map(fmtTime));
  }
  if (until) {
    s += " until " + new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric" }).format(new Date(until));
  }
  return s;
}

// Rule-based reading of a repeat, used when no model key is set (and as a
// backstop). Returns { repeat, untilDays, untilDate } or null.
//   every 12 hours · every 30 min · every 2 days · every hour · every other day
//   every day / daily / each day · every weekday / weekdays · every Monday (and Thursday)
//   every morning (09:00) · every evening (18:00) · every night (20:00)
//   … for 2 weeks · … for 10 days · … until 12/31
export function parseRepeat(text, now, tz) {
  const low = " " + String(text || "").toLowerCase().replace(/\s+/g, " ") + " ";
  if (!/\b(every|daily|each|weekdays|nightly)\b/.test(low)) return null;

  // Time of day, if any ("at 9am", "at 15:30").
  let times = [];
  const re = /\b(?:at |@ ?)?(\d{1,2})(?::(\d{2}))? ?(am|pm|a\.m\.|p\.m\.)(?=[\s.,!?])|\bat (\d{1,2}):(\d{2})\b/g;
  let mt;
  while ((mt = re.exec(low))) {
    let h = parseInt(mt[1] || mt[4], 10), m = parseInt(mt[2] || mt[5] || "0", 10);
    const ap = mt[3] ? mt[3][0] : "";
    if (ap === "p" && h < 12) h += 12;
    if (ap === "a" && h === 12) h = 0;
    if (h <= 23 && m <= 59) times.push(pad2(h) + ":" + pad2(m));
  }
  if (/\bnoon\b/.test(low)) times.push("12:00");

  let repeat = null;
  const iv = low.match(/\bevery (\d+|other) ?(min(?:ute)?s?|hrs?|hours?|days?|weeks?)\b/) || low.match(/\bevery (hour|day|week)\b(?! ?(?:at|@))/);
  const named = DAY_NAMES.map((n, i) => (new RegExp("\\b" + n.toLowerCase().slice(0, 3) + "(?:" + n.toLowerCase().slice(3) + ")?s?\\b").test(low) ? i : -1)).filter((i) => i >= 0);
  if (/\b(every weekday|weekdays|every work ?day)\b/.test(low)) repeat = { days: [1, 2, 3, 4, 5], times };
  else if (/\bevery (sun|mon|tue|wed|thu|fri|sat)/.test(low) && named.length) repeat = { days: named, times };
  else if (/\b(every day|daily|each day|every morning|every evening|every night|nightly)\b/.test(low) && !(iv && /\d/.test(iv[1] || ""))) {
    if (!times.length) times = [/\b(evening)\b/.test(low) ? "18:00" : /\b(night|nightly)\b/.test(low) ? "20:00" : "09:00"];
    repeat = { days: ALL_DAYS.slice(), times };
  } else if (iv) {
    const n = iv[2] ? (iv[1] === "other" ? 2 : parseInt(iv[1], 10)) : 1;
    const unit = (iv[2] || iv[1])[0];
    const mins = unit === "m" ? n : unit === "h" ? n * 60 : unit === "d" ? n * 1440 : n * 10080;
    repeat = { every_minutes: mins };
  }
  if (!repeat) return null;
  if (repeat.days && !repeat.times.length) repeat.times = ["09:00"];

  let untilDays = null, untilDate = null;
  const fr = low.match(/\bfor (\d+|a|one|two) ?(days?|weeks?|months?)\b/);
  if (fr) {
    const n = /^\d+$/.test(fr[1]) ? parseInt(fr[1], 10) : fr[1] === "two" ? 2 : 1;
    untilDays = fr[2][0] === "d" ? n : fr[2][0] === "w" ? n * 7 : n * 30;
  }
  const ud = low.match(/\buntil (\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (ud) {
    const p = zonedParts(now, tz);
    let y = ud[3] ? parseInt(ud[3], 10) : p.y;
    if (y < 100) y += 2000;
    untilDate = zonedToUtc(y, parseInt(ud[1], 10), parseInt(ud[2], 10), 23, 59, tz);
    if (!ud[3] && untilDate <= now) untilDate = zonedToUtc(y + 1, parseInt(ud[1], 10), parseInt(ud[2], 10), 23, 59, tz);
  }
  return { repeat, untilDays, untilDate };
}
