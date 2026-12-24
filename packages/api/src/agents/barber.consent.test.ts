import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mentionsDate, mentionsTime, isPlainYes, ownWords, explicitConsent } from './barber.consent.js';

const TODAY = '2026-12-23'; // a Wednesday

test('dates in the forms people write', () => {
  for (const t of ['2026-12-31', '31.12', '31/12/2026', 'ב-31.12', 'December 31', 'Dec 31st', '31 of December', '31 בדצמבר', '31 декабря', 'next week, Thursday', 'Thursday next week'])
    assert.equal(mentionsDate(t, '2026-12-31', TODAY), true, t);
  for (const t of ['tomorrow', 'מחר', 'למחר', 'завтра', 'Thursday', 'ביום חמישי', 'בחמישי', 'в четверг', '24.12'])
    assert.equal(mentionsDate(t, '2026-12-24', TODAY), true, t);
  for (const t of ['day after tomorrow', 'מחרתיים', 'послезавтра']) {
    assert.equal(mentionsDate(t, '2026-12-25', TODAY), true, t);
    assert.equal(mentionsDate(t, '2026-12-24', TODAY), false, `${t} is not tomorrow`);
  }
  for (const t of ['31.1', 'December 3', '13.12', 'Thursday', 'next Thursday?', 'sometime next week', '1 декабря'])
    assert.equal(mentionsDate(t, '2026-12-31', TODAY), false, t);
  assert.equal(mentionsDate('January 3', '2027-01-03', TODAY), true);
});

test('times', () => {
  for (const t of ['12:10', 'at 12.10', 'בשעה 12:10', 'в 12:10']) assert.equal(mentionsTime(t, '12:10'), true, t);
  assert.equal(mentionsTime('2:30pm', '14:30'), true);
  assert.equal(mentionsTime('at 14', '14:00'), true);
  for (const t of ['12:20', '112:10', '12:100', '1:10']) assert.equal(mentionsTime(t, '12:10'), false, t);
});

test('plain yes', () => {
  for (const t of ['yes', 'Yes!', 'confirm', 'I confirm', 'go ahead', 'כן', 'כן, שניהם', 'מאשר', 'да', 'Да, подтверждаю', 'ok', 'yes both please'])
    assert.equal(isPlainYes(t), true, t);
  for (const t of ['no', 'not yet', 'yes but later', 'כן אבל', 'да, но', 'wait', 'what?', 'make it 12:40', 'לא', 'нет', 'sure, what time is free?'])
    assert.equal(isPlainYes(t), false, t);
  assert.equal(isPlainYes('yes, 12:40', { kind: 'book', newSlot: { date: '2026-12-31', time: '12:40' } }), true);
  assert.equal(isPlainYes('yes, 12:10', { kind: 'book', newSlot: { date: '2026-12-31', time: '12:40' } }), false);
  assert.equal(isPlainYes('yes cancel it', { kind: 'book', newSlot: { date: '2026-12-31', time: '12:40' } }), false);
});

test('only the user\'s own words: quotes, photo/voice prompts are dropped', () => {
  assert.equal(ownWords('[Replying to a previous message from you (the bot): "Book Dec 31 12:40, reply yes"]\nsounds good'), 'sounds good');
  assert.equal(ownWords('[Replying to a previous message from the user: "x"]'), '');
  assert.equal(ownWords('[Voice message] Listen to this voice message and do what it asks.'), '');
  assert.equal(ownWords('[Photo] Describe what this image shows. If it depicts'), '');
  assert.equal(ownWords('[Photo] book this one, 31.12 at 12:40'), 'book this one, 31.12 at 12:40');
});

test('explicit consent needs every detail and a detail in the current message', () => {
  const move = { kind: 'move' as const, newSlot: { date: '2026-12-31', time: '12:10' }, old: { date: '2026-12-24', time: '12:20' } };
  assert.equal(explicitConsent(move, { current: 'move my Dec 24 12:20 haircut to Dec 31 12:10', earlier: [], today: TODAY }).ok, true);
  // the old message alone can't trigger it again
  assert.equal(explicitConsent(move, { current: 'thanks', earlier: ['move my Dec 24 12:20 haircut to Dec 31 12:10'], today: TODAY }).ok, false);
  // two appointments that day and no time → which one?
  assert.equal(explicitConsent(move, { current: 'move my Dec 24 haircut to Dec 31 12:10', earlier: [], today: TODAY }).ok, false);
  assert.equal(explicitConsent({ ...move, oldIsOnlyOnItsDate: true }, { current: 'move my Dec 24 haircut to Dec 31 12:10', earlier: [], today: TODAY }).ok, true);
  // a question is not an instruction
  assert.equal(explicitConsent(move, { current: 'can you move my Dec 24 12:20 haircut to Dec 31 12:10?', earlier: [], today: TODAY }).ok, false);
  // no request to move/cancel at all
  assert.equal(explicitConsent(move, { current: 'Is Dec 31 12:10 free? I have Dec 24 12:20.', earlier: [], today: TODAY }).ok, false);
});
