import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fridge } from './fridge.routes.js';
import { pcm16ToWav } from '../services/wav.js';

test('rejects a wrong token when FRIDGE_TOKEN is set', async () => {
  process.env.FRIDGE_TOKEN = 'secret';
  try {
    const res = await fridge.request('/fridge/talk', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'milk' });
    assert.equal(res.status, 401);
  } finally {
    delete process.env.FRIDGE_TOKEN;
  }
});

test('rejects unsupported content types and empty bodies', async () => {
  assert.equal((await fridge.request('/fridge/talk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 415);
  assert.equal((await fridge.request('/fridge/talk', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: '' })).status, 400);
});

test('rejects a WAV shorter than 250 ms', async () => {
  const wav = pcm16ToWav(Buffer.alloc(16000 * 2 * 0.1), 16000);
  const res = await fridge.request('/fridge/talk', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: new Uint8Array(wav) });
  assert.equal(res.status, 400);
});

test('serves stored turn audio with Range support, 404 otherwise', async () => {
  const { saveFridgeAudio } = await import('../services/fridge.audio.js');
  const wav = pcm16ToWav(Buffer.alloc(3200), 16000);
  saveFridgeAudio(987654, 'in', wav);
  const full = await fridge.request('/fridge/turns/987654/in.wav');
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'audio/wav');
  assert.equal((await full.arrayBuffer()).byteLength, wav.length);
  const part = await fridge.request('/fridge/turns/987654/in.wav', { headers: { Range: 'bytes=0-1' } });
  assert.equal(part.status, 206);
  assert.equal(Buffer.from(await part.arrayBuffer()).toString('ascii'), 'RI');
  assert.equal((await fridge.request('/fridge/turns/987654/out.wav')).status, 404);
  assert.equal((await fridge.request('/fridge/turns/..%2F..%2Fmessages/in.wav')).status, 404);
  assert.equal((await fridge.request('/fridge/turns/987654/x.wav')).status, 404);
});

test('ack.wav is served from the disk cache without calling TTS', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { ackFileName, ACK_TEXT, fridgeAudioDir } = await import('../services/fridge.audio.js');
  const { FRIDGE_TTS_MODEL, FRIDGE_TTS_VOICE } = await import('../services/tts.gemini.js');
  const wav = pcm16ToWav(Buffer.alloc(4800), 24000);
  mkdirSync(fridgeAudioDir(), { recursive: true });
  writeFileSync(join(fridgeAudioDir(), ackFileName(ACK_TEXT, FRIDGE_TTS_MODEL, FRIDGE_TTS_VOICE)), wav);
  // No Gemini key in tests: a TTS call would fail with 502.
  const res = await fridge.request('/fridge/ack.wav');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'audio/wav');
  assert.equal(res.headers.get('cache-control'), 'public, max-age=86400');
  assert.equal((await res.arrayBuffer()).byteLength, wav.length);
});
