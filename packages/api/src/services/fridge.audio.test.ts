import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pcm16ToWav } from './wav.js';
import { parseWavHeader, pcm16Levels, describeAudio, pruneFridgeAudio, saveFridgeAudio } from './fridge.audio.js';

function pcm(samples: number[]): Buffer {
  const b = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) => b.writeInt16LE(s, i * 2));
  return b;
}

test('parses a plain 44-byte PCM header', () => {
  const wav = pcm16ToWav(Buffer.alloc(32000), 16000);
  const h = parseWavHeader(wav)!;
  assert.equal(h.sampleRate, 16000);
  assert.equal(h.channels, 1);
  assert.equal(h.bitsPerSample, 16);
  assert.equal(h.format, 1);
  assert.equal(h.dataOffset, 44);
  assert.equal(h.dataBytes, 32000);
  assert.equal(h.durationMs, 1000);
  assert.equal(parseWavHeader(Buffer.from('not a wav at all')), null);
});

test('skips extra chunks before data and clamps a truncated/streamed data size', () => {
  const base = pcm16ToWav(pcm([1, 2, 3, 4]), 44100);
  const list = Buffer.concat([Buffer.from('LIST'), Buffer.from([3, 0, 0, 0]), Buffer.from('abc'), Buffer.from([0])]); // odd size → pad byte
  const wav = Buffer.concat([base.subarray(0, 36), list, base.subarray(36)]);
  wav.writeUInt32LE(0xffffffff, 36 + list.length + 4); // streamed: unknown length
  const h = parseWavHeader(wav)!;
  assert.equal(h.sampleRate, 44100);
  assert.equal(h.dataOffset, 36 + list.length + 8);
  assert.equal(h.dataBytes, 8);
  assert.equal(h.declaredDataBytes, 0xffffffff);
});

test('levels: peak, RMS and clipping in dBFS', () => {
  const half = pcm16ToWav(pcm([16384, -16384, 16384, -16384]), 16000);
  const lv = pcm16Levels(half, parseWavHeader(half)!)!;
  assert.equal(lv.peakDbfs, -6);
  assert.equal(lv.rmsDbfs, -6);
  assert.equal(lv.clippedPct, 0);

  const clip = pcm16ToWav(pcm([32767, -32768, 0, 0]), 16000);
  const c = pcm16Levels(clip, parseWavHeader(clip)!)!;
  assert.equal(c.peakDbfs, 0);
  assert.equal(c.clippedPct, 50);

  const silent = pcm16ToWav(Buffer.alloc(100), 16000);
  const s = pcm16Levels(silent, parseWavHeader(silent)!)!;
  assert.equal(s.peakDbfs, null);
  assert.equal(s.rmsDbfs, null);
});

test('describeAudio flags quiet, clipped and wrong-rate audio', () => {
  const ok = describeAudio(pcm16ToWav(pcm(Array(1600).fill(8000)), 16000), 'audio/wav');
  assert.match(ok, /16000 Hz mono 16-bit, 0\.10 s, peak -12\.2 dBFS, RMS -12\.2 dBFS, clipped 0\.0%/);
  assert.doesNotMatch(ok, /⚠/);
  assert.match(describeAudio(pcm16ToWav(pcm(Array(100).fill(100)), 16000), 'audio/wav'), /TOO QUIET/);
  assert.match(describeAudio(pcm16ToWav(pcm(Array(100).fill(32767)), 16000), 'audio/wav'), /CLIPPING/);
  assert.match(describeAudio(pcm16ToWav(pcm(Array(100).fill(8000)), 8000), 'audio/wav'), /RATE ≠ 16000/);
  assert.match(describeAudio(Buffer.from('xyz'), 'audio/mpeg'), /not a WAV/);
});

test('retention keeps the newest runs and ignores other files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fridge-'));
  for (let id = 1; id <= 5; id++) {
    writeFileSync(join(dir, `${id}-in.wav`), 'x');
    if (id % 2) writeFileSync(join(dir, `${id}-out.wav`), 'x');
  }
  writeFileSync(join(dir, 'notes.txt'), 'x');
  assert.equal(pruneFridgeAudio(2, dir), 5); // runs 1–3: 3 in + 2 out
  assert.deepEqual(readdirSync(dir).sort(), ['4-in.wav', '5-in.wav', '5-out.wav', 'notes.txt']);
});

test('saving never throws', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'fridge-')), 'a-file');
  writeFileSync(file, 'x');
  assert.doesNotThrow(() => saveFridgeAudio(1, 'in', Buffer.from('x'), join(file, 'sub'))); // parent is a file
});

test('ack: cache key follows text/model/voice, generated once, survives retention', async () => {
  const { getAckWav, ackFileName } = await import('./fridge.audio.js');
  const dir = mkdtempSync(join(tmpdir(), 'fridge-'));
  assert.notEqual(ackFileName('a', 'm', 'v'), ackFileName('b', 'm', 'v'));
  assert.notEqual(ackFileName('a', 'm', 'v'), ackFileName('a', 'm', 'w'));
  let calls = 0;
  const synth = async () => { calls++; return Buffer.from('RIFFwav'); };
  const [a, b] = await Promise.all([getAckWav(synth, 'm', 'v', 'hi', dir), getAckWav(synth, 'm', 'v', 'hi', dir)]);
  assert.equal(calls, 1);
  assert.equal(a.toString(), 'RIFFwav');
  assert.equal(b.toString(), 'RIFFwav');
  await getAckWav(synth, 'm', 'v', 'hi', dir);
  assert.equal(calls, 1);
  writeFileSync(join(dir, '1-in.wav'), 'x');
  writeFileSync(join(dir, '2-in.wav'), 'x');
  pruneFridgeAudio(1, dir);
  assert.ok(readdirSync(dir).includes(ackFileName('hi', 'm', 'v')));
  await assert.rejects(getAckWav(async () => { throw new Error('tts down'); }, 'm', 'v', 'other', dir));
  assert.ok(!readdirSync(dir).includes(ackFileName('other', 'm', 'v')));
});
