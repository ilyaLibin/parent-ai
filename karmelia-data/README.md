# Karmelia (Haifa) — open data for a 3D model

Area (S, W, N, E): **32.7905, 34.9665, 32.8050, 34.9890** (WGS84).
Collected 2027-01-02 by a Claude Code session. Data only; nothing here is used by parent-ai.
Scripts that made the files: `scripts/` (Python 3, venv with pillow numpy scipy pyproj tifffile duckdb overturemaps requests).

Only open licences. Nothing from Google, GovMap/Simplex, or behind a login.

## osm.json — OpenStreetMap

- Source: https://api.openstreetmap.org/api/0.6/map.json?bbox=34.9665,32.7905,34.9890,32.8050 (one request, HTTP 200, 3.1 MB)
- Licence: ODbL 1.0 — https://opendatacommons.org/licenses/odbl/1-0/
- Attribution: "© OpenStreetMap contributors" (https://www.openstreetmap.org/copyright)
- Date: 2027-01-02
- Format: the API's JSON (`elements` list of nodes/ways/relations), all tags kept; `user`, `uid`, `changeset`, `version`, `timestamp` dropped.
  The map call also returns whole ways/relations that cross the box, so some features reach outside it.
- Records: 12829 nodes, 2308 ways, 143 relations

| count | |
|---|---|
| buildings (ways+relations with `building`) | 1497 |
| with building:levels | 22 |
| with height | 1 |
| with addr:housenumber | 1053 |
| address nodes (addr:housenumber, not a building) | 48 |
| with building:colour | 0 |
| with building:material | 0 |
| with start_date | 0 |
| with roof:shape | 5 |
| named buildings | 20 |
| shops with names | 48 |
| amenities with names | 87 |
| trees (natural=tree nodes) | 5 |
| tree rows (natural=tree_row) | 10 |
| highway ways | 660 |

So OSM gives footprints and addresses, but almost no heights/levels/colours: take heights from Overture (below) or assume by type.

## dem/ — terrain

### Terrarium tiles (`dem/z_x_y.png`)

- Source: https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png (AWS Open Data "Terrain Tiles", originally Mapzen)
- Licence: open, attribution required; the data is a mix of public-domain and CC BY sources (SRTM / NASA (public domain), ETOPO1, GMTED, EU-DEM etc.). See https://github.com/tilezen/joerd/blob/master/docs/attribution.md
- Attribution: "Terrain Tiles: Mapzen / Tilezen joerd, data from SRTM (NASA), GMTED (USGS), ETOPO1 (NOAA) and others — https://github.com/tilezen/joerd/blob/master/docs/attribution.md"
- Date: 2027-01-02
- Records: 8 PNG tiles, 256×256. z=14: `14_9783_6610`, `14_9784_6610` (cover the whole area). z=12: x 2445–2446, y 1651–1653 (box 32.745, 34.90, 32.85, 35.04).
- Decode: `height_m = R*256 + G + B/256 - 32768`. Tiles are Web Mercator (XYZ, y from the north).

### Copernicus GLO-30 (`dem/copernicus_glo30_karmelia.json`)

- Source: https://copernicus-dem-30m.s3.amazonaws.com/Copernicus_DSM_COG_10_N32_00_E034_00_DEM/Copernicus_DSM_COG_10_N32_00_E034_00_DEM.tif (AWS Open Data bucket `copernicus-dem-30m`)
- Licence: Copernicus DEM licence — free of charge, worldwide, for any use including commercial, with attribution (https://spacedata.copernicus.eu/documents/20123/121286/CSCDA_ESA_Mission-specific+Annex_31_Oct_22.pdf). It is not one of the classic open licences by name, but it is a free open-data grant; use it only if that is OK for the game, otherwise the Terrarium tiles alone are fine.
- Attribution: "© DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved"
- Date: 2027-01-02
- Records: grid of 58 rows × 87 columns, 1 arc-second (≈ 31 m N–S, ≈ 26 m E–W), the area plus 2 cells of margin. Heights 26.6–315.4 m (EGM2008). JSON: `west`, `north`, `dlon`, `dlat`, `heights[row][col]`, rows north → south.
- Comparison with Terrarium z14 at 504 points: Copernicus − Terrarium = mean +0.4 m, std 3.7 m, max 13 m. The two agree; Copernicus is newer (TanDEM-X 2011–2015) and cleaner than SRTM, so it is a little better, but **both are surface models at ~30 m** (GLO-30 is a DSM: roofs and tree crowns are in it, smoothed). Use it for the ground shape and do not stack building heights on top of local bumps. The Terrarium z14 PNG (≈ 8 m pixels) is just resampled ~30 m data, not finer detail.

## haifa/ — Haifa municipality open data

- Portal: https://haifa.datacity.org.il (CKAN; `package_show?id=<id>`; files are served from https://opendata.haifa.muni.il/dataset/...)
- Date: 2027-01-02. Script: `scripts/haifa.py`.
- All output is GeoJSON in WGS84. ITM (EPSG:2039) sources were converted with pyproj. Kept: features that touch the area (shapely intersects), so polygons and lines reach past it.
- Dropped for privacy: every field about a person or a phone (director/manager names, phones, fax, e-mail, contact name/phone, surveyor names in `blg_shimur`, editor names in `streets`, AED photos). The community centre field `שם` was dropped because it held a manager's name.
- The neighbourhood polygon `כרמליה` is in `neighborhood.geojson` (bounds 34.969, 32.7924, 34.9841, 32.8028).

| file | portal id | format used | licence | features in the area |
|---|---|---|---|---|
| blg_shimur.geojson (buildings listed for preservation, polygons) | blg_shimur | GeoJSON | ODbL | 142 |
| bus_stops.geojson | bus-stops | GeoJSON (copy of data.gov.il `bus_stops`) | data.gov.il "Other (Open)" | 85 |
| defi.geojson (public defibrillators) | defi | GeoJSON (copy of data.gov.il `defi`) | data.gov.il "Other (Open)" | 17 |
| education.geojson (schools + kindergartens) | education | GeoJSON | ODbL | 22 |
| neighborhood.geojson | neighborhood | GeoJSON (WGS84 version) | ODbL | 10 |
| parkinglots.geojson | parkinglots | GeoJSON (copy of data.gov.il `parkinglots`) | data.gov.il "Other (Open)" | 2 |
| public_gardens.geojson (points) | public_gardens | GeoJSON | ODbL | 37 |
| recycle_bins.geojson | recycle_bins | GeoJSON | ODbL | 152 |
| streets.geojson (centrelines, Hebrew/English/Arabic names) | streets | GeoJSON | ODbL | 105 |
| surveyvegetation.geojson (vegetation survey polygons, dominant species) | surveyvegetation | GeoJSON | ODbL | 22 |
| haifa_trail.geojson (Haifa Trail sections) | haifa_trail | SHP (ITM, no GeoJSON offered) | ODbL | 4 |
| hydrants.geojson | hydrant-location | XLSX — addresses only, no coordinates | ODbL | 62 (placed by matching street + number to OSM addresses; approximate) |
| community_centers.geojson | community_centers | GeoJSON | ODbL | 0 (none in the area) |
| library.geojson | library | SHP (ITM) | ODbL | 0 (none in the area) |

Attribution: "Contains information from the Haifa Municipality open data portal (opendata.haifa.muni.il), made available under the ODbL" — and for bus stops / defibrillators / parking lots "Source: data.gov.il (Government of Israel)".

Not taken:
- `schools` and `kindergarten`: copies of data.gov.il layers with **no licence stated** on either portal, so left out. The ODbL `education` layer covers the same schools and kindergartens.
- `games`: not data — only a link to the Sammy Ofer stadium's match schedule page.
- `data.gov.il "Other (Open)"` is not one of the named licences; the three files under it are kept apart in the table above so they can be dropped if needed.

## textures/ — CC0 materials

- Sources: Poly Haven (https://api.polyhaven.com/files/<id>, 1k JPG `Diffuse` + `nor_gl`) and ambientCG (https://ambientcg.com/get?file=<id>_1K-JPG.zip, `_Color` + `_NormalGL`)
- Licence: CC0 1.0 (both sites). Attribution not required; credit line if wanted: "Textures from Poly Haven (polyhaven.com) and ambientCG (ambientcg.com), CC0".
- Date: 2027-01-02. Script: `scripts/textures.py`. Details per file (asset id, page, authors, original URL, bytes): `textures/textures.json`.
- Records: 13 materials × 2 maps = 26 JPGs, 512×512, quality 82, all under 150 KB (largest 107 KB). Normal maps are OpenGL (Y+).

| kind | asset | notes |
|---|---|---|
| plaster_white | Poly Haven `white_stucco` | smooth white painted plaster |
| stucco_cream | Poly Haven `beige_wall_002` | rough beige stucco; a bit dark, tint lighter for cream |
| limestone_blocks | Poly Haven `sandstone_blocks_08` | cream ashlar blocks, closest to Jerusalem-stone cladding |
| stone_tiles_beige | Poly Haven `floor_tiles_08` | beige square tiles |
| concrete_worn | Poly Haven `concrete_floor_worn_001` | |
| asphalt | Poly Haven `asphalt_02` | cracked road |
| pavers_grey | Poly Haven `patterned_concrete_pavers` | grey interlocking pavers (the usual Israeli pavement) |
| retaining_wall | Poly Haven `stone_wall` | natural rubble stone wall |
| roof_tiles_red | Poly Haven `clay_roof_tiles_02` | orange-red clay tiles |
| roof_coating | Poly Haven `rough_concrete` | no CC0 "white roof membrane" exists on either site; this light grey rough concrete is the stand-in |
| grass_dry | Poly Haven `withered_grass` | dry grass on soil |
| forest_floor_pine | Poly Haven `forrest_ground_03` | pine needles, soil |
| lawn | ambientCG `Grass004` | green lawn |

## overture/ — Overture Maps, release 2026-12-16.0

- Source: Overture Maps Foundation, release `2026-12-16.0` (the latest; `releases list`), fetched with the Python package `overturemaps download --bbox=34.9665,32.7905,34.9890,32.8050 -f geojson` (reads the public GeoParquet on s3://overturemaps-us-west-2). Script for trimming: `scripts/overture.py`.
- Date: 2027-01-02
- Licences: buildings ODbL 1.0 (data from OpenStreetMap and Microsoft ML Buildings); places CDLA-Permissive-2.0 (Meta, Microsoft and others; each feature's `sources` names its dataset and licence).
- Attribution: "© OpenStreetMap contributors, Microsoft, Meta, Overture Maps Foundation" (see https://docs.overturemaps.org/attribution/)

| file | records | notes |
|---|---|---|
| buildings.geojson | 1608 | 1498 from OSM, 110 from Microsoft ML Buildings (footprints OSM lacks). All properties kept. With num_floors 22, height 1, roof_shape 5, names 20, class 261; **no** facade_color / facade_material / roof_color / roof_material here — Overture just repeats OSM's sparse tags. |
| places.geojson | 571 (of 708) | names, categories/taxonomy, confidence (378 with ≥ 0.5), addresses, websites, brand, sources. Dropped: phones, emails, socials, and 137 places that are likely one person (doctors, lawyers, therapists, beauty/hair, agents, tutors… by category, or Dr./עו"ד/רו"ח in the name). |
| building_part | 0 | none in the area — no file |
| address | 0 | Overture's address theme has no Israeli data — no file |

## trees.json + canopy/ — Meta / WRI canopy height

- Source used: **v2** (newer), https://dataforgood-fb-data.s3.amazonaws.com/forests/v2/global/dinov3_global_chm_v2_ml3/chm/1221122213.tif (AWS Open Data, bucket `dataforgood-fb-data`; quadkey tile z10; EPSG:3857, 1.194 m pixels = 1.0 m on the ground here, uint8 metres).
  Also checked v1, `forests/v1/alsgedi_global_v6_float/chm/122112221.tif`: it sees almost no trees here (2% of pixels ≥ 2.5 m, 3366 tops, max 21 m) while v2 shows the street trees around each building and the pine/oak wadis (27% ≥ 2.5 m), so v2 is the one saved.
- Licence: CC BY 4.0
- Attribution: "Meta and World Resources Institute (WRI). 2024/2025. High Resolution Canopy Height Maps (CHM v2). Source imagery © Maxar (Vivid2). Accessed 2027-01-02 from https://registry.opendata.aws/dataforgood-fb-forests. CC BY 4.0"
- Date: 2027-01-02. Script: `scripts/trees.py` (`python trees.py <tif> <outdir> <suffix>`).
- `trees.json`: **10097** tree tops, `[[lon, lat, height_m], ...]`, 6 decimals, sorted tallest first. Method: Gaussian blur σ 0.7 px, local maxima in a 3 m radius, height ≥ 2.5 m, then greedy by height keeping tops ≥ 3 m apart. Heights: median 7 m, 90th percentile 12 m, max 24 m (whole metres — the source is integer).
- `canopy/canopy_height.png`: the crop, 2098 × 1609, 8-bit grey, value = metres (so it looks almost black; multiply ×10 to view). `canopy/canopy_height.json` has the bounds (WGS84 and EPSG:3857). Rows/columns are on the Web Mercator grid, not plain lat/lon degrees.
- Caveats: it is a model from satellite images, not lidar. Dense wadi forest shows as a smooth blob, so tops there are spaced by the 3 m rule rather than real crowns. A mosaic seam is visible as a straight north–south step in the south-east part of the crop. Tall building edges can now and then give a false "tree" next to a wall.

## photos/ — reference photos of the houses

- Use: only as a look reference for the houses (materials, balconies, windows). Each photo keeps its own licence; if a picture is shown or reused, credit its author and licence from `photos.json`.
- Date: 2027-01-02. Scripts: `scripts/photos/` (Commons search, thumbnail sheets, final resize/blur).
- `photos.json`: file, lat, lon (from Commons, camera or object position), compass (none of them has one: null), author, licence, licence_url, page URL, title, date taken, whether something was blurred.
- Records: **40 images**, all from Wikimedia Commons, longest side 1000 px. Licences: CC BY-SA 3.0 / CC BY-SA 4.0 (one public domain). Attribution: "<author>, <licence>, via Wikimedia Commons" (page URL in the JSON). One author's Commons name is an e-mail address; it is written as `Eneemann (Wikimedia Commons user)`.
- Chosen by eye from thumbnail sheets: apartment houses and villas (Moshli's houses on Mahanayim, Guttel Levine house, 1950s blocks on HaNassi / HaZevi, the bank building on Moriah), the Templer / Arab-style stone houses (Beit Hecht, Keller house, the former Herzliya hotel on Keller/Habroshim), rubble-stone walls on HaZevi, and houses next to the Kababir mosque. Most are in the north-east part of the box (Carmel Center edge and Kababir), because Commons has almost nothing from the middle of Karmelia itself.
- Privacy: every picture was looked at. Readable car plates (12), a few faces of passers-by and a phone number on a sign were blurred by hand (`blurred` field). Pictures of events, people, interiors were left out.

Street photos in the box, per source:

| source | photos in the area | used |
|---|---|---|
| Wikimedia Commons (geosearch, all geotagged files) | 661 (incl. Category:Carmeliya) — but mostly landmarks, Nahal Siah, the mosque, Wikimania 2011 | 40 |
| Panoramax (api.panoramax.xyz `/api/search?bbox=`) | 0 (none even in a larger Haifa box; the API works, checked elsewhere) | 0 |
| KartaView (api.kartaview.org, CC BY-SA 4.0) | 23, in 2 sequences (2022, 2023), all dash-cam frames on the main roads / Carmel tunnels, no house facades | 0 |
| Mapillary | not tried: no token in the environment | — |
