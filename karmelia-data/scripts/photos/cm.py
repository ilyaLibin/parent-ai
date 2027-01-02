import json, requests, time, sys
UA = {"User-Agent": "karmelia-data-collector/1.0 (open-data research; python-requests)"}
API = "https://commons.wikimedia.org/w/api.php"
def q(**p):
    p.update(format="json")
    for i in range(6):
        time.sleep(1.5)
        rr = requests.get(API, params=p, headers=UA, timeout=60)
        if rr.status_code != 200: print("http", rr.status_code, rr.text[:120]); time.sleep(20 * (i + 1)); continue
        r = rr.json()
        if "error" in r and "busy" in r["error"].get("code", ""): time.sleep(10 * (i + 1)); continue
        return r
    return r
S, W, N, E = 32.7905, 34.9665, 32.8050, 34.9890
files = {}
def geo(s, w, n, e, depth=0):
    r = q(action="query", list="geosearch", gsbbox=f"{n}|{w}|{s}|{e}", gsnamespace=6, gslimit=500)
    g = r.get("query", {}).get("geosearch", [])
    if len(g) >= 500 and depth < 4:
        ml, mo = (s + n) / 2, (w + e) / 2
        for b in [(s, w, ml, mo), (s, mo, ml, e), (ml, w, n, mo), (ml, mo, n, e)]: geo(*b, depth + 1)
    else:
        for x in g: files[x["title"]] = {"lat": x["lat"], "lon": x["lon"], "via": "geosearch"}
import os
if os.path.exists(sys.argv[1]+".geo"): files.update(json.load(open(sys.argv[1]+".geo")))
else:
    geo(S, W, N, E); json.dump(files, open(sys.argv[1]+".geo","w"))
print("geosearch files", len(files))
cats = {}
c14 = q(action="query", list="search", srsearch="Karmelia OR כרמליה OR Carmel Haifa neighbourhood", srnamespace=14, srlimit=50)
print("cat search", [x["title"] for x in c14.get("query", {}).get("search", [])])
for cat in ["Category:Karmelia", "Category:Neighborhoods of Carmel (Haifa)", "Category:Residential buildings in Haifa", "Category:Carmel Center", "Category:Buildings in Haifa"]:
    r = q(action="query", list="categorymembers", cmtitle=cat, cmtype="file|subcat", cmlimit=500)
    m = r.get("query", {}).get("categorymembers", [])
    cats[cat] = [x["title"] for x in m]
    print(cat, len(m), [x["title"] for x in m if x["ns"] == 14][:30])
s = q(action="query", list="search", srsearch="Karmelia OR כרמליה", srnamespace="6|14", srlimit=100)
print("search", [x["title"] for x in s.get("query", {}).get("search", [])][:60])
json.dump({"geo": files, "cats": cats}, open(sys.argv[1], "w"), ensure_ascii=False)
