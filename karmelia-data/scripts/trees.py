# Meta/WRI canopy height (EPSG:3857, ~1.19 m, uint8 metres) → crop, tree tops, 8-bit PNG.
import sys, json, math, numpy as np, tifffile, zarr
from scipy import ndimage
from PIL import Image
tif, outdir, tag = sys.argv[1], sys.argv[2], sys.argv[3]
S, W, N, E = 32.7905, 34.9665, 32.8050, 34.9890
R = 6378137.0
mx = lambda lon: math.radians(lon) * R
my = lambda lat: R * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))
lon_of = lambda x: math.degrees(x / R)
lat_of = lambda y: math.degrees(2 * math.atan(math.exp(y / R)) - math.pi / 2)
t = tifffile.TiffFile(tif); p = t.pages[0]
sx, sy = p.tags["ModelPixelScaleTag"].value[:2]; X0, Y0 = p.tags["ModelTiepointTag"].value[3:5]
c0 = int((mx(W) - X0) / sx); c1 = int(math.ceil((mx(E) - X0) / sx))
r0 = int((Y0 - my(N)) / sy); r1 = int(math.ceil((Y0 - my(S)) / sy))
z = zarr.open(p.aszarr(), mode="r")
a = np.asarray(z[r0:r1, c0:c1]).astype(np.float32)
nod = p.tags["GDAL_NODATA"].value if "GDAL_NODATA" in p.tags else None
if nod is not None: a[a == float(nod)] = 0
print(tag, "crop", a.shape, "max", a.max(), "share >=2.5m", round(float((a >= 2.5).mean()), 3), "nodata", nod)
# tree tops: local maxima in a window of 3 m radius, >= 2.5 m, then greedy 3 m spacing by height
px = sx * math.cos(math.radians((S + N) / 2))  # ground metres per pixel
rad = max(1, int(round(3.0 / px)))
sm = ndimage.gaussian_filter(a, 0.7)
fp = np.hypot(*np.mgrid[-rad:rad + 1, -rad:rad + 1]) <= rad
mxf = ndimage.maximum_filter(sm, footprint=fp)
cand = np.argwhere((sm == mxf) & (a >= 2.5))
cand = sorted(cand, key=lambda rc: -a[rc[0], rc[1]])
cells = {}; tops = []; min_px = 3.0 / px
for r, c in cand:
    key = (int(r // min_px), int(c // min_px)); near = False
    for dr in (-1, 0, 1):
        for dc in (-1, 0, 1):
            for (rr, cc) in cells.get((key[0] + dr, key[1] + dc), ()):
                if (rr - r) ** 2 + (cc - c) ** 2 < min_px ** 2: near = True
    if near: continue
    cells.setdefault(key, []).append((r, c))
    x = X0 + (c0 + c + 0.5) * sx; y = Y0 - (r0 + r + 0.5) * sy
    tops.append([round(lon_of(x), 6), round(lat_of(y), 6), round(float(a[r, c]), 1)])
json.dump(tops, open(f"{outdir}/trees{tag}.json", "w"), separators=(",", ":"))
Image.fromarray(np.clip(a, 0, 255).astype(np.uint8)).save(f"{outdir}/canopy_height{tag}.png", optimize=True)
west = lon_of(X0 + c0 * sx); east = lon_of(X0 + c1 * sx); north = lat_of(Y0 - r0 * sy); south = lat_of(Y0 - r1 * sy)
json.dump({"png": f"canopy_height{tag}.png", "crs": "EPSG:3857 pixel grid (rows/cols are Web Mercator, evenly spaced in metres)",
           "value": "canopy height in metres (0-255, 1 m steps)", "width": a.shape[1], "height": a.shape[0],
           "bounds_wgs84": {"west": round(west, 7), "south": round(south, 7), "east": round(east, 7), "north": round(north, 7)},
           "bounds_epsg3857": [X0 + c0 * sx, Y0 - r1 * sy, X0 + c1 * sx, Y0 - r0 * sy], "pixel_m_3857": sx, "pixel_m_ground": round(px, 3)},
          open(f"{outdir}/canopy_height{tag}.json", "w"), indent=1)
print(tag, "trees", len(tops), "heights p50/p90/max", np.percentile([t[2] for t in tops], [50, 90, 100]) if tops else None)
