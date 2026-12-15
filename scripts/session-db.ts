// The dev session's own database (never the live one).
//   tsx scripts/session-db.ts fresh           new DB with the schema only (default)
//   tsx scripts/session-db.ts seed <file>     fresh schema, then a seed: .sql (executed as is) or .ts/.js
//                                             (default export `(db) => void | Promise<void>`, db = better-sqlite3)
//   tsx scripts/session-db.ts path            print the path this worktree uses
// The DB is DB_PATH when set (the runner sets it for every dev session), else <worktree>/.sandbox/messages.db.
// A live snapshot is made by scripts/sandbox-db.sh --snapshot (inside the api container).
// Refuses any path inside the live data folder (LIVE_DATA_DIR, default ~/parent-ai/data).
import { existsSync, mkdirSync, realpathSync, rmSync, readFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The session DB path: DB_PATH if set, else <repo>/.sandbox/messages.db. */
export function sessionDbPath(env: NodeJS.ProcessEnv = process.env, repo = REPO_ROOT): string {
  return resolve(repo, env.DB_PATH || join('.sandbox', 'messages.db'));
}

export function liveDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.LIVE_DATA_DIR || join(homedir(), 'parent-ai', 'data'));
}

/** Resolve symlinks of the deepest existing parent, so a link into the live folder is caught too. */
function real(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  while (!existsSync(cur)) {
    const up = dirname(cur);
    if (up === cur) break;
    rest.unshift(cur.slice(up.length + (up.endsWith(sep) ? 0 : 1)));
    cur = up;
  }
  return join(existsSync(cur) ? realpathSync(cur) : cur, ...rest);
}

export function isInLiveDir(dbPath: string, liveDir: string): boolean {
  const p = real(dbPath);
  const l = real(liveDir);
  return p === l || p.startsWith(l.endsWith(sep) ? l : l + sep);
}

function removeDb(p: string): void {
  for (const f of [p, `${p}-wal`, `${p}-shm`]) rmSync(f, { force: true });
}

/** New DB with the schema only: the shared package creates and migrates every table on import (db.ts, hunts.ts…),
 *  exactly as the api does on startup. */
export async function freshDb(dbPath: string, liveDir = liveDataDir()) {
  if (isInLiveDir(dbPath, liveDir)) throw new Error(`refusing: ${dbPath} is in the live data folder ${liveDir}`);
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  removeDb(dbPath);
  process.env.DB_PATH = dbPath;
  const { db } = await import('../packages/shared/src/index.ts');
  chmodSync(dbPath, 0o600);
  return db;
}

export async function applySeed(db: { exec(sql: string): unknown }, file: string): Promise<void> {
  const ext = extname(file);
  if (ext === '.sql') {
    db.exec(readFileSync(file, 'utf8'));
    return;
  }
  if (!['.ts', '.js', '.mjs'].includes(ext)) throw new Error(`seed must be .sql, .ts or .js: ${file}`);
  const mod = await import(pathToFileURL(resolve(file)).href);
  if (typeof mod.default !== 'function') throw new Error(`seed ${file} has no default export function (db) => …`);
  await mod.default(db);
}

async function main(argv: string[]) {
  const [cmd = 'fresh', arg] = argv;
  const dbPath = sessionDbPath();
  if (cmd === 'path') {
    console.log(dbPath);
    return;
  }
  if (cmd !== 'fresh' && cmd !== 'seed') throw new Error(`unknown command ${cmd} (fresh | seed <file> | path)`);
  if (cmd === 'seed' && !arg) throw new Error('seed needs a file (.sql / .ts / .js)');
  const db = await freshDb(dbPath);
  if (cmd === 'seed') await applySeed(db, arg!);
  const tables = (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number }).n;
  db.close();
  console.log(`${cmd === 'seed' ? `seeded from ${arg}` : 'fresh schema'}: ${dbPath} (${tables} tables)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
