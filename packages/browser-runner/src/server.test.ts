import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createServer } from './server.ts';
import { harness } from './test-harness.ts';

async function start() {
  const h = harness();
  const server = createServer({ store: h.store, scheduler: h.sched, token: 'T', viewerBase: 'https://x.test/browser/' });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, init: RequestInit = {}, auth = true) =>
    fetch(base + path, {
      ...init,
      headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer T' } : {}), ...(init.headers ?? {}) },
    });
  return { ...h, server, call };
}

test('missing bearer is 401', async (t) => {
  const s = await start();
  t.after(() => s.server.close());
  assert.equal((await s.call('/tasks', {}, false)).status, 401);
  assert.equal((await s.call('/tasks', { headers: { authorization: 'Bearer nope' } }, false)).status, 401);
});

test('create task, reply to non-waiting task is 409, unknown message is 404', async (t) => {
  const s = await start();
  t.after(() => s.server.close());
  const r = await s.call('/tasks', { method: 'POST', body: JSON.stringify({ chatId: '42', prompt: 'p' }) });
  assert.equal(r.status, 201);
  const task = await r.json();
  s.store.setQuestionMessage(task.id, 900);
  assert.equal((await s.call('/replies', { method: 'POST', body: JSON.stringify({ messageId: 900, text: 'x' }) })).status, 409);
  assert.equal((await s.call('/replies', { method: 'POST', body: JSON.stringify({ messageId: 901, text: 'x' }) })).status, 404);
});

test('local ask: wrong secret 403, right secret 200', async (t) => {
  const s = await start();
  t.after(() => s.server.close());
  const task = s.sched.submit('42', 'p');
  const ask = (secret: string) => s.call('/local/ask', {
    method: 'POST', body: JSON.stringify({ question: 'q?' }),
    headers: { 'x-task-id': String(task.id), 'x-task-secret': secret },
  }, false);
  assert.equal((await ask('bad')).status, 403);
  assert.equal((await ask(s.calls[0].input.secret)).status, 200);
  assert.equal(s.store.get(task.id)!.status, 'waiting_user');
});

test('events then ack round trip', async (t) => {
  const s = await start();
  t.after(() => s.server.close());
  s.sched.submit('42', 'p'); // emits "started"
  const ev = await (await s.call('/events?after=0')).json();
  assert.equal(ev.events.length, 1);
  assert.equal((await s.call('/events/ack', { method: 'POST', body: JSON.stringify({ upTo: ev.events[0].seq }) })).status, 200);
  assert.equal((await (await s.call('/events?after=0')).json()).events.length, 0);
});

test('viewer link', async (t) => {
  const s = await start();
  t.after(() => s.server.close());
  const { url } = await (await s.call('/viewer-links', { method: 'POST' })).json();
  const tok = new URL(url).searchParams.get('t')!;
  assert.ok(url.startsWith('https://x.test/browser/?t='));
  assert.equal(s.store.checkViewerToken(tok), true);
});

test('a reply to any task message continues it; recent tasks; owner profile', async (t) => {
  const { mkdtempSync, readFileSync, statSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'br-prof-'));
  const h = harness();
  const server = createServer({ store: h.store, scheduler: h.sched, token: 'T', viewerBase: 'https://x/', ownerProfilePath: join(dir, 'OWNER.md') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, init: RequestInit = {}) =>
    fetch(base + path, { ...init, headers: { 'content-type': 'application/json', authorization: 'Bearer T' } });

  const task = await (await call('/tasks', { method: 'POST', body: JSON.stringify({ chatId: '42', prompt: 'p' }) })).json();
  h.calls[0].finish({ kind: 'finished', sessionId: 'sA', text: 'result' });
  await new Promise((r) => setImmediate(r));
  assert.equal((await call(`/tasks/${task.id}/message-ids`, { method: 'POST', body: JSON.stringify({ messageId: 700 }) })).status, 200);
  const r = await call('/replies', { method: 'POST', body: JSON.stringify({ messageId: 700, text: 'continue' }) });
  assert.equal(r.status, 200);
  assert.equal(h.calls[1].input.resume, 'sA');

  const m = await call(`/tasks/${task.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'more' }) });
  assert.equal(m.status, 409); // running now

  const recent = await (await call('/tasks?recent=3600000&limit=5')).json();
  assert.deepEqual(recent.tasks.map((x: any) => x.id), [task.id]);

  assert.equal((await call('/owner-profile', { method: 'PUT', body: JSON.stringify({ text: 'Name: Test' }) })).status, 200);
  assert.match(readFileSync(join(dir, 'OWNER.md'), 'utf8'), /Name: Test/);
  assert.equal(statSync(join(dir, 'OWNER.md')).mode & 0o777, 0o600);
  assert.deepEqual(await (await call('/owner-profile')).json(), { text: 'Name: Test' });
});

test('GET /health needs no bearer and reports Chrome', async (t) => {
  const h = harness();
  const server = createServer({
    store: h.store, scheduler: h.sched, token: 'T', viewerBase: 'https://x.test/browser/',
    chromeHealth: async () => ({ tabs: 3, rssMB: 1500 }),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/health`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, busy: false, chrome: { tabs: 3, rssMB: 1500 } });
});
