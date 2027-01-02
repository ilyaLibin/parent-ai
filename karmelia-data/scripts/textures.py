# CC0 textures: Poly Haven (1k jpg diffuse + nor_gl) and ambientCG (1K-JPG zip) → 512x512 JPG q82.
import sys, os, io, json, zipfile, requests
from PIL import Image
out, tmp = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True); os.makedirs(tmp, exist_ok=True)
UA = {"User-Agent": "karmelia-data-collector/1.0"}
PH = {"plaster_white": "white_stucco", "stucco_cream": "beige_wall_002", "limestone_blocks": "sandstone_blocks_08",
      "stone_tiles_beige": "floor_tiles_08", "concrete_worn": "concrete_floor_worn_001", "asphalt": "asphalt_02",
      "pavers_grey": "patterned_concrete_pavers", "retaining_wall": "stone_wall", "roof_tiles_red": "clay_roof_tiles_02",
      "roof_coating": "rough_concrete", "grass_dry": "withered_grass", "forest_floor_pine": "forrest_ground_03"}
ACG = {"lawn": "Grass004"}
def save(kind, part, data):
    im = Image.open(io.BytesIO(data)).convert("RGB").resize((512, 512), Image.LANCZOS)
    q = 82
    while True:
        b = io.BytesIO(); im.save(b, "JPEG", quality=q, optimize=True)
        if b.tell() < 150_000 or q <= 60: break
        q -= 4
    open(f"{out}/{kind}_{part}.jpg", "wb").write(b.getvalue())
    return q, b.tell()
meta = []
for kind, aid in PH.items():
    f = requests.get(f"https://api.polyhaven.com/files/{aid}", headers=UA, timeout=60).json()
    info = requests.get(f"https://api.polyhaven.com/info/{aid}", headers=UA, timeout=60).json()
    row = {"kind": kind, "source": "Poly Haven", "asset": aid, "page": f"https://polyhaven.com/a/{aid}", "licence": "CC0 1.0",
           "authors": list(info.get("authors", {}).keys())}
    for part, key in (("colour", "Diffuse"), ("normal", "nor_gl")):
        url = f[key]["1k"]["jpg"]["url"]
        q, n = save(kind, part, requests.get(url, headers=UA, timeout=120).content)
        row[part] = {"url": url, "quality": q, "bytes": n}
    meta.append(row); print(row)
for kind, aid in ACG.items():
    z = requests.get(f"https://ambientcg.com/get?file={aid}_1K-JPG.zip", headers=UA, timeout=300).content
    open(f"{tmp}/{aid}.zip", "wb").write(z)
    zf = zipfile.ZipFile(io.BytesIO(z)); names = zf.namelist()
    row = {"kind": kind, "source": "ambientCG", "asset": aid, "page": f"https://ambientcg.com/view?id={aid}", "licence": "CC0 1.0", "authors": ["ambientCG (Lennart Demes)"]}
    for part, suf in (("colour", "_Color.jpg"), ("normal", "_NormalGL.jpg")):
        name = next(n for n in names if n.endswith(suf))
        q, n = save(kind, part, zf.read(name)); row[part] = {"url": f"https://ambientcg.com/get?file={aid}_1K-JPG.zip#{name}", "quality": q, "bytes": n}
    meta.append(row); print(row)
json.dump(meta, open(f"{out}/textures.json", "w"), indent=1)
