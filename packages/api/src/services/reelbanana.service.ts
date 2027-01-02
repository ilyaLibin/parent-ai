import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { webcrypto } from 'crypto';
import { db } from '@parent-ai/shared';
import { sendTelegramTracked } from './telegram.service.js';

// Questions children write on reelbanana.com (Cloudflare Worker `reelbanana`, D1 `reelbanana-asks`).
// The site serves them at GET /api/ask/box?after=<id>, each row encrypted for this Mac's P-256 public key
// (ECDH with a fresh sender key per row → HKDF-SHA256 → AES-256-GCM, the row id as additional data).
// Every 10 minutes we fetch rows above the highest id stored here, open them, keep them in
// `reelbanana_asks` (for sorting and planning films later), and tell the owner on Telegram:
// one plain-text message each, at most 10 a day (Israel time); the rest wait for one summary at 18:00.
// The site never sees anything from us but the cursor; nothing is ever written to its database.
//
// The words come from strangers: they are only ever text — SQL parameters, a plain-text Telegram message
// (no parse_mode, no link preview). Never a shell, never an agent with tools.

const subtle = webcrypto.subtle;

export const BOX_URL = process.env.REELBANANA_BOX_URL || 'https://reelbanana.com/api/ask/box';
export const DAILY_SINGLES = 10;
export const SUMMARY_HOUR = 18; // Israel time
export const MAX_ROWS = 100;
export const MAX_WORDS = 200;
export const MAX_LESSON = 120;
const MAX_PAGES = 10; // 100 rows each per run
const MAX_BODY = 1_000_000;
const MAX_CIPHERTEXT = 4096;
const TG_LIMIT = 3800;
const HKDF_INFO = new TextEncoder().encode('reelbanana-asks-v1');

db.exec(`
  CREATE TABLE IF NOT EXISTS reelbanana_asks (
    id INTEGER PRIMARY KEY,        -- the site's id
    status TEXT NOT NULL,          -- ok | bad (could not be opened / failed checks; kept so the cursor moves on)
    error TEXT,
    at TEXT,                       -- UTC, as the site wrote it ('YYYY-MM-DD HH:MM:SS')
    page TEXT,                     -- why | safa | lev | tanach | music | kria | any other [a-z0-9-]{1,30}
    kind TEXT,                     -- question | mistake | idea | comment
    lesson TEXT,
    words TEXT,
    fetched_at INTEGER NOT NULL,
    route TEXT,                    -- single | summary (decided when it was first due)
    told_at INTEGER,               -- when it reached Telegram
    told_day TEXT                  -- Israel date of told_at
  );
  CREATE INDEX IF NOT EXISTS reelbanana_asks_pending ON reelbanana_asks(status, told_at);
`);

// ---------- the lock

export interface BoxRow {
  id: number;
  e: string;
  iv: string;
  c: string;
}

/** Pages with their own headings. Any other page name of this shape is accepted too, with a general heading,
 *  so a new section of the site never loses its words. */
export const PAGES = ['why', 'safa', 'lev', 'tanach', 'music', 'kria'] as const;
export const PAGE_NAME = /^[a-z0-9-]{1,30}$/;
export const KINDS = ['question', 'mistake', 'idea', 'comment'] as const;
export type Page = (typeof PAGES)[number];
export type Kind = (typeof KINDS)[number];

export interface Ask {
  at: string;
  page: string; // one of PAGES, or another name matching PAGE_NAME
  kind: Kind;
  lesson: string;
  words: string;
}

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

function b64(s: unknown, min: number, max: number): Uint8Array | null {
  if (typeof s !== 'string' || s.length > Math.ceil(max / 3) * 4 + 4 || s.length % 4 !== 0 || !B64.test(s)) return null;
  const buf = Buffer.from(s, 'base64');
  if (buf.length < min || buf.length > max) return null;
  return new Uint8Array(buf);
}

export async function importPrivateKey(jwk: JsonWebKey): Promise<CryptoKey> {
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.d !== 'string') throw new Error('not a P-256 private JWK');
  const { kty, crv, x, y, d } = jwk;
  return subtle.importKey('jwk', { kty, crv, x, y, d }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

async function aesKey(priv: CryptoKey, senderRaw: Uint8Array): Promise<CryptoKey> {
  const pub = await subtle.importKey('raw', senderRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256);
  const hk = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: HKDF_INFO },
    hk,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt', 'encrypt'],
  );
}

/** Opens one sealed blob (e, iv, c) bound to `aad`; returns the parsed JSON. Throws with a short reason, never the content. */
export async function openSealed(priv: CryptoKey, aad: string, sealed: { e: unknown; iv: unknown; c: unknown }, maxCiphertext = MAX_CIPHERTEXT): Promise<unknown> {
  const e = b64(sealed.e, 65, 65);
  const iv = b64(sealed.iv, 12, 12);
  const c = b64(sealed.c, 17, maxCiphertext);
  if (!e || e[0] !== 0x04) throw new Error('bad e');
  if (!iv) throw new Error('bad iv');
  if (!c) throw new Error('bad c');
  let plain: ArrayBuffer;
  try {
    const key = await aesKey(priv, e);
    plain = await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad), tagLength: 128 }, key, c);
  } catch {
    throw new Error('decrypt failed');
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch {
    throw new Error('not json');
  }
}

/** Opens one question row. Throws with a short reason (never the content) when it can't. */
export async function openRow(priv: CryptoKey, row: BoxRow): Promise<Ask> {
  return validateAsk(await openSealed(priv, String(row.id), row));
}

/** For tests (and documentation): what the site does for one row. */
export async function sealRow(publicJwk: JsonWebKey, id: number | string, ask: unknown): Promise<BoxRow> {
  const { kty, crv, x, y } = publicJwk;
  const recipient = await subtle.importKey('jwk', { kty, crv, x, y }, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const eph = (await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const shared = await subtle.deriveBits({ name: 'ECDH', public: recipient }, eph.privateKey, 256);
  const hk = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const key = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: HKDF_INFO },
    hk,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const c = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(String(id)) }, key, new TextEncoder().encode(JSON.stringify(ask)));
  const e = await subtle.exportKey('raw', eph.publicKey);
  return { id: id as number, e: Buffer.from(e).toString('base64'), iv: Buffer.from(iv).toString('base64'), c: Buffer.from(c).toString('base64') };
}

// Control characters (newline and tab kept) and bidi overrides/isolates, which could make a message read differently.
// eslint-disable-next-line no-control-regex
const STRIP = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F‎‏‪-‮⁦-⁩﻿]/g;

function cleanText(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(STRIP, '').replace(/\n{3,}/g, '\n\n').trim();
}

export function validateAsk(obj: unknown): Ask {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('not an object');
  const o = obj as Record<string, unknown>;
  if (typeof o.at !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(o.at)) throw new Error('bad at');
  if (typeof o.page !== 'string' || !PAGE_NAME.test(o.page)) throw new Error('bad page');
  if (!(KINDS as readonly unknown[]).includes(o.kind)) throw new Error('bad kind');
  const lessonRaw = o.lesson ?? '';
  if (typeof lessonRaw !== 'string' || lessonRaw.length > MAX_LESSON) throw new Error('bad lesson');
  if (typeof o.words !== 'string' || o.words.length > MAX_WORDS) throw new Error('bad words');
  const words = cleanText(o.words);
  if (!words) throw new Error('empty words');
  return { at: o.at, page: o.page, kind: o.kind as Kind, lesson: cleanText(lessonRaw), words };
}

/** Checks the box response's shape. Rows not above `after` (or the previous row) are ignored. */
export function parseBox(body: unknown, after: number): BoxRow[] {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { rows?: unknown }).rows)) throw new Error('no rows array');
  const rows = (body as { rows: unknown[] }).rows;
  if (rows.length > MAX_ROWS) throw new Error(`too many rows (${rows.length})`);
  const out: BoxRow[] = [];
  let last = after;
  for (const r of rows) {
    if (!r || typeof r !== 'object') throw new Error('row not an object');
    const { id, e, iv, c } = r as Record<string, unknown>;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new Error('bad id');
    if (id <= last) continue; // already seen or out of order
    last = id;
    // Field contents are checked per row in openRow, so one bad row doesn't block the others.
    out.push({ id, e: e as string, iv: iv as string, c: c as string });
  }
  return out;
}

// ---------- fetching

export type FetchBox = (after: number) => Promise<unknown | null>; // null = nothing yet (503/404)

export const fetchBox: FetchBox = async (after) => {
  const res = await fetch(`${BOX_URL}?after=${after}`, {
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 503 || res.status === 404) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.ok) throw new Error(`box answered ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_BODY) throw new Error('box answer too large');
  return JSON.parse(text);
};

// ---------- formatting

// why and safa share the original headings (by kind only), as before.
const HEAD_OLD: Record<Kind, string> = {
  question: '❓ שאלה חדשה ללמה?',
  mistake: '🔎 דיווח על טעות בשפה',
  idea: '💡 רעיון לשפה',
  comment: '💬 תגובה על השפה',
};

const HEAD: Record<Page, Record<Kind, string>> = {
  why: HEAD_OLD,
  safa: HEAD_OLD,
  lev: {
    question: '❓ שאלה על רגשות',
    mistake: '🔎 דיווח על טעות ברגשות',
    comment: '💬 תגובה על רגשות',
    idea: '💡 רעיון לרגשות',
  },
  tanach: {
    question: '❓ שאלה על תנ״ך',
    mistake: '🔎 דיווח על טעות בתנ״ך',
    comment: '💬 תגובה על תנ״ך',
    idea: '💡 רעיון לתנ״ך',
  },
  music: {
    question: '❓ שאלה על מוזיקה',
    mistake: '🔎 דיווח על טעות במוזיקה',
    comment: '💬 תגובה על מוזיקה',
    idea: '💡 רעיון למוזיקה',
  },
  kria: {
    question: '❓ שאלה על קריאה',
    mistake: '🔎 דיווח על טעות בקריאה',
    comment: '💬 תגובה על קריאה',
    idea: '💡 רעיון לקריאה',
  },
};

// A page the code doesn't know yet: a general heading with the page's name (checked against PAGE_NAME).
const HEAD_GENERAL: Record<Kind, string> = {
  question: '❓ שאלה',
  mistake: '🔎 דיווח על טעות',
  idea: '💡 רעיון',
  comment: '💬 תגובה',
};

const known = (page: string): page is Page => (PAGES as readonly string[]).includes(page);
const head = (a: Ask): string => (known(a.page) ? HEAD[a.page][a.kind] : `${HEAD_GENERAL[a.kind]} (${a.page})`);
const showsLesson = (a: Ask): boolean => (a.kind === 'mistake' || a.kind === 'comment') && !!a.lesson;
const LESSON_WORD: Partial<Record<Page, string>> = { lev: 'סיפור', tanach: 'סיפור', music: 'סיפור', kria: 'טקסט' };
const lessonWord = (a: Ask): string => (known(a.page) && LESSON_WORD[a.page]) || 'שיעור';

export function israelDay(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
}

export function israelHour(ms: number): number {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', hourCycle: 'h23' }).format(ms));
}

function whenIsrael(atUtc: string): string {
  const ms = Date.parse(atUtc.replace(' ', 'T') + 'Z');
  if (!Number.isFinite(ms)) return atUtc;
  return new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
}

interface StoredAsk extends Ask {
  id: number;
}

export function formatSingle(a: StoredAsk): string {
  const lines = [head(a)];
  if (showsLesson(a)) lines.push(`${lessonWord(a)}: ${a.lesson}`);
  lines.push('', a.words, '', `#${a.id} · ${whenIsrael(a.at)}`);
  return lines.join('\n');
}

function summaryItem(a: StoredAsk): string {
  const h = head(a) + (showsLesson(a) ? ` (${a.lesson})` : '');
  return `${h} · #${a.id} · ${whenIsrael(a.at)}\n${a.words}`;
}

/** Summary messages, each under Telegram's limit, with the ids each one covers. */
export function formatSummary(asks: StoredAsk[]): { text: string; ids: number[] }[] {
  const parts: { items: string[]; ids: number[] }[] = [];
  for (const a of asks) {
    const item = summaryItem(a);
    const cur = parts[parts.length - 1];
    if (cur && cur.items.join('\n\n').length + item.length + 2 < TG_LIMIT) {
      cur.items.push(item);
      cur.ids.push(a.id);
    } else parts.push({ items: [item], ids: [a.id] });
  }
  return parts.map((p, i) => ({
    text: `📬 סיכום reelbanana — עוד ${asks.length} שנכתבו היום` + (parts.length > 1 ? ` (${i + 1}/${parts.length})` : '') + '\n\n' + p.items.join('\n\n'),
    ids: p.ids,
  }));
}

// ---------- one run

export interface RunDeps {
  key: CryptoKey;
  fetchBox?: FetchBox;
  send?: (text: string) => Promise<unknown>;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface RunResult {
  fetched: number;
  bad: number;
  singles: number;
  summarized: number;
  error?: string;
}

const lastId = () => (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM reelbanana_asks`).get() as { m: number }).m;

function metaGet(key: string): string | null {
  return (db.prepare(`SELECT value FROM _meta WHERE key = ?`).get(key) as { value: string } | undefined)?.value ?? null;
}
function metaSet(key: string, value: string): void {
  db.prepare(`INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)`).run(key, value);
}

export const REFETCH_BAD_PAGE_KEY = 'reelbanana_refetch_bad_page';

/**
 * Once: rows stored as 'bad page' before unknown page names were accepted (music since 1.1.2027) are
 * fetched again from the box and opened with today's checks. The box only gives ids above `after`, so this
 * asks from just below the oldest such row, reads up to the newest, and touches only those rows: a row
 * that now opens becomes status 'ok' with route/told_at still empty, so step 2 tells it like a new one;
 * every other row in those pages (already stored and told) is ignored, so nothing is sent twice.
 * The cursor of the normal fetch (the highest id stored) is not moved. Done is recorded in `_meta` only
 * after a pass that reached the site; if the site is down it is tried again next run.
 */
async function refetchBadPages(key: CryptoKey, fetchFn: FetchBox, t: number, log: (m: string) => void): Promise<number> {
  if (metaGet(REFETCH_BAD_PAGE_KEY)) return 0;
  const ids = (db.prepare(`SELECT id FROM reelbanana_asks WHERE status = 'bad' AND error = 'bad page' ORDER BY id`).all() as { id: number }[]).map(
    (r) => r.id,
  );
  if (!ids.length) {
    metaSet(REFETCH_BAD_PAGE_KEY, 'none');
    return 0;
  }
  const want = new Set(ids);
  const newest = ids[ids.length - 1];
  const revive = db.prepare(
    `UPDATE reelbanana_asks SET status = 'ok', error = NULL, at = ?, page = ?, kind = ?, lesson = ?, words = ?, fetched_at = ?
     WHERE id = ? AND status = 'bad' AND told_at IS NULL`,
  );
  const stillBad = db.prepare(`UPDATE reelbanana_asks SET error = ? WHERE id = ? AND status = 'bad'`);
  let after = ids[0] - 1;
  let revived = 0;
  for (let page = 0; page < MAX_PAGES && after < newest; page++) {
    const body = await fetchFn(after);
    if (body === null) return revived; // the site isn't answering: try again next run
    const rows = parseBox(body, after);
    for (const row of rows) {
      if (!want.has(row.id)) continue;
      try {
        const a = await openRow(key, row);
        revived += revive.run(a.at, a.page, a.kind, a.lesson, a.words, t, row.id).changes;
      } catch (err) {
        stillBad.run(err instanceof Error ? err.message : 'error', row.id);
      }
    }
    if (rows.length < MAX_ROWS) break;
    after = rows[rows.length - 1].id;
  }
  metaSet(REFETCH_BAD_PAGE_KEY, `done ${new Date(t).toISOString()} revived ${revived} of ${ids.length}`);
  log(`refetched 'bad page' rows: ${revived} of ${ids.length} now open`);
  return revived;
}

export async function runOnce(deps: RunDeps): Promise<RunResult> {
  const fetchFn = deps.fetchBox ?? fetchBox;
  const send = deps.send ?? ((t: string) => sendTelegramTracked(t));
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.log(`[reelbanana] ${m}`));
  const result: RunResult = { fetched: 0, bad: 0, singles: 0, summarized: 0 };

  // 1. Fetch and store first, so nothing read is lost if Telegram fails.
  const insert = db.prepare(
    `INSERT OR IGNORE INTO reelbanana_asks (id, status, error, at, page, kind, lesson, words, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  try {
    result.fetched += await refetchBadPages(deps.key, fetchFn, now(), log);
  } catch (err) {
    log(`refetch of 'bad page' rows failed, will retry: ${err instanceof Error ? err.message : err}`);
  }
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const after = lastId();
      const body = await fetchFn(after);
      if (body === null) break; // 503/404: the site isn't set up yet — quiet
      const rows = parseBox(body, after);
      const opened: { id: number; ask?: Ask; error?: string }[] = [];
      for (const row of rows) {
        try {
          opened.push({ id: row.id, ask: await openRow(deps.key, row) });
        } catch (err) {
          const reason = err instanceof Error ? err.message : 'error';
          log(`row ${row.id} skipped: ${reason}`);
          opened.push({ id: row.id, error: reason });
        }
      }
      const t = now();
      db.transaction(() => {
        for (const o of opened) {
          if (o.ask) insert.run(o.id, 'ok', null, o.ask.at, o.ask.page, o.ask.kind, o.ask.lesson, o.ask.words, t);
          else insert.run(o.id, 'bad', o.error ?? null, null, null, null, null, null, t);
        }
      })();
      result.fetched += opened.filter((o) => o.ask).length;
      result.bad += opened.filter((o) => !o.ask).length;
      if (rows.length < MAX_ROWS) break;
    }
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
    log(`fetch failed: ${result.error}`);
    // Still tell what is already stored and untold.
  }

  // 2. Singles, oldest first, while today's count is under the limit. The rest wait for the summary.
  const t = now();
  const today = israelDay(t);
  const sentToday = () =>
    (db.prepare(`SELECT COUNT(*) AS n FROM reelbanana_asks WHERE route = 'single' AND told_day = ?`).get(today) as { n: number }).n;
  const due = db
    .prepare(`SELECT id, at, page, kind, lesson, words FROM reelbanana_asks WHERE status = 'ok' AND told_at IS NULL AND route IS NULL ORDER BY id`)
    .all() as StoredAsk[];
  const markTold = db.prepare(`UPDATE reelbanana_asks SET route = ?, told_at = ?, told_day = ? WHERE id = ? AND told_at IS NULL`);
  const toSummary = db.prepare(`UPDATE reelbanana_asks SET route = 'summary' WHERE id = ? AND told_at IS NULL`);
  let sendFailed = false;
  for (const a of due) {
    if (sentToday() >= DAILY_SINGLES) {
      toSummary.run(a.id);
      continue;
    }
    if (sendFailed) continue; // keep the order: try again next run
    try {
      await send(formatSingle(a));
      markTold.run('single', now(), today, a.id);
      result.singles++;
    } catch (err) {
      sendFailed = true;
      log(`send #${a.id} failed, will retry: ${err instanceof Error ? err.message : err}`);
    }
  }

  // 3. The summary: once a day, at the first run from 18:00 Israel time that has something waiting.
  if (!sendFailed && israelHour(t) >= SUMMARY_HOUR && metaGet('reelbanana_summary_day') !== today) {
    const waiting = db
      .prepare(`SELECT id, at, page, kind, lesson, words FROM reelbanana_asks WHERE status = 'ok' AND told_at IS NULL AND route = 'summary' ORDER BY id`)
      .all() as StoredAsk[];
    if (waiting.length) {
      let ok = true;
      for (const part of formatSummary(waiting)) {
        try {
          await send(part.text);
          const ts = now();
          db.transaction(() => part.ids.forEach((id) => markTold.run('summary', ts, today, id)))();
          result.summarized += part.ids.length;
        } catch (err) {
          ok = false;
          log(`summary send failed, will retry: ${err instanceof Error ? err.message : err}`);
          break;
        }
      }
      if (ok) metaSet('reelbanana_summary_day', today);
    }
  }

  if (result.fetched || result.bad || result.singles || result.summarized) {
    log(`fetched ${result.fetched}, bad ${result.bad}, sent ${result.singles}, summarized ${result.summarized}`);
  }
  return result;
}

// ---------- the timer

export function keyFile(): string {
  return process.env.REELBANANA_KEY_FILE || join(dirname(process.env.DB_PATH || './data/messages.db'), 'reelbanana', 'private-key.jwk');
}

export async function loadKey(path = keyFile()): Promise<CryptoKey | null> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  return importPrivateKey(JSON.parse(text) as JsonWebKey);
}

export function startReelbananaAsks(): void {
  loadKey()
    .then((key) => {
      if (!key) {
        console.log('[reelbanana] no private key file — the asks job is off');
        return;
      }
      console.log('[reelbanana] asks job on, every 10 min');
      let running = false;
      const tick = () => {
        if (running) return;
        running = true;
        runOnce({ key })
          .catch((err) => console.error('[reelbanana] run failed:', err instanceof Error ? err.message : err))
          .finally(() => {
            running = false;
          });
      };
      setTimeout(tick, 60_000);
      setInterval(tick, 10 * 60_000);
    })
    .catch((err) => console.error('[reelbanana] could not load the key:', err instanceof Error ? err.message : err));
}
