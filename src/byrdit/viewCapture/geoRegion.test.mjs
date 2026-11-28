// The capture's selected area in ground terms (card t_640afb38): corners
// picked on the scene, never guessed; sizes in feet and acres from the four
// picked corners; a miss is said, not filled in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromDegrees } from '../../geo/ellipsoid.js';
import {
  CORNER_INSET_PX,
  REGION_SCHEMA,
  buildRegionGeo,
  cornerLine,
  cornerPixels,
  pickCorner,
  pickRegionCorners,
  ringArea,
  summarizeCorners,
} from './geoRegion.js';

const VIEW = { width: 2270, height: 1130 };
// A ground rectangle the fake scene maps the whole view onto, top = north.
const WEST = -95.16;
const EAST = -95.15;
const SOUTH = 32.684;
const NORTH = 32.692;

/** The view mapped linearly onto WEST..EAST x NORTH..SOUTH, 120 m up. */
function sceneQuery({ depth = true, globe = true, sky = () => false } = {}) {
  const at = (x, y) =>
    fromDegrees(
      WEST + (x / VIEW.width) * (EAST - WEST),
      NORTH - (y / VIEW.height) * (NORTH - SOUTH),
      120,
    );
  const calls = [];
  return {
    calls,
    pickPosition(x, y) {
      calls.push(['depth', x, y]);
      if (!depth || sky(x, y)) return null;
      return at(x, y);
    },
    pickRay(x, y) {
      calls.push(['ray', x, y]);
      return { x, y };
    },
    pickGlobe(ray) {
      calls.push(['globe', ray.x, ray.y]);
      if (!globe || sky(ray.x, ray.y)) return null;
      return at(ray.x, ray.y);
    },
    pickEllipsoid() {
      throw new Error('the ellipsoid must never be asked');
    },
  };
}

/** Metres per degree at a latitude, spherical (an independent check). */
const metresPerDegLat = 111_132.954;
const metresPerDegLon = (lat) => 111_319.49 * Math.cos((lat * Math.PI) / 180);

test('corner pixels sit just inside the box and never off the canvas', () => {
  const px = cornerPixels({ x: 962, y: 207, w: 593, h: 422 }, VIEW);
  assert.deepEqual(px.top_left, { x: 962 + CORNER_INSET_PX, y: 207 + CORNER_INSET_PX });
  assert.deepEqual(px.bottom_right, {
    x: 962 + 593 - CORNER_INSET_PX,
    y: 207 + 422 - CORNER_INSET_PX,
  });
  const whole = cornerPixels({ x: 0, y: 0, w: VIEW.width, h: VIEW.height }, VIEW);
  assert.ok(whole.bottom_right.x < VIEW.width && whole.bottom_right.y < VIEW.height);
  assert.ok(whole.top_left.x >= 0 && whole.top_left.y >= 0);
});

test('a box over a known rectangle: corners, bounds, feet and acres', () => {
  const query = sceneQuery();
  const box = { x: 0, y: 0, w: VIEW.width, h: VIEW.height };
  const corners = pickRegionCorners({ query, box, view: VIEW });
  for (const key of ['top_left', 'top_right', 'bottom_right', 'bottom_left']) {
    assert.equal(corners[key].hit, true, key);
    assert.equal(corners[key].method, 'depth', key);
    assert.ok(Math.abs(corners[key].height_m - 120) < 0.5, `${key} height`);
  }
  assert.ok(Math.abs(corners.top_left.lat - NORTH) < 1e-5);
  assert.ok(Math.abs(corners.top_left.lon - WEST) < 1e-5);
  assert.ok(Math.abs(corners.bottom_right.lat - SOUTH) < 1e-5);
  assert.ok(Math.abs(corners.bottom_right.lon - EAST) < 1e-5);

  const s = summarizeCorners(corners);
  assert.equal(s.complete, true);
  assert.equal(s.method, 'depth');
  assert.ok(Math.abs(s.bounds.west - WEST) < 1e-5);
  assert.ok(Math.abs(s.bounds.north - NORTH) < 1e-5);
  const midLat = (NORTH + SOUTH) / 2;
  const widthFt = ((EAST - WEST) * metresPerDegLon(midLat)) / 0.3048;
  const heightFt = ((NORTH - SOUTH) * metresPerDegLat) / 0.3048;
  // Independent spherical check: well within 0.5 % (≈ 15 ft on 3,000 ft).
  assert.ok(Math.abs(s.width_ft - widthFt) / widthFt < 0.005, `${s.width_ft} vs ${widthFt}`);
  assert.ok(Math.abs(s.height_ft - heightFt) / heightFt < 0.005, `${s.height_ft} vs ${heightFt}`);
  const acres = (widthFt * heightFt) / 43_560;
  assert.ok(Math.abs(s.area_acres - acres) / acres < 0.01, `${s.area_acres} vs ${acres}`);
});

test('the ellipsoid is never a fallback: depth, then the globe, else a miss', () => {
  const globeOnly = sceneQuery({ depth: false });
  const hit = pickCorner(globeOnly, 10, 10);
  assert.equal(hit.hit, true);
  assert.equal(hit.method, 'globe');

  const nothing = sceneQuery({ depth: false, globe: false });
  const miss = pickCorner(nothing, 10, 10);
  assert.equal(miss.hit, false);
  assert.match(miss.reason, /no ground under this corner/);
  assert.equal(miss.lat, undefined, 'a miss carries no coordinate at all');
});

test('a throwing query is a miss, never an exception', () => {
  const broken = {
    pickPosition() {
      throw new Error('boom');
    },
    pickRay() {
      throw new Error('boom');
    },
  };
  const miss = pickCorner(broken, 1, 1);
  assert.equal(miss.hit, false);
  assert.equal(pickRegionCorners({ query: null, box: { x: 0, y: 0, w: 5, h: 5 }, view: VIEW }).top_left.hit, false);
});

test('a corner in the sky: partial, said in the field, no sizes written', () => {
  // Everything above y = 300 is sky.
  const query = sceneQuery({ sky: (_x, y) => y < 300 });
  const box = { x: 100, y: 200, w: 600, h: 400 };
  const geo = buildRegionGeo({
    mode: 'box',
    box,
    view: VIEW,
    corners: pickRegionCorners({ query, box, view: VIEW }),
  });
  assert.equal(geo.schema, REGION_SCHEMA);
  assert.equal(geo.status, 'partial');
  assert.match(geo.reason, /2 of 4 corners have no ground under them: top_left, top_right/);
  assert.equal(geo.corners.top_left.hit, false);
  assert.equal(geo.corners.bottom_left.hit, true);
  assert.equal(geo.bounds, null);
  assert.equal(geo.width_ft, null);
  assert.equal(geo.height_ft, null);
  assert.equal(geo.area_acres, null);
  const line = cornerLine(geo);
  assert.equal(line.title, 'Selected area corners');
  assert.match(line.text, /^not measured: 2 of 4 corners/);
});

test('mixed pick methods are named mixed', () => {
  const query = sceneQuery({ sky: (x, y) => false });
  const original = query.pickPosition;
  query.pickPosition = (x, y) => (x < 500 ? original(x, y) : null);
  const box = { x: 100, y: 100, w: 800, h: 300 };
  const geo = buildRegionGeo({
    mode: 'free',
    box,
    view: VIEW,
    corners: pickRegionCorners({ query, box, view: VIEW }),
  });
  assert.equal(geo.status, 'ok');
  assert.equal(geo.pick_method, 'mixed');
  assert.equal(geo.of, 'bounding box of the free-drawn outline');
  assert.equal(geo.corners.top_left.method, 'depth');
  assert.equal(geo.corners.top_right.method, 'globe');
});

test('no corners at all: unavailable with the reason, every number null', () => {
  const geo = buildRegionGeo({
    mode: 'whole',
    box: { x: 0, y: 0, w: 10, h: 10 },
    view: VIEW,
    corners: null,
    reason: 'the view moved after the capture; corners not picked',
  });
  assert.equal(geo.status, 'unavailable');
  assert.equal(geo.corners, null);
  assert.equal(geo.bounds, null);
  assert.equal(geo.of, 'whole view');
  assert.match(cornerLine(geo).text, /view moved/);
  assert.equal(cornerLine(null), null);
});

test('the Telegram line has W/E/S/N, the size in feet and the acres', () => {
  const query = sceneQuery();
  const box = { x: 962, y: 207, w: 593, h: 422 };
  const geo = buildRegionGeo({
    mode: 'box',
    box,
    view: VIEW,
    corners: pickRegionCorners({ query, box, view: VIEW }),
  });
  const line = cornerLine(geo);
  assert.equal(line.source, 'capture-region-geo');
  assert.match(
    line.text,
    /^W -95\.\d{6} · E -95\.\d{6} · S 32\.\d{6} · N 32\.\d{6} · [\d,]+ × [\d,]+ ft · [\d,]+\.\d{2} acres \(picked: depth\)$/,
  );
  assert.ok(line.text.length <= 300, 'fits the shown text limit');
  assert.deepEqual(geo.px, { x: 962, y: 207, w: 593, h: 422, view_w: 2270, view_h: 1130 });
});

test('ring area: a 30 x 40 m rectangle is 1,200 m², either winding', () => {
  const ring = [
    { x: 0, y: 0 },
    { x: 30, y: 0 },
    { x: 30, y: 40 },
    { x: 0, y: 40 },
  ];
  assert.equal(ringArea(ring), 1200);
  assert.equal(ringArea([...ring].reverse()), 1200);
});
