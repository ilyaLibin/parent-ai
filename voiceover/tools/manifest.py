#!/usr/bin/env python3
"""voiceover/manifest.json: duration and estimated sentence start times (ffmpeg silencedetect)."""
import json, os, re, subprocess, sys
sys.path.insert(0, os.path.dirname(__file__))
import make
from script import SCRIPT

VOICE = "Sulafat"


def sentences(text):
    return [s for s in re.split(r"(?<=[.!?])\s+", text.strip()) if s]


def silences(mp3):
    log = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", mp3, "-af", "silencedetect=noise=-38dB:d=0.1",
                          "-f", "null", "-"], capture_output=True, text=True).stderr
    st = [float(x) for x in re.findall(r"silence_start: ([\d.]+)", log)]
    en = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", log)]
    return list(zip(st, en))


def whisper_words(mp3):
    """Word start times from local openai-whisper (base model, offline)."""
    out = os.path.join(make.WORK, "whisper")
    js = os.path.join(out, os.path.basename(mp3)[:-4] + ".json")
    if not os.path.exists(js) or os.path.getmtime(js) < os.path.getmtime(mp3):
        subprocess.run(["whisper", mp3, "--model", "base", "--language", "he", "--output_format", "json", "--output_dir", out,
                        "--word_timestamps", "True", "--fp16", "False"], capture_output=True, check=True)
    d = json.load(open(js))
    return [(w["start"], x) for seg in d["segments"] for w in seg["words"] for x in make.norm_words(w["word"])[:1]]


def skel(w):  # spelling key without matres/gutturals, so whisper's misspellings still match
    return "".join(c for c in w if c not in "\u05d0\u05d4\u05d5\u05d9")


def starts(mp3, sents, dur):
    """Whisper's start time of each sentence's first word (aligned by spelling), snapped to the nearest pause end."""
    import difflib
    sil = silences(mp3)
    lead = sil[0][1] if sil and sil[0][0] < 0.01 else 0.0
    ends = [e for st, e in sil if lead + 0.2 < e < dur - 0.3]
    ww = whisper_words(mp3)
    want, firsts = [], []
    for x in sents:
        firsts.append(len(want)); want += make.norm_words(x)
    sm = difflib.SequenceMatcher(a=[skel(w) for w in want], b=[skel(w) for _, w in ww], autojunk=False)
    amap = {}
    for op, a1, a2, b1, b2 in sm.get_opcodes():
        if op in ("equal", "replace"):
            for k in range(min(a2 - a1, b2 - b1)):
                amap[a1 + k] = b1 + k
    out = [round(max(0.0, lead - 0.05), 2)]
    for i, f in enumerate(firsts[1:], 1):
        j = amap.get(f)
        r = ww[j][0] if j is not None else lead + (dur - lead) * f / len(want)
        near = [e for e in ends if abs(e - r) <= 0.5 and e - 0.05 > out[-1] + 0.3]
        t = min(near, key=lambda e: abs(e - r)) - 0.05 if near else max(r, out[-1] + 0.5)
        out.append(round(t, 2))
    return out


def dur_of(mp3):
    return float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", mp3]))


# Usage: manifest.py [ids...] — recompute only these chapters (default: all) and keep the other entries as they are.
path = os.path.join(make.ROOT, "voiceover", "manifest.json")
old = json.load(open(path)) if os.path.exists(path) else {}
ids = sys.argv[1:] or list(SCRIPT)
chapters = dict(old.get("chapters", {}))
for cid in ids:
    text = SCRIPT[cid]
    mp3 = os.path.join(make.ROOT, "voiceover", f"{cid}.mp3")
    d, ss = dur_of(mp3), sentences(text)
    chapters[cid] = {"file": f"{cid}.mp3", "duration": round(d, 2), "text": text,
                     "sentences": [{"start": t, "text": s} for t, s in zip(starts(mp3, ss, d), ss)]}
chapters = {k: chapters[k] for k in SCRIPT if k in chapters}
samples = old.get("samples") or {
    f"c1-{v}": {"file": f"samples/c1-{v}.mp3", "voice": v, "duration": round(dur_of(os.path.join(make.ROOT, "voiceover", "samples", f"c1-{v}.mp3")), 2)}
    for v in ("Puck", "Laomedeia")}
man = {"model": make.TTS_MODEL, "voice": VOICE, "format": "mp3, mono, 44.1 kHz, 96 kbps, ~-16 LUFS",
       "sentence_starts": "seconds, estimated: local whisper word times snapped to pauses from ffmpeg silencedetect (about ±0.3 s)", "chapters": chapters, "samples": samples}
json.dump(man, open(path, "w"), ensure_ascii=False, indent=2)
for cid in ids:
    print(cid, chapters[cid]["duration"], [(x["start"], x["text"][:18]) for x in chapters[cid]["sentences"]])
