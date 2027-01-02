import sys,json,math,statistics
osm=json.load(open(sys.argv[1]))["elements"]
def inside(x,y,poly):
    c=False
    for (x1,y1),(x2,y2) in zip(poly,poly[1:]+poly[:1]):
        if (y1>y)!=(y2>y) and x<(x2-x1)*(y-y1)/(y2-y1)+x1: c=not c
    return c
for path in sys.argv[2:]:
    pts=json.load(open(path)); print('==',path.split('/')[-1],len(pts))
    pairs=[]
    for e in osm:
        poly=[(g['lon'],g['lat']) for g in e['geometry']]
        lv=float(e['tags']['building:levels'])
        clat=sum(p[1] for p in poly)/len(poly); clon=sum(p[0] for p in poly)/len(poly)
        ins=[p for p in pts if inside(p[0],p[1],poly)]
        how='inside'
        if ins: h=max(p[2] for p in ins)
        else:
            k=math.cos(math.radians(clat))
            best=min(pts,key=lambda p:((p[0]-clon)*k)**2+(p[1]-clat)**2,default=None)
            d=math.hypot((best[0]-clon)*k,best[1]-clat)*111320 if best else 1e9
            if d>=12: print(f"  way/{e['id']} levels {lv:g}: no match"); continue
            h=best[2]; how=f'nearest {d:.1f} m'
        pairs.append((lv,h)); print(f"  way/{e['id']} levels {lv:g} -> {h:.2f} m ({how})")
    if len(pairs)>2:
        r=statistics.correlation([a for a,b in pairs],[b for a,b in pairs])
        print(f"  pairs {len(pairs)}, Pearson r = {r:.2f}, m/level median {statistics.median(b/a for a,b in pairs):.2f}")
