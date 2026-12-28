#!/usr/bin/env python3
"""manifest.json for a script set (VO_SET): duration and verified sentence starts for narration clips; for word lists
the start and end of every word, each checked by listening. Usage: VO_SET=<set> set_manifest.py [ids...]"""
import concurrent.futures as cf, json, os, sys
sys.path.insert(0, os.path.dirname(__file__))
import make
import manifest as M
from verify_starts import heard

SET = make.SET_MOD
PATH = os.path.join(make.OUT_DIR, "manifest.json")


def narration(cid):
    mp3 = os.path.join(make.OUT_DIR, f"{cid}.mp3")
    d, ss = M.dur_of(mp3), SET.sentences(SET.SCRIPT[cid])
    return cid, {"file": f"{cid}.mp3", "kind": "narration", "duration": round(d, 2), "text": SET.tts_text(SET.SCRIPT[cid]),
                 "sentences": [{"start": t, "text": s} for t, s in zip(M.starts(mp3, ss, d), ss)]}


def words(cid):
    mp3 = os.path.join(make.OUT_DIR, f"{cid}.mp3")
    want = SET.word_list(cid)
    segs, why = make.word_segments(mp3, len(want), min_gap=0.4)
    if not segs:
        raise RuntimeError(f"{cid}: {why}")
    out, problems = [], []
    for w, (a, b) in zip(want, segs):
        # listen to the cut-out word (with a little margin) and compare spelling skeletons
        got = make.norm_words(heard(mp3, max(0.0, a - 0.05), b - a + 0.13))
        ok = len(got) == 1 and M.skel(got[0]) == M.skel(make.norm_words(w)[0])
        if not ok:
            problems.append(f"{w}: heard {' '.join(got) or '-'}")
        out.append({"word": w, "start": round(a, 2), "end": round(b, 2)})
    return cid, {"file": f"{cid}.mp3", "kind": "words", "duration": round(M.dur_of(mp3), 2), "text": SET.SCRIPT[cid],
                 "words": out, **({"unverified": problems} if problems else {})}


def main():
    ids = [a for a in sys.argv[1:] if not a.startswith("--")] or [c for c in SET.SCRIPT if os.path.exists(os.path.join(make.OUT_DIR, f"{c}.mp3"))]
    old = json.load(open(PATH)) if os.path.exists(PATH) else {}
    clips = dict(old.get("clips", {}))
    with cf.ThreadPoolExecutor(6) as ex:
        clips.update(dict(ex.map(lambda c: words(c) if c in SET.WORDS else narration(c), ids)))
    for c in ids:  # what the checks still flag on the kept take (rounds.py)
        f = os.path.join(make.WORK, f"{c}-final.json")
        doubts = json.load(open(f))["problems"] if os.path.exists(f) else []
        clips[c].pop("doubtful", None)
        if doubts:
            clips[c]["doubtful"] = doubts
    clips = {k: clips[k] for k in SET.SCRIPT if k in clips}
    man = {"model": make.TTS_MODEL, "voice": "Sulafat", "format": "mp3, mono, 44.1 kHz, 96 kbps, ~-16 LUFS",
           "sentence_starts": "seconds; whisper word times snapped to pauses, then checked by listening (the earliest pause end "
                              "whose next 1.6 s begins with the sentence's first word)",
           "word_times": "seconds; start/end = where the word's sound rises above / falls below -48 dBFS (16 kHz, 10 ms frames); "
                         "each cut-out word was transcribed to check it; leave ~30-60 ms margin when cutting",
           "clips": clips}
    json.dump(man, open(PATH, "w"), ensure_ascii=False, indent=2)
    if M.UNVERIFIED:
        print("UNVERIFIED sentence starts:", M.UNVERIFIED)
    for c in ids:
        x = clips[c]
        print(c, x["duration"], [(s["start"], s["text"][:14]) for s in x.get("sentences", [])] or
              [(w["word"], w["start"], w["end"]) for w in x["words"]], x.get("unverified", ""))


if __name__ == "__main__":
    main()
