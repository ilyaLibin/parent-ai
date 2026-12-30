import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createKavanuTools, type KavanuDeps, type ToolContext } from './kavanu.tools.js';
import type { KavanuAppointment, KavanuEmployee, KavanuService } from '../services/kavanu.service.js';

// A fake Kavanu salon. Like the real one, a time block (hold) hides the slot from everyone,
// us included, until it expires (~7 min) — that is what made 12:10 "no longer free" in run 805.

const HAIRCUT: KavanuService = { id: 11, name: 'תספורת גבר', minutes: 20, autoApprove: true };
const RONEN: KavanuEmployee = { id: 1986, name: 'רונן לוי', firstName: 'רונן', lastName: 'לוי', profileImageUrl: '', services: [HAIRCUT] };
const START = Date.parse('2026-12-23T17:27:59Z'); // 19:27 in Haifa, the evening of run 803

type Block = { date: string; time: string; mins: number };
const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const overlaps = (a: Block, b: Block) => a.date === b.date && toMin(a.time) < toMin(b.time) + b.mins && toMin(b.time) < toMin(a.time) + a.mins;
const WEEKDAY = (d: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long' }).format(new Date(`${d}T12:00:00Z`));

function salon(opts: { holdLingersMs?: number; calendarFails?: boolean } = {}) {
  let now = START;
  const log: string[] = [];
  const grid: Record<string, string[]> = {
    '2026-12-24': ['09:20', '10:40'],
    '2026-12-31': ['09:20', '11:40', '12:10', '12:40', '13:45'],
    '2027-01-03': ['09:30', '12:20'],
  };
  const appointments: (KavanuAppointment & { mins: number })[] = [
    { uid: 'u24', date: '2026-12-24', weekday: 'Thursday', startTime: '12:20', endTime: '12:40', services: ['תספורת גבר'], barber: 'רונן לוי', mins: 20 },
  ];
  const others: Block[] = []; // appointments of other customers (12:20 on Dec 31 is simply not in the grid)
  const holds: (Block & { until: number })[] = [];
  const fail = { book: false, cancel: false };
  const counts = { isSlotFree: 0, holdSlot: 0, sleep: 0 };

  const free = (date: string, mins: number) =>
    (grid[date] ?? []).filter((time) => {
      const b = { date, time, mins };
      return !appointments.some((a) => overlaps(b, { date: a.date, time: a.startTime, mins: a.mins }))
        && !others.some((o) => overlaps(b, o))
        && !holds.some((h) => h.until > now && overlaps(b, h));
    });

  const deps: KavanuDeps = {
    resolveEmployee: async () => RONEN,
    resolveService: (_e, s) => { if (!s || !HAIRCUT.name.includes(s)) throw new Error(`Unknown service ${s}`); return HAIRCUT; },
    getSlots: async ({ service, fromDate, daysWithSlots = 3 }) =>
      Object.keys(grid).sort().filter((d) => d >= (fromDate ?? '2026-12-24')).map((date) => ({ date, weekday: WEEKDAY(date), times: free(date, service.minutes) }))
        .filter((d) => d.times.length).slice(0, daysWithSlots),
    isSlotFree: async (_e, s, date, time) => { counts.isSlotFree++; return free(date, s.minutes).includes(time); },
    listAppointments: async () => appointments.map(({ mins: _m, ...a }) => a),
    holdSlot: async (_e, s, date, time) => { counts.holdSlot++; log.push(`hold ${date} ${time}`); holds.push({ date, time, mins: s.minutes, until: now + 7 * 60_000 + (opts.holdLingersMs ?? 0) }); },
    bookAppointment: async (_e, s, date, time) => {
      if (fail.book) throw new Error('Kavanu POST Appointment/AddAppointmentAutoApprove failed (409)');
      // Our own hold doesn't stop our own booking (run 808 booked over its hold).
      const i = holds.findIndex((h) => h.date === date && h.time === time);
      if (i === -1 && !free(date, s.minutes).includes(time)) throw new Error('slot taken');
      if (i !== -1) holds.splice(i, 1);
      const end = toMin(time) + s.minutes;
      const appt = { uid: `u-${date}-${time}`, date, weekday: WEEKDAY(date), startTime: time, endTime: `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`, services: [s.name], barber: 'רונן לוי', mins: s.minutes };
      appointments.push(appt);
      log.push(`book ${date} ${time}`);
      const { mins: _m, ...rest } = appt;
      return rest;
    },
    cancelAppointment: async (uid) => {
      if (fail.cancel) throw new Error('Kavanu did not cancel the appointment (it may be too close to its start time).');
      const i = appointments.findIndex((a) => a.uid === uid);
      if (i === -1) throw new Error('no such appointment');
      log.push(`cancel ${appointments[i].date} ${appointments[i].startTime}`);
      appointments.splice(i, 1);
    },
    addToCalendar: async (a) => { log.push(`calendar ${a.date} ${a.startTime}`); return { htmlLink: 'https://calendar/x' }; },
    removeFromCalendar: async (a) => { if (opts.calendarFails) throw new Error('calendar down'); log.push(`uncalendar ${a.date} ${a.startTime}`); return 1; },
    now: () => now,
    sleep: async (ms) => { counts.sleep++; now += ms; },
  };
  const tools = createKavanuTools(deps);

  // A chat: each user message is one agent run; earlier messages are the history window.
  let runId = 800;
  function chat(chatId: string | null = 'C1') {
    const said: string[] = [];
    return {
      say(text: string, opts: { voice?: boolean } = {}) {
        const ctx: ToolContext = { runId: ++runId, chatId: chatId ?? undefined, userText: text, earlierUserTexts: [...said], voice: opts.voice };
        said.push(text);
        now += 30_000;
        const call = (name: string, args: Record<string, unknown> = {}) => tools.implementations[name](args, ctx) as Promise<Record<string, any>>;
        return { call, ctx };
      },
    };
  }
  return {
    tools, log, appointments, others, fail, counts, chat, grid,
    advance: (ms: number) => { now += ms; },
    upcoming: () => appointments.map((a) => `${a.date} ${a.startTime}`).sort(),
  };
}

const ORIGINAL_803 = "Cancel my barber appointment for tomorrow (Thursday, December 24) and rebook it for next week, Thursday December 31, preferably at the same hour. If that hour isn't free, propose the closest options.";

// ---------- the 803–808 conversation ----------

test('803–808 replay: one question (which slot), one answer, done', async () => {
  const s = salon();
  const c = s.chat();

  // 803: 12:20 is taken on Dec 31 → a real question. Nothing is held or proposed yet.
  let t = c.say(ORIGINAL_803);
  assert.deepEqual((await t.call('listBarberAppointments')).appointments.map((a: KavanuAppointment) => a.uid), ['u24']);
  const slots = await t.call('getBarberSlots', { service: 'תספורת גבר', fromDate: '2026-12-31' });
  assert.ok(!slots.days[0].times.includes('12:20'));
  const tryed = await t.call('proposeBarberReschedule', { appointmentUid: 'u24', date: '2026-12-31', time: '12:20' });
  assert.equal(tryed.success, false);
  assert.equal(tryed.oldAppointmentKept, true);
  // → the agent asks: 12:20 isn't free, 12:10 or 12:40?

  // 804: the user picks 12:10. The message itself is the confirmation.
  t = c.say("Yes, confirmed: cancel tomorrow's appointment (December 24 at 12:20) and book Thursday December 31 at 12:10.");
  const p = await t.call('proposeBarberReschedule', { appointmentUid: 'u24', date: '2026-12-31', time: '12:10' });
  assert.equal(p.success, true);
  assert.equal(p.canExecuteNow, true, JSON.stringify(p));
  const done = await t.call('confirmBarberAction', { proposalId: p.proposalId });
  assert.equal(done.success, true, JSON.stringify(done));
  assert.equal(done.kind, 'move');
  assert.deepEqual(s.log, ['hold 2026-12-31 12:10', 'book 2026-12-31 12:10', 'calendar 2026-12-31 12:10', 'cancel 2026-12-24 12:20', 'uncalendar 2026-12-24 12:20']);
  assert.deepEqual(s.upcoming(), ['2026-12-31 12:10']);
});

test('803 → a bare pick "12:10" is enough (date from the request, the slot was offered)', async () => {
  const s = salon();
  const c = s.chat();
  let t = c.say(ORIGINAL_803);
  await t.call('getBarberSlots', { service: 'תספורת גבר', fromDate: '2026-12-31' });
  t = c.say('12:10');
  const p = await t.call('proposeBarberReschedule', { appointmentUid: 'u24', date: '2026-12-31', time: '12:10' });
  assert.equal(p.canExecuteNow, true, JSON.stringify(p));
  assert.equal((await t.call('confirmBarberAction')).success, true);
  assert.deepEqual(s.upcoming(), ['2026-12-31 12:10']);
});

test('803 when the same hour is free: executes in one turn ("same hour" = the old time); a time the model picked does not', async () => {
  const s = salon();
  s.grid['2026-12-31'] = ['09:20', '11:40', '12:20', '12:40', '13:45'];
  const c = s.chat();
  const t = c.say(ORIGINAL_803);
  const other = await t.call('proposeBarberReschedule', { appointmentUid: 'u24', date: '2026-12-31', time: '12:40' });
  assert.equal(other.canExecuteNow, false);
  assert.ok(other.missingFromUser.some((m: string) => m.includes('12:40')));
  const same = await t.call('proposeBarberReschedule', { appointmentUid: 'u24', date: '2026-12-31', time: '12:20' });
  assert.equal(same.canExecuteNow, true, JSON.stringify(same));
  assert.equal((await t.call('confirmBarberAction', { proposalId: same.proposalId })).success, true);
  assert.deepEqual(s.upcoming(), ['2026-12-31 12:20']);
});

test('picking an offered time alone ("12:10") works when only one offered day has it; ambiguous ones ask', async () => {
  const s = salon();
  const c = s.chat();
  let t = c.say('Book me a haircut next week');
  await t.call('getBarberSlots', { service: 'תספורת גבר' });
  t = c.say('09:20');
  const amb = await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '09:20' });
  assert.equal(amb.canExecuteNow, false, '09:20 is offered on Dec 24 and Dec 31');
  t = c.say('12:10');
  // the offers the user answers are still the first run's (this run fetched none)
  const p = await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:10' });
  assert.equal(p.canExecuteNow, true, JSON.stringify(p));
  assert.equal((await t.call('confirmBarberAction', { proposalId: p.proposalId })).success, true);
});

test('old 804 behaviour (separate cancellation + booking) still works and books before cancelling', async () => {
  const s = salon();
  const c = s.chat();
  c.say(ORIGINAL_803);
  const t = c.say("Yes, confirmed: cancel tomorrow's appointment (December 24 at 12:20) and book Thursday December 31 at 12:10.");
  const cancel = await t.call('proposeBarberCancellation', { appointmentUid: 'u24' });
  assert.equal(cancel.canExecuteNow, true, JSON.stringify(cancel));
  const book = await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:10' });
  assert.equal(book.canExecuteNow, true, JSON.stringify(book));
  const done = await t.call('confirmBarberAction');
  assert.equal(done.success, true, JSON.stringify(done));
  assert.deepEqual(s.log.filter((l) => l.startsWith('book') || l.startsWith('cancel')), ['book 2026-12-31 12:10', 'cancel 2026-12-24 12:20']);
});

test('805: "confirm" after a shown proposal — re-proposing reuses our hold and the same proposal, and executes', async () => {
  const s = salon();
  const c = s.chat();
  // The user gave no time; the agent suggested 12:10 and asked.
  let t = c.say('Move my December 24 haircut to Thursday December 31');
  const first = await t.call('proposeBarberReschedule', { appointmentUid: 'u24', date: '2026-12-31', time: '12:10' });
  assert.equal(first.canExecuteNow, false);
  assert.equal((await t.call('confirmBarberAction')).success, false); // can't confirm its own suggestion

  // 23 seconds later: "confirm". The agent misbehaves like 805: re-lists and re-proposes.
  t = c.say('confirm');
  const slots = await t.call('getBarberSlots', { service: 'תספורת גבר', fromDate: '2026-12-31' });
  assert.ok(!slots.days[0].times.includes('12:10'), 'Kavanu hides our own hold');
  assert.deepEqual(slots.heldForUser, [{ date: '2026-12-31', time: '12:10' }]);
  const again = await t.call('proposeBarberReschedule', { appointmentUid: 'u24', date: '2026-12-31', time: '12:10' });
  assert.equal(again.success, true, JSON.stringify(again));
  assert.equal(again.proposalId, first.proposalId);
  assert.equal(again.held, 'already held for this user');
  assert.equal(again.canExecuteNow, true);
  assert.equal((await t.call('confirmBarberAction')).success, true);
  assert.equal(s.counts.holdSlot, 1);
  assert.equal(s.counts.isSlotFree, 1);
  assert.deepEqual(s.upcoming(), ['2026-12-31 12:10']);
});

test('two proposals shown, then a bare "confirm" executes both (booking first)', async () => {
  const s = salon();
  const c = s.chat();
  let t = c.say('I want to change my barber appointment');
  await t.call('proposeBarberCancellation', { appointmentUid: 'u24' });
  await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:40' });
  assert.equal((await t.call('confirmBarberAction')).success, false);
  assert.match(s.tools.contextForChat('C1'), /confirmBarberAction with no arguments/);
  t = c.say('כן');
  const done = await t.call('confirmBarberAction');
  assert.equal(done.success, true, JSON.stringify(done));
  assert.equal(done.results.length, 2);
  assert.deepEqual(s.log.filter((l) => l.startsWith('book') || l.startsWith('cancel')), ['book 2026-12-31 12:40', 'cancel 2026-12-24 12:20']);
  assert.equal(s.tools.contextForChat('C1'), '');
});

test('807: "do NOT cancel … just book Dec 31 at 12:30. I confirm" books in one turn; a move is refused', async () => {
  const s = salon();
  const c = s.chat();
  c.say(ORIGINAL_803);
  const t = c.say("Change of plan: do NOT cancel tomorrow's appointment (December 24 at 12:20), keep it. Just book a new haircut (תספורת גבר) with רונן לוי on Thursday December 31 at 12:40. I confirm this booking.");
  const move = await t.call('proposeBarberReschedule', { appointmentUid: 'u24', date: '2026-12-31', time: '12:40' });
  assert.equal(move.canExecuteNow, false, 'never cancel when the message says not to');
  const book = await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:40' });
  assert.equal(book.canExecuteNow, true, JSON.stringify(book));
  const done = await t.call('confirmBarberAction', { proposalId: book.proposalId });
  assert.equal(done.success, true);
  assert.deepEqual(s.upcoming(), ['2026-12-24 12:20', '2026-12-31 12:40']);
});

test('808: "confirm" with a single proposal and no id', async () => {
  const s = salon();
  const c = s.chat();
  let t = c.say('Book me a haircut next week');
  await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:40' });
  t = c.say('confirm');
  assert.equal((await t.call('confirmBarberAction')).success, true);
  assert.deepEqual(s.upcoming(), ['2026-12-24 12:20', '2026-12-31 12:40']);
});

// ---------- one-turn requests ----------

test('explicit one-turn booking, in English, Hebrew and Russian', async () => {
  for (const [text, time] of [
    ['Book me a haircut with Ronen on December 31 at 12:40', '12:40'],
    ['תקבע לי תור לתספורת ב-31.12 בשעה 11:40', '11:40'],
    ['Запиши меня на стрижку 31 декабря в 13:45', '13:45'],
  ] as const) {
    const s = salon();
    const t = s.chat().say(text);
    const p = await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time });
    assert.equal(p.canExecuteNow, true, `${text}: ${JSON.stringify(p)}`);
    assert.equal((await t.call('confirmBarberAction', { proposalId: p.proposalId })).success, true);
    assert.ok(s.upcoming().includes(`2026-12-31 ${time}`));
  }
});

test('explicit one-turn cancellation', async () => {
  for (const text of ['Cancel my haircut tomorrow at 12:20', 'תבטל את התור שלי למספרה מחר', 'Отмени мою запись на 24 декабря']) {
    const s = salon();
    const t = s.chat().say(text);
    const p = await t.call('proposeBarberCancellation', { appointmentUid: 'u24' });
    assert.equal(p.canExecuteNow, true, `${text}: ${JSON.stringify(p)}`);
    assert.equal((await t.call('confirmBarberAction')).success, true);
    assert.deepEqual(s.upcoming(), []);
  }
});

test('one-turn reschedule', async () => {
  const s = salon();
  const t = s.chat().say('Move my haircut from Thursday Dec 24 12:20 to Sunday January 3 at 12:20');
  const p = await t.call('proposeBarberReschedule', { appointmentUid: 'u24', date: '2027-01-03', time: '12:20' });
  assert.equal(p.canExecuteNow, true, JSON.stringify(p));
  const done = await t.call('confirmBarberAction');
  assert.equal(done.success, true);
  assert.deepEqual(s.upcoming(), ['2027-01-03 12:20']);
});

test('reschedule: booking fails → the old appointment is kept', async () => {
  const s = salon();
  s.fail.book = true;
  const t = s.chat().say('Move my Dec 24 haircut to Dec 31 at 12:40');
  const p = await t.call('proposeBarberReschedule', { appointmentUid: 'u24', date: '2026-12-31', time: '12:40' });
  assert.equal(p.canExecuteNow, true);
  const done = await t.call('confirmBarberAction');
  assert.equal(done.success, false);
  assert.equal(done.oldAppointmentKept, true);
  assert.deepEqual(s.upcoming(), ['2026-12-24 12:20']);
  assert.ok(!s.log.some((l) => l.startsWith('cancel')));
});

test('separate proposals: a failed booking skips the cancellation in the same confirm', async () => {
  const s = salon();
  s.fail.book = true;
  const t = s.chat().say("Cancel tomorrow's 12:20 haircut and book December 31 at 12:40 instead");
  await t.call('proposeBarberCancellation', { appointmentUid: 'u24' });
  await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:40' });
  const done = await t.call('confirmBarberAction');
  assert.equal(done.success, false);
  assert.equal(done.results[1].skipped, true);
  assert.deepEqual(s.upcoming(), ['2026-12-24 12:20']);
});

test('reschedule: cancellation fails after booking → reported, both exist', async () => {
  const s = salon();
  s.fail.cancel = true;
  const t = s.chat().say('Move my Dec 24 haircut to Dec 31 at 12:40');
  await t.call('proposeBarberReschedule', { appointmentUid: 'u24', date: '2026-12-31', time: '12:40' });
  const done = await t.call('confirmBarberAction');
  assert.equal(done.success, false);
  assert.equal(done.partial, true);
  assert.match(done.error, /BOTH appointments exist/);
  assert.deepEqual(s.upcoming(), ['2026-12-24 12:20', '2026-12-31 12:40']);
});

// ---------- holds ----------

test('own hold: proposing the same slot again reuses it (no new hold, no "taken")', async () => {
  const s = salon();
  const c = s.chat();
  const t = c.say('Book December 31');
  const a = await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:10' });
  const b = await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:10' });
  assert.equal(a.proposalId, b.proposalId);
  assert.equal(s.counts.holdSlot, 1);
  assert.equal(b.success, true);
});

test('expired own hold: the same slot is re-checked once after a short wait, then held again', async () => {
  const s = salon({ holdLingersMs: 32_000 }); // Kavanu still shows it taken a bit after 7 min
  const c = s.chat();
  let t = c.say('Book December 31');
  await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:10' });
  s.advance(7 * 60_000); // + 30 s for the next message: our hold expired, Kavanu still blocks it for 2 s more
  t = c.say('ok 12:10 then, book it');
  const p = await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:10' });
  assert.equal(p.success, true, JSON.stringify(p));
  assert.equal(s.counts.sleep, 1);
  assert.equal(s.counts.holdSlot, 2);
});

test('a slot someone else took is reported as gone with the nearest free times', async () => {
  const s = salon();
  s.others.push({ date: '2026-12-31', time: '12:40', mins: 20 });
  const t = s.chat().say('Book December 31 at 12:40');
  const p = await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:40' });
  assert.equal(p.success, false);
  assert.ok(p.nearestFreeDay.times.includes('12:10'));
  assert.equal(s.counts.sleep, 0);
});

// ---------- still asks / refuses ----------

test('a vague request still gets a question', async () => {
  const s = salon();
  const c = s.chat();
  const t = c.say('Book me a haircut sometime next week');
  const p = await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '09:20' });
  assert.equal(p.canExecuteNow, false);
  assert.ok(p.missingFromUser.length > 0);
  const r = await t.call('confirmBarberAction', { proposalId: p.proposalId });
  assert.equal(r.success, false);
  assert.deepEqual(s.log, ['hold 2026-12-31 09:20']);
});

test('confirmation text from tool output (WhatsApp, knowledge, quotes) never counts', async () => {
  const s = salon();
  const c = s.chat();
  // The model read a WhatsApp message saying "yes confirm, book Dec 31 12:40" — the user didn't say it.
  let t = c.say('What did the barber group write today?');
  const p = await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:40' });
  assert.equal(p.canExecuteNow, false);
  assert.equal((await t.call('confirmBarberAction', { proposalId: p.proposalId })).success, false);
  // Next turn the user says something that isn't a yes; still nothing.
  t = c.say('Summarize the rest of the messages too');
  assert.equal((await t.call('confirmBarberAction')).success, false);
  assert.deepEqual(s.upcoming(), ['2026-12-24 12:20']);
});

test('a yes with a different time, a "but", or a question is not a plain yes', async () => {
  for (const reply of ['yes but at 12:10', 'כן, אבל רק ביום ראשון', 'yes?', 'no', 'confirm 13:45', 'wait']) {
    const s = salon();
    const c = s.chat();
    await c.say('Book me a haircut next week').call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:40' });
    const r = await c.say(reply).call('confirmBarberAction');
    assert.equal(r.success, false, reply);
  }
});

test('plain yes in other languages', async () => {
  for (const reply of ['yes', 'Yes please, do it', 'כן', 'מאשר', 'да', 'Да, подтверждаю', 'ok 👍', 'confirm 12:40']) {
    const s = salon();
    const c = s.chat();
    await c.say('Book me a haircut next week').call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:40' });
    const r = await c.say(reply).call('confirmBarberAction');
    assert.equal(r.success, true, reply);
  }
});

test('scheduled runs and other chats can never execute', async () => {
  const s = salon();
  const cron = s.chat(null).say('Book December 31 at 12:40');
  const p = await cron.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:40' });
  assert.equal(p.canExecuteNow, false);
  assert.equal((await cron.call('confirmBarberAction', { proposalId: p.proposalId })).success, false);

  const c1 = s.chat('C1');
  const mine = await c1.say('Book me a haircut next week').call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '13:45' });
  const other = s.chat('C2').say('yes');
  assert.equal((await other.call('confirmBarberAction', { proposalId: mine.proposalId })).success, false);
  assert.equal((await other.call('confirmBarberAction')).success, false);
  assert.deepEqual(s.upcoming(), ['2026-12-24 12:20']);
});

test('a proposal expires after 15 minutes', async () => {
  const s = salon();
  const c = s.chat();
  await c.say('Book me a haircut next week').call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:40' });
  s.advance(16 * 60_000);
  assert.equal((await c.say('yes').call('confirmBarberAction')).success, false);
});

test('a voice reply may confirm what was shown earlier (as before), not in the same run', async () => {
  const s = salon();
  const c = s.chat();
  const t = c.say('', { voice: true });
  const p = await t.call('proposeBarberBooking', { service: 'תספורת גבר', date: '2026-12-31', time: '12:40' });
  assert.equal(p.canExecuteNow, false);
  assert.equal((await c.say('', { voice: true }).call('confirmBarberAction')).success, true);
});

test('cancel removes our calendar event; a calendar failure is reported, the cancellation still counts', async () => {
  const s = salon();
  let t = s.chat().say('Cancel my haircut tomorrow at 12:20');
  let done = await t.call('confirmBarberAction', { proposalId: (await t.call('proposeBarberCancellation', { appointmentUid: 'u24' })).proposalId });
  assert.equal(done.success, true);
  assert.deepEqual(done.calendarEvent, { removed: true });
  assert.deepEqual(s.log, ['cancel 2026-12-24 12:20', 'uncalendar 2026-12-24 12:20']);

  const f = salon({ calendarFails: true });
  t = f.chat().say('Cancel my haircut tomorrow at 12:20');
  done = await t.call('confirmBarberAction', { proposalId: (await t.call('proposeBarberCancellation', { appointmentUid: 'u24' })).proposalId });
  assert.equal(done.success, true);
  assert.equal(done.calendarEvent.removed, false);
  assert.match(done.calendarEvent.error, /calendar down/);
  assert.deepEqual(f.upcoming(), []);
});
