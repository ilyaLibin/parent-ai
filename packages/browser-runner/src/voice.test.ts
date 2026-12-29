import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VoiceJobs } from './voice.ts';
import { createServer } from './server.ts';

// The real record.py, run detached by VoiceJobs, against a fake Gemini (no network) and a fake whisper.
const TOOL = fileURLToPath(new URL('../../../voiceover/tools/record.py', import.meta.url));
const SR = 24000;

function speech(lines: string[]): Buffer {
  const parts: number[] = new Array(Math.round(0.3 * SR)).fill(0);
  lines.forEach((t, k) => {
    const chars = t.replace(/[֑-ׇ]/g, '').replace('…', ' ').trim().replace(/\s+/g, ' ').length;
    const n = Math.round((chars / 10) * SR); // 10 chars/s = the default pace
    for (let i = 0; i < n; i++) parts.push(Math.round(8000 * Math.sin((2 * Math.PI * 220 * i) / SR)));
    for (let i = 0; i < Math.round((k < lines.length - 1 ? 0.8 : 0.3) * SR); i++) parts.push(0);
  });
  const b = Buffer.alloc(parts.length * 2);
  parts.forEach((v, i) => b.writeInt16LE(v, i * 2));
  return b;
}

async function fakeGemini(hangFirst: boolean) {
  let ttsCalls = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const text: string = body.contents[0].parts.find((p: { text?: string }) => p.text).text;
    const reply = (o: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url!.includes('gemini-3.8-flash:')) {
      const n = Number(/hold these (\d+) lines/.exec(text)![1]);
      return reply({ candidates: [{ content: { parts: [{ text: JSON.stringify({ items: Array.from({ length: n }, (_, i) => ({ n: i + 1, transcript: 'x', issues: [] })), other: '', noise: '' }) }] } }] });
    }
    ttsCalls++;
    if (hangFirst && ttsCalls === 1) return; // never answers
    const lines = text.split('#### TRANSCRIPT\n')[1].split('\n');
    reply({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: speech(lines).toString('base64') } }] } }] });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1beta/models/`, calls: () => ttsCalls };
}

function setup(apiBase: string) {
  const dir = mkdtempSync(join(tmpdir(), 'voice-'));
  const whisper = join(dir, 'whisper');
  writeFileSync(whisper, "#!/usr/bin/env python3\nimport sys, json, os\na = sys.argv\nout = a[a.index('--output_dir') + 1]\njson.dump({'segments': []}, open(os.path.join(out, os.path.basename(a[1])[:-4] + '.json'), 'w'))\n");
  chmodSync(whisper, 0o755);
  writeFileSync(join(dir, 'key'), 'fake-key\n');
  const voice = new VoiceJobs({
    tool: TOOL, home: join(dir, 'home'), python: existsSync('/opt/homebrew/bin/python3') ? '/opt/homebrew/bin/python3' : 'python3',
    env: { VOICE_API_BASE: apiBase, VOICE_WHISPER: whisper, GEMINI_KEY_FILE: join(dir, 'key'), VOICE_PUBLISH: '0', VOICE_HEDGE_MIN: '1', VOICE_HEDGE_MAX: '1', VOICE_GRACE: '1' },
  });
  return { voice, dir };
}

const job = (name: string, second = 'וּמֵרָחוֹק, הָאַחִים רָאוּ מִישֶׁהוּ בָּא.') => JSON.stringify({
  name, takes: 1, parts: [
    { id: 'T1', direction: 'calm', lines: [{ id: 'a.0', text: 'יוֹסֵף הָלַךְ, וְהָלַךְ, וְהָלַךְ. …' }, { id: 'a.1', text: second }] },
    { id: 'T2', lines: [{ id: 'b.0', text: 'אֵיךְ הֵם יָדְעוּ שֶׁזֶּה הוּא? …' }, { id: 'b.1', text: 'הַכְּתוֹנֶת!' }] },
  ],
});

async function waitDone(voice: VoiceJobs, name: string) {
  for (let i = 0; i < 30; i++) {
    const s = await voice.status(name, 5);
    if (s.state === 'done' || s.state === 'stopped') return s;
  }
  throw new Error('job did not finish');
}

test('voice: a job runs detached, a hung request is saved by the second send, status waits for changes', { timeout: 90_000 }, async () => {
  const g = await fakeGemini(true);
  const { voice } = setup(g.url);
  try {
    const r = await voice.submit(job('demo'));
    assert.equal(r.action, 'started');
    assert.equal(r.name, 'demo');
    assert.equal(r.requests, 2);
    assert.equal(r.max_requests, 6);
    // same text while it runs (or once done): goes on, not started again
    const again = await voice.submit(job('demo'));
    assert.ok(again.action === 'running' || again.action === 'done', again.action);
    const s = await waitDone(voice, 'demo');
    assert.equal(s.state, 'done');
    assert.match(s.text, /T1: good/);
    assert.match(s.text, /saved by a second send/);
    assert.match(s.text, /demo\.mp3/);
    const calls = g.calls();
    assert.equal((await voice.submit(job('demo'))).action, 'done');
    // other text under the same name: only the changed part is recorded again
    const changed = await voice.submit(job('demo', 'הָאַחִים רָעוּ אֶת הַצֹּאן רָחוֹק.'));
    assert.deepEqual([changed.action, changed.record, changed.reuse], ['started', ['T1'], ['T2']]);
    await waitDone(voice, 'demo');
    assert.equal(g.calls() - calls, 1);
  } finally {
    g.server.close(); g.server.closeAllConnections();
  }
});

test('voice: bad jobs are refused with the reason; unknown jobs are 404; over HTTP with the bearer', async () => {
  const g = await fakeGemini(false);
  const { voice } = setup(g.url);
  const server = createServer({ store: {} as never, scheduler: {} as never, token: 'tok', viewerBase: 'x', voice });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = (path: string, body?: unknown) => fetch(base + path, {
    method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  try {
    const bad = await call('/voice-jobs', { text: '{"name":"Bad Name","parts":[]}' });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /name/);
    assert.equal((await call('/voice-jobs', { text: '' })).status, 400);
    assert.equal((await call('/voice-jobs/nothing')).status, 404);
    assert.equal((await fetch(`${base}/voice-jobs/nothing`)).status, 401);
    const ok = await call('/voice-jobs', { text: job('web') });
    assert.equal(ok.status, 201);
    assert.equal((await ok.json()).name, 'web');
    const st = await (await call('/voice-jobs/web?wait=1')).json();
    assert.equal(st.name, 'web');
    assert.match(st.text, /^web: /);
    await waitDone(voice, 'web');
  } finally {
    server.close(); g.server.close(); g.server.closeAllConnections();
  }
});
