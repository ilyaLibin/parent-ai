# Browser agent on brain.local — design (2026-12-04)

## Intent
The user asks the Telegram bot to do something on a website — check a status, fill a form,
look something up. A Claude Code session on the Mac mini does the thinking (on the user's
Claude subscription, not paid API tokens) and drives a real Chrome there. When a site needs a
login or anything else from the user, the bot says so in Telegram; for logins it sends a link
that opens that same browser on the phone, the user logs in, taps **Done**, and Claude
continues. The user can open the live browser any time. The user is mostly on the phone.

## Goals
- Start a browser task from Telegram, in free text or with `/web <task>`.
- The thinking runs in `claude -p` on the Mac mini under the user's subscription login.
- Logins persist between tasks (one dedicated Chrome profile).
- Phone-friendly live view + control of that Chrome, behind the dashboard's existing login.
- Claude can ask the user questions through the bot and continue with the answer.
- The final result comes back to the chat.

## Non-goals
- Several browsers / several tasks running at once (one Chrome, one task at a time; the rest queue).
- Full Mac remote desktop (option B, possible later as a fallback for odd cases).
- A dashboard page with browser-task history (v1 lives in Telegram).
- Falling back to the paid Gemini/Claude API when the subscription is rate-limited.

## Anti-goals
- Claude acting in the user's everyday Chrome profile or reaching the Mac outside its
  workspace folder and the browser.
- The CDP port reachable from anywhere but the Mac itself.
- The bot answering a Claude question with a message the user meant for the normal chat.

## Constraints (found on the server)
- brain.local: macOS 26, 16 GB, a logged-in GUI session, Claude Code 2.1.132 at
  `~/.local/bin/claude`, Google Chrome installed, `cloudflared` (tunnel `brain`) sending
  `brain.chia.so` → nginx `:443` → dashboard `127.0.0.1:3333`; nginx already routes `/logs/`
  to another local service, so `/browser/` can be routed the same way.
- The bot and api run in Docker; `claude` and Chrome must run on the host. So a small
  **host service** is needed; containers reach it via `host.docker.internal`.
- Chrome refuses remote debugging on the default profile — a separate `--user-data-dir` is required anyway.
- Risk accepted by the user: they choose which sites it visits; prompt injection from pages is not designed against beyond the anti-goals above.

## Approaches (for the live view)
- **A. Screencast viewer of the tab (chosen).** A page streams the tab Claude works in via
  the Chrome DevTools Protocol (`Page.startScreencast`) and sends taps/typing back
  (`Input.*`). Chrome renders in phone size while the viewer is open. Best on a phone; costs a
  few hundred lines and handles one tab at a time (pop-ups need tab switching).
- **B. Whole-Mac remote desktop (noVNC → macOS Screen Sharing).** Nearly free to build, shows
  everything, but pinch-and-pan on a phone and exposes the whole Mac. Kept as a later fallback.
- (Dropped: Ardia — Mac desktop browser with a CLI but no remote view; Chromium-in-Docker +
  noVNC — the user chose to use what the Mac mini already has.)

## Design

### 1. Host service `packages/browser-runner` (Node, launchd user agent)
Runs on the Mac host, not in Docker. Listens on one port (e.g. 3060). Owns:
- **Chrome**: starts Google Chrome (headed, its own window) with
  `--user-data-dir=~/browser-agent/chrome-profile --remote-debugging-port=9222
  --remote-debugging-address=127.0.0.1` if it isn't already up; restarts it if it dies.
- **Tasks** (state in a small SQLite/JSON file next to the service): `id, chatId, prompt,
  status (queued|running|waiting_user|waiting_login|done|failed), claudeSessionId, question,
  result, createdAt, updatedAt`. One task runs at a time; others queue.
- **Running Claude**: `claude -p "<task prompt>" --output-format json` with cwd
  `~/browser-agent/`, a tool allowlist (browser tools + the helper commands below, nothing
  else), a max-turns/timeout guard (builder's call, ~20 min per run). Captures `session_id`.
  To continue: `claude -p --resume <session_id> "<user's answer | 'The user finished logging in.'>"`.
- **HTTP API** for the bot (bearer token `BROWSER_RUNNER_TOKEN`):
  `POST /tasks {chatId, prompt}`, `GET /tasks/:id`, `POST /tasks/:id/reply {text}`,
  `POST /tasks/:id/done` (login finished), `POST /tasks/:id/cancel`, `GET /tasks?active=1`.
- **Events to the bot**: the runner pushes task events (question, needs login, result,
  failure) to the bot; mechanism is the builder's call (bot polling `GET /tasks?changed_since=`
  like the re-login watcher, or the runner calling the api's Telegram service).
- **Viewer** at `/browser/` (HTML + WebSocket), see §3.

### 2. Claude's workspace `~/browser-agent/` (checked in under `packages/browser-runner/agent/`, copied on deploy)
- `CLAUDE.md`: you are running unattended for the user via Telegram; use the browser tools;
  never pay, send messages, or delete anything without `ask`ing first; when a page needs a
  login or a CAPTCHA, call `need-login` and end your turn; keep the final answer short, in the
  user's language (usually Hebrew).
- Browser control: Playwright MCP connected to the running Chrome over CDP
  (`--cdp-endpoint http://127.0.0.1:9222`), configured in the workspace `.mcp.json`
  (builder may pick the browser-use skill instead if it fits better).
- Helper commands (tiny scripts calling the runner on localhost, task id from an env var):
  - `ask "<question>"` → task `waiting_user`, the bot sends the question; the command tells
    Claude to end its turn now.
  - `need-login "<site>" "<what to do>"` → task `waiting_login`, the bot sends the viewer link
    with a **Done** button; Claude ends its turn.
  - `notify "<text>"` → a progress message, Claude keeps going.

### 3. Live view (phone)
- Link: `https://brain.chia.so/browser/?t=<token>` — behind the existing Cloudflare Access
  login, plus a per-link token (brain.local is also reachable on the LAN without Access).
  nginx gets a `location /browser/` with WebSocket upgrade → runner.
- Page: full-screen JPEG frames of the active tab; tap → mouse click at that point; drag →
  scroll (wheel); a text bar at the bottom → `Input.insertText` (Hebrew works) plus Enter /
  Backspace / Tab keys; back button; a tab strip when more than one tab is open (new tabs,
  e.g. "Sign in with Google" pop-ups, switch in automatically); **Done** button (when a task
  waits for a login) which resumes the task.
- While a viewer is connected, the tab is emulated at the phone's size
  (`Emulation.setDeviceMetricsOverride`, mobile, the phone's DPR); cleared on disconnect.
- Works with no task too: `/browser` in the bot sends the link any time (e.g. to log in to a
  site ahead of time).

### 4. Bot (`packages/telegram`)
- `/web <task>` starts a task. The general Gemini agent also gets a `startBrowserTask` tool
  so "check on site X…" in free text works; it just hands the prompt over.
- Replies: a question from Claude is sent with Telegram **ForceReply**; a message that is a
  reply to that question goes to the task (`POST /tasks/:id/reply`). Other messages go to the
  normal chat as today.
- Login: message "צריך להתחבר ל-<site>" + buttons **Open browser** (viewer link) and **Done**.
- Final result: sent as a normal message. Failures: short reason + the viewer link.
- `/browser` → viewer link; `/webstop` → cancel the running task.

### 5. Deploy
- `deploy.sh` doesn't cover host services; add a `browser-runner` target that rsyncs the
  package and the agent workspace, installs deps, and (re)loads the launchd plist. Never
  touch the server compose file; the nginx `location` is a one-time manual edit (documented).
- Env: `BROWSER_RUNNER_TOKEN` (shared with bot), `BROWSER_RUNNER_URL`
  (`http://host.docker.internal:3060` in compose for the bot).

## Decisions after the builder check (designer's calls — the user may overrule)
- **Viewer while Claude is working:** watch-only. Taps/typing work only when no task is
  running or the task waits for a login/reply. Phone-size emulation is applied only when input
  is enabled, so the page never reflows under Claude; a running task shows the desktop-size
  page scaled to the screen. A **Stop & take over** button cancels the run (same as `/webstop`)
  for when the user wants to step in.
- **Waiting tasks don't hold the slot.** `waiting_user` / `waiting_login` free the runner, so the
  next queued task can start; each task works in its own tab (logins are shared — that's the
  point). A waiting task expires after 24 h → `failed`, with a short note in the chat.
  `/webstop` cancels the running task; a waiting one is cancelled by replying "stop" to its question.
- **Owner only.** `/web`, `/browser`, the ForceReply routing and the viewer are limited to
  `TELEGRAM_CHAT_ID` (`isOwnerChat`, as in `ig-login.ts`). Scheduled tasks *may* call
  `startBrowserTask` (e.g. "every morning check X on site Y"); their questions and results go to
  the owner chat.
- **Gemini starts the task right away** when the user asks for something on a website — the
  user's flow is "I ask, it spins up". No confirmation step; it replies "started, I'll report back".
- **Subscription login:** `claude auth status` on brain.local currently says *not logged in*
  (and a launchd agent can't rely on the keychain anyway). One manual step: the user runs
  `claude setup-token` on the Mac mini once; the long-lived token goes into the runner's env file
  (`~/browser-agent/runner.env`, mode 600) as `CLAUDE_CODE_OAUTH_TOKEN`, never into the repo or
  the bot. The runner reports "Claude login expired" to the chat when a run fails on auth.
- **Browser side limits (cheap, so done although the risk is accepted):** Chrome's download
  folder is `~/browser-agent/downloads`; `file://` URLs are blocked in that profile (Chrome
  `URLBlocklist` policy or Playwright MCP's blocked origins); the Claude tool allowlist has no
  Bash/Read/Write outside the helper commands.

## Left to the builder
Exact port numbers, task state storage, event delivery to the bot, the Claude tool allowlist
format, screencast frame rate/quality, how the viewer handles pinch-zoom, max-turns/timeout values.
