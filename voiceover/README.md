# Hebrew voiceover — Mount Carmel, earthquakes, volcanoes; Makhtesh Ramon film

- Model `gemini-3.8-flash-tts` (newest TTS model the key lists; the only Pro TTS is 2.5-preview), voice **Sulafat** for all chapters (`m1…m6` Makhtesh Ramon, `r1…r6` water drop, `d` Dead Sea, `s` stalactite cave, `l` Moon, `e` summer and winter, `p` planes, `b` ships, `k` locks).
- `c1…c6`, `q1…q5`, `v1…v5`: MP3 mono 44.1 kHz 96 kbps, ~-16 LUFS (two-pass loudnorm), ~0.15 s leading / ~0.4 s trailing silence.
- `samples/c1-Puck.mp3` (male), `samples/c1-Laomedeia.mp3` (female): other voices to compare.
- `manifest.json`: model, voice, per chapter duration, text and estimated sentence start times.

`tools/`: `script.py` (exact text + nikud added only to the TTS input), `make.py` (generate → Gemini check → export; key from `.sandbox/gemini.key`, never committed), `review.py` (second-opinion pronunciation check), `reexport.py`, `manifest.py` (needs `whisper` and ffmpeg).
Style direction goes in an "AUDIO PROFILE / DIRECTOR'S NOTES / TRANSCRIPT" prompt (a plain "Say …:" prefix was read aloud); c4 used a short inline tag `[warm, lively, smiling storyteller for kids; medium-slow pace]` because the notes got read aloud for that short text.

**Static at the end (fixed 2026-12-28):** the TTS returns a whole WAV file (RIFF with a trailing ~7.7 KB `C2PA` metadata chunk), not bare PCM. `make.py` used to wrap all of it as PCM, so the metadata played as ~0.2 s of loud static after the last word. `pcm_from_response` now keeps only the `data` chunk by its declared size, and `tail_static` fails a take (and the exported MP3) when the last 0.3 s before the trailing silence holds ≥0.05 s of loud (> -20 dBFS), spectrally flat (> 0.15, measured at 16 kHz) sound. Tested on the old takes: 48/48 with static flagged, 42/42 clean ones passed. The `c*`/`q*`/`v*` MP3s and the two samples in this folder are still the old exports (the owner cleaned their own copies); `reexport.py` would rebuild them from the stored takes without new API calls. m2 also needed the short inline tag direction (the notes were read aloud).

**r1…r6 (water drop):** made with one extra style line, `VO_STYLE_EXTRA="Tone: a bit more playful, full of wonder, like following a tiny drop of water on an adventure."` (`make.py` reads it; unset = the usual prompt). r1, r2, r5 first came out fast (~10–11 characters/s), so 3 more takes each were made and the passing take closest to 9 characters/s (the pace of the other films) was kept.

**d, s, l, e, p, b, k (2026-12-28):** the playful style line (`VO_STYLE_EXTRA="Tone: a bit more playful, full of wonder."`) with the pace held at the r3/r4/r6 pace: `VO_MAX_CPS=9.8 VO_MIN_CPS=6.5` (characters of script per second of raw audio; a take outside fails and is redone). After two takes that read the notes aloud a clip switches to the inline tag direction. `start_blip` fails a take that opens with a short breath/click followed by a gap. Per-clip pronunciation hints for the checkers are `PRON` in `script.py`. Sentence starts: whisper times snapped to pauses, then `verify_starts.heard` listens at each candidate pause end and keeps the earliest one whose audio begins with the sentence's first word (`manifest.py --no-verify` skips that).

## safa/shoresh — Hebrew lesson "what is a shoresh" (3rd grade)
Same model, voice Sulafat, playful style line, pace 6.5–9.8 chars/s for narration, same export. Script set `tools/safa_shoresh.py` (fully pointed text; narration sentences split by `|`, never read). Run with `VO_SET=safa_shoresh`:
- `rounds.py <ids>`: per clip up to 4 rounds of make.py (with its checks) + the second-opinion review, which checks EVERY word against its nikud (vowels, stress, shin/sin, dagesh); stops at a clean round, else keeps the round with the fewest problems.
- word lists (`w*`): the take is split into its words at the silences (exactly N parts or the take fails), then rebuilt with exactly 0.7 s from one word's end to the next word's start; no pace limit.
- `set_manifest.py`: `safa/shoresh/manifest.json` — sentence starts verified by listening; for word lists the start/end of every word, each cut-out word transcribed to check it.
- `proofread.py`: a text model's second opinion on the nikud of the word lists.
- `safa/shoresh/today/`: the whole lesson made with `gemini-2.5-pro-preview-tts` (same voice Sulafat, same prompt and checks; `VO_TTS_MODEL`, `VO_OUT_DIR`) while the 3.8 TTS daily quota was used up; at most 3 takes per clip; `doubtful` in its manifest lists what the checks still flag. Short clips that linear loudnorm can't bring to -16 LUFS under the peak limit get a fixed gain + limiter instead.

## Default process (from 2026-12-29) — cheap mode

The TTS model's daily quota (about 100 requests per day per model on this key's Tier 1, measured: 102 takes on 28.12 before the first 429) is the bottleneck, so every take counts.

1. **One take per clip.** A second take only when the check finds a real error in the words: a wrong, missing, extra or repeated word; a wrong vowel or stress that changes how the word sounds (wrong nikud); the ending cut off; the style direction read aloud; static or a glitch. **Never for pace, tone or energy.** **At most 2 takes**; if both are wrong, keep the better one and list it under `doubtful` in the manifest.
2. **One check call per take.** A single call that returns the verbatim transcript plus, for every word, whether it sounds as written (as its nikud, when the text is pointed), cut-off, extra words and direction read aloud. No separate second-opinion review, no pace limit (`VO_MAX_CPS`/`VO_MIN_CPS` unset; the pace is only reported).
3. **Sentence starts without listening when the pauses are clear:** if silencedetect finds exactly the sentence breaks (the n-1 longest pauses are each ≥ 0.25 s and clearly longer than every other pause), use them as they are. Whisper + pause snapping only when they are not clear, and at most one listening call for a boundary that is still unclear.
4. **Batch short clips into one request**, like the word lists: h1–h5 are read as one list with a long pause (~1.5 s) between items, split at the 4 longest pauses (each must be ≥ 1.0 s and longer than every pause inside an item, else the batch is split differently or h5 is made on its own), and each part is exported as its own file with the normal trimming and loudness. One check call for the batch.
5. **Word lists:** one request and one check call per list; word start/end come from the split (exact by construction), no listening per word.
6. No re-verification of clips that are already done, and no manifest run over other sets than the one being made.

Expected for the rest of the shoresh lesson with gemini-3.8-flash-tts: 11 narration requests + 1 batch (h1, h2, h3, h5) + 8 word lists = 20 TTS requests and 20 check calls, at most 40 + 40 with second takes.

## Placeholder voice (macOS Carmit, no network, no cost)
`tools/placeholder.py <in_dir> <out_dir> [--rate 155] [--gap 0.30] [--pad 0.03] [--letter-names]`: one `say -v Carmit` call per item (Hebrew with nikud), each item's silence set to ~0.03 s at both ends, items joined with 0.30 s of silence → `<lesson>.mp3` (mono, 24 kHz, 40 kbps, ~-16 LUFS for the whole file; gain, plus a delay-compensated limiter only if peaks would pass -1 dBFS) and `<lesson>.json` = `{"dur", "t": {id: [start, end]}}` (3 decimals, the trimmed item inside the file). A standalone letter with a geresh (ק׳) is said as the letter's name by Carmit herself (checked for all 22 letters); an ASCII/typographic apostrophe instead of ׳ is turned into ׳ (Carmit reads `'` wrongly); `--letter-names` replaces letter + geresh by the pointed name. Test: `placeholder/test/`.
