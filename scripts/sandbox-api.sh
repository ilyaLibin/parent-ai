#!/usr/bin/env bash
# Runs this worktree's api against .sandbox/messages.db on a random free port (never 3033).
# Needs `npm install` in the worktree. Prints the URL and writes the port to .sandbox/api.port.
# SANDBOX=1 turns off the api's background jobs (fridge warm-up, Harel keep-alive, hunt watcher),
# and Telegram / browser runner / fetcher are left unset, so nothing leaves the machine except Gemini calls.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
# Native modules (better-sqlite3) have no prebuilt binary for the host's Homebrew Node 25: use Node 20 like the
# containers. Install with the same Node: PATH=~/.nvm/versions/node/v20.20.0/bin:$PATH npm install
N20=$(ls -d "$HOME"/.nvm/versions/node/v20.* 2>/dev/null | tail -1 || true)
[ -n "$N20" ] && export PATH="$N20/bin:$PATH"
DB="$PWD/.sandbox/messages.db"
LIVE="$(cd "$HOME/parent-ai/data" 2>/dev/null && pwd -P || true)"
case "$(dirname "$DB")" in "$LIVE"*) [ -n "$LIVE" ] && { echo "refusing: $DB is in the live data folder"; exit 1; } ;; esac
[ -d .sandbox ] || { echo "no .sandbox/ — run scripts/sandbox-db.sh first"; exit 1; }
[ -d node_modules ] || { echo "no node_modules — run: PATH=$N20/bin:\$PATH npm install"; exit 1; }
PORT=${SANDBOX_PORT:-$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")}
case "$PORT" in 3000|3033|3034|3060|5050|5070) echo "refusing port $PORT (used by the live services)"; exit 1 ;; esac
echo "$PORT" > .sandbox/api.port
echo "sandbox api: http://127.0.0.1:$PORT  (DB $DB)"
exec env SANDBOX=1 DB_PATH="$DB" API_PORT="$PORT" API_HOST=127.0.0.1 \
  TELEGRAM_BOT_TOKEN= TELEGRAM_CHAT_ID= BROWSER_RUNNER_URL= BROWSER_RUNNER_TOKEN= \
  FETCHER_URL=http://127.0.0.1:9 FETCHER_TOKEN= TTS_URL=http://127.0.0.1:9 \
  node_modules/.bin/tsx packages/api/src/index.ts
