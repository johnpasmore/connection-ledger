// GET /api/ms/connect — start the one-time Microsoft sign-in (Settings → Connect
// Microsoft). Microsoft sends JP back to /api/ms/callback with a code we exchange
// for a refresh token, stored encrypted in D1.

import { MS_SCOPES, msAuthBase, msRedirectUri, msMissing } from "./_lib.js";

export async function onRequestGet(context) {
  const { request, env } = context;
  const need = msMissing(env);
  if (need.length) {
    return new Response(
      "Microsoft connection not configured yet. Missing: " + need.join(", ") +
        ".\nFollow MS-SETUP.md, add these in Cloudflare Pages → Settings → Variables & Secrets, then try again.",
      { status: 500, headers: { "Content-Type": "text/plain" } }
    );
  }
  const state = crypto.randomUUID();
  const p = new URLSearchParams({
    client_id: env.MS_CLIENT_ID,
    response_type: "code",
    redirect_uri: msRedirectUri(request),
    response_mode: "query",
    scope: MS_SCOPES,
    state,
    prompt: "select_account",
  });
  const headers = new Headers({ Location: msAuthBase(env) + "/authorize?" + p.toString() });
  headers.append("Set-Cookie", "ms_oauth_state=" + state + "; Path=/api/ms; HttpOnly; Secure; SameSite=Lax; Max-Age=600");
  return new Response(null, { status: 302, headers });
}
