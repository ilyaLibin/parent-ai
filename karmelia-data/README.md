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
