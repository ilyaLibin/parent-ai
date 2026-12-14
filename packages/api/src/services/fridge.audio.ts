import { mkdirSync, readdirSync, unlinkSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

/*
 * Keeps what the fridge speaker sent and what it was answered, per turn, so the owner can
 * listen to them in the task run view: data/fridge/<runId>-in.wav (the request body exactly as
 * received) and <runId>-out.wav (the spoken reply). Header + level stats go into the run's
 * prompt and first step (see describeAudio) — no separate storage.
 */

export type FridgeAudioKind = 'in' | 'out';
export const FRIDGE_AUDIO_KEEP = 200;

export function fridgeAudioDir(): string {
  return join(dirname(process.env.DB_PATH || './data/messages.db'), 'fridge');
}

export function fridgeAudioPath(runId: number, kind: FridgeAudioKind, dir = fridgeAudioDir()): string {
  return join(dir, `${runId}-${kind}.wav`);
}

// ---------------- WAV header ----------------
export interface WavInfo {
  format: number; // 1 = PCM
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  byteRate: number;
  dataOffset: number;
  dataBytes: number; // clamped to what was actually received
  declaredDataBytes: number; // what the header says (0xFFFFFFFF / 0 for streamed WAVs)
  durationMs: number;
}

/** Walks the RIFF chunks (fmt may be followed by LIST etc.). null if this is not a WAV. */
export function parseWavHeader(buf: Buffer): WavInfo | null {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let fmt: Omit<WavInfo, 'dataOffset' | 'dataBytes' | 'declaredDataBytes' | 'durationMs'> | null = null;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ' && body + 16 <= buf.length) {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        byteRate: buf.readUInt32LE(body + 8),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      if (!fmt) return null;
      const dataBytes = Math.min(size, buf.length - body);
      const byteRate = fmt.byteRate || fmt.sampleRate * fmt.channels * (fmt.bitsPerSample / 8);
      return {
        ...fmt, dataOffset: body, dataBytes, declaredDataBytes: size,
        durationMs: byteRate ? Math.round((dataBytes / byteRate) * 1000) : 0,
      };
    }
    off = body + size + (size & 1); // chunks are word-aligned
  }
  return null;
}

// ---------------- levels ----------------
export interface AudioLevels {
  samples: number;
  peakDbfs: number | null; // null = digital silence
  rmsDbfs: number | null;
  clippedPct: number; // samples at ±full scale
}

const dbfs = (x: number): number | null => (x > 0 ? Math.round(20 * Math.log10(x / 32768) * 10) / 10 : null);

/** Level stats of 16-bit PCM (all channels together). null for other formats. */
export function pcm16Levels(buf: Buffer, wav: WavInfo): AudioLevels | null {
  if (wav.format !== 1 || wav.bitsPerSample !== 16) return null;
  const n = Math.floor(wav.dataBytes / 2);
  let peak = 0;
  let sumSq = 0;
  let clipped = 0;
  for (let i = 0; i < n; i++) {
    const s = buf.readInt16LE(wav.dataOffset + i * 2);
    const a = Math.abs(s);
    if (a > peak) peak = a;
    sumSq += s * s;
    if (s >= 32767 || s <= -32767) clipped++;
  }
  return {
    samples: n,
    peakDbfs: dbfs(peak),
    rmsDbfs: n ? dbfs(Math.sqrt(sumSq / n)) : null,
    clippedPct: n ? Math.round((clipped / n) * 1000) / 10 : 0,
  };
}

const fmtDb = (x: number | null) => (x === null ? '-inf' : `${x}`);

/** One line for the run view, with warnings for what we suspect on the ESP32. */
export function describeAudio(body: Buffer, contentType: string): string {
  const head = `audio: ${contentType || '?'}, ${body.length} bytes`;
  const wav = parseWavHeader(body);
  if (!wav) return `${head}, not a WAV`;
  const ch = wav.channels === 1 ? 'mono' : wav.channels === 2 ? 'stereo' : `${wav.channels} ch`;
  const parts = [`${head}, ${wav.sampleRate} Hz ${ch} ${wav.bitsPerSample}-bit${wav.format === 1 ? '' : ` (format ${wav.format})`}, ${(wav.durationMs / 1000).toFixed(2)} s`];
  const warn: string[] = [];
  const lv = pcm16Levels(body, wav);
  if (lv) {
    parts.push(`peak ${fmtDb(lv.peakDbfs)} dBFS, RMS ${fmtDb(lv.rmsDbfs)} dBFS, clipped ${lv.clippedPct.toFixed(1)}%`);
    if (lv.clippedPct > 1) warn.push('CLIPPING');
    if (lv.peakDbfs === null || lv.peakDbfs < -30) warn.push('TOO QUIET');
  }
  if (wav.sampleRate !== 16000) warn.push(`RATE ≠ 16000`);
  if (wav.channels !== 1) warn.push('NOT MONO');
  if (wav.declaredDataBytes !== wav.dataBytes) warn.push(`header says ${wav.declaredDataBytes} data bytes, got ${wav.dataBytes}`);
  return parts.join(', ') + (warn.length ? ` — ⚠ ${warn.join(', ')}` : '');
}

// ---------------- files ----------------
/** Never throws: a failed save must not break the turn. */
export function saveFridgeAudio(runId: number, kind: FridgeAudioKind, data: Buffer, dir = fridgeAudioDir()): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(fridgeAudioPath(runId, kind, dir), data);
    pruneFridgeAudio(FRIDGE_AUDIO_KEEP, dir);
  } catch (err) {
    console.error(`[fridge] saving ${kind} audio for run ${runId} failed:`, err instanceof Error ? err.message : err);
  }
}

/** Keeps the files of the newest `keep` runs (by run id), deletes the rest. */
export function pruneFridgeAudio(keep = FRIDGE_AUDIO_KEEP, dir = fridgeAudioDir()): number {
  if (!existsSync(dir)) return 0;
  const files = readdirSync(dir)
    .map((f) => ({ f, m: f.match(/^(\d+)-(in|out)\.wav$/) }))
    .filter((x): x is { f: string; m: RegExpMatchArray } => !!x.m);
  const runIds = [...new Set(files.map((x) => Number(x.m[1])))].sort((a, b) => b - a);
  const drop = new Set(runIds.slice(keep));
  let removed = 0;
  for (const { f, m } of files) {
    if (!drop.has(Number(m[1]))) continue;
    try { unlinkSync(join(dir, f)); removed++; } catch { /* already gone */ }
  }
  return removed;
}

// ---------------- acknowledgement clip ----------------
/** What the device plays right after the button is released, while the real turn runs. */
export const ACK_TEXT = 'רגע, מטפל בזה.';

/** ack-<hash>.wav: the hash covers text + model + voice, so changing any of them regenerates it.
 *  The name never matches the per-turn pattern, so retention leaves it alone. */
export function ackFileName(text: string, model: string, voice: string): string {
  return `ack-${createHash('sha256').update(`${text}\n${model}\n${voice}`).digest('hex').slice(0, 16)}.wav`;
}

const ackInFlight = new Map<string, Promise<Buffer>>();

/** Cached on disk; generated on first request only. Throws if TTS fails (nothing is cached then). */
export async function getAckWav(
  synth: (text: string) => Promise<Buffer>, model: string, voice: string, text = ACK_TEXT, dir = fridgeAudioDir(),
): Promise<Buffer> {
  const path = join(dir, ackFileName(text, model, voice));
  let p = ackInFlight.get(path);
  if (!p) {
    p = (async () => {
      try { return await readFile(path); } catch { /* not cached yet */ }
      const wav = await synth(text);
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${path}.tmp`, wav);
        renameSync(`${path}.tmp`, path);
      } catch (err) {
        console.error('[fridge] caching ack audio failed:', err instanceof Error ? err.message : err);
      }
      return wav;
    })().finally(() => ackInFlight.delete(path));
    ackInFlight.set(path, p);
  }
  return p;
}
