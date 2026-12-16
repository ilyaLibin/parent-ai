import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { checkDeadman, deadmanDue, validateInboxItem, writeInboxItem } from './secmon.service.js';

const sig = 'a'.repeat(64);

test('validateInboxItem accepts a signed callback and rejects junk', () => {
  assert.deepEqual(validateInboxItem({ ts: 1, kind: 'callback', act: 'b', tok: 'a1b2c3d4e5f6', sig }), {
    ts: 1, kind: 'callback', act: 'b', tok: 'a1b2c3d4e5f6', sig,
  });
  assert.equal(validateInboxItem({ ts: 1, kind: 'command', act: 'status', sig })?.act, 'status');
  assert.equal(validateInboxItem({ ts: 1, kind: 'callback', act: 'b', tok: '../../x', sig }), null);
  assert.equal(validateInboxItem({ ts: 1, kind: 'shell', act: 'b', sig }), null);
  assert.equal(validateInboxItem({ ts: 1, kind: 'callback', act: 'b', sig: 'short' }), null);
  assert.equal(validateInboxItem(null), null);
});

test('writeInboxItem writes one json file, refuses when full', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secmon-'));
  assert.equal(writeInboxItem({ ts: 1, kind: 'callback', act: 'd', tok: 'abcdefabcdef', sig }, dir), true);
  const files = readdirSync(join(dir, 'inbox'));
  assert.equal(files.length, 1);
  assert.match(files[0], /^\d+-[a-f0-9]{8}\.json$/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'inbox', files[0]), 'utf8')).act, 'd');
  for (let i = 0; i < 100; i++) writeFileSync(join(dir, 'inbox', `f${i}.json`), '{}');
  assert.equal(writeInboxItem({ ts: 1, kind: 'callback', act: 'd', sig }, dir), false);
});

test('deadmanDue: only when stale >2h, not paused/disabled, once per heartbeat', () => {
  const now = 10_000_000_000;
  const old = now / 1000 - 3 * 3600;
  assert.equal(deadmanDue({ ts: now / 1000 - 600 }, null, now), null);
  assert.equal(deadmanDue({ ts: old }, null, now), old);
  assert.equal(deadmanDue({ ts: old }, old, now), null);
  assert.equal(deadmanDue({ ts: old, disabled: true }, null, now), null);
  assert.equal(deadmanDue({ ts: old, paused: true, pausedUntil: now / 1000 + 60 }, null, now), null);
  assert.equal(deadmanDue({ ts: old, paused: true, pausedUntil: now / 1000 - 60 }, null, now), old);
  assert.equal(deadmanDue(null, null, now), null);
});

test('checkDeadman sends one alert, then stays quiet', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'secmon-'));
  const now = Date.now();
  writeFileSync(join(dir, 'heartbeat.json'), JSON.stringify({ ts: Math.floor(now / 1000) - 3 * 3600 }));
  const sent: string[] = [];
  const send = async (t: string) => { sent.push(t); };
  assert.equal(await checkDeadman(dir, now, send), true);
  assert.equal(await checkDeadman(dir, now + 600_000, send), false);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /לא רץ כבר 3 שעות/);
});
