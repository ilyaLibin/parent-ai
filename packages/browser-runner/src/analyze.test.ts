import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Analyzer, analyzeArgs } from './analyze.ts';
import type { Spawner } from './claude.ts';
import { createServer } from './server.ts';
import { harness } from './test-harness.ts';

const until = async (f: () => boolean) => {
  for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 5));
};

test('analyzeArgs: no browser, no Bash, Read kept out of the owner folders', () => {
  const a = analyzeArgs('p');
  assert.ok(!a.includes('--mcp-config'));
  assert.equal(a[a.indexOf('--tools') + 1], 'Read,WebSearch,WebFetch');
  assert.ok(a.includes('Read(//Users/**)') && a.includes('Bash'));
  assert.ok(!a.slice(a.indexOf('--allowedTools'), a.indexOf('--disallowedTools')).includes('Read'));
});

test('jobs run one at a time in their own folder, which is removed afterwards', async () => {
  const root = mkdtempSync(join(tmpdir(), 'an-'));
  const seen: { cwd: string; files: string[] }[] = [];
  let release: (() => void)[] = [];
  const spawner: Spawner = (_args, _env, cwd) => new Promise((resolve) => {
    seen.push({ cwd, files: readdirSync(cwd) });
    release.push(() => resolve({ code: 0, stdout: '{"is_error":false,"result":"{\\"ok\\":1}","session_id":"s"}', stderr: '', timedOut: false }));
  });
  const an = new Analyzer(spawner, 'tok', root);
  const a = an.submit('one', [{ name: 't-1000.jpg', data: Buffer.from('x') }]);
  const b = an.submit('two', []);
  await until(() => seen.length === 1);
  assert.equal(an.get(a.id)?.status, 'running');
  assert.equal(an.get(b.id)?.status, 'queued');
  assert.deepEqual(seen[0].files, ['t-1000.jpg']);
  release.shift()!();
  await until(() => an.get(a.id)?.status === 'done');
  assert.equal(an.get(a.id)?.text, '{"ok":1}');
  assert.ok(!existsSync(seen[0].cwd));
  await until(() => seen.length === 2);
  release.shift()!();
  await until(() => an.get(b.id)?.status === 'done');
  assert.throws(() => an.submit('x', [{ name: '../evil.jpg', data: Buffer.from('') }]));
  release = [];
});

test('POST /analyze + GET /analyze/:id', async (t) => {
  const h = harness();
  const spawner: Spawner = async () => ({ code: 1, stdout: '', stderr: 'OAuth token has expired', timedOut: false });
  const analyzer = new Analyzer(spawner, 'tok', mkdtempSync(join(tmpdir(), 'an-')));
  const server = createServer({ store: h.store, scheduler: h.sched, token: 'T', viewerBase: 'x', analyzer });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: 'Bearer T', 'content-type': 'application/json' };
  const bad = await fetch(`${base}/analyze`, { method: 'POST', headers, body: JSON.stringify({ prompt: 'p', files: [{ name: 'a.png', data: '' }] }) });
  assert.equal(bad.status, 400);
  const r = await fetch(`${base}/analyze`, { method: 'POST', headers, body: JSON.stringify({ prompt: 'p', files: [{ name: 't-1.jpg', data: 'eA==' }] }) });
  assert.equal(r.status, 201);
  const { id } = await r.json();
  let job: { status: string; auth?: boolean } = { status: 'queued' };
  for (let i = 0; i < 50 && job.status !== 'failed'; i++) {
    job = await (await fetch(`${base}/analyze/${id}`, { headers })).json();
    await new Promise((res) => setTimeout(res, 5));
  }
  assert.equal(job.status, 'failed');
  assert.equal(job.auth, true);
  assert.equal((await fetch(`${base}/analyze/${id}`)).status, 401);
});
