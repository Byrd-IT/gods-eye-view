# Site design (camera coverage) — design note, phase 1

Byrd-IT fork feature. Flag `GEV_BYRDIT_SITE_DESIGN=1` (default OFF): off means
no panel, no routes, no requests.

## Purpose

Place UniFi cameras on a customer site and see, on the ground and in 3D, what
each one covers, cut off by building walls, with estimated identification /
recognition / detection bands.

## What exists in the live code (read at c62d22791)

- Right rail: a `RailPanel` in `src/ui/views/ContextView.vue`, body filled by
  script; drone planner, trip planner and Sky use this.
- Drawing: drone planner `checkLayer.js` (camera pyramids, draped footprints),
  `areaEditTool.js` (drag handles), `obstacleLayer.pickTerrainLonLat` (click ->
  lon/lat from the terrain globe only, never the Google tiles).
- Store: `server/byrdit/planLibrary/store.js` `createStore({root})` (atomic
  writes, versions, trash) with identity from `X-GEV-User` via a trusted proxy.
  Site designs reuse that store with their own root.
- Buildings: our own OSM + Overture buildings layer is live on S4
  (`GEV_BASEMAP_BUILDINGS_URLS`, version ov2026-10-21.0-v5-add, 3D Tiles glb at
  zoom 12-14, ADD refinement). Each feature has `height`, `height_method`,
  `ground_elev`, `gers_id`; walls are vertical quads, so the footprint is the
  set of bottom edges. The server decodes those tiles for "pull buildings here"
  (not the Google tiles, not OpenStreetMap alone: Overture has far more rural
  buildings).

## Files

    config/byrdit/site-design/{settings,cameras}.json   defaults (data)
    server/byrdit/siteDesign/{index,api,config,buildings}.js
    src/byrdit/siteDesign/{flag,units,catalog,model,geometry}.js   pure
    src/byrdit/siteDesign/{client,ground}.js
    src/byrdit/siteDesign/{draw,tools}.js                Cesium
    src/byrdit/siteDesign/{panel,index}.js               panel and wiring
    src/ui/styles/site-design.css

Saved designs: `GEV_SITE_DESIGN_DIR` (default `~/gev-data/site-designs`)
`/<user>/<id>/meta.json` and `v/<n>.json`. Settings overrides:
`GEV_SITE_DESIGN_CONFIG_DIR` (default `~/gev-data/site-design-config`).

## Options

All in `config/byrdit/site-design/settings.json` unless noted. Override only the
keys you change in `~/gev-data/site-design-config/settings.json` (or
`cameras.json` there for the camera catalog). Overrides are read on each page
load: no restart. The flag and the two directories are environment variables and
need a restart.

| Option                                                 | Default                                          |
| ------------------------------------------------------ | ------------------------------------------------ |
| `GEV_BYRDIT_SITE_DESIGN` (.env)                        | off                                              |
| `GEV_SITE_DESIGN_DIR` (.env)                           | `~/gev-data/site-designs`                        |
| `GEV_SITE_DESIGN_CONFIG_DIR` (.env)                    | `~/gev-data/site-design-config`                  |
| camera catalog (`cameras.json`)                        | 12 models                                        |
| `units`                                                | ft                                               |
| `cameraDefaults.model / mountHeightFt / tiltDeg`       | g5-bullet / 12 / 30                              |
| `cameraLimits.min,maxMountHeightFt / min,maxTiltDeg`   | 1-100 / 0-90                                     |
| `buildingDefaults.wallHeightFt / wallType / wallTypes` | 16 / Metal / list of 6                           |
| `targetHeightFt`                                       | 0                                                |
| `maxRangeFt` (range drawn)                             | 300                                              |
| `rayStepDeg` (occlusion resolution)                    | 1                                                |
| `snapDistanceFt / snapOffsetFt / mountWallToleranceFt` | 6 / 0.5 / 1.5                                    |
| `handlePx`                                             | 16                                               |
| `pull.maxSpanFt / maxBuildings`                        | 2000 / 200                                       |
| `server.maxDesignBytes / maxTileBytes`                 | 1 MiB / 16 MiB                                   |
| `server.pullBudgetMs / bodyTimeoutMs`                  | 15000 / 15000                                    |
| `server.tileLevels / maxTilesPerLevel`                 | 12,13,14 / 16                                    |
| `server.maxPullBuildings / maxConcurrentPulls`         | 200 / 2                                          |
| `flyTo.heightFt / pitchDeg`                            | 1300 / -60                                       |
| `labels.color, background`                             | #ffffff, #0b1220                                 |
| `pull.minHalfSpanFt`                                   | 250                                              |
| `labels.fontPx`                                        | 13                                               |
| `bands[]` (label, pxPerFt, color, alpha)               | identification 76, recognition 38, detection 7.6 |
| `bandsEstimated / bandsSource`                         | true / IEC 62676-4 note                          |
| `coverage.color, alpha`                                | #00d4ff, 0.22                                    |
| `ir.color, widthPx`                                    | #ff4fd8, 2                                       |
| `building.color, wallAlpha, outlineColor`              | #d0d6dd, 0.35, #ffffff                           |
| `cameraColor / selectedColor`                          | #00d4ff / #ffffff                                |
| `volume.alpha, segments`                               | 0.1, 24                                          |

## Data model (schema 1, plain JSON; lengths in metres, angles in degrees)

    { "schema": 1, "kind": "gev-site-design", "name": "", "units": "ft",
      "anchor": { "lon": 0, "lat": 0 } | null,
      "buildings": [ { "id": "b1", "ring": [ {"lon":0,"lat":0}, ... ],   // open ring, 3..200 corners
          "wallHeightM": 4.9, "sourceHeightM": null, "heightMethod": null,
          "wallType": "Metal", "origin": "drawn" | "pulled", "sourceId": null,
          "groundM": null } ],
      "cameras": [ { "id": "c1", "model": "g5-bullet", "name": "G5 Bullet",
          "lon": 0, "lat": 0, "mountHeightM": 3.66, "headingDeg": 0,
          "tiltDeg": 30, "zoom": 0, "groundM": null } ],
      "view": { "coverage": true, "bands": true, "volumes": true, "names": true },
      "settingsVersion": 1 }

`heading` is compass (0 north, 90 east). `tilt` is degrees below horizontal
(0 level, 90 straight down). `zoom` 0 = wide, 1 = tele. `groundM` is terrain
height above the WGS84 ellipsoid from terrain data, never from Google tiles.

## Geometry (own maths)

Local east/north frame at the camera. Pinhole camera at height `h` above its
ground, target plane at height `t` (setting, default 0), `D = h - t`,
`th = tan(hfov/2)`, `tv = tan(vfov/2)`, tilt `a`. For ground azimuth `p`
relative to the heading, a ground point at range `r` is in the frame iff all
of these linear inequalities in `r` hold (so each ray's interval is exact):
r cos p cos a + D sin a > 0 (in front)
r cos p (tv cos a + sin a) + D (tv sin a - cos a) >= 0 (bottom edge)
r cos p (tv cos a - sin a) + D (tv sin a + cos a) >= 0 (top edge)
r (th cos p cos a - |sin p|) + th D sin a >= 0 (sides)
intersected with [0, maxRange]. The azimuth fan is
`max |atan2(th, cos a +- tv sin a)|` when `a + vfov/2 < 90`, else 180. Rays are
spaced `rayStepDeg` apart plus one just each side of every wall end.

Walls: each building edge is a segment with top `H` above the camera's ground
(`wallHeightM + building.groundM - camera.groundM`; 0 difference when either
ground is unknown). A ray hitting it at range `d` loses: nothing if `H <= t`;
everything beyond `d` if `H >= h`; else `[d, d*(h-t)/(h-H)]`. A building's
roof is not ground: a ray also loses the stretch inside a footprint, unless the
camera stands inside that footprint; when the ray starts on a wall of that
building the stretch begins at the camera itself. A wall within
`mountWallToleranceFt` of the camera is its mounting wall, so a camera within
that tolerance of the outline is mounted on it: the mounting wall is ignored
when the ray leads out of that building (probe point just beyond the tolerance
is outside the footprint), and stays opaque when the ray leads into it, so a
camera on a wall never covers the ground inside its own building and the far
walls still block. Only a camera more than the tolerance inside the outline is
indoors, and there it sees the floor.

Bands: `pxPerFt = width / (2 d tan(hfov/2))`, so `d = width / (2 pxPerFt
tan(hfov/2))` feet. `d` is a line-of-sight distance; on the ground it is the
range `sqrt(d^2 - (h - t)^2)`, or null when the sight line never reaches the
ground (`d <= |h - t|`). IR range is treated the same way. A null band or IR
range is never drawn: the polygons for it are skipped rather than placed at
the camera.

Known limits (phase 1): ground is flat between a camera and what it looks at
(only the camera/building ground difference is used); no lens distortion; a
building is one wall height all round; walls only, no vehicles, trees or racks.

## Interfaces (all modules are ES modules; JSDoc, no TypeScript)

### catalog.js (pure; imported by server and browser)

    validateCatalog(raw) -> { version, models: [{ id, name, resolution:{width,height},
        fov:{ wide:{h,v}, tele?:{h,v} }, irRangeM?, source }] }   throws Error naming model+field
    validateSettings(raw) -> settings (same shape as settings.json)   throws Error naming the key
    mergeSettings(defaults, override) -> object  (deep merge of plain objects; arrays and scalars replace;
        `__proto__`/`constructor`/`prototype` keys ignored)

Model `source` must start with https://techspecs.ui.com/.

### units.js (pure)

    FT_M = 0.3048; toM(value, 'ft'|'m'); fromM(metres, units); formatLength(metres, units, digits=0) -> "12 ft"|"3.7 m"

### model.js (pure)

    SCHEMA_VERSION = 1
    emptyDesign(settings) -> design
    readDesign(raw, settings) -> normalised copy (clamps numbers to limits, drops unknown keys,
        max 500 buildings, 200 corners each — a ring over the cap is dropped whole, not truncated —
        200 cameras, strings capped at 120, duplicate ids made unique as `b1-2`, `b1-3`, ...);
        throws DesignError (code 'bad-design' | 'newer-schema')
    nextId(list, prefix) -> "c3"
    nextCameraName(design, modelName) -> "G5 Bullet", then "G5 Bullet 2", "G5 Bullet 3" (first unused)

### geometry.js (pure; uses ../dronePlan/geo.js makeFrame)

    effectiveFov(model, zoom) -> { hfovDeg, vfovDeg }   // linear in focal length (1/tan(half angle)) wide->tele
    bandDistanceM(widthPx, hfovDeg, pxPerFt) -> metres (line of sight)
    groundRangeM(slantM, heightDiffM) -> sqrt(slant^2 - diff^2) | null   // null when the sight line never reaches the ground
    frameInterval({ phiRad, tiltRad, th, tv, dM, maxRangeM }) -> [r1, r2] | null
    pointInRing({x,y}, ringXY) -> boolean
    computeCoverage({ camera, model, buildings, settings }) -> {
        origin:{lon,lat}, headingDeg, heightM, targetHeightM, maxRangeM, fullCircle,
        rays: [{ phiDeg /* relative to heading, ascending */, intervals: [[r1,r2], ...] /* metres, ascending */ }],
        bands: [{ id, slantM, rangeM: number|null }]   // order of settings.bands (highest pxPerFt first)
        irRangeM: number|null             // ground range of the IR night range
    }
    coveragePolygons(coverage, { minM = 0, maxM = Infinity } = {}) -> [ [ {lon,lat}, ... ] ]
        // visible ground between those ranges; polygons never overlap each other
    aimFromPoint(camera, lonlat, targetHeightM) -> { headingDeg, tiltDeg }
    aimPoint(camera, targetHeightM, maxRangeM) -> {lon,lat}  // where the image centre meets the target plane
    snapToBuildings(point, buildings, { snapDistanceM, snapOffsetM }) -> { lon, lat, snapped, buildingId }
        // nearest edge within snapDistanceM; the result sits snapOffsetM OUTSIDE that building

### server /api/byrdit/site-design/* (JSON; no-store; only mounted when the flag is on)

    GET  /config               -> { settings, cameras }          (no identity needed; the only such route)
    GET  /me                   -> { library: false } | { library: true, user }
    GET  /designs              -> { designs: [meta] }
    POST /designs              { name, design }  -> 201 { meta }
    GET  /designs/:id          -> { meta, design }
    PUT  /designs/:id          { name?, design } -> { meta }
    DELETE /designs/:id        -> { meta }  (trash, 30 days)
    GET  /buildings?west=&south=&east=&north=
        -> { version, truncated, buildings: [ { ring:[{lon,lat}], heightM, heightMethod,
             sourceId, groundElevM, name } ] }   400 bad box/too large, 503 { error:'buildings-unavailable' }
        (identity required; GET only; truncated is also true when a tile level was skipped)

Designs routes need identity (401 {error:'no-identity'}); writes need the CSRF
header rule `admitsStateChange` from planLibrary/api.js. A user only ever sees
their own designs. Errors are { error, message }; never a path or upstream URL.

### client.js

    createSiteDesignClient({ fetchImpl }) -> { config(), me(), list(), create(name, design),
        open(id), save(id, design, name), remove(id), buildings({west,south,east,north}) }
    throws SiteDesignError { code, status }

### ground.js

    createGroundLookup({ viewer, cesium, fetchImpl }) -> async (points:[{lon,lat}]) => (number|null)[]
        // terrain provider (dronePlan/terrain.js style) when it is real terrain, else
        // GET /api/terrain/heights?points=lon,lat;lon,lat (64 per call) -> results[i].ellipsoid.
        // Never sampleHeight / clampToHeight / scene.pick. Never rejects.

### draw.js

    createSiteDesignLayer({ viewer, cesium }) -> {
        render({ design, coverages /* Map cameraId -> coverage */, settings, selected /* {kind,id}|null */,
                 draft /* [{lon,lat}] corners being drawn */ , labels /* {cameraName(c), buildingName(b)} */ }),
        handles() -> [{ kind:'camera'|'aim'|'corner', id, index?, lon, lat, heightM /* ellipsoid */ }],
        clear(), destroy() }

### tools.js

    createSiteDesignTools({ viewer, cesium, layer, handlePx, groundHintM /* () => number */, on: {
        place(p), drawPoint(p), drawClose(), drawCancel(), select({kind,id}|null),
        dragCamera(id,p), dragAim(id,p), dragCorner(buildingId,index,p), dragEnd() } }) ->
        { setMode('idle'|'draw'|'place'), mode(), destroy() }

### index.js

    initSiteDesign({ viewer /* what toolsCore passes to initDronePlan */, doc, fetchImpl }) -> handle | null (flag off)

## Known limits (phase 1)

- Occlusion uses building outlines, one flat wall height per building and the
  terrain height under the camera. No roofs, trees, vehicles or ground slope
  inside the viewed area.
- Coverage is sampled every `rayStepDeg`, so a gap narrower than that step can
  be missed.
- Identification, recognition and detection distances are estimates (IEC
  62676-4 pixel densities), not Ubiquiti smart-detection or motion ranges. IR
  range is the published figure and is not tested in the field.
- Building outlines and heights come from OSM and Overture and can be missing or
  wrong; draw or edit them by hand. One pull covers at most `pull.maxSpanFt`.
- A user sees only their own designs. No PDF export, materials list, import or
  cabling.
