# Overture (release in the .state file) → trimmed GeoJSON. Places: no phones/emails/socials, no one-person practices.
import json, re, sys, os, collections
raw, out = sys.argv[1], sys.argv[2]; os.makedirs(out, exist_ok=True)
b = json.load(open(f"{raw}/building.geojson"))
json.dump(b, open(f"{out}/buildings.geojson", "w"), ensure_ascii=False, separators=(",", ":"))
c = collections.Counter()
for f in b["features"]:
    p = f["properties"]
    for k in ("height", "num_floors", "facade_color", "facade_material", "roof_shape", "roof_color", "roof_material", "roof_height", "names", "class"):
        if p.get(k) not in (None, "", [], {}): c[k] += 1
    for s in p.get("sources") or []: c["source " + s["dataset"]] += 1
print("buildings", len(b["features"]), dict(c))
PERSON = re.compile(r"doctor|dentist|lawyer|attorney|psycholog|therap|counsel|real_estate_agent|agent|coach|tutor|photograph|consultant|notary|accountant|physician|chiropract|nutrition|personal|freelance|artist|musician|makeup|hair|beauty|nail|massage", re.I)
TITLE = re.compile(r"(ד\"ר|ד״ר|דר'|עו\"ד|עו״ד|רו\"ח|\bDr\.?\b|\bAdv\.?\b)", re.I)
p = json.load(open(f"{raw}/place.geojson")); keep, dropped = [], collections.Counter()
for f in p["features"]:
    pr = f["properties"]
    cats = " ".join([pr.get("basic_category") or ""] + (pr.get("taxonomy") or {}).get("hierarchy", []) + [(pr.get("categories") or {}).get("primary") or ""])
    name = json.dumps(pr.get("names"), ensure_ascii=False)
    if PERSON.search(cats): dropped["one-person category"] += 1; continue
    if TITLE.search(name): dropped["personal title in name"] += 1; continue
    o = {k: pr.get(k) for k in ("names", "basic_category", "taxonomy", "categories", "confidence", "addresses", "websites", "brand", "operating_status", "sources", "version") if pr.get(k) not in (None, [], {})}
    keep.append({"type": "Feature", "geometry": f["geometry"], "properties": o})
json.dump({"type": "FeatureCollection", "features": keep}, open(f"{out}/places.geojson", "w"), ensure_ascii=False, separators=(",", ":"))
print("places", len(p["features"]), "kept", len(keep), dict(dropped), "conf>=0.5:", sum(1 for f in keep if (f["properties"].get("confidence") or 0) >= 0.5))
