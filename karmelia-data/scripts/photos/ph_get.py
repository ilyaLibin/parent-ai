import json, requests, time, os
UA = {"User-Agent": "karmelia-data-collector/1.0 (open-data research; python-requests)"}
info = json.load(open("ph/cm_all.json.info")); cand = json.load(open("ph/cand.json"))
pick = "c003 c043 c044 c049 c050 c058 c059 c061 c081 c082 c083 c089 c093 c095 c138 c140 c142 c143 c144 c149 c160 c211 c212 c214 c000 c001 c016 c039 c090 c097 c145 c205 c051 c052 c056 c116 c034 c031 c010 c032".split()
out = []
for k in pick:
    t = cand[int(k[1:])]; v = info[t]
    f = f"ph/full/{k}.jpg"
    if not os.path.exists(f):
        for a in range(4):
            r = requests.get(v["thumb"], headers=UA, timeout=60)
            if r.status_code == 200: open(f, "wb").write(r.content); break
            time.sleep(5 * (a + 1))
        time.sleep(0.5)
    out.append({"key": k, "title": t, **{x: v.get(x) for x in ("lat", "lon", "coords", "licence", "licence_url", "artist", "credit", "page", "date", "desc", "w", "h")}})
json.dump(out, open("ph/picked.json", "w"), ensure_ascii=False, indent=1)
for o in out: print(o["key"], o["licence"], o.get("lat"), o.get("lon"), (o["artist"] or "")[:40], o["title"][:60])
