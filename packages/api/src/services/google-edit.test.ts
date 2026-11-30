import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEventPatch, eventTarget } from './google-calendar.service.js';
import { buildTaskPatch, toTaskDue } from './google-tasks.service.js';

test('event patch carries only the fields given', () => {
  assert.deepEqual(buildEventPatch({ summary: 'Dentist' }), { summary: 'Dentist' });
  assert.deepEqual(buildEventPatch({ description: '', location: 'Haifa', color: 'tomato' }), { description: '', location: 'Haifa', colorId: '11' });
});

test('event patch: times keep the family timezone; all-day uses dates', () => {
  assert.deepEqual(buildEventPatch({ startDate: '2026-12-01T10:00:00+02:00', endDate: '2026-12-01T11:00:00+02:00', isAllDay: false }), {
    start: { dateTime: '2026-12-01T10:00:00+02:00', date: null, timeZone: 'Asia/Jerusalem' },
    end: { dateTime: '2026-12-01T11:00:00+02:00', date: null, timeZone: 'Asia/Jerusalem' },
  });
  assert.deepEqual(buildEventPatch({ startDate: '2026-12-01', isAllDay: true }), {
    start: { date: '2026-12-01', dateTime: null, timeZone: 'Asia/Jerusalem' },
    end: { date: '2026-12-01', dateTime: null, timeZone: 'Asia/Jerusalem' },
  });
  // A time without isAllDay is a timed event
  assert.equal((buildEventPatch({ startDate: '2026-12-01T10:00:00+02:00' }).start as { dateTime: string }).dateTime, '2026-12-01T10:00:00+02:00');
});

test('event patch: recurrence set, or removed with an empty rule', () => {
  assert.deepEqual(buildEventPatch({ recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO' }), { recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'] });
  assert.deepEqual(buildEventPatch({ recurrenceRule: '' }), { recurrence: [] });
});

test('eventTarget: an occurrence or its whole series', () => {
  const occ = { id: 'abc_20261201', recurringEventId: 'abc' };
  assert.equal(eventTarget(occ, 'occurrence'), 'abc_20261201');
  assert.equal(eventTarget(occ, 'series'), 'abc');
  assert.equal(eventTarget({ id: 'one' }, 'series'), 'one');
});

test('task due dates become RFC 3339; null clears', () => {
  assert.equal(toTaskDue('2026-12-01'), '2026-12-01T00:00:00.000Z');
  assert.equal(toTaskDue('2026-12-01T15:00:00Z'), '2026-12-01T00:00:00.000Z');
  assert.equal(toTaskDue(undefined), undefined);
  assert.throws(() => toTaskDue('tomorrow'));
});

test('task patch', () => {
  assert.deepEqual(buildTaskPatch({ title: 'Milk' }), { title: 'Milk' });
  assert.deepEqual(buildTaskPatch({ due: null, notes: '' }), { due: null, notes: '' });
  assert.deepEqual(buildTaskPatch({ completed: true }), { status: 'completed' });
  assert.deepEqual(buildTaskPatch({ completed: false }), { status: 'needsAction', completed: null });
});

test('moving only the start keeps the event length', () => {
  const current = { start: { dateTime: '2026-12-01T10:00:00+02:00' }, end: { dateTime: '2026-12-01T11:30:00+02:00' } };
  const p = buildEventPatch({ startDate: '2026-12-03T16:00:00+02:00' }, current);
  assert.equal(new Date((p.end as { dateTime: string }).dateTime).getTime() - new Date('2026-12-03T16:00:00+02:00').getTime(), 90 * 60_000);
  const allDay = { start: { date: '2026-12-01' }, end: { date: '2026-12-03' } };
  assert.equal((buildEventPatch({ startDate: '2026-12-10', isAllDay: true }, allDay).end as { date: string }).date, '2026-12-12');
});
