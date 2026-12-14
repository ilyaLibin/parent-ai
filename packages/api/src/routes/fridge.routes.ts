import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { runFridgeTurn } from '../services/fridge.service.js';
import { synthesizeSpeech } from '../services/tts.gemini.js';
import { isWav, wavDurationMs } from '../services/wav.js';

/*
 * POST /fridge/talk — the fridge speaker (fridge-ai firmware, ESP32-S3).
 * In:  body = WAV (16 kHz mono PCM16) or text/plain (for testing),
 *      X-Session-Id (same for follow-up rounds), X-Device-Id, optional Bearer FRIDGE_TOKEN.
 * Out: audio/wav to play, X-Fridge-Followup: 1 when the device should listen again.
 *      Accept: application/json (or ?format=json) returns the turn as JSON, no TTS.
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

// Header values must be ASCII; the text is for logs/debugging only.
const textHeader = (s: string) => encodeURIComponent(s).slice(0, 1500);

fridge.post('/fridge/talk', async (c) => {
  const token = process.env.FRIDGE_TOKEN;
  if (token && c.req.header('Authorization') !== `Bearer ${token}`) return c.json({ error: 'Unauthorized' }, 401);

  const len = Number(c.req.header('Content-Length') || 0);
  if (len > MAX_BODY_BYTES) return c.json({ error: 'Audio too large' }, 413);

  const contentType = (c.req.header('Content-Type') || '').split(';')[0].trim().toLowerCase();
  const body = Buffer.from(await c.req.arrayBuffer());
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

  let turn;
  try {
    turn = await runFridgeTurn({ sessionId, deviceId, audio, text });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[fridge] turn failed (${deviceId ?? 'unknown'}):`, msg);
    if (json) return c.json({ error: msg, sessionId }, 502);
    // Speak the failure: the device only plays a 2xx reply, otherwise it just beeps.
    try {
      return audioResponse(await synthesizeSpeech(SORRY), { 'X-Fridge-Followup': '0', 'X-Fridge-Error': '1', 'X-Session-Id': sessionId });
    } catch {
      return c.json({ error: msg }, 502);
    }
  }

  console.log(`[fridge] ${deviceId ?? '-'} heard="${turn.heard}" said="${turn.speech}" added=${turn.added.length} followup=${turn.followup}`);
  if (json) return c.json({ sessionId, ...turn });

  const headers = {
    'X-Fridge-Followup': turn.followup ? '1' : '0',
    'X-Fridge-Text': textHeader(turn.speech),
    'X-Session-Id': sessionId,
  };
  try {
    return audioResponse(await synthesizeSpeech(turn.speech), headers);
  } catch (err) {
    // The list is already updated — a 2xx with no audio makes the device play its "OK" beep.
    console.error('[fridge] TTS failed:', err instanceof Error ? err.message : err);
    return c.json({ sessionId, ...turn, followup: false, tts: 'failed' }, 200, { ...headers, 'X-Fridge-Followup': '0' });
  }
});

export { fridge };
