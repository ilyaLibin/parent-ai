import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pcm16ToWav, sampleRateFromMime, isWav, wavDurationMs } from './wav.js';
import { normalizeItem, itemTitle, getSession, resetSessions } from './fridge.service.js';

test('pcm16ToWav writes a valid header with the right duration', () => {
  const wav = pcm16ToWav(Buffer.alloc(48000), 24000); // 1 s of 24 kHz PCM16
  assert.ok(isWav(wav));
  assert.equal(wav.length, 44 + 48000);
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wavDurationMs(wav), 1000);
});

test('sample rate comes from the Gemini mime type', () => {
  assert.equal(sampleRateFromMime('audio/L16;codec=pcm;rate=24000'), 24000);
  assert.equal(sampleRateFromMime('audio/L16'), 24000);
  assert.equal(sampleRateFromMime(undefined, 16000), 16000);
});

test('items compare without quantity, case or dashes', () => {
  assert.equal(normalizeItem('חלב (2)'), normalizeItem('חלב'));
  assert.equal(normalizeItem('Eggs'), normalizeItem('eggs '));
  assert.equal(normalizeItem('חלב-סויה'), normalizeItem('חלב סויה'));
  assert.notEqual(normalizeItem('חלב'), normalizeItem('חלב סויה'));
});

test('item title carries the quantity only when given', () => {
  assert.equal(itemTitle(' ביצים ', '12'), 'ביצים (12)');
  assert.equal(itemTitle('לחם'), 'לחם');
  assert.equal(itemTitle('לחם', '  '), 'לחם');
});

test('sessions expire after 10 minutes of silence', () => {
  resetSessions();
  const t0 = 1_000_000;
  const s = getSession('abc', t0);
  s.turns = 2;
  assert.equal(getSession('abc', t0 + 60_000).turns, 2);
  assert.equal(getSession('abc', t0 + 60_000 + 11 * 60_000).turns, 0);
});
