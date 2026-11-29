# Saved trips (Byrd-IT)

A trip file (GeoJSON, KML, KMZ or GPX) is uploaded once, stored on the server
under `~/gev-data/trips/`, and can be reopened after a page refresh. The Import
list shows this session's imported files, then saved trips: the caller's own
first, then a **Shared with me** group. A saved trip is not drawn until it is
opened (or its record says `onAtLoad`).

Server: `server/byrdit/trips/` (`store.js`, `api.js`); routes under
`/api/byrdit/trips`. Data root `GEV_TRIPS_DIR`, default `~/gev-data/trips`.

## Who sees what

| | list | open | rename / replace / delete / share | copy |
|---|---|---|---|---|
| owner | yes | yes | yes | yes (their own) |
| a name in `sharedWith` | yes, marked `shared: true` | yes | no (403) | yes, a linked copy |
| the admin (`GEV_ADMIN_USER`, default `byrdit`) | `?scope=all` only | yes | no (403) | no (403) |
| anyone else | not listed | 404 | 404 | 404 |

A trip is `{ id, name, owner, created, updated, bytes, format, onAtLoad,
sharedWith[], copiedFrom?, meta? }`. `copiedFrom` is `{ tripId, owner, name }`
and is only ever set by the copy route. A copy is a new trip owned by the
recipient; the original is not touched (byte for byte, record included).

Identity is the plan library's rule, unchanged: `X-GEV-User` counts only from a
trusted proxy peer (`server/byrdit/planLibrary/identity.js`). With no identity
(GEV opened by direct LAN address) the caller is `local`: it sees and owns only
`local` trips and cannot share.

### Sharing

`GET /api/byrdit/trips/users` returns the login names a trip may be shared with,
read from a names-only JSON array at `~/gev-data/trips/users.json` (missing file
= no names, so nothing can be shared). `PUT /:id` with `{ sharedWith: [...] }`
refuses any name that is not in that file and any name the plan library's user
rule rejects — a malformed name is refused, never repaired. `sharedWith: []`
un-shares.

The client's picker is one prompt that lists the server's names (comma
separated); it refuses an unknown name before sending, and the server checks
again.

## What the planner can call

```js
import {
  saveTripFromGeoJSON,
  listTrips,
  openTrip,
} from '../byrdit/trips/index.js';

// Save a finished plan. `geojson` is a FeatureCollection (or its text);
// `meta` is the planner's own inputs and is stored with the trip.
const trip = await saveTripFromGeoJSON('Orange Beach Dec 1', geojson, {
  start: '2026-12-01T07:30:00-06:00',
  legs: 12,
});

// The trips this caller may see (own + shared with them), newest first.
const trips = await listTrips();

// Draw one through the same import pipeline as a dropped file, so
// show/hide, fly to and remove keep working.
await openTrip(trips[0].id);
```

`window.__gevGeoImport` also exposes `importFiles`, `list`, `flyTo`,
`setVisible`, `remove` and `source(id)` (the File an import was read from).

## Trip styling

A trip whose features carry a `kind` (`launch`, `via-aton`, `via-pass`,
`via-gulf`, `primary`, `leg-scout`, `arrow-out`, `arrow-ret`, `track-out`,
`track-return`) and a `color` is imported as KML built from the GeoJSON
(`styling.js`): the `kind` sets the pin scale and the line width, `color`
colours the line, and an arrow's `heading` turns its pin. Point colour is not
applied — KML pins fall back to the default pin bitmap, which does not take a
per-pin tint. Any other file is imported exactly as before.

## Saving and deleting

Every imported row has a Save action; it asks for a name and posts the file back
as it was imported (text, or base64 for KMZ). Delete is offered only on a trip
the caller owns, asks for a confirm, and is a soft delete: the server moves the
trip to `~/gev-data/trips/trash/`, it is never unlinked.

## Tests

    node --import=./build/registerVue.js --test src/byrdit/trips/client.test.mjs
    node --import=./build/registerVue.js --test src/byrdit/tripsServer.test.mjs

Neither is a browser test: fetch, the file import handle and the prompts are
doubles. See `server/byrdit/trips/SEED.md` for adding the example trip.
