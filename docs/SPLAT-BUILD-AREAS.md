# Splat build areas

A "splat build area" is a named patch of ground the owner marked on the map as
a place he wants a 3D Gaussian splat built from. Each area is a box or a
polygon drawn in the browser and saved by the map UI.

In God's Eye View the tool is the **Splat build areas** section of the Map
layers card in the right-side menu: Draw box or Draw shape, read the size in
acres while drawing, name it, Save. Saved areas are listed with name, acres,
date and who saved them, and each can be shown or hidden, flown to, renamed,
reshaped (Edit corners) or deleted after a confirm step.

Saving an area **never** starts, queues or requests a build. The server only
writes one JSON file per area; a separate build tool reads those files when it
is run. Nothing in this feature touches the build pipeline.

## Where the files live

One JSON file per area, named by its id:

```
<root>/<id>.json          live areas
<root>/deleted/<id>.json  removed areas, kept for the record
```

`<root>` is **outside the git checkout** so a deploy never touches it:

- default on S4: `~/gev-data/splat-areas`
- or set `GEV_SPLAT_AREAS_DIR` to an absolute path (a relative value is
  ignored and the default is used).

Directories are created `0700` and files `0600`. Writes are atomic: a temp
file in the same directory is fsynced and renamed into place. A temp file a
crashed write left behind (`*.tmp`, older than an hour) is swept the next time
the list is read.

## The file format

Schema `gev-splat-area/1`. Field names are the on-disk contract:

| field | meaning |
| --- | --- |
| `schema` | always `"gev-splat-area/1"` |
| `id` | `sa_` plus 16 lowercase hex characters; server-assigned |
| `name` | 1 to 120 characters |
| `note` | free text, up to 2000 characters (may be empty) |
| `created_at` | ISO 8601 UTC timestamp |
| `updated_at` | ISO 8601 UTC timestamp |
| `author` | user name that created the area |
| `updated_by` | user name that last changed it |
| `shape.kind` | `"box"` or `"polygon"` |
| `shape.ring` | 3 to 500 `{lon, lat}` points, not closed; a box has exactly 4, in SW, SE, NE, NW order |
| `acres` | planar area in acres, rounded to 2 decimals; server-computed |
| `bbox` | `{west, south, east, north}` from the ring |

Example file `sa_6f1c2d3a4b5e6f70.json` (a box near lon -94.95, lat 32.6):

```json
{
  "schema": "gev-splat-area/1",
  "id": "sa_6f1c2d3a4b5e6f70",
  "name": "South pasture",
  "note": "Build the barn and the fence line.",
  "created_at": "2026-11-25T18:42:07.000Z",
  "updated_at": "2026-11-25T18:42:07.000Z",
  "author": "byrdit",
  "updated_by": "byrdit",
  "shape": {
    "kind": "box",
    "ring": [
      { "lon": -94.95, "lat": 32.6 },
      { "lon": -94.94, "lat": 32.6 },
      { "lon": -94.94, "lat": 32.61 },
      { "lon": -94.95, "lat": 32.61 }
    ]
  },
  "acres": 257.24,
  "bbox": { "west": -94.95, "south": 32.6, "east": -94.94, "north": 32.61 }
}
```

The server owns `id`, `author`, `created_at`, `acres` and `bbox`; anything the
client sends for those is ignored. Unknown keys are ignored too. A polygon
must enclose more than 0.01 acre and no area may exceed 50,000 acres.

## Deleting

`DELETE` moves the file (atomic rename) to `<root>/deleted/<id>.json` and adds
`deleted_at` and `deleted_by` to it. Deleted files are kept; nothing is
unlinked. They no longer appear in the list.

## Who can change an area

Any signed-in user can read the list: areas are a shared to-do list for the
builds. Only the area's `author` may rename it, change its shape or delete it.
The admin (`GEV_ADMIN_USER`, default `byrdit`) may also change or delete any
area, because the admin owns the build work.

## API

All routes are under `/api/byrdit/splat-areas`. Identity comes only from the
`X-GEV-User` header set by the trusted proxy; without it, `/me` reports
`{ "areas": false }` and every other route answers `401`. Writes require
`X-Requested-With: gev` and, when an `Origin` is sent, a same-origin value.

| route | body | answer |
| --- | --- | --- |
| `GET /me` | | `{areas, user, admin}` or `{areas: false}` |
| `GET /` | | `{areas: [...]}` |
| `POST /` | `{name, note?, shape}` | `201 {area}` |
| `GET /:id` | | `{area}` |
| `PATCH /:id` | `{name?, note?, shape?}` (at least one) | `{area}` |
| `DELETE /:id` | | `{deleted: true, id}` |

The body limit is 256 KiB. Errors are JSON: validation problems are `400`,
permission is `403`, a missing area is `404`, and a full store is `409`.

## Reading it from a build tool

Read only the top-level `<root>/*.json` files. Ignore the `deleted/`
subfolder (deleted areas, kept for the record, are never builds) and any
`*.tmp` file, and
check `schema === "gev-splat-area/1"` before using a document. Skip a file you
cannot parse rather than failing the whole run. Read only; the build tool
should never write to this directory.

## How to undo

Deleting an area's file removes it from the list (they are plain files;
removing them does not affect the app). Saved areas can be deleted with
`rm ~/gev-data/splat-areas/sa_*.json` (and `~/gev-data/splat-areas/deleted/`). To remove this feature
from the running app, revert the deploy on S4:

```sh
cd ~/gods-eye-view
git reset --hard <rollback sha>
npm run build
sudo systemctl restart gods-eye-view
```

The data stays in `~/gev-data/splat-areas` across deploys, so a revert does
not delete any areas.
