# Hebrew voiceover — Mount Carmel, earthquakes, volcanoes; Makhtesh Ramon film

- Model `gemini-3.8-flash-tts` (newest TTS model the key lists; the only Pro TTS is 2.5-preview), voice **Sulafat** for all chapters (`m1…m6`: the Makhtesh Ramon film; `r1…r6`: the water-drop film).
- `c1…c6`, `q1…q5`, `v1…v5`: MP3 mono 44.1 kHz 96 kbps, ~-16 LUFS (two-pass loudnorm), ~0.15 s leading / ~0.4 s trailing silence.
- `samples/c1-Puck.mp3` (male), `samples/c1-Laomedeia.mp3` (female): other voices to compare.
- `manifest.json`: model, voice, per chapter duration, text and estimated sentence start times.

`tools/`: `script.py` (exact text + nikud added only to the TTS input), `make.py` (generate → Gemini check → export; key from `.sandbox/gemini.key`, never committed), `review.py` (second-opinion pronunciation check), `reexport.py`, `manifest.py` (needs `whisper` and ffmpeg).
Style direction goes in an "AUDIO PROFILE / DIRECTOR'S NOTES / TRANSCRIPT" prompt (a plain "Say …:" prefix was read aloud); c4 used a short inline tag `[warm, lively, smiling storyteller for kids; medium-slow pace]` because the notes got read aloud for that short text.

**Static at the end (fixed 2026-12-28):** the TTS returns a whole WAV file (RIFF with a trailing ~7.7 KB `C2PA` metadata chunk), not bare PCM. `make.py` used to wrap all of it as PCM, so the metadata played as ~0.2 s of loud static after the last word. `pcm_from_response` now keeps only the `data` chunk by its declared size, and `tail_static` fails a take (and the exported MP3) when the last 0.3 s before the trailing silence holds ≥0.05 s of loud (> -20 dBFS), spectrally flat (> 0.15, measured at 16 kHz) sound. Tested on the old takes: 48/48 with static flagged, 42/42 clean ones passed. The `c*`/`q*`/`v*` MP3s and the two samples in this folder are still the old exports (the owner cleaned their own copies); `reexport.py` would rebuild them from the stored takes without new API calls. m2 also needed the short inline tag direction (the notes were read aloud).

**r1…r6 (water drop):** made with one extra style line, `VO_STYLE_EXTRA="Tone: a bit more playful, full of wonder, like following a tiny drop of water on an adventure."` (`make.py` reads it; unset = the usual prompt). r1, r2, r5 first came out fast (~10–11 characters/s), so 3 more takes each were made and the passing take closest to 9 characters/s (the pace of the other films) was kept.
