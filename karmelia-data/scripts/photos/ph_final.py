import json, requests, time, os, re, sys
from PIL import Image
sys.path.insert(0, "/tmp/kraw"); from blur import blur
UA = {"User-Agent": "karmelia-data-collector/1.0 (open-data research; python-requests)"}
out = sys.argv[1]; os.makedirs(out, exist_ok=True)
info = json.load(open("ph/cm_all.json.info")); cand = json.load(open("ph/cand.json"))
pick = "c003 c043 c044 c049 c050 c058 c059 c061 c081 c082 c083 c089 c093 c095 c138 c140 c142 c143 c144 c149 c160 c211 c212 c000 c001 c016 c039 c090 c097 c145 c205 c051 c052 c056 c116 c034 c031 c022 c070 c108".split()
BOX = {"c000": [[895,672,975,705]], "c081": [[1215,565,1280,600]], "c145": [[295,750,355,778],[1160,720,1225,750]],
       "c205": [[190,798,250,828],[315,758,360,785],[675,780,725,808]], "c149": [[200,770,285,830],[405,755,470,800],[1080,872,1120,895]],
       "c212": [[0,550,45,600]], "c031": [[1110,668,1195,697]], "c097": [[430,893,480,915],[1015,845,1065,862],[1150,745,1185,790]],
       "c039": [[1245,595,1280,630],[110,460,150,500]], "c090": [[318,740,355,755],[55,720,100,750],[1080,730,1130,755]]}
rows = []
for n, k in enumerate(pick, 1):
    t = cand[int(k[1:])]; v = info[t]; src = f"ph/full/{k}.jpg"
    if not os.path.exists(src):
        r = requests.get(v["thumb"], headers=UA, timeout=60); r.raise_for_status(); open(src, "wb").write(r.content); time.sleep(1)
    im = Image.open(src).convert("RGB")
    if k in BOX: im = blur(im, [tuple(b) for b in BOX[k]], pad=0.15)
    im.thumbnail((1000, 1000), Image.LANCZOS)
    fn = f"commons_{n:02d}.jpg"; im.save(f"{out}/{fn}", quality=85, optimize=True)
    author = re.sub(r"\b([\w.+-]+)@[\w.-]+\b", r"\1 (Wikimedia Commons user)", v.get("artist") or "").strip()
    lic = v.get("licence"); lu = v.get("licence_url") or ("https://creativecommons.org/publicdomain/mark/1.0/" if lic == "Public domain" else None)
    rows.append({"file": fn, "lat": v.get("lat"), "lon": v.get("lon"), "compass": None, "author": author, "licence": lic, "licence_url": lu,
                 "page": v.get("page"), "title": t[5:], "date_taken": (v.get("date") or None), "source": "Wikimedia Commons",
                 "blurred": "plates/faces blurred by hand" if k in BOX else None, "width": im.width, "height": im.height})
json.dump(rows, open(f"{out}/photos.json", "w"), ensure_ascii=False, indent=1)
print(len(rows)); print(sorted(set(r["author"] for r in rows)))
