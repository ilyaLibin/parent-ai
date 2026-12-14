/** Minimal WAV (RIFF, PCM16 mono) helpers for the fridge voice endpoint. */

export function pcm16ToWav(pcm: Buffer, sampleRate: number, channels = 1): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Gemini returns raw PCM as e.g. "audio/L16;codec=pcm;rate=24000". */
export function sampleRateFromMime(mime: string | undefined, fallback = 24000): number {
  const m = mime?.match(/rate=(\d+)/i);
  return m ? parseInt(m[1], 10) : fallback;
}

export function isWav(buf: Buffer): boolean {
  return buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE';
}

/** Duration in ms of a PCM16 WAV, from its header (0 if not a WAV). */
export function wavDurationMs(buf: Buffer): number {
  if (!isWav(buf) || buf.length < 44) return 0;
  const byteRate = buf.readUInt32LE(28);
  return byteRate ? Math.round(((buf.length - 44) / byteRate) * 1000) : 0;
}
