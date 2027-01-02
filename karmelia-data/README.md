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
