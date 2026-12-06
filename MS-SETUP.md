# Connect your Microsoft mailbox (Outlook / Microsoft 365) — setup (~10 min)

Lets John search **john@johnpasmore.com** (mail and calendar) alongside the
latimer.ai Gmail when he researches a question — e.g. Outward Bound national
board email. Read-only. The sign-in is stored **encrypted** in D1 (`ms_auth`),
the same way the Google grant is.

You'll do three things: **(A)** register the console as an app with Microsoft,
**(B)** add two values in Cloudflare, **(C)** click Connect in the console.

---

## A. Register the app with Microsoft

1. Go to **https://entra.microsoft.com** and sign in as **john@johnpasmore.com**.
   (If that page doesn't work for your account, use **https://portal.azure.com** →
   search "App registrations".)
2. **Identity → Applications → App registrations → New registration**:
   - **Name:** `Latimer Sales Console`
   - **Supported account types:** *Accounts in any organizational directory and
     personal Microsoft accounts*
   - **Redirect URI:** platform **Web**, value
     ```
     https://connection-ledger.pages.dev/api/ms/callback
     ```
   - Click **Register**.
3. On the app's **Overview** page, copy the **Application (client) ID**.
4. **Certificates & secrets → Client secrets → New client secret** — description
   `console`, expiry 24 months → **Add**, then copy the **Value** right away
   (not the "Secret ID"; the value is shown only once).
5. **API permissions → Add a permission → Microsoft Graph → Delegated
   permissions**, tick:
   - `Mail.Read`
   - `Calendars.Read`
   - `offline_access`
   - `User.Read` (usually already there)

   → **Add permissions**. If a **Grant admin consent for …** button is shown,
   click it.

## B. Cloudflare

**Workers & Pages → connection-ledger → Settings → Variables and Secrets → Add:**

| Name | Type | Value |
|---|---|---|
| `MS_CLIENT_ID` | Text | Application (client) ID from A.3 |
| `MS_CLIENT_SECRET` | Secret | Client secret **Value** from A.4 |

(Optional `MS_TENANT`: leave unset. Only if you chose "this organizational
directory only" in A.2, set it to the Directory (tenant) ID.)

Then **Deployments → ⋯ on the newest → Retry deployment.** `RECAP_ENC_KEY` is
already set and is reused to encrypt the Microsoft sign-in.

## C. Connect

Console → **Settings → Microsoft — Outlook mail & calendar** → **Connect
Microsoft** → sign in as john@johnpasmore.com → **Accept**. You land on
"✓ Microsoft mailbox connected". The card now shows *Connected as …*.

Ask John something that only lives in Outlook ("When is the Outward Bound board
meeting in 2027?"). Emails he opens from Outlook are marked **· Outlook** under
his answer.

---

**Off-limits:** your Settings off-limits list also filters Outlook results.
**Renewal:** the client secret expires after the period you chose (A.4) — set a
reminder; when it does, create a new one and update `MS_CLIENT_SECRET`.
**Turn it off:** remove the app's access at https://myaccount.microsoft.com →
*Apps and devices* / *Privacy* (or delete the app registration), and/or delete
the `ms_auth` row.
