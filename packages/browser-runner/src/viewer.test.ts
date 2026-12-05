import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { createServer } from './server.ts';
import { attachViewer, viewerHttp, type LiveView } from './viewer.ts';
import { harness } from './test-harness.ts';

function stubLive(): LiveView & { inputs: unknown[] } {
  const inputs: unknown[] = [];
  return {
    inputs,
    subscribe: () => () => undefined,
    input: async (calls) => { inputs.push(...calls); },
    setViewport: async () => undefined,
    switchTab: async () => undefined,
    tabs: () => ({ tabs: [], active: null }),
  };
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
