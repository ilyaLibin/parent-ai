import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createHunt, createCronJob, updateHunt, getHunt, getHuntRun, getHuntSkill, listHuntRuns, listHuntListings,
  pendingHuntFeedback, getCronJob, huntByMessage,
} from '@parent-ai/shared';
import {
  setHuntDeps, startHuntRun, pollHuntRuns, handleHuntReply, checkMissedHuntRuns, type HuntDeps,
} from './hunt.service.js';
import { parseHuntReport, withOwnerNotes, OWNER_NOTES_HEADING } from './hunt.prompt.js';
import { isFoundReply, splitMessage } from './hunt.format.js';
import type { BrowserTaskSummary } from './browser-runner.client.js';

process.env.TELEGRAM_CHAT_ID ??= '42';

const SKILL = '# Skill\n\n## Sites\n1. Yad2 — search "מחסן עץ"\n2. Homeless\n\n## Run log\n';

function fake(now = Date.now()) {
  const sent: { id: number; text: string; keyboard?: unknown }[] = [];
  const submitted: { prompt: string; opts: unknown }[] = [];
  const tasks = new Map<number, BrowserTaskSummary>();
  let nextTask = 100;
  let nextMsg = 1000 + Math.floor(Math.random() * 1e6);
  const clock = { now };
  const deps: Partial<HuntDeps> = {
    runnerConfigured: () => true,
    submit: async (_chat, prompt, opts = {}) => {
      submitted.push({ prompt, opts });
      const id = nextTask++;
      tasks.set(id, { id, status: 'running', prompt, result: null, question: null, updatedAt: 0 });
      return { id, status: 'running' };
    },
    getTask: async (id) => tasks.get(id) ?? null,
    send: async (text, keyboard) => {
      const id = nextMsg++;
      sent.push({ id, text, keyboard });
      return id;
    },
    now: () => clock.now,
  };
  setHuntDeps(deps);
  const finish = (taskId: number, status: string, result: string) => tasks.set(taskId, { ...tasks.get(taskId)!, status, result });
  return { sent, submitted, tasks, finish, clock };
}

function newHunt(slug: string, opts: { cron?: boolean; createdAt?: number } = {}) {
  const h = createHunt({ slug, name: 'מחסן עץ', brief: 'wooden shed, north', skill: SKILL, now: opts.createdAt, endsAt: Date.now() + 100 * 86400_000 });
  if (opts.cron) {
    const job = createCronJob({ name: `hunt ${slug}`, schedule: '0 6 * * 0', endpoint: `/hunts/${h.id}/run`, method: 'POST', enabled: true });
    updateHunt(h.id, { cronJobId: job.id });
  }
  return getHunt(h.id)!;
}

const report = (o: Record<string, unknown> = {}) => 'סיימתי.\n```json\n' + JSON.stringify({
  summary: 'נבדקו 2 אתרים',
  sites: [{ name: 'Yad2', url: 'https://www.yad2.co.il/x', status: 'ok', listingsSeen: 5 }, { name: 'Facebook', status: 'login_required' }],
  listings: [
    { url: 'https://www.yad2.co.il/item/abc', site: 'Yad2', title: 'מחסן עץ 2x3', price: '2,500 ₪', location: 'כרמיאל', verdict: 'match', reason: 'עץ, בצפון' },
    { url: 'https://www.yad2.co.il/item/def', site: 'Yad2', title: 'מחסן כתר', price: '900 ₪', location: 'חיפה', verdict: 'rejected', reason: 'פלסטיק' },
    { url: 'javascript:alert(1)', title: 'bad', verdict: 'match' },
  ],
  learned: ['הוספתי את Homeless כי היו בו תוצאות'],
  feedbackApplied: [],
  skillChanged: true,
  skill: SKILL + '- 14.12: Yad2 worked with the north filter, Facebook needs a login\n',
  ...o,
}) + '\n```';

test('parseHuntReport: the last json block, invalid urls dropped, skill only when changed', () => {
  const r = parseHuntReport(report());
  assert.equal(r.sites.length, 2);
  assert.equal(r.sites[1].status, 'login_required');
  assert.deepEqual(r.listings.map((l) => l.verdict), ['match', 'rejected']);
  assert.ok(r.skill?.includes('Facebook needs a login'));
  assert.equal(parseHuntReport(report({ skillChanged: false })).skill, null);
  assert.throws(() => parseHuntReport('no report here'));
  // bare JSON without a fence still works
  assert.equal(parseHuntReport('{"summary":"x","sites":[],"listings":[]}').summary, 'x');
});

test('withOwnerNotes keeps one notes section and no duplicates', () => {
  const n = [{ id: 1, text: 'גם אתר X', createdAt: 0, appliedRunId: null }];
  const once = withOwnerNotes(SKILL, n);
  assert.equal(withOwnerNotes(once, n), once);
  assert.equal(once.split(OWNER_NOTES_HEADING).length, 2);
  assert.ok(withOwnerNotes(once, [...n, { id: 2, text: 'בלי מרכז', createdAt: 0, appliedRunId: null }]).includes('[#2] בלי מרכז'));
});

test('isFoundReply', () => {
  for (const t of ['נמצא', 'מצאתי!', 'קנינו אחד', 'עצור את החיפוש', 'stop', 'Found it']) assert.equal(isFoundReply(t), true, t);
  for (const t of ['תוסיף גם את אתר X', 'נמצאת שם עוד מודעה?', 'אל תעצור']) assert.equal(isFoundReply(t), false, t);
});

test('splitMessage keeps parts under the limit', () => {
  const parts = splitMessage(Array.from({ length: 50 }, (_, i) => `line ${i} ${'x'.repeat(80)}`).join('\n'), 1000);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= 1000));
});

test('a run: silent runner task, report stored, new skill version, match alerted once, digest sent', async () => {
  const f = fake();
  const hunt = newHunt('t-run');
  const r = await startHuntRun(hunt.id, 'manual');
  assert.equal(r.started, true);
  assert.deepEqual(f.submitted[0].opts, { silent: true, maxTurns: 150, timeoutMin: 45 });
  assert.ok(f.submitted[0].prompt.includes('Yad2 — search "מחסן עץ"'));
  const run = r.started ? r.run : null!;

  await pollHuntRuns(); // still running
  assert.equal(getHuntRun(run.id)!.status, 'running');
  f.finish(run.runnerTaskId!, 'done', report());
  await pollHuntRuns();

  const done = getHuntRun(run.id)!;
  assert.equal(done.status, 'done');
  assert.equal(done.skillVersionIn, 1);
  assert.equal(done.skillVersionOut, 2);
  assert.ok(getHuntSkill(hunt.id)!.content.includes('Facebook needs a login'));
  assert.equal(listHuntListings(hunt.id).length, 2);
  assert.equal(f.sent.length, 2); // match alert + digest
  assert.ok(f.sent[0].text.includes('נמצאה התאמה') && f.sent[0].text.includes('https://www.yad2.co.il/item/abc'));
  const digest = f.sent[1].text;
  if (process.env.SHOW_DIGEST) console.log(`${f.sent[0].text}\n-----\n${digest}`);
  for (const s of ['אתרים שנבדקו', 'Yad2 — 5 מודעות', 'דורש התחברות', 'נדחה: פלסטיק', 'מה למדתי השבוע', 'הוספתי את Homeless', 'גרסה 1 ← 2']) {
    assert.ok(digest.includes(s), s);
  }
  assert.deepEqual(huntByMessage(f.sent[1].id), { huntId: hunt.id, runId: run.id });

  // the same match next week: listed in the prompt as known, not alerted again
  const r2 = await startHuntRun(hunt.id, 'cron');
  assert.ok(f.submitted[1].prompt.includes('https://www.yad2.co.il/item/abc — match'));
  f.finish(r2.started ? r2.runnerTaskId : 0, 'done', report({ skillChanged: false, learned: [] }));
  await pollHuntRuns();
  assert.equal(f.sent.length, 3); // digest only
  assert.ok(f.sent[2].text.includes('אין התאמה חדשה'));
  assert.ok(f.sent[2].text.includes('בלי שינויים במיומנות'));
});

test('an owner reply becomes a skill note now and is applied by the next run; "נמצא" stops the hunt', async () => {
  const f = fake();
  const hunt = newHunt('t-reply', { cron: true });
  const r = await startHuntRun(hunt.id, 'manual');
  f.finish(r.started ? r.runnerTaskId : 0, 'done', report({ skillChanged: false }));
  await pollHuntRuns();
  const digestId = f.sent.at(-1)!.id;

  assert.equal(await handleHuntReply(123456789, 'x'), undefined); // not a hunt message
  const saved = await handleHuntReply(digestId, 'תוסיף גם את אתר agora');
  assert.equal(saved?.action, 'saved');
  assert.ok(getHuntSkill(hunt.id)!.content.includes('agora'));
  const fbId = pendingHuntFeedback(hunt.id)[0].id;

  const r2 = await startHuntRun(hunt.id, 'cron');
  assert.ok(f.submitted.at(-1)!.prompt.includes(`[#${fbId}] תוסיף גם את אתר agora`));
  f.finish(r2.started ? r2.runnerTaskId : 0, 'done', report({ feedbackApplied: [fbId], skill: SKILL + '6. agora.co.il\n' }));
  await pollHuntRuns();
  assert.equal(pendingHuntFeedback(hunt.id).length, 0);
  assert.ok(f.sent.at(-1)!.text.includes('ההנחיות שלך שיושמו'));

  const found = await handleHuntReply(f.sent.at(-1)!.id, 'מצאתי, תודה');
  assert.equal(found?.action, 'found');
  assert.equal(getHunt(hunt.id)!.status, 'found');
  assert.equal(getCronJob(hunt.cronJobId!)!.enabled, false);
  assert.equal((await startHuntRun(hunt.id, 'cron')).started, false);
});

test('failures and skips are alerted', async () => {
  const f = fake();
  const hunt = newHunt('t-fail');
  // runner failure
  const r = await startHuntRun(hunt.id, 'cron');
  f.finish(r.started ? r.runnerTaskId : 0, 'failed', 'stopped after 45 min');
  await pollHuntRuns();
  assert.equal(listHuntRuns(hunt.id)[0].status, 'failed');
  assert.ok(f.sent.at(-1)!.text.includes('נכשלה') && f.sent.at(-1)!.text.includes('stopped after 45 min'));
  // a report that can't be read
  const r2 = await startHuntRun(hunt.id, 'cron');
  f.finish(r2.started ? r2.runnerTaskId : 0, 'done', 'I could not finish.');
  await pollHuntRuns();
  assert.equal(listHuntRuns(hunt.id)[0].status, 'failed');
  assert.ok(f.sent.at(-1)!.text.includes('בלי דוח תקין'));
  // still running → the next one is skipped
  await startHuntRun(hunt.id, 'cron');
  const before = f.sent.length;
  const skipped = await startHuntRun(hunt.id, 'cron');
  assert.equal(skipped.started, false);
  assert.equal(skipped.run?.status, 'skipped');
  assert.equal(f.sent.length, before + 1);
  // runner not configured
  setHuntDeps({ ...f, runnerConfigured: () => false, send: async () => 1, now: () => Date.now() });
  const h2 = newHunt('t-noconf');
  const r3 = await startHuntRun(h2.id, 'cron');
  assert.equal(r3.started, false);
  assert.equal(listHuntRuns(h2.id)[0].status, 'failed');
});

test('a missed week is alerted and caught up; a paused schedule is not', async () => {
  const created = Date.now() - 8 * 86400_000;
  const f = fake(Date.now());
  const hunt = newHunt('t-missed', { cron: true, createdAt: created });
  // the cron row was created "now" in this test, so pretend it was created with the hunt
  const { db } = await import('@parent-ai/shared');
  db.prepare('UPDATE cron_jobs SET updated_at = ? WHERE id = ?').run(created, hunt.cronJobId);
  const paused = newHunt('t-paused', { cron: true, createdAt: created });
  db.prepare('UPDATE cron_jobs SET enabled = 0, updated_at = ? WHERE id = ?').run(created, paused.cronJobId);

  await checkMissedHuntRuns();
  const runs = listHuntRuns(hunt.id);
  assert.deepEqual(runs.map((r) => r.status).sort(), ['running', 'skipped']);
  assert.ok(f.sent.some((m) => m.text.includes('דולגה')));
  assert.equal(listHuntRuns(paused.id).length, 0);
  // no second alert on the next check
  const n = f.sent.length;
  await checkMissedHuntRuns();
  assert.equal(f.sent.length, n);
  assert.equal(listHuntRuns(hunt.id).length, 2);
});

test('a match alert that Telegram refused is sent again after the next run', async () => {
  const f = fake();
  const hunt = newHunt('t-tgdown');
  let down = true;
  const realSend = f.sent;
  setHuntDeps({
    runnerConfigured: () => true,
    submit: async (_c, prompt, opts = {}) => { f.submitted.push({ prompt, opts }); const id = 900 + f.submitted.length; f.tasks.set(id, { id, status: 'running', prompt, result: null, question: null, updatedAt: 0 }); return { id, status: 'running' }; },
    getTask: async (id) => f.tasks.get(id) ?? null,
    send: async (text) => { if (down) throw new Error('telegram down'); realSend.push({ id: 5_000_000 + realSend.length, text }); return 5_000_000 + realSend.length; },
  });
  const r = await startHuntRun(hunt.id, 'manual');
  f.finish(r.started ? r.runnerTaskId : 0, 'done', report());
  await pollHuntRuns();
  assert.equal(listHuntListings(hunt.id, { verdict: 'match' })[0].alertedAt, null);
  down = false;
  const r2 = await startHuntRun(hunt.id, 'manual');
  f.finish(r2.started ? r2.runnerTaskId : 0, 'done', report({ listings: [], skillChanged: false }));
  await pollHuntRuns();
  assert.ok(realSend.some((m) => m.text.includes('נמצאה התאמה')));
  assert.ok(listHuntListings(hunt.id, { verdict: 'match' })[0].alertedAt);
});

test('listing details are kept and shown for matches; the seed is a lumber-yard business, not a shed', async () => {
  const f = fake();
  const hunt = newHunt('t-details');
  const r = await startHuntRun(hunt.id, 'manual');
  f.finish(r.started ? r.runnerTaskId : 0, 'done', report({ listings: [
    { url: 'https://example.com/biz/1', site: 'Yad2', title: 'מחסן עצים פעיל למכירה', price: '1.2M ₪', location: 'עפולה', verdict: 'match', reason: 'מחסן עצים עם חיתוך', details: 'מחזור 4M, כולל מלאי ומלגזה, מבנה בשכירות' },
  ] }));
  await pollHuntRuns();
  assert.equal(listHuntListings(hunt.id)[0].details, 'מחזור 4M, כולל מלאי ומלגזה, מבנה בשכירות');
  assert.ok(f.sent.some((m) => m.text.includes('נמצאה התאמה') && m.text.includes('כולל מלאי ומלגזה')));
  assert.ok(f.sent.at(-1)!.text.includes('מחזור 4M'));
  const { LUMBER_BRIEF, LUMBER_SKILL } = await import('./hunt.seed.js');
  assert.ok(LUMBER_BRIEF.includes('קורות') && LUMBER_BRIEF.includes('rejected = מחסני עץ לגינה'));
  assert.ok(LUMBER_SKILL.includes('UNVERIFIED'));
});

test('a price hunt: offers stored as history, trend vs last week, a deal alerted, history in the next prompt', async () => {
  const f = fake();
  const h = createHunt({ slug: 't-flights', name: 'טיסות לתאילנד', brief: 'TLV-BKK family', skill: SKILL, kind: 'price', endsAt: Date.now() + 100 * 86400_000 });
  const priceReport = (offers: unknown[], o: Record<string, unknown> = {}) => '```json\n' + JSON.stringify({
    summary: 'בדקתי 3 אתרים', availability: 'אל על פתחה את דצמבר 2027; אתיחאד עדיין לא',
    sites: [{ name: 'Google Flights', status: 'ok', listingsSeen: 20 }, { name: 'Gulliver', status: 'blocked', note: 'דורש שמות נוסעים' }],
    offers, listings: [], learned: ['Google Flights מראה מחיר משפחתי עם מזוודות'], feedbackApplied: [], skillChanged: false, ...o,
  }) + '\n```';
  const ly = (total: number) => ({ airline: 'LY', route: 'TLV-BKK', stops: 0, label: 'אל על ישיר', departDate: '2027-12-20', returnDate: '2028-01-06', totalIls: total, baggageIncluded: true, url: 'https://www.google.com/travel/flights/x', source: 'Google Flights' });

  const r1 = await startHuntRun(h.id, 'manual');
  assert.ok(f.submitted.at(-1)!.prompt.includes('Scheduled price check'));
  assert.ok(f.submitted.at(-1)!.prompt.includes('this run sets the baseline'));
  f.finish(r1.started ? r1.runnerTaskId : 0, 'done', priceReport([ly(26000), { ...ly(19000), airline: 'EY', route: 'TLV-AUH-BKK', stops: 1, label: null, baggageIncluded: false }]));
  await pollHuntRuns();
  const d1 = f.sent.at(-1)!.text;
  for (const s of ['מעקב מחירים שבועי', '26,000 ₪', 'אין עדיין השבוע שעבר להשוואה', 'זמינות: אל על פתחה', 'לא נכנסו להשוואה', 'דורש שמות נוסעים', 'מה למדתי השבוע']) assert.ok(d1.includes(s), s);
  assert.equal(f.sent.filter((m) => m.text.includes('מחיר טוב')).length, 0); // baseline: no deal
  assert.equal(f.sent.at(-1)!.keyboard && JSON.stringify(f.sent.at(-1)!.keyboard).includes('עצור מעקב'), true);

  const r2 = await startHuntRun(h.id, 'cron');
  assert.ok(f.submitted.at(-1)!.prompt.includes('LY:TLV-BKK 26000 ILS'));
  f.finish(r2.started ? r2.runnerTaskId : 0, 'done', priceReport([ly(23000)]));
  await pollHuntRuns();
  const alert = f.sent.at(-2)!.text;
  const d2 = f.sent.at(-1)!.text;
  assert.ok(alert.includes('מחיר טוב') && alert.includes('23,000 ₪') && alert.includes('12%'), alert);
  assert.ok(d2.includes('↘️ ירד 3,000 ₪ (12%) לעומת השבוע שעבר') && d2.includes('שיא נמוך חדש'), d2);
  const { listHuntPrices } = await import('@parent-ai/shared');
  assert.equal(listHuntPrices(h.id).length, 3);
  assert.equal((getHuntRun(r2.started ? r2.run.id : 0)!.report as { prices: { best: number } }).prices.best, 23000);
});

test('a daily price tracker: prices kept every run, quiet days, alert on a clear new low, weekly digest vs a week ago', async () => {
  const DAY = 86400_000;
  const f = fake(Date.UTC(2027, 0, 4, 3, 30));
  const h = createHunt({ slug: 't-daily', name: 'טיסות לפראג', brief: 'TLV-PRG family', skill: SKILL, kind: 'price', intervalDays: 1, endsAt: f.clock.now + 100 * DAY });
  const priceReport = (total: number) => '```json\n' + JSON.stringify({
    summary: 'בדקתי', sites: [{ name: 'Smartwings', status: 'ok', listingsSeen: 3 }], listings: [], learned: [], feedbackApplied: [], skillChanged: false,
    offers: [{ airline: 'QS', route: 'TLV-PRG', stops: 0, departDate: '2027-08-19', returnDate: '2027-08-29', totalIls: total, baggageIncluded: true, source: 'Smartwings' }],
  }) + '\n```';
  const { listHuntPrices } = await import('@parent-ai/shared');
  const day = async (total: number, trigger = 'cron') => {
    const r = await startHuntRun(h.id, trigger);
    assert.ok(r.started);
    f.finish(r.started ? r.runnerTaskId : 0, 'done', priceReport(total));
    f.clock.now += 30 * 60_000;
    await pollHuntRuns();
    const run = getHuntRun(r.started ? r.run.id : 0)!;
    f.clock.now += DAY - 30 * 60_000;
    return run;
  };

  // runner task: isolated browser context for price hunts
  await day(7000); // day 1: the first digest (none sent yet)
  assert.deepEqual(f.submitted.at(-1)!.opts, { silent: true, maxTurns: 150, timeoutMin: 45, isolated: true });
  assert.ok(f.submitted.at(-1)!.prompt.includes('daily price-tracking run'));
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0].text.includes('📊 השבוע: 1 בדיקות'));
  assert.ok(getHunt(h.id)!.lastDigestAt);

  await day(7100); // day 2: up a bit — silence
  await day(6950); // day 3: a new low, but only 1% — silence
  assert.equal(f.sent.length, 1);
  await day(6700); // day 4: 3.6% under the low → alert only
  assert.equal(f.sent.length, 2);
  assert.ok(f.sent[1].text.includes('מחיר טוב') && f.sent[1].text.includes('6,700 ₪'));
  await day(6700); // day 5: same low again — no repeat
  await day(6800);
  await day(6900); // day 7
  assert.equal(f.sent.length, 2);
  assert.equal(listHuntPrices(h.id).length, 7); // every run's price is kept

  const run8 = await day(7200); // day 8: a week since the first digest
  assert.equal(f.sent.length, 3);
  const digest = f.sent[2].text;
  assert.ok(digest.includes('לעומת השבוע שעבר (7,000 ₪)'), digest); // day 1's price, not yesterday's 6,900
  assert.ok(digest.includes('📊 השבוע: 7 בדיקות') && digest.includes('הנמוך השבוע: 6,700 ₪'), digest);
  assert.ok(digest.includes('המחיר הכי טוב היום'));
  assert.equal((run8.report as { prices: { digest: boolean } }).prices.digest, true);

  // "search again now" always answers, and doesn't move the weekly digest
  const before = getHunt(h.id)!.lastDigestAt;
  await day(7150, 'manual');
  assert.equal(f.sent.length, 4);
  assert.equal(getHunt(h.id)!.lastDigestAt, before);

  // failures: only the first of a streak is alerted
  for (let i = 0; i < 2; i++) {
    const r = await startHuntRun(h.id, 'cron');
    f.finish(r.started ? r.runnerTaskId : 0, 'failed', 'Chrome crashed');
    await pollHuntRuns();
    f.clock.now += DAY;
  }
  assert.equal(f.sent.length, 5);
  assert.ok(f.sent[4].text.includes('Chrome crashed'));
});

test('weekly hunts keep the old behaviour: a digest every run; listing hunts use the shared profile', async () => {
  const f = fake();
  const hunt = newHunt('t-weekly-shared');
  await startHuntRun(hunt.id, 'cron');
  assert.deepEqual(f.submitted.at(-1)!.opts, { silent: true, maxTurns: 150, timeoutMin: 45 });
});
