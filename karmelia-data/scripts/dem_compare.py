# Crop Copernicus GLO-30 to the area, compare with Terrarium z14, save JSON grid.
import sys, json, math, numpy as np, tifffile
from PIL import Image
cop, demdir, outjson = sys.argv[1], sys.argv[2], sys.argv[3]
S, W, N, E = 32.7905, 34.9665, 32.8050, 34.9890
t = tifffile.TiffFile(cop); p = t.pages[0]
a = p.asarray().astype(np.float32)
sc = p.tags["ModelPixelScaleTag"].value; tp = p.tags["ModelTiepointTag"].value
dx, dy = sc[0], sc[1]; lon0, lat0 = tp[3], tp[4]
pad = 2
c0 = int(math.floor((W - lon0) / dx)) - pad; c1 = int(math.ceil((E - lon0) / dx)) + pad
r0 = int(math.floor((lat0 - N) / dy)) - pad; r1 = int(math.ceil((lat0 - S) / dy)) + pad
crop = a[r0:r1 + 1, c0:c1 + 1]
# pixel-is-point check
ras = p.tags.get("GeoKeyDirectoryTag")
west = lon0 + c0 * dx; north = lat0 - r0 * dy
json.dump({"source": "Copernicus GLO-30 DSM, tile Copernicus_DSM_COG_10_N32_00_E034_00_DEM",
           "crs": "EPSG:4326 (heights EGM2008, metres)", "note": "rows go north to south; value at row i, col j is at lat = north - i*dlat, lon = west + j*dlon (pixel corner of the source grid tiepoint)",
           "west": round(west, 8), "north": round(north, 8), "dlon": dx, "dlat": dy, "rows": crop.shape[0], "cols": crop.shape[1],
           "heights": [[round(float(v), 2) for v in row] for row in crop]}, open(outjson, "w"), separators=(",", ":"))
print("crop", crop.shape, "min/max", crop.min(), crop.max())
# Terrarium z14 sample at the same points
def terr(lat, lon, z=14):
    n = 2 ** z
    fx = (lon + 180) / 360 * n; fy = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n
    x, y = int(fx), int(fy)
    im = np.asarray(Image.open(f"{demdir}/{z}_{x}_{y}.png").convert("RGB")).astype(np.float64)
    px, py = int((fx - x) * 256), int((fy - y) * 256)
    r, g, b = im[py, px]
    return r * 256 + g + b / 256 - 32768
d = []
for i in range(pad, crop.shape[0] - pad, 3):
    for j in range(pad, crop.shape[1] - pad, 3):
        lat = north - i * dy; lon = west + j * dx
        d.append(crop[i, j] - terr(lat, lon))
d = np.array(d); print("cop - terrarium: mean %.2f  std %.2f  absmax %.2f  n %d" % (d.mean(), d.std(), abs(d).max(), len(d)))
# roughness proxy: mean abs Laplacian
def rough(g): return float(np.abs(g[1:-1,1:-1]*4 - g[:-2,1:-1] - g[2:,1:-1] - g[1:-1,:-2] - g[1:-1,2:]).mean())
print("copernicus roughness", rough(crop))
