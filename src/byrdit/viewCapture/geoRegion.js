/**
 * @module byrdit/viewCapture/geoRegion
 * @description The selected area of a capture in ground terms (card
 * t_640afb38): the four corners of the box the owner drew, each picked on
 * the scene under that screen pixel, and the size of the ground they span.
 *
 *   pickRegionCorners({ query, box, view })  // four picks, never a guess
 *   summarizeCorners(corners)                // W/E/S/N, ft, acres
 *   cornerLine(geo)                          // the one Telegram line
 *
 * A corner is picked on what is drawn under it: the depth of the frame
 * (`depth`: 3D tiles, a roof, the terrain) or, where the depth answers
 * nothing, the globe's own terrain tiles along the pixel's ray (`globe`).
 * Nothing is ever taken from the ellipsoid or from an assumed field of view:
 * a corner with no ground under it (the sky, or tiles not loaded) is
 * recorded as a miss with its reason, and the sizes are then left out
 * rather than estimated.
 *
 * Pure apart from the injected query port; no Cesium, no DOM.
 */
import { toLonLatH } from '../../geo/ellipsoid.js';

/** Tags the region object, so a reader can tell this shape apart. */
export const REGION_SCHEMA = 'gev-capture-region/1';
/** Corner keys, clockwise from the top left of the screen box. */
export const CORNER_KEYS = Object.freeze([
  'top_left',
  'top_right',
  'bottom_right',
  'bottom_left',
]);
export const FEET_PER_METRE = 1 / 0.3048;
export const SQ_METRES_PER_ACRE = 4046.8564224;
/** How far inside the box edge a corner is picked, CSS px (stays on canvas). */
export const CORNER_INSET_PX = 0.5;

// WGS84, for the local metric frame the sizes are measured in.
const WGS84_A = 6378137;
const WGS84_E2 = 6.69437999014e-3;
const RAD = Math.PI / 180;

const finite = (value) => typeof value === 'number' && Number.isFinite(value);

const round = (value, places) => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

/** A query call that throws answers nothing. */
function quietly(fn) {
  try {
    return fn() ?? null;
  } catch {
    return null;
  }
}

function isPoint(p) {
  return Boolean(p) && finite(p.x) && finite(p.y) && finite(p.z);
}

/**
 * The four screen points of a box, each pulled CORNER_INSET_PX inside it and
 * kept on the canvas, so a box drawn to the view's edge still picks a pixel
 * that exists.
 * @param {{x: number, y: number, w: number, h: number}} box CSS px.
 * @param {{width: number, height: number}} view CSS px.
 */
export function cornerPixels(box, view) {
  const width = Math.max(0, Number(view?.width) || 0);
  const height = Math.max(0, Number(view?.height) || 0);
  const clampX = (x) => Math.min(Math.max(x, 0), Math.max(0, width - 0.5));
  const clampY = (y) => Math.min(Math.max(y, 0), Math.max(0, height - 0.5));
  const left = clampX(box.x + CORNER_INSET_PX);
  const right = clampX(box.x + box.w - CORNER_INSET_PX);
  const top = clampY(box.y + CORNER_INSET_PX);
  const bottom = clampY(box.y + box.h - CORNER_INSET_PX);
  return {
    top_left: { x: left, y: top },
    top_right: { x: right, y: top },
    bottom_right: { x: right, y: bottom },
    bottom_left: { x: left, y: bottom },
  };
}

/**
 * One corner: the depth pick, else the globe along the ray, else a miss.
 * @returns {{hit: true, lat: number, lon: number, height_m: number,
 *   method: 'depth'|'globe', x: number, y: number} |
 *   {hit: false, reason: string, x: number, y: number}}
 */
export function pickCorner(query, x, y) {
  const at = { x: round(x, 1), y: round(y, 1) };
  let position = quietly(() => query.pickPosition?.(x, y));
  let method = 'depth';
  if (!isPoint(position)) {
    method = 'globe';
    const ray = quietly(() => query.pickRay?.(x, y));
    position = ray ? quietly(() => query.pickGlobe?.(ray)) : null;
  }
  if (!isPoint(position)) {
    return {
      hit: false,
      reason: 'no ground under this corner (sky, or the ground was not loaded)',
      ...at,
    };
  }
  const geo = quietly(() => toLonLatH(position));
  if (!geo || !finite(geo.lat) || !finite(geo.lon)) {
    return { hit: false, reason: 'the picked point could not be read', ...at };
  }
  return {
    hit: true,
    lat: round(geo.lat, 7),
    lon: round(geo.lon, 7),
    height_m: finite(geo.height) ? round(geo.height, 1) : null,
    method,
    ...at,
  };
}

/** The four corners of `box`, picked through `query`. */
export function pickRegionCorners({ query, box, view }) {
  const pixels = cornerPixels(box, view);
  const corners = {};
  for (const key of CORNER_KEYS) {
    const { x, y } = pixels[key];
    corners[key] = query
      ? pickCorner(query, x, y)
      : { hit: false, reason: 'the scene cannot be picked', x, y };
  }
  return corners;
}

/**
 * Corner lat/lon in metres east/north of `origin`, on the WGS84 radii at the
 * origin's latitude (good to well under a foot across a ranch-sized area).
 */
export function localMetres(points, origin) {
  const phi = origin.lat * RAD;
  const s = Math.sin(phi);
  const w = Math.sqrt(1 - WGS84_E2 * s * s);
  const n = WGS84_A / w; // prime vertical radius
  const m = (WGS84_A * (1 - WGS84_E2)) / (w * w * w); // meridional radius
  return points.map((p) => ({
    x: (p.lon - origin.lon) * RAD * n * Math.cos(phi),
    y: (p.lat - origin.lat) * RAD * m,
  }));
}

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/** Shoelace area of a ring, square metres, any winding. */
export function ringArea(points) {
  let twice = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    twice += a.x * b.y - b.x * a.y;
  }
  return Math.abs(twice) / 2;
}

/**
 * The ground the four corners span: bounds, the mean top/bottom edge as the
 * width, the mean left/right edge as the height, the quadrilateral's area.
 * Answers `complete: false` with no sizes when any corner missed.
 * @param {Record<string, object>} corners From pickRegionCorners.
 */
export function summarizeCorners(corners) {
  const hits = CORNER_KEYS.map((key) => corners?.[key]);
  const missed = CORNER_KEYS.filter((key, i) => !hits[i]?.hit);
  const methods = [
    ...new Set(hits.filter((c) => c?.hit).map((c) => c.method)),
  ].sort();
  const method =
    methods.length === 0 ? null : methods.length === 1 ? methods[0] : 'mixed';
  if (missed.length) {
    return {
      complete: false,
      missed,
      method,
      bounds: null,
      width_ft: null,
      height_ft: null,
      area_acres: null,
    };
  }
  const lats = hits.map((c) => c.lat);
  const lons = hits.map((c) => c.lon);
  const origin = {
    lat: lats.reduce((a, b) => a + b, 0) / 4,
    lon: lons.reduce((a, b) => a + b, 0) / 4,
  };
  const [tl, tr, br, bl] = localMetres(hits, origin);
  const widthM = (distance(tl, tr) + distance(bl, br)) / 2;
  const heightM = (distance(tl, bl) + distance(tr, br)) / 2;
  const areaM2 = ringArea([tl, tr, br, bl]);
  return {
    complete: true,
    missed: [],
    method,
    bounds: {
      west: round(Math.min(...lons), 7),
      east: round(Math.max(...lons), 7),
      south: round(Math.min(...lats), 7),
      north: round(Math.max(...lats), 7),
    },
    width_ft: round(widthM * FEET_PER_METRE, 1),
    height_ft: round(heightM * FEET_PER_METRE, 1),
    area_acres: round(areaM2 / SQ_METRES_PER_ACRE, 3),
  };
}

/** What the corners are the corners of, in words. */
export function regionOf(mode) {
  if (mode === 'free') return 'bounding box of the free-drawn outline';
  if (mode === 'box') return 'drawn box';
  return 'whole view';
}

/**
 * The `region` object of the capture context.
 * @param {object} options
 * @param {'box'|'free'|'whole'} options.mode
 * @param {{x: number, y: number, w: number, h: number}} options.box CSS px.
 * @param {{width: number, height: number}} options.view CSS px.
 * @param {Record<string, object>|null} options.corners null when not picked.
 * @param {string} [options.reason] Why nothing was picked.
 * @param {object} [options.images] What the grab produced (sizes, scale).
 */
export function buildRegionGeo({
  mode,
  box,
  view,
  corners,
  reason = '',
  images = null,
}) {
  const px = {
    x: round(Number(box?.x) || 0, 1),
    y: round(Number(box?.y) || 0, 1),
    w: round(Number(box?.w) || 0, 1),
    h: round(Number(box?.h) || 0, 1),
    view_w: Math.round(Number(view?.width) || 0),
    view_h: Math.round(Number(view?.height) || 0),
  };
  const base = {
    schema: REGION_SCHEMA,
    mode: mode === 'box' || mode === 'free' ? mode : 'whole',
    of: regionOf(mode),
    px,
  };
  if (!corners) {
    return {
      ...base,
      status: 'unavailable',
      reason: reason || 'the corners could not be picked',
      pick_method: null,
      corners: null,
      bounds: null,
      width_ft: null,
      height_ft: null,
      area_acres: null,
      ...(images ? { images } : {}),
    };
  }
  const summary = summarizeCorners(corners);
  return {
    ...base,
    status: summary.complete ? 'ok' : 'partial',
    ...(summary.complete
      ? {}
      : {
          reason: `${summary.missed.length} of 4 corners have no ground under them: ${summary.missed.join(', ')}`,
        }),
    pick_method: summary.method,
    corners,
    bounds: summary.bounds,
    width_ft: summary.width_ft,
    height_ft: summary.height_ft,
    area_acres: summary.area_acres,
    ...(images ? { images } : {}),
  };
}

const grouped = (value, places = 0) =>
  Number(value).toLocaleString('en-US', {
    minimumFractionDigits: places,
    maximumFractionDigits: places,
  });

/**
 * The one line the Telegram message adds (a `shown` entry, English), or null
 * when there is no region to speak of.
 * @returns {{source: string, title: string, text: string} | null}
 */
export function cornerLine(geo) {
  if (!geo || typeof geo !== 'object') return null;
  const title = 'Selected area corners';
  if (geo.status === 'ok' && geo.bounds) {
    const b = geo.bounds;
    const text =
      `W ${b.west.toFixed(6)} · E ${b.east.toFixed(6)} · ` +
      `S ${b.south.toFixed(6)} · N ${b.north.toFixed(6)} · ` +
      `${grouped(geo.width_ft)} × ${grouped(geo.height_ft)} ft · ` +
      `${grouped(geo.area_acres, 2)} acres (picked: ${geo.pick_method})`;
    return { source: 'capture-region-geo', title, text };
  }
  const text =
    geo.status === 'partial'
      ? `not measured: ${geo.reason}`
      : `not measured: ${geo.reason || 'unavailable'}`;
  return { source: 'capture-region-geo', title, text };
}
