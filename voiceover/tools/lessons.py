#!/usr/bin/env python3
"""Real voice (gemini-2.5-pro-preview-tts, Sulafat, the shoresh/today prompt) for the safa lessons, recorded in batches.

  lessons.py plan <lesson>              show the batches
  lessons.py record <lesson>            record + split + check every batch not done yet (3 in parallel)
  lessons.py retake <lesson> <id>...    one retake batch for these ids (one round only)
  lessons.py build <lesson>             voiceover/safa/lessons/<lesson>.mp3 + .json, number checks
  lessons.py usage                      requests and tokens so far

Input: .sandbox/lessons-in/<lesson>.json (ids and texts as written). The TTS gets the text after FIXES
(voiceover/safa/lessons/fixes.json: nikud corrections and letter names for "x׳"). Work files: .sandbox/lessons-tts/.
Every API response's usageMetadata goes to .sandbox/lessons-tts/usage.jsonl; hard caps 100 TTS + 100 check requests.
"""
import base64, concurrent.futures as cf, difflib, json, math, os, re, struct, subprocess, sys, threading, time, urllib.request, wave

os.environ["VO_TTS_MODEL"] = "gemini-2.5-pro-preview-tts"
os.environ["VO_STYLE_EXTRA"] = "Tone: a bit more playful, full of wonder.\n"  # = .sandbox/today.env (shoresh/today)
sys.path.insert(0, os.path.dirname(__file__))
import make  # noqa: E402  (DIRECTION, pcm_from_response, KEY)

ROOT = make.ROOT
IN_DIR = os.path.join(ROOT, ".sandbox", "lessons-in")
WORK = os.path.join(ROOT, ".sandbox", "lessons-tts")
OUT = os.path.join(ROOT, "voiceover", "safa", "lessons")
FIXES = os.path.join(OUT, "fixes.json")
USAGE = os.path.join(WORK, "usage.jsonl")
TTS_MODEL, VOICE, CHECK_MODEL = "gemini-2.5-pro-preview-tts", "Sulafat", "gemini-3.8-flash"
CAP = {"tts": 120, "check": 107}  # pasim: 108/97 before it, budget 12 TTS + 10 checks
SR = 24000
GAP, PAD = 0.30, 0.03
LOCK = threading.Lock()


class Stop(Exception):
    pass


# ---------------------------------------------------------------- texts
def load(lesson):
    return json.load(open(os.path.join(IN_DIR, f"{lesson}.json")))["items"]


def fixes():
    return {(f["lesson"], f["id"]): f["right"] for f in json.load(open(FIXES))} if os.path.exists(FIXES) else {}


def tts_texts(lesson):
    fx = fixes()
    return [(it["id"], it["text"], fx.get((lesson, it["id"]), it["text"])) for it in load(lesson)]


def letters(s):
    return len(re.findall("[\u05D0-\u05EA]", s))


def est(s):  # seconds of speech, Sulafat at this pace (~9.5 chars/s incl. spaces and marks)
    return len(re.sub("[\u0591-\u05C7]", "", s)) / 9.5 + 0.3


# ---------------------------------------------------------------- batches
def cache():
    p = os.path.join(WORK, "cache.json")
    return json.load(open(p)) if os.path.exists(p) else {}


def save_cache(c):
    json.dump(c, open(os.path.join(WORK, "cache.json"), "w"), ensure_ascii=False, indent=1)


def plan(lesson):
    """Batches of (id, tts_text); texts already recorded (any lesson) or repeated in this lesson are left out."""
    c, seen, nar, words = cache(), set(), [], []
    for iid, _, t in tts_texts(lesson):
        if (t in c and c[t]["lesson"] != lesson) or t in seen:
            continue
        seen.add(t)
        (words if iid.startswith("w:") else nar).append((iid, t))
    batches = []
    # narration: whole steps (a, b, ..., b1, h9) in order, 10-14 lines / <= 45 s per batch
    steps = []
    for iid, t in nar:
        st = iid.split(".")[0]
        if steps and steps[-1][0] == st:
            steps[-1][1].append((iid, t))
        else:
            steps.append((st, [(iid, t)]))
    if nar:
        batches += [("n", g) for g in partition([lines for _, lines in steps])]
    # word lists: balanced batches of <= 25 items, <= 45 s
    if words:
        k = max(math.ceil(len(words) / 25), math.ceil(sum(est(t) for _, t in words) / 45))
        size = math.ceil(len(words) / k)
        batches += [("w", words[i:i + size]) for i in range(0, len(words), size)]
    return batches


def partition(steps, max_lines=14, max_s=45):
    """Whole steps in order into the fewest batches (<= max_lines, <= max_s each, a step longer than that is cut),
    as even in length as possible."""
    units = []
    for st in steps:  # cut over-long steps
        for i in range(0, len(st), max_lines):
            units.append(st[i:i + max_lines])
    dur = lambda us: sum(est(t) for u in us for _, t in u)
    nl = lambda us: sum(len(u) for u in us)
    n = len(units)
    INF = float("inf")
    for k in range(1, n + 1):
        # best[i][j] = minimal max duration splitting units[:i] into j batches
        best = [[INF] * (k + 1) for _ in range(n + 1)]; back = [[0] * (k + 1) for _ in range(n + 1)]
        best[0][0] = 0
        for i in range(1, n + 1):
            for j in range(1, k + 1):
                for h in range(j - 1, i):
                    g = units[h:i]
                    if nl(g) > max_lines or (dur(g) > max_s and len(g) > 1):
                        continue
                    c = max(best[h][j - 1], dur(g))
                    if c < best[i][j]:
                        best[i][j], back[i][j] = c, h
        if best[n][k] < INF:
            out, i = [], n
            for j in range(k, 0, -1):
                h = back[i][j]; out.append([x for u in units[h:i] for x in u]); i = h
            return out[::-1]


# ---------------------------------------------------------------- API
def used():
    n = {"tts": 0, "check": 0}
    if os.path.exists(USAGE):
        for line in open(USAGE):
            n[json.loads(line)["kind"]] += 1
    return n


def post(kind, model, body, tag, timeout=300):
    with LOCK:
        if used()[kind] >= CAP[kind]:
            raise Stop(f"{kind} cap {CAP[kind]} reached")
        rec = {"kind": kind, "model": model, "tag": tag, "time": time.strftime("%Y-%m-%d %H:%M:%S")}
        with open(USAGE, "a") as f:  # counted before sending, so a crash never hides a request
            f.write(json.dumps({**rec, "pending": True}) + "\n")
    req = urllib.request.Request(make.API + model + ":generateContent", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", "x-goog-api-key": make.KEY})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            res = json.load(r)
        rec["usage"] = res.get("usageMetadata")
    except urllib.error.HTTPError as e:
        rec["error"] = f"HTTP {e.code}: {e.read().decode(errors='replace')[:300]}"
        if e.code == 429:
            _finish(rec); raise Stop(f"429 from {model}: {rec['error']}")
    except Exception as e:  # timeout etc.
        rec["error"] = repr(e)[:300]
    _finish(rec)
    if "error" in rec:
        raise RuntimeError(f"{tag}: {rec['error']}")
    return res


def _finish(rec):
    with LOCK:  # replace this request's pending line by the full record
        lines = open(USAGE).read().splitlines()
        for i in range(len(lines) - 1, -1, -1):
            d = json.loads(lines[i])
            if d.get("pending") and d["tag"] == rec["tag"] and d["kind"] == rec["kind"]:
                lines[i] = json.dumps(rec); break
        open(USAGE, "w").write("\n".join(lines) + "\n")


NOTES_LINES = ("Layout: the transcript has one item per line. Read every line as its own item, then make a long pause "
               "of about 1.5 seconds before the next line. Never read these notes or the line breaks aloud.\n"
               "This is a lesson about Hebrew words: every word exactly as its nikud says, even words that look wrong or "
               "invented (they are wrong on purpose). Hebrew letter names are said as names.\n")
NOTES_WORDS = "These are separate words and short sentences, each with its own natural intonation, not a list read in one tone.\n"
NOTES_PISUK = ("Punctuation is the lesson here: a line ending with '.' is a calm statement with a falling voice; '?' is a real "
               "question with a clearly rising voice at the end; '!' is excited. A comma is a short pause; where there is no "
               "comma there is no pause at all.\n")


LESSON_NOTES = {
    "pasim": ("This is a Bible story (Joseph and his brothers) told by a warm storyteller to 8-9 year olds. Lines about "
              "jealousy and anger are gentle and caring, never frightening. Quotes from the Torah (after 'כָּתוּב:') are read "
              "a little slower.\n"),
}
CHECK_HINTS = {
    "pasim": ("Expected pronunciations: כְּתֹנֶת פַּסִּים = ktonet pasim, דַּבְּרוֹ לְשָׁלֹם = dabro leshalom, וַיְקַנְאוּ = "
              "vayekan'u, אֲלוּמָּה = aluma, אֲלוּמּוֹת = alumot, מִשְׁתַּחֲווֹת = mishtachavot, מִשְׁתַּחֲוִים = mishtachavim, "
              "הִשְׁתַּחֲווּ = hishtachavu, גַּאֲוָה = ga'ava, עֶלְבּוֹן = elbon, בְּדִידוּת = bdidut, לִמְלוֹךְ = limloch, "
              "חִשְׁבוּ = chishvu. Biblical forms are correct as written.\n"),
}


def prompt(lesson, kind, lines, notes=""):
    extra = notes + LESSON_NOTES.get(lesson, "") + NOTES_LINES + (NOTES_WORDS if kind == "w" else "") + (NOTES_PISUK if lesson == "pisuk" else "")
    head = make.DIRECTION.replace("#### TRANSCRIPT\n", extra + "#### TRANSCRIPT\n")
    return head + "\n".join(t for _, t in lines)


def tts(lesson, name, kind, lines, folder=None):
    notes_p = os.path.join(WORK, folder or lesson, f"{name}-notes.txt")  # optional per-line notes for a retake
    notes = open(notes_p).read() if os.path.exists(notes_p) else ""
    body = {"contents": [{"parts": [{"text": prompt(lesson, kind, lines, notes)}]}],
            "generationConfig": {"responseModalities": ["AUDIO"],
                                 "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": VOICE}}}}}
    res = post("tts", TTS_MODEL, body, f"{lesson}/{name}")
    part = res["candidates"][0]["content"]["parts"][0]["inlineData"]
    pcm, rate = make.pcm_from_response(base64.b64decode(part["data"]), part.get("mimeType", ""))
    assert rate == SR, rate
    wav = os.path.join(WORK, folder or lesson, f"{name}.wav")
    with wave.open(wav, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate); w.writeframes(pcm)
    return wav


CHECK = """This audio is a Hebrew lesson for 8-year-olds, read by a TTS voice. It holds {n} items, in this order, separated by long pauses:
{items}
Items may be wrong or invented words ON PURPOSE (the lesson shows wrong forms): they must be heard exactly as written, do not correct them.
Hebrew letter names (e.g. תו = tav, מם, הא, יוד, למד) are said as names.
{extra}For every item, in order, answer:
- transcript: verbatim Hebrew (no nikud) of what is spoken for that item.
- issues: only real problems a Hebrew-speaking child would notice: a wrong, missing, added or repeated word; a word whose vowels or stress differ from its nikud; the item cut off; English or these instructions read aloud; a glitch. Each: {{"type": "wrong_word|missing|extra|mispronounced|cutoff|direction_read|glitch{itype}", "word": "...", "detail": "..."}}. Empty if fine. Do not report pace, tone or voice quality.
Also: other: anything spoken that is not one of the items (empty string if nothing).
"""
CHECK_SCHEMA = {"type": "object", "properties": {
    "items": {"type": "array", "items": {"type": "object", "properties": {
        "n": {"type": "integer"}, "transcript": {"type": "string"},
        "issues": {"type": "array", "items": {"type": "object", "properties": {
            "type": {"type": "string"}, "word": {"type": "string"}, "detail": {"type": "string"}}, "required": ["type", "detail"]}}},
        "required": ["n", "transcript", "issues"]}},
    "other": {"type": "string"}}, "required": ["items", "other"]}
PISUK_EXTRA = ("Punctuation matters here: '.' must sound like a calm statement, '?' like a real question (voice rising at the end), "
               "'!' excited; a comma = a short pause, no comma = no pause. Report a wrong intonation or a missing/extra pause "
               "as type \"intonation\".\n")


def check(lesson, name, lines, wav):
    items = "\n".join(f"{i + 1}. {t}" for i, (_, t) in enumerate(lines))
    p = CHECK.format(n=len(lines), items=items, extra=(PISUK_EXTRA if lesson == "pisuk" else "") + CHECK_HINTS.get(lesson, ""),
                     itype="|intonation" if lesson == "pisuk" else "")
    data = base64.b64encode(open(wav, "rb").read()).decode()
    body = {"contents": [{"parts": [{"inlineData": {"mimeType": "audio/wav", "data": data}}, {"text": p}]}],
            "generationConfig": {"responseMimeType": "application/json", "responseSchema": CHECK_SCHEMA, "temperature": 0}}
    res = post("check", CHECK_MODEL, body, f"{lesson}/{name}")
    return json.loads(res["candidates"][0]["content"]["parts"][0]["text"])


def words(s):
    s = re.sub("[\u0591-\u05C7]", "", s.replace("\u05BE", " "))
    return [w.replace("\u05D5", "").replace("\u05D9", "") for w in re.sub("[^\u05D0-\u05EA ]", " ", s).split()]


def diff(want, got):
    a, b = words(want), words(got)
    sm = difflib.SequenceMatcher(a=a, b=b, autojunk=False)
    return [f"{op}: {' '.join(a[i1:i2])} -> {' '.join(b[j1:j2])}" for op, i1, i2, j1, j2 in sm.get_opcodes() if op != "equal"]


# ---------------------------------------------------------------- audio
def read_wav(path):
    with wave.open(path) as w:
        assert w.getframerate() == SR and w.getnchannels() == 1
        return list(struct.unpack(f"<{w.getnframes()}h", w.readframes(w.getnframes())))


def levels(x, hop=0.01):
    n = int(SR * hop)
    return [10 * math.log10(max(1e-12, sum(v * v for v in x[i:i + n]) / n) / 32768 ** 2) for i in range(0, len(x) - n + 1, n)]


def whisper_words(wav):
    out = os.path.join(WORK, "whisper", os.path.basename(os.path.dirname(wav)))
    os.makedirs(out, exist_ok=True)
    js = os.path.join(out, os.path.basename(wav)[:-4] + ".json")
    if not os.path.exists(js) or os.path.getmtime(js) < os.path.getmtime(wav):
        subprocess.run(["whisper", wav, "--model", "base", "--language", "he", "--word_timestamps", "True",
                        "--output_format", "json", "--output_dir", out, "--fp16", "False"], capture_output=True, check=True)
    return [(w["word"], w["start"], w["end"]) for sg in json.load(open(js))["segments"] for w in sg["words"]]


def whisper_cuts(wav, texts, runs, hop):
    """For each boundary, the longest silence between the last whisper word of item k and the first of item k+1
    (letters aligned with difflib). None for a boundary that can't be told."""
    norm = lambda s: "".join(re.findall("[\u05D0-\u05EA]", re.sub("[\u0591-\u05C7]", "", s))).translate(str.maketrans("ךםןףץ", "כמנפצ")).replace("ו", "").replace("י", "")
    a, owner = "", []
    for k, t in enumerate(texts):
        n = norm(t); a += n; owner += [k] * len(n)
    b, tm = "", []
    for w, st, en in whisper_words(wav):
        n = norm(w); b += n; tm += [(st, en)] * len(n)
    span = {}
    for blk in difflib.SequenceMatcher(a=a, b=b, autojunk=False).get_matching_blocks():
        if blk.size < 2:
            continue
        for i in range(blk.size):
            k = owner[blk.a + i]; st, en = tm[blk.b + i]
            lo, hi = span.get(k, (st, en)); span[k] = (min(lo, st), max(hi, en))
    cuts = []
    for k in range(len(texts) - 1):
        if k not in span or k + 1 not in span:
            cuts.append(None); continue
        lo, hi = span[k][1] - 0.25, span[k + 1][0] + 0.25
        inside = [r for r in runs if r[0] * hop < hi and r[1] * hop > lo]
        cuts.append(max(inside, key=lambda r: r[1] - r[0]) if inside else None)
    return cuts


def split(x, texts, floor=-48.0, hop=0.01, wav=None):
    """Try the adaptive floor, then +4 and +8 dB (hiss can grow during a long take); the first clear split wins.
    If none is clear: the first floor that finds enough pauses, with whisper deciding."""
    lv = levels(x, hop)
    base = min(-35.0, max(floor, sorted(lv)[len(lv) // 5] + 9))
    tried = []
    for f in [base] + [f for f in (base + 4, base + 8) if f <= -35.0]:
        segs, note = split_at(x, texts, f, hop)
        if segs and note is None:
            if f != base:  # let soft word edges below the raised floor back in (<= 80 ms, never into the next item)
                out, prev = [], 0.0
                for k, (a, b) in enumerate(segs):
                    nxt = segs[k + 1][0] if k + 1 < len(segs) else len(lv) * hop
                    i, j = int(round(a / hop)), int(round(b / hop))
                    for _ in range(8):
                        if i - 1 > prev / hop + 3 and lv[i - 1] > base: i -= 1
                        if j + 1 < nxt / hop - 3 and lv[j] > base: j += 1
                    out.append((i * hop, j * hop)); prev = j * hop
                segs = out
            return segs, None if f == base else f"clear at floor {f:.0f} dB"
        tried.append((f, segs, note))
    for f, segs, note in tried:
        if segs:
            return split_at(x, texts, f, hop, wav)
    return tried[0][1], tried[0][2]


def split_at(x, texts, floor, hop=0.01, wav=None):
    """Cut a batch into len(texts) items at its longest silences. Returns (segments in s, note); note is set
    when the choice was not clear (then the cuts come from a fit to the expected lengths)."""
    lv = levels(x, hop)
    loud = [l > floor for l in lv]
    if True not in loud:
        return None, "no sound"
    first, last = loud.index(True), len(loud) - 1 - loud[::-1].index(True)
    runs, i = [], first
    while i <= last:
        if not loud[i]:
            j = i
            while j <= last and not loud[j]:
                j += 1
            if (j - i) * hop >= 0.12:
                runs.append((i, j))
            i = j
        else:
            i += 1
    n = len(texts)
    if len(runs) < n - 1:
        return None, f"only {len(runs) + 1} sound parts for {n} items"
    by_len = sorted(runs, key=lambda r: r[1] - r[0], reverse=True)
    chosen = sorted(by_len[:n - 1])
    note = None
    if n > 1:
        shortest = min(b - a for a, b in chosen) * hop
        nxt = (by_len[n - 1][1] - by_len[n - 1][0]) * hop if len(by_len) >= n else 0
        if shortest < 0.3 or nxt > 0.6 * shortest:
            fitted = fit(runs, first, last, [est(t) for t in texts], hop)
            wc = whisper_cuts(wav, texts, runs, hop) if wav else [None] * (n - 1)
            chosen = sorted(w or f for w, f in zip(wc, fitted))
            unknown = [k + 1 for k, w in enumerate(wc) if w is None]
            differ = [k + 1 for k, (w, f) in enumerate(zip(wc, fitted)) if w and w != f]
            note = (f"unclear pauses ({shortest:.2f}s vs {nxt:.2f}s): whisper-aligned"
                    + (f"; fit differs after items {differ}" if differ else "")
                    + (f"; NOT VERIFIED after items {unknown}" if unknown else ""))
            if len(set(chosen)) < n - 1 or any(p >= q for p, q in zip(chosen, chosen[1:])):
                chosen, note = fitted, note + "; whisper cuts inconsistent, used the fit"
    edges = [first] + [e for a, b in chosen for e in (a, b)] + [last + 1]
    segs = [tidy(lv, edges[2 * k], edges[2 * k + 1], floor, hop) for k in range(n)]
    bad = [k for k, (a, b) in enumerate(segs) if not 0.45 < (b - a) / est(texts[k]) < 2.4]
    if bad:
        note = (note + "; " if note else "") + "odd lengths for items " + ",".join(str(k + 1) for k in bad)
    return segs, note


def tidy(lv, a, b, floor, hop, max_len=0.15, max_db=-40.0):
    """Drop faint short sound islands (< max_len s, never above max_db) at either edge of an item: noise, not speech.
    Short loud islands stay (final t/k bursts)."""
    def islands():
        out, i = [], a
        while i < b:
            if lv[i] > floor:
                j = i
                while j < b and lv[j] > floor:
                    j += 1
                out.append((i, j)); i = j
            else:
                i += 1
        return out
    isl = islands()
    while len(isl) > 1 and (isl[0][1] - isl[0][0]) * hop < max_len and max(lv[isl[0][0]:isl[0][1]]) < max_db:
        isl.pop(0)
    while len(isl) > 1 and (isl[-1][1] - isl[-1][0]) * hop < max_len and max(lv[isl[-1][0]:isl[-1][1]]) < max_db:
        isl.pop()
    return (isl[0][0] * hop, isl[-1][1] * hop)


def fit(runs, first, last, exp, hop):
    """Pick len(exp)-1 of the silences so that item lengths match the expected ones and the pauses are long."""
    n, m = len(exp), len(runs)
    scale = ((last + 1 - first) * hop - sum((b - a) * hop for a, b in runs) * 0.0) / (sum(exp) + 1.2 * (n - 1))
    INF = float("inf")
    # best[k][j]: cost with the k-th cut at run j
    best = [[INF] * m for _ in range(n - 1)]
    back = [[-1] * m for _ in range(n - 1)]

    def seg_cost(a, b, e):
        d = max(0.05, (b - a) * hop)
        return math.log(d / (e * scale)) ** 2

    for j in range(m):
        best[0][j] = seg_cost(first, runs[j][0], exp[0]) - 2 * math.log((runs[j][1] - runs[j][0]) * hop)
    for k in range(1, n - 1):
        for j in range(k, m):
            for p in range(k - 1, j):
                if best[k - 1][p] == INF:
                    continue
                c = best[k - 1][p] + seg_cost(runs[p][1], runs[j][0], exp[k]) - 2 * math.log((runs[j][1] - runs[j][0]) * hop)
                if c < best[k][j]:
                    best[k][j], back[k][j] = c, p
    j = min(range(m), key=lambda j: best[n - 2][j] + seg_cost(runs[j][1], last + 1, exp[-1]))
    out = []
    for k in range(n - 2, -1, -1):
        out.append(runs[j]); j = back[k][j]
    return sorted(out)


def lufs(x):
    with open(os.path.join(WORK, "tmp-lufs.raw"), "wb") as f:
        f.write(struct.pack(f"<{len(x)}h", *x))
    log = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-f", "s16le", "-ar", str(SR), "-ac", "1", "-i",
                          os.path.join(WORK, "tmp-lufs.raw"), "-af", "ebur128=peak=true", "-f", "null", "-"],
                         capture_output=True, text=True).stderr
    return float(re.findall(r"I:\s+(-?[\d.]+) LUFS", log)[-1]), float(re.findall(r"Peak:\s+(-?[\d.inf]+) dBFS", log)[-1])


# ---------------------------------------------------------------- record / retake
def take(lesson, name, kind, lines, folder=None, wav=None):
    """One TTS request (unless `wav` is an existing take) + split + one check call. Saves .sandbox/lessons-tts/<lesson>/<name>.json."""
    wav = wav or tts(lesson, name, kind, lines, folder)
    x = read_wav(wav)
    expected = sum(est(t) for _, t in lines) + 1.5 * (len(lines) - 1)
    lv = levels(x)
    quiet = min(-35.0, max(-48.0, sorted(lv)[len(lv) // 5] + 9))
    longest, run = 0, 0
    for l in lv:  # longest stretch of hiss without speech (true silence between lines is fine)
        run = run + 1 if -55.0 < l < max(quiet, -40.0) else 0
        longest = max(longest, run)
    if len(x) / SR > 2.2 * expected + 10 or longest * 0.01 > 5:
        json.dump({"name": name, "broken": True, "wav": wav, "seconds": len(x) / SR, "expected": expected,
                   "longest_silence": longest * 0.01}, open(os.path.join(WORK, folder or lesson, f"{name}-broken.json"), "w"))
        os.replace(wav, wav[:-4] + "-broken.wav")
        raise RuntimeError(f"{lesson}/{name}: broken take ({len(x) / SR:.0f}s for ~{expected:.0f}s, "
                           f"{longest * 0.01:.1f}s without speech); no check call made")
    segs, note = split(x, [t for _, t in lines], wav=wav)
    rep = check(lesson, name, lines, wav)
    by_n = {r["n"]: r for r in rep["items"]}
    items = []
    for k, (iid, t) in enumerate(lines):
        r = by_n.get(k + 1, {"transcript": "", "issues": [{"type": "missing", "detail": "no check entry"}]})
        items.append({"id": iid, "text": t, "seg": segs[k] if segs else None, "transcript": r["transcript"],
                      "issues": r["issues"], "diff": diff(t, r["transcript"])})
    out = {"name": name, "kind": kind, "wav": wav, "split_note": note, "other": rep.get("other", ""), "items": items}
    json.dump(out, open(os.path.join(WORK, folder or lesson, f"{name}.json"), "w"), ensure_ascii=False, indent=1)
    flagged = [it for it in items if it["issues"] or it["diff"]]
    if note and ("NOT VERIFIED" in note or "differs" in note or "odd" in note or "inconsistent" in note):
        print(f"   !! split needs a look: {note}", flush=True)
    print(f"{lesson}/{name}: {len(lines)} items, {len(x) / SR:.1f}s" + (f", SPLIT: {note}" if note else "")
          + (f", other: {rep['other']}" if rep.get("other") else ""), flush=True)
    for it in flagged:
        print(f"   {it['id']}: {it['transcript']} | {it['diff']} | {[(i['type'], i.get('word', ''), i['detail']) for i in it['issues']]}", flush=True)
    return out


def record(lesson, only=()):
    os.makedirs(os.path.join(WORK, lesson), exist_ok=True)
    todo = [(f"b{k + 1:02d}", kind, lines) for k, (kind, lines) in enumerate(plan(lesson))
            if not os.path.exists(os.path.join(WORK, lesson, f"b{k + 1:02d}.json")) and (not only or f"b{k + 1:02d}" in only)]
    with cf.ThreadPoolExecutor(3) as ex:
        futs = [ex.submit(take, lesson, *b) for b in todo]
        for f in futs:
            f.result()


def retake(name, keys):
    """One retake request for lesson|id keys of several lessons (one round only). Saved as .sandbox/lessons-tts/retakes/<name>.json."""
    lines, owner = [], []
    for key in keys:
        lesson, iid = key.split("|", 1)
        lines.append((iid, {i: t for i, _, t in tts_texts(lesson)}[iid])); owner.append(lesson)
    os.makedirs(os.path.join(WORK, "retakes"), exist_ok=True)
    kind = "w" if all(i.startswith("w:") for i, _ in lines) else "n"
    les = "pisuk" if "pisuk" in owner else "retakes"  # the pisuk notes when pisuk lines are in it
    out = take(les, name, kind, lines, folder="retakes")
    for it, lesson in zip(out["items"], owner):
        it["lesson"] = lesson
    json.dump(out, open(os.path.join(WORK, "retakes", f"{name}.json"), "w"), ensure_ascii=False, indent=1)


# ---------------------------------------------------------------- build
def takes(lesson):
    d = os.path.join(WORK, lesson)
    return [json.load(open(os.path.join(d, f))) for f in sorted(os.listdir(d)) if f.endswith(".json") and not f.endswith("-broken.json")]


def build(lesson):
    """Pick a take per text (retake if listed in choice.json, else the first), level per batch, assemble."""
    os.makedirs(OUT, exist_ok=True)
    choice_p = os.path.join(WORK, "choice.json")  # {"lesson|id": "r1"}: use that retake
    choice = json.load(open(choice_p)) if os.path.exists(choice_p) else {}
    c = {t: e for t, e in cache().items() if e["lesson"] != lesson}
    audio = {}
    for tk in takes(lesson):
        if "items" not in tk:
            continue
        x = read_wav(tk["wav"])
        audio[tk["name"]] = x
        g = -16.0 - lufs([v for it in tk["items"] if it["seg"] for v in x[int(it["seg"][0] * SR):int(it["seg"][1] * SR)]])[0]  # speech only
        for it in tk["items"]:
            if it["seg"] is None:
                continue
            if it["text"] in c and c[it["text"]]["lesson"] != lesson:
                continue
            if it["text"] not in c:
                c[it["text"]] = {"lesson": lesson, "take": tk["name"], "wav": tk["wav"], "seg": it["seg"], "gain": g, "id": it["id"]}
    rdir = os.path.join(WORK, "retakes")
    for f in sorted(os.listdir(rdir)) if os.path.isdir(rdir) else []:
        if not f.endswith(".json") or f.endswith("-broken.json"):
            continue
        tk = json.load(open(os.path.join(rdir, f)))
        x = read_wav(tk["wav"]); audio[tk["name"]] = x
        g = -16.0 - lufs([v for it in tk["items"] if it["seg"] for v in x[int(it["seg"][0] * SR):int(it["seg"][1] * SR)]])[0]  # speech only
        for it in tk["items"]:
            if it.get("lesson") == lesson and choice.get(f"{lesson}|{it['id']}") == tk["name"] and it["seg"]:
                c[it["text"]] = {"lesson": lesson, "take": tk["name"], "wav": tk["wav"], "seg": it["seg"], "gain": g, "id": it["id"]}
    pcm, times = [], {}
    gap = [0] * int(GAP * SR)
    p = int(PAD * SR)
    for k, (iid, _, t) in enumerate(tts_texts(lesson)):
        e = c[t]
        x = audio[e["take"]] if e["lesson"] == lesson else read_wav(e["wav"])  # else: recorded in an earlier lesson
        g = e["gain"]
        a, b = int(e["seg"][0] * SR), int(e["seg"][1] * SR)
        piece = [0] * max(0, p - a) + x[max(0, a - p):b + p] + [0] * max(0, b + p - len(x))
        if b - a >= 0.6 * SR:  # each item to -16 LUFS on its own (short words keep their batch's gain)
            li = lufs(piece)[0]
            if li > -50:
                g = max(g - 4, min(g + 4, -16.0 - li))
        f = 10 ** (g / 20)
        piece = [max(-32768, min(32767, int(round(v * f)))) for v in piece]
        if k:
            pcm += gap
        start = len(pcm); pcm += piece
        times[iid] = [start / SR, len(pcm) / SR]
    save_cache(c)
    raw = os.path.join(WORK, f"{lesson}-lesson.raw")
    open(raw, "wb").write(struct.pack(f"<{len(pcm)}h", *pcm))
    i, peak = lufs(pcm)
    mp3 = os.path.join(OUT, f"{lesson}.mp3")
    gain = -16.0 - i
    for _ in range(3):
        af = f"volume={gain:.2f}dB" + (",alimiter=limit=0.89:level=false:latency=1:attack=2:release=50" if peak + gain > -1.0 else "")
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "s16le", "-ar", str(SR), "-ac", "1", "-i", raw, "-af", af,
                        "-ac", "1", "-ar", str(SR), "-c:a", "libmp3lame", "-b:a", "56k", mp3], check=True)
        log = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", mp3, "-af", "ebur128", "-f", "null", "-"],
                             capture_output=True, text=True).stderr
        got = float(re.findall(r"I:\s+(-?[\d.]+) LUFS", log)[-1])
        if abs(got + 16) <= 0.5:
            break
        gain += -16 - got
    dec = subprocess.run(["ffmpeg", "-v", "error", "-i", mp3, "-f", "s16le", "-ac", "1", "-ar", str(SR), "-"],
                         capture_output=True, check=True).stdout
    dur = len(dec) / 2 / SR
    json.dump({"dur": round(dur, 3), "t": {k: [round(s, 3), round(e, 3)] for k, (s, e) in times.items()}},
              open(os.path.join(OUT, f"{lesson}.json"), "w"), ensure_ascii=False)
    # number checks
    items = tts_texts(lesson)
    out = json.load(open(os.path.join(OUT, f"{lesson}.json")))
    missing = [iid for iid, _, _ in items if iid not in out["t"]]
    odd = []
    for iid, _, text in items:  # letters of what was spoken (letter names included)
        s, e = out["t"][iid]; d = e - s
        if d < 0.25 or letters(text) / d < 4:
            odd.append(f"{iid} {d:.2f}s {letters(text) / d:.1f} letters/s")
    # per-item loudness spread (items >= 1 s)
    spread = []
    for iid, _, _ in items:
        s, e = out["t"][iid]
        if e - s >= 1.0:
            spread.append((lufs(pcm[int(s * SR):int(e * SR)])[0] + gain, iid))
    spread.sort()
    print(f"{lesson}: {len(items)} items, {dur:.1f}s, {got:.1f} LUFS, drift {(dur - len(pcm) / SR) * 1000:.0f} ms; "
          f"missing {missing}; odd {odd}; item loudness {spread[0][0]:.1f} ({spread[0][1]}) .. {spread[-1][0]:.1f} ({spread[-1][1]})")


def usage():
    tot = {}
    for line in open(USAGE):
        d = json.loads(line)
        t = tot.setdefault((d["kind"], d["model"]), {"requests": 0, "errors": 0, "in": 0, "out": 0, "thoughts": 0})
        t["requests"] += 1
        t["errors"] += "error" in d or d.get("pending", False)
        u = d.get("usage") or {}
        t["in"] += u.get("promptTokenCount", 0); t["out"] += u.get("candidatesTokenCount", 0); t["thoughts"] += u.get("thoughtsTokenCount", 0)
    for k, v in tot.items():
        print(k, v)


if __name__ == "__main__":
    cmd, args = sys.argv[1], sys.argv[2:]
    os.makedirs(WORK, exist_ok=True)
    try:
        if cmd == "plan":
            for k, (kind, lines) in enumerate(plan(args[0])):
                print(f"b{k + 1:02d} {kind} {len(lines)} items ~{sum(est(t) for _, t in lines):.0f}s  {lines[0][0]} .. {lines[-1][0]}")
        elif cmd == "record":
            record(args[0], args[1:])
        elif cmd == "retake":
            retake(args[0], args[1:])  # retake r1 tosafot|g.0 milim|c.1 ...
        elif cmd == "rescue":  # rescue <lesson> <bNN>: a take the guard refused, after a look
            lesson, name = args
            kind, lines = plan(lesson)[int(name[1:]) - 1]
            src = os.path.join(WORK, lesson, f"{name}-broken.wav"); dst = os.path.join(WORK, lesson, f"{name}.wav")
            os.replace(src, dst); os.remove(os.path.join(WORK, lesson, f"{name}-broken.json"))
            take(lesson, name, kind, lines, wav=dst)
        elif cmd == "build":
            build(args[0])
        elif cmd == "usage":
            usage()
    except Stop as e:
        sys.exit(f"STOP: {e}")
