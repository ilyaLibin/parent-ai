#!/usr/bin/env bash
# Runs this worktree's api against the session's own DB ($DB_PATH, else .sandbox/messages.db) on a random
# free port (never 3033). No DB yet → a fresh one with the schema only (scripts/sandbox-db.sh for a seed/snapshot).
# Needs `npm install` in the worktree. Prints the URL and writes the port to .sandbox/api.port.
# SANDBOX=1 turns off the api's background jobs (fridge warm-up, Harel keep-alive, hunt watcher),
# and Telegram / browser runner / fetcher are left unset, so nothing leaves the machine except Gemini calls.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
# Native modules (better-sqlite3) have no prebuilt binary for the host's Homebrew Node 25: use Node 20 like the
# containers. Install with the same Node: PATH=~/.nvm/versions/node/v20.20.0/bin:$PATH npm install
N20=$(ls -d "$HOME"/.nvm/versions/node/v20.* 2>/dev/null | tail -1 || true)
[ -n "$N20" ] && export PATH="$N20/bin:$PATH"
[ -d node_modules ] || { echo "no node_modules — run: PATH=$N20/bin:\$PATH npm install"; exit 1; }
DB=$(node_modules/.bin/tsx scripts/session-db.ts path)
LIVE="$(cd "${LIVE_DATA_DIR:-$HOME/parent-ai/data}" 2>/dev/null && pwd -P || true)"
DBDIR="$(mkdir -p "$(dirname "$DB")" && cd "$(dirname "$DB")" && pwd -P)"
case "$DBDIR/" in "$LIVE"/*) [ -n "$LIVE" ] && { echo "refusing: $DB is in the live data folder"; exit 1; } ;; esac
[ -f "$DB" ] || DB_PATH="$DB" node_modules/.bin/tsx scripts/session-db.ts fresh
mkdir -p .sandbox && chmod 700 .sandbox
PORT=${SANDBOX_PORT:-$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")}
case "$PORT" in 3000|3033|3034|3060|5050|5070) echo "refusing port $PORT (used by the live services)"; exit 1 ;; esac
echo "$PORT" > .sandbox/api.port
echo "sandbox api: http://127.0.0.1:$PORT  (DB $DB)"
exec env SANDBOX=1 DB_PATH="$DB" API_PORT="$PORT" API_HOST=127.0.0.1 \
  TELEGRAM_BOT_TOKEN= TELEGRAM_CHAT_ID= BROWSER_RUNNER_URL= BROWSER_RUNNER_TOKEN= \
  FETCHER_URL=http://127.0.0.1:9 FETCHER_TOKEN= TTS_URL=http://127.0.0.1:9 \
  node_modules/.bin/tsx packages/api/src/index.ts
