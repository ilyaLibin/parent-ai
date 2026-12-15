#!/usr/bin/env bash
# This dev session's own database. Default: a fresh DB with the schema only.
#   scripts/sandbox-db.sh                         fresh schema (same as --fresh / --empty)
#   scripts/sandbox-db.sh --seed FILE             fresh schema + a seed (.sql, or .ts/.js exporting (db) => …;
#                                                 example: scripts/seeds/example.sql)
#   scripts/sandbox-db.sh --snapshot              copy of the live DB (online backup inside the api container)
#   scripts/sandbox-db.sh --snapshot --no-gemini  same, without the Gemini key
# The DB is $DB_PATH when set (the runner sets it for every dev session to <worktree>/.sandbox/messages.db),
# else .sandbox/messages.db in this worktree. Paths inside the live data folder are refused.
# The snapshot only reads the live DB (readonly connection, SQLite backup API, inside the container) and is
# scrubbed so it can't act on the outside world: every integration row and token (Google, Kavanu, Harel,
# Gmail…) is deleted except the Gemini key, and all cron tasks are disabled.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
N20=$(ls -d "$HOME"/.nvm/versions/node/v20.* 2>/dev/null | tail -1 || true)
[ -n "$N20" ] && export PATH="$N20/bin:$PATH"
CONTAINER=${SANDBOX_API_CONTAINER:-parent-ai-api-1}
MODE=${1:---fresh}
TSX=node_modules/.bin/tsx
need_modules() { [ -x "$TSX" ] || { echo "no node_modules — run: PATH=$N20/bin:\$PATH npm install"; exit 1; }; }

case "$MODE" in
  --fresh|--empty) need_modules; exec "$TSX" scripts/session-db.ts fresh ;;
  --seed) need_modules; [ -n "${2:-}" ] || { echo "--seed needs a file"; exit 1; }; exec "$TSX" scripts/session-db.ts seed "$2" ;;
  --snapshot) ;;
  *) echo "unknown option $MODE (--fresh | --seed FILE | --snapshot [--no-gemini])"; exit 1 ;;
esac

need_modules
DB=$("$TSX" scripts/session-db.ts path)
LIVE="$(cd "${LIVE_DATA_DIR:-$HOME/parent-ai/data}" 2>/dev/null && pwd -P || true)"
DBDIR="$(mkdir -p "$(dirname "$DB")" && cd "$(dirname "$DB")" && pwd -P)"
case "$DBDIR/" in "$LIVE"/*) [ -n "$LIVE" ] && { echo "refusing: $DB is in the live data folder"; exit 1; } ;; esac
chmod 700 "$DBDIR" 2>/dev/null || true
KEEP_GEMINI=1
[ "${2:-}" = "--no-gemini" ] && KEEP_GEMINI=0

TMP="/tmp/sandbox-$(date +%s)-$$.db"
docker exec -i -e TMP="$TMP" -e KEEP_GEMINI="$KEEP_GEMINI" "$CONTAINER" node - <<'JS'
const Database = require('/app/packages/shared/node_modules/better-sqlite3');
(async () => {
  const live = new Database(process.env.DB_PATH || '/app/data/messages.db', { readonly: true, fileMustExist: true });
  await live.backup(process.env.TMP);
  live.close();
  const db = new Database(process.env.TMP);
  const keep = process.env.KEEP_GEMINI === '1';
  db.exec(`
    DELETE FROM integration_tokens;
    DELETE FROM integrations ${keep ? "WHERE type <> 'gemini'" : ''};
    UPDATE cron_jobs SET enabled = 0;
  `);
  db.pragma('journal_mode = DELETE');
  db.exec('VACUUM');
  db.close();
  console.log(`snapshot ok (gemini key ${keep ? 'kept' : 'removed'})`);
})().catch((e) => { console.error(e); process.exit(1); });
JS
rm -f "$DB" "$DB-wal" "$DB-shm"
docker cp "$CONTAINER:$TMP" "$DB" >/dev/null
docker exec "$CONTAINER" rm -f "$TMP"
chmod 600 "$DB"
echo "$DB ($(du -h "$DB" | cut -f1)) — start an api on it with scripts/sandbox-api.sh"
