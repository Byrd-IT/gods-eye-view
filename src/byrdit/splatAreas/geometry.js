/**
 * Splat build areas: the pure geometry behind the panel. An area's shape is
 * `{kind: 'box'|'polygon', ring: [{lon, lat}, ...]}` (the ring is not closed;
 * a box ring is its four corners SW, SE, NE, NW). These helpers turn the
 * drawing tools' output into that shape and back, measure acres and pick a
 * default name. No Cesium, no DOM.
 */
import { msg } from '../../i18n/index.js';
import {
  deltaLon,
  lonSpanDeg,
  makeFrame,
  metersPerDegree,
  shorterLonEdges,
  wrapLon,
} from '../dronePlan/geo.js';

export const SQ_M_PER_ACRE = 4046.8564224;
/**
 * Box side limits, metres. The same as the Drone Flight Plan's (its corner
 * editor reshapes areas and holds them to these), so an area that can be
 * drawn can also be edited.
 */
export const MIN_BOX_SIDE_M = 20;
export const MAX_BOX_SIDE_M = 3000;
/** The server refuses more than this; the panel says so before it asks. */
export const MAX_ACRES = 50_000;
export const MAX_NAME_LENGTH = 120;

const finite = (p) =>
  Number.isFinite(p?.lon) &&
  Number.isFinite(p?.lat) &&
  Math.abs(p.lon) <= 180 &&
  Math.abs(p.lat) <= 90;

/** A clean copy of a ring of `{lon, lat}` points, or null when one is bad. */
export function cleanRing(ring) {
  if (!Array.isArray(ring)) return null;
  const out = ring.map((p) => ({ lon: Number(p?.lon), lat: Number(p?.lat) }));
  return out.every(finite) ? out : null;
}

/**
 * Acres inside a ring (shoelace in a local east/north metre frame). Zero for
 * fewer than three good points. Rings crossing ±180 are measured the short
 * way round.
 */
export function ringAcres(ring) {
  const points = cleanRing(ring);
  if (!points || points.length < 3) return 0;
  const lon0 = points[0].lon;
  const lons = points.map((p) => lon0 + deltaLon(lon0, p.lon));
  const meanLon = lons.reduce((s, v) => s + v, 0) / lons.length;
  const meanLat = points.reduce((s, p) => s + p.lat, 0) / points.length;
  const frame = makeFrame(wrapLon(meanLon), meanLat);
  const xy = points.map((p) => frame.toXY(p.lon, p.lat));
  let twice = 0;
  for (let i = 0; i < xy.length; i += 1) {
    const a = xy[i];
    const b = xy[(i + 1) % xy.length];
    twice += a.x * b.y - b.x * a.y;
  }
  return Math.abs(twice) / 2 / SQ_M_PER_ACRE;
}

/** The four corners of a degrees box, SW, SE, NE, NW. */
export function boxRing(box) {
  const { west, south, east, north } = box;
  return [
    { lon: west, lat: south },
    { lon: east, lat: south },
    { lon: east, lat: north },
    { lon: west, lat: north },
  ];
}

/**
 * The degrees box around a ring, west > east when the ring crosses ±180.
 * Null for an empty or bad ring.
 */
export function ringBounds(ring) {
  const points = cleanRing(ring);
  if (!points?.length) return null;
  const lon0 = points[0].lon;
  const lons = points.map((p) => lon0 + deltaLon(lon0, p.lon));
  const lats = points.map((p) => p.lat);
  return {
    west: wrapLon(Math.min(...lons)),
    south: Math.min(...lats),
    east: wrapLon(Math.max(...lons)),
    north: Math.max(...lats),
  };
}

/** The box the box tool drew, as an area shape. */
export function shapeFromBox(box) {
  return { kind: 'box', ring: boxRing(box) };
}

/** The ring the polygon tool closed, as an area shape. */
export function shapeFromRing(ring) {
  return { kind: 'polygon', ring: cleanRing(ring) ?? [] };
}

/**
 * The area as the drone plan's corner editor wants it: a box as
 * `{kind: 'rect', box}`, a polygon as `{kind: 'polygon', ring}`.
 */
export function editInput(area) {
  const ring = area?.shape?.ring ?? [];
  if (area?.shape?.kind === 'box') {
    return { id: area.id, kind: 'rect', box: ringBounds(ring) };
  }
  return {
    id: area?.id,
    kind: 'polygon',
    ring: ring.map((p) => ({ lon: p.lon, lat: p.lat })),
  };
}

/** The corner editor's committed shape back as an area shape. */
export function shapeFromEdit(shape) {
  if (shape?.kind === 'polygon' && Array.isArray(shape.ring)) {
    return shapeFromRing(shape.ring);
  }
  if (shape?.box) return shapeFromBox(shape.box);
  return null;
}

/**
 * The box tool's check: finite edges, at least MIN_BOX_SIDE_M and at most
 * MAX_BOX_SIDE_M a side. Same answer shape as the drone plan's
 * validateDroneBox: `{ok: true, box}` or `{ok: false, reason, message}`.
 */
export function validateAreaBox(box) {
  const edges = [box?.west, box?.south, box?.east, box?.north].map(Number);
  if (!edges.every(Number.isFinite)) {
    return {
      ok: false,
      reason: 'invalid',
      message: msg('Box edges must be finite'),
    };
  }
  const lons = shorterLonEdges(edges[0], edges[2]);
  const normalized = {
    west: lons.west,
    east: lons.east,
    south: Math.min(edges[1], edges[3]),
    north: Math.max(edges[1], edges[3]),
  };
  const m = metersPerDegree((normalized.south + normalized.north) / 2);
  const width = lonSpanDeg(normalized.west, normalized.east) * m.lon;
  const height = (normalized.north - normalized.south) * m.lat;
  if (width < MIN_BOX_SIDE_M || height < MIN_BOX_SIDE_M) {
    return {
      ok: false,
      reason: 'degenerate',
      message: msg('Drag a bigger box'),
    };
  }
  if (width > MAX_BOX_SIDE_M || height > MAX_BOX_SIDE_M) {
    return {
      ok: false,
      reason: 'too-large',
      message: msg('Box is too big for a build area (3 km a side at most)'),
    };
  }
  return { ok: true, box: normalized };
}

/**
 * The first free default name: "Area 1", "Area 2", ... The pattern comes
 * from the caller (translated), with `{n}` for the number.
 */
export function defaultAreaName(areas, pattern = 'Area {n}') {
  const taken = new Set(
    (areas ?? []).map((a) =>
      String(a?.name ?? '')
        .trim()
        .toLowerCase(),
    ),
  );
  for (let n = 1; n < 100_000; n += 1) {
    const name = pattern.replace('{n}', String(n));
    if (!taken.has(name.toLowerCase())) return name;
  }
  return pattern.replace('{n}', String(Date.now()));
}

/** Acres for people: one decimal under 100, whole numbers above. */
export function formatAcres(acres, locale) {
  const value = Number(acres);
  if (!Number.isFinite(value) || value < 0) return '0';
  const digits = value < 100 ? 1 : 0;
  try {
    return value.toLocaleString(locale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  } catch {
    return value.toFixed(digits);
  }
}

/** A saved time (ISO string) as a short local date, or '' when unreadable. */
export function formatSavedDate(iso, locale) {
  const time = Date.parse(String(iso ?? ''));
  if (!Number.isFinite(time)) return '';
  try {
    return new Date(time).toLocaleDateString(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return new Date(time).toISOString().slice(0, 10);
  }
}
