# Example Ranch 3D builds (OpenDroneMap) in the Map layers card

Our own drone maps, built with OpenDroneMap (ODM), show up as 3D layers next
to the flat orthophoto layers. Every layer whose id starts with `odm-` (flat
`odm-preview-*` and 3D `odm-3d-*`) is listed in the **Ranch builds**
section of the Map layers card (`src/byrdit/basemap/overlayGroups.js`).

Each 3D layer has a toggle, an opacity slider, its version name (the layer
name), a canopy cut (Full model / Cut above 90 ft / Cut above 120 ft) and a
**Fly to** button. Fly to selects the Byrd-IT Open map first (as if its chip
had been pressed): close in, the Auto map would otherwise switch to Google 3D
and take the model away. Auto comes back with the Auto chip. The model is placed on the terrain automatically and is
drawn only while Byrd-IT Open is the map shown (Google 3D carries its own
buildings; the layer is removed while it is drawn and comes back after).

## Publish a build: one command

Run on any host with ssh to the source host and to S1 (the map store). The
tileset is streamed to S1, every file is SHA256-checked against the source,
every tile name is checked against what the GEV server will serve, and the
layer is added to `hires/m2/overlays.json` last (locked, unique temp file,
mode kept, fsync, atomic replace, backup `overlays.json.bak-odm3d-<stamp>`).
If that last step fails the script removes its own new folder, but only when
the manifest was read and does not list the id. No restart: GEV reads the
manifest on its own.

    python3 scripts/publish_odm_3d.py \
        --source S4:/srv/odm/data/<build-uuid> \
        --id odm-3d-<first 8 of uuid> \
        --name "Example Ranch shop area 3D (2026-10-31, 574 photos)" \
        --canopy-default-ft 90          # small shop-area builds; none for big ones

`--dry-run` prints the manifest entry and writes nothing to the map store (the
ground-height step passes the DTM through a temp file on S1, removed at once).
A model above
`--max-gb` (default 3) is refused until the owner has approved it
(`--allow-large`). Ids are never reused; a new build gets a new id. Logs go
to stdout and to syslog (tag `gev-publish-odm3d`), which Fleet ships to
Elasticsearch (`logs-journald.generic`: host.name, appname, priority,
message).

What the script fixes on the way: ODM writes the tile meshes with x east, y
north, z up but declares the bounding boxes as if they were Y-up. Cesium then
culls by boxes that do not enclose the mesh. The published `tileset.json` has
the boxes mapped to Z-up and `asset.gltfUpAxis: "Z"`; the original is kept as
`tileset.original.json` and no tile file is touched. The footprint and the
ground height come from the corrected boxes and the ODM DTM
(`odm_dem/dtm.tif`, median, 5% and 95% recorded).

## Publish a Gaussian splat

A splat is exported to a 3D Tiles directory and published by the same script.
That export is already Z-up, so the ODM bounding-box correction is not applied
and `tileset.json` is published exactly as exported. There is no ODM DTM in a
splat export, so the ground height must be given explicitly:

    python3 scripts/publish_odm_3d.py \
        --splat S4:/srv/splats/shop-2026-11/tileset \
        --ground-m 112.4 \
        --id odm-3d-9be42b4f \
        --name "Example Ranch shop area splat"

`--phone-splat` (also `--splat-phone` / `--phone-tileset`) publishes a second,
lighter tileset as `<id>-phone` and records `phone_archive`; the existing
Phone mode chip then picks it. The manifest entry carries `splat: true`; the
proxy and browser validator keep it as `model.splat`, and the panel uses it to
hide the canopy and opacity controls, which a splat surface does not have.

## How the canopy cut works

A level clipping plane in the tileset frame at `ground_m + cut` (90 ft =
27.43 m, 120 ft = 36.58 m). It is a view setting only: stored files never
change and "Full model" restores everything. One plane at the median ground
height cannot follow slopes: on the first two builds the ground varies by
13-20 m (5%-95%), so on a slope the true height above ground differs by about
that much.

## Server side

`/basemap/odm3d/<id>/<file>` is relayed from the S1 origin
(`GEV_BASEMAP_ODM3D_URLS`, default: the folder `GEV_BASEMAP_OVERLAYS_CONFIG`
is read from; with a file path and no URL set, 3D builds are not offered and a
warning is logged). A tile can be about 100 MB, so the route has its own time
limit, `GEV_BASEMAP_ODM3D_TIMEOUT_MS` (default 60000). Only plain files with a tile extension inside an offered build
are served; unknown ids and any other path are 404 without an upstream
request. Tile files are cached for 30 days, `tileset.json` for 60 s.

## Checks

    node --test src/byrdit/basemap/odm3d.test.mjs src/byrdit/basemap/odm3dSafety.test.mjs \
                src/byrdit/basemap/publishOdm3d.test.mjs
    QA_BASE_URL=http://127.0.0.1:4191 node scripts/qa-odm3d.mjs     # rendered proof
    QA_BASE_URL=http://127.0.0.1:4191 node scripts/qa-basemap-auto.mjs
