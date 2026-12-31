import { db } from '@parent-ai/shared';
import { sendTelegramTracked } from './telegram.service.js';
import { israelDay, loadKey, openSealed } from './reelbanana.service.js';

// reelbanana.com visit counts (no cookies on the site). GET /api/hit/box?since=YYYY-MM-DD returns one row sealed
// exactly like the questions (same key and HKDF info, additional data = the text "hits"); opened it is
// {rows:[{day, what, page, src, n}]} with day in Israel time and n the day's total so far. Every hour we take the
// last 3 days and upsert them into reelbanana_hits: a full count, so the newest n replaces the older one.
// Weekly Telegram report on Sunday 09:10 Israel time; /site in the bot and MCP site_stats read the same table.
// page and src come from strangers: checked against a strict shape, then only SQL parameters and plain text.

export const HITS_URL = process.env.REELBANANA_HITS_URL || 'https://reelbanana.com/api/hit/box';
export const HITS_START = '2026-12-29';
const MAX_BODY = 2_000_000;
const MAX_SEALED = 1_000_000;
const MAX_HIT_ROWS = 20_000;
export const WHATS = ['open', 'visit', 'play', 'q1', 'q2', 'q3', 'end', 'game'] as const;
// q1 q2 q3: a quarter, a half, three quarters of a film went by. The site counts them (and every way to start a film) since
// 31.12.2026, so where children stop is computed only from whole days, never from the older plays.
export const STOPS_START = '2027-01-01';
export type What = (typeof WHATS)[number];

db.exec(`
  CREATE TABLE IF NOT EXISTS reelbanana_hits (
    day TEXT NOT NULL,             -- Israel date YYYY-MM-DD
    what TEXT NOT NULL,            -- open | visit | play | q1 | q2 | q3 | end | game
    page TEXT NOT NULL DEFAULT '',
    src TEXT NOT NULL DEFAULT '',  -- visits only: tiktok, google, direct, whatsapp or a host name
    n INTEGER NOT NULL,            -- the day's total so far (replaced, never added)
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (day, what, page, src)
  );
  CREATE TABLE IF NOT EXISTS reelbanana_marks (
    day TEXT NOT NULL,             -- Israel date YYYY-MM-DD
    kind TEXT NOT NULL,            -- hour | land | device | play | end | secs | people | players
    name TEXT NOT NULL,            -- hour "00".."23", country "IL" or "-", phone|tablet|computer, a source, or day|week|month|new
    n INTEGER NOT NULL,            -- the day's total so far (replaced, never added); secs = seconds on the site
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (day, kind, name)
  );
`);

// people / players: different browsers on reelbanana.com / games.reelbanana.com, first seen that day (day), that
// week (week, from Sunday), that month (month) or ever (new). Never add the two kinds, or `day` over several days.
export const MARK_KINDS = ['hour', 'land', 'device', 'play', 'end', 'secs', 'people', 'players'] as const;
const FIRSTS = ['day', 'week', 'month', 'new'];
export type MarkKind = (typeof MARK_KINDS)[number];
export interface Mark {
  day: string;
  kind: MarkKind;
  name: string;
  n: number;
}
export interface HereRow {
  page: string;
  src: string;
  device: string;
  land: string;
  secs: number;
}
const MAX_MARKS = 20_000;
export const MAX_HERE = 1000;
const DEVICES = ['phone', 'tablet', 'computer'];

export interface Hit {
  day: string;
  what: What;
  page: string;
  src: string;
  n: number;
}

// ---------- dates (Israel calendar days as YYYY-MM-DD)

export function addDays(day: string, k: number): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + k)).toISOString().slice(0, 10);
}

export function isDay(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  return addDays(s, 0) === s; // a real calendar date
}

const short = (day: string) => `${Number(day.slice(8, 10))}.${Number(day.slice(5, 7))}`;

// ---------- shape checks

// A path with an optional #anchor or ?query, e.g. /why/body#food. No spaces or quotes.
const PAGE = /^[\p{L}\p{N}_\-./|:#?=&%~+]{0,160}$/u;
const SRC = /^[a-z0-9][a-z0-9._-]{0,79}$/;

/** One row of the opened blob, or null when its shape is wrong. */
export function validateHit(r: unknown): Hit | null {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const o = r as Record<string, unknown>;
  if (!isDay(o.day)) return null;
  if (!WHATS.includes(o.what as What)) return null;
  const page = o.page ?? '';
  const src = o.src ?? '';
  if (typeof page !== 'string' || !PAGE.test(page)) return null;
  if (typeof src !== 'string' || (src !== '' && !SRC.test(src))) return null;
  if (o.what !== 'visit' && src !== '') return null;
  if (typeof o.n !== 'number' || !Number.isSafeInteger(o.n) || o.n < 0 || o.n > 1e9) return null;
  return { day: o.day, what: o.what as What, page, src, n: o.n };
}

const LAND = /^([A-Z]{2}|-)$/;
const HOUR = /^([01]\d|2[0-3])$/;

/** One mark of the opened blob, or null when its shape is wrong. */
export function validateMark(r: unknown): Mark | null {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const o = r as Record<string, unknown>;
  if (!isDay(o.day) || !MARK_KINDS.includes(o.kind as MarkKind) || typeof o.name !== 'string') return null;
  const kind = o.kind as MarkKind;
  const name = o.name;
  const ok =
    kind === 'hour'
      ? HOUR.test(name)
      : kind === 'land'
        ? LAND.test(name)
        : kind === 'device'
          ? DEVICES.includes(name)
          : kind === 'people' || kind === 'players'
            ? FIRSTS.includes(name)
            : SRC.test(name);
  if (!ok) return null;
  if (typeof o.n !== 'number' || !Number.isSafeInteger(o.n) || o.n < 0 || o.n > 1e10) return null;
  return { day: o.day, kind, name, n: o.n };
}

/** One page open right now, or null when its shape is wrong. */
export function validateHere(r: unknown): HereRow | null {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const o = r as Record<string, unknown>;
  const page = o.page ?? '';
  const src = o.src ?? '';
  const device = o.device ?? '';
  const land = o.land ?? '-';
  if (typeof page !== 'string' || !PAGE.test(page)) return null;
  if (typeof src !== 'string' || (src !== '' && !SRC.test(src))) return null;
  if (typeof device !== 'string' || (device !== '' && !DEVICES.includes(device))) return null;
  if (typeof land !== 'string' || !LAND.test(land)) return null;
  if (typeof o.secs !== 'number' || !Number.isFinite(o.secs) || o.secs < 0 || o.secs > 1e7) return null;
  return { page, src, device, land, secs: Math.round(o.secs) };
}

export interface OpenedBox {
  hits: Hit[];
  marks: Mark[];
  here: HereRow[] | null; // null = an older answer without `here`
  siteAt: number | null; // the site's clock, ms
  dropped: number;
}

/** The box answer → the opened rows, marks and pages open now (bad ones dropped, counted). Throws when the whole answer is unusable. */
export async function openHits(key: CryptoKey, body: unknown): Promise<OpenedBox> {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { rows?: unknown }).rows)) throw new Error('no rows array');
  const rows = (body as { rows: unknown[] }).rows;
  if (rows.length === 0) return { hits: [], marks: [], here: null, siteAt: null, dropped: 0 };
  const row = rows.find((r) => r && typeof r === 'object' && (r as { id?: unknown }).id === 'hits') as Record<string, unknown> | undefined;
  if (!row) throw new Error('no "hits" row');
  const inner = await openSealed(key, 'hits', { e: row.e, iv: row.iv, c: row.c }, MAX_SEALED);
  if (!inner || typeof inner !== 'object' || !Array.isArray((inner as { rows?: unknown }).rows)) throw new Error('opened: no rows array');
  const box = inner as { rows: unknown[]; marks?: unknown; here?: unknown; at?: unknown };
  const list = box.rows;
  if (list.length > MAX_HIT_ROWS) throw new Error(`opened: too many rows (${list.length})`);
  const hits: Hit[] = [];
  let dropped = 0;
  const seen = new Set<string>();
  for (const r of list) {
    const h = validateHit(r);
    if (!h) {
      dropped++;
      continue;
    }
    const k = `${h.day}\u0000${h.what}\u0000${h.page}\u0000${h.src}`;
    if (seen.has(k)) dropped++;
    else {
      seen.add(k);
      hits.push(h);
    }
  }
  const marks: Mark[] = [];
  if (Array.isArray(box.marks)) {
    if (box.marks.length > MAX_MARKS) throw new Error(`opened: too many marks (${box.marks.length})`);
    const seenM = new Set<string>();
    for (const r of box.marks) {
      const m = validateMark(r);
      const k = m && `${m.day}\u0000${m.kind}\u0000${m.name}`;
      if (!m || !k || seenM.has(k)) dropped++;
      else {
        seenM.add(k);
        marks.push(m);
      }
    }
  } else if (box.marks !== undefined) dropped++;
  let here: HereRow[] | null = null;
  if (Array.isArray(box.here)) {
    here = [];
    for (const r of box.here.slice(0, MAX_HERE)) {
      const h = validateHere(r);
      if (h) here.push(h);
      else dropped++;
    }
  } else if (box.here !== undefined) dropped++;
  const siteAt = typeof box.at === 'number' && Number.isFinite(box.at) && box.at > 0 ? Math.round(box.at * 1000) : null;
  return { hits, marks, here, siteAt, dropped };
}

export function upsertMarks(marks: Mark[], now = Date.now()): void {
  const up = db.prepare(
    `INSERT INTO reelbanana_marks (day, kind, name, n, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (day, kind, name) DO UPDATE SET n = excluded.n, updated_at = excluded.updated_at`,
  );
  db.transaction(() => marks.forEach((m) => up.run(m.day, m.kind, m.name, m.n, now)))();
}

export function upsertHits(hits: Hit[], now = Date.now()): void {
  const up = db.prepare(
    `INSERT INTO reelbanana_hits (day, what, page, src, n, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (day, what, page, src) DO UPDATE SET n = excluded.n, updated_at = excluded.updated_at`,
  );
  db.transaction(() => hits.forEach((h) => up.run(h.day, h.what, h.page, h.src, h.n, now)))();
}

// ---------- fetching

export type FetchHits = (since: string, timeoutMs?: number) => Promise<unknown | null>; // null = not there yet (503/404)

export const fetchHits: FetchHits = async (since, timeoutMs = 20_000) => {
  const res = await fetch(`${HITS_URL}?since=${since}`, {
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 503 || res.status === 404) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.ok) throw new Error(`hit box answered ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_BODY) throw new Error('hit box answer too large');
  return JSON.parse(text);
};

export function sinceFor(nowMs: number): string {
  const has = db.prepare(`SELECT 1 FROM reelbanana_hits LIMIT 1`).get();
  if (!has) return HITS_START;
  const s = addDays(israelDay(nowMs), -3);
  return s < HITS_START ? HITS_START : s;
}

export interface HitsRunResult {
  since: string;
  rows: number;
  marks?: number;
  here?: HereRow[] | null;
  dropped: number;
  notYet?: boolean;
  error?: string;
}

/** One fetch. A failure keeps what is stored; the next hour tries again. */
export async function syncHits(
  key: CryptoKey,
  opts: { fetchHits?: FetchHits; now?: () => number; log?: (m: string) => void; timeoutMs?: number } = {},
): Promise<HitsRunResult> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((m: string) => console.log(`[reelbanana] ${m}`));
  const since = sinceFor(now());
  try {
    const body = await (opts.fetchHits ?? fetchHits)(since, opts.timeoutMs);
    if (body === null) return { since, rows: 0, dropped: 0, notYet: true };
    const { hits, marks, here, dropped } = await openHits(key, body);
    upsertHits(hits, now());
    upsertMarks(marks, now());
    metaSet('reelbanana_hits_fetched_at', String(now()));
    liveHere = { here: here ?? [], at: now() };
    if (dropped) log(`hits: dropped ${dropped} rows with a wrong shape`);
    return { since, rows: hits.length, marks: marks.length, here, dropped };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log(`hits fetch failed (kept what we have): ${error}`);
    return { since, rows: 0, dropped: 0, error };
  }
}

// ---------- reading

/** How many started a film and how many got to each part of it, only days from STOPS_START. */
export interface Stops {
  play: number;
  q1: number;
  q2: number;
  q3: number;
  end: number;
}

export interface FilmStats {
  page: string;
  play: number;
  end: number;
  game: number;
  stops: Stops;
}

export interface SiteStats {
  since: string;
  until: string;
  updatedAt: number | null; // last successful fetch from the site (ms)
  totals: Record<What, number>;
  visitsByDay: { day: string; visits: number }[];
  visitsBySource: { src: string; visits: number }[];
  films: FilmStats[];
  stops: Stops; // all films together
  opensByPage: { page: string; open: number }[];
  rows: Hit[];
}

export function siteStats(since: string, until: string): SiteStats {
  const rows = db
    .prepare(`SELECT day, what, page, src, n FROM reelbanana_hits WHERE day >= ? AND day <= ? ORDER BY day, what, page, src`)
    .all(since, until) as Hit[];
  const totals = Object.fromEntries(WHATS.map((w) => [w, 0])) as Record<What, number>;
  const byDay = new Map<string, number>();
  const bySrc = new Map<string, number>();
  const none = (): Stops => ({ play: 0, q1: 0, q2: 0, q3: 0, end: 0 });
  const stops = none();
  const films = new Map<string, FilmStats>();
  const opens = new Map<string, number>();
  for (let d = since; d <= until; d = addDays(d, 1)) byDay.set(d, 0);
  for (const r of rows) {
    totals[r.what] += r.n;
    if (r.what === 'visit') {
      byDay.set(r.day, (byDay.get(r.day) ?? 0) + r.n);
      const s = r.src || 'direct';
      bySrc.set(s, (bySrc.get(s) ?? 0) + r.n);
    } else if (r.what === 'open') opens.set(r.page, (opens.get(r.page) ?? 0) + r.n);
    else {
      const f = films.get(r.page) ?? { page: r.page, play: 0, end: 0, game: 0, stops: none() };
      if (r.what === 'play' || r.what === 'end' || r.what === 'game') f[r.what] += r.n;
      if (r.what !== 'game' && r.day >= STOPS_START) {
        f.stops[r.what] += r.n;
        stops[r.what] += r.n;
      }
      films.set(r.page, f);
    }
  }
  return {
    since,
    until,
    updatedAt: lastFetchAt(),
    totals,
    visitsByDay: [...byDay].map(([day, visits]) => ({ day, visits })),
    visitsBySource: [...bySrc].map(([src, visits]) => ({ src, visits })).sort((a, b) => b.visits - a.visits || a.src.localeCompare(b.src)),
    films: [...films.values()].sort((a, b) => b.play - a.play || a.page.localeCompare(b.page)),
    stops,
    opensByPage: [...opens].map(([page, open]) => ({ page, open })).sort((a, b) => b.open - a.open || a.page.localeCompare(b.page)),
    rows,
  };
}

// ---------- the report (Telegram, plain text)

const SRC_HE: Record<string, string> = { tiktok: 'טיקטוק', google: 'גוגל', direct: 'ישיר', whatsapp: 'וואטסאפ' };

export function lastFetchAt(): number | null {
  const v = metaGet('reelbanana_hits_fetched_at');
  return v && Number.isFinite(Number(v)) ? Number(v) : null;
}

export function israelTime(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
}

/** The 7 days ending `end` (inclusive), compared with the 7 before. Opens/plays are shown even with 0 visits. */
export function siteReport(end: string): string {
  const start = addDays(end, -6);
  const cur = siteStats(start, end);
  const prev = siteStats(addDays(end, -13), addDays(end, -7));
  const range = `${short(start)}–${short(end)}`;
  const t = cur.totals;
  if (t.visit + t.open + t.play + t.end + t.game === 0) return `📊 reelbanana ${range}: אין ביקורים השבוע.`;
  const lines = [`📊 reelbanana ${range}`];
  const visits = t.visit;
  const before = prev.totals.visit;
  const diff = visits - before;
  const change = before > 0 ? `${diff >= 0 ? '+' : ''}${diff} (${diff >= 0 ? '+' : ''}${Math.round((diff / before) * 100)}%) משבוע קודם` : 'שבוע קודם: 0';
  lines.push(`ביקורים: ${visits} · ${change}`);
  if (cur.visitsBySource.length) {
    const srcs = cur.visitsBySource.slice(0, 6).map((s) => `${SRC_HE[s.src] ?? s.src} ${s.visits}`);
    const rest = cur.visitsBySource.slice(6).reduce((a, s) => a + s.visits, 0);
    if (rest) srcs.push(`אחר ${rest}`);
    lines.push(`מאיפה: ${srcs.join(' · ')}`);
  }
  if (t.open) lines.push(`דפים שנפתחו: ${t.open} (${cur.opensByPage.slice(0, 4).map((p) => `${p.page || '(בלי שם)'} ${p.open}`).join(' · ')})`);
  const top = cur.films.filter((f) => f.play > 0).slice(0, 3);
  if (top.length) {
    lines.push('', 'הסרטים שהכי הופעלו:');
    top.forEach((f, i) => lines.push(`${i + 1}. ${f.page || '(בלי שם)'} — ${f.play} התחילו, ${f.end} עד הסוף${f.game ? `, ${f.game} משחק` : ''}`));
  }
  if (t.play || t.end) lines.push('', `נצפו עד הסוף: ${t.end} מתוך ${t.play} התחלות`);
  return lines.join('\n');
}

/** "מעודכן ל־HH:MM", from the last successful fetch; says so when the fresh fetch just failed. */
export function updatedLine(fresh: boolean, at: number | null): string {
  if (at === null) return 'מעודכן ל־— (עוד לא התקבלו נתונים מהאתר)';
  return `מעודכן ל־${israelTime(at)}` + (fresh ? '' : ' (האתר לא ענה עכשיו, אלה הנתונים מאז)');
}

// The pages open right now, from the last good fetch (kept in memory only).
let liveHere: { here: HereRow[]; at: number } | null = null;
export const HERE_MAX_AGE = 60_000;
export const SHARE_FOR = 8_000;

/** The pages open now, if the last good fetch is younger than 60 s; else []. */
export function hereNow(nowMs = Date.now()): HereRow[] {
  return liveHere && nowMs - liveHere.at < HERE_MAX_AGE ? liveHere.here : [];
}

// One fetch shared by every caller; an answer younger than 8 s is reused.
let inflight: Promise<{ fresh: boolean; error?: string }> | null = null;
let lastTry: { at: number; result: { fresh: boolean; error?: string } } | null = null;

export function resetLive(): void {
  inflight = null;
  lastTry = null;
  liveHere = null;
}

/** Fetch fresh (8 s) before answering; on failure answer from what is stored. Shared among callers. */
export async function refreshNow(
  opts: { key?: CryptoKey; fetchHits?: FetchHits; now?: () => number; log?: (m: string) => void } = {},
): Promise<{ fresh: boolean; error?: string }> {
  const now = opts.now ?? Date.now;
  if (inflight) return inflight;
  if (lastTry && now() - lastTry.at < SHARE_FOR) return lastTry.result;
  inflight = (async () => {
    const key = opts.key ?? (await hitsKey());
    let result: { fresh: boolean; error?: string };
    if (!key) result = { fresh: false, error: 'no key' };
    else {
      const r = await syncHits(key, { ...opts, timeoutMs: 8_000 });
      result = r.error ? { fresh: false, error: r.error } : r.notYet ? { fresh: false, error: 'site not ready (503/404)' } : { fresh: true };
    }
    lastTry = { at: now(), result };
    return result;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

// ---------- the timers

const metaGet = (k: string) => (db.prepare(`SELECT value FROM _meta WHERE key = ?`).get(k) as { value: string } | undefined)?.value ?? null;
const metaSet = (k: string, v: string) => db.prepare(`INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)`).run(k, v);

function israelClock(ms: number): { weekday: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(ms);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { weekday: get('weekday'), minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}

/** Sunday from 09:10 Israel time, once that day: refresh, then send last week's report. Returns whether it sent. */
export async function weeklyDue(
  key: CryptoKey,
  opts: { now?: () => number; send?: (t: string) => Promise<unknown>; fetchHits?: FetchHits; log?: (m: string) => void } = {},
): Promise<boolean> {
  const now = opts.now ?? Date.now;
  const t = now();
  const { weekday, minutes } = israelClock(t);
  const today = israelDay(t);
  if (weekday !== 'Sun' || minutes < 9 * 60 + 10 || metaGet('reelbanana_hits_week') === today) return false;
  await syncHits(key, { fetchHits: opts.fetchHits, now, log: opts.log });
  try {
    await (opts.send ?? ((x: string) => sendTelegramTracked(x)))(siteReport(addDays(today, -1)));
  } catch (err) {
    (opts.log ?? console.error)(`weekly site report failed, will retry: ${err instanceof Error ? err.message : err}`);
    return false;
  }
  metaSet('reelbanana_hits_week', today);
  return true;
}

let keyPromise: Promise<CryptoKey | null> | null = null;
export const hitsKey = () => (keyPromise ??= loadKey().catch(() => null));

export function startReelbananaHits(): void {
  hitsKey().then((key) => {
    if (!key) return; // the asks job already logs a missing key
    console.log('[reelbanana] hits job on, every hour; report Sundays 09:10');
    let busy = false;
    const guard = (fn: () => Promise<unknown>) => () => {
      if (busy) return;
      busy = true;
      fn()
        .catch((err) => console.error('[reelbanana] hits:', err instanceof Error ? err.message : err))
        .finally(() => (busy = false));
    };
    const hourly = guard(async () => {
      const r = await syncHits(key);
      if (!r.error && !r.notYet) console.log(`[reelbanana] hits: ${r.rows} rows since ${r.since}`);
    });
    setTimeout(hourly, 90_000);
    setInterval(hourly, 60 * 60_000);
    setInterval(guard(() => weeklyDue(key)), 5 * 60_000);
  });
}
