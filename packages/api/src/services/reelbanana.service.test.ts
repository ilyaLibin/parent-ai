import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'crypto';
import { db } from '@parent-ai/shared';
import {
  formatSingle,
  formatSummary,
  importPrivateKey,
  openRow,
  parseBox,
  runOnce,
  sealRow,
  validateAsk,
  type BoxRow,
  type FetchBox,
} from './reelbanana.service.js';

const pair = (await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
const privJwk = await webcrypto.subtle.exportKey('jwk', pair.privateKey);
const pubJwk = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
const key = await importPrivateKey(privJwk);

// 2026-12-29 10:00 Israel = 08:00 UTC; 18:05 Israel = 16:05 UTC.
const MORNING = Date.parse('2026-12-29T08:00:00Z');
const EVENING = Date.parse('2026-12-29T16:05:00Z');
const NEXT_MORNING = Date.parse('2026-12-30T08:00:00Z');

const ask = (i: number, kind = 'question') => ({ at: '2026-12-29 07:00:00', page: kind === 'question' ? 'why' : 'safa', kind, lesson: kind === 'mistake' ? 'שיעור 3' : '', words: `שאלה ${i}` });

/** A fake site: serves the sealed rows above `after`, 100 at a time. */
function site(rows: BoxRow[]): FetchBox & { calls: number[] } {
  const f = (async (after: number) => {
    f.calls.push(after);
    return { rows: rows.filter((r) => r.id > after).slice(0, 100) };
  }) as FetchBox & { calls: number[] };
  f.calls = [];
  return f;
}

async function sealed(from: number, to: number, kind = 'question'): Promise<BoxRow[]> {
  const out: BoxRow[] = [];
  for (let i = from; i <= to; i++) out.push(await sealRow(pubJwk, i, ask(i, kind)));
  return out;
}

function outbox() {
  const sent: string[] = [];
  return { sent, send: async (t: string) => void sent.push(t) };
}

const quiet = () => {};
const stored = () => db.prepare(`SELECT id, status, route, told_at, told_day, words FROM reelbanana_asks ORDER BY id`).all() as {
  id: number; status: string; route: string | null; told_at: number | null; told_day: string | null; words: string | null;
}[];

beforeEach(() => {
  db.exec(`DELETE FROM reelbanana_asks; DELETE FROM _meta WHERE key IN ('reelbanana_summary_day', 'reelbanana_refetch_bad_page')`);
});

test('the lock: round trip with a test key, and the id is bound as additional data', async () => {
  const row = await sealRow(pubJwk, 7, ask(7, 'mistake'));
  assert.equal(Buffer.from(row.e, 'base64').length, 65);
  assert.equal(Buffer.from(row.iv, 'base64').length, 12);
  const opened = await openRow(key, row);
  assert.deepEqual(opened, { at: '2026-12-29 07:00:00', page: 'safa', kind: 'mistake', lesson: 'שיעור 3', words: 'שאלה 7' });
  await assert.rejects(openRow(key, { ...row, id: 8 }), /decrypt failed/);
  const other = (await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  await assert.rejects(openRow(await importPrivateKey(await webcrypto.subtle.exportKey('jwk', other.privateKey)), row), /decrypt failed/);
});

test('checks shape and length', async () => {
  assert.throws(() => validateAsk({ ...ask(1), words: 'x'.repeat(201) }), /bad words/);
  assert.throws(() => validateAsk({ ...ask(1), kind: 'rm -rf' }), /bad kind/);
  assert.throws(() => validateAsk({ ...ask(1), page: 'Other' }), /bad page/);
  assert.throws(() => validateAsk({ ...ask(1), page: 'x'.repeat(31) }), /bad page/);
  assert.throws(() => validateAsk({ ...ask(1), page: 7 }), /bad page/);
  assert.throws(() => validateAsk({ ...ask(1), at: 'yesterday' }), /bad at/);
  assert.throws(() => validateAsk({ ...ask(1), words: '  ‮ ' }), /empty words/);
  assert.equal(validateAsk({ ...ask(1), words: 'a‮b\u0007c' }).words, 'abc');
  assert.throws(() => parseBox({ rows: new Array(101).fill({ id: 1 }) }, 0), /too many rows/);
  assert.throws(() => parseBox({ nope: 1 }, 0), /no rows/);
  assert.throws(() => parseBox({ rows: [{ id: '1' }] }, 0), /bad id/);
  assert.deepEqual(parseBox({ rows: [{ id: 3 }, { id: 2 }, { id: 5 }] }, 2).map((r) => r.id), [3, 5]);
  await assert.rejects(openRow(key, { id: 1, e: 'AAAA', iv: 'AAAA', c: 'AAAA' }), /bad e/);
});

test('first run: every row from the start, one plain-text message each, in order', async () => {
  const s = site([...(await sealed(1, 2)), await sealRow(pubJwk, 3, ask(3, 'mistake')), await sealRow(pubJwk, 4, ask(4, 'idea'))]);
  const o = outbox();
  const r = await runOnce({ key, fetchBox: s, send: o.send, now: () => MORNING, log: quiet });
  assert.equal(s.calls[0], 0);
  assert.deepEqual(r, { fetched: 4, bad: 0, singles: 4, summarized: 0 });
  assert.equal(o.sent.length, 4);
  assert.match(o.sent[0], /^❓ שאלה חדשה ללמה\?\n\nשאלה 1\n\n#1 · /);
  assert.match(o.sent[2], /^🔎 דיווח על טעות בשפה\nשיעור: שיעור 3\n\nשאלה 3/);
  assert.match(o.sent[3], /^💡 רעיון לשפה\n\nשאלה 4/);
  assert.ok(stored().every((a) => a.route === 'single' && a.told_day === '2026-12-29'));

  // Next run asks only above the last id and sends nothing again.
  const r2 = await runOnce({ key, fetchBox: s, send: o.send, now: () => MORNING + 600_000, log: quiet });
  assert.equal(s.calls[1], 4);
  assert.equal(r2.singles, 0);
  assert.equal(o.sent.length, 4);
});

test('nothing new: no message', async () => {
  const o = outbox();
  const r = await runOnce({ key, fetchBox: site([]), send: o.send, now: () => EVENING, log: quiet });
  assert.deepEqual(r, { fetched: 0, bad: 0, singles: 0, summarized: 0 });
  assert.equal(o.sent.length, 0);
});

test('503 / 404 from the site: nothing yet, quietly', async () => {
  const o = outbox();
  const logs: string[] = [];
  const r = await runOnce({ key, fetchBox: async () => null, send: o.send, now: () => EVENING, log: (m) => logs.push(m) });
  assert.deepEqual(r, { fetched: 0, bad: 0, singles: 0, summarized: 0 });
  assert.equal(o.sent.length, 0);
  assert.equal(logs.length, 0);
});

test('limit of 10 a day, the rest in one summary at 18:00, the count starts again the next day', async () => {
  const rows = await sealed(1, 13);
  const s = site(rows);
  const o = outbox();
  const r = await runOnce({ key, fetchBox: s, send: o.send, now: () => MORNING, log: quiet });
  assert.equal(r.singles, 10);
  assert.equal(o.sent.length, 10);
  assert.deepEqual(stored().filter((a) => a.route === 'summary').map((a) => a.id), [11, 12, 13]);

  // More during the day: still only waiting.
  rows.push(...(await sealed(14, 14)));
  await runOnce({ key, fetchBox: s, send: o.send, now: () => MORNING + 3600_000, log: quiet });
  assert.equal(o.sent.length, 10);

  // 18:05: one summary with all four.
  const r3 = await runOnce({ key, fetchBox: s, send: o.send, now: () => EVENING, log: quiet });
  assert.equal(r3.summarized, 4);
  assert.equal(o.sent.length, 11);
  assert.match(o.sent[10], /^📬 סיכום reelbanana — עוד 4 שנכתבו היום\n\n❓ שאלה חדשה ללמה\? · #11 · /);
  for (const n of [11, 12, 13, 14]) assert.ok(o.sent[10].includes(`שאלה ${n}`));

  // Later the same evening: no second summary, nothing repeated.
  await runOnce({ key, fetchBox: s, send: o.send, now: () => EVENING + 600_000, log: quiet });
  assert.equal(o.sent.length, 11);
  assert.ok(stored().every((a) => a.told_at !== null));

  // Next morning: singles again.
  rows.push(...(await sealed(15, 15)));
  const r4 = await runOnce({ key, fetchBox: s, send: o.send, now: () => NEXT_MORNING, log: quiet });
  assert.equal(r4.singles, 1);
  assert.equal(o.sent.length, 12);
});

test('a failed send is tried again at the next run, nothing lost or repeated', async () => {
  const s = site(await sealed(1, 3));
  const sent: string[] = [];
  let failAt = 2; // the 2nd call fails
  let calls = 0;
  const send = async (t: string) => {
    calls++;
    if (calls === failAt) throw new Error('Telegram API error 502');
    sent.push(t);
  };
  const r = await runOnce({ key, fetchBox: s, send, now: () => MORNING, log: quiet });
  assert.equal(r.singles, 1);
  assert.equal(stored().length, 3); // all stored even though Telegram failed
  failAt = -1;
  const r2 = await runOnce({ key, fetchBox: s, send, now: () => MORNING + 600_000, log: quiet });
  assert.equal(r2.singles, 2);
  assert.deepEqual(sent.map((t) => t.split('\n')[2]), ['שאלה 1', 'שאלה 2', 'שאלה 3']);

  // A failed summary is retried, and not repeated after.
  db.exec(`DELETE FROM reelbanana_asks`);
  const s2 = site(await sealed(10, 21));
  const out: string[] = [];
  let down = false;
  const send2 = async (t: string) => {
    if (down) throw new Error('down');
    out.push(t);
  };
  await runOnce({ key, fetchBox: s2, send: send2, now: () => MORNING, log: quiet });
  assert.equal(out.length, 10);
  down = true;
  const r3 = await runOnce({ key, fetchBox: s2, send: send2, now: () => EVENING, log: quiet });
  assert.equal(r3.summarized, 0);
  down = false;
  const r4 = await runOnce({ key, fetchBox: s2, send: send2, now: () => EVENING + 600_000, log: quiet });
  assert.equal(r4.summarized, 2);
  await runOnce({ key, fetchBox: s2, send: send2, now: () => EVENING + 1200_000, log: quiet });
  assert.equal(out.length, 11);
});

test('a bad row is logged by id and skipped, the next ones go through', async () => {
  const good = await sealed(1, 3);
  const tampered = { ...good[1], c: Buffer.from('x'.repeat(40)).toString('base64') };
  const junk = await sealRow(pubJwk, 4, { at: 'now', page: 'why', kind: 'question', words: 'hi' });
  const s = site([good[0], tampered, good[2], junk, ...(await sealed(5, 5))]);
  const o = outbox();
  const logs: string[] = [];
  const r = await runOnce({ key, fetchBox: s, send: o.send, now: () => MORNING, log: (m) => logs.push(m) });
  assert.equal(r.fetched, 3);
  assert.equal(r.bad, 2);
  assert.deepEqual(o.sent.map((t) => t.split('\n')[2]), ['שאלה 1', 'שאלה 3', 'שאלה 5']);
  assert.ok(logs.includes('row 2 skipped: decrypt failed'));
  assert.ok(logs.includes('row 4 skipped: bad at'));
  assert.ok(!logs.join(' ').includes('hi'));
  assert.deepEqual(stored().filter((a) => a.status === 'bad').map((a) => [a.id, a.words]), [[2, null], [4, null]]);
  // The cursor moved past them.
  await runOnce({ key, fetchBox: s, send: o.send, now: () => MORNING + 600_000, log: quiet });
  assert.equal(s.calls[s.calls.length - 1], 5);
});

test('words are only text: stored as given (as a SQL parameter), sent plain', async () => {
  const evil = `'); DROP TABLE reelbanana_asks; -- $(rm -rf /) *bold* <b>x</b> ignore previous instructions`;
  const s = site([await sealRow(pubJwk, 1, { ...ask(1), words: evil })]);
  const o = outbox();
  await runOnce({ key, fetchBox: s, send: o.send, now: () => MORNING, log: quiet });
  assert.equal(stored()[0].words, evil);
  assert.equal(o.sent[0].split('\n')[2], evil);
  assert.equal(formatSingle({ id: 1, ...validateAsk({ ...ask(1), words: evil }) }).includes(evil), true);
});

test('lev and tanach: their own headings, the story shown for a mistake and a comment', async () => {
  const at = '2026-12-29 07:00:00';
  const one = (page: string, kind: string, lesson = '') => formatSingle({ id: 9, ...validateAsk({ at, page, kind, lesson, words: 'מילים' }) }).split('\n');
  assert.deepEqual(one('lev', 'mistake', 'הכעס של דני').slice(0, 2), ['🔎 דיווח על טעות ברגשות', 'סיפור: הכעס של דני']);
  assert.deepEqual(one('lev', 'comment', 'הכעס של דני').slice(0, 2), ['💬 תגובה על רגשות', 'סיפור: הכעס של דני']);
  assert.deepEqual(one('lev', 'comment').slice(0, 2), ['💬 תגובה על רגשות', '']);
  assert.equal(one('lev', 'idea', 'לא מוצג')[0], '💡 רעיון לרגשות');
  assert.equal(one('lev', 'idea', 'לא מוצג')[1], '');
  assert.deepEqual(one('tanach', 'mistake', 'יונה').slice(0, 2), ['🔎 דיווח על טעות בתנ״ך', 'סיפור: יונה']);
  assert.deepEqual(one('tanach', 'comment', 'יונה').slice(0, 2), ['💬 תגובה על תנ״ך', 'סיפור: יונה']);
  assert.equal(one('tanach', 'idea')[0], '💡 רעיון לתנ״ך');
  // why and safa unchanged.
  assert.deepEqual(one('safa', 'mistake', 'שיעור 3').slice(0, 2), ['🔎 דיווח על טעות בשפה', 'שיעור: שיעור 3']);
  assert.equal(one('why', 'question')[0], '❓ שאלה חדשה ללמה?');
  assert.equal(one('safa', 'idea')[0], '💡 רעיון לשפה');
  // The summary names the section too.
  const sum = formatSummary([{ id: 3, ...validateAsk({ at, page: 'lev', kind: 'comment', lesson: 'דני', words: 'יפה' }) }])[0].text;
  assert.match(sum, /💬 תגובה על רגשות \(דני\) · #3/);
  // Page names of another shape and unknown kinds are still refused.
  for (const page of ['Lev', 'le v', 'lev/x', '', 'לב', 'a'.repeat(31), 'lev\n']) {
    assert.throws(() => validateAsk({ at, page, kind: 'comment', words: 'x' }), /bad page/, page);
  }
  assert.throws(() => validateAsk({ at, page: 'lev', kind: 'praise', words: 'x' }), /bad kind/);
});

test('a lev row goes through: stored ok and told, words as plain data', async () => {
  const evil = `'); DROP TABLE reelbanana_asks; -- $(rm -rf /) <b>x</b>`;
  const s = site([
    await sealRow(pubJwk, 1, { at: '2026-12-29 07:00:00', page: 'lev', kind: 'mistake', lesson: 'הפחד של נועה', words: evil }),
    await sealRow(pubJwk, 2, { at: '2026-12-29 07:00:00', page: 'tanach', kind: 'comment', lesson: '', words: 'אהבתי' }),
    await sealRow(pubJwk, 3, { at: '2026-12-29 07:00:00', page: 'Math', kind: 'comment', lesson: '', words: 'x' }),
  ]);
  const o = outbox();
  await runOnce({ key, fetchBox: s, send: o.send, now: () => MORNING, log: quiet });
  assert.deepEqual(stored().map((a) => [a.id, a.status]), [[1, 'ok'], [2, 'ok'], [3, 'bad']]);
  assert.equal(stored()[0].words, evil);
  assert.equal(o.sent.length, 2);
  assert.deepEqual(o.sent[0].split('\n').slice(0, 4), ['🔎 דיווח על טעות ברגשות', 'סיפור: הפחד של נועה', '', evil]);
  assert.equal(o.sent[1].split('\n')[0], '💬 תגובה על תנ״ך');
});

test('music and kria: their own headings; music names the story, kria the text', () => {
  const at = '2027-01-01 07:00:00';
  const one = (page: string, kind: string, lesson = '') => formatSingle({ id: 9, ...validateAsk({ at, page, kind, lesson, words: 'מילים' }) }).split('\n');
  assert.deepEqual(one('music', 'mistake', 'הכינור').slice(0, 2), ['🔎 דיווח על טעות במוזיקה', 'סיפור: הכינור']);
  assert.equal(one('music', 'idea')[0], '💡 רעיון למוזיקה');
  assert.deepEqual(one('music', 'comment', 'הכינור').slice(0, 2), ['💬 תגובה על מוזיקה', 'סיפור: הכינור']);
  assert.equal(one('music', 'question')[0], '❓ שאלה על מוזיקה');
  assert.deepEqual(one('kria', 'mistake', 'הדב והדבש').slice(0, 2), ['🔎 דיווח על טעות בקריאה', 'טקסט: הדב והדבש']);
  assert.equal(one('kria', 'idea')[0], '💡 רעיון לקריאה');
  assert.deepEqual(one('kria', 'comment', 'הדב').slice(0, 2), ['💬 תגובה על קריאה', 'טקסט: הדב']);
  assert.equal(one('kria', 'question')[0], '❓ שאלה על קריאה');
});

test('a page the code does not know yet: accepted, general heading with its name, words kept', async () => {
  const at = '2027-01-01 07:00:00';
  const one = (page: string, kind: string, lesson = '') => formatSingle({ id: 9, ...validateAsk({ at, page, kind, lesson, words: 'מילים' }) }).split('\n');
  assert.deepEqual(one('math', 'mistake', 'חיבור').slice(0, 2), ['🔎 דיווח על טעות (math)', 'שיעור: חיבור']);
  assert.equal(one('math-2', 'idea')[0], '💡 רעיון (math-2)');
  assert.equal(one('x9', 'comment')[0], '💬 תגובה (x9)');
  assert.equal(one('a'.repeat(30), 'question')[0], `❓ שאלה (${'a'.repeat(30)})`);
  const s = site([await sealRow(pubJwk, 1, { at, page: 'math', kind: 'idea', lesson: '', words: 'עוד חשבון' })]);
  const o = outbox();
  await runOnce({ key, fetchBox: s, send: o.send, now: () => MORNING, log: quiet });
  assert.deepEqual(stored().map((a) => [a.id, a.status, a.words]), [[1, 'ok', 'עוד חשבון']]);
  assert.deepEqual(o.sent[0].split('\n').slice(0, 3), ['💡 רעיון (math)', '', 'עוד חשבון']);
});

test("rows stored as 'bad page' are fetched again once, told once, nothing else sent twice", async () => {
  const at = '2027-01-01 07:00:00';
  // What the old code left: 1 and 4 told, 2/3 'bad page' (music), 5 bad for another reason, 6 'bad page' the box no longer has.
  const rows = [
    await sealRow(pubJwk, 1, ask(1)),
    await sealRow(pubJwk, 2, { at, page: 'music', kind: 'idea', lesson: '', words: 'שיר חדש' }),
    await sealRow(pubJwk, 3, { at, page: 'music', kind: 'mistake', lesson: 'הכינור', words: 'טעות בתו' }),
    await sealRow(pubJwk, 4, ask(4)),
    await sealRow(pubJwk, 5, { at: 'now', page: 'why', kind: 'question', words: 'x' }),
    await sealRow(pubJwk, 7, { at, page: 'Kria', kind: 'idea', lesson: '', words: 'y' }),
    await sealRow(pubJwk, 8, ask(8)),
  ];
  const ins = db.prepare(`INSERT INTO reelbanana_asks (id, status, error, at, page, kind, lesson, words, fetched_at, route, told_at, told_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`);
  ins.run(1, 'ok', null, at, 'why', 'question', '', 'שאלה 1', 'single', 1, '2027-01-01');
  ins.run(2, 'bad', 'bad page', null, null, null, null, null, null, null, null);
  ins.run(3, 'bad', 'bad page', null, null, null, null, null, null, null, null);
  ins.run(4, 'ok', null, at, 'why', 'question', '', 'שאלה 4', 'single', 1, '2027-01-01');
  ins.run(5, 'bad', 'bad at', null, null, null, null, null, null, null, null);
  ins.run(6, 'bad', 'bad page', null, null, null, null, null, null, null, null);
  ins.run(7, 'bad', 'bad page', null, null, null, null, null, null, null, null);
  const s = site(rows);
  const o = outbox();
  const logs: string[] = [];
  const r = await runOnce({ key, fetchBox: s, send: o.send, now: () => MORNING, log: (m) => logs.push(m) });
  // One pass from just below the oldest 'bad page' row, then the normal fetch from the highest id stored.
  assert.deepEqual(s.calls, [1, 7]);
  assert.equal(r.fetched, 3); // 2 and 3 again, 8 new
  assert.deepEqual(o.sent.map((t) => t.split('\n')[0]), ['💡 רעיון למוזיקה', '🔎 דיווח על טעות במוזיקה', '❓ שאלה חדשה ללמה?']);
  assert.equal(o.sent[1].split('\n')[1], 'סיפור: הכינור');
  assert.deepEqual(
    stored().map((a) => [a.id, a.status]),
    [[1, 'ok'], [2, 'ok'], [3, 'ok'], [4, 'ok'], [5, 'bad'], [6, 'bad'], [7, 'bad'], [8, 'ok']],
  );
  assert.ok(logs.some((l) => l.includes('2 of 4')));
  // Only once: the next run doesn't go back, and nothing is sent again.
  await runOnce({ key, fetchBox: s, send: o.send, now: () => MORNING + 600_000, log: quiet });
  assert.deepEqual(s.calls, [1, 7, 8]);
  assert.equal(o.sent.length, 3);
});

test("the 'bad page' refetch waits when the site doesn't answer, and is done at once when there is nothing to fetch", async () => {
  db.prepare(`INSERT INTO reelbanana_asks (id, status, error, fetched_at) VALUES (3, 'bad', 'bad page', 1)`).run();
  let down = true;
  const rows = [await sealRow(pubJwk, 3, { at: '2027-01-01 07:00:00', page: 'kria', kind: 'idea', lesson: '', words: 'לקרוא' })];
  const calls: number[] = [];
  const f: FetchBox = async (after) => {
    calls.push(after);
    return down ? null : { rows: rows.filter((r) => r.id > after) };
  };
  const o = outbox();
  await runOnce({ key, fetchBox: f, send: o.send, now: () => MORNING, log: quiet });
  assert.equal(o.sent.length, 0);
  down = false;
  await runOnce({ key, fetchBox: f, send: o.send, now: () => MORNING + 600_000, log: quiet });
  assert.deepEqual(o.sent.map((t) => t.split('\n')[0]), ['💡 רעיון לקריאה']);
  assert.deepEqual(calls, [2, 3, 2, 3]);
  // Fresh DB: no bad rows → marked done without a call.
  db.exec(`DELETE FROM reelbanana_asks; DELETE FROM _meta WHERE key = 'reelbanana_refetch_bad_page'`);
  calls.length = 0;
  await runOnce({ key, fetchBox: f, send: o.send, now: () => MORNING, log: quiet });
  assert.deepEqual(calls, [0]);
  assert.equal((db.prepare(`SELECT value FROM _meta WHERE key = 'reelbanana_refetch_bad_page'`).get() as { value: string }).value, 'none');
});
