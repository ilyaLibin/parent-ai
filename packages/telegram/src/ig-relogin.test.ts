import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLoginCode, shouldConsumeAsCode, RetryQueue, nextAction } from './ig-relogin.js';

test('parseLoginCode', () => {
  assert.equal(parseLoginCode('123 456'), '123456');
  assert.equal(parseLoginCode(' 123-456 '), '123456');
  assert.equal(parseLoginCode('12345678'), '12345678');
  assert.equal(parseLoginCode('12345'), null);
  assert.equal(parseLoginCode('abc123456'), null);
  assert.equal(parseLoginCode('123456789'), null);
});

test('code message passes through when no login waits', () => {
  assert.equal(shouldConsumeAsCode('123456', 'idle'), null);
  assert.equal(shouldConsumeAsCode('123456', 'running'), null);
  assert.equal(shouldConsumeAsCode('123456', null), null);
  assert.equal(shouldConsumeAsCode('123456', 'needs_code'), '123456');
});

test('retry queue dedupes urls', () => {
  const q = new RetryQueue();
  q.add(1, 'https://www.instagram.com/reel/A/', false);
  q.add(1, 'https://www.instagram.com/reel/A/', true);
  q.add(1, 'https://www.instagram.com/reel/B/', false);
  const items = q.drain();
  assert.deepEqual(items.map((i) => i.url), ['https://www.instagram.com/reel/A/', 'https://www.instagram.com/reel/B/']);
  assert.equal(items[0].force, true);
  assert.deepEqual(q.drain(), []);
});

test('nextAction', () => {
  assert.equal(nextAction(null, { state: 'needs_code', attempt: 1 }), 'ask_code');
  assert.equal(nextAction({ state: 'running' }, { state: 'needs_code', attempt: 1 }), 'ask_code');
  assert.equal(nextAction({ state: 'needs_code', attempt: 1 }, { state: 'needs_code', attempt: 1 }), 'none');
  assert.equal(nextAction({ state: 'needs_code', attempt: 1 }, { state: 'running', attempt: 1 }), 'none');
  assert.equal(nextAction({ state: 'running', attempt: 1 }, { state: 'needs_code', error: 'code_wrong', attempt: 2 }), 'wrong_code');
  assert.equal(nextAction({ state: 'needs_code', attempt: 1 }, { state: 'needs_code', error: 'code_wrong', attempt: 2 }), 'wrong_code');
  assert.equal(nextAction({ state: 'needs_code' }, { state: 'ok' }), 'success');
  assert.equal(nextAction(null, { state: 'ok' }), 'success');
  assert.equal(nextAction({ state: 'running' }, { state: 'failed', error: 'bad_password' }), 'failed');
  assert.equal(nextAction({ state: 'ok' }, { state: 'ok' }), 'none');
  assert.equal(nextAction(null, { state: 'running' }), 'none');
});
