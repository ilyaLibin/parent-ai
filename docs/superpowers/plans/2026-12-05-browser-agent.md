# Browser Agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Telegram → Claude Code (subscription) on the Mac mini drives a dedicated Chrome; the user logs in through a phone live view and answers questions by replying in Telegram.

**Architecture:** A new host-side package `packages/browser-runner` (Node 25, TypeScript run directly by Node's type stripping, `node:sqlite`, one dependency `ws`) runs under launchd. It owns Chrome (CDP on 127.0.0.1:9222), a task queue that spawns `claude -p` / `--resume`, an HTTP API for the bot and api containers, a durable event outbox the bot polls, and the `/browser/` screencast viewer. The api gets a `startBrowserTask` Gemini tool; the bot gets `/web`, `/browser`, `/webstop`, the event poller and reply routing.

**Tech Stack:** Node 25 (host), `node:sqlite`, `node:test`, `ws`, Chrome DevTools Protocol, Playwright MCP (`@playwright/mcp`, `--cdp-endpoint`), Claude Code 2.1.x CLI, grammY, Hono/Gemini tool registry, launchd, nginx.

**Spec:** `docs/superpowers/specs/2026-12-04-browser-agent-design.md`

## Global Constraints
- Runs on the host, never in Docker; containers reach it at `http://host.docker.internal:3060`.
- Runner port **3060**; Chrome CDP **127.0.0.1:9222** only; Chrome profile `~/browser-agent/chrome-profile`; downloads `~/browser-agent/downloads`.
- Workspace `~/browser-agent/` (source of truth: `packages/browser-runner/agent/`).
- Auth: bot/api → runner with `Authorization: Bearer $BROWSER_RUNNER_TOKEN`; helper commands → runner with the per-run secret `BROWSER_TASK_SECRET`; viewer with a per-link token (24 h).
- Claude: `CLAUDE_CODE_OAUTH_TOKEN` from `~/browser-agent/runner.env` (mode 600), never in the repo, the bot or the api.
- One task `running` at a time; `waiting_user`/`waiting_login` free the slot; waiting tasks expire after **24 h** → `failed`.
- Per-run guard: kill `claude` after **20 min**; `--max-turns 60`.
- Owner only: every bot entry point checks `isOwnerChat(chatId, TELEGRAM_CHAT_ID)`; scheduled tasks' browser tasks report to `TELEGRAM_CHAT_ID`.
- Viewer input works only when no task is `running`; phone emulation only while input is enabled.
- Bot copy in Hebrew; viewer UI uses SVG icons, no emoji.
- Never overwrite the server compose file; nginx and `runner.env` are manual one-time steps (documented).

## Review Focus
1. Runner restarts while `claude` runs → that task must not stay `running` forever: on startup it becomes `failed` ("runner restarted") with an event. (Task 1 test `startup fails orphaned running tasks`)
2. Bot restarts with undelivered events → nothing lost or doubled: events stay until acked. (Task 1 test `events are redelivered until acked`)
3. Claude exits non-zero, times out, or fails on auth → `failed` with a useful reason; auth failures say the Claude login expired. (Task 2 tests)
4. User replies to a question whose task is no longer waiting → bot answers "המשימה כבר לא מחכה לתשובה", not silence or a crash. (Task 3 test `reply to non-waiting task is 409`, Task 7 handler)
5. Old/forged viewer link → 401 and the page says to send /browser again. (Task 4 test `viewer rejects expired token`)

---

### Task 1: Runner package, task store and state machine

**Files:**
- Create: `packages/browser-runner/package.json` (`"type": "module"`, scripts `start: node src/index.ts`, `test: node --test src/*.test.ts`, dep `ws`), `tsconfig.json` (noEmit, `allowImportingTsExtensions`, `erasableSyntaxOnly` — no enums/namespaces/parameter properties)
- Create: `packages/browser-runner/src/store.ts`, `src/store.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type TaskStatus = 'queued'|'running'|'waiting_user'|'waiting_login'|'done'|'failed'|'cancelled';
  interface Task { id: number; chatId: string; prompt: string; status: TaskStatus; sessionId: string|null;
    question: string|null; questionMessageId: number|null; pendingInput: string|null; result: string|null; createdAt: number; updatedAt: number }
  type EventType = 'started'|'notify'|'question'|'need_login'|'result'|'failed'|'expired';
  interface RunnerEvent { seq: number; taskId: number; chatId: string; type: EventType; text: string; site?: string }
  class Store { constructor(path: string, now?: () => number)
    createTask(chatId: string, prompt: string): Task
    get(id: number): Task|null; list(filter?: {active?: boolean}): Task[]
    nextQueued(): Task|null; running(): Task|null
    setStatus(id: number, status: TaskStatus, patch?: Partial<Pick<Task,'sessionId'|'question'|'result'|'pendingInput'>>): Task
    setQuestionMessage(id: number, messageId: number): void; byQuestionMessage(messageId: number): Task|null
    addEvent(e: Omit<RunnerEvent,'seq'>): RunnerEvent; events(after: number): RunnerEvent[]; ack(upTo: number): void
    failOrphans(): Task[]        // running → failed "runner restarted", emits 'failed'
    expireWaiting(maxAgeMs: number): Task[]  // waiting_* older than maxAgeMs → failed, emits 'expired'
    issueViewerToken(ttlMs: number): string; checkViewerToken(t: string): boolean }
  ```
- `active` = queued | running | waiting_user | waiting_login.

- [ ] **Step 1: Write failing tests** in `store.test.ts` (temp-dir DB):
  - `createTask queues and nextQueued returns oldest`: two tasks → `nextQueued().id === first.id`, status `queued`.
  - `startup fails orphaned running tasks`: set one `running`, new `Store` on same file, `failOrphans()` → status `failed`, result `'runner restarted'`, one `failed` event.
  - `events are redelivered until acked`: add 3 events, `events(0).length === 3`; `ack(2)`; `events(0).map(e=>e.seq)` equals `[3]`.
  - `expireWaiting`: `waiting_user` updated 25 h ago → `failed` + `expired` event; one updated 1 h ago untouched.
  - `byQuestionMessage`: after `setQuestionMessage(id, 555)` → returns the task.
  - `viewer tokens`: issued token checks true; with clock moved past ttl → false; random string → false.
- [ ] **Step 2: Run** `cd packages/browser-runner && npm test` — Expected: FAIL (module not found).
- [ ] **Step 3: Implement `Store`** with `node:sqlite` `DatabaseSync`, tables `tasks`, `events` (seq INTEGER PRIMARY KEY, acked flag), `viewer_tokens` (token, expires_at). Tokens: `randomBytes(24).toString('base64url')`.
- [ ] **Step 4: Run** `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "browser-runner: task store, event outbox, viewer tokens"`

### Task 2: Claude runs (spawn, resume, results)

**Files:**
- Create: `packages/browser-runner/src/claude.ts`, `src/claude.test.ts`

**Interfaces:**
- Consumes: `Task`, `Store` (Task 1).
- Produces:
  ```ts
  interface RunOutcome { kind: 'finished'; sessionId: string; text: string } | { kind: 'error'; sessionId: string|null; reason: string; auth: boolean }
  function claudeArgs(opts: { prompt: string; resume?: string }): string[]
  function parseOutcome(exitCode: number|null, stdout: string, stderr: string, timedOut: boolean): RunOutcome
  type Spawner = (args: string[], env: Record<string,string>, cwd: string, timeoutMs: number) => Promise<{ code: number|null; stdout: string; stderr: string; timedOut: boolean }>
  function runClaude(spawner: Spawner, opts: { prompt: string; resume?: string; taskId: number; secret: string; workspace: string; localUrl: string; oauthToken: string }): Promise<RunOutcome>
  ```
- `claudeArgs` = `['-p', prompt, '--output-format', 'json', '--max-turns', '60', '--mcp-config', '.mcp.json', '--strict-mcp-config', '--allowedTools', 'mcp__playwright', 'Bash(bin/ask:*)', 'Bash(bin/need-login:*)', 'Bash(bin/notify:*)', '--disallowedTools', 'Write', 'Edit', 'WebFetch', 'WebSearch']` plus `'--resume', id` when resuming.
- Env passed to the child: `CLAUDE_CODE_OAUTH_TOKEN`, `BROWSER_TASK_ID`, `BROWSER_TASK_SECRET`, `BROWSER_RUNNER_LOCAL_URL` (`http://127.0.0.1:3060`), `PATH`, `HOME`. Nothing else from the runner's env.

- [ ] **Step 1: Write failing tests:**
  - `claudeArgs adds resume`: includes `['--resume','abc']` only when given; always includes `'--strict-mcp-config'`.
  - `parseOutcome success`: stdout `{"type":"result","is_error":false,"result":"נמצא","session_id":"s1"}` code 0 → `{kind:'finished', sessionId:'s1', text:'נמצא'}`.
  - `parseOutcome timeout`: `timedOut: true` → error, reason contains `'20 min'`.
  - `parseOutcome auth`: code 1, stderr `Invalid API key · Please run /login` → `auth: true`; also `is_error:true` with result containing `OAuth token has expired` → `auth: true`.
  - `parseOutcome garbage`: code 1, stdout not JSON, stderr `boom` → error, reason ends with `boom` (last 300 chars of stderr).
  - `runClaude passes only the allowed env`: fake spawner records env; keys are exactly the six above.
- [ ] **Step 2: Run** `npm test` — Expected: FAIL.
- [ ] **Step 3: Implement.** Real spawner in the same file: `child_process.spawn('claude', ...)` with `PATH` including `~/.local/bin`, kill (`SIGTERM`, then `SIGKILL` after 5 s) at the timeout.
- [ ] **Step 4: Run** `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "browser-runner: run and resume claude -p, classify outcomes"`

### Task 3: Scheduler + HTTP API

**Files:**
- Create: `packages/browser-runner/src/scheduler.ts`, `src/server.ts`, `src/scheduler.test.ts`, `src/server.test.ts`

**Interfaces:**
- Consumes: `Store`, `runClaude`, `RunOutcome`.
- Produces:
  ```ts
  class Scheduler { constructor(store: Store, run: (t: Task, input: {prompt: string; resume?: string}) => Promise<RunOutcome>)
    submit(chatId: string, prompt: string): Task      // queue + kick
    reply(taskId: number, text: string): Task          // waiting_user → queued(resume) ; text 'stop' → cancelled
    loginDone(taskId: number): Task                    // waiting_login → queued(resume "The user finished logging in.")
    cancel(taskId: number): Task                       // kills a running child; any active → cancelled
    // helper callbacks, only for the running task with matching secret:
    ask(taskId: number, question: string): void        // → waiting_user + 'question' event
    needLogin(taskId: number, site: string, what: string): void // → waiting_login + 'need_login' event
    notify(taskId: number, text: string): void          // 'notify' event
    inputEnabled(): boolean }                           // no task running
  function createServer(deps: { store: Store; scheduler: Scheduler; token: string; viewerBase: string }): http.Server
  ```
- On run finish: if status is still `running` → `done` + `result` event (text, or `'סיימתי.'` when empty); if `waiting_*` → keep. Error → `failed` + event; auth → text `'החיבור של Claude פג — צריך להריץ claude setup-token במק מיני'`. Then start the next queued task.
- Resume input for a reply is the user's text verbatim, stored as `pendingInput` while the task is queued; a queued task with `sessionId` + `pendingInput` runs as a resume.
- Routes (bearer `token`): `POST /tasks {chatId,prompt}` → 201 Task; `GET /tasks?active=1`; `GET /tasks/:id`; `POST /replies {messageId,text}` → 200 Task | 404 unknown message | 409 not waiting; `POST /tasks/:id/question-message {messageId}`; `POST /tasks/:id/done`; `POST /tasks/:id/cancel`; `GET /events?after=N`; `POST /events/ack {upTo}`; `POST /viewer-links` → `{url: viewerBase + '?t=' + token}`.
- Local helper routes (from 127.0.0.1 only, header `X-Task-Secret`): `POST /local/ask {question}`, `/local/need-login {site,what}`, `/local/notify {text}`; task id from header `X-Task-Id`. Wrong secret or task not running → 403.

- [ ] **Step 1: Write failing tests** (fake `run` controlled by a deferred promise):
  - `one task runs at a time`: submit two; first `running`, second `queued`; finish first → second `running`.
  - `waiting frees the slot`: first calls `ask` then its run resolves; second starts; first is `waiting_user` and `question` event exists.
  - `reply resumes with the user's text`: run called again with `{prompt:'כן', resume: sessionId}`.
  - `reply stop cancels`: `reply(id,'stop')` → `cancelled`.
  - `auth failure message`: run resolves `{kind:'error',auth:true}` → `failed` event text contains `claude setup-token`.
  - server: `missing bearer is 401`; `reply to non-waiting task is 409`; `unknown message is 404`; `local ask with wrong secret is 403`; `events then ack` round-trip.
- [ ] **Step 2: Run** `npm test` — Expected: FAIL.
- [ ] **Step 3: Implement** with `node:http` (no framework). Secrets per run: `randomBytes(16)`, kept in memory for the running task only.
- [ ] **Step 4: Run** `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "browser-runner: queue, waiting states, HTTP API and helper callbacks"`

### Task 4: Chrome + CDP + live viewer

**Files:**
- Create: `packages/browser-runner/src/chrome.ts`, `src/cdp.ts`, `src/viewer.ts`, `src/viewer-input.ts`, `src/viewer-input.test.ts`, `src/viewer.test.ts`, `packages/browser-runner/public/viewer.html`

**Interfaces:**
- Consumes: `Store.checkViewerToken`, `Scheduler.inputEnabled/loginDone/cancel`, `Store.list`.
- Produces:
  ```ts
  function chromeArgs(home: string): string[]   // --user-data-dir, --remote-debugging-port=9222, --remote-debugging-address=127.0.0.1, --no-first-run, --no-default-browser-check
  class ChromeKeeper { start(): Promise<void>; ensure(): Promise<void> }  // spawn Chrome binary if http://127.0.0.1:9222/json/version fails; recheck every 30 s
  class Cdp { static connect(wsUrl: string): Promise<Cdp>; send(method: string, params?: object, sessionId?: string): Promise<any>; on(event: string, fn: (params: any, sessionId?: string) => void): void }
  type ViewerMsg = {t:'tap',x:number,y:number} | {t:'scroll',dx:number,dy:number,x:number,y:number} | {t:'text',text:string} | {t:'key',key:'Enter'|'Backspace'|'Tab'} | {t:'back'} | {t:'tab',targetId:string} | {t:'size',w:number,h:number,dpr:number} | {t:'done'} | {t:'stop'}
  function toCdp(msg: ViewerMsg, scale: number): {method: string; params: object}[]   // pure mapping
  function attachViewer(server: http.Server, deps): void  // WebSocket at /browser/ws?t=TOKEN; static page at /browser/
  ```
- Behaviour: browser-level CDP connection (`/json/version` → `webSocketDebuggerUrl`), `Target.setDiscoverTargets`; viewer follows the most recently created/navigated page target, tab strip lists page targets; `Page.startScreencast {format:'jpeg', quality:60, everyNthFrame:1}` + `screencastFrameAck`; frames sent as binary with a small JSON header (targetId, width, height). When `inputEnabled()` and a `size` arrived → `Emulation.setDeviceMetricsOverride {width,height,deviceScaleFactor:dpr,mobile:true}` + `Emulation.setTouchEmulationEnabled`; cleared (`clearDeviceMetricsOverride`) when input becomes disabled or the last viewer disconnects. Input messages are dropped while input is disabled; the server tells the page `{t:'mode', input:boolean, waitingLogin:boolean}`.
- At start: `Browser.setDownloadBehavior {behavior:'allow', downloadPath: ~/browser-agent/downloads}`; on any page target URL starting `file:` → `Page.navigate about:blank` (the "no local files" rule; ruling vs spec's policy idea — Chrome policies would also hit the user's own Chrome).
- `toCdp` mapping: tap → `Input.dispatchMouseEvent` mousePressed+mouseReleased (button left, clickCount 1) at `x*scale,y*scale`; scroll → `mouseWheel` deltaX/deltaY; text → `Input.insertText`; key → keyDown+keyUp with `key`, `code`, `windowsVirtualKeyCode` (Enter 13, Backspace 8, Tab 9); back → `Runtime.evaluate history.back()`.
- `viewer.html`: full-screen `<canvas>`, bottom bar (text field + send, Enter, Backspace, back, tabs), **Done** visible only when `waitingLogin`, **Stop & take over** visible while a task is running, banner "Claude is working — watching only" when input is off, "Link expired — send /browser in Telegram" on 401. SVG icons only.

- [ ] **Step 1: Write failing tests:**
  - `toCdp tap scales`: `{t:'tap',x:10,y:20}`, scale 2 → two `Input.dispatchMouseEvent` with x 20, y 40, types `mousePressed`,`mouseReleased`.
  - `toCdp hebrew text`: `{t:'text',text:'שלום'}` → `[{method:'Input.insertText', params:{text:'שלום'}}]`.
  - `toCdp enter`: keyDown/keyUp with `windowsVirtualKeyCode: 13`.
  - `chromeArgs binds loopback`: contains `--remote-debugging-address=127.0.0.1` and the profile path under home.
  - `viewer rejects expired token`: HTTP upgrade to `/browser/ws?t=bad` → 401; `GET /browser/?t=bad` still serves the page (it shows the expired message after the socket fails).
- [ ] **Step 2: Run** `npm test` — Expected: FAIL.
- [ ] **Step 3: Implement** the files above (`ws` `WebSocketServer({noServer:true})`; Node's global `WebSocket` for CDP).
- [ ] **Step 4: Run** `npm test` — Expected: PASS.
- [ ] **Step 5: Manual check on the laptop:** start a local Chrome with `chromeArgs`, `node src/index.ts` (Task 5 entry), open `http://localhost:3060/browser/?t=<token>` in a phone-sized devtools window, tap a link, type text. Expected: page follows, frames update.
- [ ] **Step 6: Commit** `git commit -m "browser-runner: keep Chrome running, CDP screencast viewer with phone input"`

### Task 5: Entry point, Claude workspace, helper commands

**Files:**
- Create: `packages/browser-runner/src/index.ts`, `src/config.ts`
- Create: `packages/browser-runner/agent/CLAUDE.md`, `agent/.mcp.json`, `agent/bin/ask`, `agent/bin/need-login`, `agent/bin/notify`, `agent/.claude/settings.json`
- Test: `packages/browser-runner/src/helpers.test.ts`

**Interfaces:**
- Consumes: everything above.
- `config.ts` reads env: `BROWSER_RUNNER_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `BROWSER_VIEWER_BASE` (default `https://brain.chia.so/browser/`), `BROWSER_AGENT_HOME` (default `~/browser-agent`), port 3060. Missing token → exit with a clear message.
- `index.ts`: load `runner.env` (simple `KEY=value` parser) → Store (`$HOME/browser-agent/runner.db`) → `failOrphans()` → ChromeKeeper → Scheduler → server + viewer → `expireWaiting(24h)` every minute.
- `.mcp.json`: server `playwright` = `npx @playwright/mcp@<pinned version> --cdp-endpoint http://127.0.0.1:9222 --output-dir ./downloads`.
- `bin/*`: Node scripts (`#!/usr/bin/env node`) POSTing to `$BROWSER_RUNNER_LOCAL_URL/local/...` with `X-Task-Id`/`X-Task-Secret`; `ask` and `need-login` print `Sent to the user. End your turn now with a one-line note; you will be resumed with their answer.`; exit 1 with the server's error otherwise.
- `CLAUDE.md` (English, short): unattended for the owner via Telegram; open a new tab for each task (`browser_tabs` new) and work there; use `bin/ask` for anything ambiguous and **before paying, sending a message/form to a person, or deleting anything**; on a login page or CAPTCHA call `bin/need-login "<site>" "<what to do>"` and stop; after being resumed check the page again; use `bin/notify` sparingly for long tasks; final answer short, in the language of the task (usually Hebrew), plain text.

- [ ] **Step 1: Write failing test** `helpers.test.ts`: run `agent/bin/ask "שאלה?"` as a child process against a test server (Task 3's `createServer` with a fake scheduler) with env vars set → exit 0, scheduler `ask` received `(id, 'שאלה?')`; with a wrong secret → exit 1.
- [ ] **Step 2: Run** `npm test` — Expected: FAIL.
- [ ] **Step 3: Implement** the files above.
- [ ] **Step 4: Run** `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "browser-runner: entry point, Claude workspace and helper commands"`

### Task 6: api — `startBrowserTask` tool

**Files:**
- Create: `packages/api/src/services/browser-runner.client.ts`, `packages/api/src/agents/browser.tools.ts`, `packages/api/src/agents/browser.tools.test.ts`
- Modify: `packages/api/src/agents/tool-registry.ts` (register like the Google tools), `packages/api/src/agents/generic.agent.ts` (one prompt line)

**Interfaces:**
- Consumes: runner `POST /tasks`.
- Produces: `createBrowserTools(deps: { submit: (chatId: string, prompt: string) => Promise<{id:number; status:string}>; ownerChat: () => string|undefined })` returning `{definitions, implementations}`; tool `startBrowserTask { task: string }` → `{success:true, taskId, status, note:'Started. The browser agent will report in this chat.'}`; chatId = `ctx.chatId ?? ownerChat()`; no runner configured (`BROWSER_RUNNER_URL` unset) → `{success:false, error:'Browser agent is not set up'}`.
- Tool description: "Hand a task that needs a real web browser (visit a site, log in, fill a form, check something on a page) to the browser agent on the home server. Put the full task, with URLs and details from the conversation, in `task`. It runs for minutes and reports back in Telegram by itself — don't wait for it."
- Prompt line in `generic.agent.ts`: "For anything that needs browsing a website, call startBrowserTask with a complete task description, then tell the user it started."

- [ ] **Step 1: Write failing tests:** `uses chat id from context`; `scheduled run falls back to owner chat` (`ctx.chatId` undefined → `ownerChat()` value); `empty task fails`; `runner error becomes success:false`.
- [ ] **Step 2: Run** `cd packages/api && DB_PATH=$(mktemp -d)/t.db node --import tsx --test src/agents/browser.tools.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the api suite (`DB_PATH=$(mktemp -d)/t.db npm test`) and `npx tsc --noEmit -p packages/api` — Expected: PASS, clean.
- [ ] **Step 5: Commit** `git commit -m "api: startBrowserTask hands web tasks to the browser agent"`

### Task 7: Bot — commands, event poller, reply routing

**Files:**
- Create: `packages/telegram/src/browser-format.ts`, `src/browser-format.test.ts`, `src/features/browser.ts`
- Modify: `packages/telegram/src/api-client.ts` (runner client functions, base `BROWSER_RUNNER_URL`, bearer `BROWSER_RUNNER_TOKEN`), `src/bot.ts` (register `browserFeature` before `igLoginFeature`, start the poller, add commands `web`, `browser`, `webstop`)

**Interfaces:**
- Consumes: runner routes (Task 3), `isOwnerChat`.
- Produces (pure, tested): `eventMessage(e: RunnerEvent, viewerUrl?: string): { text: string; keyboard?: InlineKeyboard; forceReply?: boolean }`; `parseCallback(data: string): {action:'done'|'stop'; taskId:number}|null` for `bw:done:<id>` / `bw:stop:<id>`.
- Copy: started `'התחלתי לעבוד על זה בדפדפן — אעדכן כאן.'`; question `'❓ ' + text` with ForceReply (`input_field_placeholder: 'תשובה'`); need_login `'צריך להתחבר ל-' + site + '. ' + what` + buttons `[פתח דפדפן](url)` `[סיימתי ✔︎](bw:done:id)`; result: text as is; failed `'המשימה נכשלה: ' + reason` + `[פתח דפדפן](url)`; expired `'המשימה בוטלה — לא הגיעה תשובה תוך 24 שעות.'`; notify: text as is.
- Poller: every 3 s, `GET /events?after=lastSeq` (start at 0; delivered = acked so restarts are safe), send each, for `question` call `question-message` with the sent message id, then `POST /events/ack`. A send failure stops the batch (retry next tick). For `need_login`/`failed` the poller first gets a viewer link.
- Handlers (owner only, else `next()`): `/web <task>` → submit, reply started (empty → usage line); `/browser` → viewer link with an "Open browser" URL button; `/webstop` → cancel the running task (`GET /tasks?active=1`); callback `bw:done:id` → `/tasks/:id/done`, answer "ממשיך"; message that is a reply (`reply_to_message`) → `POST /replies {messageId: reply_to_message.message_id, text}`; 404 → `next()` (not a browser question); 409 → `'המשימה כבר לא מחכה לתשובה'`; 200 → `'ממשיך…'`.
- Runner not configured (`BROWSER_RUNNER_URL` unset) → feature is a no-op and the poller doesn't start.

- [ ] **Step 1: Write failing tests** in `browser-format.test.ts`: `need_login has open and done buttons` (url button = viewer url, callback `bw:done:7`); `question uses force reply`; `failed includes viewer link`; `parseCallback` (valid, `bw:done:x` → null, other prefixes → null).
- [ ] **Step 2: Run** `cd packages/telegram && npm test` — Expected: FAIL.
- [ ] **Step 3: Implement** `browser-format.ts`, then `features/browser.ts` and client functions.
- [ ] **Step 4: Run** `npm test` and `npx tsc --noEmit -p packages/telegram` — Expected: PASS, clean.
- [ ] **Step 5: Commit** `git commit -m "Bot: /web, /browser, /webstop, browser-agent questions, logins and results"`

### Task 8: Deploy target, docs, server setup

**Files:**
- Create: `packages/browser-runner/launchd/so.chia.browser-runner.plist` (RunAtLoad, KeepAlive, `LimitLoadToSessionType Aqua`, ProgramArguments `/opt/homebrew/bin/node src/index.ts`, WorkingDirectory `~/parent-ai-runner`, logs `~/browser-agent/runner.log`), `packages/browser-runner/README.md` (one-time server steps)
- Modify: `deploy.sh` (target `browser-runner`: rsync `packages/browser-runner/` → `~/parent-ai-runner/`, `agent/` → `~/browser-agent/` without deleting `chrome-profile`, `downloads`, `runner.env`, `runner.db`; `npm ci --omit=dev` there; `launchctl bootout`/`bootstrap gui/$(id -u)` the plist; not part of `all`), `.env.example` (`BROWSER_RUNNER_URL=http://host.docker.internal:3060`, `BROWSER_RUNNER_TOKEN=`), `CLAUDE.md` (Browser agent section + endpoints + env rows)
- README one-time steps: (1) `claude setup-token` on the Mac mini → write `CLAUDE_CODE_OAUTH_TOKEN=…` and `BROWSER_RUNNER_TOKEN=…` to `~/browser-agent/runner.env`, `chmod 600`; (2) add the same `BROWSER_RUNNER_URL`/`BROWSER_RUNNER_TOKEN` to the server `.env` (not the compose file); (3) nginx `location /browser/ { proxy_pass http://127.0.0.1:3060; proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade"; proxy_read_timeout 1h; }` in both server blocks, `nginx -s reload`.

- [ ] **Step 1:** `bash -n deploy.sh` and `plutil -lint packages/browser-runner/launchd/*.plist` — Expected: OK.
- [ ] **Step 2:** All suites: browser-runner, api, telegram, shared — Expected: PASS; tsc clean for api and telegram.
- [ ] **Step 3: Commit** `git commit -m "Browser agent: deploy target, launchd, docs and server setup steps"`

### Task 9 (with the user, after approval to deploy): go live
- [ ] The user runs `claude setup-token` on the Mac mini (Screen Sharing) and writes `runner.env` themselves from the README — the Claude token never passes through chat.
- [ ] Deploy `browser-runner`, `api`, `telegram`; apply the nginx location; check `curl -s localhost:3060/tasks -H "Authorization: Bearer …"` on the server, `/browser` link opens on the phone, `/web open example.com and tell me the title` returns the title.
