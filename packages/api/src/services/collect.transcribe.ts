// Speech transcript of a reel's audio (the fetcher's audio.mp3, ~32 kbps mono) with Gemini,
// for the collection analysis. Audio only — Claude reads the frames itself. No tools: the
// audio is untrusted. A failed transcript is never fatal.
import { readFileSync, statSync } from 'node:fs';
import { getGeminiClient, GEMINI_MODEL } from './gemini.service.js';

const MAX_INLINE_BYTES = 15 * 1024 * 1024; // inline requests are capped at 20 MB in total
const MAX_CHARS = 8000;

export const TRANSCRIBE_PROMPT =
  'Transcribe the speech in this audio, in its original language. One line per sentence, ' +
  'each starting with its time in seconds, like "[12s] ...". Keep names of places, products and ' +
  'brands as heard. Ignore music and song lyrics. If there is no speech, reply with exactly: NONE. ' +
  'Reply with the transcript only.';

export function cleanTranscript(text: string | undefined): string | null {
  const t = (text ?? '').trim();
  if (!t || /^none\.?$/i.test(t)) return null;
  return t.slice(0, MAX_CHARS);
}

export async function transcribeAudio(path: string): Promise<{ text: string | null; tokens: { input_tokens: number; output_tokens: number } }> {
  const tokens = { input_tokens: 0, output_tokens: 0 };
  if (statSync(path).size > MAX_INLINE_BYTES) return { text: null, tokens };
  const res = await getGeminiClient().models.generateContent({
    model: GEMINI_MODEL,
    contents: [{ role: 'user', parts: [
      { inlineData: { mimeType: 'audio/mp3', data: readFileSync(path).toString('base64') } },
      { text: TRANSCRIBE_PROMPT },
    ] }],
  });
  tokens.input_tokens = res.usageMetadata?.promptTokenCount ?? 0;
  tokens.output_tokens = res.usageMetadata?.candidatesTokenCount ?? 0;
  return { text: cleanTranscript(res.text), tokens };
}
