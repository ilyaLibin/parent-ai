# Recipe Feed (Telegram Mini App) — Design

## Intent

The user saves recipe reels through the Telegram bot
(`2026-11-29-recipe-reels-design.md`). Most evenings they want to **pick dinner for
tonight**, fast, the way they flip through Instagram Reels. The feed does that: it opens
full-screen inside Telegram, shows one recipe per screen with the reel video playing,
and you swipe to the next. One tap on "I'll make this" sends the ingredients to the chat
as a tappable checklist, plus the steps.

## Goals

- `/recipes` in the bot, plus the bot's menu button, opens the feed as a Telegram Mini
  App.
- The feed is a vertical swipe, one recipe per screen. Each screen shows:
  - the stored reel video, autoplaying muted (see Gestures);
  - title, tags and time over the video.
- The order is shuffled, with filter chips from the user's tags (⏱ מהיר, עוף, צמחוני,
  אסייתי…, plus "הכל").
- "🛒 I'll make this" sends a tappable ✅/⬜ checklist of the ingredients to the user's
  Telegram chat (the existing checklist feature), then the numbered steps as a second
  message.
- A "📖 מתכון" button opens the full recipe (ingredients and steps) inside the app.
- Importing keeps the video from now on (≈10 MB per reel).
- Recipes saved before this have no video. They show their cover and frames as a slow
  slideshow until re-imported with "עדכן".

## Non-goals

- Shopping cart or shopping list integration (a later step).
- Editing, deleting or rating recipes from the feed.
- Family members other than the user (see Access).
- Weekly planning, favourites, "cooked before" history.

## Anti-goals

- Slow to open or to start playing. Picking dinner must feel instant: first video
  playing within ~2 s on home Wi-Fi.
- Anything that exposes the rest of the dashboard more than it is today.
- Videos that don't play on iPhone.

## Constraints

- **Access (decided: B1).** The dashboard is already public behind Cloudflare Access
  (a Cloudflare login page). The feed is a dashboard page behind that same login, with
  no change to Cloudflare. Consequences:
  - The first open inside Telegram shows the Cloudflare login, in Telegram's built-in
    browser. If the user signs in with Google there, Google may refuse embedded
    browsers. The emailed one-time code works.
  - Telegram's built-in browser may not keep the Cloudflare session long, so the login
    may come back. This is accepted for now. The upgrade path (B2: a Cloudflare
    "Bypass" rule for just the feed paths plus Telegram's signed init data) is noted
    below and is not built.
  - Because Cloudflare already authenticates every request, the feed needs no
    Telegram identity check of its own. "I'll make this" always sends to
    `TELEGRAM_CHAT_ID`, the user's chat, as everything else does.
- **Telegram Mini App rules:**
  - The URL must be https: the public dashboard address plus `/feed`, in a new env var
    `FEED_URL` read by the telegram service.
  - `web_app` inline buttons only work in private chats. That's fine: the bot is a
    private chat.
- **iPhone video** only plays when the server answers HTTP Range requests (206 Partial
  Content). The video route must implement this, and it must survive the dashboard's
  `/api/*` rewrite to the api.
- The dashboard is Next.js 15 / React 19. The root layout renders the sidebar on every
  page, and the feed needs a full-screen page without it.
- No test framework in the dashboard. The api and shared code use `node --test`, as in
  the reels feature.

## Approaches

The user chose **B1**.

- **A — A separate feed service on its own public address.** It checks Telegram's
  signed init data with the bot token and an allowed-accounts list. It isolates the
  most, but needs a new container, a new hostname and a new auth path. Its main benefit
  was avoiding exposing the dashboard, which is already exposed behind Access.
- **B1 — A dashboard page behind the existing Cloudflare login (chosen).** It's the
  least work and reuses the dashboard's styling and api proxy. Cost: a Cloudflare login
  inside Telegram, possibly repeated.
- **B2 — Same page, with a Cloudflare Bypass rule for only `/feed` and the feed's api
  paths, checked by Telegram init data instead.** No login screen, but it depends on a
  correctly narrow bypass rule. This is the upgrade path if B1's logins get annoying.
- **C — Serve it from the api and publish the api.** Rejected: the api has no auth at
  all.

## Design

### Saving videos (api, reels pipeline change)

- `importRecipe` always calls the fetcher's `/media` now, so the video and frames are
  downloaded even when the caption alone is complete. This adds one video download per
  import on the burner accounts. That's accepted: the user asked for videos to be
  saved, and the video comes from the platforms' CDN after the metadata request the
  account already makes. The completeness check still
  decides whether **Gemini watches** the video (`usedVideo` keeps that meaning).
- The api copies `video.mp4` into `data/recipes/<id>/video.mp4` next to the images.
  Add `hasVideo` to `Recipe`, stored as a `has_video INTEGER NOT NULL DEFAULT 0`
  column, migrated with the existing pragma pattern.
- If the media download fails but the caption was complete, the recipe is still saved
  without a video, and the run step says so.
- On force re-import the folder is replaced as today, now including the video.

### iPhone-playable files (fetcher change) *(builder call)*

The fetcher's format fallback can return WebM/VP9, and yt-dlp's mp4s don't always have
the index at the front. So after downloading, `fetch_media` normalizes `video.mp4`:

- It probes the file with ffprobe.
- If it's already H.264 video with AAC (or no) audio, it remuxes with
  `-c copy -movflags +faststart`, which is fast.
- Otherwise it transcodes to H.264 (`-preset veryfast -crf 26`, ≤720p, `yuv420p`) plus
  AAC, with `+faststart`.
- If that fails, it returns an error, so the api saves the recipe without a video
  rather than with an unplayable one.

Add fetcher tests with small generated clips: an H.264 input is remuxed with the `moov`
atom before `mdat`, and a VP9 WebM input comes out as H.264 mp4.

### Feed data (api)

- `GET /recipes/feed?tag=…&seed=…` returns the recipes for the feed, with tags
  AND-matched like `searchRecipes`. Each recipe has `{ id, title, tags, totalMinutes,
  hasVideo, images: [cover, frames…], ingredientsCount, stepsCount }`.
  - The order is a shuffle seeded by `seed`, so paging and back-navigation are
    stable within one session.
  - The app makes a new seed each time it opens.
  - No paging for now: all matching recipes at once. A personal collection is tens to
    low hundreds.
- `GET /recipes/:id/video` streams `video.mp4`:
  - It honors `Range` (206 with `Content-Range`, `Accept-Ranges: bytes`), returns 416
    for unsatisfiable ranges, and returns 200 for no range.
  - Content type `video/mp4`.
  - The id must be an integer, and the path is built only from it.
- `POST /recipes/:id/cook` sends the recipe to the user's chat:
  1. A message `🛒 <title>` with an inline keyboard: one `⬜ <ingredient text>` row per
     ingredient. Each row is a new `checklist_items` row, labelled with the ingredient
     text, `entity_type 'recipe'`, `entity_id` = the recipe id, with
     `callback_data ci:<id>`. The existing bot `checklistFeature` handles the taps
     unchanged.
  2. A second plain-text message with the numbered steps. If they're over 4000 chars,
     split into several messages.

  It returns `{ ok: true }`. It goes through a new
  `sendTelegramWithKeyboard(text, inline_keyboard)` in `telegram.service.ts`, sent as
  plain text (no Markdown) because recipe text is untrusted.
  - Telegram limits: an inline button's text is ≤ 64 chars (truncate with "…"), and
    the keyboard has at most 100 buttons.
- The existing `GET /recipes/:id` and `/recipes/:id/thumbnails/:file` serve the detail
  view and images.

### Feed page (dashboard)

- The route is `/feed`. The sidebar hides itself on `/feed` (a `pathname` check in
  `sidebar.tsx`), and the page draws a fixed full-screen layer, so there's no layout
  restructure.
- It loads `https://telegram.org/js/telegram-web-app.js` and calls
  `Telegram.WebApp.ready()`, `expand()`, and `disableVerticalSwipes()`, so swiping up
  doesn't close the app. It uses Telegram's theme colours when available. The page
  also works in a normal browser (no Telegram object), for testing on desktop.
- **The swipe:** a full-height vertical list with CSS scroll-snap (`snap-y
  snap-mandatory`), one recipe per screen. Native scrolling keeps it smooth on iPhone
  without a gesture library.
- **Video:**
  - An `<video playsInline muted loop preload="metadata">` per card.
  - An IntersectionObserver plays the card that's ≥ 60% visible and pauses the rest.
  - Only the current card and the next one get a `src` (preloading), so a long feed
    doesn't download every video.
  - Tap toggles sound, and the first unmute applies to later cards too.
  - Cards without a video show their images, crossfading every ~3 s.
- **Overlay** at the bottom, on a gradient for legibility:
  - title, `#tags`, `⏱ N דק׳`;
  - the "🛒 אני מכין את זה" button. It's disabled while sending, then shows "נשלח
    לצ'אט ✓" and calls `Telegram.WebApp.HapticFeedback` if present.
  - The text is right-to-left (`dir="rtl"`).
- **Filter chips** at the top:
  - Up to ~8 chips: "הכל" plus the most-used tags from `GET /recipes/tags`, with מהיר
    pinned first if present.
  - One chip is active at a time (single-select keeps it simple).
  - Changing a chip reloads the feed with a new seed and scrolls back to the top.
- **Gestures** *(builder call, the same as Instagram Reels)*:
  - tap anywhere on the video = sound on/off;
  - press and hold = pause while held;
  - swipe = next or previous recipe;
  - the "📖 מתכון" button in the overlay opens the detail sheet;
  - the "🛒" button sends the checklist.

  A small 🔇/🔊 badge flashes on tap.
- **Detail:** the "📖 מתכון" button opens a sheet over the card with the
  ingredients list and steps, plus the same "cook" button. Close it with ✕ or a
  swipe down.
- **Empty state:** "אין עדיין מתכונים — שלחו לבוט קישור לריל". With a filter active:
  "אין מתכונים עם התגית הזו".
- All data goes through the existing `/api/*` rewrite: `/api/recipes/feed`,
  `/api/recipes/:id/video` and so on.

### Telegram

- `/recipes` command (added to `setMyCommands`, with the description "Recipe feed"):
  - replies "🍽 מה מבשלים היום?" with an inline `web_app` button "פתח את המתכונים" →
    `FEED_URL`;
  - if `FEED_URL` isn't set, replies with a short message saying so.
- On startup, call `setChatMenuButton` with a `web_app` button "🍽 מתכונים" →
  `FEED_URL`, so the feed is one tap away next to the text box. Skip it if `FEED_URL`
  isn't set.
- After a successful import, the recipe card reply gets a "🍽 לפיד" `web_app` button
  too.

### Config

- `FEED_URL` (telegram service, e.g. `https://<dashboard host>/feed`). Set it in
  `.env` on the server. `.env.example` documents it.
- No new services, containers, ports or Cloudflare changes.

## Upgrade path (not built): B2

If the Cloudflare login inside Telegram becomes annoying:

1. Add an Access application for `<host>/feed*` and `<host>/api/recipes/feed*`,
   `/api/recipes/*/video`, `/api/recipes/*/thumbnails/*` and `/api/recipes/*/cook`,
   with a Bypass policy.
2. Have the feed send `Telegram.WebApp.initData` in a header.
3. Have a Next route handler for those paths verify it (HMAC with the bot token, per
   Telegram's docs; reject `auth_date` older than 24 h) against a `FEED_ALLOWED_USER_IDS`
   list before proxying.

## Left to the builder

- Exact styling, within the dashboard's existing look. It's dark by default, and
  Telegram theme colours take over when present.
- Chip count and which tags show.
- The shuffle algorithm (any deterministic seeded shuffle).
- The crossfade timing for cards without a video.
- How the detail sheet animates.
- How to verify:
  - `node --test` for Range parsing and the cook payload (button text truncation,
    the 100-button limit, steps splitting);
  - the real thing on the user's iPhone in Telegram: open from `/recipes`, video plays
    muted, swipe snaps, chip filters, "I'll make this" arrives as a working checklist.
