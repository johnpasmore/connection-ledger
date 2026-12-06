// Shared helpers for the Microsoft (Outlook / Microsoft 365) mailbox connection.
// Files beginning with "_" are not served as routes by Cloudflare Pages.
//
// JP connects his Microsoft mailbox (john@johnpasmore.com) once from Settings;
// the refresh token is stored AES-GCM encrypted in D1 (ms_auth), exactly like the
// Google grant in recap_auth, and John's research tools search it through
// Microsoft Graph alongside the latimer.ai Gmail.
//
// Env (Pages project): MS_CLIENT_ID, MS_CLIENT_SECRET (Secret), RECAP_ENC_KEY
// (already set), optional MS_TENANT ("common" by default; a tenant id or
// "organizations"/"consumers" if the app registration is limited). See MS-SETUP.md.

import { encryptToken, decryptToken } from "../recap/_lib.js";

export const MS_SCOPES = "offline_access User.Read Mail.Read Calendars.Read";
const ROW = "outlook"; // one connected Microsoft mailbox

export function msMissing(env) {
  const need = [];
  if (!env.DB) need.push("D1 binding 'DB'");
  if (!env.MS_CLIENT_ID) need.push("MS_CLIENT_ID");
  if (!env.MS_CLIENT_SECRET) need.push("MS_CLIENT_SECRET");
  if (!env.RECAP_ENC_KEY) need.push("RECAP_ENC_KEY");
  return need;
}
export function msAuthBase(env) {
  return "https://login.microsoftonline.com/" + encodeURIComponent(env.MS_TENANT || "common") + "/oauth2/v2.0";
}
export function msRedirectUri(request) {
  return new URL("/api/ms/callback", request.url).toString();
}

export async function ensureMsSchema(env) {
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS ms_auth (id TEXT PRIMARY KEY, ms_email TEXT, enc_refresh TEXT NOT NULL, scope TEXT, updated_at TEXT)"
  ).run();
}
export async function saveMsToken(env, email, refreshToken, scope) {
  await ensureMsSchema(env);
  const enc = await encryptToken(env.RECAP_ENC_KEY, refreshToken);
  await env.DB.prepare(
    "INSERT INTO ms_auth (id, ms_email, enc_refresh, scope, updated_at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET ms_email = COALESCE(excluded.ms_email, ms_auth.ms_email), enc_refresh = excluded.enc_refresh, " +
      "scope = COALESCE(excluded.scope, ms_auth.scope), updated_at = excluded.updated_at"
  ).bind(ROW, email || null, enc, scope || null, new Date().toISOString()).run();
}
export async function msStatus(env) {
  await ensureMsSchema(env);
  const row = await env.DB.prepare("SELECT ms_email, scope, updated_at FROM ms_auth WHERE id = ?").bind(ROW).first();
  return row ? { connected: true, email: row.ms_email || "", scope: row.scope || "", updatedAt: row.updated_at } : { connected: false };
}

// A fresh Graph access token. Microsoft may rotate the refresh token on use, so
// a new one returned here replaces the stored one.
export async function msAccessToken(env) {
  await ensureMsSchema(env);
  const row = await env.DB.prepare("SELECT enc_refresh FROM ms_auth WHERE id = ?").bind(ROW).first();
  if (!row) { const e = new Error("Microsoft mailbox not connected — Settings → Connect Microsoft"); e.notConnected = true; throw e; }
  const refresh = await decryptToken(env.RECAP_ENC_KEY, row.enc_refresh);
  const r = await fetch(msAuthBase(env) + "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.MS_CLIENT_ID,
      client_secret: env.MS_CLIENT_SECRET,
      grant_type: "refresh_token",
      refresh_token: refresh,
      scope: MS_SCOPES,
    }),
  });
  const t = await r.json().catch(() => ({}));
  if (!r.ok || !t.access_token) {
    const e = new Error("Microsoft token refresh failed: " + String(t.error_description || t.error || r.status).slice(0, 200) + " — reconnect in Settings");
    e.notConnected = t.error === "invalid_grant";
    throw e;
  }
  if (t.refresh_token && t.refresh_token !== refresh) {
    try { await saveMsToken(env, null, t.refresh_token, null); } catch (e) {}
  }
  return t.access_token;
}

export async function graph(token, path, extraHeaders) {
  const r = await fetch("https://graph.microsoft.com/v1.0" + path, {
    headers: Object.assign({ Authorization: "Bearer " + token, Accept: "application/json" }, extraHeaders || {}),
  });
  if (!r.ok) { let t = ""; try { t = await r.text(); } catch (e) {} throw new Error("graph " + r.status + " " + t.slice(0, 200)); }
  return r.json();
}

// Gmail-style query (what John's research tool writes) → Outlook search (KQL).
// after:/before: become received>=/<, has:attachment becomes hasattachments:true;
// Gmail-only operators and quotes/parentheses are dropped (words are ANDed anyway).
export function gmailToKql(q) {
  const ymd = (s) => s.replace(/\//g, "-");
  return String(q || "")
    .replace(/\bafter:(\d{4}[\/-]\d{1,2}[\/-]\d{1,2})/gi, (m, d) => "received>=" + ymd(d))
    .replace(/\bbefore:(\d{4}[\/-]\d{1,2}[\/-]\d{1,2})/gi, (m, d) => "received<" + ymd(d))
    .replace(/\bhas:attachment\b/gi, "hasattachments:true")
    .replace(/(^|\s)-?(in|label|is|category|newer_than|older_than):\S+/gi, " ")
    .replace(/(^|\s)-\S+/g, " ")           // Gmail exclusions (-from:x) — filtered client-side instead
    .replace(/["()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function addr(a) {
  const e = a && a.emailAddress;
  if (!e) return "";
  return e.name && e.address && e.name !== e.address ? e.name + " <" + e.address + ">" : (e.address || e.name || "");
}
export function msMessageSummary(m) {
  return {
    id: m.id,
    date: m.receivedDateTime ? m.receivedDateTime.slice(0, 10) : "",
    dateISO: m.receivedDateTime || "",
    from: addr(m.from),
    to: (m.toRecipients || []).map(addr).join(", "),
    cc: (m.ccRecipients || []).map(addr).join(", "),
    subject: m.subject || "(no subject)",
    snippet: String(m.bodyPreview || "").replace(/\s+/g, " ").slice(0, 240),
  };
}

export function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
export function errMsg(e) { return String(e && e.message ? e.message : e); }
