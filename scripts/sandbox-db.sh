#!/usr/bin/env bash
# A private copy of the live DB for a dev session: .sandbox/messages.db in this worktree.
#   scripts/sandbox-db.sh              online snapshot (SQLite backup API, run inside the api container)
#   scripts/sandbox-db.sh --no-gemini  same, without the Gemini key
#   scripts/sandbox-db.sh --empty      no copy: the api creates an empty schema on first start
# The live DB is only read (readonly connection, inside the container — never sqlite3 from the host).
# The copy is scrubbed so it can't act on the outside world: every integration row and token
# (Google, Kavanu, Harel, Gmail…) is deleted except the Gemini key, and all cron tasks are disabled.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
CONTAINER=${SANDBOX_API_CONTAINER:-parent-ai-api-1}
MODE=${1:-snapshot}
mkdir -p .sandbox && chmod 700 .sandbox
rm -f .sandbox/messages.db .sandbox/messages.db-wal .sandbox/messages.db-shm

if [ "$MODE" = "--empty" ]; then
  echo "empty sandbox: .sandbox/messages.db will be created by scripts/sandbox-api.sh"
  exit 0
fi
KEEP_GEMINI=1
[ "$MODE" = "--no-gemini" ] && KEEP_GEMINI=0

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
docker cp "$CONTAINER:$TMP" .sandbox/messages.db >/dev/null
docker exec "$CONTAINER" rm -f "$TMP"
chmod 600 .sandbox/messages.db
echo ".sandbox/messages.db ($(du -h .sandbox/messages.db | cut -f1)) — start an api on it with scripts/sandbox-api.sh"
