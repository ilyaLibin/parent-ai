import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RunOutcome } from './claude.ts';
import { harness } from './test-harness.ts';

const tick = () => new Promise((r) => setImmediate(r));
const ok = (text = 'done', sessionId = 's1'): RunOutcome => ({ kind: 'finished', sessionId, text });

test('one task runs at a time', async () => {
  const { store, sched, calls } = harness();
  const a = sched.submit('42', 'a');
  const b = sched.submit('42', 'b');
  assert.equal(store.get(a.id)!.status, 'running');
  assert.equal(store.get(b.id)!.status, 'queued');
  assert.equal(calls.length, 1);
  calls[0].finish(ok('תשובה'));
  await tick();
  assert.equal(store.get(a.id)!.status, 'done');
  assert.equal(store.get(a.id)!.result, 'תשובה');
  assert.equal(store.get(b.id)!.status, 'running');
  const types = store.events(0).map((e) => `${e.taskId}:${e.type}`);
  assert.deepEqual(types, [`${a.id}:started`, `${a.id}:result`, `${b.id}:started`]);
});

test('waiting frees the slot only after the run ends', async () => {
  const { store, sched, calls } = harness();
  const a = sched.submit('42', 'a');
  const b = sched.submit('42', 'b');
  sched.ask(a.id, calls[0].input.secret, 'איזה תאריך?');
  assert.equal(store.get(a.id)!.status, 'waiting_user');
  assert.equal(store.get(b.id)!.status, 'queued'); // claude for a is still finishing its turn
  assert.equal(sched.inputEnabled(), false);
  calls[0].finish(ok('waiting', 'sA'));
  await tick();
  assert.equal(store.get(a.id)!.status, 'waiting_user');
  assert.equal(store.get(a.id)!.sessionId, 'sA');
  assert.equal(store.get(b.id)!.status, 'running');
  assert.ok(store.events(0).some((e) => e.type === 'question' && e.text === 'איזה תאריך?'));
});

test('reply resumes with the user text', async () => {
  const { store, sched, calls } = harness();
  const a = sched.submit('42', 'a');
  sched.ask(a.id, calls[0].input.secret, 'q?');
  calls[0].finish(ok('w', 'sA'));
  await tick();
  sched.reply(a.id, 'כן');
  assert.equal(calls.length, 2);
  assert.deepEqual({ prompt: calls[1].input.prompt, resume: calls[1].input.resume }, { prompt: 'כן', resume: 'sA' });
  assert.equal(store.get(a.id)!.status, 'running');
  assert.equal(store.get(a.id)!.pendingInput, null);
  // only the first run announces "started"
  assert.equal(store.events(0).filter((e) => e.type === 'started').length, 1);
});

test('login done resumes with a fixed note', async () => {
  const { sched, calls } = harness();
  const a = sched.submit('42', 'a');
  sched.needLogin(a.id, calls[0].input.secret, 'bank.example', 'log in');
  calls[0].finish(ok('w', 'sA'));
  await tick();
  sched.loginDone(a.id);
  assert.equal(calls[1].input.prompt, 'The user finished logging in.');
});

test('reply stop cancels', async () => {
  const { store, sched, calls } = harness();
  const a = sched.submit('42', 'a');
  sched.ask(a.id, calls[0].input.secret, 'q?');
  calls[0].finish(ok('w', 'sA'));
  await tick();
  sched.reply(a.id, ' Stop ');
  assert.equal(store.get(a.id)!.status, 'cancelled');
  assert.equal(calls.length, 1);
});

test('reply to a task that is not waiting is a conflict', () => {
  const { sched } = harness();
  const a = sched.submit('42', 'a');
  assert.throws(() => sched.reply(a.id, 'x'), (e: any) => e.status === 409);
});

test('helper with wrong secret is forbidden', () => {
  const { sched } = harness();
  const a = sched.submit('42', 'a');
  assert.throws(() => sched.ask(a.id, 'wrong', 'q'), (e: any) => e.status === 403);
});

test('auth failure message', async () => {
  const { store, sched, calls } = harness();
  const a = sched.submit('42', 'a');
  calls[0].finish({ kind: 'error', sessionId: null, reason: 'Invalid API key', auth: true });
  await tick();
  assert.equal(store.get(a.id)!.status, 'failed');
  const ev = store.events(0).find((e) => e.type === 'failed')!;
  assert.ok(ev.text.includes('claude setup-token'));
});

test('cancel kills the running child and starts the next', async () => {
  const { store, sched, calls } = harness();
  let killed = 0;
  const a = sched.submit('42', 'a');
  const b = sched.submit('42', 'b');
  sched.registerKill(() => killed++);
  sched.cancel(a.id);
  assert.equal(killed, 1);
  assert.equal(store.get(a.id)!.status, 'cancelled');
  calls[0].finish({ kind: 'error', sessionId: null, reason: 'killed', auth: false });
  await tick();
  assert.equal(store.get(a.id)!.status, 'cancelled'); // no "failed" after a cancel
  assert.ok(!store.events(0).some((e) => e.type === 'failed'));
  assert.equal(store.get(b.id)!.status, 'running');
});
