#!/usr/bin/env python3
"""Cheap-mode film chapters: make.py's take + checks + export, one take per call, with a hard request cap and a
usage log. A 429 stops at once (no retry). The model is VO_TTS_MODEL (set before make is imported).

Usage: film_cheap.py <log.jsonl> <cap> <ids...> [--take N]   (--take 2 = a second take, kept in its own work folder)
"""
import json, os, sys, threading, time, urllib.request
sys.path.insert(0, os.path.dirname(__file__))
os.environ.setdefault("VO_STYLE_EXTRA", "Tone: a bit more playful, full of wonder.\n")
import make  # noqa: E402

LOG, CAP = sys.argv[1], int(sys.argv[2])
args = [a for a in sys.argv[3:]]
TAKE = int(args[args.index("--take") + 1]) if "--take" in args else 1
IDS = [a for i, a in enumerate(args) if not a.startswith("--") and (i == 0 or args[i - 1] != "--take")]
LOCK = threading.Lock()


class Stop(BaseException):
    pass


def count(kind):
    return sum(1 for l in open(LOG) if json.loads(l)["kind"] == kind) if os.path.exists(LOG) else 0


def post(model, body, timeout=180):
    kind = "tts" if "tts" in model else "check"
    with LOCK:
        if count(kind) >= CAP:
            raise Stop(f"{kind} cap {CAP} reached")
        rec = {"kind": kind, "model": model, "time": time.strftime("%H:%M:%S")}
    req = urllib.request.Request(make.API + model + ":generateContent", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", "x-goog-api-key": make.KEY})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            res = json.load(r)
        rec["usage"] = res.get("usageMetadata")
    except urllib.error.HTTPError as e:
        rec["error"] = f"HTTP {e.code}: {e.read().decode(errors='replace')[:200]}"
    except Exception as e:
        rec["error"] = repr(e)[:200]
    with LOCK:
        open(LOG, "a").write(json.dumps(rec) + "\n")
    if "error" in rec:
        if "HTTP 429" in rec["error"]:
            raise Stop(f"429 from {model}")
        raise RuntimeError(rec["error"])
    return res


make.post = post
if TAKE > 1:
    make.WORK = os.path.join(make.WORK, f"take{TAKE}")
os.makedirs(make.OUT_DIR, exist_ok=True)
failed = []
for cid in IDS:  # one at a time: a 429 on the first stops everything
    try:
        _, best = make.one(cid, "Sulafat", make.OUT_DIR, 1)
        print(f"DONE {cid}: pass={best['pass']} ratio={best['word_ratio']} cps={best['cps']} dur={best['raw_duration']} "
              f"issues={[(i['type'], i.get('word', ''), i['detail']) for i in best['issues']]} diff={best['word_diff']}", flush=True)
    except Stop as e:
        sys.exit(f"STOP: {e}")
    except Exception as e:
        print(f"FAIL {cid}: {e}", flush=True); failed.append(cid)
print("failed:", failed)
