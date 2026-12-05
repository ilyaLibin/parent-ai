import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { createServer } from './server.ts';
import { attachViewer, viewerHttp, type LiveView } from './viewer.ts';
import { harness } from './test-harness.ts';

function stubLive(): LiveView & { inputs: unknown[]; viewport: unknown } {
  const inputs: unknown[] = [];
  const live = {
    inputs,
    viewport: undefined as unknown,
    subscribe: () => () => undefined,
    input: async (calls: unknown[]) => { inputs.push(...calls); },
    setViewport: async (v: unknown) => { live.viewport = v; },
    switchTab: async () => undefined,
    tabs: () => ({ tabs: [], active: null }),
  };
  return live as LiveView & { inputs: unknown[]; viewport: unknown };
}

async function start() {
  const h = harness();
  const live = stubLive();
  const server = createServer({
    store: h.store, scheduler: h.sched, token: 'T', viewerBase: 'https://x/browser/',
    extra: viewerHttp(new URL('../public/', import.meta.url).pathname),
  });
  attachViewer(server, { store: h.store, scheduler: h.sched, live, pollMs: 20 });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { ...h, live, server, port };
}

function upgradeStatus(port: number, path: string): Promise<number> {
  return new Promise((resolve) => {
    const req = http.request({ port, path, host: '127.0.0.1', headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' } });
    req.on('response', (res) => resolve(res.statusCode ?? 0));
    req.on('upgrade', (res) => resolve(res.statusCode ?? 101));
    req.end();
  });
}

test('viewer rejects expired token', async (t) => {
  const s = await start();
  t.after(() => s.server.close());
  assert.equal(await upgradeStatus(s.port, '/browser/ws?t=bad'), 401);
  const page = await fetch(`http://127.0.0.1:${s.port}/browser/?t=bad`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<html/i);
});

test('viewer: mode message, input dropped while a task runs', async (t) => {
  const s = await start();
  t.after(() => s.server.close());
  const tok = s.store.issueViewerToken(60_000);
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/browser/ws?t=${tok}`);
  const msgs: any[] = [];
  ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
  await new Promise((r) => ws.on('open', r));
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(msgs.some((m) => m.t === 'mode' && m.input === true));
  ws.send(JSON.stringify({ t: 'text', text: 'א' }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s.live.inputs.length, 1);
  s.sched.submit('42', 'p'); // now running
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(msgs.some((m) => m.t === 'mode' && m.input === false && m.running === true));
  ws.send(JSON.stringify({ t: 'text', text: 'ב' }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s.live.inputs.length, 1);
  ws.close();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function openViewer(port: number, tok: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/browser/ws?t=${tok}`);
  await new Promise((r) => ws.on('open', r));
  return ws;
}

test('viewer: the last viewer to send a size or input owns the page size', async (t) => {
  const s = await start();
  t.after(() => s.server.close());
  const tok = s.store.issueViewerToken(60_000);
  const desk = await openViewer(s.port, tok);
  const phone = await openViewer(s.port, tok);
  desk.send(JSON.stringify({ t: 'size', w: 1400, h: 800, dpr: 2, mobile: false }));
  await wait(50);
  assert.deepEqual(s.live.viewport, { w: 1400, h: 800, dpr: 1, mobile: false }); // desktop renders at 1x
  phone.send(JSON.stringify({ t: 'size', w: 390, h: 700, dpr: 3, mobile: true }));
  await wait(80); // several sync ticks: the desktop viewer's ticks must not take it back
  assert.deepEqual(s.live.viewport, { w: 390, h: 700, dpr: 3, mobile: true });
  desk.send(JSON.stringify({ t: 'mouse', kind: 'move', x: 1, y: 1, button: 'none', buttons: 0, clicks: 0, mods: 0 }));
  await wait(50);
  assert.deepEqual(s.live.viewport, { w: 1400, h: 800, dpr: 1, mobile: false });
  phone.close();
  desk.close();
});

test('viewer: a desktop size stays while Claude works, a phone size is dropped', async (t) => {
  const s = await start();
  t.after(() => s.server.close());
  const tok = s.store.issueViewerToken(60_000);
  const ws = await openViewer(s.port, tok);
  ws.send(JSON.stringify({ t: 'size', w: 1200, h: 700, dpr: 1, mobile: false }));
  await wait(40);
  s.sched.submit('42', 'p');
  await wait(60);
  assert.deepEqual(s.live.viewport, { w: 1200, h: 700, dpr: 1, mobile: false });
  ws.send(JSON.stringify({ t: 'size', w: 390, h: 700, dpr: 3, mobile: true }));
  await wait(60);
  assert.equal(s.live.viewport, null);
  ws.close();
});

test('viewer: when the owner leaves, the remaining viewer takes over', async (t) => {
  const s = await start();
  t.after(() => s.server.close());
  const tok = s.store.issueViewerToken(60_000);
  const a = await openViewer(s.port, tok);
  a.send(JSON.stringify({ t: 'size', w: 1000, h: 600, dpr: 1, mobile: false }));
  const b = await openViewer(s.port, tok);
  b.send(JSON.stringify({ t: 'size', w: 390, h: 700, dpr: 2, mobile: true }));
  await wait(50);
  b.close();
  await wait(60);
  assert.deepEqual(s.live.viewport, { w: 1000, h: 600, dpr: 1, mobile: false });
  a.close();
});
