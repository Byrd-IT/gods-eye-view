# Saved trips (Byrd-IT)

A trip file (GeoJSON, KML, KMZ or GPX) is uploaded once, stored on the server
under `~/gev-data/trips/`, and can be reopened after a page refresh. The Import
list shows this session's imported files and, under them, every saved trip,
marked `Saved · <owner>`. A saved trip is not drawn until it is opened.

Server: `server/byrdit/trips/` (`store.js`, `api.js`); routes under
`/api/byrdit/trips`. Data root `GEV_TRIPS_DIR`, default `~/gev-data/trips`.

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

// Every saved trip (v1: every user's), newest update first.
// [{ id, name, owner, created, updated, bytes, format, onAtLoad, meta? }]
const trips = await listTrips();

// Draw one through the same import pipeline as a dropped file, so
// show/hide, fly to and remove keep working. The trip's `onAtLoad` flag
// (settable on the server record) makes it draw when the page loads.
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

## Saving from the list

Every imported row has a Save action. It asks for a name and posts the file
back as it was imported (text, or base64 for KMZ). Delete is offered only on a
trip this caller owns, asks for a confirm, and is a soft delete: the server
moves the trip to `~/gev-data/trips/trash/`, it is never unlinked.

## Tests

`npm test` (the whole suite) or:

    node --import=./build/registerVue.js --test src/byrdit/trips/client.test.mjs
    node --import=./build/registerVue.js --test src/byrdit/tripsServer.test.mjs

Neither is a browser test: fetch, the file import handle and the prompts are
doubles.
