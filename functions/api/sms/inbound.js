// POST /api/sms/inbound — Twilio "A message comes in" webhook.
//
// This route must BYPASS Cloudflare Access (Twilio can't sign in), so it guards
// itself instead: every request must carry a valid X-Twilio-Signature made with
// the Twilio auth token. Then, in order:
//   • starts with an app's code     → forwarded, re-signed, to that app's webhook
//   • starts with a person's code   → saved as that person's note / reminder
//   • sent from a registered phone  → saved as that person's note / reminder
//   • anything else                 → the "no code" webhook if set, else ignored
// Replies go back inline as TwiML, so confirming a note costs no extra API call.

import {
  ensureSmsSchema, normalizePhone, validTwilioRequest, classify, parseWhen, reminderText,
  interpretWithModel, formatLocal, twiml, helpText, BRAND, DEFAULT_TZ, twilioConfig, loadRoutes,
  splitCode, forwardToApp, parseRepeat, normalizeRepeat, firstOccurrence, describeRepeat, zonedParts, zonedToUtc,
} from "./_lib.js";

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.DB) return new Response("D1 binding 'DB' not found", { status: 500 });

  const form = await request.formData();
  const params = {};
  for (const [k, v] of form.entries()) params[k] = String(v);

  await ensureSmsSchema(env);
  const cfg = await twilioConfig(env);
  if (!cfg.authToken) return new Response("Twilio auth token not configured", { status: 503 });

  const url = env.SMS_WEBHOOK_URL || request.url;
  const ok = await validTwilioRequest(cfg.authToken, url, params, request.headers.get("X-Twilio-Signature"));
  if (!ok) return new Response("Invalid signature", { status: 403 });

  const phone = normalizePhone(params.From);
  const { byCode, byPhone } = await loadRoutes(env);
  const { code, rest } = splitCode(params.Body, new Set(byCode.keys()));
  const coded = code ? byCode.get(code) : null;

  if (coded && coded.forward_url) return forwardToApp(cfg, coded.forward_url, { ...params, Body: rest });

  // Whose text: a personal code wins (so it works from any phone), else the phone.
  const person = coded || byPhone.get(phone) || null;
  if (!person) {
    if (cfg.fallbackUrl) return forwardToApp(cfg, cfg.fallbackUrl, params);
    return twiml("");
  }
  const text = coded ? rest : String(params.Body || "").trim();
  if (!text) return twiml(helpText(coded ? code : "", env));

  try {
    return twiml(await handle(env, person.user_email, phone, text, new Date(), coded ? code : ""));
  } catch (e) {
    return twiml(BRAND + "Sorry, couldn't save that (" + String(e && e.message ? e.message : e).slice(0, 80) + "). Try again?");
  }
}

// Exported for tests: decide what to do with one text and return the reply.
export async function handle(env, user, phone, body, now, code = "") {
  const tz = env.SMS_TZ || DEFAULT_TZ;
  const c = classify(body);

  if (c.kind === "command" && c.command === "help") return helpText(code, env);
  if (c.kind === "command" && c.command === "list") return listReply(env, user, tz);
  if (c.kind === "command" && c.command === "cancel") {
    const r = await env.DB
      .prepare("UPDATE sms_notes SET status = 'cancelled' WHERE num = ? AND user_email = ? AND kind = 'reminder' AND status = 'pending'")
      .bind(c.id, user)
      .run();
    return BRAND + (r.meta && r.meta.changes ? "Cancelled reminder #" + c.id + "." : "No pending reminder #" + c.id + ".");
  }

  if (c.kind === "reminder") {
    // The model reads free-form times best; the rule parser is the safety net.
    let text = reminderText(body);
    let at = parseWhen(body, now, tz);
    const rules = parseRepeat(body, now, tz);
    let rawRepeat = rules ? rules.repeat : null, until = rules ? rules.untilDate : null;
    const m = await interpretWithModel(env, body, now, tz);
    if (m) {
      // The model reads intent better than the rules ("every board member" isn't
      // a repeat), so when it answers, its repeat decision wins.
      text = m.text || text;
      if (m.at) at = m.at;
      rawRepeat = m.repeat || null;
      if (m.until) until = m.until;
    }

    // Repeating: "every 12 hours starting 8:30am tomorrow", "every weekday at 9am".
    const repeat = rawRepeat ? normalizeRepeat(rawRepeat, at || now, tz) : null;
    if (repeat) {
      const first = firstOccurrence(repeat, at, now, tz);
      if (rules && rules.untilDays && !(m && m.until)) {
        // "for 2 days" = whole days: through the end of the 2nd day, counting the first.
        const p = zonedParts(first, tz);
        const last = new Date(Date.UTC(p.y, p.m - 1, p.d + rules.untilDays - 1));
        until = zonedToUtc(last.getUTCFullYear(), last.getUTCMonth() + 1, last.getUTCDate(), 23, 59, tz);
      }
      if (until && until <= first) until = null;
      const id = await insert(env, { user, phone, body, kind: "reminder", text, at: first, now, repeat, until }); // per-person number
      return BRAND + "Got it, I'll text you " + describeRepeat(repeat, until, tz) + " starting " + formatLocal(first, tz) +
        ": " + text + " (#" + id + "). Reply \"" + (code ? code + " " : "") + "cancel " + id + "\" to stop it, STOP to opt out.";
    }

    if (!at || at <= now) {
      const id = await insert(env, { user, phone, body, kind: "note", now });
      return BRAND + "Saved as note #" + id + ", but I couldn't tell when to remind you. " +
        "Try e.g. \"" + (code ? code + " " : "") + "remind me tomorrow 9am to " + text + "\".";
    }
    const id = await insert(env, { user, phone, body, kind: "reminder", text, at, now });
    return BRAND + "Got it, I'll text you " + formatLocal(at, tz) + ": " + text + " (#" + id + "). " +
      "Reply \"" + (code ? code + " " : "") + "cancel " + id + "\" to stop it, STOP to opt out.";
  }

  const id = await insert(env, { user, phone, body, kind: "note", now });
  return BRAND + "Saved note #" + id + ". Reply STOP to opt out.";
}

// Saves a note or reminder and returns its per-person number (#1, #2, … for each
// user). One statement, so the number is assigned atomically.
async function insert(env, { user, phone, body, kind, text, at, now, repeat, until }) {
  const r = await env.DB
    .prepare(
      "INSERT INTO sms_notes (user_email, phone, body, kind, remind_text, remind_at, status, created_at, repeat_rule, repeat_until, num) " +
        "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT MAX(num) FROM sms_notes WHERE user_email = ?), 0) + 1"
    )
    .bind(user, phone, body, kind, text || null, at ? at.toISOString() : null, kind === "reminder" ? "pending" : "saved", now.toISOString(),
      repeat ? JSON.stringify(repeat) : null, until ? until.toISOString() : null, user)
    .run();
  const row = await env.DB.prepare("SELECT num FROM sms_notes WHERE id = ?").bind(r.meta && r.meta.last_row_id).first();
  return row ? row.num : r.meta && r.meta.last_row_id;
}

// " (repeats every day at 8:30 AM and 8:30 PM)" for a repeating reminder, else "".
function repeatNote(r, tz) {
  let rule = null;
  try { rule = r.repeat_rule ? JSON.parse(r.repeat_rule) : null; } catch (e) {}
  return rule ? " (repeats " + describeRepeat(rule, r.repeat_until, tz) + ")" : "";
}

async function listReply(env, user, tz) {
  const pending = await env.DB
    .prepare("SELECT num, remind_text, remind_at, repeat_rule, repeat_until FROM sms_notes WHERE user_email = ? AND kind = 'reminder' AND status = 'pending' ORDER BY remind_at LIMIT 5")
    .bind(user)
    .all();
  const notes = await env.DB
    .prepare("SELECT num, body FROM sms_notes WHERE user_email = ? AND kind = 'note' ORDER BY created_at DESC LIMIT 3")
    .bind(user)
    .all();
  const pr = pending.results || [], nr = notes.results || [];
  let out = pr.length
    ? "Your reminders: " + pr.map((r) => "#" + r.num + " " + formatLocal(new Date(r.remind_at), tz) + " - " + r.remind_text + repeatNote(r, tz)).join("; ") + "."
    : "No pending reminders.";
  if (nr.length) {
    out += " Latest notes: " + nr.map((n) => "#" + n.num + " " + (n.body.length > 60 ? n.body.slice(0, 57) + "…" : n.body)).join("; ");
  }
  return BRAND + out;
}
