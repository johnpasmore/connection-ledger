// GET /api/ms/search?q=<Gmail-style query>&limit=10 — search the connected
// Microsoft mailbox (Microsoft Graph $search). The Gmail-style query John writes
// is translated to Outlook's search syntax.
// Returns { ok, count, kql, messages:[{id, date, dateISO, from, to, cc, subject, snippet}] }
// or { ok:false, notConnected:true } when no Microsoft mailbox is connected.

import { msMissing, msAccessToken, graph, gmailToKql, msMessageSummary, json, errMsg } from "./_lib.js";

export async function onRequestGet(context) {
  const { request, env } = context;
  if (msMissing(env).length) return json({ ok: false, notConnected: true, error: "Microsoft connection not configured" }, 409);
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return json({ ok: false, error: "missing q" }, 400);
  const limit = Math.min(15, Math.max(1, parseInt(url.searchParams.get("limit") || "10", 10) || 10));
  const kql = gmailToKql(q);
  if (!kql) return json({ ok: true, count: 0, kql, messages: [] });

  let token;
  try { token = await msAccessToken(env); }
  catch (e) { return json({ ok: false, notConnected: !!e.notConnected, error: errMsg(e) }, e.notConnected ? 409 : 502); }

  try {
    const sel = "id,subject,from,toRecipients,ccRecipients,receivedDateTime,bodyPreview";
    const data = await graph(token, "/me/messages?$search=" + encodeURIComponent('"' + kql.replace(/"/g, "") + '"') + "&$top=" + limit + "&$select=" + sel);
    const messages = (data.value || []).map(msMessageSummary).sort((a, b) => (a.dateISO < b.dateISO ? 1 : a.dateISO > b.dateISO ? -1 : 0));
    return json({ ok: true, count: messages.length, kql, messages });
  } catch (e) { return json({ ok: false, error: "outlook search: " + errMsg(e) }, 502); }
}
