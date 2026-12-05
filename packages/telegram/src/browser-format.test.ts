import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eventMessage, parseCallback, splitText, replyAction, dropOnSendError, type RunnerEvent } from './browser-format.js';

const ev = (type: RunnerEvent['type'], text: string, extra: Partial<RunnerEvent> = {}): RunnerEvent =>
  ({ seq: 1, taskId: 7, chatId: '42', type, text, ...extra });

test('need_login has open and done buttons', () => {
  const m = eventMessage(ev('need_login', 'Log in with Google', { site: 'example.com' }), 'https://b/browser/?t=x');
  assert.match(m.text, /example\.com/);
  assert.match(m.text, /Log in with Google/);
  const buttons = m.keyboard!.inline_keyboard.flat();
  assert.ok(buttons.some((b: any) => b.url === 'https://b/browser/?t=x'));
  assert.ok(buttons.some((b: any) => b.callback_data === 'bw:done:7'));
});

test('question uses force reply', () => {
  const m = eventMessage(ev('question', 'Which date?'));
  assert.equal(m.forceReply, true);
  assert.match(m.text, /Which date\?/);
  assert.equal(m.keyboard, undefined);
});

test('failed includes viewer link; expired has fixed copy; result is verbatim', () => {
  const f = eventMessage(ev('failed', 'stopped after 20 min'), 'https://b/browser/?t=y');
  assert.match(f.text, /^המשימה נכשלה: stopped after 20 min/);
  assert.ok(f.keyboard!.inline_keyboard.flat().some((b: any) => b.url === 'https://b/browser/?t=y'));
  assert.equal(eventMessage(ev('expired', 'expired')).text, 'המשימה בוטלה — לא הגיעה תשובה תוך 24 שעות.');
  assert.equal(eventMessage(ev('result', 'הסטטוס: אושר')).text, 'הסטטוס: אושר');
  assert.equal(eventMessage(ev('started', 'p')).text, 'התחלתי לעבוד על זה בדפדפן — אעדכן כאן.');
});

test('parseCallback', () => {
  assert.deepEqual(parseCallback('bw:done:7'), { action: 'done', taskId: 7 });
  assert.deepEqual(parseCallback('bw:stop:12'), { action: 'stop', taskId: 12 });
  assert.equal(parseCallback('bw:done:x'), null);
  assert.equal(parseCallback('ci:3'), null);
});

test('I6: long text is split under the Telegram limit, nothing lost', () => {
  const long = ('שורה ארוכה עם מידע\n').repeat(600); // ~11k chars
  const parts = splitText(long, 4000);
  assert.ok(parts.length >= 3);
  assert.ok(parts.every((p) => p.length <= 4000));
  assert.equal(parts.join(''), long);
  assert.deepEqual(splitText('short', 4000), ['short']);
});

test('I6: only chat-level send errors drop an event', () => {
  assert.equal(dropOnSendError(403, 'Forbidden: bot was blocked by the user'), true);
  assert.equal(dropOnSendError(400, 'Bad Request: chat not found'), true);
  assert.equal(dropOnSendError(400, 'Bad Request: message is too long'), false);
  assert.equal(dropOnSendError(429, 'Too Many Requests'), false);
});

test('I5: reply routing — runner down passes the message on', () => {
  assert.equal(replyAction(404), 'next');
  assert.equal(replyAction('error'), 'next');
  assert.equal(replyAction(200), 'continuing');
  assert.equal(replyAction(409), 'busy'); // the task is still working
});
