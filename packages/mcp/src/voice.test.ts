import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from './server.js';

test('record_voice and voice_job go through the runner', async () => {
  const seen: { method: string; url: string; body: string }[] = [];
  const fake = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ method: req.method!, url: req.url!, body });
    res.writeHead(req.headers.authorization === 'Bearer TOK' ? 200 : 401, { 'content-type': 'application/json' });
    if (req.url === '/voice-jobs') {
      return res.end(JSON.stringify({ name: 'probe', parts: 3, takes: 2, record: ['T2'], reuse: ['T1', 'T3'], requests: 2, max_requests: 18, action: 'restarted' }));
    }
    res.end(JSON.stringify({ name: 'probe', state: 'done', text: 'probe: done, 57s\n  T1: good' }));
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  process.env.BROWSER_RUNNER_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  process.env.BROWSER_RUNNER_TOKEN = 'TOK';
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(a);
  const client = new Client({ name: 't', version: '1' });
  await client.connect(b);
  try {
    const job = '{"name":"probe","parts":[]}';
    const r = await client.callTool({ name: 'record_voice', arguments: { text: job } });
    const t = (r.content as { text: string }[])[0].text;
    assert.match(t, /Restarted "probe" \(3 parts × 2 takes\): recording T2 again, keeping T1, T3; about 2 TTS requests \(at most 18\)/);
    assert.deepEqual(JSON.parse(seen[0].body), { text: job });
    const s = await client.callTool({ name: 'voice_job', arguments: { name: 'probe', wait: 50 } });
    assert.equal((s.content as { text: string }[])[0].text, 'probe: done, 57s\n  T1: good');
    assert.equal(seen[1].url, '/voice-jobs/probe?wait=50');
    const bad = await client.callTool({ name: 'voice_job', arguments: { name: 'probe', wait: 51 } });
    assert.equal(bad.isError, true);
  } finally {
    await client.close();
    fake.close();
  }
});
