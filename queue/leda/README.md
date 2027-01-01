# The music stories with Leda

Ilya chose the voice on 31 December 2026: "This is the one! Leda". All 28 stories of the music section are recorded again with her, exactly as in the audition `voice/pilot/Leda19.mp3`. Jobs: this folder. Results: `voice/leda/<name>.mp3` and `voice/leda/<name>.json` (`{"t": {"a.0": [start, end], ...}}`, seconds, every id of the job). Leave `voice/<name>/` and `voice/pilot/` as they are.

**How:** the script `radio.py` of session 42 (`.claude/worktrees/mcp-session-42/.sandbox/voice/`) with the prompt of the Leda audition in `pilot19.py` there (the girl of seventeen who plays in a band and talks to a kid of nine like to a younger brother she likes), plus the `direction` of each part. Copy both files into your own sandbox first. The same prompt, word for word, in all 28, so that she stays one person. Model `gemini-2.5-flash-preview-tts`, one take for each part, at most two repeats.

**Pauses:** a gap between two lines over 0.6 s becomes 0.5 s, unless the line ends with "…". A silence over 1.5 s becomes 1.5 s. 0.8 s between parts. Mono, 24 kHz, 56 kbps, -16.5 LUFS, and no part more than 1.5 LU louder or softer than the others.

**Check each part once** (the check model): every word there, nothing extra, no wrong stress in the words of `say`, native Hebrew, no shouting, no cartoon. The first word and the last word must be whole.

**Words that this model read wrong before.** What helped then:

| word | should be | what helped |
| --- | --- | --- |
| אפריקה | AF-ri-ka | spelled אָפְרִיקָה |
| נִיצֵּחַ | ni-TZE-ach | look what your repaired job has |
| כֶּבֶל | KE-vel (a cable) | בַּקֶּוֶל |
| טורקיה | TUR-ki-ya | the word without nikud |
| וינה, שיקגו | VI-na, shi-KA-go | said in the direction |
| הַדִּי־גֵ׳יי | ha-DI-jey | הַדִי גֵ׳יי |
| הִצְלִיחַ | hitz-LI-ach, not "hitzlicha" | הִצְלִיאַח |
| נִרְאֶה | nir-E, not nir-A | נִירְאֶה |
| בּוֹאוּ | BO-u | בּוֹ־אוּ |
| פֶּדַל | PE-dal | said in the direction |
| מַרְשָׁל | MAR-shal | look what your repaired job has |
| תּוֹפְפוּ | tofe-FU, never to-FE-fu and never TO-fefu | the word without nikud, and "to-fe-FU, never to-FE-fu" in the direction |
| יַפָּן, פָּרִיז | ya-PAN, pa-RIZ, and their first sound whole | |
| כְּרִיסְטוֹפוֹרִי | kris-TO-fo-ri | |
| סִינְקוֹפָּה | sin-KO-pa, one word without gaps | |
| פְּיֶיר שֶׁפֶר | pyer she-FER | |
| אַרְפֶּג׳וֹ | ar-PE-jo | |
| כֶּבֶל | | better another word: she says kabel in most takes |
| תְּסַקְרְצ׳וּ | | better: תַּעֲשׂוּ סְקְרַצ׳ |
| מוּג (Bob Moog) | like vogue | מוֹג |
| 2024, 1973 and the other years | in words | written out in the text |

"u-" said as "ve-" is everyday speech and fine.

**All 28 were done in the night of 1 January 2027 and are on the site.** What was learned: without whisper (`VOICE_WHISPER=false`) a story takes a few minutes instead of half an hour, and the sentence breaks come from the silences. One session at a time is faster than three. Bring the parts to the same level at the end (`radio_leda_rebuild.py`), or they are up to 4 LU apart. A direction like "out of breath" makes breathing sounds: write "only speech".
