import { Hono } from 'hono';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { runFridgeTurn, finishFridgeTiming, FridgeTimer, type Step } from '../services/fridge.service.js';
import { synthesizeSpeech, FRIDGE_TTS_MODEL, FRIDGE_TTS_VOICE } from '../services/tts.gemini.js';
import { isWav, wavDurationMs } from '../services/wav.js';
import { parseRange } from '../services/recipe.feed.js';
import { describeAudio, fridgeAudioPath, saveFridgeAudio, getAckWav } from '../services/fridge.audio.js';

/*
 * POST /fridge/talk — the fridge speaker (fridge-ai firmware, ESP32-S3).
 * In:  body = WAV (16 kHz mono PCM16) or text/plain (for testing),
 *      X-Session-Id (same for follow-up rounds), X-Device-Id, optional Bearer FRIDGE_TOKEN.
 * Out: audio/wav to play, X-Fridge-Followup: 1 when the device should listen again.
 *      Accept: application/json (or ?format=json) returns the turn as JSON, no TTS.
 * Each turn keeps data/fridge/<runId>-in.wav (body as received) and <runId>-out.wav (the reply),
 * served by GET /fridge/turns/:runId/in.wav|out.wav for the run view in the dashboard.
 */

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 15 s at 16 kHz ≈ 480 KB
const MIN_AUDIO_MS = 250;
const SORRY = 'סליחה, משהו השתבש. נסו שוב בעוד רגע.';

const fridge = new Hono();

function wantsJson(accept: string | undefined, format: string | undefined): boolean {
  return format === 'json' || (!!accept && accept.includes('application/json') && !accept.includes('audio/'));
}

function audioResponse(wav: Buffer, headers: Record<string, string>): Response {
  return new Response(new Uint8Array(wav), {
    status: 200,
    headers: { 'Content-Type': 'audio/wav', 'Content-Length': String(wav.length), ...headers },
  });
}

function timeSave(timer: FridgeTimer, save: () => void): void {
  const t = Date.now();
  save();
  timer.add('save', Date.now() - t);
}

// Header values must be ASCII; the text is for logs/debugging only.
const textHeader = (s: string) => encodeURIComponent(s).slice(0, 1500);

fridge.post('/fridge/talk', async (c) => {
  const token = process.env.FRIDGE_TOKEN;
  if (token && c.req.header('Authorization') !== `Bearer ${token}`) return c.json({ error: 'Unauthorized' }, 401);

  const len = Number(c.req.header('Content-Length') || 0);
  if (len > MAX_BODY_BYTES) return c.json({ error: 'Audio too large' }, 413);

  const timer = new FridgeTimer();
  const contentType = (c.req.header('Content-Type') || '').split(';')[0].trim().toLowerCase();
  const readT = Date.now();
  const body = Buffer.from(await c.req.arrayBuffer());
  timer.add('read', Date.now() - readT);
  if (body.length > MAX_BODY_BYTES) return c.json({ error: 'Audio too large' }, 413);
  if (body.length === 0) return c.json({ error: 'Empty body' }, 400);

  let audio: { data: Buffer; mimeType: string } | undefined;
  let text: string | undefined;
  if (contentType.startsWith('text/')) {
    text = body.toString('utf8').trim();
    if (!text) return c.json({ error: 'Empty text' }, 400);
  } else if (contentType.startsWith('audio/') || contentType === 'application/octet-stream') {
    const wav = isWav(body);
    if (wav && wavDurationMs(body) < MIN_AUDIO_MS) return c.json({ error: 'Audio too short' }, 400);
    audio = { data: body, mimeType: wav ? 'audio/wav' : contentType };
  } else {
    return c.json({ error: 'Send audio/wav (or text/plain to test)' }, 415);
  }

  const sessionId = (c.req.header('X-Session-Id') || '').trim().slice(0, 64) || randomUUID();
  const deviceId = c.req.header('X-Device-Id') || undefined;
  const json = wantsJson(c.req.header('Accept'), c.req.query('format'));

  let audioInfo: string | undefined;
  if (audio) {
    try { audioInfo = `${describeAudio(body, contentType)}; device ${deviceId ?? '-'}, session ${sessionId}`; } catch (e) { console.error('[fridge] audio stats failed:', e); }
  }

  let turn;
  try {
    turn = await runFridgeTurn({ sessionId, deviceId, audio, text, audioInfo, timer });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const { runId, steps } = err as { runId?: number; steps?: Step[] };
    if (audio && runId) timeSave(timer, () => saveFridgeAudio(runId, 'in', body));
    console.error(`[fridge] turn failed (${deviceId ?? 'unknown'}):`, msg);
    if (json) return c.json({ error: msg, sessionId }, 502);
    // Speak the failure: the device only plays a 2xx reply, otherwise it just beeps.
    try {
      const wav = await timer.time('tts', () => synthesizeSpeech(SORRY));
      if (runId) {
        saveFridgeAudio(runId, 'out', wav);
        if (steps) console.log(`[fridge] run ${runId} ${finishFridgeTiming(runId, steps, timer)}`);
      }
      return audioResponse(wav, { 'X-Fridge-Followup': '0', 'X-Fridge-Error': '1', 'X-Session-Id': sessionId });
    } catch {
      return c.json({ error: msg }, 502);
    }
  }

  if (audio) timeSave(timer, () => saveFridgeAudio(turn.runId, 'in', body));
  console.log(`[fridge] ${deviceId ?? '-'} heard="${turn.heard}" said="${turn.speech}" added=${turn.added.length} followup=${turn.followup}`);
  const result = { heard: turn.heard, speech: turn.speech, followup: turn.followup, added: turn.added, completed: turn.completed, runId: turn.runId };
  if (json) {
    const timing = finishFridgeTiming(turn.runId, turn.steps, timer);
    console.log(`[fridge] run ${turn.runId} ${timing}`);
    return c.json({ sessionId, ...result, timing: timer.toJSON() });
  }

  const headers = {
    'X-Fridge-Followup': turn.followup ? '1' : '0',
    'X-Fridge-Text': textHeader(turn.speech),
    'X-Session-Id': sessionId,
  };
  try {
    const wav = await timer.time('tts', () => synthesizeSpeech(turn.speech));
    saveFridgeAudio(turn.runId, 'out', wav);
    console.log(`[fridge] run ${turn.runId} ${finishFridgeTiming(turn.runId, turn.steps, timer)}`);
    return audioResponse(wav, headers);
  } catch (err) {
    // The list is already updated — a 2xx with no audio makes the device play its "OK" beep.
    console.error('[fridge] TTS failed:', err instanceof Error ? err.message : err);
    console.log(`[fridge] run ${turn.runId} ${finishFridgeTiming(turn.runId, turn.steps, timer)}`);
    return c.json({ sessionId, ...result, followup: false, tts: 'failed' }, 200, { ...headers, 'X-Fridge-Followup': '0' });
  }
});

// Short "one moment" clip the device plays while a turn runs. Cached in data/fridge/, made on first request.
fridge.get('/fridge/ack.wav', async (c) => {
  let wav: Buffer;
  try {
    wav = await getAckWav(synthesizeSpeech, FRIDGE_TTS_MODEL, FRIDGE_TTS_VOICE);
  } catch (err) {
    console.error('[fridge] ack TTS failed:', err instanceof Error ? err.message : err);
    return c.json({ error: 'TTS failed' }, 502);
  }
  return new Response(new Uint8Array(wav), {
    status: 200,
    headers: { 'Content-Type': 'audio/wav', 'Content-Length': String(wav.length), 'Cache-Control': 'public, max-age=86400' },
  });
});

// What the speaker sent / was answered in one turn (run id of the fridge-talk task run).
fridge.get('/fridge/turns/:runId/:file', async (c) => {
  const runId = c.req.param('runId');
  const m = c.req.param('file').match(/^(in|out)\.wav$/);
  if (!/^\d{1,12}$/.test(runId) || !m) return c.json({ error: 'Not found' }, 404);
  let data: Buffer;
  try {
    data = await readFile(fridgeAudioPath(Number(runId), m[1] as 'in' | 'out'));
  } catch {
    return c.json({ error: 'Not found' }, 404);
  }
  // Safari/iOS only plays <audio> from servers that answer Range requests.
  const size = data.length;
  const common = { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400' };
  const range = parseRange(c.req.header('range'), size);
  if (range === 'invalid') return c.body(null, 416, { ...common, 'Content-Range': `bytes */${size}` });
  if (range === 'none') return new Response(new Uint8Array(data), { status: 200, headers: { ...common, 'Content-Length': String(size) } });
  return new Response(new Uint8Array(data.subarray(range.start, range.end + 1)), {
    status: 206,
    headers: { ...common, 'Content-Range': `bytes ${range.start}-${range.end}/${size}`, 'Content-Length': String(range.end - range.start + 1) },
  });
});

export { fridge };
