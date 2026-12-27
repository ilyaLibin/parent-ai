# Hebrew voiceover — Mount Carmel, earthquakes, volcanoes

- Model `gemini-3.8-flash-tts` (newest TTS model the key lists; the only Pro TTS is 2.5-preview), voice **Sulafat** for all 16 chapters.
- `c1…c6`, `q1…q5`, `v1…v5`: MP3 mono 44.1 kHz 96 kbps, ~-16 LUFS (two-pass loudnorm), ~0.15 s leading / ~0.4 s trailing silence.
- `samples/c1-Puck.mp3` (male), `samples/c1-Laomedeia.mp3` (female): other voices to compare.
- `manifest.json`: model, voice, per chapter duration, text and estimated sentence start times.

`tools/`: `script.py` (exact text + nikud added only to the TTS input), `make.py` (generate → Gemini check → export; key from `.sandbox/gemini.key`, never committed), `review.py` (second-opinion pronunciation check), `reexport.py`, `manifest.py` (needs `whisper` and ffmpeg).
Style direction goes in an "AUDIO PROFILE / DIRECTOR'S NOTES / TRANSCRIPT" prompt (a plain "Say …:" prefix was read aloud); c4 used a short inline tag `[warm, lively, smiling storyteller for kids; medium-slow pace]` because the notes got read aloud for that short text.
