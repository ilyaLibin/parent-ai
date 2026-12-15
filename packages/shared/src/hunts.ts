import { db } from './db.js';

// Hunts: long-running searches for something to buy (a lumber-yard business, …). Each run is a
// Claude Code browser task on the host runner that reads and rewrites the hunt's "skill" —
// a markdown playbook of which sites work, which queries and filters to use, what to reject.
// Every skill version, run report and listing seen is kept so the history can be queried.

db.exec(`
  CREATE TABLE IF NOT EXISTS hunts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    brief TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',      -- active | found | stopped | expired
    cron_job_id INTEGER,
    interval_days INTEGER NOT NULL DEFAULT 7,
    ends_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS hunt_skill_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hunt_id INTEGER NOT NULL,
    version INTEGER NOT NULL,
    content TEXT NOT NULL,
    source TEXT NOT NULL,                       -- seed | run | owner
    run_id INTEGER,
    changes_json TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (hunt_id, version)
  );
  CREATE TABLE IF NOT EXISTS hunt_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hunt_id INTEGER NOT NULL,
    trigger TEXT NOT NULL,                      -- cron | manual | catch-up
    status TEXT NOT NULL,                       -- running | done | failed | skipped
    runner_task_id INTEGER,
    skill_version_in INTEGER,
    skill_version_out INTEGER,
    feedback_ids_json TEXT,
    report_json TEXT,
    raw_text TEXT,
    error TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_hunt_runs_hunt ON hunt_runs(hunt_id, started_at);
  CREATE TABLE IF NOT EXISTS hunt_listings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hunt_id INTEGER NOT NULL,
    url TEXT NOT NULL,
    site TEXT,
    title TEXT,
    price TEXT,
    location TEXT,
    verdict TEXT NOT NULL,                      -- match | maybe | rejected
    reason TEXT,
    first_run_id INTEGER NOT NULL,
    last_run_id INTEGER NOT NULL,
    alerted_at INTEGER,
    details TEXT,
    UNIQUE (hunt_id, url)
  );
  CREATE TABLE IF NOT EXISTS hunt_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hunt_id INTEGER NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    applied_run_id INTEGER
  );
  CREATE TABLE IF NOT EXISTS hunt_messages (
    message_id INTEGER PRIMARY KEY,
    hunt_id INTEGER NOT NULL,
    run_id INTEGER
  );
`);

// Migrate: hunts.kind — 'listings' (things for sale, judged match/maybe/rejected) or 'price'
// (a price tracker, e.g. flights: offers with a comparable total, kept as price history).
if (!(db.pragma('table_info(hunts)') as { name: string }[]).some((c) => c.name === 'kind')) {
  db.exec("ALTER TABLE hunts ADD COLUMN kind TEXT NOT NULL DEFAULT 'listings'");
}

// Migrate: hunts.last_digest_at — when the last scheduled digest went to Telegram. Hunts that run
// more often than weekly (daily price trackers) send their digest only once a week.
if (!(db.pragma('table_info(hunts)') as { name: string }[]).some((c) => c.name === 'last_digest_at')) {
  db.exec('ALTER TABLE hunts ADD COLUMN last_digest_at INTEGER');
}

// Price history of 'price' hunts: every comparable offer each run found.
db.exec(`
  CREATE TABLE IF NOT EXISTS hunt_prices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hunt_id INTEGER NOT NULL,
    run_id INTEGER NOT NULL,
    option_key TEXT NOT NULL,
    label TEXT,
    airline TEXT,
    route TEXT,
    stops INTEGER,
    depart_date TEXT,
    return_date TEXT,
    total REAL NOT NULL,
    currency TEXT NOT NULL DEFAULT 'ILS',
    complete INTEGER NOT NULL DEFAULT 1,
    url TEXT,
    source TEXT,
    note TEXT,
    seen_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_hunt_prices_hunt ON hunt_prices(hunt_id, run_id);
`);

// Migrate: hunt_listings.details (facts the brief asks for: turnover, what's included, broker…)
if (!(db.pragma('table_info(hunt_listings)') as { name: string }[]).some((c) => c.name === 'details')) {
  db.exec('ALTER TABLE hunt_listings ADD COLUMN details TEXT');
}

export const HUNT_STATUSES = ['active', 'found', 'stopped', 'expired'] as const;
export type HuntStatus = (typeof HUNT_STATUSES)[number];
export type HuntRunStatus = 'running' | 'done' | 'failed' | 'skipped';
export type ListingVerdict = 'match' | 'maybe' | 'rejected';
export type HuntKind = 'listings' | 'price';

export interface Hunt {
  id: number;
  slug: string;
  name: string;
  brief: string;
  status: HuntStatus;
  kind: HuntKind;
  cronJobId: number | null;
  intervalDays: number;
  endsAt: number | null;
  /** When the last scheduled digest was sent (only hunts running more often than weekly use it). */
  lastDigestAt: number | null;
  skillVersion: number;
  createdAt: number;
  updatedAt: number;
}

export interface HuntSkillVersion {
  version: number;
  content: string;
  source: 'seed' | 'run' | 'owner';
  runId: number | null;
  changes: string[];
  createdAt: number;
}

export interface HuntRun {
  id: number;
  huntId: number;
  trigger: string;
  status: HuntRunStatus;
  runnerTaskId: number | null;
  skillVersionIn: number | null;
  skillVersionOut: number | null;
  feedbackIds: number[];
  report: unknown;
  rawText: string | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface HuntListing {
  id: number;
  url: string;
  site: string | null;
  title: string | null;
  price: string | null;
  location: string | null;
  verdict: ListingVerdict;
  reason: string | null;
  details: string | null;
  firstRunId: number;
  lastRunId: number;
  alertedAt: number | null;
}

export interface HuntFeedback {
  id: number;
  text: string;
  createdAt: number;
  appliedRunId: number | null;
}

interface HuntRow {
  id: number; slug: string; name: string; brief: string; status: HuntStatus; kind: string | null; cron_job_id: number | null;
  interval_days: number; ends_at: number | null; last_digest_at: number | null; created_at: number; updated_at: number; skill_version: number | null;
}

const HUNT_SELECT = `SELECT h.*, (SELECT MAX(version) FROM hunt_skill_versions v WHERE v.hunt_id = h.id) AS skill_version FROM hunts h`;

function toHunt(r: HuntRow): Hunt {
  return {
    id: r.id, slug: r.slug, name: r.name, brief: r.brief, status: r.status, kind: r.kind === 'price' ? 'price' : 'listings', cronJobId: r.cron_job_id,
    intervalDays: r.interval_days, endsAt: r.ends_at, lastDigestAt: r.last_digest_at ?? null, skillVersion: r.skill_version ?? 0,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function createHunt(h: {
  slug: string; name: string; brief: string; skill: string; kind?: HuntKind; intervalDays?: number; endsAt?: number | null; now?: number;
}): Hunt {
  const now = h.now ?? Date.now();
  const id = db.transaction(() => {
    const r = db.prepare(`INSERT INTO hunts (slug, name, brief, status, kind, interval_days, ends_at, created_at, updated_at)
      VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?)`).run(h.slug, h.name, h.brief, h.kind ?? 'listings', h.intervalDays ?? 7, h.endsAt ?? null, now, now);
    const huntId = Number(r.lastInsertRowid);
    db.prepare(`INSERT INTO hunt_skill_versions (hunt_id, version, content, source, created_at) VALUES (?, 1, ?, 'seed', ?)`)
      .run(huntId, h.skill, now);
    return huntId;
  })();
  return getHunt(id)!;
}

export function getHunt(id: number): Hunt | undefined {
  const r = db.prepare(`${HUNT_SELECT} WHERE h.id = ?`).get(id) as HuntRow | undefined;
  return r ? toHunt(r) : undefined;
}

export function getHuntBySlug(slug: string): Hunt | undefined {
  const r = db.prepare(`${HUNT_SELECT} WHERE h.slug = ?`).get(slug) as HuntRow | undefined;
  return r ? toHunt(r) : undefined;
}

export function listHunts(): Hunt[] {
  return (db.prepare(`${HUNT_SELECT} ORDER BY h.id`).all() as HuntRow[]).map(toHunt);
}

export function updateHunt(id: number, patch: Partial<{ name: string; brief: string; status: HuntStatus; cronJobId: number | null; intervalDays: number; endsAt: number | null; lastDigestAt: number | null }>): Hunt | undefined {
  const cols: Record<string, string> = { name: 'name', brief: 'brief', status: 'status', cronJobId: 'cron_job_id', intervalDays: 'interval_days', endsAt: 'ends_at', lastDigestAt: 'last_digest_at' };
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, col] of Object.entries(cols)) {
    if (k in patch) {
      sets.push(`${col} = ?`);
      vals.push((patch as Record<string, unknown>)[k] ?? null);
    }
  }
  if (sets.length) db.prepare(`UPDATE hunts SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...vals, Date.now(), id);
  return getHunt(id);
}

// --- skill ---

interface SkillRow { version: number; content: string; source: HuntSkillVersion['source']; run_id: number | null; changes_json: string | null; created_at: number }

function toSkill(r: SkillRow): HuntSkillVersion {
  return { version: r.version, content: r.content, source: r.source, runId: r.run_id, changes: parseJson(r.changes_json, []), createdAt: r.created_at };
}

/** The newest version, or a given one. */
export function getHuntSkill(huntId: number, version?: number): HuntSkillVersion | undefined {
  const r = (version
    ? db.prepare('SELECT * FROM hunt_skill_versions WHERE hunt_id = ? AND version = ?').get(huntId, version)
    : db.prepare('SELECT * FROM hunt_skill_versions WHERE hunt_id = ? ORDER BY version DESC LIMIT 1').get(huntId)) as SkillRow | undefined;
  return r ? toSkill(r) : undefined;
}

export function listHuntSkillVersions(huntId: number): Omit<HuntSkillVersion, 'content'>[] {
  return (db.prepare('SELECT * FROM hunt_skill_versions WHERE hunt_id = ? ORDER BY version DESC').all(huntId) as SkillRow[])
    .map((r) => { const { content: _c, ...rest } = toSkill(r); return rest; });
}

/** Saves a new version (unless the content is unchanged) and returns its number. */
export function saveHuntSkill(huntId: number, content: string, source: 'run' | 'owner', opts: { runId?: number; changes?: string[] } = {}): number {
  return db.transaction(() => {
    const cur = getHuntSkill(huntId);
    if (cur && cur.content === content) return cur.version;
    const version = (cur?.version ?? 0) + 1;
    db.prepare(`INSERT INTO hunt_skill_versions (hunt_id, version, content, source, run_id, changes_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(huntId, version, content, source, opts.runId ?? null, JSON.stringify(opts.changes ?? []), Date.now());
    return version;
  })();
}

// --- runs ---

interface RunRow {
  id: number; hunt_id: number; trigger: string; status: HuntRunStatus; runner_task_id: number | null;
  skill_version_in: number | null; skill_version_out: number | null; feedback_ids_json: string | null;
  report_json: string | null; raw_text: string | null; error: string | null; started_at: number; finished_at: number | null;
}

function toRun(r: RunRow): HuntRun {
  return {
    id: r.id, huntId: r.hunt_id, trigger: r.trigger, status: r.status, runnerTaskId: r.runner_task_id,
    skillVersionIn: r.skill_version_in, skillVersionOut: r.skill_version_out, feedbackIds: parseJson(r.feedback_ids_json, []),
    report: parseJson(r.report_json, null), rawText: r.raw_text, error: r.error, startedAt: r.started_at, finishedAt: r.finished_at,
  };
}

export function createHuntRun(r: { huntId: number; trigger: string; status: HuntRunStatus; skillVersionIn?: number | null; feedbackIds?: number[]; error?: string | null; now?: number }): HuntRun {
  const now = r.now ?? Date.now();
  const finished = r.status === 'running' ? null : now;
  const res = db.prepare(`INSERT INTO hunt_runs (hunt_id, trigger, status, skill_version_in, feedback_ids_json, error, started_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(r.huntId, r.trigger, r.status, r.skillVersionIn ?? null, JSON.stringify(r.feedbackIds ?? []), r.error ?? null, now, finished);
  return getHuntRun(Number(res.lastInsertRowid))!;
}

export function getHuntRun(id: number): HuntRun | undefined {
  const r = db.prepare('SELECT * FROM hunt_runs WHERE id = ?').get(id) as RunRow | undefined;
  return r ? toRun(r) : undefined;
}

export function listHuntRuns(huntId: number, limit = 20): HuntRun[] {
  return (db.prepare('SELECT * FROM hunt_runs WHERE hunt_id = ? ORDER BY started_at DESC, id DESC LIMIT ?').all(huntId, limit) as RunRow[]).map(toRun);
}

export function runningHuntRuns(): HuntRun[] {
  return (db.prepare("SELECT * FROM hunt_runs WHERE status = 'running' ORDER BY id").all() as RunRow[]).map(toRun);
}

export function updateHuntRun(id: number, patch: Partial<{ status: HuntRunStatus; runnerTaskId: number; skillVersionOut: number; report: unknown; rawText: string; error: string | null; finishedAt: number }>): HuntRun | undefined {
  const cols: Record<string, string> = {
    status: 'status', runnerTaskId: 'runner_task_id', skillVersionOut: 'skill_version_out', report: 'report_json',
    rawText: 'raw_text', error: 'error', finishedAt: 'finished_at',
  };
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, col] of Object.entries(cols)) {
    if (k in patch) {
      sets.push(`${col} = ?`);
      const v = (patch as Record<string, unknown>)[k];
      vals.push(k === 'report' ? JSON.stringify(v ?? null) : v ?? null);
    }
  }
  if (sets.length) db.prepare(`UPDATE hunt_runs SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  return getHuntRun(id);
}

// --- listings ---

interface ListingRow {
  id: number; url: string; site: string | null; title: string | null; price: string | null; location: string | null;
  verdict: ListingVerdict; reason: string | null; details: string | null; first_run_id: number; last_run_id: number; alerted_at: number | null;
}

function toListing(r: ListingRow): HuntListing {
  return {
    id: r.id, url: r.url, site: r.site, title: r.title, price: r.price, location: r.location, verdict: r.verdict,
    reason: r.reason, details: r.details ?? null, firstRunId: r.first_run_id, lastRunId: r.last_run_id, alertedAt: r.alerted_at,
  };
}

/** Insert or refresh a listing; returns it and whether it was new to this hunt. */
export function upsertHuntListing(huntId: number, runId: number, l: { url: string; site?: string | null; title?: string | null; price?: string | null; location?: string | null; verdict: ListingVerdict; reason?: string | null; details?: string | null }): { listing: HuntListing; isNew: boolean } {
  const existing = db.prepare('SELECT * FROM hunt_listings WHERE hunt_id = ? AND url = ?').get(huntId, l.url) as ListingRow | undefined;
  if (existing) {
    db.prepare(`UPDATE hunt_listings SET site = COALESCE(?, site), title = COALESCE(?, title), price = COALESCE(?, price),
      location = COALESCE(?, location), verdict = ?, reason = COALESCE(?, reason), details = COALESCE(?, details), last_run_id = ? WHERE id = ?`)
      .run(l.site ?? null, l.title ?? null, l.price ?? null, l.location ?? null, l.verdict, l.reason ?? null, l.details ?? null, runId, existing.id);
    return { listing: toListing(db.prepare('SELECT * FROM hunt_listings WHERE id = ?').get(existing.id) as ListingRow), isNew: false };
  }
  const r = db.prepare(`INSERT INTO hunt_listings (hunt_id, url, site, title, price, location, verdict, reason, details, first_run_id, last_run_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(huntId, l.url, l.site ?? null, l.title ?? null, l.price ?? null, l.location ?? null, l.verdict, l.reason ?? null, l.details ?? null, runId, runId);
  return { listing: toListing(db.prepare('SELECT * FROM hunt_listings WHERE id = ?').get(Number(r.lastInsertRowid)) as ListingRow), isNew: true };
}

export function markHuntListingAlerted(id: number): void {
  db.prepare('UPDATE hunt_listings SET alerted_at = ? WHERE id = ?').run(Date.now(), id);
}

export function listHuntListings(huntId: number, opts: { verdict?: ListingVerdict; limit?: number } = {}): HuntListing[] {
  const rows = opts.verdict
    ? db.prepare('SELECT * FROM hunt_listings WHERE hunt_id = ? AND verdict = ? ORDER BY last_run_id DESC, id DESC LIMIT ?').all(huntId, opts.verdict, opts.limit ?? 200)
    : db.prepare('SELECT * FROM hunt_listings WHERE hunt_id = ? ORDER BY last_run_id DESC, id DESC LIMIT ?').all(huntId, opts.limit ?? 200);
  return (rows as ListingRow[]).map(toListing);
}

// --- owner feedback ---

export function addHuntFeedback(huntId: number, text: string): HuntFeedback {
  const r = db.prepare('INSERT INTO hunt_feedback (hunt_id, text, created_at) VALUES (?, ?, ?)').run(huntId, text, Date.now());
  return { id: Number(r.lastInsertRowid), text, createdAt: Date.now(), appliedRunId: null };
}

export function pendingHuntFeedback(huntId: number): HuntFeedback[] {
  return (db.prepare('SELECT * FROM hunt_feedback WHERE hunt_id = ? AND applied_run_id IS NULL ORDER BY id').all(huntId) as { id: number; text: string; created_at: number; applied_run_id: number | null }[])
    .map((r) => ({ id: r.id, text: r.text, createdAt: r.created_at, appliedRunId: r.applied_run_id }));
}

export function listHuntFeedback(huntId: number, limit = 50): HuntFeedback[] {
  return (db.prepare('SELECT * FROM hunt_feedback WHERE hunt_id = ? ORDER BY id DESC LIMIT ?').all(huntId, limit) as { id: number; text: string; created_at: number; applied_run_id: number | null }[])
    .map((r) => ({ id: r.id, text: r.text, createdAt: r.created_at, appliedRunId: r.applied_run_id }));
}

export function markHuntFeedbackApplied(ids: number[], runId: number): void {
  const stmt = db.prepare('UPDATE hunt_feedback SET applied_run_id = ? WHERE id = ? AND applied_run_id IS NULL');
  for (const id of ids) stmt.run(runId, id);
}

// --- Telegram messages a reply can point at ---

export function addHuntMessage(messageId: number, huntId: number, runId: number | null): void {
  db.prepare('INSERT OR REPLACE INTO hunt_messages (message_id, hunt_id, run_id) VALUES (?, ?, ?)').run(messageId, huntId, runId);
}

export function huntByMessage(messageId: number): { huntId: number; runId: number | null } | undefined {
  const r = db.prepare('SELECT hunt_id, run_id FROM hunt_messages WHERE message_id = ?').get(messageId) as { hunt_id: number; run_id: number | null } | undefined;
  return r ? { huntId: r.hunt_id, runId: r.run_id } : undefined;
}

// --- _meta flags (seed once) ---

export function getMetaFlag(key: string): string | undefined {
  return (db.prepare('SELECT value FROM _meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}

export function setMetaFlag(key: string, value: string): void {
  db.prepare('INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)').run(key, value);
}

// --- price history ('price' hunts) ---

export interface HuntPrice {
  id: number;
  runId: number;
  optionKey: string;
  label: string | null;
  airline: string | null;
  route: string | null;
  stops: number | null;
  departDate: string | null;
  returnDate: string | null;
  /** Total for the whole party, in `currency` (ILS), everything the brief requires included when `complete`. */
  total: number;
  currency: string;
  /** false: the price misses something the brief requires (e.g. baggage) — kept, but not compared. */
  complete: boolean;
  url: string | null;
  source: string | null;
  note: string | null;
  seenAt: number;
}

export type HuntPriceInput = Omit<HuntPrice, 'id' | 'runId' | 'seenAt'>;

interface PriceRow {
  id: number; run_id: number; option_key: string; label: string | null; airline: string | null; route: string | null;
  stops: number | null; depart_date: string | null; return_date: string | null; total: number; currency: string;
  complete: number; url: string | null; source: string | null; note: string | null; seen_at: number;
}

function toPrice(r: PriceRow): HuntPrice {
  return {
    id: r.id, runId: r.run_id, optionKey: r.option_key, label: r.label, airline: r.airline, route: r.route, stops: r.stops,
    departDate: r.depart_date, returnDate: r.return_date, total: r.total, currency: r.currency, complete: !!r.complete,
    url: r.url, source: r.source, note: r.note, seenAt: r.seen_at,
  };
}

export function addHuntPrices(huntId: number, runId: number, offers: HuntPriceInput[], now = Date.now()): void {
  const stmt = db.prepare(`INSERT INTO hunt_prices (hunt_id, run_id, option_key, label, airline, route, stops, depart_date, return_date,
    total, currency, complete, url, source, note, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  db.transaction(() => {
    for (const o of offers) {
      stmt.run(huntId, runId, o.optionKey, o.label, o.airline, o.route, o.stops, o.departDate, o.returnDate,
        o.total, o.currency, o.complete ? 1 : 0, o.url, o.source, o.note, now);
    }
  })();
}

/** Newest first; `runId` limits to one run. */
export function listHuntPrices(huntId: number, opts: { runId?: number; limit?: number } = {}): HuntPrice[] {
  const rows = opts.runId
    ? db.prepare('SELECT * FROM hunt_prices WHERE hunt_id = ? AND run_id = ? ORDER BY total').all(huntId, opts.runId)
    : db.prepare('SELECT * FROM hunt_prices WHERE hunt_id = ? ORDER BY seen_at DESC, total LIMIT ?').all(huntId, opts.limit ?? 500);
  return (rows as PriceRow[]).map(toPrice);
}
