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

import { ReloginWatcher, isOwnerChat } from './ig-relogin.js';

function harness(states: (LoginViewLike | null)[]) {
  const sent: string[] = [];
  const retried: string[] = [];
  let i = 0;
  const w = new ReloginWatcher({
    getLogin: async () => states[Math.min(i++, states.length - 1)],
    send: async (_chat, text) => { sent.push(text); },
    retry: async (item) => { retried.push(item.url); },
    sleep: async () => {},
    maxPolls: 50,
  });
  return { w, sent, retried };
}
type LoginViewLike = { state: 'idle' | 'running' | 'needs_code' | 'ok' | 'failed'; error?: string; attempt?: number };

test('watcher keeps waiting past a long code wait and retries on success', async () => {
  const states: LoginViewLike[] = [{ state: 'running' }];
  for (let k = 0; k < 30; k++) states.push({ state: 'needs_code', attempt: 1 });
  states.push({ state: 'ok' });
  const { w, sent, retried } = harness(states);
  await w.add(1, 'https://www.instagram.com/reel/A/', false);
  await w.idle();
  assert.deepEqual(sent, ['ask_code', 'success']);
  assert.deepEqual(retried, ['https://www.instagram.com/reel/A/']);
});

test('watcher treats idle after needs_code as a restart failure', async () => {
  const { w, sent, retried } = harness([{ state: 'needs_code', attempt: 1 }, { state: 'idle' }]);
  await w.add(1, 'u1', false);
  await w.idle();
  assert.deepEqual(sent, ['ask_code', 'failed:restarted']);
  assert.deepEqual(retried, []);
});

test('reel queued while success retries run is retried too', async () => {
  const sent: string[] = [];
  const retried: string[] = [];
  let w!: ReloginWatcher;
  w = new ReloginWatcher({
    getLogin: async () => ({ state: 'ok' }),
    send: async (_c, t) => { sent.push(t); },
    retry: async (item) => {
      retried.push(item.url);
      if (item.url === 'u1') await w.add(1, 'u2', false);
    },
    sleep: async () => {},
    maxPolls: 50,
  });
  await w.add(1, 'u1', false);
  await w.idle();
  assert.deepEqual(retried, ['u1', 'u2']);
});

test('isOwnerChat', () => {
  assert.equal(isOwnerChat(42, '42'), true);
  assert.equal(isOwnerChat(7, '42'), false);
  assert.equal(isOwnerChat(7, undefined), false);
});
