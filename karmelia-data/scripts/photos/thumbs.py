import json, requests, time, sys, os, io
from PIL import Image, ImageDraw
UA = {"User-Agent": "karmelia-data-collector/1.0 (open-data research; python-requests)"}
info = json.load(open("ph/cm_all.json.info")); cand = json.load(open("ph/cand.json"))
kv = json.load(open("ph/kv_in.json"))
items = [("c%03d" % i, info[t]["thumb"].replace("/1000px-", "/330px-")) for i, t in enumerate(cand)]
items += [("k%03d" % i, p["imageLthUrl"]) for i, p in enumerate(kv)]
for k, u in items:
    f = f"ph/th/{k}.jpg"
    if os.path.exists(f): continue
    for a in range(4):
        r = requests.get(u, headers=UA, timeout=60)
        if r.status_code == 200: open(f, "wb").write(r.content); break
        time.sleep(5 * (a + 1))
    time.sleep(0.4)
keys = [k for k, _ in items]; W = 220; cols = 8; per = 48
for s in range(0, len(keys), per):
    ks = keys[s:s + per]; sheet = Image.new("RGB", (cols * W, ((len(ks) + cols - 1) // cols) * (W + 14)), "white"); d = ImageDraw.Draw(sheet)
    for i, k in enumerate(ks):
        try: im = Image.open(f"ph/th/{k}.jpg").convert("RGB"); im.thumbnail((W, W))
        except Exception: continue
        x, y = (i % cols) * W, (i // cols) * (W + 14); sheet.paste(im, (x, y + 14)); d.text((x + 2, y + 1), k, fill="red")
    sheet.save(f"ph/sheet_{s // per}.jpg", quality=70)
print(len(items))
