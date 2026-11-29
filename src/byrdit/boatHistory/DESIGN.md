# Boat history (card t_18bdc983) — design contract

Owner go: "Go: build all four now" (Brandon, 2026-11-28 19:43 CST). ADD-ON / PRODUCTION CODE.
Worktree: S4 `~/gev-work-boathistory-20261128`, branch `gev-boathistory-20261128`, base `3e716a0a5` (live main).
NOT allowed: changing vessel data or the live vessels layer; new ES keys; unbounded ES queries.

Four parts: (1) boat finder pop-up over the boat directory, (2) shared boat list + per-user
ticked selection, (3) boat history spots tool, (4) "use as marks" for the trip planner + GPX /
save as trip.

## Data (live facts, 2026-11-28)

- Positions: data streams `gev-history-vessels-noaa` (NOAA archive, 2024-10..2026-06, growing back
  to 2022-11) and `gev-history-vessels` (live AISStream, 2026-10-12..now). Fields: `@timestamp`,
  `mmsi` (keyword), `location` (geo_point), `sog_kn` (float), `cog_deg`, `heading_deg`,
  `nav_status`, `moving`, `source`. Reports are thinned: ~1 per 15-20 min when stopped, ~1 per
  1.5-2 min when moving. Annie Girl 369112000 has ~73k reports over 2 years.
- ALWAYS filter by an mmsi list AND a time range; query the two streams SEPARATELY (never the
  comma pair) — big aggregations 504 at the proxy.
- Directory: index `gev-history-vessel-directory` (built by ops-infra card t_d4b326f7; may not exist yet,
  and the GEV reader key may not be allowed to read it). One doc per mmsi. Expected fields (reader
  must be tolerant, see `directoryDoc.js`): `mmsi`, `name` (keyword, lowercase normalizer),
  `names[] {name, first_seen, last_seen}`, `call_sign`, `imo`, `type_code`, `type_name`,
  `length_m`, `length_ft`, `width_m`|`width`, `flag`|`flag_country`, `transceiver_class`,
  `first_seen`, `last_seen`, `days_seen`, `last_position`|`last_location`|`position` (geo_point).
- ES access: ONLY the existing reader client `createHistoryEsClient(esConfigFromEnv(env))` from
  `src/byrdit/history/historyEs.js` (key `gev-history-reader`). Its index allow-list
  (`HISTORY_INDICES`) gets three new entries: `vesselsLive: 'gev-history-vessels'`,
  `vesselsNoaa: 'gev-history-vessels-noaa'`, `vesselDirectory: 'gev-history-vessel-directory'`.
  Nothing else in that file changes.

## Pure modules (src/byrdit/boatHistory/, browser-safe, no DOM, no network)

### spots.js

Units: time in ms since epoch, distances in nautical miles (nm), speeds in knots.
`export const DEFAULTS = Object.freeze({ stopMaxKn: 0.25, minKn: 2, maxKn: 6, minMinutes: 10,
  maxGapMinutes: 30, driftSplitNm: 0.5, clusterNm: 0.1, homeNm: 1.0, homeCellNm: 0.25,
  maxSpots: 200, trackMaxPoints: 5000, trackBreakMinutes: 120 })`
`export const GULF_BBOX = Object.freeze([-98.0, 17.5, -80.0, 31.0])` // [west, south, east, north]

- `distanceNm(lat1, lon1, lat2, lon2)` haversine, earth radius 3440.065 nm.
- `inBand(sog, band)`: band = `{ mode: 'stopped', stopMaxKn }` -> `sog <= stopMaxKn`;
  `{ mode: 'band', minKn, maxKn }` -> `minKn <= sog <= maxKn`. Non-finite sog -> false.
- `segmentVisits(reports, band, opts)`: `reports` = one boat's array of `{ t, lat, lon, sog }`
  sorted by t (the function sorts a copy if not sorted and drops non-finite lat/lon/t).
  A visit is a run of consecutive IN-BAND reports where:
  - each step from the previous in-band report is <= `maxGapMinutes`;
  - an out-of-band report ends the run;
  - a report farther than `driftSplitNm` from the run's FIRST report ends the run and starts a new
    one at that report.
    Visit = `{ start, end, n, lat, lon, minutes }` with lat/lon the plain mean of the run's reports
    and minutes = (end-start)/60000. Keep only visits with `minutes >= minMinutes`.
- `homePosition(reports, opts)`: run `segmentVisits` with `{mode:'stopped', stopMaxKn:
opts.stopMaxKn}` and `minMinutes: opts.minMinutes`; bucket the visits into a square grid of
  `homeCellNm` (cell = floor(lat*60/homeCellNm), floor(lon*60*cos(lat0)/homeCellNm), lat0 = 30°
  fixed is fine for the Gulf but use cos of the visit's own latitude); the cell with the most
  total minutes wins; home = minutes-weighted mean of that cell's visits;
  returns `{ lat, lon, hours }` or null when total stopped time < 60 min.
- `computeSpots(reportsByMmsi, params)`: `reportsByMmsi` is `Map|object mmsi -> reports[]`;
  `params` = DEFAULTS merged with `{ band, minMinutes, clusterNm, homeNm, ... }`.
  Steps: per boat -> home = homePosition (always computed from STOPPED visits, whatever the band);
  visits = segmentVisits(band); a visit whose centre is within `homeNm` of that boat's home is
  EXCLUDED (counted in `excludedHome`). Then cluster ALL boats' kept visits: sort visits by minutes
  desc; leader clustering — a visit joins the first existing spot whose LEADER centre is within
  `clusterNm`, else it starts a new spot (use a grid index with cell = clusterNm for speed).
  Spot = `{ id: 'spot-<rank>', rank, lat, lon (minutes-weighted mean of its visits), visits,
hours (sum, 2 decimals), boats: [mmsi sorted], boatCount, first (min start), last (max end),
perBoat: { [mmsi]: { visits, hours } }, score }`.
  Score (the UI states it): `score = (visits + hours) * (1 + 0.5 * (boatCount - 1))`; sort by score
  desc, then visits desc, then hours desc, then first asc; rank 1..N; return at most `maxSpots`.
  Returns `{ spots, boats: { [mmsi]: { reports, visits, excludedHome, home } }, totalVisits }`.
- `thinTrack(reports, { maxPoints, breakMinutes })` -> `[[ [lon,lat,t], ... ], ...]` (segments
  broken at gaps > breakMinutes; every k-th point kept so the total <= maxPoints; first and last
  point of each segment kept).

### export.js

- `spotsToMarks(spots)` -> planner Mark shape (see the planner's `reefs.js`):
  `{ name: 'Boat spot #<rank>', lat, lon, coord: [lon, lat], depthFt: null, struct: 'boat-watch',
source: 'boatWatch', rank, visits, hours, boatCount, boats, first, last }`.
- `spotsToGpx(spots, { title, boatNames })` -> GPX 1.1 string; one `<wpt>` per spot, `<name>BW
01</name>` (2-digit rank), `<desc>` "visits N, hours H, boats B (names), first YYYY-MM-DD, last
  YYYY-MM-DD"; XML-escape every text; 6 decimals for lat/lon.
- `spotsToGeoJson(spots, { track, boatNames })` -> FeatureCollection: Point per spot with
  properties `{ name, rank, visits, hours, boats, first, last, 'marker-color', 'marker-size',
description }` (top 10 red/large, rest orange/medium) and optional LineString per track segment
  (stroke '#00bcd4'). description is plain text (escaped), no HTML from data.
- `gpxFileName(title)`.

### directoryDoc.js

- `normalizeDirectoryDoc(hit)` -> `{ mmsi, name, names, callSign, imo, typeCode, typeName,
lengthM, lengthFt, widthM, flag, transceiverClass, firstSeen, lastSeen, daysSeen,
lastPosition: {lat,lon}|null }` tolerant of the alternatives above; `typeName` falls back to
  `aisTypeName(typeCode)`; `lengthFt` falls back to `lengthM * 3.28084` (1 decimal); geo_point may
  be `{lat,lon}`, `[lon,lat]`, `"lat,lon"` or WKT `POINT (lon lat)`.
- `aisTypeName(code)`: AIS ship type code -> plain name (30 Fishing, 31/32 Towing, 33 Dredging,
  34 Diving, 35 Military, 36 Sailing, 37 Pleasure craft, 40-49 High-speed craft, 50 Pilot,
  51 Search and rescue, 52 Tug, 53 Port tender, 55 Law enforcement, 60-69 Passenger,
  70-79 Cargo, 80-89 Tanker, 90-99 Other; else null).
- `MMSI = /^\d{9}$/`, `cleanMmsi(raw)` -> string|null.

## Server (server/byrdit/boats/)

Prefix `/api/byrdit/boats`. Identity = the trips rule: `libraryIdentity(req, env)` from
`server/byrdit/planLibrary/identity.js` (X-GEV-User honoured only from GEV_TRUSTED_PROXIES); no
identity -> caller `local` (not admin). Every non-GET needs `admitsStateChange(req)` (from
`server/byrdit/planLibrary/api.js`): header `X-Requested-With: gev` + same Origin. Errors are
`{ error: '<code>', message }` with fixed messages; never echo input or internals.
Store root: `GEV_BOATS_DIR` or `~/gev-data/boats` (dir 0700, files 0600, atomic tmp+rename).

| Route                                                                                 | Answer                                                                                                                                   |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /me`                                                                             | `{ user, admin, directory: 'ready'                                                                                                       | 'loading' | 'unreadable' | 'off' }` |
| `GET /list`                                                                           | `{ boats: [{ mmsi, name, addedBy, addedAt, canRemove }], selected: [mmsi] }` active only; admin `?removed=1` adds `removed: [...]`       |
| `POST /list` `{ mmsi, name? }`                                                        | 201 `{ boat }`; already active -> 200 `{ boat, existed: true }`; a removed one is re-activated (old record kept in `previous[]`, max 10) |
| `POST /list/bulk` `{ boats: [{mmsi,name?}] }` (<= 50)                                 | `{ added: [...], existed: [...], refused: [...] }`                                                                                       |
| `DELETE /list/:mmsi`                                                                  | soft delete `removedBy/removedAt`; only the adder or the admin, else 403 `forbidden`; `seed` boats only by the admin                     |
| `PUT /selection` `{ mmsi: [...] }` (<= 50, active list members only, unknown dropped) | `{ selected }` stored in `selections/<user>.json`                                                                                        |
| `GET /directory/search?q=&type=&flag=&lenMin=&lenMax=&seenSince=&area=view            | gulf&bbox=w,s,e,n&reports=1&sort=name                                                                                                    | length    | lastSeen     | daysSeen | type | flag&dir=asc | desc&limit=` | `{ status, boats: [normalized + reportCount?], total }`; limit <= 100 (default 50) |
| `GET /directory/facets`                                                               | `{ status, types: [{name,count}], flags: [{name,count}] }`                                                                               |
| `POST /history` body below                                                            | result below                                                                                                                             |

Directory status: index missing (search answers 0 shards / index_not_found) -> `loading`;
403/`es_403` -> `unreadable`; ES not configured -> `off`. `reports=1` with an area: for the (<= 100)
directory hits run, on EACH stream separately, a size-0 `terms` agg on mmsi (size = hit count)
filtered by those mmsi + area bbox + `@timestamp >= seenSince or now-365d`; keep only hits with a
count > 0 and add `reportCount`.

Seed (created once, when list.json does not exist): Annie Girl 369112000, Lady D 367162710,
Sea Pearl 303421000, `addedBy: 'seed'`.

### POST /history

Body: `{ mmsi: [..] (1..10, active list or any valid mmsi), from: 'YYYY-MM-DD', to:
'YYYY-MM-DD' (to >= from, span <= 366 days), band: { mode: 'stopped', stopMaxKn } |
{ mode: 'band', minKn, maxKn }, minMinutes (1..720), clusterNm (0.02..2), homeNm (0..10),
area: { kind: 'view'|'gulf', bbox: [w,s,e,n] }, trackMmsi? }`. All numbers range-checked;
`gulf` uses GULF_BBOX regardless of the bbox sent.
Work: for each stream separately, `searchAll(index, { query: bool filter [terms mmsi, range
@timestamp, geo_bounding_box location], _source: ['@timestamp','mmsi','location','sog_kn'],
sort: [{'@timestamp':'asc'}], maxRows: 400000 })`; and one size-0 search per stream for report
counts per boat (terms mmsi, with a `filter` sub-agg for the area). Merge the streams per boat,
sort by t, drop a report within 1 s of the previous one. Then `computeSpots`. Limits: 1 job per
user at a time (429 `busy`), 2 jobs globally (429 `busy`), 10 jobs per user per minute (429
`rate`). Small LRU cache (20 results, 10 min) keyed by the normalized body.
Answer: `{ spots, boats: [{ mmsi, reports: { noaa, live, inArea }, visits, excludedHome, home }],
track: segments|null, truncated, rules: { band, minMinutes, maxGapMinutes, driftSplitNm,
clusterNm, homeNm, score: '(visits + hours) x (1 + 0.5 x (boats - 1))', harbour: 'Stops within
<homeNm> nm of each boat\'s most-used stopped spot are left out (GEV has no harbour polygons)' },
timings: { esMs, computeMs, totalMs, rows } }`. ES failure -> 503 `history_unavailable`.

## Browser (src/byrdit/boatHistory/)

- `client.js`: `createBoatsClient({ fetchImpl })` -> me, list, add, addMany, remove, select,
  search, facets, history; writes send `X-Requested-With: gev`; errors `BoatsError(code,status)`
  with the server code only.
- `finder.js`: the pop-up (modal dialog) — search box (name prefix / call sign / MMSI), type and
  flag dropdowns (facets), length ft min/max, last seen since, area any / map view / Gulf with
  "has reports there", sort + direction; rows: tick, name, type, length, flag, last seen, days
  seen, Add; "Add ticked". Directory `loading` -> "Boat directory still loading — add a boat by its
  9-digit MMSI"; `unreadable` -> "Boat directory is not readable yet".
- `panel.js`: rail card BOAT HISTORY (`boat-history-panel`, right after drone-plan-panel): the
  shared list with my ticks (saved per user), Find boats, the history form, results (per-boat
  report counts, ranked spots list with a card per spot, track for one boat), honest lines:
  "Data covers US waters only before 2026-10-12", "Boats that report rarely or switch the
  transponder off show little", the harbour rule and the score formula, "No depth layer in GEV
  yet". Buttons: Use as marks, Download GPX, Save as trip.
- Map: spots (and the track) are drawn as one GeoJSON file through the page's file import
  (`geoFileImport.importFiles([file])`), replaced on each run.
- Use as marks: `window.__gevBoatWatch = { marks(): Mark[], spots(), subscribe(fn) }` and a
  `gev:boat-watch-spots` CustomEvent on window with `{ detail: { marks } }`. The trip planner's
  `candidatesFor('boatWatch')` reads `globalThis.__gevBoatWatch?.marks()`.
- Save as trip: `POST /api/byrdit/trips` `{ name, format: 'gpx', content }` with the trips
  client's headers; 404 -> "Saved trips are not on this server yet" (planner branch not merged).

## Review follow-ups (round 2, 2026-11-28)

- A map view that meets the Gulf at all (inside it, or only partly overlapping it) pulls the union of the view and the Gulf (still mmsi + time bounded), so each boat's home dock is found even when the view leaves it out; only visits whose centre is inside the view become spots (`computeSpots` `areaBox`, counted as `outsideArea` otherwise), and the optional track is clipped to the view. A view that does not meet the Gulf is pulled as it is.
- `reports=1` directory answers give `total` = the boats left after the reports check.
- The card refuses more than 10 ticked boats before calling the server; a failed map draw keeps the previous layer; the finder offers add-by-MMSI whenever the directory cannot be searched (loading, unreadable, off).
