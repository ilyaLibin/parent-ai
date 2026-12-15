import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { CdpHub, type HubClient } from './cdp-hub.ts';
import { CdpProxy } from './cdp-proxy.ts';

type Msg = Record<string, any>;

function rig() {
  const toChrome: Msg[] = [];
  const hub = new CdpHub((raw) => toChrome.push(JSON.parse(raw)));
  const client = (name: string) => {
    const got: Msg[] = [] as Msg[];
    const c: HubClient & { got: Msg[]; name: string; closed: boolean } = {
      got, name, closed: false,
      send: (raw) => got.push(JSON.parse(raw)),
      close: () => { c.closed = true; },
    };
    hub.add(c);
    return c;
  };
  const chrome = (m: Msg) => hub.fromChrome(JSON.stringify(m));
  const last = () => toChrome.at(-1)!;
  return { hub, toChrome, client, chrome, last };
}

test('ids are remapped per client; responses go back to the sender', () => {
  const r = rig();
  const a = r.client('a');
  const b = r.client('b');
  r.hub.fromClient(a, JSON.stringify({ id: 1, method: 'Browser.getVersion' }));
  const hubA = r.last().id;
  r.hub.fromClient(b, JSON.stringify({ id: 1, method: 'Target.getTargets' }));
  const hubB = r.last().id;
  assert.notEqual(hubA, hubB);
  r.chrome({ id: hubB, result: { targetInfos: [] } });
  r.chrome({ id: hubA, result: { product: 'Chrome/1' } });
  assert.deepEqual(a.got, [{ id: 1, result: { product: 'Chrome/1' } }]);
  assert.deepEqual(b.got, [{ id: 1, result: { targetInfos: [] } }]);
});

test('session events go only to the client that attached', () => {
  const r = rig();
  const a = r.client('a');
  const b = r.client('b');
  r.hub.fromClient(a, JSON.stringify({ id: 5, method: 'Target.attachToTarget', params: { targetId: 'T1', flatten: true } }));
  const id = r.last().id;
  r.chrome({ method: 'Target.attachedToTarget', params: { sessionId: 'S1', targetInfo: { targetId: 'T1' }, waitingForDebugger: false } });
  r.chrome({ id, result: { sessionId: 'S1' } });
  assert.deepEqual(a.got.map((m) => m.method ?? `#${m.id}`), ['Target.attachedToTarget', '#5']);
  r.chrome({ method: 'Page.screencastFrame', params: {}, sessionId: 'S1' });
  assert.equal(a.got.at(-1)!.method, 'Page.screencastFrame');
  assert.equal(b.got.length, 0);
});

test('browser-level auto-attach belongs to its client; an explicit attach to the same target is told apart', () => {
  const r = rig();
  const pw = r.client('playwright');
  const live = r.client('live');
  r.hub.fromClient(pw, JSON.stringify({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } }));
  r.chrome({ id: r.last().id, result: {} });
  r.hub.fromClient(live, JSON.stringify({ id: 9, method: 'Target.attachToTarget', params: { targetId: 'T2', flatten: true } }));
  const liveId = r.last().id;
  // a new tab: Playwright's auto-attach and the live view's attach arrive together
  r.chrome({ method: 'Target.attachedToTarget', params: { sessionId: 'AUTO', targetInfo: { targetId: 'T2' }, waitingForDebugger: true } });
  r.chrome({ method: 'Target.attachedToTarget', params: { sessionId: 'LIVE', targetInfo: { targetId: 'T2' }, waitingForDebugger: false } });
  r.chrome({ id: liveId, result: { sessionId: 'LIVE' } });
  assert.deepEqual(pw.got.filter((m) => m.method).map((m) => m.params.sessionId), ['AUTO']);
  assert.deepEqual(live.got.filter((m) => m.method).map((m) => m.params.sessionId), ['LIVE']);
  // nested auto-attach (an iframe under Playwright's session) stays with Playwright
  r.chrome({ method: 'Target.attachedToTarget', sessionId: 'AUTO', params: { sessionId: 'CHILD', targetInfo: { targetId: 'F1' } } });
  r.chrome({ method: 'Runtime.consoleAPICalled', sessionId: 'CHILD', params: {} });
  assert.equal(pw.got.at(-1)!.method, 'Runtime.consoleAPICalled');
});

test('a client that leaves: its sessions detached, its auto-attach and downloads undone', () => {
  const r = rig();
  const live = r.client('live');
  const pw = r.client('playwright');
  r.hub.fromClient(live, JSON.stringify({ id: 1, method: 'Browser.setDownloadBehavior', params: { behavior: 'allow', downloadPath: '/dl' } }));
  r.chrome({ id: r.last().id, result: {} });
  r.hub.fromClient(pw, JSON.stringify({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } }));
  r.chrome({ id: r.last().id, result: {} });
  r.hub.fromClient(pw, JSON.stringify({ id: 2, method: 'Browser.setDownloadBehavior', params: { behavior: 'allowAndName', downloadPath: '/tmp/pw' } }));
  r.chrome({ id: r.last().id, result: {} });
  r.chrome({ method: 'Target.attachedToTarget', params: { sessionId: 'P1', targetInfo: { targetId: 'T1' } } });
  const before = r.toChrome.length;
  r.hub.remove(pw);
  const sent = r.toChrome.slice(before).map((m) => `${m.method} ${JSON.stringify(m.params)}`);
  assert.ok(sent.includes('Target.detachFromTarget {"sessionId":"P1"}'));
  assert.ok(sent.includes('Target.setAutoAttach {"autoAttach":false,"waitForDebuggerOnStart":false,"flatten":true}'));
  assert.ok(sent.includes('Browser.setDownloadBehavior {"behavior":"allow","downloadPath":"/dl"}'));
  // a new tab now is nobody's: it is let go instead of waiting for a debugger
  r.chrome({ method: 'Target.attachedToTarget', params: { sessionId: 'P2', targetInfo: { targetId: 'T9' }, waitingForDebugger: true } });
  assert.deepEqual(r.last(), { id: r.last().id, method: 'Target.detachFromTarget', params: { sessionId: 'P2' } });
  assert.equal(live.got.filter((m) => m.method === 'Target.attachedToTarget').length, 0);
});

test('discovery: shared, with the current targets replayed to a late client', () => {
  const r = rig();
  const a = r.client('a');
  const b = r.client('b');
  const other = r.client('other');
  r.hub.fromClient(a, JSON.stringify({ id: 1, method: 'Target.setDiscoverTargets', params: { discover: true } }));
  assert.deepEqual(r.last().params, { discover: true });
  r.chrome({ id: r.last().id, result: {} });
  assert.deepEqual(a.got, [{ id: 1, result: {} }]);
  r.hub.fromClient(b, JSON.stringify({ id: 7, method: 'Target.setDiscoverTargets', params: { discover: true } }));
  assert.equal(r.last().method, 'Target.getTargets');
  r.chrome({ id: r.last().id, result: { targetInfos: [{ targetId: 'T1', type: 'page', url: 'about:blank' }] } });
  assert.deepEqual(b.got.map((m) => m.method ?? `#${m.id}`), ['Target.targetCreated', '#7']);
  r.chrome({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'T2' } } });
  assert.equal((a.got.at(-1) as Msg).method, 'Target.targetCreated');
  assert.equal(other.got.length, 0); // didn't ask
  const n = r.toChrome.length;
  r.hub.remove(a);
  assert.equal(r.toChrome.length, n); // b still wants it
  r.hub.remove(b);
  assert.deepEqual(r.last().params, { discover: false });
});

test('Chrome gone: clients closed, internal calls fail instead of hanging', async () => {
  const r = rig();
  const a = r.client('a');
  const p = r.hub.call('Target.getTargets');
  r.hub.closeAll();
  assert.equal(a.closed, true);
  await assert.rejects(p, /went away/);
});

test('proxy: nothing without the token; the browser socket and /json/version with it', async (t) => {
  const r = rig();
  let up = true;
  const proxy = new CdpProxy(r.hub, () => up);
  await proxy.listen();
  t.after(() => proxy.close());
  proxy.setVersion({ product: 'Chrome/152', protocolVersion: '1.3' });
  const base = `http://127.0.0.1:${proxy.port}`;
  for (const path of ['/json/version', '/json/list', '/json', '/devtools/browser', `/${proxy.token.slice(1)}/json/version`, `/x${proxy.token}/json/version`]) {
    const res = await fetch(base + path);
    assert.equal(res.status, 404, path);
  }
  // a WebSocket without the token is refused
  await assert.rejects(new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/devtools/browser`);
    ws.on('open', resolve);
    ws.on('error', reject);
  }));
  const v = await (await fetch(`${base}/${proxy.token}/json/version/`)).json();
  assert.equal(v.Browser, 'Chrome/152');
  assert.equal(v.webSocketDebuggerUrl, proxy.browserWsUrl());
  assert.ok(proxy.browserWsUrl().includes(proxy.token));

  const ws = new WebSocket(proxy.browserWsUrl());
  await new Promise((res) => ws.on('open', res));
  const reply = new Promise<Msg>((res) => ws.on('message', (d) => res(JSON.parse(String(d)))));
  ws.send(JSON.stringify({ id: 3, method: 'Browser.getVersion' }));
  await new Promise((res) => setTimeout(res, 20));
  r.chrome({ id: r.last().id, result: { product: 'Chrome/152' } });
  assert.deepEqual(await reply, { id: 3, result: { product: 'Chrome/152' } });
  ws.close();

  up = false; // Chrome down: even the right token gets 404
  assert.equal((await fetch(`${base}/${proxy.token}/json/version`)).status, 404);
});
