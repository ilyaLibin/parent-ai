import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { formatList, ago, statusText, type DevSessionView, type OtherSessionView } from './claude-sessions.js';
import { createServer } from './server.js';

const now = Date.now();
const dev = (over: Partial<DevSessionView>): DevSessionView => ({
  id: 1, sessionId: 's', title: 'Fix', prompt: 'p', status: 'running', stuck: false, branch: 'mcp/session-1',
  lastText: null, error: null, lastActivityAt: now, turns: 0, costUsd: 0, createdAt: now, updatedAt: now, ...over,
});

test('formatList puts what needs attention first and shows replies and stuck sessions', () => {
  const others: OtherSessionView[] = [{
    sessionId: 'u-1', project: '-Users-me-Dev-parent-ai', cwd: '/Users/me/Dev/parent-ai', branch: 'main', updatedAt: now - 7200_000,
    state: 'replied', lastPrompt: 'check the deck', lastReply: 'sent to Telegram', lastTool: null,
  }];
  const out = formatList([
    dev({ id: 1, status: 'idle', lastText: 'Done, pushed mcp/session-1' }),
    dev({ id: 2, stuck: true, lastActivityAt: now - 15 * 60_000 }),
    dev({ id: 3, lastActivity: { at: now, kind: 'tool', text: 'Bash: npm test' } }),
  ], others, now);
  assert.match(out, /^3 need your attention\./);
  assert.match(out, /#1 "Fix" — REPLIED — waiting for you/);
  assert.match(out, /reply: Done, pushed/);
  assert.match(out, /#2 "Fix" — STUCK — no activity since 15 min ago/);
  assert.match(out, /now: Bash: npm test/);
  assert.match(out, /Dev\/parent-ai \[main\] — replied — waiting for you, 2 h ago \(id u-1\)/);
  assert.equal(formatList([], [], now).split('\n')[0], 'Nothing is waiting for you.');
  assert.equal(ago(now - 30_000, now), 'just now');
});

test('MCP tools call the runner with the bearer token', async (t) => {
  const seen: { method: string; url: string; auth: string; body: string }[] = [];
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, auth: String(req.headers.authorization), body });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/dev-sessions' && req.method === 'POST') return res.end(JSON.stringify(dev({ id: 7, title: 'DB cleanup', status: 'running' })));
      if (req.url?.startsWith('/dev-sessions?')) return res.end(JSON.stringify({ sessions: [dev({ id: 7, status: 'idle', lastText: 'ok' })], otherSessions: [] }));
      if (req.url === '/dev-sessions/7/messages') { res.statusCode = 409; return res.end('{"error":"the session is still working"}'); }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  t.after(() => fake.close());
  process.env.BROWSER_RUNNER_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  process.env.BROWSER_RUNNER_TOKEN = 'TOK';

  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(a);
  const client = new Client({ name: 't', version: '1' });
  await client.connect(b);
  const names = (await client.listTools()).tools.map((x) => x.name);
  for (const n of ['list_claude_sessions', 'get_claude_session', 'start_claude_session', 'message_claude_session', 'stop_claude_session', 'ask_agent']) assert.ok(names.includes(n), n);

  const started = await client.callTool({ name: 'start_claude_session', arguments: { task: 'clean old rows', title: 'DB cleanup' } });
  assert.match((started.content as { text: string }[])[0].text, /Started #7 "DB cleanup"/);
  assert.deepEqual(JSON.parse(seen[0].body), { prompt: 'clean old rows', title: 'DB cleanup' });
  assert.equal(seen[0].auth, 'Bearer TOK');

  const list = await client.callTool({ name: 'list_claude_sessions', arguments: {} });
  assert.match((list.content as { text: string }[])[0].text, /#7 .* REPLIED/);
  assert.equal(seen[1].url, '/dev-sessions?hours=24');

  const busy = await client.callTool({ name: 'message_claude_session', arguments: { id: 7, message: 'go on' } });
  assert.equal(busy.isError, true);
  assert.match((busy.content as { text: string }[])[0].text, /still working/);
  await client.close();
});

test('statusText: night sessions and sessions waiting for the usage limit say when they start', () => {
  const at = Date.UTC(2026, 11, 16, 22, 0); // 00:00 Israel time
  assert.match(statusText(dev({ status: 'queued', night: true, startsAt: at }), at - 3600_000), /queued for the night \(00:00–04:30\) — starts Thu 00:00 Israel time/);
  assert.match(statusText(dev({ status: 'queued', notBefore: at, startsAt: at }), at - 3600_000), /waiting for the usage limit to reset — starts Thu 00:00/);
  assert.equal(statusText(dev({ status: 'queued' }), now), 'queued');
  assert.match(formatList([dev({ status: 'queued', night: true, startsAt: at })], [], at - 3600_000), /#1 "Fix" — queued for the night.*, night\)/);
});
