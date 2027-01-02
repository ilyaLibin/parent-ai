import json, requests, sys
UA = {"User-Agent": "karmelia-data-collector/1.0 (open-data research)"}
S, W, N, E = 32.7905, 34.9665, 32.8050, 34.9890
seen = {}
lat = S
while lat <= N + 0.004:
    lon = W
    while lon <= E + 0.004:
        page = 1
        while True:
            r = requests.get("https://api.kartaview.org/2.0/photo/", params={"lat": lat, "lng": lon, "radius": 500, "itemsPerPage": 100, "page": page}, headers=UA, timeout=60).json()
            items = r.get("result", {}).get("data", [])
            for x in items:
                if S <= float(x["lat"]) <= N and W <= float(x["lng"]) <= E: seen[x["id"]] = x
            if len(items) < 100 or page > 30: break
            page += 1
        lon += 0.006
    lat += 0.006
json.dump(list(seen.values()), open(sys.argv[1], "w"))
print("kartaview photos in area", len(seen))
import collections; print(collections.Counter(x.get("sequenceId") for x in seen.values()).most_common(20))
if seen: print(json.dumps(next(iter(seen.values())))[:1200])
