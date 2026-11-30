# Pending reels + calendar/tasks tools — design (approved 2026-11-30)

Two independent changes on branch `pending-reels-and-calendar` (from `instagram-relogin`),
one group of commits each.

## 1. Reels that fail on a dead login wait and finish later

**Why:** today a reel that fails because the burner login expired is lost unless an automatic
re-login happens to be running (and then only in the bot's memory). The user fixes the login
later — often by pasting cookies — and wants those reels saved without re-sharing them.

- Session errors = `login_required`, `checkpoint`, `relogin_started`. On one of these,
  `POST /recipes/import` upserts a row in `recipe_pending` (url, force, chat_id, site,
  error, created_at, tried_at) and answers with `pending: true`. Any other outcome for that
  url (success, or a non-session error) deletes the row.
- The import body gains optional `chatId` (the bot passes the chat; default none → owner chat).
- Fetcher `GET /sessions` gains `savedAt` per site = mtime of the cookies file (seconds), so a
  cookie paste and a successful automatic login both count as "connection back".
- `GET /recipes/pending` lists waiting reels, each with `ready` = its site's `savedAt` is newer
  than its `tried_at`. A reel that fails again waits for the next new cookies — no retry loop.
- Bot: while reels wait, every 60 s it fetches the ready ones and runs the normal `saveReel`
  (same card). The re-login watcher no longer keeps its own retry list; on success it just
  triggers the same check. One retry path.
- Bot failure message adds "נשמר בהמתנה — אשלים כשהחיבור יחזור" when `pending`.
- Settings (Instagram/Facebook card) shows "N reels waiting".

## 2. Bot manages calendar and tasks

The Google token already has `calendar.events` and `tasks` scopes — no reconnect.

- New calendar tools: `updateCalendarEvent` (title, description, location, start/end, all-day,
  color, recurrence) and `deleteCalendarEvent`. Both take `scope: "occurrence" | "series"`
  for repeating events; `getCalendarEvents` now returns `recurring` and `seriesId`.
- New task tools: `updateTask` (title, notes, due or clear due, completed), `deleteTask`,
  `listTaskLists`; every task tool takes optional `taskListId` (default: configured list).
- **Deletes need confirmation (user's call):** `deleteCalendarEvent` / `deleteTask` only
  return a proposal with a summary; `confirmDeletion` executes it, and refuses a proposal made
  in the same agent run — same guard as the barber booking, so the user must reply first.
  Proposals expire after 15 min. Edits apply immediately.

## Left to the builder
Exact tool descriptions, file layout (`agents/google.tools.ts`, a small reusable proposal
store), polling details.
