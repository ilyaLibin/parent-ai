# Recipe Reels — Import Design

## Intent

The user finds recipe reels on Instagram and Facebook and wants to keep them as real,
usable recipes rather than a pile of saved links. They share a reel to the Telegram bot
and it becomes a stored recipe: ingredients with quantities, cooking steps, thumbnails,
and tags ("אסייתי", "עוף"). The agent can then search those recipes ("give me Asian
chicken ideas").

This is step one of a bigger feature. Later steps are:

1. An Instagram-like swipe feed in the dashboard for choosing what to cook.
2. Turning a chosen recipe into a shopping list or cart, or asking the bot for the
   ingredient list.

This step only covers getting reels in and turning them into good, searchable recipes.
It must store what those later steps will need, especially thumbnails and structured
ingredients.

## Goals

- Share an Instagram or Facebook reel link to the Telegram bot. The bot saves it as a
  recipe and replies with a short recipe card.
- Read the reel's description first. Watch and listen to the video only when the
  description doesn't already hold the full recipe.
- Extract a title, ingredients (name, quantity, unit), steps, tags, cuisine and total
  time, all in Hebrew.
- Save thumbnails: the reel's cover image plus 2–3 frames from the video.
- Let the agent search recipes by tag and by free text.

## Non-goals (this step)

- The swipe UI and dashboard pages.
- Shopping list or cart integration.
- Editing recipes after import, beyond re-importing.
- TikTok, YouTube and other sources. Design for them, but don't build them.

## Anti-goals

- A recipe saved without quantities when the reel spoke them. If the description
  lacks quantities, watch the video.
- Inventing a recipe from a reel that isn't one. If the reel isn't a recipe, say so and
  save nothing.
- Mixed-language data. All stored recipe text is Hebrew.
- Saving the same reel twice.

## Constraints

- The api runs in Docker on the Mac Mini (`packages/api/Dockerfile`, node:20-slim).
  `./data` is mounted at `/app/data`.
- Instagram and Facebook have no public API. yt-dlp needs a logged-in session (a
  Netscape-format cookies file) for most reels. Both sites are in scope, each with its
  own throwaway account, never the user's own.
- Gemini is the only LLM (`GEMINI_MODEL` in `gemini.service.ts`). It understands video
  with its audio track natively, so there is no separate speech-to-text step.
- The Telegram bot talks to the api only over HTTP (`packages/telegram/src/api-client.ts`).
- The project has no test framework. Verification is by running the real pipeline.

## Approaches

The user chose **A**.

- **A — Dedicated import pipeline in the api, video via yt-dlp (chosen).** The bot
  spots reel links and calls `POST /recipes/import` directly. Fixed steps: metadata,
  then a completeness check, then (if needed) video analysis, then a structured save.
  It's predictable and cheap. Cost: maintaining Instagram cookies.
- **B — The general agent decides via an `importRecipe` tool.** It's more flexible
  ("save this but dairy-free"), but less predictable, uses more tokens, and the agent
  can miss a link. It can be layered on A later.
- **C — Paid scraping service (e.g. Apify) instead of yt-dlp.** No cookies to
  maintain, but it costs money per reel, adds a third party, and sends links outside.
  It's the fallback if Instagram keeps blocking yt-dlp.

## Decided

- Approach A.
- Instagram and Facebook are both fully supported in this step, each with a throwaway
  account.
- Downloads run in a separate `fetcher` container that alone holds the cookies.
  OneCLI was considered and left out: it's a full agent platform that needs Postgres,
  it injects API keys rather than browser sessions, and project-wide secrets handling
  is its own later design.
- All recipe content and tags are stored in Hebrew. The reel's original caption is kept
  raw for reference.
- Video is analyzed by Gemini (video + audio in one call). There is no separate
  transcription step.

## Design

### Flow

1. **Telegram.** In `chat.ts`, before the general agent handler: if a text message (or
   a photo caption) contains an `instagram.com/reel|p/...`, `facebook.com/...reel...`,
   `fb.watch/...` or `facebook.com/share/r/...` URL, call the api's
   `POST /recipes/import { url }`. Reply "⏳ שומר מתכון…" first, because an import can
   take a minute. The bot then edits that message into the recipe card, or replies with
   the card and the cover photo. Any other text in the message is ignored for now.
2. **Normalize and dedupe** *(builder call)*. Strip query strings and tracking
   parameters and look up by `source_url`. After the metadata step, look up again by
   `(source, source_id)`. That catches `/p/` vs `/reel/`, `fb.watch` and `share/r`
   short links for the same reel. `source_url` stores yt-dlp's resolved `webpage_url`.
   If the recipe already exists, return it with `duplicate: true`. The bot answers
   "כבר שמור" plus the card.
   **Re-import** *(builder call)*: `POST /recipes/import { url, force: true }` re-runs
   the pipeline and overwrites the existing row in place. The id and folder stay the
   same, the files are replaced, and the tags and FTS row are rewritten. In Telegram,
   this is the link plus the word "עדכן" in the message.
3. **Metadata.** Call the fetcher's `POST /metadata` (see Fetcher). It returns the
   description, uploader, duration, source id, resolved URL and the cover image.
4. **Completeness check.** Send a Gemini text-only call the description and ask for
   `{ isRecipe: 'yes'|'no'|'unclear', complete: boolean, reason }`. `complete` means
   every ingredient has a quantity and the steps are there. The bar is strict.
   - `isRecipe: 'no'` with `complete: false`: still go on to the video, because the
     caption may be empty while the video is a recipe. The final extraction decides.
5. **Video (when not complete).** Call the fetcher's `POST /media`, which downloads
   the video (≤720p mp4) and grabs 3 frames (at 25/50/75% of the duration) as JPEGs.
   The api uploads the video via the Gemini Files API (`ai.files.upload`), waits until
   it's ACTIVE, then runs the extraction call with the video part plus the
   description. Afterwards it deletes the Gemini file and the fetcher job.
6. **Extraction.** One Gemini call with `responseMimeType: 'application/json'` and a
   `responseSchema`, given the description (and the video if fetched). Output, all in
   Hebrew:
   ```
   { isRecipe, title, summary, servings?, totalMinutes?, cuisine?,
     ingredients: [{ text, name, quantity?, quantityMax?, unit?, note?, group? }],
     steps: [string], tags: [string] }
   ```
   Ingredients *(builder call, for the later shopping list)*: `text` is the line as a
   person would read it ("חצי כוס רוטב סויה"). `name` is the bare ingredient in its
   plain singular form ("רוטב סויה"), so the same item adds up across recipes.
   `quantity` is a number (½ → 0.5); `quantityMax` is set for ranges ("2–3"); both
   null for "לפי הטעם". `unit` is one of a fixed list: גרם, ק"ג, מ"ל, ליטר, כוס, כף,
   כפית, יחידה, שן, קורט, חבילה, פחית — or null. Unknown units go into `text` only.
   Tags come from a fixed core vocabulary the prompt lists (see below), plus up to 3
   free tags. If `isRecipe` is false, nothing is saved, the reel's temp folder is
   removed, and the bot says it doesn't look like a recipe.
7. **Save.** Write the `recipes` row, the tags and the FTS row. Return the recipe.

### Tag vocabulary (Hebrew, in the prompt)

The categories are fixed so search stays consistent. The model must pick from them
where they fit:

- Cuisine: אסייתי, איטלקי, מזרח תיכוני, מקסיקני, הודי, אמריקאי, צרפתי, ים תיכוני
- Main ingredient: עוף, בקר, דגים, פירות ים, טבעוני, צמחוני, ביצים, פסטה, אורז
- Meal: ארוחת בוקר, ארוחת ערב, קינוח, חטיף, תוספת, מרק, סלט
- Traits: מהיר (≤30 min), ילדים, ללא גלוטן, חלבי, בשרי, פרווה, אפייה

The list lives in one constant in `recipe.service.ts`.

### Data

New tables in `packages/shared/src/db.ts`:

```sql
CREATE TABLE IF NOT EXISTS recipes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,              -- 'instagram' | 'facebook'
  source_url TEXT NOT NULL UNIQUE,   -- resolved webpage_url
  source_id TEXT,                    -- yt-dlp id; UNIQUE(source, source_id) below
  author TEXT,
  caption TEXT,                      -- raw original description
  title TEXT NOT NULL,
  summary TEXT,
  servings INTEGER,
  total_minutes INTEGER,
  cuisine TEXT,
  ingredients_json TEXT NOT NULL,    -- [{text, name, quantity, quantityMax, unit, note, group}]
  steps_json TEXT NOT NULL,          -- [string]
  thumbnails_json TEXT NOT NULL,     -- ["cover.jpg","frame1.jpg",...] relative to the recipe dir
  used_video INTEGER NOT NULL DEFAULT 0,
  duration_sec INTEGER,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS recipe_tags (
  recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (recipe_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_recipe_tags_tag ON recipe_tags(tag);
CREATE UNIQUE INDEX IF NOT EXISTS idx_recipes_source_id ON recipes(source, source_id);
CREATE VIRTUAL TABLE IF NOT EXISTS recipes_fts USING fts5(
  title, summary, ingredients, tags, tokenize = 'unicode61'
);  -- rowid = recipes.id, maintained in code on insert/delete
```

Query helpers in `db.ts`: `insertRecipe`, `getRecipe`, `getRecipeBySourceUrl`,
`searchRecipes({ query?, tags?, limit })`, `listRecipeTags()` (tag + count), and
`deleteRecipe` (removes the FTS row too).

`searchRecipes` logic:
- Tags are AND-matched through `recipe_tags`.
- `query` is matched through `recipes_fts MATCH`. Each word is quoted and given a
  trailing `*` (prefix match), so "עוף" also finds "עופות". This doesn't help with
  attached Hebrew prefixes ("ועוף", "העוף"). The real safety net is the tags, plus
  the agent retrying with different words.
- Results are newest first. Each result has id, title, tags, totalMinutes and the cover
  thumbnail.

Files live in `<dirname(DB_PATH)>/recipes/<id>/` (`cover.jpg`, `frame1-3.jpg`), the
same pattern as `data/harel/`. Write to a temp folder during import, then rename it
once the id is known.

### api

- `services/recipe.service.ts`: `importRecipe(url)` and the pipeline above. The api
  never runs yt-dlp or ffmpeg itself. It calls the fetcher (below) for metadata,
  video and frames, through a small `services/fetcher.client.ts`.
- `routes/recipe.routes.ts`:
  - `POST /recipes/import { url, force? }` returns
    `{ recipe, duplicate }`, or 422 `{ error: 'not_a_recipe' | ... }`.
  - `GET /recipes?q=&tag=&limit=` and `GET /recipes/tags`.
  - `GET /recipes/:id` returns the full recipe.
  - `GET /recipes/:id/thumbnails/:file` serves an image. Restrict the file to
    `^[a-z0-9-]+\.jpg$` to prevent path traversal.
  - `DELETE /recipes/:id`.

  Mount it in `app.ts`.
- `agents/recipe.tools.ts`, merged into the registry the way `harel.tools.ts` is:
  - `searchRecipes({ query?, tags?, limit? })`. Its description lists the tag
    vocabulary and says to translate the user's words into Hebrew tags.
  - `getRecipe({ id })` returns ingredients and steps.
  - `listRecipeTags()`.
- Each import is recorded in `task_runs`, the same way other runs are, so failures show
  up in the dashboard's runs page: name "recipe-import", with the steps being the
  metadata, the check, the video and the extraction. `task_runs.task_id` is NOT NULL,
  so use a placeholder "recipe-import" task row, the way `getOrCreateChatTaskId` in
  `routes/task.routes.ts` does for chat *(builder call)*.

### Telegram

- `features/recipe.ts`, registered before `chatFeature`. It detects reel URLs and calls
  `api.importRecipe(url)`. That call needs a longer fetch timeout, about 5 minutes.
- The card is the cover photo (fetched from the api's thumbnail route and sent as a
  photo) with this caption: title, tags, time, the ingredients list and "👨‍🍳 N שלבים".
  The full steps go in a second message only if they fit. Otherwise the bot points to
  "שאל אותי על המתכון". The caption limit is 1024 characters, so the ingredients get
  truncated with "…" if needed.

### Fetcher (separate download container)

The fetcher is a new `packages/fetcher`, a small Python/Flask service like
`packages/tts`. It uses the yt-dlp Python library (pinned in `requirements.txt`) plus
ffmpeg. Python is my call: yt-dlp is a Python library, so this avoids shelling out and
makes updates a one-line pin bump. It's the only place cookies and untrusted
downloads ever touch. The point is that if a bad link exploits yt-dlp or ffmpeg, the
attacker lands in a container holding nothing but burner cookies and a scratch folder.

Endpoints, all requiring `Authorization: Bearer <FETCHER_TOKEN>`:

- `POST /metadata { url }` returns `{ source, sourceId, webpageUrl, uploader,
  description, durationSec, cover: "<jobId>/cover.jpg", jobId }`. There's no video
  download in this step.
- `POST /media { url, jobId }` downloads the video (≤720p mp4) and grabs 3 frames. It
  returns `{ video: "<jobId>/video.mp4", frames: ["<jobId>/frame1.jpg", …] }`.
- `DELETE /jobs/:jobId` cleans up. The api calls it in its `finally` block.
- `GET /health`.

Errors come back as `{ error: 'login_required' | 'rate_limited' | 'unavailable' |
'too_long' | 'unsupported_url', site: 'instagram' | 'facebook' }`, mapped from yt-dlp
exceptions.

Safety rules inside the fetcher:

- **Host allowlist.** Only `instagram.com`, `www.instagram.com`, `facebook.com`,
  `www.facebook.com`, `m.facebook.com` and `fb.watch` URLs are accepted. yt-dlp's
  generic extractor is disabled (`allowed_extractors`), so it can't be pointed at
  arbitrary URLs or internal hosts.
- **Limits.** Refuse durations over 10 minutes and files over 200 MB
  (`max_filesize`). Use a hard 3-minute timeout per job.
- **Job ids.** These are server-generated UUIDs. Paths are always built from the id,
  never from input.
- **Logging.** Never log cookie values or request headers.

Files are handed over through a named Docker volume, `fetch_tmp`, mounted at
`/fetch_tmp` in both containers. The fetcher writes and the api reads: it uploads the
video to Gemini and copies the cover and frames into `data/recipes/<id>/`. Then the
api calls `DELETE /jobs/:jobId`. As a backstop, the fetcher also deletes job folders
older than 1 hour on each request.

### Credentials

- **Two throwaway accounts**, one Instagram and one Facebook, never the user's own.
  Each has its own Netscape cookies file: `./fetcher_state/instagram.txt` and
  `./fetcher_state/facebook.txt` on the host (mode 600, gitignored). The fetcher picks
  the file by the URL's site. The folder is mounted only into the fetcher, read-write,
  so yt-dlp can save refreshed cookies back. The api never mounts it.
- The fetcher gets no `env_file: .env`. Its only environment variables are
  `FETCHER_TOKEN` and the cookies path. It never sees the Telegram, Gemini, Google or
  Harel secrets.
- The api needs `FETCHER_URL` (default `http://fetcher:5060`) and `FETCHER_TOKEN`.
  The fetcher has no `ports:` mapping, so it's reachable only on the compose network.
- **No tools on caption/video calls.** The Gemini completeness and extraction calls
  run with no `tools`/`functionDeclarations`. Captions and videos are untrusted input,
  and with no tools a prompt-injected caption has nothing to call. The raw caption is
  stored, but only ever shown to the agent as data inside `getRecipe` results.
- **Connecting and refreshing** is done from the dashboard Settings page (below), not
  by hand.
- If the cookies file is missing, the fetcher still tries anonymously.

### Settings page: Instagram and Facebook login

The user asked for this after the design was approved. There's a card per site on the
dashboard Settings page.

**What "login" means (my call).** The user logs in to the burner account in their own
browser, exports cookies with a "Get cookies.txt LOCALLY"-style extension, and pastes
the text or uploads the file into the card. Username/password login is not built.
yt-dlp's password login doesn't work for Instagram any more. Automating a password
login with a headless browser runs into Instagram/Facebook checkpoints and 2FA, and
gets new accounts flagged faster than anything else. Passwords are never stored.

**Each card shows:**
- Status: connected, expiring soon (<7 days) or not connected.
- Who it's logged in as: the `ds_user_id` cookie for Instagram, `c_user` for Facebook.
- When the key session cookie expires: `sessionid` for Instagram, `xs` for Facebook.
- The last import result from that site (time, ok or the error code).
- Buttons: "Upload / paste cookies", "Disconnect", and short how-to steps with a link
  to the extension.

**Flow.** The dashboard calls `/api/recipes/sessions...`, which Next rewrites to the
api. The api forwards to the fetcher. The api only passes cookies through and never
stores or logs them.

- Fetcher `GET /sessions` returns, per site, `{ connected, accountId, expiresAt,
  lastResult: { at, ok, error? } }` from the cookie file plus `/state/status.json`.
  The fetcher updates that file after every metadata/media call.
- Fetcher `PUT /sessions/:site { cookies }` validates the text: Netscape format, only
  that site's domains, the key cookie present. It writes the file (mode 600) and
  returns the new status. `DELETE /sessions/:site` removes the file.
- The api mirrors these routes: `GET /recipes/sessions`,
  `PUT /recipes/sessions/:site`, `DELETE /recipes/sessions/:site`. `:site` must be
  `instagram` or `facebook`. The body is limited to 100 KB.
- The bot's "צריך לחדש cookies" message also says "→ Settings בדשבורד".

### Docker and config

- New `fetcher` service in `docker-compose.yml`: build `packages/fetcher/Dockerfile`
  (python:3.12-slim plus apt `ffmpeg`), with volumes `./fetcher_state:/state` and
  `fetch_tmp:/fetch_tmp`, no ports, and `restart: unless-stopped`. Add a top-level
  `volumes: { fetch_tmp: {} }`.
- api service: add `fetch_tmp:/fetch_tmp`, `FETCHER_URL` and `FETCHER_TOKEN`, and
  `depends_on: fetcher`. The api Dockerfile stays unchanged.
- `deploy.sh`: add `fetcher` to the services list.
- `.env.example`: add `FETCHER_TOKEN` and `FETCHER_URL`. `.gitignore`: add
  `fetcher_state/`.
- Updating yt-dlp: Instagram breaks old versions every few weeks. To update, bump the
  pin and run `./deploy.sh fetcher`. Document this in `CLAUDE.md`.
- `npm run dev:fetcher` for local runs (a venv, like `dev:tts`). Locally the scratch
  folder is `./data/fetch_tmp`, shared via a `FETCH_TMP_DIR` env var in both.
- Update `CLAUDE.md` (architecture, endpoints, tables, tools, fetcher, cookies).

### Errors

Each failure has a Hebrew reply from the bot:

| Failure | What happens |
|---|---|
| Fetcher `login_required` / `rate_limited` | "אינסטגרם חוסם — צריך לחדש cookies" (or "פייסבוק…", from `site`) |
| Fetcher unreachable | "שירות ההורדה לא זמין" |
| `unsupported_url` | Not caught by the bot (its detection uses the same host list) |
| Video too long (>10 min) | Refuse, without downloading |
| Gemini file not ready after 2 min | Fail |
| Not a recipe | "לא נראה כמו מתכון" |
| Any other error | A short message. The run is logged in `task_runs` |

Temp files are always cleaned up in a `finally` block.

## Left to the builder

- Exact prompts, and the exact yt-dlp format selector and flags.
- Whether to edit the "⏳" message or send a new one.
- The exact frame timestamps, and whether to skip frames when the video wasn't
  downloaded. If it wasn't, there's only the cover.
- How to verify: no test framework exists. Verify by importing a real Instagram reel
  (with full caption), one without a caption, a Facebook reel, a non-recipe reel, and a
  duplicate, then searching via the agent ("מתכונים אסייתיים עם עוף"). Also check
  that the fetcher rejects a non-allowlisted URL, that it rejects a request without a
  token, and that the api container has no cookies file.
