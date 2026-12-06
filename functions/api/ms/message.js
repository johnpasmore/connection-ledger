// GET /api/ms/message?id=<message id> — one Outlook email in full (plain text,
// up to ~8000 characters), for John's read_email tool.
import { msMissing, msAccessToken, graph, msMessageSummary, json, errMsg } from "./_lib.js";

export async function onRequestGet(context) {
  const { request, env } = context;
  if (msMissing(env).length) return json({ ok: false, notConnected: true, error: "Microsoft connection not configured" }, 409);
  const id = (new URL(request.url).searchParams.get("id") || "").trim();
  if (!/^[A-Za-z0-9=_\-+\/]{8,400}$/.test(id)) return json({ ok: false, error: "bad id" }, 400);
  let token;
  try { token = await msAccessToken(env); }
  catch (e) { return json({ ok: false, notConnected: !!e.notConnected, error: errMsg(e) }, e.notConnected ? 409 : 502); }
  try {
    const m = await graph(token, "/me/messages/" + encodeURIComponent(id) + "?$select=id,subject,from,toRecipients,ccRecipients,receivedDateTime,body",
      { Prefer: 'outlook.body-content-type="text"' });
    const s = msMessageSummary(m);
    const body = String((m.body && m.body.content) || "").replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 8000);
    return json({ ok: true, message: { id: s.id, dateISO: s.dateISO, from: s.from, to: s.to, cc: s.cc, subject: s.subject, body } });
  } catch (e) { return json({ ok: false, error: "outlook message: " + errMsg(e) }, 502); }
}
