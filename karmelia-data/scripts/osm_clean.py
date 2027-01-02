import json, sys
src, dst = sys.argv[1], sys.argv[2]
d = json.load(open(src))
DROP = {"user", "uid", "changeset", "version", "timestamp"}
els = [{k: v for k, v in e.items() if k not in DROP} for e in d["elements"]]
out = {k: d[k] for k in ("version", "generator", "copyright", "attribution", "license", "bounds") if k in d}
out["elements"] = els
json.dump(out, open(dst, "w"), ensure_ascii=False, separators=(",", ":"))
S, W, N, E = 32.7905, 34.9665, 32.8050, 34.9890
nodes = {e["id"]: e for e in els if e["type"] == "node"}
def inside_way(w):
    return any(n in nodes and S <= nodes[n]["lat"] <= N and W <= nodes[n]["lon"] <= E for n in w.get("nodes", []))
c = {}
def inc(k): c[k] = c.get(k, 0) + 1
for e in els:
    t = e.get("tags", {})
    inc(e["type"] + "s")
    if "building" in t and e["type"] in ("way", "relation"):
        inc("buildings")
        for k, name in [("building:levels", "with building:levels"), ("height", "with height"), ("addr:housenumber", "with addr:housenumber"),
                        ("building:colour", "with building:colour"), ("building:material", "with building:material"), ("start_date", "with start_date"),
                        ("roof:shape", "with roof:shape"), ("name", "named buildings")]:
            if k in t: inc(name)
    if e["type"] == "node" and "addr:housenumber" in t and "building" not in t: inc("address nodes")
    if "shop" in t and "name" in t: inc("shops with names")
    if "amenity" in t and "name" in t: inc("amenities with names")
    if t.get("natural") == "tree": inc("trees (natural=tree nodes)")
    if t.get("natural") == "tree_row": inc("tree rows")
    if "highway" in t and e["type"] == "way": inc("highway ways")
for k in sorted(c): print(f"{k}: {c[k]}")
