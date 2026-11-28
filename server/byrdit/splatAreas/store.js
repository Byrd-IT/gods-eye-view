// Byrd-IT: named map areas the owner wants a 3D Gaussian splat built from.
//
//   <root>/<id>.json            one area per file (the on-disk contract)
//   <root>/deleted/<id>.json    removed areas, kept (never unlinked)
//
// <root> is OUTSIDE the git checkout (GEV_SPLAT_AREAS_DIR, default
// ~/gev-data/splat-areas) so a deploy never touches it and a build tool can
// read the JSON straight off disk. Saving an area here never starts, queues or
// requests a build: this module only stores files.
// Writes are atomic (temp file in the same directory, fsync, rename).

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
  existsSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { LibraryError } from '../planLibrary/store.js';

export const AREAS_DIR_ENV = 'GEV_SPLAT_AREAS_DIR';
export const SCHEMA = 'gev-splat-area/1';
export const MAX_AREAS = 1000;
export const MAX_RING_POINTS = 500;
export const MAX_NAME = 120;
export const MAX_NOTE = 2000;
export const MIN_ACRES = 0.01;
export const MAX_ACRES = 50_000;

const AREA_ID = /^sa_[0-9a-f]{16}$/;
const ACRE_M2 = 4046.8564224;
const DEG = Math.PI / 180;
const SWEEP_MS = 3_600_000;

export function defaultRoot(env = process.env) {
  const set = env?.[AREAS_DIR_ENV];
  return set && path.isAbsolute(set)
    ? set
    : path.join(homedir(), 'gev-data', 'splat-areas');
}

function atomicWrite(file, text) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  try {
    const dirFd = openSync(path.dirname(file), 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // Directory fsync is best effort (not supported everywhere).
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/** Longitude in (-180, 180]. 180 and -180 are the same meridian; 180 is kept. */
function wrapLon(lon) {
  const wrapped = ((lon % 360) + 360) % 360;
  return wrapped > 180 ? wrapped - 360 : wrapped;
}

/** Shortest signed longitude step from `fromDeg` to `toDeg`, in (-180, 180]. */
function deltaLon(fromDeg, toDeg) {
  return wrapLon(toDeg - fromDeg);
}

/** Metres per degree of latitude and longitude at `latDeg` (WGS84 series). */
function metersPerDegree(latDeg) {
  const phi = latDeg * DEG;
  const lat =
    111132.92 -
    559.82 * Math.cos(2 * phi) +
    1.175 * Math.cos(4 * phi) -
    0.0023 * Math.cos(6 * phi);
  const lon =
    111412.84 * Math.cos(phi) -
    93.5 * Math.cos(3 * phi) +
    0.118 * Math.cos(5 * phi);
  return { lat, lon };
}

function cleanName(raw, { required = false } = {}) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) {
    if (required) {
      throw new LibraryError('name-required', 'An area needs a name');
    }
    return '';
  }
  return name.slice(0, MAX_NAME);
}

function cleanNote(raw) {
  return typeof raw === 'string' ? raw.trim().slice(0, MAX_NOTE) : '';
}

/** Validate and normalise a shape (kind plus a not-closed ring of points). */
function cleanShape(raw) {
  const bad = () => new LibraryError('bad-shape', 'The area shape is invalid');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad();
  const kind = raw.kind;
  if (kind !== 'box' && kind !== 'polygon') throw bad();
  const ring = raw.ring;
  if (!Array.isArray(ring)) throw bad();
  if (ring.length < 3 || ring.length > MAX_RING_POINTS) throw bad();
  if (kind === 'box' && ring.length !== 4) throw bad();
  const points = ring.map((point) => {
    if (!point || typeof point !== 'object' || Array.isArray(point)) {
      throw bad();
    }
    const { lon, lat } = point;
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw bad();
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw bad();
    return { lon, lat };
  });
  return { kind, ring: points };
}

/**
 * Acres and a bounding box for a ring. A local east/north metre frame is
 * centred on the ring's mean lat/lon; longitudes are unwrapped around the
 * first point so a ring near the antimeridian stays in one piece. The ring is
 * not closed, so the shoelace wraps the last point back to the first.
 */
function areaGeometry(shape) {
  const ring = shape.ring;
  const lon0 = ring[0].lon;
  const unwrapped = ring.map((point) => lon0 + deltaLon(lon0, point.lon));
  const meanLat = ring.reduce((sum, point) => sum + point.lat, 0) / ring.length;
  const meanLon =
    unwrapped.reduce((sum, lon) => sum + lon, 0) / unwrapped.length;
  const m = metersPerDegree(meanLat);
  const xy = ring.map((point, i) => ({
    x: (unwrapped[i] - meanLon) * m.lon,
    y: (point.lat - meanLat) * m.lat,
  }));
  let twice = 0;
  for (let i = 0; i < xy.length; i += 1) {
    const a = xy[i];
    const b = xy[(i + 1) % xy.length];
    twice += a.x * b.y - b.x * a.y;
  }
  const m2 = Math.abs(twice) / 2;
  const acres = Math.round((m2 / ACRE_M2) * 100) / 100;
  const bbox = {
    west: wrapLon(Math.min(...unwrapped)),
    south: Math.min(...ring.map((point) => point.lat)),
    east: wrapLon(Math.max(...unwrapped)),
    north: Math.max(...ring.map((point) => point.lat)),
  };
  return { acres, bbox };
}

function checkAcres(acres) {
  if (!(acres > MIN_ACRES)) {
    throw new LibraryError('too-small', 'The area is too small');
  }
  if (acres > MAX_ACRES) {
    throw new LibraryError('too-large', 'The area is too large');
  }
}

function cleanCreate(body) {
  const name = cleanName(body?.name, { required: true });
  const note = cleanNote(body?.note);
  const shape = cleanShape(body?.shape);
  const { acres, bbox } = areaGeometry(shape);
  checkAcres(acres);
  return { name, note, shape, acres, bbox };
}

/** The subset a PATCH may carry; only keys present are returned. */
function cleanUpdate(body) {
  const out = {};
  if (body?.name !== undefined) {
    out.name = cleanName(body.name, { required: true });
  }
  if (body?.note !== undefined) out.note = cleanNote(body.note);
  if (body?.shape !== undefined) {
    out.shape = cleanShape(body.shape);
    Object.assign(out, areaGeometry(out.shape));
    // A reshape is held to the same size limits as a new area.
    checkAcres(out.acres);
  }
  if (!Object.keys(out).length) {
    throw new LibraryError('nothing-to-change', 'Nothing to change');
  }
  return out;
}

/** A document good enough to show: the schema, its own id and a shape. */
function isArea(doc, id) {
  return (
    Boolean(doc) &&
    typeof doc === 'object' &&
    !Array.isArray(doc) &&
    doc.schema === SCHEMA &&
    doc.id === id &&
    typeof doc.updated_at === 'string' &&
    Boolean(doc.shape) &&
    typeof doc.shape === 'object' &&
    Array.isArray(doc.shape.ring)
  );
}

export function createStore({
  root = defaultRoot(),
  now = () => Date.now(),
  newId = () => `sa_${randomBytes(8).toString('hex')}`,
} = {}) {
  const base = path.resolve(root);
  const deletedDir = path.join(base, 'deleted');
  const iso = (ms) => new Date(ms).toISOString();

  function areaFile(id) {
    if (typeof id !== 'string' || !AREA_ID.test(id)) {
      throw new LibraryError('not-found', 'No such area', 404);
    }
    return path.join(base, `${id}.json`);
  }

  function loadArea(id) {
    const file = areaFile(id);
    let doc;
    try {
      doc = readJson(file);
    } catch (error) {
      // A missing file, or one that is not JSON (a hand edit gone wrong),
      // is no area; the list skips the same files.
      if (error?.code === 'ENOENT' || error instanceof SyntaxError) {
        throw new LibraryError('not-found', 'No such area', 404);
      }
      throw error;
    }
    if (!isArea(doc, id)) {
      throw new LibraryError('not-found', 'No such area', 404);
    }
    return doc;
  }

  function liveIds() {
    let names;
    try {
      names = readdirSync(base);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    return names
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -5))
      .filter((id) => AREA_ID.test(id));
  }

  function canChange(who, doc, admin) {
    if (doc.author !== who && !admin) {
      throw new LibraryError('forbidden', 'Not your area', 403);
    }
  }

  /** Temp files a crashed write left behind (older than an hour). */
  function sweepTmp() {
    let names;
    try {
      names = readdirSync(base);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    const cutoff = Date.now() - SWEEP_MS; // file mtimes are real time
    for (const name of names) {
      if (!name.endsWith('.tmp')) continue;
      try {
        const file = path.join(base, name);
        if (statSync(file).mtimeMs < cutoff) rmSync(file, { force: true });
      } catch {
        // removed meanwhile
      }
    }
  }

  return {
    root: base,

    /** Every valid area file, newest updated_at first. Garbage is skipped. */
    list() {
      sweepTmp();
      const out = [];
      for (const id of liveIds()) {
        let doc;
        try {
          doc = readJson(path.join(base, `${id}.json`));
        } catch {
          continue;
        }
        if (!isArea(doc, id)) continue;
        out.push(doc);
      }
      out.sort((a, b) =>
        a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0,
      );
      return out;
    },

    get(id) {
      return loadArea(id);
    },

    create(user, body) {
      const clean = cleanCreate(body);
      if (liveIds().length >= MAX_AREAS) {
        throw new LibraryError(
          'too-many',
          'Too many areas: delete some first',
          409,
        );
      }
      // 64 random bits; still, never write over an area that has the id.
      let id = newId();
      for (
        let i = 0;
        !AREA_ID.test(id) ||
        existsSync(path.join(base, `${id}.json`)) ||
        existsSync(path.join(deletedDir, `${id}.json`));
        i += 1
      ) {
        if (i >= 8) {
          throw new LibraryError('internal', 'No free area id', 500);
        }
        id = newId();
      }
      const time = iso(now());
      // The server owns the identity and the measurements; any client-sent
      // id/author/acres/created_at is ignored (unknown keys are dropped).
      const area = {
        schema: SCHEMA,
        id,
        name: clean.name,
        note: clean.note,
        created_at: time,
        updated_at: time,
        author: user,
        updated_by: user,
        shape: clean.shape,
        acres: clean.acres,
        bbox: clean.bbox,
      };
      atomicWrite(path.join(base, `${id}.json`), JSON.stringify(area, null, 1));
      return area;
    },

    update(user, id, body, { admin = false } = {}) {
      const area = loadArea(id);
      canChange(user, area, admin);
      const clean = cleanUpdate(body);
      const updated = {
        ...area,
        ...clean,
        updated_at: iso(now()),
        updated_by: user,
      };
      atomicWrite(
        path.join(base, `${id}.json`),
        JSON.stringify(updated, null, 1),
      );
      return updated;
    },

    remove(user, id, { admin = false } = {}) {
      const area = loadArea(id);
      canChange(user, area, admin);
      const target = path.join(deletedDir, `${id}.json`);
      mkdirSync(deletedDir, { recursive: true, mode: 0o700 });
      // Move first (one atomic rename out of the live list), then record who
      // removed it. The file is kept; nothing is ever unlinked.
      renameSync(areaFile(id), target);
      const removed = {
        ...area,
        deleted_at: iso(now()),
        deleted_by: user,
      };
      atomicWrite(target, JSON.stringify(removed, null, 1));
      return removed;
    },
  };
}
