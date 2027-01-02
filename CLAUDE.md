# Parent AI — WhatsApp Tracker & AI Summarizer

## What This Project Does

Connects to WhatsApp via Baileys (WhatsApp Web protocol), listens to group messages in real-time, stores them in a local SQLite database, and uses Gemini AI to generate summaries and execute scheduled agent tasks. A dashboard allows managing tasks, knowledge, and viewing run history. Notifications are sent to Telegram.

## First-Time Setup Guide

If the user is setting up this project for the first time, guide them through these steps:

### 1. Prerequisites
- Node.js 18+ installed
- A WhatsApp account (will be linked via QR code)
- A Gemini API key (from aistudio.google.com/apikey) — configured via the dashboard Settings page
- A Telegram bot token (create one via @BotFather on Telegram)
- Your Telegram chat ID (send /start to @userinfobot on Telegram)

### 2. Installation
```bash
git clone <repo-url> && cd parent-ai
cp .env.example .env
# Edit .env with your API keys and configuration
npm install
```

### 3. Configure .env
All required variables are in `.env.example`. The critical ones:
- `TRACKED_GROUP_IDS` — WhatsApp group IDs to monitor (discover them in step 4)
- `TELEGRAM_BOT_TOKEN` — from @BotFather
- `TELEGRAM_CHAT_ID` — your personal chat ID

### 4. Link WhatsApp
```bash
npm run dev:listener
```
A QR code appears in the terminal. Scan it with WhatsApp (Settings → Linked Devices → Link a Device). After linking, the listener saves auth state to `./auth_state/` so future restarts reconnect automatically.

Once connected, you'll see group messages in the console. Note the group IDs you want to track — either add them to `TRACKED_GROUP_IDS` in `.env` for initial seeding, or toggle tracking via the dashboard or API (`PUT /resolve-group`).

### 5. Start Services
```bash
npm run dev:api          # API server on port 3033
npm run dev:telegram     # Telegram bot
npm run dev:cron         # Scheduled task runner
npm run dev:dashboard    # Dashboard on port 3000
```

### 6. Customize for Your Child
The project ships with example knowledge files in `packages/shared/knowledge/`:
- `example_school_prompt.md` — template for school summary prompts
- `example_school_schedule.md` — template for weekly schedule

Copy and customize these for your child's school. Knowledge files are auto-seeded to the database on API startup. You can also manage knowledge entries via the dashboard.

Create tasks in the dashboard with prompts that reference your knowledge entries and WhatsApp group IDs.

## Architecture — Monorepo

```
packages/
├── shared/              # Shared DB layer, types, media download, knowledge files
│   ├── src/
│   │   ├── db.ts        # SQLite (better-sqlite3, WAL mode) — all tables and queries
│   │   ├── media.ts     # downloadMedia() via Baileys downloadMediaMessage
│   │   └── index.ts     # Re-exports
│   └── knowledge/       # Template knowledge files (seeded to DB on startup)
│
├── listener/            # WhatsApp connection + message capture
│   └── src/
│       ├── index.ts     # Entry: connects to WhatsApp, sets up listener
│       ├── connection.ts # Baileys connection (QR auth, auto-reconnect)
│       └── listener.ts  # Real-time message capture, filtered by TRACKED_GROUP_IDS
│
├── api/                 # Hono API + generic AI agent
│   └── src/
│       ├── index.ts     # Entry: Hono serve on port 3033
│       ├── app.ts       # Hono app, mounts all route groups
│       ├── routes/      # REST endpoints
│       ├── services/    # Business logic (summarization, Telegram, TTS)
│       └── agents/
│           ├── generic.agent.ts  # Agentic loop using @google/genai (Gemini)
│           └── tool-registry.ts  # Tool definitions + implementations
│
├── telegram/            # grammY Telegram bot
│   └── src/
│       ├── index.ts     # Entry: bot.start() with long polling
│       ├── bot.ts       # Bot instance + feature registration
│       ├── api-client.ts # Typed HTTP client for api service
│       └── features/
│           ├── summary.ts # /summary, /report, /today commands
│           ├── status.ts  # /status, /groups commands
│           └── chat.ts    # Free-text → generic agent (all tools available)
│
├── cron/                # Scheduled task runner
│   └── src/
│       ├── index.ts     # Entry: starts cron runner
│       └── cron.runner.ts # Polls DB for due jobs, fires HTTP calls
│
├── tts/                 # Kokoro TTS service (Python/Flask)
│   └── app.py           # POST /tts → WAV audio generation
│
├── fetcher/             # Isolated reel downloader (Python/Flask + yt-dlp + ffmpeg)
│   ├── app.py           # /metadata, /media, /analysis-media, /jobs, /sessions (burner cookies)
│   └── fetch_core.py    # Host allowlist, cookie validation, yt-dlp/ffmpeg wrappers
│
├── browser-runner/      # Host service (launchd, not Docker): Chrome + Claude Code browser tasks + phone live view
│   ├── src/             # store, scheduler, claude runs, CDP live view, HTTP API (port 3060); POST /tasks takes silent/maxTurns/timeoutMin/isolated
│   └── agent/           # Claude's workspace → ~/browser-agent (CLAUDE.md, .mcp.json, bin/ask|need-login|notify)
│
├── mcp/                 # MCP server (stdio) so Claude Code can use parent-ai
│   └── src/
│       ├── index.ts     # Entry: McpServer over stdio (log to stderr only)
│       ├── tools.ts     # MCP tools → api HTTP calls
│       └── api-client.ts # fetch wrapper for API_URL
│
└── dashboard/           # Next.js admin dashboard
    └── src/app/
        ├── layout.tsx, sidebar.tsx   # Shell with sidebar navigation
        ├── tasks/                    # Task CRUD, card grid, full-screen form
        ├── runs/                     # Global task run history
        ├── knowledge/                # Knowledge base CRUD
        ├── messages/                 # WhatsApp message viewer
        ├── feed/                     # Recipe swipe feed (Telegram Mini App, no sidebar)
        ├── ideas/                    # Collections feed with votes (Mini App, /ideas?kind=kids)
        ├── board/                    # Task board: dev sessions kanban, recurring jobs, browser tasks (read-only)
        └── components/
            └── schedule-input.tsx    # Cron schedule input with AI translation
```

## Key Patterns

### Monorepo with npm workspaces
- Root `package.json` defines `"workspaces": ["packages/*"]`
- Internal deps use `"@parent-ai/shared": "*"`
- Each package has its own `package.json`, `tsconfig.json`
- Entry points use dynamic imports to ensure `.env` loads before modules read `process.env`

### Controller/Service pattern
- **Routes** (controllers) handle HTTP requests and call services
- **Services** contain business logic (summarization, Telegram sending)
- `summarize.ts` handles the LLM call, services orchestrate it

### Generic AI Agent (@google/genai — Gemini)
A single generic agent executes any task defined with a prompt in the dashboard — no code changes needed for new scheduled tasks. Every run uses one fixed model (`GEMINI_MODEL` in `gemini.service.ts`, currently `gemini-3.7-flash`) — there is no per-task model tier.

**Agent loop** (`generic.agent.ts`):
1. Takes `{ taskId, prompt, image?, audio? }` from a cron_job row (or ad-hoc)
2. Injects template variables (`{{today}}`, `{{tomorrow}}`, `{{date}}`, `{{datetime}}`)
3. Calls `ai.models.generateContent()` with `functionDeclarations` tools, max 20 iterations
4. On `response.functionCalls` present: executes tools, appends `functionResponse` parts, continues
5. Records steps and token usage in `task_runs` table

**Tool registry** (`tool-registry.ts`): `getMessages`, `transcribeImage`, `sendTelegram`, `sendTelegramAudio`, `listKnowledge`, `getKnowledge`, `getActionItems`, `createActionItem`, `createCalendarEvent`, `createTask`, `listTasks`, `searchRecipes`, `getRecipe`, `listRecipeTags`, `openCollectionFeed`, `listCollections`, `searchCollectionItems`

**Calendar & tasks editing** (`agents/google.tools.ts`): `updateCalendarEvent`, `deleteCalendarEvent`, `updateTask`, `deleteTask`, `listTaskLists`, `confirmDeletion`. Edits apply at once; for repeating events `scope` is `occurrence` or `series`, and moving only the start keeps the length. Deletes are two-step like the barber booking: `delete*` returns a proposal and summary, and `confirmDeletion` only accepts it from a later chat run in the same chat (the user must reply first; scheduled tasks can never confirm); proposals live 15 min in memory. A series edit shifts the series by as much as the chosen occurrence moved, so earlier occurrences stay put. Task tools take an optional `taskListId`. The existing Google token's scopes (`calendar.events`, `tasks`) already cover this.

**Barbershop booking** (`agents/kavanu.tools.ts` + `services/kavanu.service.ts`): `getBarberSlots`, `listBarberAppointments`, `proposeBarberBooking`, `proposeBarberCancellation`, `confirmBarberAction`, `requestKavanuLoginCode`, `submitKavanuLoginCode`. Talks to Kavanu's private customer API (the one customers.kavanu.co uses; no public API). Defaults to מספרת רונן לוי / Ronen Levi. Booking and cancelling are two-step: `confirmBarberAction` refuses a proposal created in the same agent run, so the user must reply in between. Credentials live in the `integrations` / `integration_tokens` rows of type `kavanu`. The access token lasts 2h, and the refresh token rotates on every use. The SMS login also sets an account password, which is stored for SMS-free re-login. Logging in via the Kavanu app/site resets that password, after which the bot asks for a new SMS code.

**Harel savings** (`agents/harel.tools.ts` + `services/harel.service.ts` + `services/gmail.service.ts`, routes in `routes/harel.routes.ts`): `checkHarelSavings`, `POST /harel/report` (monthly cron → Telegram), `GET /harel/latest`. Harel has no API — the personal-area report pages POST XML queries to a SharePoint proxy (`HTTP_Proxy_Script.aspx?Action=ExecSQL`) that only works inside a logged-in browser session behind F5 bot protection, so the api container runs headless Chromium (Playwright). Covers the user's own funds plus the kids' accounts the user is guardian of (from `mursheList` in the landing page's `customer-products` response, queried with `ChildId`). Login with ID + phone from the `harel` integration row, one-time code by email, read via Gmail (read-only token stored as integration token `gmail`, connected via `GET /gmail/auth-url`; it shares the Google OAuth client and `/calendar/callback`, told apart by `state=gmail`). Snapshots are JSON files in `data/harel/` (next to the DB); the report is one line per product (total, newest deposit, last completed month's return — from Harel's monthly history for bituach menahalim, otherwise derived from this and the previous snapshot's YTD figures) and flags regular deposits that are late (>38 days) or changed amount. A failed run saves `data/harel/last-error.png`. Harel has no access/refresh tokens, only session cookies, so after each run the Playwright storageState is saved to `data/harel/session.json` (mode 600) and reused until Harel redirects to the login page; a keep-alive (`HAREL_KEEPALIVE_MINUTES`, default 20, 0 = off) touches the personal area with those cookies, and each expiry is appended to `data/harel/session-log.jsonl` (`GET /harel/session`, `POST /harel/session/check`).

**Recipe reels** (`services/recipe.service.ts`, `recipe.extract.ts`, `fetcher.client.ts`, `routes/recipe.routes.ts`, `agents/recipe.tools.ts`, bot `features/recipe.ts`): an Instagram/Facebook reel link sent to the bot (before the general agent; "עדכן" in the message re-imports in place) goes to `POST /recipes/import`. Pipeline: fetcher `/metadata` (caption, cover, id) → Gemini check whether the caption alone has every ingredient with a quantity plus steps (plus a code guard, `isCompleteEnough`) → if not, fetcher `/media` downloads the video and 3 frames, uploaded to the Gemini Files API → structured extraction (`responseSchema`), all in Hebrew, units from a fixed list, tags from a fixed vocabulary + ≤3 free → `recipes` row + images in `data/recipes/<id>/`. Both Gemini calls run with **no tools** — captions/videos are untrusted. Dedupe by resolved URL and by `(source, source_id)`. Each import is a `task_runs` row under the placeholder task `recipe-import`. The **fetcher** container is the only place yt-dlp runs and the only holder of the burner cookies (`./fetcher_state/{instagram,facebook}.txt`, mode 600, gitignored): no `env_file`, no published port, bearer `FETCHER_TOKEN`, host allowlist with yt-dlp's generic extractor disabled, ≤10 min / ≤200 MB, files handed to the api through the `fetch_tmp` volume. It listens on 5070 (not 5060 — fetch refuses the SIP port). Cookies are uploaded from dashboard Settings → "Recipe reels" (api passes them through, never stores them); use throwaway accounts. When Instagram breaks yt-dlp, bump the `yt-dlp==` pin in `packages/fetcher/requirements.txt` and `./deploy.sh fetcher`.

**Instagram re-login** (fetcher `ig_login.py`, api `services/instagram.relogin.ts`, bot `features/ig-login.ts` + `ig-relogin.ts`): Settings → Instagram takes the burner account's username + password (stored only in the fetcher, `fetcher_state/instagram-login.json`, mode 600). The fetcher logs in on Instagram's real web login page with headless Chromium (Playwright for Python) and writes the browser's cookies to `instagram.txt`. When an import fails with `login_required` on Instagram, the api starts an automatic login (at most one per 30 min; none after `bad_password`/`checkpoint`/`unknown` until a manual login from Settings) and answers `relogin_started`; the bot polls the login state, says "אינסטגרם שלח קוד ב-SMS" when Instagram asks for a code, treats a 6–8-digit message as that code only while a code is awaited (deletes it from the chat), and on success re-imports the waiting reels. Codes wait up to 10 min, 3 tries. Failures save `instagram-login.png` (shown in Settings). Instagram's form field names change over time — selectors live only in `PlaywrightDriver`. Facebook still uses cookies.txt.

**Waiting reels** (`services/recipe.pending.ts`, shared `recipe_pending` table, bot `features/pending.ts` + `pending-runner.ts`): an import that fails with `login_required` / `checkpoint` / `relogin_started` is kept in `recipe_pending` (url, force, chat) and answered with `pending: true`; any other outcome for that url removes it. The fetcher's `GET /sessions` reports `savedAt` (mtime of the cookies file), so a cookie paste and an automatic login both count as the login coming back. `GET /recipes/pending?ready=1` lists reels whose site's cookies were saved after their last try; the bot checks every 60 s (and right after a successful re-login) and re-imports them with the normal card. A reel that fails again on the login, or on a temporary error (fetcher down, rate limit, Gemini), waits for the next new cookies — no retry loop; success or a permanent error (not a recipe, unavailable…) removes it. Its try time is when the attempt started, so cookies saved during a slow attempt count. Settings shows how many reels wait.

**Recipe feed** (dashboard `app/feed/`, api `services/recipe.feed.ts` + routes in `recipe.routes.ts`, bot `features/feed.ts`): a full-screen swipe feed opened as a Telegram Mini App — `/recipes` opens `FEED_URL` (the dashboard's public https `/feed`, behind the same Cloudflare Access login as the rest of the dashboard — "B1"; the documented upgrade "B2" is an Access Bypass rule for only the feed paths plus Telegram `initData` HMAC verification). Every import now keeps the reel video (`data/recipes/<id>/video.mp4`, `recipes.has_video`); the fetcher normalizes it to H.264/AAC with `+faststart` so it plays on iPhone. `GET /recipes/feed?tag=&seed=` (seeded shuffle), `GET /recipes/:id/video` (Range, 206/416 — required by iOS), `POST /recipes/:id/cook` sends the ingredients as a `ci:<id>` checklist (the bot's existing checklist buttons) plus the steps, plain text, to `TELEGRAM_CHAT_ID`. One shared `<video>` moves between cards so iOS keeps sound on after the first tap; a drawn (SVG) mute button; tap = sound, hold = pause, the book button = recipe sheet. Top bar: the current recipe's tags with counts (tap to filter, tap again to clear) and a side menu with all tags. No emoji in the feed UI. Older recipes without video show their images as a slideshow until re-imported with "עדכן".

**Collections** (shared `collections.ts`, api `services/collect.service.ts` + `collect.prompt.ts` + `collect.transcribe.ts`, routes `routes/collection.routes.ts`, runner `src/analyze.ts`, fetcher `/analysis-media`, bot `features/recipe.ts` + `collect-format.ts`): open-ended lists built from reels: places for a trip, things to do with the kids, gear, restaurants, DIY. A reel link sent to the bot goes to `POST /collect` with the text sent alongside it as `hint` ("צ׳כיה"); a note with "מתכון" goes straight to the recipe importer. Pipeline: fetcher metadata → `/analysis-media` (frames every ≥1.5 s, ≤24, `t-<ms>.jpg`, plus `audio.mp3`, 32 kbps mono) → one Gemini call transcribes the audio (inline, no tools, "NONE" = no speech; tokens recorded on the run; a failure only drops the transcript) → the host runner's **analysis lane** (`POST /analyze`, poll `GET /analyze/:id`): `claude -p` on the subscription, in a temp folder holding the frames, with only Read (its own folder; `Read(//Users/**)` etc. denied), WebSearch and WebFetch. No Chrome, no Bash, no helpers. A separate one-at-a-time queue from browser tasks, jobs in memory. Claude answers with JSON: `route` (collection / recipe → the bot runs the recipe importer / skip), an existing collection id or a new one, and items (verified names, coordinates from Nominatim, 1–3 frames each, `mergeInto` for items already in the collection). `normalizeAnalysis` validates and caps all of it. Storage is fixed columns for what every app needs (`type`, `title`, `summary`, `status` idea/shortlist/planned/done/rejected, `tags`, `region`/`address`/`lat`/`lon`/`maps_url`, `url`), with everything else in `details_json`. Items link to their reels (`collection_item_sources`), images are `collection_item_media` (files in `data/collections/sources/<id>/`, only the frames that were used plus the cover), and `collection_votes` holds one vote per person (`voter` is a free name, value ±1, optional comment). The API for mini apps and Claude: `GET /collections/:id/export` (everything in one response), `/geojson`, item CRUD, `PUT /collection-items/:id/votes`. Each import is a `task_runs` row under the placeholder task `collection-import`. If the runner isn't configured, reels go to the recipe importer as before. The bot's `/collections` lists the collections.

**Ideas feed** (dashboard `app/ideas/`, api `services/collect.feed.ts`, agent `agents/collection.tools.ts`, bot `/kids`): the collections counterpart of the recipe feed, a full-screen Mini App at `/ideas?kind=kids` (or `?c=<collectionId>`) on the same host as `FEED_URL`. `GET /collections/feed?kind=&collectionId=&seed=` (seeded shuffle, rejected items left out; `kind=kids` also takes items from other collections tagged for kids, e.g. a family-friendly place from a trip list; the analysis prompt tags those exactly "עם ילדים"). Cards: image slideshow, title, region, summary, thumbs up/down (`PUT /collection-items/:id/votes`; the voter is the Telegram first name, or a name asked once and kept in localStorage), map link, details sheet with votes and the original reel, tag chips. The Gemini agent has `openCollectionFeed` (sends the web_app button — "מה לעשות עם הילדים" opens the kids feed), `listCollections` and `searchCollectionItems`.

**Hunts** (shared `hunts.ts`, api `services/hunt.service.ts` + `hunt.prompt.ts` + `hunt.format.ts` + `hunt.seed.ts`, routes `routes/hunt.routes.ts`, bot `features/hunt.ts`): long-running searches for something to buy, run weekly by **Claude Code on the browser runner, not Gemini**. **Hunts run at night** so the owner's 5-hour Claude usage window is fresh during the day: cron schedules are Israel time (the cron container has `TZ=Asia/Jerusalem`), daily trackers at 00:30, weekly hunts at 01:30 on their own day (Sun lumber, Wed Thailand), all inside 00:00–04:30 and a run takes ≤45 min, so they never overlap. The current one, "עסק מחסן עצים למכירה" (slug `lumber-yard-business`: buying an operating lumber yard — beams, decking, cutting to size — north preferred; brief and unverified seed sources in `hunt.seed.ts`), is seeded once on api startup (`_meta` key `hunt_seed:lumber-yard-business`) with a legacy `cron_jobs` row `hunt: עסק מחסן עצים למכירה` (`30 1 * * 0`, Sundays 01:30 → `POST /hunts/<id>/run`, body `{"trigger":"cron"}`) and ends after 6 months. Hunt 1 (`wooden-shed`, a garden shed) was a misunderstanding: it is `stopped`, its cron row deleted and its skill/listings wiped (backup in `~/parent-ai-backups/`). Listings carry `details` (the facts the brief asks for: price, turnover, what's included, broker), shown in alerts and the digest **Price trackers** (`hunts.kind = 'price'`, api `services/hunt.price.ts`): the second seeded hunt, "טיסות לתאילנד — חורף 2027–28" (slug `flights-thailand-winter-2027`, Wednesdays 01:30, cron row `hunt: טיסות לתאילנד — חורף 2027–28`, ends 15.2.2028), tracks family flight prices TLV → Thailand (2 adults + 2 children, round trip, checked bag + cabin trolley each, direct or one simple stop, search only — never booking or entering names). Its prompt (`buildPricePrompt`) asks for `offers` (airline IATA code, route as IATA codes, stops, dates, `totalIls` for the whole family, `baggageIncluded`, link, source) and `availability` (what is bookable yet / when schedules open — "nothing open yet" is a normal result), and shows the price history of earlier runs. Offers are stored in `hunt_prices` (one row per offer per run; option key = airline + route); only complete ILS offers are compared. The digest shows the week's best family total, the trend vs last week and vs the lowest seen (within 2% = same), per-option lines, incomplete prices apart, and availability; a deal alert (separate message) goes out when the best total is ≥5% below the previous low (or the agent flags a deal at or below the low). The first run sets the baseline. **Daily trackers** (`intervalDays` < 7, e.g. cron `30 0 * * *` — the Prague flights tracker, cron row 22 — + `PUT /hunts/:id` `{"intervalDays":1}`): every run's prices are stored, but Telegram stays quiet — an alert only when the best total is ≥3% below the lowest seen (`DAILY_DEAL_BELOW_LOW`), one digest a week (`hunts.last_digest_at`, due 6.5 days after the last) comparing with the run ~7 days earlier and showing the week's checks and low, a failure alert only for the first failure in a row; a manual run ("חפש שוב עכשיו") always gets a digest. Weekly hunts are unchanged (digest every run). Price hunts run as `isolated` runner tasks: a fresh browser context, never the shared profile's cookies; listing hunts keep the shared profile (owner logins such as Facebook). `GET /hunts/:id/prices`, MCP `get_hunt` with `prices: true`. A run builds a prompt from the brief, the hunt's **skill** (markdown playbook: sites ranked, exact search URLs/filters, rejection rules, a short run log), the owner's pending notes and the listings already known. It submits that as a **silent** runner task (`silent: true` → the runner posts no started/result/failed events, so the bot doesn't relay it; also `maxTurns` 150, `timeoutMin` 45). Claude's final message must end with a JSON report (sites with status, listings with verdict match/maybe/rejected + reason, `learned`, `feedbackApplied`, and the full new `skill` when it changed). `parseHuntReport` validates and caps it. The api polls the runner every 60 s (`pollHuntRuns`), then stores the report, saves the new skill as the next version, upserts listings, and sends to `TELEGRAM_CHAT_ID` (plain text): one alert per new match (sent once, `alerted_at`; retried next run if Telegram failed), then the weekly digest (sites checked, new listings and why rejected, "מה למדתי השבוע", the owner notes applied, skill version in → out) with buttons "חפש שוב עכשיו" / "נמצא — עצור". A failed run (runner failure, timeout, unreadable report, runner not configured) and a skipped run (previous still running; or a watchdog every 30 min sees no run for `interval_days` + 6 h while the cron row is enabled → alert + catch-up run) send an alert. Every message is mapped in `hunt_messages`: a reply to any of them (bot, before the browser-agent reply handler) is saved as `hunt_feedback` and added at once to the skill under "## Owner notes (not merged yet)" (a new `owner` skill version); the next run merges it and reports it in `feedbackApplied`. A reply like "נמצא" / "מצאתי" / "עצור את החיפוש" stops the hunt and disables its cron row. `/hunts` in the bot lists hunts with run-now / stop / resume buttons. Everything is queryable: `hunts`, `hunt_runs` (status, trigger, runner task id, skill version in/out, parsed report, raw final message, error), `hunt_skill_versions`, `hunt_listings`, `hunt_feedback`; MCP `list_hunts`, `get_hunt`, `get_hunt_run`, `add_hunt_note`.

**Browser agent** (`packages/browser-runner`, api `agents/browser.tools.ts`, bot `features/browser.ts`): web tasks run by Claude Code on the owner's subscription, driving a dedicated Chrome on the Mac mini. `/web <task>` (or `startBrowserTask` from the Gemini agent, which also scheduled tasks may call — they report to `TELEGRAM_CHAT_ID`) → the runner queues it and runs `claude -p` in `~/browser-agent` with Playwright MCP over CDP. Chrome has **no DevTools TCP port** (`--remote-debugging-pipe`; a loopback port is reachable from every Docker container via `host.docker.internal` and has no auth): the runner owns the pipe, `src/cdp-hub.ts` multiplexes clients over it (ids remapped, sessions/auto-attach/discovery/download behaviour per client, undone when a client leaves) and `src/cdp-proxy.ts` serves them on `127.0.0.1:<random port>` under a random token path (new on each runner start; anything else is 404). Each run gets the endpoint inline in `--mcp-config` (`agent/.mcp.json` has the `${BROWSER_CDP_ENDPOINT}` placeholder). `isolated: true` on `POST /tasks` runs Claude with `agent/.mcp.isolated.json` (the same template plus Playwright MCP `--isolated`, over the same tokened endpoint: `browser.newContext()` = `Target.createBrowserContext`, no cookies/history, closed when it exits), and the runner then disposes every browser context created during the run (`src/contexts.ts`; the default context — the shared profile — is never listed by CDP, so never touched). Chrome is the runner's child: a runner restart quits it gracefully (SIGTERM handler → `Browser.close`) and starts it again; on start the runner quits any older Chrome on the agent profile and three helper commands: `bin/ask` (question → Telegram ForceReply; the user's reply resumes the session with `--resume`; "עצור" cancels), `bin/need-login` (login/2FA/CAPTCHA → buttons "פתח דפדפן" + "סיימתי, המשך"), `bin/notify`. One claude process at a time; waiting tasks free the slot and expire after 24 h; a run is killed after 20 min. A run has 100 turns; when it runs out, the session is resumed once (3 turns) to report what it found so far instead of failing. Events reach the bot through a durable outbox the bot polls every 3 s and acks. Every Telegram message the bot sends for a task is mapped to it (`task_messages`), so a reply to any of them — question, result, "started" — goes to that task: it answers a question or continues a finished task in the same Claude session (`--resume`; same tabs and cart); a task still working answers "busy". The Gemini chat agent has `listBrowserTasks`, `continueBrowserTask` (same follow-up path, `POST /tasks/:id/messages`), and every chat run in the owner's chat gets a context block with the last 3 browser tasks of the past 12 h and their last report, since the agent's reports go straight to Telegram and never enter the chat history (3 min / 6 turns). The owner's personal details for forms (name, address, phone, email) live only in `~/browser-agent/OWNER.md` (mode 600, gitignored, imported by the agent's CLAUDE.md with `@OWNER.md`), set and shown with the bot's `/profile` (`GET`/`PUT /owner-profile` on the runner) — never in the knowledge base, `system_prompt` or anything Gemini sees; the agent refers to them as "your details" in its reports. The live view `/browser/?t=<token>` (nginx → runner, behind Cloudflare Access; token 24 h, `/browser` in the bot) streams the newest tab via `Page.startScreencast` and takes input only while no claude run is active. On a phone: taps, drag-scroll and a text bar (`Input.insertText`, Hebrew works), with the tab emulated as a phone at the screen's size. On a desktop (`hover: hover` + `pointer: fine`): the tab is shown as a desktop browser at the window's size, with real mouse (hover, drag-select, right-click, wheel), the keyboard typed straight in, Cmd+A/Z/X as editing commands and Cmd+V pasting local text. The page is sized for one viewer, the last one used (size message or input), so a phone and a desktop don't fight; a desktop size stays during Claude's runs, a phone size is dropped. `file://` pages are sent to about:blank; downloads go to `~/browser-agent/downloads`. **Tab cleanup** (`src/tabs.ts`, `TabJanitor`): the tabs a run opens belong to its task (`task_tabs` in `runner.db`); they are closed 24 h after the task ends (silent tasks such as hunts: right after the run). Every night 03:00–06:00, once, when no task runs or is queued and nobody watches the live view, every tab not owned by an active task is closed (one about:blank kept) and Chrome is restarted gracefully (`Browser.close`, then started again; profile and cookies kept) if it has been up >3 days or uses >2.5 GB — only when no task is active at all, waiting ones included. Any time, an idle Chrome over 3 GB is restarted (at most once an hour). `GET /health` on the runner (no bearer, no URLs) shows tab count, task-owned tabs, RSS, uptime, the last nightly report and last restart. Claude runs with `--tools Bash` (helpers only), `--setting-sources project`, and Playwright MCP's default `file://` block; the runner's state (`runner.env` with `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, `runner.db`, log, Chrome profile) lives in `~/.browser-runner`, outside Claude's folder, never in the repo or the containers. Setup steps: `packages/browser-runner/README.md`. Deploy: `./deploy.sh browser-runner` (not in `all`).

**Fridge speaker** (`routes/fridge.routes.ts`, `services/fridge.service.ts`, `services/tts.gemini.ts`, `services/wav.ts`; firmware in the separate `fridge-ai` repo, M5Stack Atom EchoS3R): `POST /fridge/talk` takes one utterance as WAV (16 kHz mono PCM16) with `X-Session-Id` / `X-Device-Id` and answers with a WAV to play; `X-Fridge-Followup: 1` makes the device listen again in the same session. A small scoped Gemini agent (not the generic one — the device is on the LAN with no user auth) with only `listShoppingList`, `addShoppingItems` (skips items already on the list), `markBought`, and `reply` (forced via function-calling mode ANY, ends the turn with `heard` / `speech` / `expectAnswer`). Items go to the Google Tasks list titled `Shopping List` (hardcoded in `fridge.service.ts`; found by title, created if missing). Sessions are in memory, text-only history, 10 min idle, 4 rounds max (the last round never asks). For speed: the open items are loaded before the first Gemini call (in parallel with creating the run) and given to the model with the utterance (id + title), so it doesn't need `listShoppingList` and actions reuse that list instead of re-reading it; the model is told to call the action tools and `reply` in one response, and the reply from that response is used at once (actions run first) — another round only when it acted without replying, or when an action failed (then its reply is refused and it must say what failed); adds run in parallel; thinking is off (`thinkingBudget: 0`, falls back to `thinkingLevel: LOW` if the model refuses). The list id is found in the background a few seconds after api start (`warmFridge`). Each run stores a timing step (`timing: read · list · gemini#1 · tasks.add · save · tts · total`, plus a `timing` object in that step, updated after TTS by the route) and the same line is logged. The Gemini side is injectable (`FridgeDeps`) for tests (`fridge.turn.test.ts`). Speech is Gemini TTS (`FRIDGE_TTS_MODEL`, `FRIDGE_TTS_VOICE`), which detects Hebrew/Russian/English itself — Kokoro can't speak Hebrew. If the agent fails the device hears a short Hebrew apology; if only TTS fails it gets a 2xx without audio (its "OK" beep). `text/plain` bodies and `Accept: application/json` / `?format=json` are for testing with curl. Each turn is a `task_runs` row under the placeholder task `fridge-talk`. For debugging recognition, every turn keeps `data/fridge/<runId>-in.wav` (the request body exactly as received) and `<runId>-out.wav` (the spoken reply, also the apology), newest 200 runs (`services/fridge.audio.ts`; a failed save never breaks the turn). The audio's WAV header and level stats (rate, channels, bits, duration, peak/RMS dBFS, % clipped, ⚠ for clipping >1%, peak < −30 dBFS, rate ≠ 16000, not mono) are the run's prompt and first step. `GET /fridge/turns/:runId/in.wav|out.wav` serves them (Range supported); the dashboard's run list and run detail of `fridge-talk` show players "מה הגיע" / "מה ענה" (`components/fridge-audio.tsx`). `GET /fridge/ack.wav` is a short spoken "על זה!" for the device to play while a turn runs: same Gemini TTS, made on the first request (never at startup) and cached as `data/fridge/ack-<hash of text+model+voice>.wav` (retention only touches `<runId>-in|out.wav`), 502 if TTS fails, `Cache-Control: public, max-age=86400`, no auth. No token for now (open on the LAN); setting `FRIDGE_TOKEN` would require a Bearer, set in the device's setup portal. The device posts to `http://brain.local/fridge/talk`, so nginx's port-80 server block needs `location /fridge/ { proxy_pass http://127.0.0.1:3033; client_max_body_size 2m; proxy_read_timeout 60s; }`.

**Task board** (dashboard `app/board/`, api `services/board.service.ts` + `routes/board.routes.ts` + `services/cf-access.ts`): a mobile-first page at `/board` with only the Claude Code sessions (no cron jobs/hunts — those are in /tasks), refreshed every 25 s. `GET /board` reads the runner's dev sessions (`/dev-sessions?hours=168`) into columns: **Needs you** (only a question, an approval or a decision found at the end of the full reply by `classifyReply` — fetched per session and cached by `updatedAt` since the list holds only 600 chars — or a failure; a local session with a pending tool = maybe a permission prompt), **In progress** (stuck flagged), **Waiting** (usage limit: reset time, resumes on its own), **Queued**, **Tonight**, **Done** (merged — `Merge mcp/session-<n>` subjects on `origin/main` via the runner —, work deleted — the runner's `workGone`: worktree folder missing and the branch gone locally and on origin —, a report with nothing pending, stopped, or archived by the owner; kept 7 days). Each card shows one line of what's needed ("asks: …", the approval sentence, "failed: …"). Other Claude Code sessions on the Mac from the last 24 h are read-only `local` cards. Also the runner's active browser tasks and the newest usage-limit hit. **Actions** (`POST /board/sessions/:id/message` `{text}` or `{preset: approve-merge-deploy|yes|continue}` → runner `POST /dev-sessions/:id/messages`, same as `message_claude_session`; `/stop` → runner stop + archive; `/:key/archive` `{note?}` and `/unarchive` → `board_archive` table, newer session activity brings a card back): they drive Claude with shell access, so they only accept requests through Cloudflare Access on brain.chia.so — a valid `Cf-Access-Jwt-Assertion` (or `CF_Authorization` cookie) RS256 JWT from the team's certs (`CF_ACCESS_TEAM_DOMAIN`, default `coldbrain.cloudflareaccess.com`; audience `CF_ACCESS_AUD`, the brain app's tag), an `Origin` in `BOARD_ALLOWED_ORIGINS` (default `https://brain.chia.so`), no cross-site `Sec-Fetch-Site`, and a JSON body; else 401/403/415. On the LAN (brain.local, :3333, :3033) the board is read-only: `GET /board` returns `actions.enabled=false` and the page hides the buttons with a note saying why and linking to https://brain.chia.so/board (on brain.chia.so itself a failed check shows the reason and asks to reload / log in to Access again). `GET /board/sessions/:key` → full last reply + last 25 activity entries (owner messages included).

**Security monitor** (`packages/secmon`, host LaunchAgents `so.chia.secmon` every 5 min + `so.chia.secmon.actions`, optional root LaunchDaemon `so.chia.secmon.root`; api `routes/secmon.routes.ts` + `services/secmon.service.ts`, bot `features/secmon.ts` + `secmon-sign.ts`): stdlib Python, no LLM. Alerts straight to Telegram only when something needs action: unknown device (by MAC from ARP/NDP, baseline/candidates in `~/.secmon/config.json`) touching a service, any outside access 01:00–06:00 Israel time, SSH login not from an `ssh: true` device, SSH/sudo spikes, new LAN listener, new/changed LaunchAgents/Daemons, `authorized_keys`/sshd config changes, credential files turning group/world-readable, per-device volume spikes. Every IP in an alert/Details is labelled with its owner, deterministically: LAN → baseline name / DNS name / MAC vendor; public → org + ASN (Team Cymru DNS, RDAP fallback) + PTR, "known service" for Anthropic/Cloudflare/Google/Apple/Telegram/GitHub; cached 7 days in `~/.secmon/state/ipinfo.json`, failures show `unknown`. Sources: the root helper's tcpdump SYN log (`/var/log/secmon/syn.log`), nginx's extra `secmon.log` (Cloudflare IP/Access email, only trusted from loopback), `[mcp-access]` lines in the mcp container, `who`/`last`, `log show`, `netstat`/`lsof`. Buttons `sm:<act>:<token>`: the bot (owner chat + user only) signs them (HMAC, key = sha256("secmon:"+bot token)) → `POST /secmon/action` → `<data>/secmon/inbox/` → the actions loop verifies signature + per-alert token. Block = pf table in anchor `com.apple/secmon` via the root helper's spool (`~/.secmon/spool`), 24 h, never the Mac/gateway/baseline without a second tap. Dead-man: the api sends ONE alert when `<data>/secmon/heartbeat.json` is >2 h old (not when paused/disabled). `/secmon` in the bot = status + pause/resume. Details: `packages/secmon/README.md`.

**reelbanana asks** (`services/reelbanana.service.ts`, started in the api's `index.ts`): questions, mistake reports and ideas children write on reelbanana.com (Cloudflare Worker `reelbanana`). Every 10 min the api calls `GET https://reelbanana.com/api/ask/box?after=<highest id stored>` (≤100 rows, ids ascending, up to 10 pages a run; 503/404 = the site isn't set up yet, quiet). Each row is sealed for this Mac's P-256 key: ECDH with the row's own sender key `e` (raw, 65 bytes) → HKDF-SHA256 (empty salt, info `reelbanana-asks-v1`) → AES-256-GCM (`iv` 12 bytes, tag at the end, the id as decimal string = additional data). The private key is a JWK at `data/reelbanana/private-key.jwk` (mode 600, next to the DB, never in git; `REELBANANA_KEY_FILE` overrides; no file = the job is off). Opened rows are checked (`at` UTC `YYYY-MM-DD HH:MM:SS`, page why/safa/lev/tanach/music/kria with their own headings, or any other name matching `^[a-z0-9-]{1,30}$` with a general heading naming it, kind question/mistake/idea/comment, words ≤200 chars, lesson ≤120; control and bidi characters stripped) and kept in `reelbanana_asks` (for sorting and planning films later); a row that can't be opened is stored as `status='bad'` with only its id and reason, so the cursor moves on. Rows stored as 'bad page' by the older code are fetched once more from just below the oldest of them (`_meta` `reelbanana_refetch_bad_page`; only those rows are updated, so nothing is sent twice). Telegram (plain text, no link preview): one message each — "❓ שאלה חדשה ללמה?", "🔎 דיווח על טעות בשפה" + lesson, "💡 רעיון לשפה" — at most 10 a day (Israel date); the rest get `route='summary'` and go in one summary at the first run from 18:00 Israel time (`_meta` `reelbanana_summary_day`). Rows are stored before sending and marked `told_at` right after each send, so a failed send is retried next run, in order, and never repeated. The words come from strangers: only SQL parameters and plain text, never a shell or an agent. Read-only toward the site. **Visit counts** (`services/reelbanana.hits.ts`, `routes/reelbanana.routes.ts`, bot `features/site.ts` + `site-command.ts`): every hour `GET https://reelbanana.com/api/hit/box?since=<3 days ago; 2026-12-29 on the first run>` → one row `{id:"hits",e,iv,c}` sealed the same way (additional data = the text `hits`), opened = `{rows:[{day (Israel), what open|visit|play|q1|q2|q3|end|game (q = a quarter, a half, three quarters of a film went by; `stops` in the answers is who started and got to each part, only days from 2027-01-01, when plays are counted fully), page, src (visits only), n}]}`; rows with a wrong shape are dropped, the rest upserted into `reelbanana_hits` (PK day+what+page+src; n is the day's full count, the newest replaces the older). A failed fetch keeps what is stored. `GET /reelbanana/stats?since=&until=` (default last 14 days: totals, visits by day/source, plays/ends/games per film, opens per page, raw rows, `fresh`/`updatedAtIsrael`) backs the MCP tool `site_stats`; `GET /reelbanana/site-report` gives the text of `/site` in the bot (owner's chat and sender only, else silent; the 7 days end today). Both fetch fresh from the site first (8 s); on failure they answer from what is stored, and `/site` ends with "מעודכן ל־HH:MM" (last good fetch, `_meta` `reelbanana_hits_fetched_at`). Pages may carry `#anchor`/`?query` (e.g. `/why/body#food`). Opens and plays are shown even when visits are 0. **Live page** (dashboard `app/site/`, a Mini App behind Cloudflare Access like `/feed`; in a browser it is `/reelbanana` in the side menu and keeps the menu, inside Telegram the menu is hidden (`inTelegram()` in `sidebar.tsx`); api `services/reelbanana.live.ts`): the sealed row now also has `marks` (day totals by kind hour/land/device/play/end/secs → `reelbanana_marks`, replaced like hits), `here` (pages open now, ≤1000, kept in memory only) and `at`; `GET /reelbanana/live?days=1|7|30` (else 400) returns the page's `Live` shape, from one shared site fetch reused for 8 s (`refreshNow`, also used by `/site` and `site_stats`), `here` only from a fetch <60 s old. `/site` in the bot has a web_app button "פתח עמוד חי" → `<FEED_URL host>/site`. Marks `people` / `players` (different browsers on reelbanana.com / games.reelbanana.com, names `day|week|month|new` = first seen that day / week from Sunday / calendar month / ever, from 30.12.2026) give `people` and `players` `{today, week, month, fresh}` in the live answer: today = `day` of today, week = sum of `week` from Sunday, month = sum of `month` from the 1st, fresh = `new` of today; read with their own ranges, never added across kinds or `day` across days. Sunday from 09:10 Israel time (checked every 5 min, once a day, `_meta` `reelbanana_hits_week`) the api sends the report of the past Sun–Sat: visits and change from the week before, sources, the 3 most started films with how many ended, total ends/plays; zero visits = one line.

**Search Console** (`services/search-console.service.ts`, `routes/search-console.routes.ts`, MCP `search_console`): read-only Google Search Console of the fixed property `sc-domain:reelbanana.com` for the weekly SEO review. Sign-in: the app's existing Google OAuth client (the `google_calendar` integration) with its own token `search_console` holding only `webmasters.readonly` (the calendar/tasks and Gmail tokens are untouched); connected once by opening https://brain.chia.so/api/search-console/connect (`GET /search-console/connect`; the OAuth redirect is `https://brain.chia.so/api/calendar/callback`) (302 to Google; `/search-console/auth-url` gives the link, state `search_console` on `/calendar/callback`), `GET /search-console/status`. `what`: `performance` (Search Analytics, 28 days ending 3 days ago vs the 28 before: totals, the same totals without the gone page `/tools/gif-to-mp4` (`totalsWithoutGoneGifToMp4Page`, page filter `notContains`, byPage; compared with an all-pages filter so a by-page counting difference is named), up to 1000 rows per breakdown with `found` counts, top 25 queries/pages by impressions then clicks, countries, devices, each with the previous period; a stored answer of an older shape is fetched again), `sitemaps` (list with submitted/read/errors/warnings/addresses), `pages` (URL Inspection of the addresses in the two sitemaps of reelbanana.com and games.reelbanana.com, or `POST {urls}` ≤200 of those hosts only — others are refused with 400; 250 ms between inspections, 100 s per call, ≤200 per call, quota stop; the rest listed under `unfinished`, `progress` {done, left, total, callAgain} tells the caller to call again until left is 0; counts per coverage state, then only not indexed / other canonical / robots-fetch problems; coverage changes vs a stored day 6–14 days earlier). Every day's answers are kept in `search_console_daily` (day, what, item = address for pages); a second call the same day uses them. No sign-in / expired / no access / API off / quota → `{ ok: false, error, message }` with one sentence. Nothing in it submits, adds or deletes.

**Run retries** (`services/run-retry.ts`, `routes/run-retry.routes.ts`, dashboard `components/retry-button.tsx`): failed runs have a Retry button on the run page and in the runs lists. `POST /task-runs/:id/retry` re-runs the same inputs as a new `task_runs` row (`retry_of` → the failed run, which gets `retried_by`) and answers with the new run id at once; the page goes there and refreshes while it runs. Retryable: `collection-import` (`collect <url>[ — hint]` → `ingestReel`; a recipe verdict goes on to the recipe importer, like the bot), `recipe-import` (`import <url>`), and any task with a prompt (the generic agent with the run's prompt). Not retryable: `telegram-chat` (photo/voice and chat context aren't stored, nobody waits for the reply) and `fridge-talk` (a live spoken turn). Hunts and browser tasks have no runs in the dashboard (hunts: the bot's "חפש שוב עכשיו"; browser tasks: reply to their message). Like the board's actions, the POST needs Cloudflare Access (`accessGuard` in `cf-access.ts`: JWT + same Origin + JSON); `GET /actions/access` tells the page, which shows the button disabled with a note on the LAN. A run that fails with Claude's usage-limit error (in its error, result or last steps; shared `usage-limit.ts`, a copy of the runner's parser) gets `retry_at` = reset + 2 min and is retried once automatically by the api (every 60 s, not in SANDBOX), at most 3 retries in a row; the run shows "will retry at HH:MM".

**Standing instructions**: the knowledge entry `system_prompt` is injected into every run; `saveKnowledge` may only append to it (the new content must contain the old) — rewriting or removing rules is done in the dashboard.

**Ad-hoc agent** (`POST /agent/run`): Takes `{ prompt?, image?, audio? }`. Used by the Telegram bot for free-text chat, photos, and voice messages — every message goes through the full agent with all tools. Both `image` and `audio` (base64 + mediaType) are passed directly to Gemini as `inlineData` parts alongside the prompt/caption — Gemini transcribes/understands audio natively, no separate STT step.

### DB-driven task system
Tasks (cron_jobs) are managed via the dashboard or API. Each task has:
- `name`, `schedule` (cron expression), `prompt` (agent instructions), `enabled`
- Cron runner polls every 60s, fires matching tasks via `POST /task/:id/execute`
- Legacy tasks (no prompt) fire via their `endpoint`/`method` directly

### Knowledge base
Markdown documents stored in the `knowledge` DB table. Seeded from `packages/shared/knowledge/*.md` on startup (INSERT OR IGNORE — won't overwrite). Agents can read knowledge via `listKnowledge` and `getKnowledge` tools.

### grammY Telegram bot
- **Commands**: `/secmon` (security monitor status/pause), `/aviv`, `/gal`, `/galday`, `/reminders`, `/harel` (run the scheduled updates now), `/recipes` (recipe feed Mini App), `/kids` (ideas feed for the kids), `/collections`, `/web`, `/browser`, `/webstop`, `/profile` (browser agent), `/hunts` (weekly searches), `/site` (reelbanana.com visits, 7 days), `/summary`, `/status`, `/groups`. The list comes from `botCommands()` in `quick-actions.ts`, and the menu button next to the message box shows it (type `commands`, set for `TELEGRAM_CHAT_ID`)
- **Quick commands** (`quick-actions.ts` + `features/quick.ts`, owner only): `/aviv`, `/gal`, `/galday`, `/reminders` run the tasks named `Aviv - Action items`, `Gal - action items`, `gal-daily-summary`, `Daily Reminders` by exact name (renaming a task in the dashboard breaks its command); `/harel` runs the Harel report
- **Free-text chat**: Every message is sent to the generic agent via `POST /agent/run` — full tool access (messages, images, knowledge, Telegram, TTS audio, calendar)
- `/report` and `/today` execute tasks by name via `POST /task/:id/execute`
- Calls api service via HTTP (no direct DB access)

### MCP server (Claude Code + claude.ai connector)
- MCP server in `packages/mcp`. Like the bot, it only talks to the api over HTTP (`API_URL`, default `http://localhost:3033`)
- **stdio** (default): spawned by Claude Code on the Mac Mini
- **`--http`** (the `mcp` Docker service): stateless Streamable HTTP on port 3034, POST-only at `/mcp/<MCP_SECRET>`. The secret path is the only auth, and the server refuses to start unless the secret is at least 32 chars. Published on `127.0.0.1:3034` only; the Mac Mini's `brain` cloudflared tunnel (`~/.cloudflared/config.yml`) routes `https://mcp.chia.so` to it, without Cloudflare Access. Used as a claude.ai custom connector at `https://mcp.chia.so/mcp/<MCP_SECRET>`
- Tools: `ask_agent` (→ `POST /agent/run`, same as bot free-text chat), `list_groups`, `get_messages`, `get_status`, `list_knowledge`, `get_knowledge`, `save_knowledge`, `list_action_items`, `list_tasks`, `save_task`, `run_task`, `list_task_runs`, `get_task_run`, `list_hunts`, `get_hunt`, `get_hunt_run`, `add_hunt_note`, `site_stats` (reelbanana.com visit counts, read-only), `search_console` (Google Search Console of reelbanana.com, read-only, see below)
- **Claude Code sessions** (`src/claude-sessions.ts` → the host browser runner, `BROWSER_RUNNER_URL`/`BROWSER_RUNNER_TOKEN` in the `mcp` service): `start_claude_session`, `list_claude_sessions`, `get_claude_session`, `message_claude_session`, `stop_claude_session`. The runner (`src/dev.ts`) gives each session its own git worktree of `DEV_REPO` (default `~/Dev/parent-ai`) on `mcp/session-<n>` off `origin/main` (`.claude/worktrees/mcp-session-<n>`). It runs `claude -p` in permission mode `auto` with stream-json output, `DB_PATH` set to the session's own DB (`<worktree>/.sandbox/messages.db`, see "Dev sessions"), `--add-dir` for the live data folder (`DEV_DATA_DIR`, default `~/parent-ai/data`, `off` to disable), and a system prompt: commit and push the branch, never merge to main or deploy unless asked, back up rows before changing the DB, end with a short report. At most 4 run at once (`DEV_PARALLEL` in `runner.env`, 1–16; the rest queue), each turn is capped at 60 min, and state lives in `~/.browser-runner/dev.db`. **Night sessions**: `start_claude_session` takes `when: "now" | "night"` (default now; runner `POST /dev-sessions` body `when`). A night session stays queued until 00:00 Israel time and starts only before 04:30 (`inNightWindow`; the runner re-checks the queue every minute); a turn still running at 05:00 finishes normally, it is never killed. A follow-up (`message_claude_session`) keeps the session's mode unless it passes `when`. **Usage limit**: a turn that ends with Claude Code's limit error ("You've hit your 5-hour limit · resets 3pm (Asia/Jerusalem)", also weekday/date/epoch forms; `parseUsageLimit`) is not failed: it goes back to `queued` with `not_before` = reset + 2 min (1 h if the time can't be read), `limit_hits`/`last_limit_at` recorded, and then resumes the same Claude session with a "continue where you left off" prompt; a night session waits for the next night window if the reset falls in the day; after 8 hits in a row it fails. The listing shows why a queued session waits and when it starts. A finished turn is `idle` (replied, waiting for you); `message_claude_session` resumes the same Claude session; a session running with no activity for 10 min is flagged stuck. `list_claude_sessions` also shows every other Claude Code session on the Mac, read-only, from `~/.claude/projects/*/*.jsonl` (`src/sessions-scan.ts`). The state is a guess from the last records: replied / working / tool pending (maybe a permission prompt) / stuck / interrupted. One-off runs in temp folders are skipped, and reel analyses run with `--no-session-persistence`. The public MCP URL can now start Claude Code with shell access on the Mac, so `MCP_SECRET` must stay secret.
- `ask_agent` passes a per-process `chatId` (`claude-code-<uuid>`), so calls share chat history, which the barber two-step confirm needs. `newConversation: true` starts a fresh one
- No delete tools on purpose
- Register: `claude mcp add parent-ai --scope user -- <repo>/node_modules/.bin/tsx <repo>/packages/mcp/src/index.ts` (add `-e API_URL=...` if the api isn't on localhost)

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | /health | Server health check |
| GET | /groups | List tracked groups with message counts |
| GET | /status?hours=24 | Connection gaps and stats |
| GET | /messages?hours=24 | Messages grouped by group |
| GET | /resolve-group?id=... | Look up a group by ID or name |
| POST | /summary/daily | Summarize all groups (last 24h) → Telegram |
| POST | /summary/school | School summary (configurable groups/prompts) |
| POST | /agent/run | Ad-hoc agent execution (body: `{ prompt }`) |
| GET | /cron-jobs | List tasks (?enabled=true, ?name=...) |
| POST | /cron-jobs | Create task |
| PUT | /cron-jobs/:id | Update task |
| DELETE | /cron-jobs/:id | Delete task |
| POST | /cron-jobs/ai | AI-translate free text → cron expression |
| POST | /task/:id/execute | Execute task via generic agent |
| POST | /task-runs/:id/retry | Re-run a failed run as a new linked run (Cloudflare Access JWT + same-origin JSON only) |
| GET | /actions/access | Whether this request came through Cloudflare Access (dashboard action buttons) |
| GET | /task-runs | List runs (?taskId=, ?limit=) |
| GET | /task-runs/:id | Single run with full steps |
| GET | /knowledge | List knowledge entries |
| GET | /knowledge/:id | Get knowledge with content |
| POST | /knowledge | Create knowledge entry |
| PUT | /knowledge/:id | Update knowledge entry |
| DELETE | /knowledge/:id | Delete knowledge entry |
| POST | /recipes/import | Import a reel link as a recipe (body: `{ url, force?, chatId? }`) |
| GET | /recipes | Search recipes (?q=, repeatable ?tag=, ?limit=) |
| GET | /recipes/tags | Tags with counts |
| GET | /recipes/:id | Full recipe |
| GET | /recipes/:id/thumbnails/:file | Cover / frame JPEG |
| DELETE | /recipes/:id | Delete a recipe and its images |
| GET | /recipes/feed | Swipe feed items (?tag=, ?seed=) |
| GET | /recipes/:id/video | Stored reel video (Range requests) |
| POST | /recipes/:id/cook | Send ingredients checklist + steps to Telegram |
| GET | /recipes/pending | Reels waiting for a renewed login (?ready=1 → only those to retry now) |
| POST | /collect | Reel → Claude analysis → collection items (body: `{ url, hint?, force? }`) |
| GET | /collections/feed | Ideas feed items (?kind=kids, ?collectionId=, ?seed=) |
| GET/POST | /collections | List / create collections |
| GET/PUT/DELETE | /collections/:id | Collection + items (?type=, ?status=, ?tag=, ?q=) / update / delete |
| GET | /collections/:id/export | Collection, items (votes, media paths), source reels |
| GET | /collections/:id/geojson | Items with coordinates as GeoJSON |
| POST | /collections/:id/items | Add an item by hand |
| GET/PUT/DELETE | /collection-items/:id | Item (PUT is a patch; `details` merged; `collectionId` moves it) |
| PUT | /collection-items/:id/votes | `{ voter, value: 1/-1/0, comment? }` |
| GET | /collection-media/:id | Item image (JPEG) |
| GET/POST | /hunts | List hunts / create one (`{ slug, name, brief, skill, schedule?, months? }`) |
| GET/PUT | /hunts/:idOrSlug | Hunt + current skill, recent runs, notes / patch (name, brief, status active·found·stopped, endsAt, schedule) |
| POST | /hunts/:idOrSlug/run | Start a run now (the cron row sends `{"trigger":"cron"}`) |
| GET | /hunts/:id/runs, /hunt-runs/:id | Run history (?full=1 for the raw text) / one run with its report |
| GET | /hunts/:id/skill[?version=], /hunts/:id/skill-versions | Skill file and its versions |
| GET | /hunts/:id/listings | Listings seen (?verdict=match/maybe/rejected) |
| GET | /hunts/:id/prices | Price trackers: price history (?runId=) |
| POST | /hunts/:id/feedback, /hunts/replies | Owner note for the next run / the bot's reply hook (`{ messageId, text }`, 404 = not a hunt message) |
| GET/PUT/DELETE | /recipes/sessions[/:site] | Instagram/Facebook cookie status / upload / remove (proxied to fetcher) |
| PUT | /recipes/sessions/instagram/credentials | Save burner username + password and log in (fetcher only keeps them) |
| POST | /recipes/sessions/instagram/login | Log in again with the saved credentials |
| POST | /recipes/sessions/instagram/login/code | SMS / 2FA code for the waiting login |
| GET | /recipes/sessions/instagram/login/screenshot | What Instagram showed when the last login failed |
| POST | /fridge/talk | Fridge speaker: WAV in → WAV out (`X-Session-Id`, `X-Fridge-Followup`) |
| GET | /fridge/ack.wav | Cached spoken "על זה!" (made on first request) |
| GET | /fridge/turns/:runId/in.wav, /out.wav | Stored audio of one fridge turn (what arrived / the reply) |
| GET | /board | Task board data: dev sessions by column, browser tasks, usage limit, whether actions are allowed |
| GET | /board/sessions/:key | One dev session (number) or local session (uuid): full last reply + activity |
| GET | /reelbanana/stats | reelbanana.com visit counts (?since=&until=, default last 14 days) |
| GET | /reelbanana/site-report | Text of the 7-day visit report (/site) |
| GET | /reelbanana/live | Live numbers for the dashboard's /site page (?days=1, 7 or 30) |
| GET/POST | /search-console/performance, /sitemaps, /pages | Read-only Search Console of reelbanana.com (POST /pages `{ urls }`) |
| GET | /search-console/connect, /auth-url, /status | Search Console sign-in (webmasters.readonly only) |
| POST | /board/sessions/:id/message, /stop, /:key/archive, /unarchive | Board actions — Cloudflare Access JWT + same-origin JSON only |

## DB Tables

- `groups` — WhatsApp group metadata
- `messages` — WhatsApp messages (text, images, reactions)
- `connection_log` — WhatsApp connection state tracking
- `cron_jobs` — Task definitions (schedule, prompt, model, enabled)
- `knowledge` — Knowledge base documents (name, content)
- `task_runs` — Agent execution history (steps_json, token_usage, success/error; retry_of / retried_by / retry_at for retries)
- `action_items` — Extracted action items from messages
- `recipes`, `recipe_tags`, `recipes_fts` — Recipes imported from reels (FTS5 over title, summary, ingredient names, tags)
- `recipe_pending` — Reel imports waiting for a renewed burner login
- `collections`, `collection_items`, `collection_sources`, `collection_item_sources`, `collection_item_media`, `collection_votes`, `collection_items_fts` — Collections built from reels (see shared `collections.ts`)
- `hunts`, `hunt_runs`, `hunt_skill_versions`, `hunt_listings`, `hunt_prices`, `hunt_feedback`, `hunt_messages` — Weekly Claude Code searches (see shared `hunts.ts`)
- `reelbanana_asks` — Questions/mistakes/ideas from reelbanana.com (id = the site's id, route single/summary, told_at)
- `reelbanana_hits` — reelbanana.com visit counts per day/what/page/src (n = the day's total, replaced on each fetch)
- `search_console_daily` — Each day's Search Console answers (performance, sitemaps, one row per inspected page)
- `reelbanana_marks` — reelbanana.com day totals per kind (hour, land, device, play/end/secs by source), replaced on each fetch
- `_meta` — Internal flags (seed tracking)

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| GEMINI_API_KEY | No | Gemini API key — fallback only; normally set via dashboard Settings (stored in DB) |
| TRACKED_GROUP_IDS | No | Comma-separated WhatsApp group IDs to seed as tracked on startup (after that, manage via dashboard) |
| TELEGRAM_BOT_TOKEN | Yes | Telegram bot token from @BotFather |
| TELEGRAM_CHAT_ID | Yes | Your personal Telegram chat ID |
| DB_PATH | No | SQLite path (default: ./data/messages.db) |
| API_PORT | No | Server port (default: 3033) |
| API_HOST | No | Interface the api binds to (default: all; the sandbox uses 127.0.0.1) |
| SANDBOX | No | `1` = a dev session's private api: background jobs off (set by `scripts/sandbox-api.sh`) |
| API_URL | No | API base URL for telegram/cron/dashboard (default: http://localhost:3033) |
| TTS_URL | No | TTS service URL (default: http://localhost:5050) |
| TTS_API_TOKEN | No | TTS service auth token |
| LOCATION_LAT | No | Latitude for weather data (default: 32.79) |
| LOCATION_LON | No | Longitude for weather data (default: 34.99) |
| FETCHER_TOKEN | Yes (for recipes) | Shared bearer secret between api and fetcher |
| FETCHER_URL | No | Fetcher base URL (default: http://127.0.0.1:5070; compose sets http://fetcher:5070) |
| FEED_URL | No | Public https URL of the dashboard's /feed, for the bot's Mini App buttons |
| FETCH_TMP_DIR | No | Scratch dir shared by api and fetcher (default: ./data/fetch_tmp; compose sets /fetch_tmp) |
| BROWSER_RUNNER_URL | No (for browser agent) | Host browser runner, from the containers: http://host.docker.internal:3060 |
| FRIDGE_TOKEN | No | Bearer the fridge speaker must send; unset = open on the LAN |
| FRIDGE_TTS_MODEL | No | Gemini TTS model (default: gemini-3.8-flash-lite-tts) |
| FRIDGE_TTS_VOICE | No | Gemini TTS voice (default: Kore) |
| BROWSER_RUNNER_TOKEN | No (for browser agent) | Bearer shared by api/bot and the runner (`~/.browser-runner/runner.env`) |

## Running

```bash
# Individual packages
npm run dev:listener     # WhatsApp connection + message capture
npm run dev:api          # Hono API server (with --watch auto-reload)
npm run dev:telegram     # Telegram bot
npm run dev:cron         # Cron job runner
npm run dev:dashboard    # Next.js dashboard (Turbopack HMR)
npm run dev:tts          # Kokoro TTS service
npm run dev:fetcher      # Reel fetcher (needs FETCHER_TOKEN; venv in packages/fetcher)

# CLI
npm run cli -- groups    # List tracked groups
npm run cli -- status    # Connection health
npm run cli -- summarize -g "GroupName" -p day
```

## Docker Deployment

```bash
docker compose up -d                # Start all services
docker compose up -d api            # Start just api
docker compose logs -f listener     # Watch listener logs

# Remote deployment (set MAC_MINI_HOST env var)
MAC_MINI_HOST=user@your-server ./deploy.sh all
MAC_MINI_HOST=user@your-server ./deploy.sh api
```

## Tech Stack

- **Hono** + @hono/node-server — HTTP API
- **Baileys** — WhatsApp Web protocol
- **@google/genai** — Gemini AI agent workflows with function calling, vision, native audio understanding, summarization
- **grammY** — Telegram bot framework
- **better-sqlite3** — Local database (WAL mode)
- **Next.js** — Admin dashboard (App Router, Turbopack)
- **Kokoro** — Local TTS engine (Python), for sending voice replies
- **googleapis** — Google Calendar + Google Tasks (shared OAuth client/token, configured in Settings)
- **cronstrue** + **cron-parser** — Human-readable cron descriptions + scheduling

## Dev sessions (Claude Code started via MCP)

- Each session works in its own git worktree, `.claude/worktrees/mcp-session-<n>`, on branch `mcp/session-<n>`, branched from `origin/main` (`packages/browser-runner/src/dev.ts`, up to `DEV_PARALLEL` = 4 at once). It commits and pushes its branch only: no merge, deploy or restart unless the owner asked in that session.
- **Shared and live**, not per worktree: the agent Chrome (CDP through the runner's tokened proxy) and the Docker services (api 3033, dashboard 3000, mcp 3034, tts 5050, fetcher 5070; runner 3060 on the host). Dev servers must never use these fixed ports. Pick a random free port.
- **Each session has its own DB.** The runner starts every session's `claude` with `DB_PATH=<worktree>/.sandbox/messages.db` (gitignored), so the api, tests and scripts it runs open that file, never the live one. By default it is a fresh DB with the schema only: the shared package creates every table (and the built-in placeholder rows) on first open, or at once with `scripts/sandbox-db.sh`. Data is opt-in:
  - `scripts/sandbox-db.sh --seed <file>`: fresh schema plus a seed, `.sql` (executed as is) or `.ts`/`.js` with a default export `(db) => …` (better-sqlite3). Example with fake data: `scripts/seeds/example.sql`.
  - `scripts/sandbox-db.sh --snapshot [--no-gemini]`: a copy of the live DB, made online inside the api container (readonly connection, SQLite backup API), then scrubbed: every integration and token deleted except the Gemini key (`--no-gemini` drops that too), all cron tasks disabled. Media files (recipes, fridge audio, Harel) aren't copied.
  - `scripts/session-db.ts` is the tool behind it (`fresh`, `seed <file>`, `path`); every mode refuses a path inside the live data folder (`LIVE_DATA_DIR`, default `~/parent-ai/data`, symlinks resolved). Outside a runner session (`DB_PATH` unset) the DB is `.sandbox/messages.db` in the worktree.
- **The session's own api**: `scripts/sandbox-api.sh` runs the worktree's api on that DB (creates a fresh one if missing) on a random free port on 127.0.0.1 (written to `.sandbox/api.port`; 3033 and the other fixed ports are refused), with `SANDBOX=1` (no fridge warm-up, Harel keep-alive or hunt watcher) and no Telegram, browser runner or fetcher. It needs `npm install` with Node 20 (`PATH=~/.nvm/versions/node/v20.20.0/bin:$PATH`): better-sqlite3 has no prebuilt binary for the host's Homebrew Node 25, and the scripts pick Node 20 themselves. Tests: `npm run test:scripts` (Node 20).
- **The live DB** (`~/parent-ai/data/messages.db`) is used only when the task explicitly says so. Then: never open it with `sqlite3` (or any SQLite client) from the host. On 2026-12-15 a host `sqlite3` lost a fresh api write, because WAL locking and the `-shm` mmap don't work across the Docker VM file share. Open it inside the api container (`docker exec -i parent-ai-api-1 node -` with `require('/app/packages/shared/node_modules/better-sqlite3')`), and back up the rows you change first.

## Important Notes

- `markOnlineOnConnect: false` is set in connection.ts — Baileys does NOT show you as online, phone notifications are preserved
- Auth state is stored in `./auth_state/` — delete to re-link via QR code
- **Cloudflare account**: chia.so, the Mac Mini's `brain` tunnel and the Access team `coldbrain` are all in account `00a5a15d047bae8706574b5f7b6f830d` (https://dash.cloudflare.com/00a5a15d047bae8706574b5f7b6f830d), created with the owner's **iCloud** email, not the Gmail one. The Gmail Cloudflare login is a different user (bearwith.app) and sees "Page not found" there. The account ID is also in `~/.cloudflared/cert.pem` on the Mac Mini. Domain registrar: Namecheap
- "Bad MAC" errors mean stale auth state — fix by deleting `auth_state/` and re-scanning
- Database is not affected by auth resets
- SQLite WAL mode allows concurrent reads (api) + writes (listener) safely
- In Docker, volumes are shared between listener and api containers
- Knowledge is seeded from `packages/shared/knowledge/*.md` on every API startup (INSERT OR IGNORE)
- DB migrations run automatically on startup (column detection via pragma table_info)
- The Telegram bot's free-text chat (text, photos, and voice messages) goes through the full generic agent — same tools as scheduled tasks
