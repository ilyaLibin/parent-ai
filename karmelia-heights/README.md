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
