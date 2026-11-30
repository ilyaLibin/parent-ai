# Instagram re-login from the phone — design

## Intent

The recipe-reel import downloads Instagram reels with a burner account's cookies. Today
those cookies can only be refreshed by exporting `cookies.txt` with a desktop Chrome
extension and pasting it into Settings. When Instagram expires or blocks the session,
the user is usually on their phone, where that's impossible. The user wants to fix it
from the phone, ideally without doing anything beyond typing an SMS code.

## What the user decided

- The server keeps the burner account's **username and password** and logs in by itself
  (option 2 of the three discussed: form once, then automatic).
- The account has **no email**, only a phone number, so Instagram's verification codes go
  by **SMS to the user's phone**. When Instagram asks for a code, the **Telegram bot asks
  for it**, and the user replies with the code in the chat.
- The username and password are entered once in **dashboard Settings** (phone browser
  works, password manager can fill them). They are never sent through chat.

## Goals

1. Settings → Recipe reels → Instagram gets a login form (username, password, "Log in").
   Credentials are saved; the session cookies come from a real login, not from a file.
2. When an import fails because Instagram logged out (`login_required`), the server logs
   in again by itself with the saved credentials, then retries that reel.
3. If Instagram wants a code, the bot says so ("Instagram sent an SMS code — send it
   here"), the user replies with the digits, the login finishes, and the reel is retried.
4. Settings shows the same code prompt when a login started there needs one, so login is
   possible without Telegram too.
5. Anything the flow can't handle (captcha, "approve from the app", suspicious-login
   page, wrong password) ends with a clear message and a screenshot of what Instagram
   showed, visible in Settings, plus a bot message pointing there.

## Non-goals

- Facebook: keeps the cookies.txt flow unchanged. (My call — Facebook's login
  checkpoints differ; add later if Instagram's flow proves itself.)
- Proactive keep-alive / scheduled re-logins. Re-login happens only when an import hits
  `login_required`, or by hand from Settings.
- Reading codes from email (the account has none).

## Anti-goals

- The password or session must never reach the main api's DB, logs, Gemini, or the chat
  history. The SMS code passes through the bot and api (it is single-use and short-lived)
  but is never logged.
- No login loops: Instagram flags accounts that log in repeatedly. At most one automatic
  login attempt per 30 minutes; after a failure that needs a human (wrong password,
  captcha, checkpoint), no automatic attempts until the user acts in Settings.
- The cookies.txt paste stays available as a fallback (desktop).

## Constraints

- All Instagram secrets stay in the **fetcher container** (isolated: no env_file, no
  published port, bearer token, uid 10001). The login therefore runs there.
- The fetcher is Python/Flask under gunicorn with 1 worker × 4 threads; a login waiting
  for an SMS code must keep its browser page open across HTTP requests, so it lives in
  process memory (one login at a time per site), with a timeout of **10 minutes** waiting
  for the code, after which it is abandoned.
- Login is done by driving Instagram's real web login page with headless Chromium
  (Playwright for Python), same approach as the Harel login in the api. It runs from the
  same home IP as the downloads.
- After success, the browser context's cookies for `instagram.com` are written as
  Netscape `cookies.txt` to `/state/instagram.txt` (mode 600) — the existing file yt-dlp
  already uses — so nothing downstream changes.
- Credentials are stored in `/state/instagram-login.json`, mode 600, in the fetcher's
  state volume. `GET /sessions` reports the username (for display) but never the
  password.
- All UI text in the bot is Hebrew; the Settings page stays English like the rest of it.
  No emoji in new dashboard UI (SVG only); the bot may keep its existing emoji style.

## Approaches considered

1. **Form, nothing stored** — user types username/password every time. Safest; most
   hassle; can't be automatic. Rejected.
2. **Stored credentials, automatic login, code via the user (chosen).** One-time form;
   the server re-logs in by itself; the user only types an SMS code when Instagram asks,
   in Telegram or Settings.
3. **Fully automatic with codes read from Gmail** — impossible, the account has no email.
   Upgrade path: if the user later adds a Gmail +alias to the account, the code step
   can read Gmail like Harel does.

Also considered for the login mechanism: Instagram's private mobile API (instagrapi —
no browser, light) vs the real web page in Chromium. Chosen: Chromium, because it looks
like a normal browser login from the same IP, matches the "log in via Instagram's login
page" the user asked about, and the cookies it produces are the web cookies yt-dlp
already uses. Cost: fetcher image grows by Chromium (~150–300 MB).

## How it works

### Fetcher (new endpoints, all bearer-protected)

- `PUT /sessions/instagram/credentials {username, password}` — save credentials, then
  start a login (same as below). Returns the login state.
- `POST /sessions/instagram/login` — start a login with saved credentials. Refuses
  (`409 login_in_progress`) if one is running; respects the 30-minute auto-attempt limit
  only when called with `{auto: true}` (a manual Settings click always goes through).
- `POST /sessions/instagram/login/code {code}` — submit the code to the waiting login.
- `GET /sessions` gains, for instagram: `username`, `hasPassword`, and
  `login: {state, at, error?, hasScreenshot}` where `state` ∈ `idle | running |
  needs_code | ok | failed`.
- `GET /sessions/instagram/login/screenshot` — PNG of the last failed/needs-human page.
- `DELETE /sessions/instagram` also deletes the saved credentials.

Login runs in a background thread: open instagram.com/accounts/login, fill and submit,
then classify what comes next — logged in / code page (SMS or 2FA) / wrong password /
anything else (captcha, checkpoint, "approve from the app") → `failed` with a
screenshot. On `needs_code` the thread waits for the code (10 min), types it, and
classifies again. Dismiss "Save login info?" / notifications dialogs. Codes are 6–8 digits.

### Api

- Pass-through routes under `/recipes/sessions/instagram/...` for credentials, login,
  code, screenshot (same pattern as today's sessions routes).
- In `importRecipe`: when the fetcher returns `login_required` for Instagram and saved
  credentials exist, call the fetcher's login with `{auto: true}` and return a new error
  shape to the bot: `relogin_started` (with the login state). The import itself is not
  held open while waiting for the user.

### Bot

- On `relogin_started`: edit the pending message to "אינסטגרם התנתק — מתחבר מחדש…",
  then poll the login state (every few seconds, up to the 10-minute window):
  - `needs_code` → "אינסטגרם שלח קוד ב-SMS — שלח לי אותו כאן". While a login waits
    for a code, a message that is only 6–8 digits is taken as the code (handled before
    the recipe and chat features) and sent to the api; the bot deletes the user's code
    message from the chat after submitting it.
  - `ok` → "התחברתי מחדש לאינסטגרם" and re-run the import of the original reel
    (normal card reply).
  - `failed` → a short Hebrew reason + a button to Settings.
- When the auto-attempt limit blocks a re-login, today's "refresh in Settings" message
  is shown, with the Settings link.

### Settings (Instagram card)

- Username + password fields (`autocomplete="username"` / `"current-password"`), "Log
  in" button. When connected via credentials: "Logged in as @user", "Log in again",
  "Remove".
- Live login state: running spinner; `needs_code` → a code field + Confirm (inputmode
  numeric, `autocomplete="one-time-code"`); `failed` → the reason and the screenshot.
- The cookies.txt section moves under a collapsed "Advanced: paste cookies.txt".

## Calls made after the builder check (the builder's questions, settled)

- **2FA or not:** unknown. The flow handles both the 2FA code page and the
  "suspicious login" SMS challenge (if it offers a choice of where to send the code,
  pick SMS). Build against whichever the live account shows first.
- **Unanswered or wrong code:** a wrong code can be retyped (up to 3 tries) while the
  10-minute window is open. A timeout or 3 wrong codes end the login as `failed`
  (reason `code_timeout` / `code_wrong`) but do **not** block automatic attempts.
  There's no loop risk: automatic logins only start when the user shares a reel, so
  the user is there, and the 30-minute limit still applies.
- **Logins the bot didn't start, and a second reel:** the bot reads the login state from
  the fetcher (through the api) and does not keep it in its own memory. A message that
  is only 6–8 digits is taken as a code only while the fetcher reports `needs_code`;
  otherwise it goes to chat as today. Reels that arrive while a login runs join the
  retry list, which the bot keeps in memory, and all of them are retried when the
  login succeeds. A login started from Settings shows its code prompt only in Settings.
- **Which errors trigger re-login:** only `login_required`. As part of this work,
  `classify_error` gets a separate `checkpoint` code for checkpoint/challenge pages:
  no automatic login, and the bot says to check Settings. "Login required" takes
  priority over "rate-limit" when both appear in the error text.
- **Settings link:** the origin of `FEED_URL` + `/settings`. No new env var.

## Left to the builder

- Exact Instagram selectors and page classification (expect to iterate against the live
  page; keep selectors in one place).
- Polling intervals; how the bot remembers which reel to retry (in memory is fine).
- Playwright version and Chromium install details in the fetcher Dockerfile.
- Test strategy for the browser part (pure classification helpers unit-tested; the live
  login verified by hand on the server).
