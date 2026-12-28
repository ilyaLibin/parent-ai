#!/usr/bin/env python3
"""For script sets where every word counts: make a take (make.py, with its checks), then the second-opinion review
(review.py); repeat up to N rounds per clip until the review finds nothing, else keep the round with the fewest problems.
Usage: VO_SET=<set> rounds.py [ids...] [--rounds 4] [--jobs 3]. Extra env (pace, style) is passed to make.py."""
import argparse, concurrent.futures as cf, json, os, shutil, subprocess, sys
sys.path.insert(0, os.path.dirname(__file__))
import make
import review


def problems(r):
    return [f"{w['word']}→{w['heard']}" for w in r["words"] if not w["correct"]] + r["other_problems"] + \
        ([] if r["ending_complete"] else ["ending cut off"])


def run(cid, n):
    rounds = []
    for i in range(1, n + 1):
        tries = TRIES[min(i, len(TRIES)) - 1]
        d = os.path.join(make.WORK, "rounds", f"{cid}-r{i}")
        shutil.rmtree(d, ignore_errors=True); os.makedirs(d)
        p = subprocess.run([sys.executable, os.path.join(os.path.dirname(__file__), "make.py"), cid, "--work", d, "--out", d, "--jobs", "1", "--tries", str(tries)],
                           capture_output=True, text=True)
        mp3 = os.path.join(d, f"{cid}.mp3")
        if not os.path.exists(mp3):
            print(f"{cid} r{i}: make failed {p.stderr[-300:]}", flush=True); continue
        rep = json.load(open(os.path.join(d, "Sulafat", f"{cid}-report.json")))
        rev = review.review_pointed(mp3, cid)[1]
        bad = problems(rev) + ([] if rep["chosen"]["pass"] else
                               [f"check: {i.get('word', '')} {i['detail']}" for i in rep["chosen"]["issues"]])
        json.dump(rev, open(os.path.join(d, "review.json"), "w"), ensure_ascii=False, indent=1)
        score = len(bad) * 2
        rounds.append((score, i, mp3, bad, rep["chosen"]))
        print(f"{cid} r{i}: check={'pass' if rep['chosen']['pass'] else 'FAIL ' + str([x['type'] for x in rep['chosen']['issues']])} "
              f"cps={rep['chosen'].get('cps')} review={bad or 'ok'}", flush=True)
        if score == 0:
            break
    best = min(rounds)
    shutil.copy(best[2], os.path.join(make.OUT_DIR, f"{cid}.mp3"))
    json.dump({"round": best[1], "problems": best[3], "check": best[4], "rounds": [(r[1], r[3]) for r in rounds]},
              open(os.path.join(make.WORK, f"{cid}-final.json"), "w"), ensure_ascii=False, indent=1)
    return cid, best[1], best[3]


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("ids", nargs="*")
    ap.add_argument("--rounds", type=int, default=4)
    ap.add_argument("--jobs", type=int, default=3)
    ap.add_argument("--tries", default="4", help="takes per round, e.g. 2,1 = up to 2 takes in round 1, 1 in round 2")
    a = ap.parse_args()
    TRIES = [int(x) for x in a.tries.split(",")]
    os.makedirs(make.OUT_DIR, exist_ok=True)
    ids = a.ids or list(make.SCRIPT)
    with cf.ThreadPoolExecutor(a.jobs) as ex:
        for cid, rnd, bad in ex.map(lambda c: run(c, a.rounds), ids):
            print(f"FINAL {cid}: round {rnd} {'clean' if not bad else 'KEPT WITH: ' + str(bad)}", flush=True)
