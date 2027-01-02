import json, re, sys
d = json.load(open(sys.argv[1]))
BAD = re.compile(r"Wikimania|Interior|Sculpture|memorial|Memorial|Jimmy|people|portrait|Nahal|plants|Shrubs|Leaves|Tree trunks|Demonstrations|Clouds|Sky|Rapaport|Auditorium|Signs|Gonen|Yona Yahav|Shimon Dar|Food|Flowers|animals|Birds|Cats|Dogs|Insects|stones in Israel|Cinematheque", re.I)
GOOD = re.compile(r"HaZevi|Keller|Moshli|Beit Rachel|Balconies|Streets|Windows|Herzliya|Yitzhak Avenue|Guttel|Carmelheim|Sidewalks|Entrances|Details of buildings|Carmeliya|Kababir|Houses|Residential|Apartment|buildings|Facades|Sderot|HaNassi|Reḥov|Street|Avenue|Gates|Doors|Outside stairs|Railings|Beit Hecht|Beit Mainz|Hunters|Hecht House|Castle", re.I)
rows = []
for t, v in d.items():
    if not v.get("thumb") or v.get("mime") not in ("image/jpeg", "image/png"): continue
    cats = " ".join(v["cats"]) + " " + t
    if BAD.search(cats): continue
    s = len(GOOD.findall(cats))
    if re.search(r"רחוב|שדרות|בית|בניין|מלון|house|building|street", t, re.I): s += 1
    if s: rows.append((s, t))
rows.sort(reverse=True)
print(len(rows))
json.dump([t for s, t in rows], open(sys.argv[2], "w"), ensure_ascii=False)
