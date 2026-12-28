#!/usr/bin/env python3
"""Generate, check and export the Hebrew voiceover with Gemini TTS.

Usage: make.py [ids...] [--voice NAME] [--out DIR] [--tries N]
The API key is read from $GEMINI_KEY_FILE (default .sandbox/gemini.key); it is never printed.
Raw WAVs, attempts and check reports go to .sandbox/voiceover/ (gitignored).
"""
import argparse, base64, concurrent.futures as cf, difflib, json, math, os, re, struct, subprocess, sys, time, urllib.request, wave

sys.path.insert(0, os.path.dirname(__file__))
from script import SCRIPT, with_nikud, pron_hints

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
WORK = os.path.join(ROOT, ".sandbox", "voiceover")
TTS_MODEL = os.environ.get("VO_TTS_MODEL", "gemini-3.8-flash-tts")
CHECK_MODEL = "gemini-3.8-flash"
API = "https://generativelanguage.googleapis.com/v1beta/models/"
# VO_SET=<module in tools/> switches to another script set (own output folder and work folder).
SET = os.environ.get("VO_SET")
OUT_DIR = os.path.join(ROOT, "voiceover")
SET_MOD = None
if SET:
    import importlib
    SET_MOD = importlib.import_module(SET)
    SCRIPT, with_nikud, pron_hints = SET_MOD.SCRIPT, SET_MOD.tts_text, SET_MOD.pron_hints
    WORK = os.path.join(WORK, SET)
    OUT_DIR = os.path.join(ROOT, SET_MOD.OUT_DIR)
if os.environ.get("VO_OUT_DIR"):  # e.g. a version made with another TTS model
    OUT_DIR = os.path.join(ROOT, os.environ["VO_OUT_DIR"])
if TTS_MODEL != "gemini-3.8-flash-tts":
    WORK = os.path.join(WORK, TTS_MODEL)


def plain_len(text):
    """Length of the script text without nikud and sentence separators (for pace)."""
    return len(re.sub("[\u0591-\u05C7]", "", text.replace(" | ", " ")))


def expected_seconds(cid):
    if SET_MOD and hasattr(SET_MOD, "expected_seconds"):
        return SET_MOD.expected_seconds(cid)
    return plain_len(SCRIPT[cid]) / 9.5  # ~9.5 chars/s at this pace


KEY = open(os.environ.get("GEMINI_KEY_FILE", os.path.join(ROOT, ".sandbox", "gemini.key"))).read().strip()

DIRECTION = ("# AUDIO PROFILE: Storyteller for kids\n"
             "## THE SCENE\nA cozy room. A warm, lively, smiling storyteller tells curious 8-year-olds "
             "an amazing science story in natural Israeli Hebrew.\n"
             "### DIRECTOR'S NOTES\nStyle: warm, smiling, curious, full of wonder, not a news reader.\n"
             + os.environ.get("VO_STYLE_EXTRA", "") +
             "Pace: medium-slow, short pauses between sentences.\n"
             "Pronunciation: follow the nikud exactly.\n"
             "#### TRANSCRIPT\n")


def post(model, body, timeout=180):
    req = urllib.request.Request(API + model + ":generateContent", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", "x-goog-api-key": KEY})
    for attempt in range(6):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            msg = e.read().decode(errors="replace")[:300]
            if e.code in (429, 500, 503) and attempt < 5:
                time.sleep(10 * (attempt + 1)); continue
            raise RuntimeError(f"{model} HTTP {e.code}: {msg}")
        except (urllib.error.URLError, TimeoutError) as e:
            if attempt < 5:
                time.sleep(5); continue
            raise


# Fallback for short texts, where the notes format sometimes gets read out loud.
DIRECTION_TAGS = "[warm, lively, smiling storyteller for kids; " + os.environ.get("VO_TAG_EXTRA", "") + "medium-slow pace] "
PROMPT_STYLE = os.environ.get("VO_PROMPT", "notes")
MAX_CPS = float(os.environ.get("VO_MAX_CPS", "0")) or None
MIN_CPS = float(os.environ.get("VO_MIN_CPS", "0")) or None


def pcm_from_response(raw, mime):
    """The TTS may return a whole WAV file (RIFF, with a trailing C2PA metadata chunk) or bare PCM.
    Keep only the bytes of the `data` chunk, by its declared size; anything else decoded as PCM is loud static."""
    rate = int(re.search(r"rate=(\d+)", mime).group(1)) if "rate=" in mime else 24000
    if raw[:4] != b"RIFF" or raw[8:12] != b"WAVE":
        return raw[: len(raw) // 2 * 2], rate
    pos, pcm = 12, None
    while pos + 8 <= len(raw):
        cid, size = struct.unpack("<4sI", raw[pos:pos + 8])
        body = raw[pos + 8:pos + 8 + size]
        if cid == b"fmt ":
            fmt, ch, rate, _, _, bits = struct.unpack("<HHIIHH", body[:16])
            if (fmt, ch, bits) != (1, 1, 16):
                raise RuntimeError(f"unexpected WAV format {fmt}/{ch}ch/{bits}bit")
        elif cid == b"data":
            if len(body) < size:
                raise RuntimeError(f"WAV data chunk truncated ({len(body)} of {size} bytes)")
            pcm = body
        pos += 8 + size + (size & 1)
    if pcm is None:
        raise RuntimeError("WAV without a data chunk")
    return pcm, rate


def tts(text, voice, path, style=None):
    prefix = DIRECTION_TAGS if (style or PROMPT_STYLE) == "tags" else DIRECTION
    body = {"contents": [{"parts": [{"text": prefix + with_nikud(text)}]}],
            "generationConfig": {"responseModalities": ["AUDIO"],
                                 "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": voice}}}}}
    res = post(TTS_MODEL, body)
    part = res["candidates"][0]["content"]["parts"][0]["inlineData"]
    pcm, rate = pcm_from_response(base64.b64decode(part["data"]), part.get("mimeType", ""))
    with wave.open(path, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate); w.writeframes(pcm)
    return len(pcm) / 2 / rate


def tail_static(path, window=0.3, block=256, sr=16000):
    """Loud, spectrally flat sound in the last `window` s before the trailing silence (= decoded non-audio bytes).
    Returns (bad, detail). Measured at 16 kHz: static -4..-15 dBFS with flatness 0.22-0.58; speech louder than -20 dBFS stays at or below 0.07."""
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-ac", "1", "-ar", str(sr), "-f", "s16le", "-"],
                         capture_output=True, check=True).stdout
    x = struct.unpack(f"<{len(raw) // 2}h", raw)
    blocks = [x[i:i + block] for i in range(0, len(x) - block + 1, block)]
    level = [10 * math.log10(max(1e-12, sum(v * v for v in b) / block) / 32768 ** 2) for b in blocks]
    last = max((i for i, l in enumerate(level) if l > -50), default=-1)  # speech (or static) end
    if last < 0:
        return True, "no audio"
    first = max(0, last + 1 - int(window * sr / block))
    win = [0.5 - 0.5 * math.cos(2 * math.pi * n / block) for n in range(block)]
    bad = 0
    for b, l in zip(blocks[first:last + 1], level[first:last + 1]):
        if l <= -20:
            continue
        spec = []
        for k in range(1, block // 2):
            re_ = sum(b[n] * win[n] * math.cos(2 * math.pi * k * n / block) for n in range(block))
            im_ = sum(b[n] * win[n] * math.sin(2 * math.pi * k * n / block) for n in range(block))
            spec.append(re_ * re_ + im_ * im_ + 1e-9)
        flat = math.exp(sum(math.log(p) for p in spec) / len(spec)) / (sum(spec) / len(spec))
        bad += flat > 0.15
    return bad * block / sr >= 0.05, f"{bad * block / sr:.2f}s of loud flat noise in the last {window}s"


CHECK_PROMPT = """This audio is a Hebrew voiceover for children. The intended text is:
<<<{text}>>>
Expected pronunciations: מגמה=MAG-ma, לבה=LA-va, טוף=tuf, גיר=gir, דולומיט=dolo-MIT, קירטון=kir-TON, העתק=he'e-TEK, עוספיה=us-FI-ya, דלית אל־כרמל=DAL-yat el-KAR-mel, זכרון יעקב=zikh-RON ya'a-KOV, בזלת=ba-ZE-let, ממ״ד=ma-MAD, תא=ta, מתחתן=mi-takh-TAN, מכתש=makh-TESH, רמון=ra-MON, מטאור=mete-OR, קמר=KE-mer, נחל=NA-khal, נחלים=nekha-LIM, שחקו=sha-kha-KU, יעלים=ye'e-LIM, אמוניטים=amo-NI-tim, מכסה=mikh-SE, אדים=e-DIM, אדי מים=e-DEY MA-yim, גרגר=gar-GER, זעירה=ze'i-RA, ענן=a-NAN, קופאות=kof-OT, פתיתי שלג=pti-TEY SHE-leg, נמסות=ne-ma-SOT, לחמנייה=lakhma-ni-YA, דינוזאור=dino-ZA-ur, נהיה=nih-YA.
{extra}
Listen carefully and answer in JSON:
- transcript: a verbatim Hebrew transcription of exactly what is spoken (without nikud).
- issues: a list of real problems only: words mispronounced (wrong vowels/stress that a Hebrew-speaking child would notice), words missing, added or repeated, the ending cut off, any English or stage directions/notes read aloud, strong foreign accent, long silences or glitches. Each issue: {{"type": "mispronounced|missing|extra|cutoff|direction_read|accent|glitch", "word": "...", "detail": "..."}}. Empty list if none.
- ok: true if a native Israeli listener would accept it as is.
"""
CHECK_SCHEMA = {"type": "object", "properties": {
    "transcript": {"type": "string"},
    "issues": {"type": "array", "items": {"type": "object", "properties": {
        "type": {"type": "string"}, "word": {"type": "string"}, "detail": {"type": "string"}}, "required": ["type", "detail"]}},
    "ok": {"type": "boolean"}}, "required": ["transcript", "issues", "ok"]}


def norm_words(s):
    s = s.replace("\u05BE", " ").replace("-", " ")
    s = re.sub("[\u0591-\u05C7]", "", s).replace("\u05F4", "").replace('"', "")
    return re.sub("[^\u05D0-\u05EA ]", " ", s).split()


def check(text, wav):
    data = base64.b64encode(open(wav, "rb").read()).decode()
    body = {"contents": [{"parts": [{"inlineData": {"mimeType": "audio/wav", "data": data}},
                                    {"text": CHECK_PROMPT.format(text=text.replace(" | ", " "), extra=("For this clip also: " + pron_hints(text)) if pron_hints(text) else "")}]}],
            "generationConfig": {"responseMimeType": "application/json", "responseSchema": CHECK_SCHEMA, "temperature": 0}}
    res = post(CHECK_MODEL, body)
    out = json.loads(res["candidates"][0]["content"]["parts"][0]["text"])
    want, got = norm_words(text), norm_words(out["transcript"])
    k = lambda ws: [w.replace("\u05D5", "").replace("\u05D9", "") for w in ws]  # full/defective spelling
    want, got = k(want), k(got)
    sm = difflib.SequenceMatcher(a=want, b=got, autojunk=False)
    diff = [f"{op}: {' '.join(want[a1:a2])} -> {' '.join(got[b1:b2])}" for op, a1, a2, b1, b2 in sm.get_opcodes() if op != "equal"]
    out["word_ratio"] = round(sm.ratio(), 3)
    out["word_diff"] = diff
    # Missing last two words = cut-off; very low ratio = wrong/garbled reading.
    if re.search(r"[A-Za-z]{3,}", out["transcript"]):
        out["issues"].append({"type": "direction_read", "word": "", "detail": "English speech in transcript"})
    tail_ok = got[-2:] == want[-2:] if len(got) >= 2 else False
    severe = [i for i in out["issues"] if i.get("type") in ("cutoff", "direction_read", "missing", "extra", "glitch")]
    out["pass"] = bool(out["ok"] and not severe and out["word_ratio"] >= 0.9 and tail_ok) or \
        bool(out["word_ratio"] >= 0.97 and tail_ok and not severe and not out["issues"])
    out["score"] = len(severe) * 3 + len(out["issues"]) + (0 if tail_ok else 5) + (1 - out["word_ratio"]) * 20
    return out


def ff(*args):
    return subprocess.run(["ffmpeg", "-hide_banner", "-nostats", *args], capture_output=True, text=True, check=True).stderr


def speech_bounds(wav, total):
    log = ff("-i", wav, "-af", "silencedetect=noise=-45dB:d=0.05", "-f", "null", "-")
    sil = list(zip([float(x) for x in re.findall(r"silence_start: ([\d.]+)", log)],
                   [float(x) for x in re.findall(r"silence_end: ([\d.]+)", log)] + [total]))
    first = sil[0][1] if sil and sil[0][0] < 0.01 else 0.0
    # Trailing silence: ffmpeg either never closes it or closes it at end of file.
    last = sil[-1][0] if sil and sil[-1][1] >= total - 0.01 else total
    return first, last


def export(wav, mp3):
    with wave.open(wav) as w:
        total = w.getnframes() / w.getframerate()
    a, b = speech_bounds(wav, total)
    trim = f"atrim={max(0, a - 0.02):.3f}:{min(total, b + 0.05):.3f},asetpts=PTS-STARTPTS"
    meas = ff("-i", wav, "-af", f"{trim},loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json", "-f", "null", "-")
    m = json.loads(meas[meas.rindex("{"):meas.rindex("}") + 1])
    ln = (f"loudnorm=I=-16:TP=-1.5:LRA=11:measured_I={m['input_i']}:measured_TP={m['input_tp']}:"
          f"measured_LRA={m['input_lra']}:measured_thresh={m['input_thresh']}:offset={m['target_offset']}:linear=true")
    af = f"{trim},aresample=44100,{ln},aresample=44100,adelay=150:all=1,apad=pad_dur=0.40"
    ff("-y", "-i", wav, "-af", af, "-ac", "1", "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "96k", mp3)
    # Short clips: linear loudnorm can't reach the target under the peak limit. Then use a fixed gain + limiter.
    got = loudness(mp3)
    if abs(got + 16) > 0.7:
        raw = loudness_of_trim(wav, trim)
        gain = -16 - raw
        for _ in range(3):  # the limiter takes back part of the gain; adjust and redo
            af = (f"{trim},aresample=44100,volume={gain:.2f}dB,alimiter=limit=0.84:level=false:attack=2:release=60,"
                  f"adelay=150:all=1,apad=pad_dur=0.40")
            ff("-y", "-i", wav, "-af", af, "-ac", "1", "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "96k", mp3)
            got = loudness(mp3)
            if abs(got + 16) <= 0.5:
                break
            gain += -16 - got


def loudness_of_trim(wav, trim):
    log = ff("-i", wav, "-af", f"{trim},ebur128", "-f", "null", "-")
    return float(re.findall(r"I:\s+(-?[\d.]+) LUFS", log)[-1])


def loudness(path):
    log = ff("-i", path, "-af", "ebur128", "-f", "null", "-")
    return float(re.findall(r"I:\s+(-?[\d.]+) LUFS", log)[-1])


def frames_db(path, sr=16000, hop=0.01):
    """Level per `hop` s in dBFS (decoded with ffmpeg to mono `sr`)."""
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-ac", "1", "-ar", str(sr), "-f", "s16le", "-"],
                         capture_output=True, check=True).stdout
    x = struct.unpack(f"<{len(raw) // 2}h", raw)
    n = int(sr * hop)
    return [10 * math.log10(max(1e-12, sum(v * v for v in x[i:i + n]) / n) / 32768 ** 2) for i in range(0, len(x) - n + 1, n)]


def word_segments(path, n_words, floor=-48, min_gap=0.25, hop=0.01):
    """Split a word-list recording into exactly `n_words` sound segments (start, end in s), cutting at the n-1 longest
    silences. Returns (segments, None) or (None, reason) when the split is not clean."""
    lv = frames_db(path, hop=hop)
    loud = [l > floor for l in lv]
    runs, i = [], 0  # silent runs strictly inside the speech
    first = loud.index(True) if True in loud else None
    if first is None:
        return None, "no sound"
    last = len(loud) - 1 - loud[::-1].index(True)
    i = first
    while i <= last:
        if not loud[i]:
            j = i
            while j <= last and not loud[j]:
                j += 1
            runs.append((i, j))
            i = j
        else:
            i += 1
    runs.sort(key=lambda r: r[1] - r[0], reverse=True)
    cut = sorted(runs[:n_words - 1])
    if len(cut) < n_words - 1:
        return None, f"only {len(cut) + 1} sound parts for {n_words} words"
    shortest = min((b - a for a, b in cut), default=999) * hop
    nxt = (runs[n_words - 1][1] - runs[n_words - 1][0]) * hop if len(runs) >= n_words else 0
    if shortest < min_gap:
        return None, f"words run together (gap {shortest:.2f}s)"
    if nxt >= min_gap and nxt > 0.6 * shortest:
        return None, f"an extra pause inside a word or between extra sounds ({nxt:.2f}s vs {shortest:.2f}s)"
    edges = [first] + [x for a, b in cut for x in (a, b)] + [last + 1]
    return [(edges[2 * k] * hop, edges[2 * k + 1] * hop) for k in range(n_words)], None


def respace(wav, out, n_words, gap=0.7, pre=0.04, post=0.06):
    """Rebuild a word list with exactly `gap` s from the end of one word's sound to the start of the next."""
    segs, why = word_segments(wav, n_words)
    if not segs:
        return why
    with wave.open(wav) as w:
        rate = w.getframerate(); pcm = w.readframes(w.getnframes())
    total = len(pcm) // 2 / rate
    parts = []
    for k, (a, b) in enumerate(segs):
        a0, b0 = max(0.0, a - pre), min(total, b + post)
        parts.append(pcm[int(a0 * rate) * 2:int(b0 * rate) * 2])
        if k < len(segs) - 1:
            parts.append(b"\0\0" * int((gap - pre - post) * rate))
    with wave.open(out, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate); w.writeframes(b"".join(parts))
    return None


def start_blip(wav):
    """A short sound (breath/click < 0.2 s) followed by >= 0.2 s of silence before the first word."""
    log = ff("-i", wav, "-af", "silencedetect=noise=-45dB:d=0.05", "-f", "null", "-")
    st = [float(x) for x in re.findall(r"silence_start: ([\d.]+)", log)]
    en = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", log)]
    sil = list(zip(st, en))
    if sil and sil[0][0] < 0.01:
        sil = sil[1:]  # leading silence
    first_sound = 0.0 if not st or st[0] > 0.01 else en[0]
    if sil and sil[0][0] - first_sound < 0.2 and sil[0][1] - sil[0][0] >= 0.2:
        return True, f"{sil[0][0] - first_sound:.2f}s sound, then {sil[0][1] - sil[0][0]:.2f}s silence before the first word"
    return False, ""


def one(cid, voice, outdir, tries):
    os.makedirs(os.path.join(WORK, voice), exist_ok=True)
    attempts = []
    style = None
    for t in range(1, tries + 1):
        wav = os.path.join(WORK, voice, f"{cid}-try{t}.wav")
        # Two takes that read the notes aloud: switch this clip to the short inline tag direction.
        if style is None and sum(any(i.get("type") == "direction_read" for i in a["issues"]) for a in attempts) >= 2:
            style = "tags"
        try:
            dur = tts(SCRIPT[cid], voice, wav, style)
            if SET_MOD and cid in getattr(SET_MOD, "WORDS", []):
                raw_wav = wav.replace(".wav", "-raw.wav")
                os.replace(wav, raw_wav)
                why = respace(raw_wav, wav, len(SET_MOD.word_list(cid)))
                if why:
                    print(f"{cid} try{t}: word split failed: {why}", flush=True)
                    continue
                with wave.open(wav) as w:
                    dur = w.getnframes() / w.getframerate()
            rep = check(SCRIPT[cid], wav)
        except Exception as e:
            print(f"{cid} try{t}: error {e}", flush=True); continue
        rep.update(try_=t, wav=wav, raw_duration=round(dur, 2), style=style or PROMPT_STYLE)
        # Optional pace limit (VO_MAX_CPS, characters of script per second of raw audio).
        cps = plain_len(SCRIPT[cid]) / dur
        rep["cps"] = round(cps, 2)
        if MAX_CPS and cps > MAX_CPS:
            rep["issues"].append({"type": "pace", "word": "", "detail": f"too fast: {cps:.1f} chars/s (limit {MAX_CPS})"})
            rep["pass"] = False; rep["score"] += 2 + 3 * (cps - MAX_CPS)
        if MIN_CPS and cps < MIN_CPS:
            rep["issues"].append({"type": "pace", "word": "", "detail": f"too slow: {cps:.1f} chars/s (limit {MIN_CPS})"})
            rep["pass"] = False; rep["score"] += 2 + 3 * (MIN_CPS - cps)
        expected = expected_seconds(cid)
        if not 0.6 * expected < dur < 1.8 * expected:
            rep["issues"].append({"type": "glitch", "word": "", "detail": f"duration {dur:.1f}s vs ~{expected:.0f}s expected"})
            rep["pass"] = False; rep["score"] += 10
        blip, bdetail = start_blip(wav)
        if blip:
            rep["issues"].append({"type": "glitch", "word": "", "detail": "start: " + bdetail})
            rep["pass"] = False; rep["score"] += 4
        noisy, detail = tail_static(wav)
        if noisy:
            rep["issues"].append({"type": "glitch", "word": "", "detail": "static at the end: " + detail})
            rep["pass"] = False; rep["score"] += 10
        attempts.append(rep)
        print(f"{cid} try{t}: pass={rep['pass']} ratio={rep['word_ratio']} cps={rep['cps']} issues={[i['type'] for i in rep['issues']]} {rep['word_diff'][:3]}", flush=True)
        if rep["pass"]:
            break
    if not attempts:
        raise RuntimeError(f"{cid}: no audio")
    best = min(attempts, key=lambda r: r["score"])
    mp3 = os.path.join(outdir, f"{cid}-{voice}.mp3") if outdir.rstrip("/").endswith("samples") else os.path.join(outdir, f"{cid}.mp3")
    export(best["wav"], mp3)
    noisy, detail = tail_static(mp3)
    if noisy:
        raise RuntimeError(f"{cid}: exported file has static at the end ({detail})")
    json.dump({"chosen": best, "attempts": attempts}, open(os.path.join(WORK, voice, f"{cid}-report.json"), "w"), ensure_ascii=False, indent=1)
    return cid, best


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("ids", nargs="*")
    ap.add_argument("--voice", default="Sulafat")
    ap.add_argument("--out", default=OUT_DIR)
    ap.add_argument("--work", help="folder for raw takes and reports (default .sandbox/voiceover[/<set>])")
    ap.add_argument("--tries", type=int, default=4)
    ap.add_argument("--jobs", type=int, default=4)
    a = ap.parse_args()
    if a.work:
        WORK = a.work
    os.makedirs(a.out, exist_ok=True)
    ids = a.ids or list(SCRIPT)
    with cf.ThreadPoolExecutor(a.jobs) as ex:
        for cid, best in ex.map(lambda c: one(c, a.voice, a.out, a.tries), ids):
            print(f"DONE {cid}: try{best['try_']} pass={best['pass']} issues={best['issues']} diff={best['word_diff']}", flush=True)
