#!/usr/bin/env python3
"""voiceover/manifest.json: duration and estimated sentence start times (ffmpeg silencedetect)."""
import json, os, re, subprocess, sys
sys.path.insert(0, os.path.dirname(__file__))
import make
from script import SCRIPT

VOICE = "Sulafat"


def sentences(text):
    return [s for s in re.split(r"(?<=[.!?])\s+", text.strip()) if s]


def silences(mp3, noise=-38, d=0.1):
    log = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", mp3, "-af", f"silencedetect=noise={noise}dB:d={d}",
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
    pauses = [(e, e - st) for st, e in sil if lead + 0.2 < e < dur - 0.3]
    fine = [e for st, e in silences(mp3, -35, 0.05) if lead + 0.2 < e < dur - 0.3]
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
        # Sentence breaks are pauses: take the pause end near whisper's time, preferring longer pauses
        # (whisper sometimes splits or merges a word, which shifts its time by a word or two).
        near = [(e, ln) for e, ln in pauses if abs(e - r) <= 1.2 and e - 0.05 > out[-1] + 0.3]
        t = max(near, key=lambda p: p[1] - 0.25 * abs(p[0] - r))[0] - 0.05 if near else max(r, out[-1] + 0.5)
        if VERIFY:
            t = verified(mp3, sents[i], t, r, out[-1] + 0.3, fine)
        out.append(round(t, 2))
    return out


VERIFY = "--no-verify" not in sys.argv
UNVERIFIED = []


def verified(mp3, sentence, guess, r, lo, pauses):
    """Listen (Gemini) at each pause end near whisper's time r, earliest first, and take the first one whose
    audio begins with the sentence's first word. Falls back to `guess` (noted in UNVERIFIED)."""
    from verify_starts import heard
    first = [skel(w) for w in make.norm_words(sentence)[:2]]
    cands = sorted({round(e - 0.05, 2) for e in pauses if lo < e - 0.05 and abs(e - r) <= 1.5} | {round(guess, 2)})
    for t in cands:
        got = [skel(w) for w in make.norm_words(heard(mp3, t))]
        if got and (got[0] == first[0] or got[:2] == first[:2]):
            return t
    UNVERIFIED.append((os.path.basename(mp3), sentence[:30], guess))
    return guess


def dur_of(mp3):
    return float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", mp3]))


def main():
    # Usage: manifest.py [ids...] — recompute only these chapters (default: all) and keep the other entries as they are.
    path = os.path.join(make.ROOT, "voiceover", "manifest.json")
    old = json.load(open(path)) if os.path.exists(path) else {}
    ids = [a for a in sys.argv[1:] if not a.startswith("--")] or list(SCRIPT)
    chapters = dict(old.get("chapters", {}))
    def chapter(cid):
        text = SCRIPT[cid]
        mp3 = os.path.join(make.ROOT, "voiceover", f"{cid}.mp3")
        d, ss = dur_of(mp3), sentences(text)
        return cid, {"file": f"{cid}.mp3", "duration": round(d, 2), "text": text,
                     "sentences": [{"start": t, "text": s} for t, s in zip(starts(mp3, ss, d), ss)]}


    import concurrent.futures as cf
    with cf.ThreadPoolExecutor(6) as ex:
        chapters.update(dict(ex.map(chapter, ids)))
    chapters = {k: chapters[k] for k in SCRIPT if k in chapters}
    samples = old.get("samples") or {
        f"c1-{v}": {"file": f"samples/c1-{v}.mp3", "voice": v, "duration": round(dur_of(os.path.join(make.ROOT, "voiceover", "samples", f"c1-{v}.mp3")), 2)}
        for v in ("Puck", "Laomedeia")}
    man = {"model": make.TTS_MODEL, "voice": VOICE, "format": "mp3, mono, 44.1 kHz, 96 kbps, ~-16 LUFS",
           "sentence_starts": old.get("sentence_starts", "seconds"), "chapters": chapters, "samples": samples}
    json.dump(man, open(path, "w"), ensure_ascii=False, indent=2)
    if UNVERIFIED:
        print("UNVERIFIED (no candidate began with the first word):", UNVERIFIED)
    for cid in ids:
        print(cid, chapters[cid]["duration"], [(x["start"], x["text"][:18]) for x in chapters[cid]["sentences"]])


if __name__ == "__main__":
    main()
