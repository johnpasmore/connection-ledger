// GET /api/ms/calendar?q=<words>&back=180&ahead=400 — events on the connected
// Microsoft calendar whose title, location, attendees or preview contain every
// word in q. Same shape as /api/calendar/search (Google), times in Eastern.
import { msMissing, msAccessToken, graph, json, errMsg } from "./_lib.js";

const TZ = "America/New_York";

export async function onRequestGet(context) {
  const { request, env } = context;
  if (msMissing(env).length) return json({ ok: false, notConnected: true, error: "Microsoft connection not configured" }, 409);
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return json({ ok: false, error: "missing q" }, 400);
  const back = Math.min(730, Math.max(1, parseInt(url.searchParams.get("back") || "180", 10) || 180));
  const ahead = Math.min(730, Math.max(0, parseInt(url.searchParams.get("ahead") || "400", 10) || 400));
  let token;
  try { token = await msAccessToken(env); }
  catch (e) { return json({ ok: false, notConnected: !!e.notConnected, error: errMsg(e) }, e.notConnected ? 409 : 502); }

  const now = Date.now();
  const start = new Date(now - back * 86400000).toISOString(), end = new Date(now + ahead * 86400000).toISOString();
  const words = q.toLowerCase().replace(/["()]/g, " ").split(/\s+/).filter((w) => w.length > 1 && !/^(or|and)$/.test(w));
  const events = [];
  try {
    let path = "/me/calendarView?startDateTime=" + encodeURIComponent(start) + "&endDateTime=" + encodeURIComponent(end) +
      "&$top=200&$orderby=start/dateTime&$select=subject,start,end,location,attendees,bodyPreview,isAllDay,isCancelled";
    for (let page = 0; page < 4 && path; page++) {
      const data = await graph(token, path, { Prefer: 'outlook.timezone="' + TZ + '"' });
      for (const ev of data.value || []) {
        if (ev.isCancelled) continue;
        const attendees = (ev.attendees || []).map((a) => (a.emailAddress && (a.emailAddress.address || a.emailAddress.name)) || "").filter(Boolean);
        const hay = [ev.subject, ev.location && ev.location.displayName, ev.bodyPreview, attendees.join(" ")].join(" ").toLowerCase();
        if (!words.every((w) => hay.indexOf(w) >= 0)) continue;
        const s = (ev.start && ev.start.dateTime) || "", e = (ev.end && ev.end.dateTime) || "";
        events.push({
          date: s.slice(0, 10), start: s ? s.slice(0, 16) + " (Eastern)" : "", end: e ? e.slice(0, 16) + " (Eastern)" : "",
          allDay: !!ev.isAllDay, summary: ev.subject || "(no title)",
          location: (ev.location && ev.location.displayName) || "",
          description: String(ev.bodyPreview || "").replace(/\s+/g, " ").slice(0, 300),
          attendees: attendees.slice(0, 8), past: s ? new Date(s + "Z").getTime() < now : false, status: "confirmed",
        });
        if (events.length >= 25) break;
      }
      if (events.length >= 25) break;
      const next = data["@odata.nextLink"];
      path = next ? next.replace("https://graph.microsoft.com/v1.0", "") : "";
    }
    return json({ ok: true, events });
  } catch (e) { return json({ ok: false, error: "outlook calendar: " + errMsg(e) }, 502); }
}
