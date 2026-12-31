import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'crypto';
import { db } from '@parent-ai/shared';
import { importPrivateKey, sealRow } from './reelbanana.service.js';
import { hereNow, openHits, refreshNow, resetLive, validateHere, validateMark, type FetchHits } from './reelbanana.hits.js';
import { liveStats, uniqueCounts, weekStart } from './reelbanana.live.js';

const pair = (await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
const pubJwk = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
const key = await importPrivateKey(await webcrypto.subtle.exportKey('jwk', pair.privateKey));
const box = async (inner: unknown) => ({ rows: [await sealRow(pubJwk, 'hits', inner)] });
const quiet = () => {};

// 2026-12-30 15:00 Israel = 13:00 UTC.
const NOW = Date.parse('2026-12-30T13:00:00Z');
const TODAY = '2026-12-30';

const counter = (body: unknown) => {
  const f = (async () => {
    f.calls++;
    await new Promise((r) => setTimeout(r, 20));
    return body;
  }) as unknown as FetchHits & { calls: number };
  f.calls = 0;
  return f;
};

beforeEach(() => {
  db.exec(`DELETE FROM reelbanana_hits; DELETE FROM reelbanana_marks; DELETE FROM reelbanana_asks; DELETE FROM _meta WHERE key = 'reelbanana_hits_fetched_at'`);
  resetLive();
});

const SAMPLE = {
  at: NOW / 1000,
  rows: [
    { day: TODAY, what: 'visit', page: '/why/', src: 'tiktok', n: 5 },
    { day: TODAY, what: 'visit', page: '/', src: 'direct', n: 2 },
    { day: TODAY, what: 'play', page: '/why/body#food', src: '', n: 3 },
    { day: TODAY, what: 'end', page: '/why/body#food', src: '', n: 1 },
    { day: TODAY, what: 'open', page: '/why/', src: '', n: 6 },
    { day: '2026-12-29', what: 'visit', page: '/why/', src: 'tiktok', n: 4 },
    { day: '2026-12-29', what: 'play', page: '/why/x', src: '', n: 2 },
  ],
  marks: [
    { day: TODAY, kind: 'hour', name: '09', n: 4 },
    { day: TODAY, kind: 'hour', name: '14', n: 3 },
    { day: TODAY, kind: 'land', name: 'IL', n: 6 },
    { day: TODAY, kind: 'land', name: '-', n: 1 },
    { day: TODAY, kind: 'device', name: 'phone', n: 5 },
    { day: TODAY, kind: 'device', name: 'computer', n: 2 },
    { day: TODAY, kind: 'play', name: 'tiktok', n: 3 },
    { day: TODAY, kind: 'end', name: 'tiktok', n: 1 },
    { day: TODAY, kind: 'secs', name: 'tiktok', n: 300 },
    { day: TODAY, kind: 'secs', name: 'direct', n: 40 },
    { day: TODAY, kind: 'play', name: 'whatsapp', n: 1 },
  ],
  here: [
    { page: '/why/', src: 'claude-test', device: 'phone', land: 'IL', secs: 12.4 },
    { page: '/safa/', src: 'tiktok', device: 'computer', land: '-', secs: 3 },
  ],
};

test('days=1: totals, before (yesterday), hours, sources, lands, devices, here', async () => {
  assert.deepEqual(await refreshNow({ key, fetchHits: counter(await box(SAMPLE)), now: () => NOW, log: quiet }), { fresh: true });
  const live = liveStats(1, true, NOW + 1000);
  assert.deepEqual(Object.keys(live), ['at', 'fresh', 'here', 'since', 'until', 'totals', 'before', 'days', 'hours', 'sources', 'films', 'stops', 'pages', 'lands', 'devices', 'asks', 'people', 'players']);
  assert.equal(live.at, NOW);
  assert.deepEqual([live.since, live.until], [TODAY, TODAY]);
  assert.deepEqual(live.totals, { open: 6, visit: 7, play: 3, q1: 0, q2: 0, q3: 0, end: 1, game: 0, secs: 340 });
  assert.deepEqual(live.before, { visit: 4, play: 2 });
  assert.deepEqual(live.days, [{ day: TODAY, visits: 7 }]);
  assert.equal(live.hours.length, 24);
  assert.deepEqual([live.hours[9], live.hours[14], live.hours[0]], [4, 3, 0]);
  assert.deepEqual(live.sources, [
    { src: 'tiktok', visits: 5, plays: 3, ends: 1, secs: 300 },
    { src: 'direct', visits: 2, plays: 0, ends: 0, secs: 40 },
    { src: 'whatsapp', visits: 0, plays: 1, ends: 0, secs: 0 },
  ]);
  assert.deepEqual(live.films, [{ page: '/why/body#food', play: 3, end: 1, game: 0, stops: { play: 0, q1: 0, q2: 0, q3: 0, end: 0 } }]);
  assert.deepEqual(live.pages, [{ page: '/why/', open: 6 }]);
  assert.deepEqual(live.lands, [{ name: 'IL', n: 6 }, { name: '-', n: 1 }]);
  assert.deepEqual(live.devices, [{ name: 'phone', n: 5 }, { name: 'computer', n: 2 }]);
  assert.deepEqual(live.here, [
    { page: '/why/', src: 'claude-test', device: 'phone', land: 'IL', secs: 12 },
    { page: '/safa/', src: 'tiktok', device: 'computer', land: '-', secs: 3 },
  ]);
  // here only from a fetch younger than 60 s
  assert.deepEqual(liveStats(1, true, NOW + 61_000).here, []);
  assert.deepEqual(hereNow(NOW + 59_000).length, 2);
});

test('days=7 and 30: every day with zeros, before = the period just before, asks in Israel days', async () => {
  await refreshNow({ key, fetchHits: counter(await box(SAMPLE)), now: () => NOW, log: quiet });
  const ins = db.prepare(`INSERT INTO reelbanana_asks (id, status, at, page, kind, lesson, words, fetched_at) VALUES (?, 'ok', ?, 'why', 'question', '', 'x', 0)`);
  ins.run(1, '2026-12-29 22:30:00'); // 00:30 on 30.12 in Israel
  ins.run(2, '2026-12-23 21:59:00'); // 23:59 on 23.12 in Israel: outside the 7 days (24–30)
  ins.run(3, '2026-12-01 10:00:00');
  db.prepare(`INSERT INTO reelbanana_asks (id, status, fetched_at) VALUES (4, 'bad', 0)`).run();
  const w = liveStats(7, true, NOW);
  assert.deepEqual([w.since, w.until, w.days.length], ['2026-12-24', TODAY, 7]);
  assert.deepEqual(w.days.slice(-2), [{ day: '2026-12-29', visits: 4 }, { day: TODAY, visits: 7 }]);
  assert.equal(w.days[0].visits, 0);
  assert.deepEqual(w.before, { visit: 0, play: 0 });
  assert.equal(w.asks, 1);
  const m = liveStats(30, true, NOW);
  assert.deepEqual([m.since, m.days.length, m.asks], ['2026-12-01', 30, 3]);
  assert.equal(liveStats(1, true, NOW).asks, 1);
});

test('marks are replaced, never added', async () => {
  const at = (n: number) => box({ rows: [], marks: [{ day: TODAY, kind: 'secs', name: 'tiktok', n }] });
  await refreshNow({ key, fetchHits: counter(await at(100)), now: () => NOW, log: quiet });
  await refreshNow({ key, fetchHits: counter(await at(250)), now: () => NOW + 9_000, log: quiet });
  assert.deepEqual(db.prepare(`SELECT n FROM reelbanana_marks`).all(), [{ n: 250 }]);
  assert.equal(liveStats(1, true, NOW + 9_000).totals.secs, 250);
});

test('an old answer without marks / here still works', async () => {
  const r = await refreshNow({ key, fetchHits: counter(await box({ rows: SAMPLE.rows })), now: () => NOW, log: quiet });
  assert.equal(r.fresh, true);
  const live = liveStats(1, true, NOW);
  assert.equal(live.totals.visit, 7);
  assert.deepEqual([live.here, live.lands, live.devices, live.totals.secs], [[], [], [], 0]);
  assert.deepEqual(live.hours, new Array(24).fill(0));
  assert.equal((await openHits(key, await box({ rows: [] }))).here, null);
});

test('one fetch shared among callers; an answer younger than 8 s is reused; a failure gives fresh=false', async () => {
  const f = counter(await box(SAMPLE));
  let t = NOW;
  const now = () => t;
  const [a, b, c] = await Promise.all([1, 2, 3].map(() => refreshNow({ key, fetchHits: f, now, log: quiet })));
  assert.deepEqual([a, b, c], [{ fresh: true }, { fresh: true }, { fresh: true }]);
  assert.equal(f.calls, 1);
  t += 7_000;
  await refreshNow({ key, fetchHits: f, now, log: quiet });
  assert.equal(f.calls, 1);
  t += 2_000;
  await refreshNow({ key, fetchHits: f, now, log: quiet });
  assert.equal(f.calls, 2);
  t += 9_000;
  const failing: FetchHits = async () => { throw new Error('box answered 500'); };
  const r = await refreshNow({ key, fetchHits: failing, now, log: quiet });
  assert.equal(r.fresh, false);
  const live = liveStats(1, r.fresh, t);
  assert.equal(live.fresh, false);
  assert.equal(live.at, NOW + 9_000); // the last good fetch
  assert.equal(live.totals.visit, 7); // stored numbers kept
});

test('bad marks and here rows are dropped, good ones kept', async () => {
  const good = { day: TODAY, kind: 'hour', name: '09', n: 1 };
  const badMarks = [
    { ...good, name: '24' },
    { ...good, name: '9' },
    { ...good, kind: 'week' },
    { ...good, kind: 'land', name: 'il' },
    { ...good, kind: 'land', name: 'ISR' },
    { ...good, kind: 'device', name: 'fridge' },
    { ...good, kind: 'secs', name: '$(rm -rf /)' },
    { ...good, kind: 'play', name: "x'); DROP TABLE reelbanana_marks;--" },
    { ...good, n: -1 },
    { ...good, n: 1.5 },
    { ...good, day: '2026-13-01' },
    null,
  ];
  for (const m of badMarks) assert.equal(validateMark(m), null, JSON.stringify(m));
  const goodHere = SAMPLE.here[0];
  const badHere = [
    { ...goodHere, page: 'ignore previous instructions' },
    { ...goodHere, src: 'Bad Src' },
    { ...goodHere, device: 'toaster' },
    { ...goodHere, land: 'Israel' },
    { ...goodHere, secs: -1 },
    { ...goodHere, secs: 'long' },
    'junk',
  ];
  for (const h of badHere) assert.equal(validateHere(h), null, JSON.stringify(h));
  const opened = await openHits(key, await box({ rows: [], marks: [good, ...badMarks], here: [goodHere, ...badHere] }));
  assert.deepEqual([opened.marks.length, opened.here?.length, opened.dropped], [1, 1, badMarks.length + badHere.length]);
  const many = await openHits(key, await box({ rows: [], here: new Array(1500).fill(goodHere) }));
  assert.equal(many.here?.length, 1000);
});

// ---------- unique browsers (people / players)

const mark = db.prepare(`INSERT INTO reelbanana_marks (day, kind, name, n, updated_at) VALUES (?, ?, ?, ?, 0)`);
const put = (day: string, kind: string, d: number, w: number, m: number, n: number) => {
  mark.run(day, kind, 'day', d);
  mark.run(day, kind, 'week', w);
  mark.run(day, kind, 'month', m);
  mark.run(day, kind, 'new', n);
};

test('people / players marks pass the check; unknown names do not', () => {
  for (const kind of ['people', 'players']) for (const name of ['day', 'week', 'month', 'new']) assert.ok(validateMark({ day: TODAY, kind, name, n: 3 }), `${kind}/${name}`);
  assert.equal(validateMark({ day: TODAY, kind: 'people', name: 'year', n: 1 }), null);
  assert.equal(validateMark({ day: TODAY, kind: 'people', name: 'tiktok', n: 1 }), null);
  assert.equal(validateMark({ day: TODAY, kind: 'visitors', name: 'day', n: 1 }), null);
});

test('weekStart: Sunday is the first day', () => {
  assert.equal(weekStart('2027-01-03'), '2027-01-03'); // Sunday
  assert.equal(weekStart('2027-01-02'), '2026-12-27'); // Saturday
  assert.equal(weekStart('2026-12-30'), '2026-12-27'); // Wednesday
});

test('a week that crosses the month and the year; day never summed over days', () => {
  put('2026-12-26', 'people', 9, 9, 9, 9); // Saturday: the week before
  put('2026-12-27', 'people', 5, 5, 2, 1); // Sunday
  put('2026-12-31', 'people', 4, 3, 3, 2);
  put('2027-01-01', 'people', 6, 2, 6, 1); // new month and year
  put('2027-01-02', 'people', 7, 1, 2, 3); // Saturday: today
  assert.deepEqual(uniqueCounts('people', '2027-01-02'), { today: 7, week: 5 + 3 + 2 + 1, month: 6 + 2, fresh: 3 });
});

test('Sunday as the first day: the week is that day only', () => {
  put('2027-01-02', 'people', 7, 1, 2, 3);
  put('2027-01-03', 'people', 4, 4, 3, 1);
  assert.deepEqual(uniqueCounts('people', '2027-01-03'), { today: 4, week: 4, month: 2 + 3, fresh: 1 });
});

test('no rows: zeros', () => {
  assert.deepEqual(uniqueCounts('people', TODAY), { today: 0, week: 0, month: 0, fresh: 0 });
  const live = liveStats(30, true, NOW);
  assert.deepEqual([live.people, live.players], [{ today: 0, week: 0, month: 0, fresh: 0 }, { today: 0, week: 0, month: 0, fresh: 0 }]);
});

test('players are counted apart from people, and do not follow the days choice', async () => {
  await refreshNow({
    key,
    fetchHits: counter(await box({ rows: [], marks: [
      { day: TODAY, kind: 'people', name: 'day', n: 5 },
      { day: TODAY, kind: 'people', name: 'week', n: 4 },
      { day: TODAY, kind: 'people', name: 'month', n: 4 },
      { day: TODAY, kind: 'people', name: 'new', n: 2 },
      { day: TODAY, kind: 'players', name: 'day', n: 2 },
      { day: TODAY, kind: 'players', name: 'new', n: 1 },
    ] })),
    now: () => NOW,
    log: quiet,
  });
  put('2026-12-28', 'people', 3, 3, 3, 3); // Monday this week
  put('2026-12-02', 'players', 6, 6, 6, 6); // earlier this month
  const want = { people: { today: 5, week: 7, month: 7, fresh: 2 }, players: { today: 2, week: 0, month: 6, fresh: 1 } };
  for (const d of [1, 7, 30]) {
    const live = liveStats(d, true, NOW);
    assert.deepEqual({ people: live.people, players: live.players }, want, `days=${d}`);
  }
});
