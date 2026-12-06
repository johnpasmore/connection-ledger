// GET /api/ms/callback?code=…&state=… — Microsoft redirects here after JP signs
// in. Checks the state cookie, exchanges the code, finds the mailbox address and
// stores the refresh token encrypted (ms_auth).

import { MS_SCOPES, msAuthBase, msRedirectUri, msMissing, saveMsToken, graph } from "./_lib.js";

function page(title, body, clearCookie) {
  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  if (clearCookie) headers.append("Set-Cookie", "ms_oauth_state=; Path=/api/ms; Max-Age=0");
  return new Response(
    "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>" + title + "</title>" +
      "<div style=\"font:16px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px;margin:12vh auto;padding:0 20px;color:#111\">" + body + "</div>",
    { status: 200, headers }
  );
}
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const code = url.searchParams.get("code"), state = url.searchParams.get("state");
  const err = url.searchParams.get("error");
  if (err) return page("Microsoft — not connected", "<h2>Microsoft sign-in was cancelled or refused</h2><p>" + esc(err + ": " + (url.searchParams.get("error_description") || "")) + "</p><p><a href='/#settings'>Back to the app</a></p>");
  const need = msMissing(env);
  if (need.length) return page("Microsoft — misconfigured", "<h2>Not configured</h2><p>Missing: " + esc(need.join(", ")) + "</p>");
  if (!code) return page("Microsoft — error", "<h2>No authorization code returned</h2><p><a href='/api/ms/connect'>Try again</a></p>");
  const m = (request.headers.get("Cookie") || "").match(/(?:^|;\s*)ms_oauth_state=([^;]+)/);
  if (!m || m[1] !== state) return page("Microsoft — error", "<h2>State mismatch</h2><p>Please <a href='/api/ms/connect'>start again</a>.</p>");

  let tok;
  try {
    const r = await fetch(msAuthBase(env) + "/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.MS_CLIENT_ID,
        client_secret: env.MS_CLIENT_SECRET,
        code,
        redirect_uri: msRedirectUri(request),
        grant_type: "authorization_code",
        scope: MS_SCOPES,
      }),
    });
    tok = await r.json();
    if (!r.ok || !tok.refresh_token) {
      return page("Microsoft — error", "<h2>Token exchange failed</h2><pre style='white-space:pre-wrap'>" + esc(JSON.stringify({ error: tok.error, description: tok.error_description }, null, 2)) + "</pre><p>If it mentions consent or permissions, check the API permissions step in MS-SETUP.md.</p>");
    }
  } catch (e) {
    return page("Microsoft — error", "<h2>Could not reach Microsoft</h2><p>" + esc(String(e && e.message ? e.message : e)) + "</p>");
  }

  let email = "";
  try { const me = await graph(tok.access_token, "/me?$select=mail,userPrincipalName"); email = me.mail || me.userPrincipalName || ""; } catch (e) {}

  try {
    await saveMsToken(env, email, tok.refresh_token, tok.scope || "");
  } catch (e) {
    return page("Microsoft — storage error", "<h2>Couldn't save the connection</h2><p>" + esc(String(e && e.message ? e.message : e)) + "</p>");
  }
  return page("Microsoft connected",
    "<h2>✓ Microsoft mailbox connected</h2><p>Connected as <b>" + esc(email || "your Microsoft account") + "</b>. John will now search this mailbox and calendar along with your latimer.ai Gmail.</p><p><a href='/#settings'>← Back to the app</a></p>",
    true);
}
