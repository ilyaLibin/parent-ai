import { getGeminiClient } from './gemini.service.js';
import { pcm16ToWav, sampleRateFromMime, isWav } from './wav.js';

// Gemini TTS detects the language itself (Hebrew, Russian, English…), unlike the local
// Kokoro service, which only speaks English.
export const FRIDGE_TTS_MODEL = process.env.FRIDGE_TTS_MODEL || 'gemini-3.8-flash-lite-tts';
export const FRIDGE_TTS_VOICE = process.env.FRIDGE_TTS_VOICE || 'Kore';

/** Text → WAV (PCM16 mono, Gemini's native rate, 24 kHz). */
export async function synthesizeSpeech(text: string): Promise<Buffer> {
  const ai = getGeminiClient();
  const res = await ai.models.generateContent({
    model: FRIDGE_TTS_MODEL,
    contents: [{ role: 'user', parts: [{ text }] }],
    config: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: FRIDGE_TTS_VOICE } } },
    },
  });
  const part = res.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
  if (!part?.inlineData?.data) throw new Error('TTS returned no audio');
  const raw = Buffer.from(part.inlineData.data, 'base64');
  if (isWav(raw)) return raw;
  return pcm16ToWav(raw, sampleRateFromMime(part.inlineData.mimeType));
}
