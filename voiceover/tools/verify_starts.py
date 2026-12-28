#!/usr/bin/env python3
"""Check sentence start times: cut 1.6 s of audio at the start time, have Gemini transcribe it,
and see whether it begins with the sentence's first word. Usage: verify_starts.py <manifest.json> [ids...]
Prints one line per sentence (ok / MISS + what was heard)."""
import base64, concurrent.futures as cf, json, os, subprocess, sys, tempfile
sys.path.insert(0, os.path.dirname(__file__))
import make


def heard(mp3, t, length=1.6):
    f = tempfile.mktemp(suffix=".wav", dir=make.WORK)
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-ss", f"{t:.2f}", "-t", f"{length:.2f}", "-i", mp3, "-ac", "1", "-ar", "16000", f], check=True)
    body = {"contents": [{"parts": [{"inlineData": {"mimeType": "audio/wav", "data": base64.b64encode(open(f, "rb").read()).decode()}},
                                    {"text": "Transcribe this short Hebrew audio clip verbatim (it may start or end mid-word). Output only the Hebrew words."}]}],
            "generationConfig": {"temperature": 0}}
    os.remove(f)
    return make.post(make.CHECK_MODEL, body)["candidates"][0]["content"]["parts"][0]["text"].strip()


def verify(mp3, sentences):
    out = []
    for s in sentences[1:]:
        h = heard(mp3, s["start"])
        want = make.norm_words(s["text"])[:2]
        got = make.norm_words(h)
        ok = bool(got) and (got[0] == want[0] or (len(got) > 1 and got[:2] == want[:2]))
        out.append((s["start"], ok, " ".join(want), h[:40]))
    return out


if __name__ == "__main__":
    man = json.load(open(sys.argv[1]))["chapters"]
    ids = sys.argv[2:] or list(man)
    with cf.ThreadPoolExecutor(6) as ex:
        res = dict(zip(ids, ex.map(lambda c: verify(os.path.join(make.ROOT, "voiceover", f"{c}.mp3"), man[c]["sentences"]), ids)))
    for c in ids:
        for t, ok, want, h in res[c]:
            print(c, t, "ok" if ok else "MISS", want, "|", h)
