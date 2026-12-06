// GET /api/ms/status — is the Microsoft mailbox configured and connected?
import { msMissing, msStatus, json, errMsg } from "./_lib.js";

export async function onRequestGet(context) {
  const { env } = context;
  const need = msMissing(env);
  if (need.length) return json({ configured: false, missing: need, connected: false });
  try { return json(Object.assign({ configured: true }, await msStatus(env))); }
  catch (e) { return json({ configured: true, connected: false, error: errMsg(e) }); }
}
