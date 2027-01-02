import json, requests, time, sys, re
UA = {"User-Agent": "karmelia-data-collector/1.0 (open-data research; python-requests)"}
API = "https://commons.wikimedia.org/w/api.php"
def q(p):
    p.update(format="json")
    for i in range(6):
        time.sleep(2)
        rr = requests.get(API, params=p, headers=UA, timeout=60)
        if rr.status_code != 200: time.sleep(30 * (i + 1)); continue
        return rr.json()
d = json.load(open(sys.argv[1] + ".geo"))
r = q({"action": "query", "list": "categorymembers", "cmtitle": "Category:Carmeliya", "cmtype": "file", "cmlimit": 500})
for x in r.get("query", {}).get("categorymembers", []): d.setdefault(x["title"], {"via": "Category:Carmeliya"})
print("candidates", len(d))
titles = list(d); info = {}
for i in range(0, len(titles), 50):
    r = q({"action": "query", "titles": "|".join(titles[i:i + 50]), "prop": "imageinfo|categories|coordinates", "iiprop": "url|size|extmetadata|mime",
           "iiurlwidth": 1000, "cllimit": 500, "clshow": "!hidden", "coprop": "type|name|dim|country|region", "coprimary": "all", "colimit": 500})
    for pg in r["query"]["pages"].values():
        ii = (pg.get("imageinfo") or [{}])[0]; em = ii.get("extmetadata", {})
        g = lambda k: re.sub("<[^>]+>", "", em.get(k, {}).get("value", "")).strip()
        info[pg["title"]] = {**d.get(pg["title"], {}), "cats": [c["title"] for c in pg.get("categories", [])],
            "coords": pg.get("coordinates"), "url": ii.get("url"), "thumb": ii.get("thumburl"), "w": ii.get("width"), "h": ii.get("height"), "mime": ii.get("mime"),
            "page": ii.get("descriptionurl"), "licence": g("LicenseShortName"), "licence_url": g("LicenseUrl"), "artist": g("Artist"), "credit": g("Credit"),
            "desc": g("ImageDescription")[:300], "date": g("DateTimeOriginal")[:40], "heading": None}
        for c in pg.get("coordinates") or []:
            if c.get("type") == "camera" or c.get("primary") == "": info[pg["title"]]["lat"], info[pg["title"]]["lon"] = c["lat"], c["lon"]
    print(i, len(info))
json.dump(info, open(sys.argv[1] + ".info", "w"), ensure_ascii=False)
