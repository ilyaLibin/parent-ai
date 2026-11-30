# Instagram Re-login Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The fetcher logs the burner Instagram account in by itself with saved credentials, asks the user for the SMS code through the bot or Settings, and retries the reels that hit `login_required`.

**Architecture:** A new `ig_login.py` in the fetcher holds a `LoginManager` (state machine, credentials file, auto-attempt limit, code wait) that drives an injected browser driver; the real driver is Playwright/Chromium. The api proxies the new endpoints and, on an Instagram `login_required` import, starts an automatic login and answers `relogin_started`. The bot watches the login state, prompts for the code, consumes digit-only replies, and retries queued reels.

**Tech Stack:** Python 3.12 / Flask / Playwright for Python `1.65.2`; Hono api; grammY bot; Next.js Settings page.

**Spec:** `docs/superpowers/specs/2026-11-30-instagram-relogin-design.md`

## Global Constraints

- Instagram password and cookies live only in the fetcher: `/state/instagram-login.json` and `/state/instagram.txt`, both mode 600. Never logged, never returned by any endpoint (only `username`, `hasPassword`).
- The SMS code is never logged (api, bot, fetcher).
- Code wait: 600 s. Wrong-code retries: up to 3 tries total. Codes are 6–8 digits.
- Automatic attempts: at most one per 1800 s; none while `blocked` (set by `bad_password`, `checkpoint`, `unknown` outcomes; cleared by any manual login or saving credentials). `code_timeout` / `code_wrong` do not block.
- Automatic re-login only on `login_required` for site `instagram`. `classify_error` returns `checkpoint` for checkpoint/challenge text, and "login required" wins over "rate-limit".
- One login at a time; a second start returns `409 {error:'login_in_progress'}`.
- Bot text Hebrew; Settings English; no emoji in dashboard UI.
- Settings link in the bot = `new URL(FEED_URL).origin + '/settings'`, https only.
- Facebook unchanged; cookies.txt paste stays (collapsed "Advanced" for Instagram).

## Review Focus

1. Fetcher restarted while a login waits for a code → state must read `idle`/`failed`, never a stuck `needs_code` (state is in memory only; persisted fields are credentials, `blocked`, `lastAutoAt`). Test: `test_fresh_manager_is_idle_even_if_blocked_persisted` in Task 2.
2. User sends 6 digits when no login is waiting → goes to chat as before. Test: `code message passes through when no login waits` in Task 5 (pure `shouldConsumeAsCode`).
3. Same reel shared twice during a login → retried once. Test: `retry queue dedupes urls` in Task 5.
4. Credentials saved with an empty password or username containing `@`/spaces → 400, nothing stored; `@user` is normalized to `user`. Test: `test_save_credentials_validates` in Task 2.
5. Second reel arrives while login is `running` → api answers `relogin_started` (joins), not `login_required`. Test: `autoRelogin joins a running login` in Task 3.

---

### Task 1: Classifier — `checkpoint` code, login-required priority

**Files:** Modify `packages/fetcher/fetch_core.py` (`classify_error`), test `packages/fetcher/test_fetch_core.py`; `packages/api/src/services/fetcher.client.ts` (`ImportErrorCode` adds `'checkpoint' | 'relogin_started'`); `packages/telegram/src/recipe-format.ts` (`errorMessage` case `checkpoint`).

**Interfaces:** Produces `classify_error(msg) -> 'unsupported_url'|'login_required'|'checkpoint'|'rate_limited'|'unavailable'`.

- [ ] Step 1: tests
```python
def test_classify_checkpoint():
    assert classify_error('ERROR: checkpoint required') == 'checkpoint'
    assert classify_error('challenge_required') == 'checkpoint'
def test_classify_login_beats_rate_limit():
    assert classify_error('rate-limit reached or login required') == 'login_required'
```
- [ ] Step 2: run `cd packages/fetcher && venv/bin/pytest -q` → FAIL
- [ ] Step 3: order: unsupported → checkpoint (`checkpoint`, `challenge`) → login (`login required`, `log in`, `cookies`, `not logged in`) → rate → unavailable. Bot: `checkpoint` → `` `${name} מבקש אימות חשבון — בדוק ב-Settings` ``.
- [ ] Step 4: pytest PASS; `npm test -w packages/telegram` PASS
- [ ] Step 5: commit

### Task 2: Fetcher `LoginManager` + endpoints + Playwright driver

**Files:** Create `packages/fetcher/ig_login.py`, `packages/fetcher/test_ig_login.py`; modify `app.py`, `Dockerfile`, `requirements.txt` (`playwright==1.65.2`).

**Interfaces (produces):**
- `cookies_to_netscape(cookies: list[dict]) -> str` — Playwright cookie dicts → Netscape text starting `# Netscape HTTP Cookie File\n`, only domains ending `instagram.com`; `expires<=0` → `0`.
- `classify_page(url: str, text: str) -> 'logged_in'|'code'|'bad_password'|'checkpoint'|'unknown'` — url/body-text heuristics (selectors live in the driver).
- `normalize_username(s) -> str|None` (strip, drop leading `@`, `^[A-Za-z0-9._]{1,30}$` else None).
- `class LoginManager(state_dir, driver_factory, clock=time.time, code_timeout=600, auto_interval=1800)`:
  - `save_credentials(username, password) -> dict` (raises `ValueError` on invalid), clears `blocked`, then `start(auto=False)`.
  - `start(auto: bool) -> dict` — raises `LoginBusy` if running/needs_code; raises `LoginRefused(reason)` with reason `no_credentials` | `blocked` | `too_soon` (auto only). Records `lastAutoAt` on auto. Runs `_run` in a thread.
  - `submit_code(code: str) -> dict` — raises `ValueError` unless `^\d{6,8}$` and state `needs_code`.
  - `status() -> {'username', 'hasPassword', 'login': {'state','at','error'?, 'attempt'?, 'hasScreenshot'}}`; `state ∈ idle|running|needs_code|ok|failed`; `error ∈ bad_password|checkpoint|unknown|code_timeout|code_wrong|browser`.
  - `forget()` — deletes credentials and screenshot.
  - Persisted in `instagram-login.json` (0600): `username`, `password`, `blocked`, `lastAutoAt`. Screenshot `instagram-login.png`.
  - On `ok`: write `cookies_to_netscape(driver.cookies())` atomically to `instagram.txt` (0600) via a callback `on_cookies(text)` passed by app.py (app also clears the `status.json` entry as PUT does).
- Driver protocol: `open_and_submit(username, password) -> outcome`, `submit_code(code) -> outcome`, `cookies() -> list[dict]`, `screenshot(path)`, `close()`; outcome = `classify_page` value. `PlaywrightDriver` (headless Chromium, locale `en-US`, mobile-ish UA not needed) dismisses "Save your login info?"/"Turn on notifications" by clicking "Not now"; for an SMS-choice page picks the SMS option then continues.
- app.py routes: `PUT /sessions/instagram/credentials`, `POST /sessions/instagram/login` (`{auto}`) → 409 `login_in_progress` / 409 `{error:'refused', reason}`, `POST /sessions/instagram/login/code`, `GET /sessions/instagram/login/screenshot` (png or 404). `GET /sessions` instagram entry merged with `manager.status()`. `DELETE /sessions/instagram` also `forget()`.

- [ ] Step 1: tests with a `FakeDriver(outcomes=[...])` and a fake clock:
  - `test_cookies_to_netscape` (domain filter, tab format, header)
  - `test_classify_page` (`/accounts/login/two_factor` → code; `/challenge/` → checkpoint when text lacks "code", code when text has "Enter the code"/"security code"; text "password was incorrect" → bad_password; `https://www.instagram.com/` with no login form text → logged_in)
  - `test_save_credentials_validates` (`'@burner.user'`→stored `burner.user`; `''` pw → ValueError; `'a b'` → ValueError; file mode 0o600)
  - `test_login_ok_writes_cookies` (outcomes `['logged_in']` → state ok, `on_cookies` called)
  - `test_code_flow_wrong_then_right` (`['code','code','logged_in']` with codes `'111111'`,`'222222'` → after first submit state needs_code + `error=='code_wrong'` + attempt 2; then ok)
  - `test_three_wrong_codes_fail_without_block`
  - `test_code_timeout_fails_without_block` (code_timeout=0.2)
  - `test_bad_password_blocks_auto` (then `start(auto=True)` → `LoginRefused('blocked')`; `start(auto=False)` works)
  - `test_auto_limit` (`start(auto=True)` twice within 1800 s → second `LoginRefused('too_soon')`)
  - `test_busy` (second start while needs_code → `LoginBusy`)
  - `test_fresh_manager_is_idle_even_if_blocked_persisted`
  - `test_status_never_contains_password`
- [ ] Step 2: run pytest → FAIL (module missing)
- [ ] Step 3: implement `ig_login.py`; tests wait on state with a small poll helper.
- [ ] Step 4: pytest PASS (all fetcher tests)
- [ ] Step 5: routes in app.py; Dockerfile: `ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright` and `RUN playwright install --with-deps chromium-headless-shell` (or `--only-shell chromium`) as root before `USER fetcher`; ensure readable. Build: `docker build -f packages/fetcher/Dockerfile .` succeeds.
- [ ] Step 6: commit

### Task 3: Api — proxy routes + automatic re-login on import

**Files:** Modify `packages/api/src/services/fetcher.client.ts`, `packages/api/src/routes/recipe.routes.ts`; create `packages/api/src/services/instagram.relogin.ts` + test `instagram.relogin.test.ts`.

**Interfaces:**
- client: `fetcherIgCredentials(body)`, `fetcherIgLogin(auto: boolean)`, `fetcherIgCode(code)`, `fetcherIgScreenshot(): Promise<Response>` (each returns `{status, data}` like `fetcherSessions`).
- `autoRelogin(start: (auto:boolean)=>Promise<{status:number;data:any}>): Promise<boolean>` — true when status 200 or 409 `login_in_progress` (joined); false otherwise or on throw.
- Route import catch: if `err.code==='login_required' && err.site==='instagram' && await autoRelogin(fetcherIgLogin)` → `422 {error:'relogin_started', site:'instagram'}`.
- Routes: `PUT /recipes/sessions/instagram/credentials`, `POST /recipes/sessions/instagram/login`, `POST /recipes/sessions/instagram/login/code`, `GET /recipes/sessions/instagram/login/screenshot` (stream png, `Cache-Control: no-store`). Register before `/recipes/sessions/:site`.

- [ ] Step 1: tests: `autoRelogin starts a login` (200 → true), `autoRelogin joins a running login` (409 login_in_progress → true), `autoRelogin refused` (409 refused → false), `autoRelogin fetcher down` (throws → false).
- [ ] Step 2: `npm test -w packages/api` → FAIL
- [ ] Step 3: implement
- [ ] Step 4: api tests PASS, `npx tsc -p packages/api --noEmit` clean
- [ ] Step 5: commit

### Task 4: Settings — Instagram login form

**Files:** Modify `packages/dashboard/src/app/settings/reel-sessions.tsx`.

- Instagram card: username (`autocomplete="username"`) + password (`autocomplete="current-password"`) + "Log in" → PUT credentials. When `hasPassword`: "Logged in as @user" + "Log in again" (POST login `{auto:false}`) + Disconnect.
- While `login.state` is `running`/`needs_code`, poll `GET /api/recipes/sessions` every 2 s. `needs_code`: input `inputMode="numeric"` `autoComplete="one-time-code"` + Confirm (POST code); show "Wrong code, try again" when `error==='code_wrong'`. `failed`: reason text map (`bad_password`: "Instagram says the password is wrong.", `checkpoint`: "Instagram wants to verify the account — see what it shows below.", `code_timeout`: "No code was entered in 10 minutes.", `code_wrong`: "The code was wrong 3 times.", `unknown`/`browser`: "Login didn't finish — see what Instagram showed below.") + `<img src="/api/recipes/sessions/instagram/login/screenshot?t=<at>">` when `hasScreenshot`.
- cookies.txt section for Instagram inside a `<details>` "Advanced: paste cookies.txt"; Facebook unchanged.

- [ ] Step 1: `npx tsc -p packages/dashboard --noEmit` and `npm run build -w packages/dashboard` pass
- [ ] Step 2: Playwright check against a local dev server with mocked `/api/recipes/sessions` responses: form renders, code field appears for `needs_code`, screenshot for `failed`.
- [ ] Step 3: commit

### Task 5: Bot — watch login, take the code, retry reels

**Files:** Create `packages/telegram/src/ig-relogin.ts` (pure) + `ig-relogin.test.ts`, `packages/telegram/src/features/ig-login.ts`; modify `features/recipe.ts` (extract `saveReel(api: Api, chatId: number, url: string, force: boolean)`), `api-client.ts` (`getIgLogin()`, `submitIgCode(code)`), `feed-url.ts` (`settingsUrl()`), `bot.ts` (register `igLoginFeature` before `recipeFeature`), `recipe-format.ts` (texts).

**Interfaces:**
- `parseLoginCode(text: string): string|null` — trims, strips spaces/dashes, `^\d{6,8}$`.
- `shouldConsumeAsCode(text, loginState): string|null` — code only when `loginState==='needs_code'`.
- `class RetryQueue { add(chatId, url, force): void; drain(): {chatId,url,force}[] }` — dedupes by url.
- `nextAction(prev: LoginView|null, cur: LoginView): 'none'|'ask_code'|'wrong_code'|'success'|'failed'` where `LoginView={state, error?, attempt?}`.
- Texts: `RELOGIN_STARTED='אינסטגרם התנתק — מתחבר מחדש…'`, `ASK_CODE='אינסטגרם שלח קוד ב-SMS — שלח לי אותו כאן'`, `WRONG_CODE='הקוד שגוי — שלח שוב'`, `RELOGIN_OK='התחברתי מחדש לאינסטגרם'`, `reloginFailed(error)` (Hebrew per error) + inline URL button "Settings" → `settingsUrl()`.
- Watcher: one at a time per process; polls `getIgLogin()` every 3 s, up to 11 min; on `success` drains queue and `saveReel` each; on `failed` clears the queue with the failure message. On the recipe side, `relogin_started` → queue reel, edit pending message to `RELOGIN_STARTED`, start watcher if not running. `login_required`/`rate_limited` messages keep a Settings button.
- Code handler: on `message:text`, if `parseLoginCode` matches, fetch state; if `needs_code` → submit, delete user's message, reply 'בודק…'; else `next()`.

- [ ] Step 1: tests: `parseLoginCode` (`'123 456'`→`'123456'`, `'12345'`→null, `'abc123456'`→null), `code message passes through when no login waits`, `retry queue dedupes urls`, `nextAction` (null→needs_code = ask_code; needs_code(attempt1)→needs_code(code_wrong, attempt2) = wrong_code; needs_code→ok = success; running→failed = failed; ok→ok = none).
- [ ] Step 2: `npm test -w packages/telegram` → FAIL
- [ ] Step 3: implement pure module, then feature wiring
- [ ] Step 4: tests PASS; `npx tsc -p packages/telegram --noEmit` clean
- [ ] Step 5: docs (CLAUDE.md recipe-reels section + endpoint table), commit

### Task 6: Deploy

- [ ] `MAC_MINI_HOST=ilyalibin@brain.local ./deploy.sh fetcher`, then `api`, `telegram`, `dashboard`. Server compose unchanged (fetcher state volume already mounted).
- [ ] Verify: `GET /recipes/sessions` on the server shows `hasPassword:false`, `login.state:'idle'`; fetcher container can launch Chromium (`docker exec ... python -c` launching headless and closing).
- [ ] Live login by the user in Settings; iterate selectors in `PlaywrightDriver` if the page classification misfires.
