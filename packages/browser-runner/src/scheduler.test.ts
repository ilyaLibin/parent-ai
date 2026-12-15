import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RunOutcome } from './claude.ts';
import { harness } from './test-harness.ts';
import { WRAP_UP, WRAP_UP_TURNS, OUT_OF_TURNS } from './scheduler.ts';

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

test('I1: an answer that arrives before the asking run exits is resumed, not lost', async () => {
  const { store, sched, calls } = harness();
  const a = sched.submit('42', 'a');
  sched.ask(a.id, calls[0].input.secret, 'q?');
  sched.reply(a.id, 'כן'); // claude is still ending its turn
  calls[0].finish(ok('Waiting for the answer.', calls[0].input.sessionId));
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].input.prompt, 'כן');
  assert.equal(calls[1].input.resume, calls[0].input.sessionId);
  assert.ok(!store.events(0).some((e) => e.type === 'result'));
});

test('I2: the session id is fixed at the first start, so a restart can still resume', async () => {
  const { store, sched, calls } = harness();
  const a = sched.submit('42', 'a');
  const sid = calls[0].input.sessionId;
  assert.match(sid ?? '', /^[0-9a-f-]{36}$/);
  assert.equal(calls[0].input.resume, undefined);
  assert.equal(store.get(a.id)!.sessionId, sid); // stored before claude exits
  sched.ask(a.id, calls[0].input.secret, 'q?');
  // runner dies here; a new scheduler on the same store gets the reply
  const calls2: any[] = [];
  const { Scheduler } = await import('./scheduler.ts');
  const s2 = new Scheduler(store, (t, input) => new Promise(() => calls2.push(input)));
  s2.reply(a.id, 'כן');
  assert.equal(calls2[0].resume, sid);
  assert.equal(calls2[0].sessionId, undefined);
});

test('I7: a helper call after cancel does not revive the task', async () => {
  const { store, sched, calls } = harness();
  const a = sched.submit('42', 'a');
  const secret = calls[0].input.secret;
  sched.cancel(a.id);
  assert.throws(() => sched.ask(a.id, secret, 'q?'), (e: any) => e.status === 403);
  calls[0].finish(ok('x'));
  await tick();
  assert.equal(store.get(a.id)!.status, 'cancelled');
  assert.ok(!store.events(0).some((e) => e.type === 'question'));
});

const maxTurns = (sessionId = 'sM'): RunOutcome => ({ kind: 'error', sessionId, reason: 'error_max_turns', auth: false, maxTurns: true });

test('running out of turns resumes once to report what was found', async () => {
  const { store, sched, calls } = harness();
  const a = sched.submit('42', 'find two bottles');
  calls[0].finish(maxTurns('sM'));
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].input.resume, 'sM');
  assert.equal(calls[1].input.prompt, WRAP_UP);
  assert.equal(calls[1].input.maxTurns, WRAP_UP_TURNS);
  calls[1].finish(ok('מצאתי רק את הג׳ין', 'sM'));
  await tick();
  assert.equal(store.get(a.id)!.status, 'done');
  assert.equal(store.get(a.id)!.result, 'מצאתי רק את הג׳ין');
  assert.ok(!store.events(0).some((e) => e.type === 'failed'));
});

test('a wrap-up that runs out of turns too fails with a readable reason', async () => {
  const { store, sched, calls } = harness();
  const a = sched.submit('42', 'x');
  calls[0].finish(maxTurns());
  await tick();
  calls[1].finish(maxTurns());
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(store.get(a.id)!.status, 'failed');
  assert.equal(store.get(a.id)!.result, OUT_OF_TURNS);
});

test('a follow-up on a finished task resumes the same Claude session', async () => {
  const { store, sched, calls } = harness();
  const a = sched.submit('42', 'put two bottles in the cart');
  calls[0].finish(ok('cart ready', 'sA'));
  await tick();
  assert.equal(store.get(a.id)!.status, 'done');
  sched.message(a.id, 'here are my delivery details, continue');
  assert.equal(calls.length, 2);
  assert.deepEqual({ prompt: calls[1].input.prompt, resume: calls[1].input.resume }, { prompt: 'here are my delivery details, continue', resume: 'sA' });
  assert.equal(store.get(a.id)!.status, 'running');
  calls[1].finish(ok('order form filled', 'sA'));
  await tick();
  assert.equal(store.get(a.id)!.result, 'order form filled');
  assert.equal(store.events(0).filter((e) => e.type === 'started').length, 1);
});

test('a follow-up on a waiting task answers it; on a running one it is refused', async () => {
  const { store, sched, calls } = harness();
  const a = sched.submit('42', 'a');
  assert.throws(() => sched.message(a.id, 'x'), (e: any) => e.status === 409);
  sched.ask(a.id, calls[0].input.secret, 'q?');
  calls[0].finish(ok('w', 'sA'));
  await tick();
  sched.message(a.id, 'כן');
  assert.equal(calls[1].input.prompt, 'כן');
  assert.equal(store.get(a.id)!.status, 'running');
});

test('a stop word on a finished task does not resume it; a task without a session cannot continue', async () => {
  const { store, sched, calls } = harness();
  const a = sched.submit('42', 'a');
  calls[0].finish(ok('done', 'sA'));
  await tick();
  assert.equal(sched.message(a.id, 'עצור').status, 'done');
  assert.equal(calls.length, 1);
  const b = sched.submit('42', 'b');
  calls[1].finish({ kind: 'error', sessionId: null, reason: 'boom', auth: false });
  await tick();
  store.setStatus(b.id, 'failed', { sessionId: null });
  assert.throws(() => sched.message(b.id, 'again'), (e: any) => e.status === 409);
});

test('a silent task posts no started/result/failed events but keeps its limits', async () => {
  const { store, sched, calls } = harness();
  const a = sched.submit('42', 'hunt', { silent: true, maxTurns: 150, timeoutMin: 40 });
  assert.equal(calls[0].input.maxTurns, 150);
  assert.equal(calls[0].input.timeoutMs, 40 * 60_000);
  sched.notify(a.id, calls[0].input.secret, 'note');
  calls[0].finish(ok('{"x":1}'));
  await tick();
  assert.equal(store.get(a.id)!.status, 'done');
  assert.equal(store.get(a.id)!.result, '{"x":1}');
  assert.deepEqual(store.events(0).map((e) => e.type), ['notify']);
  const b = sched.submit('42', 'hunt2', { silent: true });
  calls[1].finish({ kind: 'error', sessionId: 's2', reason: 'boom', auth: false });
  await tick();
  assert.equal(store.get(b.id)!.status, 'failed');
  assert.deepEqual(store.events(0).map((e) => e.type), ['notify']);
  assert.equal(store.recent(0, 10).length, 0); // left out of the chat agent's context
});

test('an isolated task runs (and resumes) with isolated: true; others never do', async () => {
  const { store, sched, calls } = harness();
  const a = sched.submit('42', 'prices', { silent: true, isolated: true });
  assert.equal(store.get(a.id)!.isolated, true);
  assert.equal(calls[0].input.isolated, true);
  calls[0].finish({ kind: 'error', sessionId: 's1', reason: 'max', auth: false, maxTurns: true });
  await tick();
  assert.equal(calls[1].input.isolated, true); // the wrap-up resume too
  calls[1].finish(ok('done'));
  await tick();
  sched.submit('42', 'web task');
  assert.equal(calls[2].input.isolated, undefined);
  assert.equal(store.get(a.id)!.status, 'done');
});
