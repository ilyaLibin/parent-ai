import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.ts';

function tmpDb() {
  return join(mkdtempSync(join(tmpdir(), 'br-')), 'runner.db');
}

test('createTask queues and nextQueued returns oldest', () => {
  const s = new Store(tmpDb());
  const a = s.createTask('42', 'first');
  s.createTask('42', 'second');
  assert.equal(a.status, 'queued');
  assert.equal(s.nextQueued()?.id, a.id);
});

test('startup fails orphaned running tasks', () => {
  const path = tmpDb();
  const s = new Store(path);
  const t = s.createTask('42', 'x');
  s.setStatus(t.id, 'running');
  const again = new Store(path);
  const failed = again.failOrphans();
  assert.equal(failed.length, 1);
  const got = again.get(t.id)!;
  assert.equal(got.status, 'failed');
  assert.equal(got.result, 'runner restarted');
  const ev = again.events(0);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].type, 'failed');
  assert.equal(ev[0].chatId, '42');
});

test('events are redelivered until acked', () => {
  const s = new Store(tmpDb());
  const t = s.createTask('42', 'x');
  for (const text of ['a', 'b', 'c']) s.addEvent({ taskId: t.id, chatId: '42', type: 'notify', text });
  assert.equal(s.events(0).length, 3);
  s.ack(2);
  assert.deepEqual(s.events(0).map((e) => e.seq), [3]);
});

test('expireWaiting fails only old waiting tasks', () => {
  let now = 1_000_000_000;
  const s = new Store(tmpDb(), () => now);
  const old = s.createTask('42', 'old');
  s.setStatus(old.id, 'waiting_user', { question: 'q?' });
  now += 24 * 3600_000; // old one is now 24h idle...
  const fresh = s.createTask('42', 'fresh');
  s.setStatus(fresh.id, 'waiting_login');
  now += 3600_000; // ...25h; fresh one 1h
  const expired = s.expireWaiting(24 * 3600_000);
  assert.deepEqual(expired.map((t) => t.id), [old.id]);
  assert.equal(s.get(old.id)!.status, 'failed');
  assert.equal(s.get(fresh.id)!.status, 'waiting_login');
  assert.deepEqual(s.events(0).map((e) => e.type), ['expired']);
});

test('byQuestionMessage finds the task', () => {
  const s = new Store(tmpDb());
  const t = s.createTask('42', 'x');
  s.setQuestionMessage(t.id, 555);
  assert.equal(s.byQuestionMessage(555)?.id, t.id);
  assert.equal(s.byQuestionMessage(556), null);
});

test('list active', () => {
  const s = new Store(tmpDb());
  const a = s.createTask('42', 'a');
  const b = s.createTask('42', 'b');
  s.setStatus(b.id, 'done', { result: 'ok' });
  assert.deepEqual(s.list({ active: true }).map((t) => t.id), [a.id]);
  assert.equal(s.list().length, 2);
  assert.equal(s.running(), null);
});

test('setStatus patches pendingInput and sessionId', () => {
  const s = new Store(tmpDb());
  const t = s.createTask('42', 'a');
  const u = s.setStatus(t.id, 'queued', { sessionId: 's1', pendingInput: 'כן' });
  assert.equal(u.sessionId, 's1');
  assert.equal(u.pendingInput, 'כן');
  assert.equal(s.setStatus(t.id, 'running', { pendingInput: null }).pendingInput, null);
});

test('viewer tokens', () => {
  let now = 1_000;
  const s = new Store(tmpDb(), () => now);
  const tok = s.issueViewerToken(60_000);
  assert.equal(s.checkViewerToken(tok), true);
  assert.equal(s.checkViewerToken('nope'), false);
  now += 60_001;
  assert.equal(s.checkViewerToken(tok), false);
});

test('any delivered message maps back to its task, old question ids too', () => {
  const s = new Store(join(mkdtempSync(join(tmpdir(), 'br-')), 'r.db'));
  const a = s.createTask('42', 'a');
  const b = s.createTask('42', 'b');
  s.addTaskMessage(a.id, 500);
  s.addTaskMessage(a.id, 501);
  s.setQuestionMessage(b.id, 600);
  assert.equal(s.byMessage(501)?.id, a.id);
  assert.equal(s.byMessage(600)?.id, b.id);
  assert.equal(s.byMessage(999), null);
});

test('recent lists tasks updated since a time, newest first, limited', () => {
  let now = 1000;
  const s = new Store(join(mkdtempSync(join(tmpdir(), 'br-')), 'r.db'), () => now);
  const a = s.createTask('42', 'old');
  now = 5000;
  const b = s.createTask('42', 'b');
  const c = s.createTask('42', 'c');
  now = 6000;
  s.setStatus(b.id, 'done', { result: 'r' });
  assert.deepEqual(s.recent(4000, 5).map((t) => t.id), [b.id, c.id]);
  assert.deepEqual(s.recent(0, 1).map((t) => t.id), [b.id]);
  assert.ok(!s.recent(4000, 5).some((t) => t.id === a.id));
});
