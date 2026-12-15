// node --import tsx --test scripts/*.test.ts (Node 20: better-sqlite3)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { REPO_ROOT, isInLiveDir, sessionDbPath } from './session-db.ts';

const TSX = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const tmp = () => mkdtempSync(join(tmpdir(), 'sdb-'));

function cli(args: string[], env: Record<string, string>) {
  return spawnSync(TSX, [join(REPO_ROOT, 'scripts', 'session-db.ts'), ...args], {
    env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60_000,
  });
}

const tables = (db: string) => new Database(db, { readonly: true })
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r: any) => r.name as string);

test('sessionDbPath: DB_PATH when set, else <worktree>/.sandbox/messages.db', () => {
  assert.equal(sessionDbPath({}, '/w'), '/w/.sandbox/messages.db');
  assert.equal(sessionDbPath({ DB_PATH: '/x/s.db' }, '/w'), '/x/s.db');
  assert.equal(sessionDbPath({ DB_PATH: 'rel/s.db' }, '/w'), '/w/rel/s.db');
});

test('isInLiveDir: the live folder, files below it and symlinks into it', () => {
  const d = tmp();
  const live = join(d, 'data');
  mkdirSync(live);
  symlinkSync(live, join(d, 'link'));
  assert.ok(isInLiveDir(join(live, 'messages.db'), live));
  assert.ok(isInLiveDir(join(live, 'sub', 'new', 'x.db'), live));
  assert.ok(isInLiveDir(join(d, 'link', 'messages.db'), live));
  assert.ok(!isInLiveDir(join(d, 'data2', 'messages.db'), live));
  assert.ok(!isInLiveDir(join(d, 'wt', '.sandbox', 'messages.db'), live));
});

test('fresh: schema only, no rows, mode 600; a second run starts over', () => {
  const d = tmp();
  const db = join(d, 'wt', '.sandbox', 'messages.db');
  const r = cli(['fresh'], { DB_PATH: db, LIVE_DATA_DIR: join(d, 'live') });
  assert.equal(r.status, 0, r.stderr);
  const t = tables(db);
  for (const name of ['groups', 'messages', 'cron_jobs', 'knowledge', 'task_runs', 'recipes', 'collections', 'hunts']) assert.ok(t.includes(name), name);
  const conn = new Database(db);
  assert.equal((conn.prepare('SELECT COUNT(*) n FROM messages').get() as any).n, 0);
  assert.equal((conn.prepare('SELECT COUNT(*) n FROM integrations').get() as any).n, 0);
  conn.prepare("INSERT INTO knowledge (name, content, created_at, updated_at) VALUES ('x', 'y', 0, 0)").run();
  conn.close();
  assert.equal(statSync(db).mode & 0o777, 0o600);
  assert.equal(cli(['fresh'], { DB_PATH: db, LIVE_DATA_DIR: join(d, 'live') }).status, 0);
  // only the rows the schema code itself creates (placeholder tasks…), not ours
  assert.equal((new Database(db).prepare("SELECT COUNT(*) n FROM knowledge WHERE name = 'x'").get() as any).n, 0);
});

test('seed: the example .sql seed and a .ts seed', () => {
  const d = tmp();
  const db = join(d, 's.db');
  const r = cli(['seed', join(REPO_ROOT, 'scripts', 'seeds', 'example.sql')], { DB_PATH: db, LIVE_DATA_DIR: join(d, 'live') });
  assert.equal(r.status, 0, r.stderr);
  const c = new Database(db, { readonly: true });
  assert.equal((c.prepare('SELECT COUNT(*) n FROM messages').get() as any).n, 3);
  assert.equal((c.prepare('SELECT tracked FROM groups').get() as any).tracked, 1);
  const newest = (c.prepare('SELECT MAX(timestamp) t FROM messages').get() as any).t;
  assert.ok(Math.abs(Date.now() - newest) < 24 * 3600_000, 'message timestamps are ms, within the last day');
  assert.equal((c.prepare('SELECT enabled FROM cron_jobs').get() as any).enabled, 0);
  c.close();

  const seed = join(d, 'seed.ts');
  writeFileSync(seed, "export default (db: any) => { db.prepare(\"INSERT INTO knowledge (name, content, created_at, updated_at) VALUES ('from-ts', 'ok', 1, 1)\").run(); };\n");
  const db2 = join(d, 's2.db');
  assert.equal(cli(['seed', seed], { DB_PATH: db2, LIVE_DATA_DIR: join(d, 'live') }).status, 0);
  assert.equal((new Database(db2, { readonly: true }).prepare("SELECT content FROM knowledge WHERE name = 'from-ts'").get() as any).content, 'ok');

  const bad = cli(['seed', join(d, 'seed.txt')], { DB_PATH: join(d, 's3.db'), LIVE_DATA_DIR: join(d, 'live') });
  assert.notEqual(bad.status, 0);
});

test('refuses a DB inside the live data folder and leaves it untouched', () => {
  const d = tmp();
  const live = join(d, 'live');
  mkdirSync(live);
  const liveDb = join(live, 'messages.db');
  writeFileSync(liveDb, 'LIVE');
  for (const p of [liveDb, join(live, 'other.db')]) {
    const r = cli(['fresh'], { DB_PATH: p, LIVE_DATA_DIR: live });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /refusing/);
  }
  assert.equal(execFileSync('cat', [liveDb], { encoding: 'utf8' }), 'LIVE');
  assert.ok(!existsSync(join(live, 'other.db')));
});

test('sandbox-db.sh: default is a fresh schema at DB_PATH; sandbox-api.sh refuses the live folder', () => {
  const d = tmp();
  const db = join(d, 'own.db');
  const r = spawnSync('bash', [join(REPO_ROOT, 'scripts', 'sandbox-db.sh')], {
    cwd: REPO_ROOT, env: { ...process.env, DB_PATH: db, LIVE_DATA_DIR: join(d, 'live') }, encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(tables(db).includes('messages'));
  const live = join(d, 'live');
  mkdirSync(live);
  const a = spawnSync('bash', [join(REPO_ROOT, 'scripts', 'sandbox-api.sh')], {
    cwd: REPO_ROOT, env: { ...process.env, DB_PATH: join(live, 'messages.db'), LIVE_DATA_DIR: live }, encoding: 'utf8', timeout: 60_000,
  });
  assert.notEqual(a.status, 0);
  assert.match(a.stdout + a.stderr, /refusing/);
  assert.ok(!existsSync(join(live, 'messages.db')));
});
