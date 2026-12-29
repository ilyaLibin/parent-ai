#!/usr/bin/env python3
"""Bible stories (tanach) recorded the careful way, like voiceover/safa/shoresh/today: whole takes, one TTS request per take
with all its lines, the storyteller's own pauses kept as they are (nothing cut or glued inside a take).

  tanach.py record <story> [T1 ...]   two takes per take id (a, b), each checked; skips takes already recorded
  tanach.py extra <story> T<n>        one more take (c) for a take whose two takes both have a wrong word
  tanach.py choose <story>            pick a take per id (words first, then pauses/pace) -> .sandbox/tanach/<story>/choice.json
  tanach.py build <story>             voiceover/tanach/<story>.mp3 + .json, unchosen takes in voiceover/tanach/other/
  tanach.py usage                     requests and tokens of this job

Voice: Sulafat on gemini-2.5-pro-preview-tts, make.DIRECTION with the shoresh/today style line; its pace line is replaced
by the storytelling notes below. Checks: gemini-3.8-flash, per line. Usage log .sandbox/tanach/usage.jsonl, caps CAP.
"""
import base64, concurrent.futures as cf, difflib, json, math, os, re, statistics, struct, subprocess, sys, threading, time, urllib.request, wave

os.environ["VO_TTS_MODEL"] = "gemini-2.5-pro-preview-tts"
os.environ["VO_STYLE_EXTRA"] = "Tone: a bit more playful, full of wonder.\n"  # = .sandbox/today.env (shoresh/today)
sys.path.insert(0, os.path.dirname(__file__))
import make  # noqa: E402

ROOT = make.ROOT
WORK = os.path.join(ROOT, ".sandbox", "tanach")
OUT = os.path.join(ROOT, "voiceover", "tanach")
USAGE = os.path.join(WORK, "usage.jsonl")
TTS_MODEL, VOICE, CHECK_MODEL = "gemini-2.5-pro-preview-tts", "Sulafat", "gemini-3.8-flash"
CAP = {"tts": 40, "check": 40}
SR = 24000
TAKE_GAP = 0.7  # + 0.05 s edge pad on each side = 0.8 s from the last voice of a take to the first of the next
LOCK = threading.Lock()


class Stop(Exception):
    pass


# ---------------------------------------------------------------- stories
STORIES = {
    "pasim": {
        "say": ("כְּתֹנֶת פַּסִּים = ktonet pasim, דַּבְּרוֹ לְשָׁלֹם = dabro leshalom, הֲמָלֹךְ תִּמְלֹךְ = hamaloch timloch, "
                "וַיְקַנְאוּ = vayekan'u, מִכָּל = mikol, אֲלוּמּוֹת = alumot, מִשְׁתַּחֲווֹת = mishtachavot, הִשְׁתַּחֲווּ = hishtachavu, "
                "אַחַד־עָשָׂר = achad asar, שְׁנֵים־עָשָׂר = shneim asar, שִׁיבּוֹלִים = shibolim, קִינְּאוּ = kin'u, מְקַנֵּא = mekane"),
        "takes": [
            ("T1", "begins a story, unhurried. after the first line a long breath, as if looking at them all. the last line is a small secret", [
                ("a.0", "לְיַעֲקֹב הָיוּ שְׁנֵים־עָשָׂר בָּנִים. …"),
                ("a.2", "אֶת כּוּלָּם הוּא אָהַב. אֲבָל אֶת אֶחָד מֵהֶם הוּא אָהַב יוֹתֵר."),
                ("b.0", "אֶת מִי? לַחֲצוּ עַל הַבָּנִים, וְתִרְאוּ מָה אַבָּא עוֹשֶׂה.")]),
            ("T2", "warm. the quote from the Torah slower and a little festive. then quiet joy about the present", [
                ("b9.0", "זֶה יוֹסֵף. …"),
                ("b9.1", "בַּתּוֹרָה כָּתוּב: וְיִשְׂרָאֵל אָהַב אֶת יוֹסֵף מִכָּל בָּנָיו."),
                ("b9.2", "יִשְׂרָאֵל הוּא הַשֵּׁם הַשֵּׁנִי שֶׁל יַעֲקֹב. …"),
                ("c.0", "אַבָּא הֵכִין לוֹ מַתָּנָה מְיוּחֶדֶת: כְּתֹנֶת פַּסִּים."),
                ("c.1", "כְּתוֹנֶת הִיא בֶּגֶד אָרוֹךְ."),
                ("c.2", "לַחֲצוּ עַל הַצְּבָעִים, וְהָכִינוּ אוֹתָהּ בְּעַצְמְכֶם!")]),
            ("T3", "wondering, then a wink. then happy for him. the last line: the voice drops, something is not right", [
                ("c9.0", "אֵיךְ הִיא נִרְאֲתָה בֶּאֱמֶת? אַף אֶחָד לֹא יוֹדֵעַ בְּוַדַּאי."),
                ("c9.1", "אוּלַי בְּדִיּוּק כְּמוֹ שֶׁלָּכֶם! …"),
                ("d.1", "יוֹסֵף שָׂמַח כָּל כָּךְ! …"),
                ("d.2", "אֲבָל רֶגַע… תִּרְאוּ אֶת הָאַחִים.")]),
            ("T4", "quiet. the quote slow. sad, not frightening. then gently curious", [
                ("d.4", "בַּתּוֹרָה כָּתוּב: וְלֹא יָכְלוּ דַּבְּרוֹ לְשָׁלֹם. …"),
                ("d.5", "אֲפִילּוּ לְהַגִּיד לוֹ שָׁלוֹם, הֵם כְּבָר לֹא הִצְלִיחוּ. …"),
                ("e.0", "מָה אוּלַי מַרְגִּישׁ כָּל אֶחָד?"),
                ("e.1", "לַחֲצוּ עֲלֵיהֶם, וְתַקְשִׁיבוּ.")]),
            ("T5", "thoughts of five different people, said softly by the same storyteller, almost a whisper, each with its own "
                   "feeling. at least one second of silence between them. line 1 longing. line 2 hurt. line 3 angry, but a "
                   "child's anger. line 4 a boy who is disappointed. line 5 an old father who meant well", [
                ("e1.0", "גַּם אֲנִי רָצִיתִי כְּתוֹנֶת כָּזֹאת. …"),
                ("e2.0", "אַבָּא, אַתָּה בִּכְלָל רוֹאֶה אוֹתִי? …"),
                ("e3.0", "לָמָּה תָּמִיד הוּא? זֶה לֹא הוֹגֵן! …"),
                ("e4.0", "חָשַׁבְתִּי שֶׁהֵם יִשְׂמְחוּ אִיתִּי. …"),
                ("e5.0", "רַק רָצִיתִי לְשַׂמֵּחַ אוֹתוֹ.")]),
            ("T6", "night, very soft. after the first line (the night came down) a long breath. then the dream: light, "
                   "wondering. the last line invites", [
                ("f.0", "וְאָז יָרַד הַלַּיְלָה. …"),
                ("f.2", "וְיוֹסֵף חָלַם חֲלוֹם. …"),
                ("g.0", "בַּחֲלוֹם, יוֹסֵף וְהָאַחִים קוֹשְׁרִים אֲלוּמּוֹת בַּשָּׂדֶה."),
                ("g.1", "אֲלוּמָּה הִיא צְרוֹר שֶׁל שִׁיבּוֹלִים."),
                ("g.2", "נַסּוּ לְהָקִים אֶת הָאֲלוּמּוֹת!")]),
            ("T7", "thinking aloud together with the child. real questions, with real time to think after them", [
                ("h.0", "רֶגַע. מִי הֵן, הָאֲלוּמּוֹת שֶׁמִּשְׁתַּחֲווֹת לוֹ? …"),
                ("h.2", "אֵלֶּה הָאַחִים! …"),
                ("h.3", "וּבַחֲלוֹם הַשֵּׁנִי הִשְׁתַּחֲווּ לוֹ הַשֶּׁמֶשׁ, הַיָּרֵחַ, וְאַחַד־עָשָׂר כּוֹכָבִים."),
                ("h.4", "מִי הֵם, לְדַעְתְּכֶם? …"),
                ("h.6", "אַבָּא, אִימָּא, וְאַחַד־עָשָׂר אַחִים. כָּךְ הֵבִין גַּם יַעֲקֹב.")]),
            ("T8", "morning. the question is honest, there is no right answer", [
                ("i.0", "בַּבּוֹקֶר יוֹסֵף הִתְעוֹרֵר, וְהַחֲלוֹמוֹת עוֹד בָּרֹאשׁ שֶׁלּוֹ. …"),
                ("i.1", "מָה הֱיִיתֶם עוֹשִׂים בִּמְקוֹמוֹ? …"),
                ("w:לְסַפֵּר לָאַחִים", "לְסַפֵּר לָאַחִים? …"),
                ("w:לִשְׁמוֹר בַּלֵּב", "לִשְׁמוֹר בַּלֵּב? …"),
                ("i1.0", "גַּם יוֹסֵף בָּחַר לְסַפֵּר. …"),
                ("i2.0", "הָיָה יָכוֹל לִהְיוֹת סִיפּוּר אַחֵר."),
                ("i2.1", "אֲבָל בַּתּוֹרָה, יוֹסֵף סִיפֵּר.")]),
            ("T9", "the brothers' question: hurt pride. then its meaning in plain words, like an offended child. the last "
                   "quote slow and quiet, almost sad", [
                ("j.1", "הָאַחִים שָׁאֲלוּ אוֹתוֹ: הֲמָלֹךְ תִּמְלֹךְ עָלֵינוּ? …"),
                ("j.2", "כְּלוֹמַר: מָה, אַתָּה תִּהְיֶה הַמֶּלֶךְ שֶׁלָּנוּ? …"),
                ("j.4", "וַיְקַנְאוּ בוֹ אֶחָיו. הֵם קִינְּאוּ בּוֹ מְאוֹד.")]),
            ("T10", "quiet and hopeful. leave a second after each of the three middle lines", [
                ("k.0", "עַכְשָׁיו הֵם רְחוֹקִים זֶה מִזֶּה. …"),
                ("k.1", "מָה אוּלַי הָיָה עוֹזֵר לָהֶם לְהִתְקָרֵב? לַחֲצוּ עַל מִישֶׁהוּ, וְתִרְאוּ. …"),
                ("k1.0", "אַבָּא מִתְיַישֵּׁב עִם הָאַחִים, וּמַקְשִׁיב לָהֶם. …"),
                ("k2.0", "יוֹסֵף שׁוֹאֵל אוֹתָם: וּמָה אַתֶּם חֲלַמְתֶּם? …"),
                ("k3.0", "הָאַחִים מְסַפְּרִים לוֹ: זֶה כָּאַב לָנוּ.")]),
            ("T11", "honest and close, the end of the evening. the last question is for the family, not a test", [
                ("k9.0", "זֶה לֹא מַה שֶּׁקָּרָה בַּתּוֹרָה. שָׁם זֶה לָקַח לָהֶם הַרְבֵּה שָׁנִים. …"),
                ("k9.1", "וְאֶצְלְכֶם בַּבַּיִת? מָה עוֹזֵר, כְּשֶׁמִּישֶׁהוּ מְקַנֵּא?")]),
        ],
    },
}


def take_def(story, name):
    for n, d, lines in STORIES[story]["takes"]:
        if n == name:
            return d, lines
    raise KeyError(name)


def plain(s):
    return re.sub("[\u0591-\u05C7]", "", s.replace("\u05BE", " ")).replace("…", " ").strip()


def chars(s):  # characters of speech: letters, spaces and punctuation, no nikud and no "…"
    return len(re.sub(r"\s+", " ", plain(s)))


def expected(lines):
    return sum(chars(t) for _, t in lines) / 8.0 + 0.9 * (len(lines) - 1) + 0.8 * sum(t.count("…") for _, t in lines)


# ---------------------------------------------------------------- API
def used():
    n = {"tts": 0, "check": 0}
    if os.path.exists(USAGE):
        for line in open(USAGE):
            n[json.loads(line)["kind"]] += 1
    return n


def post(kind, model, body, tag, timeout=900):
    with LOCK:
        if used()[kind] >= CAP[kind]:
            raise Stop(f"{kind} cap {CAP[kind]} reached")
        rec = {"kind": kind, "model": model, "tag": tag, "time": time.strftime("%Y-%m-%d %H:%M:%S")}
        with open(USAGE, "a") as f:  # counted before sending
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
    except Exception as e:
        rec["error"] = repr(e)[:300]
    _finish(rec)
    if "error" in rec:
        raise RuntimeError(f"{tag}: {rec['error']}")
    return res


def _finish(rec):
    with LOCK:
        lines = open(USAGE).read().splitlines()
        for i in range(len(lines) - 1, -1, -1):
            d = json.loads(lines[i])
            if d.get("pending") and d["tag"] == rec["tag"] and d["kind"] == rec["kind"]:
                lines[i] = json.dumps(rec); break
        open(USAGE, "w").write("\n".join(lines) + "\n")


NOTES = ("Storytelling: calm, close and warm, like a parent sitting at the side of the child's bed, telling a story whose end "
         "they already know. Not a teacher, not a quiz host, no advertising smile.\n"
         "Pace: slow and unhurried, clearly slower than a normal reading: a bedtime story for a child who is about to fall "
         "asleep. Let every word breathe; never hurry to the next sentence.\n"
         "Pauses: take the storyteller's own pauses. Between sentences about half a second to more than a second, not all "
         "the same: longer where this part asks for it. Every new line of the transcript starts after a pause. '…' marks "
         "a long breath, a silence of a second or more. Never read '…', the line breaks or these notes aloud.\n"
         "Quotes from the Torah (after 'כָּתוּב:') are read a little slower.\n")


def prompt(story, name):
    d, lines = take_def(story, name)
    head = make.DIRECTION.replace("Pace: medium-slow, short pauses between sentences.\n", NOTES + f"This part: {d}.\n")
    assert head != make.DIRECTION
    # The today scene ("lively, smiling ... amazing science story") and its playful line made every take fast (10.2-10.8
    # chars/s of speech on T1 a-c); for a bedtime Bible story the scene is calm instead.
    head = head.replace("A cozy room. A warm, lively, smiling storyteller tells curious 8-year-olds an amazing science story "
                        "in natural Israeli Hebrew.", "A cozy room at bedtime. A warm, calm storyteller sits by the bed and tells "
                        "8-9 year olds a story from the Bible in natural Israeli Hebrew.")
    head = head.replace("Tone: a bit more playful, full of wonder.\n", "")
    return head + "\n".join(t for _, t in lines)


def tts(story, name, letter):
    body = {"contents": [{"parts": [{"text": prompt(story, name)}]}],
            "generationConfig": {"responseModalities": ["AUDIO"],
                                 "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": VOICE}}}}}
    res = post("tts", TTS_MODEL, body, f"{story}/{name}{letter}")
    part = res["candidates"][0]["content"]["parts"][0]["inlineData"]
    pcm, rate = make.pcm_from_response(base64.b64decode(part["data"]), part.get("mimeType", ""))
    assert rate == SR, rate
    wav = os.path.join(WORK, story, f"{name}{letter}.wav")
    with wave.open(wav, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate); w.writeframes(pcm)
    return wav


CHECK = """This audio is one part of a Bible story for 8-9 year olds, told in Hebrew by a TTS storyteller. It should hold these {n} lines, in this order:
{items}
'…' only marks a pause (it is never spoken). The text is fully pointed and must be heard exactly as pointed. Expected: {say}.
For every line, in order, answer:
- transcript: verbatim Hebrew (no nikud) of what is spoken for that line.
- issues: only real problems a Hebrew-speaking child would notice: a wrong, missing, added or repeated word; a word whose vowels or stress differ from its nikud; the line cut off; English or instructions read aloud; a glitch or noise. Each: {{"type": "wrong_word|missing|extra|mispronounced|cutoff|direction_read|glitch", "word": "...", "detail": "..."}}. Empty if fine. Do not report pace, pauses, tone or voice quality.
Also: other: anything spoken that is not one of the lines (empty string if nothing), and noise: any noise, click or static, especially at the very end (empty string if none).
"""
CHECK_SCHEMA = {"type": "object", "properties": {
    "items": {"type": "array", "items": {"type": "object", "properties": {
        "n": {"type": "integer"}, "transcript": {"type": "string"},
        "issues": {"type": "array", "items": {"type": "object", "properties": {
            "type": {"type": "string"}, "word": {"type": "string"}, "detail": {"type": "string"}}, "required": ["type", "detail"]}}},
        "required": ["n", "transcript", "issues"]}},
    "other": {"type": "string"}, "noise": {"type": "string"}}, "required": ["items", "other", "noise"]}


def check(story, name, letter, wav):
    _, lines = take_def(story, name)
    items = "\n".join(f"{i + 1}. {t}" for i, (_, t) in enumerate(lines))
    p = CHECK.format(n=len(lines), items=items, say=STORIES[story]["say"])
    data = base64.b64encode(open(wav, "rb").read()).decode()
    body = {"contents": [{"parts": [{"inlineData": {"mimeType": "audio/wav", "data": data}}, {"text": p}]}],
            "generationConfig": {"responseMimeType": "application/json", "responseSchema": CHECK_SCHEMA, "temperature": 0}}
    res = post("check", CHECK_MODEL, body, f"{story}/{name}{letter}")
    return json.loads(res["candidates"][0]["content"]["parts"][0]["text"])


# ---------------------------------------------------------------- audio
def read_wav(path):
    with wave.open(path) as w:
        assert w.getframerate() == SR and w.getnchannels() == 1
        return list(struct.unpack(f"<{w.getnframes()}h", w.readframes(w.getnframes())))


HOP = 0.01


def levels(x):
    n = int(SR * HOP)
    return [10 * math.log10(max(1e-12, sum(v * v for v in x[i:i + n]) / n) / 32768 ** 2) for i in range(0, len(x) - n + 1, n)]


def floor_db(lv):
    s = sorted(lv)
    return min(-35.0, max(-48.0, s[len(s) // 5] + 9))


def runs(lv, fl, min_sil=0.12):
    """Speech runs [(start, end)] in seconds: frames above the floor; silences shorter than min_sil are inside speech;
    faint short islands (< 0.15 s, max < -38 dB, e.g. a breath) count as silence."""
    sp, cur = [], None
    for i, v in enumerate(lv):
        if v > fl and cur is None:
            cur = i
        elif v <= fl and cur is not None:
            sp.append([cur, i]); cur = None
    if cur is not None:
        sp.append([cur, len(lv)])
    sp = [r for r in sp if not (r[1] - r[0] < 15 and max(lv[r[0]:r[1]]) < -38)]
    out = []
    for r in sp:
        if out and (r[0] - out[-1][1]) * HOP < min_sil:
            out[-1][1] = r[1]
        else:
            out.append(r)
    return [(a * HOP, b * HOP) for a, b in out]


def whisper_words(wav, model="small"):
    out = os.path.join(WORK, "whisper")
    os.makedirs(out, exist_ok=True)
    js = os.path.join(out, os.path.basename(wav)[:-4] + f".{model}.json")
    if not os.path.exists(js) or os.path.getmtime(js) < os.path.getmtime(wav):
        tmp = os.path.join(out, "tmp-" + os.path.basename(wav)[:-4] + f".{model}")
        os.makedirs(tmp, exist_ok=True)
        subprocess.run(["whisper", wav, "--model", model, "--language", "he", "--word_timestamps", "True",
                        "--output_format", "json", "--output_dir", tmp, "--fp16", "False"], capture_output=True, check=True)
        os.replace(os.path.join(tmp, os.path.basename(wav)[:-4] + ".json"), js)
    return [(w["word"], w["start"], w["end"]) for sg in json.load(open(js))["segments"] for w in sg["words"]]


def skel(s):
    s = "".join(re.findall("[\u05D0-\u05EA]", plain(s))).translate(str.maketrans("ךםןףץ", "כמנפצ"))
    return s.replace("ו", "").replace("י", "").replace("א", "").replace("ה", "").replace("ע", "")


def segment(story, name, wav):
    """Per line [start, end] of its voice, by speech runs and whisper alignment. Returns (segs, note)."""
    _, lines = take_def(story, name)
    x = read_wav(wav); lv = levels(x); fl = floor_db(lv)
    sp = runs(lv, fl)
    if not sp:
        return None, "no speech"
    gaps = [(sp[i][1], sp[i + 1][0]) for i in range(len(sp) - 1)]  # silences between speech runs
    # whisper letters -> line owner
    a, owner = "", []
    for k, (_, t) in enumerate(lines):
        n = skel(t); a += n; owner += [k] * len(n)
    b, tm = "", []
    for w, st, en in whisper_words(wav):
        n = skel(w); b += n; tm += [(st, en)] * len(n)
    span = {}
    for blk in difflib.SequenceMatcher(a=a, b=b, autojunk=False).get_matching_blocks():
        if blk.size < 2:
            continue
        for i in range(blk.size):
            k = owner[blk.a + i]; st, en = tm[blk.b + i]
            lo, hi = span.get(k, (st, en)); span[k] = (min(lo, st), max(hi, en))
    need = len(lines) - 1
    if len(gaps) < need:
        return None, f"only {len(sp)} speech runs for {len(lines)} lines"
    # expected boundary time per line break: between whisper end of line k and start of line k+1, else by length
    total_chars = sum(chars(t) for _, t in lines)
    t0, t1 = sp[0][0], sp[-1][1]
    guesses = []
    acc = 0
    for k in range(need):
        acc += chars(lines[k][1])
        g = t0 + (t1 - t0) * acc / total_chars
        if k in span and k + 1 in span:
            g = (span[k][1] + span[k + 1][0]) / 2
        guesses.append(g)
    # DP: pick `need` gaps in order, maximizing length minus distance to the guess
    G = len(gaps)
    score = lambda j, k: (gaps[j][1] - gaps[j][0]) - 0.6 * abs((gaps[j][0] + gaps[j][1]) / 2 - guesses[k])
    NEG = -1e9
    best = [[NEG] * (G + 1) for _ in range(need + 1)]
    back = [[None] * (G + 1) for _ in range(need + 1)]
    for j in range(G + 1):
        best[0][j] = 0.0
    for k in range(1, need + 1):
        for j in range(k, G + 1):  # j = number of gaps considered
            skip = best[k][j - 1]
            take = best[k - 1][j - 1] + score(j - 1, k - 1) if best[k - 1][j - 1] > NEG else NEG
            if take >= skip:
                best[k][j], back[k][j] = take, j - 1
            else:
                best[k][j], back[k][j] = skip, back[k][j - 1]
    chosen, k, j = [], need, G
    while k > 0:
        g = back[k][j]; chosen.append(g); k -= 1; j = g
    chosen = sorted(chosen)
    segs, start = [], t0
    for g in chosen:
        segs.append([round(start, 2), round(gaps[g][0], 2)]); start = gaps[g][1]
    segs.append([round(start, 2), round(t1, 2)])
    off = [k for k in range(need) if k in span and k + 1 in span and not (gaps[chosen[k]][0] - 0.35 <= guesses[k] <= gaps[chosen[k]][1] + 0.35)]
    return segs, (f"whisper disagrees at breaks {off}" if off else "ok")


def heard(wav, s, e, model="small"):
    """Local whisper on one cut line (verification only)."""
    out = os.path.join(WORK, "cuts"); os.makedirs(out, exist_ok=True)
    f = os.path.join(out, f"{os.path.basename(wav)[:-4]}-{s:.2f}.wav")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", f"{max(0, s - 0.05):.2f}", "-to", f"{e + 0.08:.2f}", "-i", wav, f], check=True)
    subprocess.run(["whisper", f, "--model", model, "--language", "he", "--output_format", "txt", "--output_dir", out,
                    "--fp16", "False"], capture_output=True, check=True)
    return open(f[:-4] + ".txt").read().strip()


def measure(story, name, letter):
    wav = os.path.join(WORK, story, f"{name}{letter}.wav")
    _, lines = take_def(story, name)
    segs, note = segment(story, name, wav)
    rep = {"segs": segs, "seg_note": note}
    if segs:
        x = read_wav(wav); lv = levels(x); sp = runs(lv, floor_db(lv), min_sil=0.25)
        speech = sum(min(e, b) - max(s, a) for s, e in sp for a, b in [(segs[0][0], segs[-1][1])] if min(e, b) > max(s, a))
        rep["pauses"] = [round(segs[k + 1][0] - segs[k][1], 2) for k in range(len(segs) - 1)]
        rep["cps"] = round(sum(chars(t) for _, t in lines) / speech, 2)
        rep["voice"] = [segs[0][0], segs[-1][1]]
        ver = []
        for (iid, t), (s, e) in zip(lines, segs):
            h = heard(wav, s, e)
            r = difflib.SequenceMatcher(a=skel(t), b=skel(h), autojunk=False).ratio()
            ver.append({"id": iid, "heard": h, "ratio": round(r, 2)})
        rep["verify"] = ver
    return rep


def tail_noise(wav):
    noisy, detail = make.tail_static(wav)
    return detail if noisy else ""


# ---------------------------------------------------------------- record / choose / build
def info_path(story, tk):
    return os.path.join(WORK, story, f"{tk}.json")


def one_take(story, name, letter):
    tk = f"{name}{letter}"
    p = info_path(story, tk)
    if os.path.exists(p):
        return tk, json.load(open(p))
    _, lines = take_def(story, name)
    wav = tts(story, name, letter)
    with wave.open(wav) as w:
        dur = w.getnframes() / SR
    exp = expected(lines)
    rep = {"take": tk, "story": story, "name": name, "wav": wav, "dur": round(dur, 2), "expected": round(exp, 1)}
    if not 0.5 * exp < dur < 2.2 * exp:
        rep["broken"] = f"duration {dur:.1f}s vs ~{exp:.0f}s expected"
    else:
        rep["check"] = check(story, name, letter, wav)
    rep["tail_noise"] = tail_noise(wav)
    rep.update(measure(story, name, letter) if "broken" not in rep else {})
    json.dump(rep, open(p, "w"), ensure_ascii=False, indent=1)
    return tk, rep


# T1a-c were recorded with the first prompt (today scene + playful line), all too fast; they are not candidates.
OLD_PROMPT = {"T1a", "T1b", "T1c"}
# Colloquial vowels the checker flags but that are not a wrong word (same rule as the safa lessons): לַחֲצוּ said "lichtzu".
COLLOQUIAL = {"לחצו"}
WRONG = {"wrong_word", "missing", "extra", "mispronounced", "cutoff", "direction_read", "glitch"}


def errors(rep):
    if "broken" in rep:
        return 99
    c = rep["check"]
    n = sum(1 for it in c["items"] for i in it["issues"] if i.get("type") in WRONG and plain(i.get("word", "")) not in COLLOQUIAL)
    n += 1 if c.get("other", "").strip() else 0
    n += 1 if rep.get("tail_noise") else 0
    n += abs(len(take_def(rep["story"], rep["name"])[1]) - len(c["items"]))  # a line missing from the answer
    return n


def liveliness(rep):
    ps = rep.get("pauses") or [0]
    s = statistics.pstdev(ps) if len(ps) > 1 else 0
    pen = 2 if min(ps) < 0.35 else 0
    return round(min(statistics.mean(ps), 1.4) + s - pen - abs(rep.get("cps", 8) - 8) / 1.5, 3)


def summary(rep):
    if "broken" in rep:
        return f"{rep['take']}: BROKEN {rep['broken']}"
    iss = [(it["n"], i["type"], i.get("word", ""), i["detail"][:90]) for it in rep["check"]["items"] for i in it["issues"]]
    low = [(v["id"], v["ratio"], v["heard"][:40]) for v in rep.get("verify", []) if v["ratio"] < 0.6]
    return (f"{rep['take']}: dur {rep['dur']}s cps {rep.get('cps')} pauses {rep.get('pauses')} errors {errors(rep)} live {liveliness(rep)} "
            f"seg {rep.get('seg_note')} issues {iss} other {rep['check'].get('other')!r} noise {rep['check'].get('noise')!r} "
            f"tail {rep.get('tail_noise')!r} lowverify {low}")


def record(story, names, letters="ab"):
    os.makedirs(os.path.join(WORK, story), exist_ok=True)
    jobs = [(n, l) for n in names for l in letters]
    with cf.ThreadPoolExecutor(3) as ex:
        futs = {ex.submit(one_take, story, n, l): (n, l) for n, l in jobs}
        for f in cf.as_completed(futs):
            n, l = futs[f]
            try:
                tk, rep = f.result()
                print(summary(rep), flush=True)
            except Stop as e:
                print("STOP:", e, flush=True); ex.shutdown(cancel_futures=True); sys.exit(2)
            except Exception as e:
                print(f"FAIL {n}{l}: {e!r}", flush=True)


def reps(story, name):
    out = {}
    for l in "abcdefgh":
        p = info_path(story, f"{name}{l}")
        if os.path.exists(p) and f"{name}{l}" not in OLD_PROMPT:
            out[l] = json.load(open(p))
    return out


def choose(story):
    choice = {}
    for name, _, _ in STORIES[story]["takes"]:
        rs = reps(story, name)
        ok = {l: r for l, r in rs.items() if "broken" not in r and r.get("segs")}
        if not ok:
            print(name, "no usable take"); continue
        best = min(ok, key=lambda l: (errors(ok[l]), -liveliness(ok[l])))
        choice[name] = best
        print(name, "->", best, {l: (errors(r), liveliness(r) if "broken" not in r else None) for l, r in rs.items()})
    json.dump(choice, open(os.path.join(WORK, story, "choice.json"), "w"), indent=1)
    return choice


def lufs(pcm):
    raw = os.path.join(WORK, "lufs.raw")
    open(raw, "wb").write(struct.pack(f"<{len(pcm)}h", *pcm))
    log = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-f", "s16le", "-ar", str(SR), "-ac", "1", "-i", raw, "-af",
                          "ebur128=peak=true", "-f", "null", "-"], capture_output=True, text=True).stderr
    return float(re.findall(r"I:\s+(-?[\d.]+) LUFS", log)[-1]), float(re.findall(r"Peak:\s+(-?[\d.]+) dBFS", log)[-1])


def encode(pcm, mp3, target=-16.0):
    raw = mp3 + ".raw"
    open(raw, "wb").write(struct.pack(f"<{len(pcm)}h", *pcm))
    i, peak = lufs(pcm)
    gain = target - i
    for _ in range(3):
        af = f"volume={gain:.2f}dB" + (",alimiter=limit=0.89:level=false:latency=1:attack=2:release=50" if peak + gain > -1.0 else "")
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "s16le", "-ar", str(SR), "-ac", "1", "-i", raw, "-af", af,
                        "-ac", "1", "-ar", str(SR), "-c:a", "libmp3lame", "-b:a", "56k", mp3], check=True)
        log = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", mp3, "-af", "ebur128", "-f", "null", "-"],
                             capture_output=True, text=True).stderr
        got = float(re.findall(r"I:\s+(-?[\d.]+) LUFS", log)[-1])
        if abs(got - target) <= 0.5:
            break
        gain += target - got
    os.remove(raw)
    dec = subprocess.run(["ffmpeg", "-v", "error", "-i", mp3, "-f", "s16le", "-ac", "1", "-ar", str(SR), "-"], capture_output=True, check=True).stdout
    return got, len(dec) / 2 / SR


def take_pcm(rep, pad=0.05):
    """The take from just before its first voice to just after its last (edges only; nothing inside is touched)."""
    x = read_wav(rep["wav"])
    a, b = rep["voice"]
    s, e = max(0, int((a - pad) * SR)), min(len(x), int((b + pad) * SR))
    return x[s:e], a - s / SR


def build(story):
    choice = json.load(open(os.path.join(WORK, story, "choice.json")))
    os.makedirs(os.path.join(OUT, "other"), exist_ok=True)
    pieces = []
    for name, _, lines in STORIES[story]["takes"]:
        rep = reps(story, name)[choice[name]]
        x, lead = take_pcm(rep)
        pieces.append((name, rep, x, lead))
    gains = [-16.0 - lufs(x)[0] for _, _, x, _ in pieces]
    med = statistics.median(gains)
    pcm, t, takes = [], {}, {}
    for k, ((name, rep, x, lead), g) in enumerate(zip(pieces, gains)):
        g = max(med - 3, min(med + 3, g))  # takes to the same loudness, within 3 dB (a soft take stays a bit softer)
        f = 10 ** (g / 20)
        y = [max(-32768, min(32767, int(round(v * f)))) for v in x]
        if k:
            pcm += [0] * int(TAKE_GAP * SR)
        off = len(pcm) / SR - (rep["voice"][0] - lead)
        _, lines = take_def(story, name)
        for (iid, _), (s, e) in zip(lines, rep["segs"]):
            t[iid] = [round(off + s, 3), round(off + e, 3)]
        takes[name] = {"take": f"{name}{choice[name]}", "start": round(off + rep["voice"][0], 3), "end": round(off + rep["voice"][1], 3),
                       "ids": [iid for iid, _ in lines], "pauses": rep["pauses"], "cps": rep["cps"],
                       "other": [f"other/{name}{l}.mp3" for l in reps(story, name) if l != choice[name] and "broken" not in reps(story, name)[l]]}
        pcm += y
    mp3 = os.path.join(OUT, f"{story}.mp3")
    got, dur = encode(pcm, mp3)
    json.dump({"dur": round(dur, 3), "t": t, "takes": takes}, open(os.path.join(OUT, f"{story}.json"), "w"), ensure_ascii=False, indent=1)
    for name, _, _ in STORIES[story]["takes"]:
        for l, rep in reps(story, name).items():
            if l != choice[name] and "broken" not in rep and rep.get("voice"):
                x, _ = take_pcm(rep)
                encode(x, os.path.join(OUT, "other", f"{name}{l}.mp3"))
    print(f"{story}: {len(t)} lines, {dur:.1f}s, {got:.1f} LUFS, drift {(dur - len(pcm) / SR) * 1000:.0f} ms")


def usage():
    tot = {}
    for line in open(USAGE):
        d = json.loads(line); u = d.get("usage") or {}
        k = tot.setdefault(d["kind"], {"requests": 0, "errors": 0, "in": 0, "out": 0, "thoughts": 0})
        k["requests"] += 1; k["errors"] += 1 if "error" in d or d.get("pending") else 0
        k["in"] += u.get("promptTokenCount", 0); k["out"] += u.get("candidatesTokenCount", 0); k["thoughts"] += u.get("thoughtsTokenCount", 0)
    print(tot)


if __name__ == "__main__":
    cmd, args = sys.argv[1], sys.argv[2:]
    os.makedirs(WORK, exist_ok=True)
    if cmd == "record":
        story = args[0]
        record(story, args[1:] or [n for n, _, _ in STORIES[story]["takes"]])
    elif cmd == "extra":
        record(args[0], args[1:], letters="c")
    elif cmd == "choose":
        choose(args[0])
    elif cmd == "build":
        build(args[0])
    elif cmd == "usage":
        usage()
    elif cmd == "prompt":
        print(prompt(args[0], args[1]))
