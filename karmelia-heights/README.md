# Karmelia (Haifa) building heights

Area: south 32.7905, west 34.9665, north 32.8050, east 34.9890 (WGS84).
Made 2027-01-02.

## Files

- `heights.json` — `[[lon, lat, height_m, source], ...]`, one row per building.
  lon/lat = centroid of the footprint polygon (6 decimals), height in metres
  (2 decimals), source = `GBA.LoD1/ms` (GBA height on a Microsoft footprint).
  1624 buildings whose centroid is inside the area. Sorted south → north.
- `osm_check.json` — second check: OSM buildings in the area with
  `building:levels` / `height`, with the nearest GBA building's height.

## Source

GlobalBuildingAtlas (TU Munich, Zhu et al.), tile `e030_n35_e035_n30`:

- WFS `https://tubvsig-so2sat-vm1.srv.mwn.de/geoserver/ows?` — answered
  **403 Forbidden** (nginx) to GetCapabilities, so it was not used.
- Heights: https://huggingface.co/datasets/zhu-xlab/GBA.LoD1
  `LoD1/africa/e030_n35_e035_n30.json` (revision 9da24b3a, key
  `source+id+region` → `height`, `var`).
- Footprints: https://huggingface.co/datasets/zhu-xlab/GBA.ODbLPolygon
  `africa/e030_n35_e035_n30.geojson` (revision ddf77545). All buildings here
  are from Microsoft (`source: ms`). The Google-polygon file of the tile in
  GBA.LoD1 (`Polygon/...`, 5.6 GB) was sampled by range requests and holds
  only Egypt, so it was not downloaded.
- Both files were streamed through a filter (~2.2 GB read, nothing stored);
  joined the same way as the dataset's `produce_lod1.py`. The GBA.Height raster
  was not needed.

### Licence (as stated by the source)

- GBA.LoD1: "The building polygon and LoD1 data in this repository
  (**GBA.LoD1**) are licensed under the **CC BY-NC 4.0 license** —
  https://creativecommons.org/licenses/by-nc/4.0/"
- GBA.ODbLPolygon: "The building polygon data in this repository
  (**GBA.ODbLPolygon**) are licensed under the **Open Database License (ODbL)
  v1.0** — https://opendatacommons.org/licenses/odbl/1-0/" — "These building
  polygons are from OpenStreetMap and Microsoft."

Non-commercial use only (CC BY-NC); `heights.json` mixes both (centroids from
ODbL footprints + CC BY-NC heights).

### Attribution

Building heights: GlobalBuildingAtlas, Zhu, X. X., Chen, S., Zhang, F., Shi, Y.
and Wang, Y., TU Munich — "GlobalBuildingAtlas: an open global and complete
dataset of building polygons, heights and LoD1 3D models", Earth System Science
Data 17, 6647–6668, 2025, https://doi.org/10.5194/essd-17-6647-2025 (CC BY-NC
4.0). Footprints: Microsoft Global ML Building Footprints via GBA.ODbLPolygon
(ODbL 1.0).

## Heights (1624 buildings)

min 0.65 m · median 6.46 m · max 14.34 m

```
 0– 3 m    72 ###
 3– 6 m   589 ######################
 6– 9 m   749 ############################
 9–12 m   205 ########
12–15 m     9
15+ m       0
```

## Second check: OpenStreetMap (Overpass API, 2027-01-02, © OSM contributors, ODbL)

1498 OSM buildings in the area, only 22 have `building:levels` (1–8, median
2.5) and 1 has `height` (10.5 m). Nearest GBA building (within ~5–25 m):

- 4 levels → GBA 5.4–9.4 m; 5 levels → 3.9 m; 8 levels (way/1133799732) → 6.5 m;
  3 levels + height 10.5 m → 6.7 m.

So GBA looks **too low for the taller buildings** (it is a satellite estimate,
about 3 m per storey would give 12–24 m for 4–8 storeys; buildings on the
Carmel slope are also often taller on the downhill side). Treat GBA heights as
a rough relative guide; OSM coverage is too thin to replace it. No other open
source without a login was tried.

---

# More sources, tested 2027-01-02

Comparison: `compare.py osm_levels.json <file>.json` matches the 22 OSM
buildings that have `building:levels` (`osm_levels.json`, OSM ways with geometry,
Overpass, © OpenStreetMap contributors, ODbL) with the point inside the
building (tallest if several), otherwise the nearest centre under 12 m, and
prints Pearson r between levels and height.

| source | buildings with a height in the area | r vs OSM floors (pairs) | licence |
|---|---|---|---|
| GBA.LoD1 (`heights.json`) | 1624 | 0.26 (21), median 2.2 m/floor | CC BY-NC 4.0 (heights), ODbL 1.0 (footprints) |
| Microsoft GlobalMLBuildingFootprints (`microsoft.json`) | 0 of 1629 (all `height: -1`) | — | ODbL |
| 3D-GloBFP (Che et al.) | not obtained (Figshare download 403) | — | CC BY 4.0 (Zenodo v4) |
| ONEGEO | paid product, not tested | — | commercial, no bulk download |
| HDX / HOT "Israel Buildings" | 22 with levels, 0 height (same as OSM) | same 22 buildings | ODbL |

GBA pairs (levels → GBA m): 4→9.4, 3→5.5, 2→2.1, 2→5.5, 4→5.4, 2→2.1, 5→3.9,
3→5.0, 3→5.5, 4→9.1, 1→4.2, 2→8.1, 4→6.7, 3→6.7, 1→6.1, 3→5.8, 1→4.3, 1→5.8,
1→3.4, 1→7.8, 8→6.5; way/1133799731 (1 floor) had no match.

## 1. Microsoft Global ML Building Footprints

`dataset-links.csv` (https://minedbuildings.z5.web.core.windows.net/global-buildings/dataset-links.csv,
release 2026-02-03, uploaded 2026-02-23): the area is in one zoom-9 quadkey,
Israel `122112221` (13.2 MB). 1629 buildings have their centre in the area;
**every one has `height: -1`** (no estimate). `microsoft.json` is therefore `[]`.
Licence: ODbL (Open Data Commons Open Database License), as on the GitHub repo.

## 2. 3D-GloBFP (Che et al. 2024, ESSD 16, 5357–5374)

- Zenodo 10.5281/zenodo.11397014 now resolves to v4, record 15487006
  (2025-05-22), licence "Creative Commons Attribution 4.0 International".
  Zenodo holds only `data_links.txt`, `readme.txt`, `world_grid.zip`; the data
  is on Figshare in 10 parts by grid id, split by grid tile, not by country.
- The Figshare API lists the files; the tile holding Karmelia is
  `1460_32.5_32.5_35.0_35.0_CY_IS.zip` (28 MB, lon 32.5–35.0, lat 32.5–35.0,
  Cyprus + Israel) in part "grid ID 1300-1699", article 28890593,
  https://ndownloader.figshare.com/files/54039737 .
- The download answered **HTTP 403 Forbidden** from this Mac (Zenodo also
  answered 403 "unusual traffic" to its API). Not retried with other tricks.
  Downloading that one 28 MB zip in a normal browser should work; then
  `compare.py` can be run on it.

## 3. ONEGEO "3D building footprints of Israel" (look only)

- Page: https://onegeo.co/data/regions/IL/ → map shop https://map.onegeo.co/?region=IL-Haifa
  (building count and price only shown by JavaScript in the map; not read).
- Offers GeoJSON (EPSG:4326) or Shapefile, attributes incl. height, heightScore,
  levels, roof shape, material, area, volume, terrain elevation
  (https://onegeo.co/docs/data/). "Only populated fields are returned."
- Price: region packages priced in the map shop; API plans $50/month
  (10 000 buildings) up to $9 600/year (https://onegeo.co/pricing/).
- Licence (https://onegeo.co/legal/terms/): "a non-exclusive, non-transferable
  license to access and use our content in commercial applications", "You may
  not bulk download assets", derived data "copyrighted by ONEGEO"; geometry
  partly from OSM (ODbL).
- Heights: "Global Height", machine learning over "over 40 data sources"
  incl. OSM (https://onegeo.co/data/); no Israel-specific source named.
- Free sample: no Haifa sample; generic samples need name, organisation and
  business email (https://onegeo.co/samples/). Not signed up.

## HDX / HOT "Israel Buildings"

https://data.humdata.org/dataset/hotosm_isr_buildings (ODbL, updated
2026-11-03), GeoParquet read with DuckDB: 1524 buildings touch the area,
22 with `building_levels`, exactly the same 22 OSM ways and values as our
Overpass download; the export has no `height` column at all. Nothing new.

---

# Facts per address from real-estate deals (`buildings.json`), 2027-01-02

One record for each of the 1114 addresses (`addr:street` + `addr:housenumber`)
of OSM buildings in the area (`karmelia-data/osm.json`, branch mcp/session-45):

```
{"street","num","floors":{floors in building: deals},"floor_max","floor_min",
 "years":{year built: deals},"kinds":{kind of property as written: deals},
 "deals":n,"sources":[...]}
```

No prices, deal dates, names or parcels are kept. `floors` is the deal's
"floors in the building" (BUILDINGFLOORS, it seems to count floors above the
ground floor: OSM `building:levels` is usually this + 1). `floor_min` /
`floor_max` come from the floors of the flats sold ("קרקע" 0, "ראשונה" 1,
"מרתף" -1, "קרקע וראשונה" = 0 and 1, "קומה 3", "מרתף -2"…; "גג", "ביניים",
"מסד" are not numbered). Negative floors are kept: flats under the street on
the slope. Street names are matched forgivingly (`nadlan_norm.py`: without
שדרות/שד'/סמטת/שביל, leading ה, quotes, יי→י, וו→ו, word order: "דוד פינסקי" =
"פינסקי דוד", "היינריך היינה" → "היינה", "דרך הים" → "הים"). House numbers
must match exactly (14 ≠ 14א).

## Source 1: OpenData "nadlan" (התמנון – מידע ציבורי לכל (ע"ר))

- https://www.odata.org.il/dataset/nadlan — licence on the page: **Creative
  Commons Attribution** (cc-by, http://www.opendefinition.org/licenses/cc-by).
  "אוסף נתונים של כמליון עסקאות נדל"ן בישראל, כולל בין היתר כתובת, תאריך,
  מחיר, סוג נכס וקומה". Attribution: התמנון – מידע ציבורי לכל (ע"ר), OpenData Israel.
- The three `part N.csv` files (210 MB) have no house numbers for Haifa
  (`fulladdress` empty), so the resource "ערים גדולות בלבד" (zip, 75 MB,
  file `62630-חיפה.xlsx`, dated 2.2.2025, 62 631 Haifa deals 1998–2025, with
  DISPLAYADRESS = street + number) was used.
- 5864 deals on our streets with a number → **760 of 1114 addresses**, 734
  with floors in building, 758 with year built, 66 with a flat below street
  level (negative floor).

Check against the 22 OSM buildings with `building:levels`: 13 have an address
with deal floors (4 have no address in OSM, 5 have no deals). Pearson r = 0.79
between OSM levels and the most frequent deal "floors in building"; equal 2/13,
within 1 floor 10/13, equal to deals + 1: 7/13. Differences: שדרות הצבי 1
(OSM 4, deals 6), שדרות הצבי 25 (5 vs 2), כלניות 3 (4 vs 2) — houses on a
slope count differently from the street and from below.

## Source 2: goinfo.co.il, "מחירי נדל"ן בחיפה"

- https://goinfo.co.il/nadlan/חיפה.html → https://goinfo.co.il/assets/deals/חיפה.json
  (29 383 deals 2021-08-01 … 2026-08-13; index https://goinfo.co.il/assets/deals/index.json,
  source "רשות המסים - מאגר עסקאות הנדל"ן (nadlan.gov.il)"). Fields: date, price,
  area, street, house number, block/parcel/sub-parcel, kind (`pt`), neighbourhood.
  **No floor, no floors in building, no year built.** Only the kind of property
  was taken (2286 deals on our streets → 420 addresses, 11 not in source 1).
- Licence (https://goinfo.co.il/terms.html): the figures GoInfo computed
  ("סכומים, ממוצעים, חציונים, ספירות…") are "משוחררים לשימוש חופשי, לרבות
  שימוש מסחרי, תחת רישיון Creative Commons ייחוס 4.0 בינלאומי (CC BY 4.0),
  בכפוף לציון GoInfo כמקור ולקישור לעמוד שממנו נלקחו הנתונים. רישיון זה חל על
  הנתונים המחושבים בלבד. הוא אינו חל על: נתונים גולמיים שמקורם בגופים ציבוריים"
  — the raw deals stay under the Tax Authority's terms.
- Its deals 2021–2025 overlap source 1, so `deals` counts some deals twice.

## Source 3: over.org.il

- https://www.over.org.il/projects/deals and /sources/nadlan_gov_full are a
  JavaScript app; "איסוף חלקי — בתהליך", no download file for the deals.
- Not used. A lead for later: its public address lookup
  (`/api/nadlan/address?city=חיפה&street=…&number=…`, one test call) returns
  for the parcel a gazetteer row (`odata.gaztir_41720377`) with `floors_max`,
  `building_year_min/max`, number of dwellings — building-level facts, but it
  is a query API per address, not a download, and its licence was not
  checked. It answered "The archive is busy" to `/api/nadlan/stats`.

## Kinds found (all addresses together)

דירה בבית קומות 2387, דירה 970, קרקע 50, דירת גן 48, משרד 38, קומבינציה 27,
חנות 24, דירת גג 21, מחסנים 18, בנין 16, בית בודד 11, קרקע למגורים 11,
קוטג' חד משפחתי 8, קוטג' דו משפחתי 5, דירת גג (פנטהאוז) 4, קוטג' טורי 3, …
No deal is described as "מדורג" / "קוטג' מדורג": the stepped houses show up
only as negative floors (66 addresses have a flat at -1 or lower).

| source | addresses found (of 1114) | with floors in building | with year built | vs 22 OSM levels | licence |
|---|---|---|---|---|---|
| OpenData nadlan (התמנון) | 760 | 734 | 758 | 13 pairs, r = 0.79, ±1 floor 10/13 | CC BY |
| goinfo.co.il | 420 (kinds only) | 0 | 0 | — | CC BY 4.0 for its computed figures; raw deals under the Tax Authority's terms |
| over.org.il | — (no download) | — | — | — | not checked |
| together | 771 | 734 | 758 | | |
