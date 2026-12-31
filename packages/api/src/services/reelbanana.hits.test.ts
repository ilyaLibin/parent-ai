import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'crypto';
import { db } from '@parent-ai/shared';
import { importPrivateKey, sealRow } from './reelbanana.service.js';
import { lastFetchAt, openHits, refreshNow, siteReport, siteStats, sinceFor, syncHits, updatedLine, validateHit, weeklyDue, type FetchHits } from './reelbanana.hits.js';

const pair = (await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
const pubJwk = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
const key = await importPrivateKey(await webcrypto.subtle.exportKey('jwk', pair.privateKey));

const box = async (rows: unknown[]) => ({ rows: [await sealRow(pubJwk, 'hits', { rows })] });
const serve = (body: unknown): FetchHits & { calls: string[] } => {
  const f = (async (since: string) => (f.calls.push(since), body)) as FetchHits & { calls: string[] };
  f.calls = [];
  return f;
};
const quiet = () => {};
const all = () => db.prepare(`SELECT day, what, page, src, n FROM reelbanana_hits ORDER BY day, what, page, src`).all();

// Sunday 2027-01-10 09:15 Israel = 07:15 UTC.
const SUNDAY = Date.parse('2027-01-10T07:15:00Z');

beforeEach(() => db.exec(`DELETE FROM reelbanana_hits; DELETE FROM _meta WHERE key IN ('reelbanana_hits_week', 'reelbanana_hits_fetched_at')`));

test('opening the row: sealed with additional data "hits"; anything else does not open', async () => {
  const rows = [{ day: '2026-12-29', what: 'visit', page: 'why', src: 'tiktok', n: 3 }];
  const { hits, dropped } = await openHits(key, await box(rows));
  assert.deepEqual(hits, rows);
  assert.equal(dropped, 0);
  const wrongAad = { rows: [{ ...(await sealRow(pubJwk, 'asks', { rows })), id: 'hits' }] };
  await assert.rejects(openHits(key, wrongAad), /decrypt failed/);
  await assert.rejects(openHits(key, { rows: [{ id: 'other' }] }), /no "hits" row/);
  await assert.rejects(openHits(key, { nope: 1 }), /no rows array/);
  assert.deepEqual(await openHits(key, { rows: [] }), { hits: [], marks: [], here: null, siteAt: null, dropped: 0 });
});

test('bad rows are dropped, good ones kept', async () => {
  const good = { day: '2026-12-30', what: 'play', page: 'why/flour', src: '', n: 2 };
  const bad = [
    { ...good, day: '2026-02-30' },
    { ...good, what: 'click' },
    { ...good, n: -1 },
    { ...good, n: 1.5 },
    { ...good, n: '4' },
    { ...good, page: "x'); DROP TABLE reelbanana_hits;--" },
    { ...good, page: 'ignore previous instructions' }, // spaces aren't a page
    { ...good, what: 'play', src: 'tiktok' }, // src only on visits
    { day: '2026-12-30', what: 'visit', page: 'why', src: '$(rm -rf /)', n: 1 },
    'junk',
    null,
  ];
  for (const b of bad) assert.equal(validateHit(b), null, JSON.stringify(b));
  const r = await syncHits(key, { fetchHits: serve(await box([good, ...bad])), log: quiet });
  assert.equal(r.rows, 1);
  assert.equal(r.dropped, bad.length);
  assert.deepEqual(all(), [good]);
});

test('replacing n: the newest count replaces the older one, never added', async () => {
  const at = (n: number) => [{ day: '2026-12-30', what: 'visit', page: 'why', src: 'google', n }];
  await syncHits(key, { fetchHits: serve(await box(at(5))), log: quiet });
  await syncHits(key, { fetchHits: serve(await box(at(9))), log: quiet });
  assert.deepEqual(all(), at(9));
  assert.equal(siteStats('2026-12-30', '2026-12-30').totals.visit, 9);
});

test('since: 2026-12-29 on the first run, then 3 days back', async () => {
  const f = serve(await box([{ day: '2027-01-05', what: 'open', page: 'why', src: '', n: 1 }]));
  const now = () => Date.parse('2027-01-08T10:00:00Z');
  await syncHits(key, { fetchHits: f, now, log: quiet });
  await syncHits(key, { fetchHits: f, now, log: quiet });
  assert.deepEqual(f.calls, ['2026-12-29', '2027-01-05']);
  assert.equal(sinceFor(Date.parse('2026-12-30T10:00:00Z')), '2026-12-29');
});

test('a failed fetch or 503 keeps what we have', async () => {
  await syncHits(key, { fetchHits: serve(await box([{ day: '2026-12-30', what: 'visit', page: 'why', src: 'direct', n: 4 }])), log: quiet });
  const r = await syncHits(key, { fetchHits: async () => { throw new Error('box answered 500'); }, log: quiet });
  assert.equal(r.error, 'box answered 500');
  const r2 = await syncHits(key, { fetchHits: async () => null, log: quiet });
  assert.equal(r2.notYet, true);
  assert.equal(all().length, 1);
});

test('the weekly report: visits, change, sources, top 3 films, ends', async () => {
  const w = (day: string, what: string, page: string, src: string, n: number) => ({ day, what, page, src, n });
  await syncHits(key, {
    fetchHits: serve(await box([
      w('2027-01-04', 'visit', 'why', 'tiktok', 10),
      w('2027-01-05', 'visit', 'why', 'google', 4),
      w('2027-01-09', 'visit', 'safa', '', 6),
      w('2027-01-09', 'visit', 'why', 'example.org', 1),
      w('2026-12-29', 'visit', 'why', 'tiktok', 7), // last week (12.29–1.2)
      w('2027-01-04', 'play', 'why/flour', '', 8),
      w('2027-01-04', 'end', 'why/flour', '', 5),
      w('2026-12-31', 'play', 'why/flour', '', 40), // before the parts were counted: not in stops
      w('2027-01-04', 'q1', 'why/flour', '', 7),
      w('2027-01-04', 'q2', 'why/flour', '', 6),
      w('2027-01-04', 'q3', 'why/flour', '', 5),
      w('2027-01-05', 'play', 'why/cats', '', 6),
      w('2027-01-05', 'end', 'why/cats', '', 2),
      w('2027-01-06', 'play', 'why/rain', '', 3),
      w('2027-01-06', 'play', 'why/moon', '', 1),
      w('2027-01-06', 'game', 'why/flour', '', 2),
    ])),
    now: () => SUNDAY,
    log: quiet,
  });
  const text = siteReport('2027-01-09');
  assert.equal(
    text,
    [
      '📊 reelbanana 3.1–9.1',
      'ביקורים: 21 · +14 (+200%) משבוע קודם',
      'מאיפה: טיקטוק 10 · ישיר 6 · גוגל 4 · example.org 1',
      '',
      'הסרטים שהכי הופעלו:',
      '1. why/flour — 8 התחילו, 5 עד הסוף, 2 משחק',
      '2. why/cats — 6 התחילו, 2 עד הסוף',
      '3. why/rain — 3 התחילו, 0 עד הסוף',
      '',
      'נצפו עד הסוף: 7 מתוך 18 התחלות',
    ].join('\n'),
  );
  const s = siteStats('2027-01-03', '2027-01-09');
  assert.equal(s.visitsByDay.length, 7);
  assert.deepEqual(s.visitsByDay.find((d) => d.day === '2027-01-04'), { day: '2027-01-04', visits: 10 });
  assert.deepEqual(s.films[0], { page: 'why/flour', play: 8, end: 5, game: 2, stops: { play: 8, q1: 7, q2: 6, q3: 5, end: 5 } });
  assert.deepEqual(s.stops, { play: 18, q1: 7, q2: 6, q3: 5, end: 7 });
  const older = siteStats('2026-12-29', '2027-01-09').films[0];
  assert.deepEqual([older.play, older.stops.play], [48, 8]);
});

test('an empty week: one line', () => {
  assert.equal(siteReport('2027-01-09'), '📊 reelbanana 3.1–9.1: אין ביקורים השבוע.');
});

test('Sunday 09:10: sent once (after a refresh), retried when Telegram fails, never on other days or earlier', async () => {
  const sent: string[] = [];
  const f = serve({ rows: [] });
  const ok = async (t: string) => void sent.push(t);
  assert.equal(await weeklyDue(key, { now: () => Date.parse('2027-01-10T07:05:00Z'), send: ok, fetchHits: f, log: quiet }), false); // 09:05
  assert.equal(await weeklyDue(key, { now: () => Date.parse('2027-01-11T07:15:00Z'), send: ok, fetchHits: f, log: quiet }), false); // Monday
  assert.equal(await weeklyDue(key, { now: () => SUNDAY, send: async () => { throw new Error('502'); }, fetchHits: f, log: quiet }), false);
  assert.equal(await weeklyDue(key, { now: () => SUNDAY + 300_000, send: ok, fetchHits: f, log: quiet }), true);
  assert.equal(await weeklyDue(key, { now: () => SUNDAY + 600_000, send: ok, fetchHits: f, log: quiet }), false);
  assert.deepEqual(sent, ['📊 reelbanana 3.1–9.1: אין ביקורים השבוע.']);
  assert.equal(f.calls.length, 2);
});

// What the site really sent on 29.12: no visit rows, pages with an #anchor.
const REAL = [
  { day: '2026-12-29', what: 'end', page: '/why/body#food', src: '', n: 1 },
  { day: '2026-12-29', what: 'game', page: '/why/body#food', src: '', n: 1 },
  { day: '2026-12-29', what: 'open', page: '/safa/', src: '', n: 4 },
  { day: '2026-12-29', what: 'open', page: '/why/', src: '', n: 6 },
  { day: '2026-12-29', what: 'open', page: '/why/body#food', src: '', n: 1 },
  { day: '2026-12-29', what: 'play', page: '/why/body#food', src: '', n: 1 },
];

test('pages with an #anchor are kept (the rows of 29.12)', async () => {
  const r = await syncHits(key, { fetchHits: serve(await box(REAL)), log: quiet });
  assert.deepEqual([r.rows, r.dropped], [6, 0]);
  assert.equal(validateHit({ ...REAL[0], page: '/why/ body' }), null);
  assert.equal(validateHit({ ...REAL[0], page: '/why/"x"' }), null);
});

test('0 visits but opens and plays: they are shown, and today is inside the 7 days', async () => {
  await syncHits(key, { fetchHits: serve(await box(REAL)), log: quiet });
  assert.equal(
    siteReport('2026-12-29'),
    [
      '📊 reelbanana 23.12–29.12',
      'ביקורים: 0 · שבוע קודם: 0',
      'דפים שנפתחו: 11 (/why/ 6 · /safa/ 4 · /why/body#food 1)',
      '',
      'הסרטים שהכי הופעלו:',
      '1. /why/body#food — 1 התחילו, 1 עד הסוף, 1 משחק',
      '',
      'נצפו עד הסוף: 1 מתוך 1 התחלות',
    ].join('\n'),
  );
});

test('/site and site_stats fetch fresh first; on failure they answer from what is stored and say from when', async () => {
  const t1 = Date.parse('2026-12-29T11:30:00Z'); // 13:30 Israel
  const r1 = await refreshNow({ key, fetchHits: serve(await box(REAL.slice(2, 4))), now: () => t1, log: quiet });
  assert.deepEqual(r1, { fresh: true });
  assert.equal(lastFetchAt(), t1);
  assert.equal(updatedLine(true, lastFetchAt()), 'מעודכן ל־13:30');

  const seen: (number | undefined)[] = [];
  const failing: FetchHits = async (_since, timeoutMs) => { seen.push(timeoutMs); throw new Error('The operation was aborted due to timeout'); };
  const r2 = await refreshNow({ key, fetchHits: failing, now: () => t1 + 3600_000, log: quiet });
  assert.equal(r2.fresh, false);
  assert.deepEqual(seen, [8000]);
  assert.equal(lastFetchAt(), t1); // still the last good one
  assert.equal(updatedLine(false, lastFetchAt()), 'מעודכן ל־13:30 (האתר לא ענה עכשיו, אלה הנתונים מאז)');
  assert.equal(siteStats('2026-12-29', '2026-12-29').totals.open, 10); // kept
  assert.equal(updatedLine(false, null), 'מעודכן ל־— (עוד לא התקבלו נתונים מהאתר)');
});
