# Recipe Feed Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Telegram Mini App swipe feed of saved recipes, with stored, iPhone-playable
reel videos, a `/recipes` command and a menu button. "I'll make this" sends the
ingredients to the chat as a checklist.

**Architecture:**
- The fetcher normalizes every downloaded video to H.264/AAC mp4 with faststart.
- The api always stores `video.mp4` with each recipe, and serves:
  - a seeded-shuffle feed endpoint;
  - a Range-capable video route;
  - a cook endpoint that sends a checklist through the existing `ci:<id>` buttons.
- The dashboard gets a full-screen `/feed` page behind the existing Cloudflare login.
- The bot links to it via `FEED_URL`.

**Tech Stack:** Python/ffmpeg (fetcher), Hono (api), better-sqlite3 (shared), Next.js 15
/ React 19 + Telegram WebApp JS (dashboard), grammY (telegram). Tests: pytest and
`node --test`.

**Spec:** `docs/superpowers/specs/2026-11-29-recipe-feed-design.md`

## Global Constraints

- Telegram inline button text ≤ 64 chars (truncate with "…"), and ≤ 100 buttons per
  keyboard.
- Telegram message ≤ 4000 chars; split the steps across messages.
- Cook messages are plain text (no parse_mode). Recipe text is untrusted.
- Video: H.264 (`yuv420p`) + AAC (or no audio), `+faststart`, ≤720p. Transcode with
  `-preset veryfast -crf 26`.
- The video route answers `Range`: 206 + `Content-Range` + `Accept-Ranges: bytes`, 416
  when unsatisfiable, 200 without Range, `video/mp4`.
- Feed copy (Hebrew, RTL):
  - empty: "אין עדיין מתכונים — שלחו לבוט קישור לריל"
  - empty with a filter: "אין מתכונים עם התגית הזו"
  - buttons: "🛒 אני מכין את זה" → "נשלח לצ'אט ✓", "📖 מתכון"
  - chips: "הכל" first, מהיר pinned next if present
- Bot copy:
  - `/recipes` replies "🍽 מה מבשלים היום?" with the `web_app` button "פתח את
    המתכונים"
  - menu button: "🍽 מתכונים"
  - import card button: "🍽 לפיד"
  - command description: "Recipe feed"
- Gestures: tap = sound toggle, hold = pause, the 📖 button = detail sheet.
- `FEED_URL` env (telegram). If it's missing, `/recipes` says the feed isn't
  configured, and there's no menu button.

## Review Focus

1. **Range edge cases:** `bytes=0-`, a suffix `bytes=-500`, and a start past the end
   (→ 416). Owner: Task 3, test `parseRange`.
2. **A recipe with more than 100 ingredients, or ingredient text over 64 chars.** The
   keyboard stays within limits. Owner: Task 3, test `buildCookMessages`.
3. **Old recipes with no video** show up in the feed with `hasVideo:false` and their
   images. Owner: Task 3, test `feedItems`.
4. **A tag filter that matches nothing** returns `[]`, not an error, and the page
   shows the filtered empty copy. Owner: Task 3 test plus the Task 4 manual check.
5. **The video download fails but the caption was complete.** The recipe is still
   saved without a video, and the run says why. Owner: Task 2, test
   `planMediaOutcome`.

---

### Task 1: Normalize videos in the fetcher

**Files:** Modify `packages/fetcher/fetch_core.py` and
`packages/fetcher/test_fetch_core.py`.

**Interfaces:** Produces `normalize_video(path: str) -> None`. It raises `FetchError('unavailable')` on
failure. `fetch_media` calls it before extracting frames.

- [ ] **Step 1: Write the failing tests**:
  - `test_normalize_h264_moves_moov_first`: generate an H.264 mp4 with
    `-movflags` left at its default (moov at the end), normalize it, and assert the byte
    offset of `moov` is less than that of `mdat`, and the codec is still h264.
  - `test_normalize_vp9_webm_becomes_h264`: generate a libvpx-vp9 WebM named
    `video.mp4`, normalize it, and assert ffprobe shows `h264` and `yuv420p`.
- [ ] **Step 2: Run** `cd packages/fetcher && venv/bin/pytest -q`. Expected: 2 fail
  (ImportError).
- [ ] **Step 3: Implement `normalize_video`.**
  - Probe the codecs with ffprobe.
  - If the video is h264 and the audio is aac or absent: `ffmpeg -c copy -movflags
    +faststart` to a temp file, then replace the original.
  - Otherwise: `-c:v libx264 -preset veryfast -crf 26 -vf
    "scale='min(720,iw)':-2" -pix_fmt yuv420p -c:a aac -b:a 128k -movflags
    +faststart`.
  - Timeout 150 s.
- [ ] **Step 4: Run.** Expected: all pass.
- [ ] **Step 5: Commit** `Make stored reel videos play on iPhone`.

### Task 2: Always keep the video with the recipe

**Files:**
- Modify `packages/shared/src/db.ts` (migration: `has_video INTEGER NOT NULL DEFAULT 0`
  on `recipes`), `packages/shared/src/recipes.ts` (`hasVideo` in `RecipeInput` /
  `Recipe`, read and written).
- Modify `packages/api/src/services/recipe.service.ts`.
- Create `packages/api/src/services/recipe.media.ts` and
  `packages/api/src/services/recipe.media.test.ts`.
- Update the existing tests' fixtures with `hasVideo`.

**Interfaces:**
- Produces `Recipe.hasVideo: boolean`.
- Produces `planMediaOutcome(captionEnough: boolean, mediaError: unknown | null):
  'use' | 'skip' | 'fail'`:
  - no error → `use`;
  - an error with a complete caption → `skip` (save without a video);
  - an error with an incomplete caption → `fail` (rethrow).
- `copyImages` is renamed `copyMedia` and copies `video.mp4` too.

- [ ] **Step 1: Write the failing tests.**
  - `planMediaOutcome`: `(true, null)` → `use`; `(true, new Error())` → `skip`;
    `(false, new Error())` → `fail`.
  - In shared: `insertRecipe` with `hasVideo:true` round-trips, and the default is
    false.
- [ ] **Step 2: Run** `npm test -w packages/api` and `npm test -w packages/shared`.
  Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `importRecipe` always calls `fetcherMedia`, wrapped in a try/catch fed to
    `planMediaOutcome`. On `skip`, push the step `video unavailable (<code>) — saved
    without video`.
  - Gemini still gets the video only when `!captionEnough`.
  - `copyMedia` copies `video.mp4`, and `hasVideo` = whether it was copied.
- [ ] **Step 4: Run** both suites. Expected: PASS. `npx tsc --noEmit -p packages/api`
  is clean.
- [ ] **Step 5: Commit** `Keep the reel video with each recipe`.

### Task 3: Feed, video and cook endpoints

**Files:**
- Create `packages/api/src/services/recipe.feed.ts` (pure functions) and
  `packages/api/src/services/recipe.feed.test.ts`.
- Modify `packages/api/src/routes/recipe.routes.ts` and
  `packages/api/src/services/telegram.service.ts`.

**Interfaces:**
- Produces:
  - `parseRange(header: string | undefined, size: number): { start: number; end: number } | 'none' | 'invalid'`
  - `seededShuffle<T>(items: T[], seed: string): T[]`, deterministic per seed (mulberry32
    on a string hash, Fisher–Yates).
  - `feedItems(recipes: Recipe[]): FeedItem[]` with `FeedItem = { id, title, tags,
    totalMinutes, hasVideo, images: string[], ingredientsCount, stepsCount }`.
  - `buildCookMessages(recipe: Recipe, checklistIds: number[]): { checklist: { text:
    string; keyboard: { text: string; callback_data: string }[][] }; steps: string[] }`.
  - `sendTelegramWithKeyboard(text: string, inlineKeyboard: {text: string;
    callback_data: string}[][]): Promise<void>` (plain text) and
    `sendTelegramPlain(text: string): Promise<void>`.
- Routes:
  - `GET /recipes/feed?tag=&seed=` → `{ recipes: FeedItem[] }`. Register it before
    `/recipes/:id`. It uses `searchRecipes` for the ids, then `getRecipe`; a feed limit
    of 500.
  - `GET /recipes/:id/video`: Range.
  - `POST /recipes/:id/cook` → `{ ok: true }`, or 404.

- [ ] **Step 1: Write the failing tests**:
  - `parseRange`:
    - `(undefined, 1000)` → `'none'`;
    - `'bytes=0-'` → `{0, 999}`;
    - `'bytes=100-199'` → `{100, 199}`;
    - `'bytes=-500'` → `{500, 999}`;
    - `'bytes=900-5000'` → `{900, 999}`;
    - `'bytes=1000-'` → `'invalid'`;
    - `'items=0-1'` → `'invalid'`.
  - `seededShuffle`:
    - the same seed gives the same order;
    - a different seed gives a different order on 20 items;
    - it's a permutation (sorted output equals the input).
  - `feedItems`: a recipe with `hasVideo:false` and thumbnails `['cover.jpg',
    'frame1.jpg']` gives `images` of the same two, `hasVideo:false`, and the counts.
  - `buildCookMessages`:
    - 3 ingredients give 3 rows `⬜ <text>`, with `callback_data` `ci:<id>` in
      order;
    - an ingredient text of 100 chars becomes a button text ≤ 64 ending with "…";
    - 130 ingredients give at most 100 buttons, and the checklist text mentions that
      the rest are in the steps message ("+30 מרכיבים נוספים");
    - 60 steps of 100 chars give several `steps` strings, each ≤ 4000;
    - the checklist text starts with `🛒 <title>`.
  - A route test (`app.request`):
    - `GET /recipes/feed?tag=nonexistent` → 200 `{recipes: []}`;
    - `GET /recipes/abc/video` → 400.
- [ ] **Step 2: Run** `npm test -w packages/api`. Expected: FAIL.
- [ ] **Step 3: Implement** `recipe.feed.ts`, the two telegram senders and the three
  routes.
  - Video: `createReadStream(path, {start, end})` wrapped as a web stream
    (`Readable.toWeb`), with the headers from the Global Constraints.
  - Cook:
    1. Create `checklist_items` for the first ≤100 ingredients (`entity_type
       'recipe'`, `entity_id` = id), then `buildCookMessages`.
    2. Send the checklist, then each steps message in order. If there are more than
       100 ingredients, the first steps message starts with the remaining ingredients.
- [ ] **Step 4: Run.** Expected: PASS, and tsc is clean.
- [ ] **Step 5: Verify Range through Next.** Run the api and dashboard locally with a
  recipe dir holding a `video.mp4`, then
  `curl -s -D- -o /dev/null -H 'Range: bytes=0-99' localhost:3000/api/recipes/<id>/video`.
  Expected: `HTTP/1.1 206`, `Content-Range: bytes 0-99/<size>`, `Content-Length:
  100`.
- [ ] **Step 6: Commit** `Add the recipe feed, video streaming and cook endpoints`.

### Task 4: Feed page in the dashboard

**Files:**
- Create `packages/dashboard/src/app/feed/page.tsx` (client) and
  `packages/dashboard/src/app/feed/feed.tsx`.
- Modify `packages/dashboard/src/app/sidebar.tsx` (return null when `pathname` starts
  with `/feed`) and `packages/dashboard/src/app/layout.tsx` (no `main` padding on
  `/feed`: the feed renders `fixed inset-0 z-50` on top, so the layout needs no
  change).

**Interfaces:** Consumes the Task 3 routes via `/api/recipes/feed`,
`/api/recipes/:id/video`, `/api/recipes/:id/thumbnails/:file`, `/api/recipes/:id`,
`POST /api/recipes/:id/cook` and `/api/recipes/tags`.

- [ ] **Step 1: Implement the page.**
  - Telegram: load `telegram-web-app.js` with `next/script` `beforeInteractive`, or
    inject it in an effect. Call `ready()`, `expand()` and `disableVerticalSwipes?.()`.
  - Feed: a scroll-snap container (`h-[100dvh] overflow-y-scroll snap-y
    snap-mandatory`), one `snap-start h-[100dvh]` card per recipe.
  - Video:
    - An IntersectionObserver (threshold 0.6) sets the active index.
    - The active card's `<video>` plays and the others pause.
    - `src` is set only for the active card and active+1.
    - The muted state is shared across cards.
    - Tap toggles mute and flashes 🔇/🔊. Pointer-down held > 250 ms pauses until
      pointer-up.
  - Cards without a video crossfade their images every 3 s.
  - Overlay: a bottom gradient, `dir="rtl"`, with the title, `#tags`, `⏱ N דק׳` and
    the two buttons. The buttons stop propagation, so they don't toggle sound.
  - Chips: "הכל" + מהיר (if present) + the top tags, up to 8 chips, single-select. A
    change refetches with a new seed and scrolls to the top.
  - Detail sheet: fetches `/api/recipes/:id`, shows the ingredients and numbered
    steps, has a cook button and ✕.
  - Cook button: POST, then "נשלח לצ'אט ✓" and
    `Telegram.WebApp.HapticFeedback?.notificationOccurred('success')`.
  - The empty states use the exact copy from the Global Constraints.
- [ ] **Step 2: Verify.**
  - `npx tsc --noEmit -p packages/dashboard` is clean.
  - With the local api plus the dashboard and a recipe, `/feed` renders the cards
    without a sidebar.
  - `/feed` with a nonexistent tag shows "אין מתכונים עם התגית הזו". Check it in a
    mobile-sized browser viewport (screenshot).
- [ ] **Step 3: Commit** `Add the recipe swipe feed page`.

### Task 5: Bot entry points

**Files:**
- Create `packages/telegram/src/features/feed.ts`.
- Modify `packages/telegram/src/bot.ts` (register it before `chatFeature`, add the
  command to `setMyCommands`, and call `setChatMenuButton` on start when `FEED_URL` is
  set), `packages/telegram/src/features/recipe.ts` (a "🍽 לפיד" `web_app` button on
  the card photo or message when `FEED_URL` is set) and `.env.example` (`FEED_URL`).
- Test: `packages/telegram/src/feed-url.test.ts`.

**Interfaces:** Produces `feedUrl(): string | null`. It returns `FEED_URL` if it's an
`https:` URL, else null.

- [ ] **Step 1: Write the failing test.** `feedUrl()`:
  - with `FEED_URL=https://x.y/feed` → that URL;
  - with `http://x` → null;
  - unset → null;
  - with garbage → null.
- [ ] **Step 2: Run** `npm test -w packages/telegram`. Expected: FAIL.
- [ ] **Step 3: Implement** `feed.ts`. The `/recipes` command replies with the copy and
  `InlineKeyboard().webApp('פתח את המתכונים', url)`. Without a URL it replies "הפיד לא
  מוגדר (FEED_URL)".
- [ ] **Step 4: Run** the tests. Expected: PASS, and tsc is clean.
- [ ] **Step 5: Commit** `Open the recipe feed from the bot`.

### Task 6: Docs and deploy

- [ ] **Step 1: Update `CLAUDE.md`** with the feed (`/feed`, endpoints, `FEED_URL`,
  B1/B2 note, video normalization). Commit `Document the recipe feed`.
- [ ] **Step 2: Deploy** per the `mac-mini-deploy` memory:
  1. Find the dashboard's public hostname from the server's cloudflared config, or ask
     the user.
  2. Add `FEED_URL=https://<host>/feed` to the server `.env` (back it up first).
  3. Run `./deploy.sh` for fetcher, api, telegram and dashboard.
  4. Check that the containers are up, that `/api/recipes/feed` answers inside the
     dashboard container, and that `/recipes` replies in Telegram.
