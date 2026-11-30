import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLoginCode, shouldConsumeAsCode, nextAction } from './ig-relogin.js';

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
  let successes = 0;
  let i = 0;
  const w = new ReloginWatcher({
    getLogin: async () => states[Math.min(i++, states.length - 1)],
    send: async (chat, text) => { sent.push(`${chat}:${text}`); },
    onSuccess: async () => { successes++; },
    sleep: async () => {},
    maxPolls: 50,
  });
  return { w, sent, successes: () => successes };
}
type LoginViewLike = { state: 'idle' | 'running' | 'needs_code' | 'ok' | 'failed'; error?: string; attempt?: number };

test('watcher keeps waiting past a long code wait and runs onSuccess once', async () => {
  const states: LoginViewLike[] = [{ state: 'running' }];
  for (let k = 0; k < 30; k++) states.push({ state: 'needs_code', attempt: 1 });
  states.push({ state: 'ok' });
  const { w, sent, successes } = harness(states);
  w.add(1);
  w.add(1);
  w.add(2);
  await w.idle();
  assert.deepEqual(sent, ['1:ask_code', '2:ask_code', '1:success', '2:success']);
  assert.equal(successes(), 1);
});

test('watcher treats idle after needs_code as a restart failure', async () => {
  const { w, sent, successes } = harness([{ state: 'needs_code', attempt: 1 }, { state: 'idle' }]);
  w.add(1);
  await w.idle();
  assert.deepEqual(sent, ['1:ask_code', '1:failed:restarted']);
  assert.equal(successes(), 0);
});

test('isOwnerChat', () => {
  assert.equal(isOwnerChat(42, '42'), true);
  assert.equal(isOwnerChat(7, '42'), false);
  assert.equal(isOwnerChat(7, undefined), false);
});

test('a chat added while onSuccess runs starts a new watch (a new login began)', async () => {
  const sent: string[] = [];
  const states: LoginViewLike[] = [{ state: 'ok' }, { state: 'running' }, { state: 'needs_code', attempt: 1 }, { state: 'ok' }];
  let i = 0;
  let w!: ReloginWatcher;
  let successes = 0;
  w = new ReloginWatcher({
    getLogin: async () => states[Math.min(i++, states.length - 1)],
    send: async (chat, text) => { sent.push(`${chat}:${text}`); },
    onSuccess: async () => { successes++; if (successes === 1) w.add(9); },
    sleep: async () => {},
    maxPolls: 50,
  });
  w.add(1);
  await w.idle();
  assert.deepEqual(sent, ['1:success', '9:ask_code', '9:success']);
  assert.equal(successes, 2);
});
