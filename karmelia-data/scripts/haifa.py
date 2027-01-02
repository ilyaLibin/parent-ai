# Haifa open data → GeoJSON (WGS84), only features touching the area, private names/phones dropped.
import json, re, sys, os, csv, shapefile, openpyxl
from pyproj import Transformer
from shapely.geometry import shape, box, mapping, Point
from shapely.ops import transform
raw, out, osmfile = sys.argv[1], sys.argv[2], sys.argv[3]
os.makedirs(out, exist_ok=True)
AREA = box(34.9665, 32.7905, 34.9890, 32.8050)
itm = Transformer.from_crs("EPSG:2039", "EPSG:4326", always_xy=True)
DROP = re.compile(r"(phone|tel$|^tel|fax|mail|contact|director|manager|מנהל|טלפון|דוא|edit_by|created_by|sokrim|imageurl|^שם$)", re.I)
def clean(p):
    o = {}
    for k, v in p.items():
        if DROP.search(k): continue
        if isinstance(v, str) and re.search(r"מנהל:|\b0\d{1,2}-?\d{7}\b", v): continue
        o[k] = v
    return o
def r6(g):
    return json.loads(json.dumps(mapping(g)), parse_float=lambda s: round(float(s), 7))
stats = {}
def save(name, feats, src):
    keep = []
    for geom, props in feats:
        if geom is None or geom.is_empty or not geom.intersects(AREA): continue
        keep.append({"type": "Feature", "geometry": r6(geom), "properties": clean(props)})
    json.dump({"type": "FeatureCollection", "features": keep}, open(f"{out}/{name}.geojson", "w"), ensure_ascii=False)
    stats[name] = (len(keep), src); print(name, len(keep))
def gj(path, is_itm=False):
    d = json.load(open(path, encoding="utf-8-sig"))
    for f in d["features"]:
        if not f.get("geometry"): continue
        g = shape(f["geometry"])
        if is_itm: g = transform(itm.transform, g)
        yield g, f["properties"]
R = raw
save("blg_shimur", gj(f"{R}/blg_shimur/4_gis.geojson"), "blg_shimur/gis.geojson")
save("bus_stops", gj(f"{R}/bus-stops/2_data.geojson"), "bus-stops/data.geojson")
save("community_centers", gj(f"{R}/community_centers/3_data.geojson"), "community_centers/data.geojson")
save("defi", gj(f"{R}/defi/0_defi.geojson"), "defi/defi.geojson")
save("education", gj(f"{R}/education/6_gis.geojson"), "education/gis.geojson")
save("neighborhood", gj(f"{R}/neighborhood/7_gis.geojson"), "neighborhood/gis.geojson")
save("parkinglots", gj(f"{R}/parkinglots/1_data.geojson"), "parkinglots/data.geojson")
save("public_gardens", gj(f"{R}/public_gardens/3_gis.geojson"), "public_gardens/gis.geojson")
save("recycle_bins", gj(f"{R}/recycle_bins/3_gis.geojson"), "recycle_bins/gis.geojson")
save("streets", gj(f"{R}/streets/7_gis.geojson"), "streets/gis.geojson")
save("surveyvegetation", gj(f"{R}/surveyvegetation/4_gis.geojson"), "surveyvegetation/gis.geojson")
def shp(path):
    r = shapefile.Reader(path, encoding="utf-8")
    names = [x[0] for x in r.fields[1:]]
    for sr in r.iterShapeRecords():
        g = transform(lambda x, y, z=None: itm.transform(x, y), shape(sr.shape.__geo_interface__))
        yield g, dict(zip(names, sr.record))
save("haifa_trail", shp(f"{R}/x/trail/Haifa_Trail.shp"), "haifa_trail/haifa_trail.zip (SHP, ITM)")
save("library", shp(f"{R}/x/lib/Library.shp"), "library/library.zip (SHP, ITM)")
# hydrants: only addresses → place them on OSM buildings/address nodes with the same street + number
osm = json.load(open(osmfile))
nodes = {e["id"]: e for e in osm["elements"] if e["type"] == "node"}
norm = lambda s: re.sub(r"[\s\"'׳״\-]", "", str(s or ""))
addr = {}
for e in osm["elements"]:
    t = e.get("tags", {})
    if "addr:housenumber" in t and "addr:street" in t:
        if e["type"] == "node": pt = (e["lon"], e["lat"])
        elif e["type"] == "way":
            ns = [nodes[n] for n in e["nodes"] if n in nodes]
            if not ns: continue
            pt = (sum(n["lon"] for n in ns) / len(ns), sum(n["lat"] for n in ns) / len(ns))
        else: continue
        addr[(norm(t["addr:street"]), norm(t["addr:housenumber"]))] = pt
ws = openpyxl.load_workbook(f"{R}/hydrant-location/0_hydrant.xlsx", read_only=True).active
rows = list(ws.iter_rows(values_only=True))[1:]
feats, miss = [], 0
for num, street in rows:
    k = (norm(street), norm(num))
    if k in addr:
        feats.append((Point(addr[k]), {"street": street, "house_number": num, "located": "approximate: centre of the OSM building/address with the same street and number"}))
    else: miss += 1
save("hydrants", feats, f"hydrant-location/hydrant.xlsx ({len(rows)} rows, addresses only; {len(rows)-miss} matched to an OSM address anywhere in the OSM extract)")
json.dump(stats, open(f"{out}/_counts.json", "w"), ensure_ascii=False, indent=1)
