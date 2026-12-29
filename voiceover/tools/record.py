#!/usr/bin/env python3
"""Cold Brain voice recorder: a job (JSON) in, one mp3 + line times out, pushed to the branch `voice`.

  record.py plan  <job.json|->      check a job, print what a run would do (JSON); nothing is sent
  record.py run   <job.json>        record it (resumes from the takes on disk), build, publish
  record.py status <name> [--json]  the job's state, one line per part

Every part is one TTS request with all its lines (the storyteller's own pauses stay as they are, nothing is cut inside a
take). All parts and takes start at once (VOICE_INFLIGHT, default 8 requests in flight). A request that has not answered
after the hedge time (from the usage log: how long good requests took per character) gets a second identical send beside
it; the first good answer wins, a send is given up at 3x the hedge time, at most 5 sends per take. Empty answers and audio
far off the text's length are thrown away and sent again. Each take is checked by gemini-3.8-flash (words, per line) and
measured with whisper + the waveform (line times, pauses, pace), in parallel. A part is good when one take has the right
words and no pause under 0.35 s; when every part is settled the run waits at most VOICE_GRACE (45 s) for takes still on
their way. Choice: right words, then pace nearest 8 chars/s (over 10 is a minus), then lively pauses.

Home: $VOICE_HOME (default ~/.voice): jobs/<name>/{job.json,status.json,run.log,takes/,out/}, usage.jsonl (every request,
all jobs, with its seconds), publish/ (a small clone holding only the branch `voice`). Key: $GEMINI_KEY_FILE or
$VOICE_HOME/gemini.key, never printed or logged. Limits: parts x takes x 3 TTS requests per job, VOICE_DAY_CAP (250) TTS
requests a day for the whole tool.
"""
import base64, concurrent.futures as cf, difflib, fcntl, hashlib, json, math, os, queue, re, shutil, signal, statistics, struct
import subprocess, sys, tempfile, threading, time, urllib.error, urllib.request, wave

HOME = os.path.abspath(os.path.expanduser(os.environ.get("VOICE_HOME", "~/.voice")))
API = os.environ.get("VOICE_API_BASE", "https://generativelanguage.googleapis.com/v1beta/models/")
WHISPER = os.environ.get("VOICE_WHISPER", "whisper")
WHISPER_MODEL = os.environ.get("VOICE_WHISPER_MODEL", "small")
INFLIGHT = int(os.environ.get("VOICE_INFLIGHT", "8"))
DAY_CAP = int(os.environ.get("VOICE_DAY_CAP", "250"))
GRACE = float(os.environ.get("VOICE_GRACE", "45"))
HEDGE_MIN = float(os.environ.get("VOICE_HEDGE_MIN", "40"))
HEDGE_MAX = float(os.environ.get("VOICE_HEDGE_MAX", "90"))
WAIT_429 = [float(x) for x in os.environ.get("VOICE_429_WAIT", "20,40,80,160").split(",")]
PUBLISH = os.environ.get("VOICE_PUBLISH", "1") != "0"
CHECK_MODEL = "gemini-3.8-flash"
MAX_SENDS = 5
MAX_EXTRA_TAKES = 3  # takes beyond `takes` for a part whose takes all came back wrong
SR = 24000
TAKE_GAP = 0.7  # + 0.05 s edge pad on each side = 0.8 s from the last voice of a part to the first of the next
MIN_PAUSE = 0.35
LONG_PAUSE = 4.0  # a silence between lines longer than this costs a lot when a take is chosen
LONG_KEEP = 1.5  # ... and if such a take is used all the same, the silence is shortened to this in the mp3
PACE_BAND = 1.3  # every good take of a part further than this from the job's pace: one more take, nudged
NUDGE_LINES = {
    "faster": ("Pace: the earlier takes of this part were a little too slow. Tell it a little faster: natural speaking "
               "speed, the words inside a sentence flowing together. Keep the pauses between the sentences as they are.\n"),
    "slower": ("Pace: the earlier takes of this part were a little too fast. Tell it a little slower and calmer. Keep the "
               "pauses between the sentences as they are.\n"),
}
DEFAULTS = {"voice": "Sulafat", "model": "gemini-2.5-pro-preview-tts", "style": "tale", "say": "", "takes": 2, "pace": 10}
STYLES = ("tale", "story", "lesson")
RATE_FALLBACK = 0.17  # s per character of a good request (session 29: 0.11-0.19)
TOOLS = os.path.dirname(os.path.abspath(__file__))


class JobError(Exception):
    pass


# ---------------------------------------------------------------- job
def plain(s):
    return re.sub("[\u0591-\u05C7]", "", s.replace("\u05BE", " ")).replace("…", " ").strip()


def chars(s):  # characters of speech: letters, spaces and punctuation, no nikud and no "…"
    return len(re.sub(r"\s+", " ", plain(s)))


def expected(lines):
    return sum(chars(l["text"]) for l in lines) / 8.0 + 0.9 * (len(lines) - 1) + 0.8 * sum(l["text"].count("…") for l in lines)


def parse_job(text):
    """Validate a job. Returns the normalized job (defaults filled in) or raises JobError with a plain reason."""
    try:
        j = json.loads(text)
    except ValueError as e:
        raise JobError(f"not JSON: {e}")
    if not isinstance(j, dict):
        raise JobError("the job must be a JSON object")
    unknown = set(j) - {"name", "voice", "model", "style", "say", "takes", "pace", "parts"}
    if unknown:
        raise JobError(f"unknown fields: {', '.join(sorted(unknown))}")
    job = {**DEFAULTS, **{k: v for k, v in j.items() if v is not None}}
    if not isinstance(job.get("name"), str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,39}", job["name"]):
        raise JobError("name: 1-40 characters a-z, 0-9, - or _, starting with a letter or digit")
    if not isinstance(job["voice"], str) or not re.fullmatch(r"[A-Za-z]{2,30}", job["voice"]):
        raise JobError("voice: a Gemini voice name such as Sulafat")
    if not isinstance(job["model"], str) or not re.fullmatch(r"gemini-[a-z0-9.-]{2,60}", job["model"]):
        raise JobError("model: a Gemini TTS model id")
    if job["style"] not in STYLES:
        raise JobError('style: "tale" (default), "story" or "lesson"')
    if isinstance(job["pace"], bool) or not isinstance(job["pace"], (int, float)) or not 5 <= job["pace"] <= 16:
        raise JobError("pace: characters per second inside the sentences, 5 to 16 (default 10)")
    if not isinstance(job["say"], str) or len(job["say"]) > 3000:
        raise JobError("say: free text, at most 3000 characters")
    if not isinstance(job["takes"], int) or isinstance(job["takes"], bool) or not 1 <= job["takes"] <= 4:
        raise JobError("takes: 1 to 4")
    parts = job.get("parts")
    if not isinstance(parts, list) or not 1 <= len(parts) <= 80:
        raise JobError("parts: a list of 1 to 80 parts")
    pids, lids, out = set(), set(), []
    for i, p in enumerate(parts):
        where = f"parts[{i}]"
        if not isinstance(p, dict) or set(p) - {"id", "direction", "lines"}:
            raise JobError(f"{where}: an object with id, direction, lines")
        pid = p.get("id")
        if not isinstance(pid, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,24}", pid) or pid in pids:
            raise JobError(f"{where}.id: unique, 1-24 characters A-Z a-z 0-9 . _ -")
        pids.add(pid)
        d = p.get("direction", "")
        if not isinstance(d, str) or len(d) > 600 or "\n" in d:
            raise JobError(f"{pid}.direction: one line of text, at most 600 characters")
        lines = p.get("lines")
        if not isinstance(lines, list) or not 1 <= len(lines) <= 16:
            raise JobError(f"{pid}.lines: 1 to 16 lines")
        ls = []
        for k, l in enumerate(lines):
            if not isinstance(l, dict) or set(l) - {"id", "text"}:
                raise JobError(f"{pid}.lines[{k}]: an object with id and text")
            lid, t = l.get("id"), l.get("text")
            if not isinstance(lid, str) or not 1 <= len(lid) <= 60 or "\n" in lid or lid in lids:
                raise JobError(f"{pid}.lines[{k}].id: unique in the job, 1-60 characters")
            lids.add(lid)
            if not isinstance(t, str) or not t.strip() or len(t) > 800 or "\n" in t or not chars(t):
                raise JobError(f"{pid}.lines[{k}] ({lid}).text: one line of text, at most 800 characters")
            ls.append({"id": lid, "text": t.strip()})
        out.append({"id": pid, "direction": d.strip().rstrip("."), "lines": ls})
    job["parts"] = out
    if sum(chars(l["text"]) for p in out for l in p["lines"]) > 30000:
        raise JobError("too much text for one job (over 30000 characters)")
    return job


def part_key(job, part):
    """What makes a recording of this part: if it is the same, takes on disk are reused."""
    s = json.dumps([job["model"], job["voice"], job["style"], job["say"], part["direction"], part["lines"]], ensure_ascii=False)
    return hashlib.sha256(s.encode()).hexdigest()[:12]


def job_hash(job):
    return hashlib.sha256(json.dumps(job, ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:16]


def job_dir(name):
    return os.path.join(HOME, "jobs", name)


def budget(job):
    return len(job["parts"]) * job["takes"] * 3


# ---------------------------------------------------------------- prompts
STORY_HEAD = ("# AUDIO PROFILE: Storyteller for kids\n"
              "## THE SCENE\nA cozy room at bedtime. A warm, calm storyteller sits by the bed and tells 8-9 year olds a story "
              "from the Bible in natural Israeli Hebrew.\n"
              "### DIRECTOR'S NOTES\nStyle: warm, smiling, curious, full of wonder, not a news reader.\n")
STORY_NOTES = ("Storytelling: calm, close and warm, like a parent sitting at the side of the child's bed, telling a story whose end "
               "they already know. Not a teacher, not a quiz host, no advertising smile.\n"
               "Pace: slow and unhurried, clearly slower than a normal reading: a bedtime story for a child who is about to fall "
               "asleep. Let every word breathe; never hurry to the next sentence.\n"
               "Pauses: take the storyteller's own pauses. Between sentences about half a second to more than a second, not all "
               "the same: longer where this part asks for it. Every new line of the transcript starts after a pause. '…' marks "
               "a long breath, a silence of a second or more. Never read '…', the line breaks or these notes aloud.\n"
               "Quotes from the Torah (after 'כָּתוּב:') are read a little slower.\n")
# style "tale": told, not read: one warm woman to one child next to her, at a natural speaking speed (Dec 30 2026:
# the "story" takes came out ~8.3 chars/s and sounded read aloud from a page).
TALE_HEAD = ("# AUDIO PROFILE: Storyteller for kids\n"
             "## THE SCENE\nA cozy room in the evening. A warm woman sits next to one child and tells them a story from the "
             "Bible in natural Israeli Hebrew. She is not reading from a page: she knows the story and tells it in her own "
             "words to the child beside her.\n"
             "### DIRECTOR'S NOTES\nStyle: warm, close and curious, like telling a story to your own child, with a smile in "
             "the voice where it fits.\n")
TALE_NOTES = ("Telling: a natural, lively speaking speed. The words inside a sentence flow together, with small changes of "
              "speed and melody, as in real speech. No slow, solemn or stretched reading, no sing-song, no playful cartoon "
              "voice.\n"
              "Pauses: between sentences she really stops and lets the child look: about a second, longer where this part "
              "asks for it. Every new line of the transcript starts after such a pause. '…' marks a long breath, a silence "
              "of a second or more. Never read '…', the line breaks or these notes aloud.\n"
              "Quotes from the Torah (after 'כָּתוּב:') a little more carefully, still told, not recited.\n")
LESSON_HEAD = ("# AUDIO PROFILE: Storyteller for kids\n"
               "## THE SCENE\nA cozy room. A warm, lively, smiling storyteller tells curious 8-year-olds "
               "an amazing science story in natural Israeli Hebrew.\n"
               "### DIRECTOR'S NOTES\nStyle: warm, smiling, curious, full of wonder, not a news reader.\n"
               "Tone: a bit more playful, full of wonder.\n")
LESSON_NOTES = ("Pace: medium-slow, short pauses between sentences.\n"
                "Layout: every new line of the transcript starts after a pause. '…' marks a long breath. Never read '…', "
                "the line breaks or these notes aloud.\n")
TAIL = "Pronunciation: follow the nikud exactly.\n#### TRANSCRIPT\n"


def prompt(job, part, nudge=None):
    """style tale (default) = told to one child; story = the pasim T1d prompt (tanach.py on mcp/session-29);
    lesson = the shoresh/today prompt. nudge "faster"/"slower": a retake of a part whose good takes all missed the pace."""
    this = (f"This part: {part['direction']}.\n" if part["direction"] else "") + NUDGE_LINES.get(nudge or "", "")
    if job["style"] == "tale":
        head = TALE_HEAD + TALE_NOTES + this + TAIL
    elif job["style"] == "story":
        head = STORY_HEAD + STORY_NOTES + this + TAIL
    else:
        head = LESSON_HEAD + LESSON_NOTES + this + TAIL
    return head + "\n".join(l["text"] for l in part["lines"])


CHECK = """This audio is one part of a {what} for 8-9 year olds, told in Hebrew by a TTS storyteller. It should hold these {n} lines, in this order:
{items}
'…' only marks a pause (it is never spoken). The text is fully pointed and must be heard exactly as pointed.{say}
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
COLLOQUIAL = {"לחצו"}  # colloquial vowels the checker flags that are not a wrong word ("lichtzu")
WRONG = {"wrong_word", "missing", "extra", "mispronounced", "cutoff", "direction_read", "glitch"}


# ---------------------------------------------------------------- API + usage log
def read_key():
    path = os.environ.get("GEMINI_KEY_FILE") or os.path.join(HOME, "gemini.key")
    try:
        k = open(path).read().strip()
    except OSError:
        raise JobError(f"no Gemini key: put it in {path} (mode 600) or set GEMINI_KEY_FILE")
    if not k:
        raise JobError(f"the Gemini key file {path} is empty")
    return k


USAGE = os.path.join(HOME, "usage.jsonl")


class Usage:
    """Append-only log of every request (all jobs): a 'send' record before it goes out, a 'done' record with its seconds.
    The day cap and the job cap are counted from the 'send' records under a file lock, so parallel jobs share them."""

    def __init__(self, job_name, job_h):
        self.job, self.h = job_name, job_h
        os.makedirs(HOME, exist_ok=True)

    def _locked(self, fn):
        with open(USAGE + ".lock", "a") as lk:
            fcntl.flock(lk, fcntl.LOCK_EX)
            try:
                return fn()
            finally:
                fcntl.flock(lk, fcntl.LOCK_UN)

    @staticmethod
    def records():
        if not os.path.exists(USAGE):
            return []
        out = []
        with open(USAGE) as f:
            lines = f.readlines()
        for line in lines:
            try:
                out.append(json.loads(line))
            except ValueError:
                pass
        return out

    def counts(self):
        today = time.strftime("%Y-%m-%d")
        day = job = 0
        recs = self.records()
        refused = {r.get("id") for r in recs if r.get("ev") == "done" and r.get("result") == "429"}  # nothing made, not billed
        for r in recs:
            if r.get("ev") == "send" and r.get("kind") == "tts" and r.get("id") not in refused:
                day += r.get("start", "").startswith(today)
                job += r.get("job") == self.job and r.get("h") == self.h
        return day, job

    def send(self, kind, model, rid, part, take, n_chars, job_cap):
        """Record a request before it is sent; returns None, or the reason it may not be sent."""
        def go():
            if kind == "tts":
                day, job = self.counts()
                if day >= DAY_CAP:
                    return f"day cap of {DAY_CAP} TTS requests reached"
                if job >= job_cap:
                    return f"job cap of {job_cap} TTS requests reached"
            self._append({"ev": "send", "id": rid, "kind": kind, "model": model, "job": self.job, "h": self.h, "part": part,
                          "take": take, "chars": n_chars, "start": time.strftime("%Y-%m-%d %H:%M:%S")})
            return None
        return self._locked(go)

    def done(self, rid, kind, seconds, result, usage=None, extra=None):
        rec = {"ev": "done", "id": rid, "kind": kind, "job": self.job, "seconds": round(seconds, 2), "result": result}
        if usage:
            rec["usage"] = {k: usage.get(k) for k in ("promptTokenCount", "candidatesTokenCount", "totalTokenCount") if k in usage}
        if extra:
            rec.update(extra)
        self._locked(lambda: self._append(rec))

    @staticmethod
    def _append(rec):
        with open(USAGE, "a") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")


def hedge_time(model, n_chars):
    """Seconds after which a TTS request gets a second send beside it: twice what good requests of this model took for
    this many characters (90th percentile of s/char over the last 60 good ones), +10 s, clamped to HEDGE_MIN..HEDGE_MAX."""
    sends = {}
    rates = []
    for r in Usage.records():
        if r.get("ev") == "send" and r.get("kind") == "tts" and r.get("model") == model and r.get("chars"):
            sends[r["id"]] = r["chars"]
        elif r.get("ev") == "done" and r.get("result") == "ok" and not r.get("late") and r.get("id") in sends:
            rates.append(r["seconds"] / sends[r["id"]])
    rates = rates[-60:]
    rate = sorted(rates)[int(0.9 * (len(rates) - 1))] if len(rates) >= 5 else RATE_FALLBACK
    return max(HEDGE_MIN, min(HEDGE_MAX, 2 * rate * n_chars + 10))


class Http429(Exception):
    pass


def post(key, model, body, timeout):
    req = urllib.request.Request(API + model + ":generateContent", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", "x-goog-api-key": key})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def http_detail(e):
    try:
        msg = e.read().decode(errors="replace")
        msg = json.loads(msg).get("error", {}).get("message", msg)
    except Exception:
        msg = ""
    return f"HTTP {e.code}" + (f": {msg[:160]}" if msg else "")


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
                raise ValueError(f"unexpected WAV format {fmt}/{ch}ch/{bits}bit")
        elif cid == b"data":
            if len(body) < size:
                raise ValueError(f"WAV data chunk truncated ({len(body)} of {size} bytes)")
            pcm = body
        pos += 8 + size + (size & 1)
    if pcm is None:
        raise ValueError("WAV without a data chunk")
    return pcm, rate


def tts_body(job, part, cap_tokens=True, nudge=None):
    gc = {"responseModalities": ["AUDIO"],
          "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": job["voice"]}}}}
    if cap_tokens:  # ~25 audio tokens a second: a runaway answer stops at 3x the expected length instead of running on
        gc["maxOutputTokens"] = int(expected(part["lines"]) * 3 * 25) + 300
    return {"contents": [{"parts": [{"text": prompt(job, part, nudge)}]}], "generationConfig": gc}


# ---------------------------------------------------------------- audio analysis (from tanach.py, mcp/session-29)
def read_wav(path):
    with wave.open(path) as w:
        assert w.getframerate() == SR and w.getnchannels() == 1
        return list(struct.unpack(f"<{w.getnframes()}h", w.readframes(w.getnframes())))


def write_wav(path, pcm_bytes, rate=SR):
    tmp = path + ".tmp"
    with wave.open(tmp, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate); w.writeframes(pcm_bytes)
    os.replace(tmp, path)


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


WHISPER_SEM = threading.Semaphore(int(os.environ.get("VOICE_WHISPER_PARALLEL", "2")))


def whisper_words(wav):
    js = wav[:-4] + f".{WHISPER_MODEL}.json"
    if not os.path.exists(js) or os.path.getmtime(js) < os.path.getmtime(wav):
        with WHISPER_SEM, tempfile.TemporaryDirectory() as tmp:
            subprocess.run([WHISPER, wav, "--model", WHISPER_MODEL, "--language", "he", "--word_timestamps", "True",
                            "--output_format", "json", "--output_dir", tmp, "--fp16", "False"],
                           capture_output=True, check=True, timeout=600)
            shutil.move(os.path.join(tmp, os.path.basename(wav)[:-4] + ".json"), js)
    return [(w["word"], w["start"], w["end"]) for sg in json.load(open(js))["segments"] for w in sg.get("words", [])]


def skel(s):
    s = "".join(re.findall("[\u05D0-\u05EA]", plain(s))).translate(str.maketrans("ךםןףץ", "כמנפצ"))
    return s.replace("ו", "").replace("י", "").replace("א", "").replace("ה", "").replace("ע", "")


def segment(lines, wav, words):
    """Per line [start, end] of its voice, from the speech runs of the waveform, the line breaks placed in the silences
    nearest to whisper's alignment (else to the share of characters). Returns (segs, note)."""
    texts = [l["text"] for l in lines]
    x = read_wav(wav); lv = levels(x); fl = floor_db(lv)
    sp = runs(lv, fl)
    if not sp:
        return None, "no speech"
    gaps = [(sp[i][1], sp[i + 1][0]) for i in range(len(sp) - 1)]
    a, owner = "", []
    for k, t in enumerate(texts):
        n = skel(t); a += n; owner += [k] * len(n)
    b, tm = "", []
    for w, st, en in words:
        n = skel(w); b += n; tm += [(st, en)] * len(n)
    span = {}
    for blk in difflib.SequenceMatcher(a=a, b=b, autojunk=False).get_matching_blocks():
        if blk.size < 2:
            continue
        for i in range(blk.size):
            k = owner[blk.a + i]; st, en = tm[blk.b + i]
            lo, hi = span.get(k, (st, en)); span[k] = (min(lo, st), max(hi, en))
    need = len(texts) - 1
    t0, t1 = sp[0][0], sp[-1][1]
    if need == 0:
        return [[round(t0, 2), round(t1, 2)]], "ok"
    if len(gaps) < need:
        return None, f"only {len(sp)} speech runs for {len(texts)} lines"
    total = sum(chars(t) for t in texts)
    guesses, acc = [], 0
    for k in range(need):
        acc += chars(texts[k])
        g = t0 + (t1 - t0) * acc / total
        if k in span and k + 1 in span:
            g = (span[k][1] + span[k + 1][0]) / 2
        guesses.append(g)
    G = len(gaps)
    score = lambda j, k: (gaps[j][1] - gaps[j][0]) - 0.6 * abs((gaps[j][0] + gaps[j][1]) / 2 - guesses[k])
    NEG = -1e9
    best = [[NEG] * (G + 1) for _ in range(need + 1)]
    back = [[None] * (G + 1) for _ in range(need + 1)]
    for j in range(G + 1):
        best[0][j] = 0.0
    for k in range(1, need + 1):
        for j in range(k, G + 1):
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
    off = [k for k in range(need) if k in span and k + 1 in span
           and not (gaps[chosen[k]][0] - 0.35 <= guesses[k] <= gaps[chosen[k]][1] + 0.35)]
    return segs, (f"whisper disagrees at breaks {off}" if off else "ok")


def tail_static(path, window=0.3, block=256, sr=16000):
    """Loud, spectrally flat sound in the last `window` s before the trailing silence (= decoded non-audio bytes)."""
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-ac", "1", "-ar", str(sr), "-f", "s16le", "-"],
                         capture_output=True, check=True).stdout
    x = struct.unpack(f"<{len(raw) // 2}h", raw)
    blocks = [x[i:i + block] for i in range(0, len(x) - block + 1, block)]
    level = [10 * math.log10(max(1e-12, sum(v * v for v in b) / block) / 32768 ** 2) for b in blocks]
    last = max((i for i, l in enumerate(level) if l > -50), default=-1)
    if last < 0:
        return "no audio"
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
    return f"{bad * block / sr:.2f}s of loud flat noise at the end" if bad * block / sr >= 0.05 else ""


def measure(lines, wav, words):
    segs, note = segment(lines, wav, words)
    rep = {"segs": segs, "seg_note": note}
    if segs:
        x = read_wav(wav); lv = levels(x); sp = runs(lv, floor_db(lv), min_sil=0.25)
        a, b = segs[0][0], segs[-1][1]
        speech = sum(min(e, b) - max(s, a) for s, e in sp if min(e, b) > max(s, a)) or 1e-6
        rep["pauses"] = [round(segs[k + 1][0] - segs[k][1], 2) for k in range(len(segs) - 1)]
        rep["cps"] = round(sum(chars(l["text"]) for l in lines) / speech, 2)
        rep["voice"] = [segs[0][0], segs[-1][1]]
    return rep


def errors(rep, n_lines):
    if rep.get("check") is None:
        return 50  # never checked: usable only if nothing else is
    c = rep["check"]
    n = sum(1 for it in c.get("items", []) for i in it.get("issues", [])
            if i.get("type") in WRONG and plain(i.get("word", "")) not in COLLOQUIAL)
    n += 1 if (c.get("other") or "").strip() else 0
    n += 1 if rep.get("tail_noise") else 0
    n += abs(n_lines - len(c.get("items", [])))
    return n


def liveliness(rep):
    ps = [min(p, 2.5) for p in rep.get("pauses") or [0.8]]  # a lost 20 s silence is not "lively"
    s = statistics.pstdev(ps) if len(ps) > 1 else 0
    return min(statistics.mean(ps), 1.4) + s


def pace_score(cps, target):
    if cps is None:
        return -5
    return -abs(cps - target) / 1.5


def long_pauses(rep):
    return [(k, p) for k, p in enumerate(rep.get("pauses") or []) if p > LONG_PAUSE]


def is_good(rep, n_lines):
    return (bool(rep.get("segs")) and errors(rep, n_lines) == 0 and min(rep.get("pauses") or [9]) >= MIN_PAUSE
            and not long_pauses(rep))


def rank(rep, n_lines, target=DEFAULTS["pace"]):
    """Smaller is better: words first, then no silence over LONG_PAUSE, no pause under MIN_PAUSE, then pace nearest the
    job's, then lively pauses."""
    short = 1 if min(rep.get("pauses") or [9]) < MIN_PAUSE else 0
    return (0 if rep.get("segs") else 1, errors(rep, n_lines), len(long_pauses(rep)), short,
            -(pace_score(rep.get("cps"), target) + 0.5 * liveliness(rep)))


def problems(rep, n_lines):
    out = []
    if not rep.get("segs"):
        out.append(f"lines not found ({rep.get('seg_note')})")
    if rep.get("check") is None:
        out.append("not checked" + (f": {rep['check_error']}" if rep.get("check_error") else ""))
    else:
        c = rep["check"]
        for it in c.get("items", []):
            for i in it.get("issues", []):
                if i.get("type") in WRONG and plain(i.get("word", "")) not in COLLOQUIAL:
                    out.append(f"line {it.get('n')}: {i.get('type')} {i.get('word', '')}".strip())
        if (c.get("other") or "").strip():
            out.append("extra speech")
        if len(c.get("items", [])) != n_lines:
            out.append(f"{len(c.get('items', []))} of {n_lines} lines heard")
    if rep.get("tail_noise"):
        out.append(rep["tail_noise"])
    ps = rep.get("pauses") or []
    if ps and min(ps) < MIN_PAUSE:
        out.append(f"pause {min(ps)} s")
    for k, p in long_pauses(rep):
        out.append(f"long pause {p} s after line {k + 1}")
    return out


# ---------------------------------------------------------------- loudness + export
def lufs(pcm, work):
    raw = os.path.join(work, f"lufs-{threading.get_ident()}.raw")
    open(raw, "wb").write(struct.pack(f"<{len(pcm)}h", *pcm))
    log = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-f", "s16le", "-ar", str(SR), "-ac", "1", "-i", raw, "-af",
                          "ebur128=peak=true", "-f", "null", "-"], capture_output=True, text=True).stderr
    os.remove(raw)
    return float(re.findall(r"I:\s+(-?[\d.]+) LUFS", log)[-1]), float(re.findall(r"Peak:\s+(-?[\d.]+) dBFS", log)[-1])


def encode(pcm, mp3, work, target=-16.0):
    raw = mp3 + ".raw"
    open(raw, "wb").write(struct.pack(f"<{len(pcm)}h", *pcm))
    i, peak = lufs(pcm, work)
    gain, got = target - i, i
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
    dec = subprocess.run(["ffmpeg", "-v", "error", "-i", mp3, "-f", "s16le", "-ac", "1", "-ar", str(SR), "-"],
                         capture_output=True, check=True).stdout
    return got, len(dec) / 2 / SR


def take_pcm(wav, rep, pad=0.05):
    """The take from just before its first voice to just after its last. Nothing inside is touched, except a silence
    between lines longer than LONG_PAUSE: cut in its middle down to LONG_KEEP. Returns (pcm, line times in that pcm,
    [(line index before the silence, its old length)])."""
    x = read_wav(wav)
    segs = rep["segs"]
    s, e = max(0, int((segs[0][0] - pad) * SR)), min(len(x), int((segs[-1][1] + pad) * SR))
    y, t0 = x[s:e], s / SR
    local = [[a - t0, b - t0] for a, b in segs]
    cuts = []
    for k in reversed(range(len(local) - 1)):
        g0, g1 = local[k][1], local[k + 1][0]
        if g1 - g0 > LONG_PAUSE:
            c0, c1 = int((g0 + LONG_KEEP / 2) * SR), int((g1 - LONG_KEEP / 2) * SR)
            y = y[:c0] + y[c1:]
            d = (c1 - c0) / SR
            for j in range(k + 1, len(local)):
                local[j] = [local[j][0] - d, local[j][1] - d]
            cuts.append((k, round(g1 - g0, 2)))
    return y, [[round(a, 3), round(b, 3)] for a, b in local], sorted(cuts)


# ---------------------------------------------------------------- the run
class Send:
    def __init__(self, rid, take, hedge, give_up):
        self.id, self.take = rid, take
        self.start = time.time()
        self.hedge_at, self.give_up_at = self.start + hedge, self.start + give_up
        self.done = self.abandoned = self.hedged = False


class Take:
    def __init__(self, part, letter, nudge=None):
        self.part, self.letter, self.nudge = part, letter, nudge
        self.name = f"{part.id}{letter}"
        self.sends = []
        self.state = "new"  # new, sent, again, checking, done, failed, dropped
        self.rep = None
        self.notes = []

    @property
    def wav(self):
        return os.path.join(self.part.dir, f"{self.letter}.wav")

    @property
    def info(self):
        return os.path.join(self.part.dir, f"{self.letter}.json")

    def live(self):
        return [s for s in self.sends if not s.done and not s.abandoned]


class Part:
    def __init__(self, job, p, work):
        self.id, self.p = p["id"], p
        self.key = part_key(job, p)
        self.dir = os.path.join(work, "takes", f"{self.id}-{self.key}")
        self.n_chars = sum(chars(l["text"]) for l in p["lines"])
        self.exp = expected(p["lines"])
        self.takes = []
        self.first_send = None
        self.good_at = None
        self.warnings = []
        self.nudge_blocked = False
        self.pace = job.get("pace", DEFAULTS["pace"])

    def good(self):
        return [t for t in self.takes if t.state == "done" and t.rep and is_good(t.rep, len(self.p["lines"]))]

    def usable(self):
        return [t for t in self.takes if t.state == "done" and t.rep and t.rep.get("segs")]

    def active(self):
        return [t for t in self.takes if t.state in ("new", "sent", "again", "checking")]

    def wants_nudge(self):
        """"faster"/"slower" when every good take is more than PACE_BAND off the job's pace, nothing is on its way and no
        nudged take was asked yet; else None."""
        g = self.good()
        if not g or self.active() or self.nudge_blocked or any(t.nudge for t in self.takes):
            return None
        cps = [t.rep.get("cps") or 0 for t in g]
        if all(c > self.pace + PACE_BAND for c in cps):
            return "slower"
        if all(c < self.pace - PACE_BAND for c in cps):
            return "faster"
        return None

    def satisfied(self):
        return bool(self.good()) and not self.wants_nudge() and not any(t.nudge for t in self.active())


class Run:
    def __init__(self, job, log=None):
        self.job, self.h = job, job_hash(job)
        self.work = job_dir(job["name"])
        os.makedirs(self.work, exist_ok=True)
        self.key = read_key()
        self.usage = Usage(job["name"], self.h)
        self.cap = budget(job)
        self.events = queue.Queue()
        self.parts = [Part(job, p, self.work) for p in job["parts"]]
        self.started = time.time()
        self.state, self.message = "running", ""
        self.stop_reason = None
        self.pause_until = 0.0
        self.n429 = 0
        self.cap_tokens = True
        self.counter = {"tts": 0, "check": 0, "hung": 0, "saved_by_hedge": 0, "thrown_away": 0}
        self.status_prev = None
        self.grace_until = None
        self.result = None
        self.log_f = log
        self.pool = cf.ThreadPoolExecutor(int(os.environ.get("VOICE_ANALYSIS_PARALLEL", "4")))
        self.seq = 0
        self.cap_hit = None

    # -------- helpers
    def log(self, msg):
        line = time.strftime("%H:%M:%S ") + msg
        if self.log_f:
            self.log_f.write(line + "\n"); self.log_f.flush()

    def rid(self):
        self.seq += 1
        return f"{self.job['name']}-{int(self.started)}-{self.seq}"

    # -------- restart: takes on disk
    def load_disk(self):
        for part in self.parts:
            os.makedirs(part.dir, exist_ok=True)
            letters = sorted({f[0] for f in os.listdir(part.dir) if re.fullmatch(r"[a-z]\.wav", f)})
            for l in letters:
                nudge = next((n for n in ("faster", "slower") if os.path.exists(os.path.join(part.dir, f"{l}.{n}"))), None)
                if not nudge and os.path.exists(os.path.join(part.dir, f"{l}.slow")):
                    nudge = "slower"
                t = Take(part, l, nudge)
                part.takes.append(t)
                if os.path.exists(t.info):
                    t.rep = json.load(open(t.info)); t.state = "done"
                else:
                    t.state = "checking"
                    self.pool.submit(self.analyze, t)
            if not part.good():
                have = len(part.takes)
                for l in "abcdefgh"[have:self.job["takes"]]:
                    part.takes.append(Take(part, l))
            if part.takes and all(t.state == "done" for t in part.takes):
                self.log(f"{part.id}: {len(part.takes)} takes from disk")

    # -------- sending
    def in_flight(self):
        return sum(len(t.live()) for p in self.parts for t in p.takes)

    def send(self, take, hedge=False):
        part = take.part
        if take.state == "new":
            take.state = "sent"
        hedge_s = hedge_time(self.job["model"], part.n_chars)
        rid = self.rid()
        why = self.usage.send("tts", self.job["model"], rid, part.id, take.name, part.n_chars, self.cap)
        if why:
            return why
        s = Send(rid, take, hedge_s, 3 * hedge_s)
        take.sends.append(s)
        if hedge:
            take.state = "again"
        part.first_send = part.first_send or s.start
        self.counter["tts"] += 1
        self.log(f"{take.name}: send {len(take.sends)}{' (beside a slow one)' if hedge else ''}, hedge {hedge_s:.0f}s")
        body = tts_body(self.job, part.p, self.cap_tokens, take.nudge)
        threading.Thread(target=self._tts_thread, args=(s, body, 3 * hedge_s + 5), daemon=True).start()
        return None

    def _tts_thread(self, s, body, timeout):
        t0 = time.time()
        try:
            res = post(self.key, self.job["model"], body, timeout)
            out = ("ok", res)
        except urllib.error.HTTPError as e:
            out = ("429" if e.code == 429 else f"http{e.code}", http_detail(e))
        except Exception as e:
            out = ("timeout" if "timed out" in str(e) or isinstance(e, TimeoutError) else "error", type(e).__name__)
        self.events.put(("tts", s, out, time.time() - t0))

    def on_tts(self, s, out, secs):
        take, part = s.take, s.take.part
        kind, data = out
        s.done = True
        usage = None
        result, audio = kind, None
        if kind == "ok":
            try:
                usage = data.get("usageMetadata")
                cand = (data.get("candidates") or [{}])[0]
                parts = (cand.get("content") or {}).get("parts") or []
                inline = next((p["inlineData"] for p in parts if "inlineData" in p), None)
                if not inline or not inline.get("data"):
                    result = "empty"
                else:
                    pcm, rate = pcm_from_response(base64.b64decode(inline["data"]), inline.get("mimeType", ""))
                    dur = len(pcm) / 2 / rate
                    if rate != SR:
                        result = f"rate {rate}"
                    elif cand.get("finishReason") == "MAX_TOKENS" or dur > 2.5 * part.exp:
                        result = f"runaway {dur:.0f}s"
                    elif dur < 0.5 * part.exp:
                        result = f"short {dur:.1f}s"
                    else:
                        audio = (pcm, dur)
                        result = "ok"
            except Exception as e:
                result = f"bad answer {type(e).__name__}"
        self.usage.done(s.id, "tts", secs, result if result in ("ok", "empty", "429", "timeout") or result.startswith("http")
                        else result.split(" ")[0], usage, {"late": s.abandoned} if s.abandoned else None)
        if kind == "http400" and self.cap_tokens and "token" in str(data).lower():
            self.cap_tokens = False  # the model refused maxOutputTokens: send without it from now on
            self.log("model refused maxOutputTokens; sending without it")
        if kind == "429":
            self.n429 += 1
            if self.n429 > len(WAIT_429):
                self.stop_reason = (f"Gemini kept answering 429 (rate limit or quota) after {len(WAIT_429)} waits; "
                                    f"{data}. Run the job again later: the takes already recorded are kept.")
            else:
                w = WAIT_429[self.n429 - 1]
                self.pause_until = max(self.pause_until, time.time() + w)
                self.log(f"429 from Gemini, waiting {w:.0f}s")
            take.sends.remove(s)  # a 429 does not use up one of the take's 5 sends
            if take.state == "again" and not take.live():
                take.state = "sent"
            return
        if kind in ("http401", "http403"):
            self.stop_reason = f"Gemini refused the key ({data}). Fix {os.environ.get('GEMINI_KEY_FILE') or os.path.join(HOME, 'gemini.key')}."
            return
        if result == "ok":
            self.n429 = 0
        if take.state not in ("sent", "again"):
            self.log(f"{take.name}: late answer ({result}, {secs:.0f}s) ignored")
            return
        if result != "ok":
            self.counter["thrown_away"] += 1
            take.notes.append(f"send {take.sends.index(s) + 1}: {result if kind == 'ok' else kind}")
            self.log(f"{take.name}: send {take.sends.index(s) + 1} {result} ({data if kind != 'ok' else ''}) after {secs:.0f}s")
            return
        if len(take.sends) > 1 and take.sends.index(s) > 0 and any(x.abandoned or not x.done for x in take.sends[:take.sends.index(s)]):
            self.counter["saved_by_hedge"] += 1
        for other in take.live():  # the first good answer wins
            other.abandoned = True
        pcm, dur = audio
        write_wav(take.wav, pcm)
        take.state = "checking"
        take.notes.append(f"recorded in {secs:.0f}s on send {take.sends.index(s) + 1}")
        self.log(f"{take.name}: {dur:.1f}s of audio in {secs:.0f}s (send {take.sends.index(s) + 1})")
        self.pool.submit(self.analyze, take)

    # -------- analysis (worker threads)
    def check(self, take):
        part = take.part
        lines = part.p["lines"]
        items = "\n".join(f"{i + 1}. {l['text']}" for i, l in enumerate(lines))
        say = f" Expected pronunciations: {self.job['say']}." if self.job["say"].strip() else ""
        p = CHECK.format(what="lesson" if self.job["style"] == "lesson" else "story", n=len(lines), items=items, say=say)
        data = base64.b64encode(open(take.wav, "rb").read()).decode()
        body = {"contents": [{"parts": [{"inlineData": {"mimeType": "audio/wav", "data": data}}, {"text": p}]}],
                "generationConfig": {"responseMimeType": "application/json", "responseSchema": CHECK_SCHEMA, "temperature": 0}}
        last = ""
        for attempt in range(4):
            rid = self.rid()
            self.usage.send("check", CHECK_MODEL, rid, part.id, take.name, part.n_chars, self.cap)
            self.counter["check"] += 1
            t0 = time.time()
            try:
                res = post(self.key, CHECK_MODEL, body, 120)
                self.usage.done(rid, "check", time.time() - t0, "ok", res.get("usageMetadata"))
                return json.loads(res["candidates"][0]["content"]["parts"][0]["text"]), ""
            except urllib.error.HTTPError as e:
                last = http_detail(e)
                self.usage.done(rid, "check", time.time() - t0, f"http{e.code}")
                time.sleep(min(60, 10 * (attempt + 1)) if e.code == 429 else 3)
            except Exception as e:
                last = type(e).__name__
                self.usage.done(rid, "check", time.time() - t0, "error")
                time.sleep(2)
        return None, last

    def analyze(self, take):
        try:
            lines = take.part.p["lines"]
            with cf.ThreadPoolExecutor(1) as ex:
                fut = ex.submit(self.check, take)
                try:
                    words = whisper_words(take.wav)
                    wnote = ""
                except Exception as e:
                    words, wnote = [], f"whisper failed ({type(e).__name__})"
                rep = measure(lines, take.wav, words)
                rep["tail_noise"] = tail_static(take.wav)
                rep["check"], err = fut.result()
            if err:
                rep["check_error"] = err
            if wnote:
                rep["whisper"] = wnote
            with wave.open(take.wav) as w:
                rep["dur"] = round(w.getnframes() / SR, 2)
            rep["take"] = take.name
            if take.nudge:
                rep["nudge"] = take.nudge
            json.dump(rep, open(take.info + ".tmp", "w"), ensure_ascii=False, indent=1)
            os.replace(take.info + ".tmp", take.info)
            self.events.put(("checked", take, rep))
        except Exception as e:
            self.events.put(("checked", take, {"segs": None, "seg_note": f"analysis failed: {type(e).__name__}: {e}"[:200],
                                               "check": None, "take": take.name}))

    def on_checked(self, take, rep):
        take.rep = rep
        take.state = "done"
        part = take.part
        n = len(part.p["lines"])
        good = is_good(rep, n)
        self.log(f"{take.name}: {'good' if good else 'not good'}; cps {rep.get('cps')} pauses {rep.get('pauses')} "
                 f"{'; '.join(problems(rep, n))}")
        if good and part.good_at is None:
            part.good_at = time.time()

    # -------- scheduling
    def tick(self):
        now = time.time()
        if self.stop_reason:
            return
        for part in self.parts:
            for t in part.takes:
                for s in t.live():
                    if now > s.give_up_at:
                        s.abandoned = True
                        self.counter["hung"] += 1
                        t.notes.append(f"send {t.sends.index(s) + 1}: no answer in {now - s.start:.0f}s, given up")
                        self.usage.done(s.id, "tts", now - s.start, "hung")
                        self.log(f"{t.name}: send {t.sends.index(s) + 1} given up after {now - s.start:.0f}s")
        if now < self.pause_until:
            return
        settled = self.settled()
        # first sends and resends, then hedges
        for hedge_pass in (False, True):
            for part in self.parts:
                if part.satisfied() or settled:
                    for t in part.takes:
                        if t.state in ("new",) or (t.state in ("sent", "again") and not t.live()):
                            t.state = "dropped"
                    continue
                for t in part.takes:
                    if t.state not in ("new", "sent", "again"):
                        continue
                    live = t.live()
                    if self.in_flight() >= INFLIGHT:
                        return
                    if not hedge_pass and not live:
                        if len(t.sends) >= MAX_SENDS:
                            t.state = "failed"; t.notes.append(f"{MAX_SENDS} sends without a usable answer")
                            continue
                        why = self.send(t)
                        if why:
                            return self._cap(why)
                    elif hedge_pass and len(live) == 1 and not live[0].hedged and now > live[0].hedge_at and len(t.sends) < MAX_SENDS:
                        live[0].hedged = True
                        why = self.send(t, hedge=True)
                        if why:
                            return self._cap(why)
            # a part whose every take came back wrong gets another take
            if not hedge_pass:
                for part in self.parts:
                    if part.active() or self.cap_hit:
                        continue
                    extra = len(part.takes) - self.job["takes"]
                    room = extra < MAX_EXTRA_TAKES and len(part.takes) < 8
                    if not part.good():
                        if room:
                            t = Take(part, "abcdefgh"[len(part.takes)])
                            part.takes.append(t)
                            self.log(f"{part.id}: no good take yet, recording {t.name}")
                    elif part.wants_nudge():
                        nudge = part.wants_nudge()
                        if not room:
                            part.nudge_blocked = True
                            continue
                        t = Take(part, "abcdefgh"[len(part.takes)], nudge)
                        open(os.path.join(part.dir, f"{t.letter}.{nudge}"), "w").close()
                        part.takes.append(t)
                        self.log(f"{part.id}: every good take more than {PACE_BAND} off pace {part.pace}, recording {t.name} "
                                 f"asked to tell it a little {nudge}")

    def _cap(self, why):
        self.log(why)
        self.cap_hit = why
        for part in self.parts:
            for t in part.takes:
                if t.state == "new" or (t.state in ("sent", "again") and not t.live()):
                    t.state = "failed"; t.notes.append(why)

    def settled(self):
        """Every part has a good take, or nothing more can be done for it."""
        for part in self.parts:
            if part.satisfied():
                continue
            if part.active():
                return False
            room = len(part.takes) - self.job["takes"] < MAX_EXTRA_TAKES and len(part.takes) < 8 and not self.cap_hit
            if room and (not part.good() or part.wants_nudge()):
                return False
        return True

    def finished(self):
        if self.stop_reason:
            return True
        if not self.settled():
            return False
        if not any(p.active() for p in self.parts):
            return True
        if self.grace_until is None:
            self.grace_until = time.time() + GRACE
            self.log(f"every part settled; waiting up to {GRACE:.0f}s for takes still on their way")
        return time.time() >= self.grace_until

    # -------- status
    def part_state(self, part):
        if part.good() and not any(t.nudge for t in part.active()):
            return "good"
        if any(t.state == "checking" for t in part.takes):
            return "checking"
        if any(t.state == "again" or (t.state == "sent" and len(t.sends) > 1) for t in part.takes):
            return "again"
        if part.active():
            return "sent"
        return "failed"

    def part_view(self, part):
        n = len(part.p["lines"])
        best = min(part.usable(), key=lambda t: rank(t.rep, n, part.pace), default=None)
        v = {"id": part.id, "state": self.part_state(part), "lines": n,
             "attempts": sum(len(t.sends) for t in part.takes), "takes": len(part.takes),
             "seconds": round((part.good_at or time.time()) - part.first_send) if part.first_send and part.good_at else None}
        if best:
            v.update({"best": best.name, "pace": best.rep.get("cps"), "pauses": best.rep.get("pauses")})
            pr = problems(best.rep, n)
            if pr:
                v["warnings"] = pr
        notes = [f"{t.name}: {x}" for t in part.takes for x in t.notes if "given up" in x or "runaway" in x or "empty" in x
                 or "short" in x or "http" in x or "sends without" in x or "cap" in x]
        if notes:
            v["events"] = notes[-6:]
        return v

    def write_status(self, force=False):
        st = {"name": self.job["name"], "hash": self.h, "state": self.state, "message": self.message, "pid": os.getpid(),
              "started": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(self.started)), "started_ts": self.started,
              "requests": {"tts": self.counter["tts"], "check": self.counter["check"], "budget": self.cap},
              "hung": self.counter["hung"], "saved_by_hedge": self.counter["saved_by_hedge"],
              "thrown_away": self.counter["thrown_away"],
              "parts": [self.part_view(p) for p in self.parts]}
        if self.result:
            st.update(self.result)
        if st != self.status_prev or force:
            self.status_prev = st
            write_json(os.path.join(self.work, "status.json"), {**st, "updated": time.strftime("%Y-%m-%d %H:%M:%S")})

    # -------- main
    def run(self):
        self.load_disk()
        self.write_status(True)
        while True:
            try:
                ev = self.events.get(timeout=0.25)
                if ev[0] == "tts":
                    self.on_tts(ev[1], ev[2], ev[3])
                elif ev[0] == "checked":
                    self.on_checked(ev[1], ev[2])
                while True:
                    ev = self.events.get_nowait()
                    if ev[0] == "tts":
                        self.on_tts(ev[1], ev[2], ev[3])
                    elif ev[0] == "checked":
                        self.on_checked(ev[1], ev[2])
            except queue.Empty:
                pass
            self.tick()
            self.write_status()
            if self.finished():
                break
        for part in self.parts:
            for t in part.takes:
                if t.state in ("new", "sent", "again", "checking"):
                    t.state = "dropped"
        self.pool.shutdown(wait=False, cancel_futures=True)
        if self.stop_reason and not any(p.usable() for p in self.parts):
            self.state, self.message = "stopped", self.stop_reason
            self.write_status(True)
            return 2
        self.state = "building"
        self.write_status()
        self.result = build(self)
        missing = self.result.get("missing") or []
        self.message = (self.stop_reason + " " if self.stop_reason else "") + (
            f"missing: {', '.join(missing)}" if missing else "")
        self.message = self.message.strip()
        if PUBLISH:
            self.state = "publishing"
            self.write_status()
            try:
                self.result["publish"] = publish(self.job["name"], os.path.join(self.work, "out"), self.result)
            except Exception as e:
                self.result["publish"] = {"error": str(e)[-400:]}
                self.log(f"publish failed: {e}")
        self.result["elapsed"] = round(time.time() - self.started)
        self.state = "stopped" if self.stop_reason else "done"
        self.write_status(True)
        return 0


def write_json(path, d):
    tmp = path + f".tmp{os.getpid()}"
    with open(tmp, "w") as f:
        json.dump(d, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def build(run):
    out = os.path.join(run.work, "out")
    shutil.rmtree(out, ignore_errors=True)
    os.makedirs(os.path.join(out, "other"))
    name = run.job["name"]
    pieces, missing, chosen = [], [], {}
    for part in run.parts:
        n = len(part.p["lines"])
        cands = part.usable()
        if not cands:
            missing.append(part.id)
            continue
        best = min(cands, key=lambda t: rank(t.rep, n, part.pace))
        chosen[part.id] = best
        x, local, cuts = take_pcm(best.wav, best.rep)
        pieces.append((part, best, x, (local, cuts)))
    pcm, t, takes = [], {}, {}
    if pieces:
        gains = [-16.0 - lufs(x, run.work)[0] for _, _, x, _ in pieces]
        med = statistics.median(gains)
        for k, ((part, best, x, lead), g) in enumerate(zip(pieces, gains)):
            g = max(med - 3, min(med + 3, g))  # parts to the same loudness, within 3 dB (a soft part stays a bit softer)
            f = 10 ** (g / 20)
            y = [max(-32768, min(32767, int(round(v * f)))) for v in x]
            if k:
                pcm += [0] * int(TAKE_GAP * SR)
            local, cuts = lead
            off = len(pcm) / SR
            for l, (s, e) in zip(part.p["lines"], local):
                t[l["id"]] = [round(off + s, 3), round(off + e, 3)]
            others = [o for o in part.usable() if o is not best]
            n = len(part.p["lines"])
            takes[part.id] = {"take": best.name, "start": round(off + local[0][0], 3),
                              "end": round(off + local[-1][1], 3), "ids": [l["id"] for l in part.p["lines"]],
                              "pauses": [round(local[k + 1][0] - local[k][1], 2) for k in range(len(local) - 1)],
                              "cps": best.rep["cps"], "other": [f"other/{o.name}.mp3" for o in others]}
            if best.nudge:
                takes[part.id]["nudge"] = best.nudge
            pr = [p for p in problems(best.rep, n) if not p.startswith("long pause")]
            pr += [f"silence of {g} s after line {k + 1} shortened to {LONG_KEEP} s" for k, g in cuts]
            if pr:
                takes[part.id]["warnings"] = pr
            pcm += y
            for o in others:
                ox, _, _ = take_pcm(o.wav, o.rep)
                encode(ox, os.path.join(out, "other", f"{o.name}.mp3"), run.work)
        got, dur = encode(pcm, os.path.join(out, f"{name}.mp3"), run.work)
    else:
        got, dur = None, 0.0
    meta = {"dur": round(dur, 3), "t": t, "takes": takes}
    if missing:
        meta["missing"] = missing
    write_json(os.path.join(out, f"{name}.json"), meta)
    run.log(f"built {name}: {len(t)} lines, {dur:.1f}s, {got} LUFS, missing {missing}")
    return {"files": {"dir": out, "mp3": os.path.join(out, f"{name}.mp3") if pieces else None,
                      "json": os.path.join(out, f"{name}.json")},
            "dur": round(dur, 1), "missing": missing}


# ---------------------------------------------------------------- publish to the branch `voice`
BRANCH = "voice"


def git(args, cwd, check=True):
    r = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, timeout=180,
                       env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    if check and r.returncode:
        raise RuntimeError(f"git {args[0]} failed: {(r.stderr or r.stdout).strip()[-300:]}")
    return r


def repo_url():
    if os.environ.get("VOICE_REPO_URL"):
        return os.environ["VOICE_REPO_URL"]
    return git(["remote", "get-url", "origin"], TOOLS).stdout.strip()


def publish(name, outdir, result):
    """Commit voice/<name>/ (mp3, json, other/) to the branch `voice` and push it, from a small clone of its own
    ($VOICE_HOME/publish, never a working copy). The branch holds only recordings (started from an empty tree).
    Two jobs at once: a file lock for the clone, and on a rejected push fetch + reset + commit again."""
    clone = os.path.join(HOME, "publish")
    os.makedirs(HOME, exist_ok=True)
    with open(clone + ".lock", "a") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        if not os.path.isdir(os.path.join(clone, ".git")):
            shutil.rmtree(clone, ignore_errors=True)
            git(["init", "-q", clone], HOME)
            git(["remote", "add", "origin", repo_url()], clone)
            for k in ("user.name", "user.email"):
                v = git(["config", k], TOOLS, check=False).stdout.strip()
                if v:
                    git(["config", k, v], clone)
        last = ""
        for attempt in range(6):
            f = git(["fetch", "-q", "--depth", "1", "origin", f"+refs/heads/{BRANCH}:refs/remotes/origin/{BRANCH}"], clone, check=False)
            if f.returncode == 0:
                git(["checkout", "-q", "-B", BRANCH, f"origin/{BRANCH}"], clone)
                git(["reset", "-q", "--hard", f"origin/{BRANCH}"], clone)
            elif "couldn't find remote ref" in (f.stderr + f.stdout).lower() or "not found" in (f.stderr + f.stdout).lower():
                git(["checkout", "-q", "--orphan", BRANCH], clone, check=False)
                git(["rm", "-rfq", "--cached", "."], clone, check=False)
                for e in os.listdir(clone):
                    if e != ".git":
                        p = os.path.join(clone, e)
                        shutil.rmtree(p) if os.path.isdir(p) else os.remove(p)
            else:
                raise RuntimeError(f"git fetch failed: {f.stderr.strip()[-300:]}")
            dest = os.path.join(clone, "voice", name)
            shutil.rmtree(dest, ignore_errors=True)
            shutil.copytree(outdir, dest)
            git(["add", "-A", os.path.join("voice", name)], clone)
            if git(["diff", "--cached", "--quiet"], clone, check=False).returncode == 0 and f.returncode == 0:
                head = git(["rev-parse", "HEAD"], clone).stdout.strip()
                return {"branch": BRANCH, "commit": head, "path": f"voice/{name}", "unchanged": True}
            miss = result.get("missing") or []
            msg = f"voice: {name} ({result.get('dur')} s" + (f", missing {', '.join(miss)}" if miss else "") + ")"
            git(["commit", "-q", "-m", msg], clone)
            p = git(["push", "-q", "origin", f"HEAD:refs/heads/{BRANCH}"], clone, check=False)
            if p.returncode == 0:
                head = git(["rev-parse", "HEAD"], clone).stdout.strip()
                return {"branch": BRANCH, "commit": head, "path": f"voice/{name}"}
            last = (p.stderr or p.stdout).strip()[-300:]
            time.sleep(1 + attempt * 2)
        raise RuntimeError(f"push to {BRANCH} failed 6 times: {last}")


# ---------------------------------------------------------------- CLI
def plan(text):
    """What a run of this job would do, without sending anything."""
    job = parse_job(text)
    work = job_dir(job["name"])
    st = read_status(job["name"])
    reuse, record = [], []
    for p in job["parts"]:
        d = os.path.join(work, "takes", f"{p['id']}-{part_key(job, p)}")
        have = [f for f in os.listdir(d) if re.fullmatch(r"[a-z]\.json", f)] if os.path.isdir(d) else []
        (reuse if have else record).append(p["id"])
    same = bool(st) and st.get("hash") == job_hash(job)
    return {"name": job["name"], "hash": job_hash(job), "parts": len(job["parts"]), "takes": job["takes"],
            "record": record, "reuse": reuse, "requests": len(record) * job["takes"], "max_requests": budget(job),
            "same": same, "state": st.get("state") if st else None, "running": running(job["name"])}


def read_status(name):
    try:
        return json.load(open(os.path.join(job_dir(name), "status.json")))
    except (OSError, ValueError):
        return None


def running(name):
    p = os.path.join(job_dir(name), "lock")
    if not os.path.exists(p):
        return False
    with open(p, "a") as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(f, fcntl.LOCK_UN)
            return False
        except OSError:
            return True


def fmt_secs(s):
    s = int(s)
    return f"{s // 60}m{s % 60:02d}s" if s >= 60 else f"{s}s"


def status_text(name):
    st = read_status(name)
    if not st:
        return f"{name}: no such job"
    live = running(name)
    state = st["state"]
    if state in ("running", "building", "publishing") and not live:
        state = "interrupted"
    el = st.get("elapsed") or (time.time() - st.get("started_ts", time.time()))
    r = st.get("requests", {})
    head = (f"{name}: {state}, {fmt_secs(el)}, {r.get('tts', 0)} TTS requests (cap {r.get('budget')}), "
            f"{r.get('check', 0)} checks")
    if st.get("hung") or st.get("saved_by_hedge"):
        head += f"; {st.get('hung', 0)} hung, {st.get('saved_by_hedge', 0)} saved by a second send"
    out = [head]
    if st.get("message"):
        out.append(st["message"])
    for p in st.get("parts", []):
        bits = [f"{p['id']}: {p['state']}"]
        if p.get("best"):
            bits.append(p["best"])
        if p.get("seconds") is not None:
            bits.append(f"{p['seconds']}s")
        bits.append(f"{p['attempts']} sends/{p['takes']} takes")
        if p.get("pace") is not None:
            bits.append(f"pace {p['pace']}/s")
        if p.get("pauses"):
            bits.append("pauses " + " ".join(str(x) for x in p["pauses"]))
        if p.get("warnings"):
            bits.append("⚠ " + "; ".join(p["warnings"][:3]))
        if p.get("events") and p["state"] != "good":
            bits.append("(" + "; ".join(p["events"][-2:]) + ")")
        out.append("  " + ", ".join(bits))
    if st.get("files"):
        f = st["files"]
        out.append(f"files: {f.get('mp3') or 'no mp3 (nothing recorded)'}, {f.get('json')}, other/")
    pub = st.get("publish")
    if pub:
        if pub.get("error"):
            out.append(f"push to branch voice failed: {pub['error']}")
        else:
            out.append(f"branch {pub['branch']}, commit {pub['commit'][:10]}, {pub['path']}/{name}.mp3")
    return "\n".join(out)


def main(argv):
    if len(argv) < 2 or argv[1] not in ("plan", "run", "status"):
        print(__doc__.strip().split("\n\n")[0]); return 64
    cmd = argv[1]
    try:
        if cmd == "plan":
            text = sys.stdin.read() if len(argv) < 3 or argv[2] == "-" else open(argv[2]).read()
            print(json.dumps(plan(text), ensure_ascii=False)); return 0
        if cmd == "status":
            if len(argv) > 3 and argv[3] == "--json":
                print(json.dumps(read_status(argv[2]), ensure_ascii=False))
            else:
                print(status_text(argv[2]))
            return 0
        text = open(argv[2]).read()
        job = parse_job(text)
    except JobError as e:
        print(json.dumps({"error": str(e)}) if cmd == "plan" else f"error: {e}"); return 65
    work = job_dir(job["name"])
    os.makedirs(work, exist_ok=True)
    lock = open(os.path.join(work, "lock"), "a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        lock.close()
        print(f"{job['name']}: already running"); return 75
    try:
        return run_locked(job, work)
    finally:
        lock.close()


def run_locked(job, work):
    st = read_status(job["name"])
    if st and st.get("hash") == job_hash(job) and st.get("state") == "done":
        print(status_text(job["name"])); return 0
    write_json(os.path.join(work, "job.json"), job)
    with open(os.path.join(work, "run.log"), "a") as log:
        try:
            run = Run(job, log)
        except JobError as e:
            write_json(os.path.join(work, "status.json"), {"name": job["name"], "hash": job_hash(job), "state": "stopped",
                                                           "message": str(e), "parts": [], "requests": {}})
            print(f"error: {e}"); return 65

        def on_term(sig, _frame):
            run.state, run.message = "interrupted", f"stopped by signal {sig}; run again to go on"
            run.write_status(True)
            os._exit(143)
        signal.signal(signal.SIGTERM, on_term)
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        run.log(f"run {job['name']} ({job_hash(job)}), {len(job['parts'])} parts x {job['takes']} takes")
        code = run.run()
    print(status_text(job["name"]))
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv))
