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
