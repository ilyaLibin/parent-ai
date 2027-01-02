import math, sys, os, requests
out = sys.argv[1]; os.makedirs(out, exist_ok=True)
def tile(lat, lon, z):
    n = 2 ** z
    x = int((lon + 180) / 360 * n)
    y = int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
    return x, y
jobs = [(14, (32.7905, 34.9665, 32.8050, 34.9890)), (12, (32.745, 34.90, 32.85, 35.04))]
n = 0
for z, (s, w, nn, e) in jobs:
    x0, y0 = tile(nn, w, z); x1, y1 = tile(s, e, z)
    for x in range(x0, x1 + 1):
        for y in range(y0, y1 + 1):
            r = requests.get(f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png", timeout=60)
            r.raise_for_status()
            open(f"{out}/{z}_{x}_{y}.png", "wb").write(r.content); n += 1
            print(z, x, y, len(r.content))
print("tiles", n)
