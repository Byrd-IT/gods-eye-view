import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeFrame } from '../dronePlan/geo.js';
import { validateSettings } from './catalog.js';
import { FT_M, toM } from './units.js';
import {
  MIN_INTERVAL_M,
  aimFromPoint,
  aimPoint,
  bandDistanceM,
  computeCoverage,
  coveragePolygons,
  effectiveFov,
  frameInterval,
  groundRangeM,
  pointInRing,
  snapToBuildings,
} from './geometry.js';

const DEG = Math.PI / 180;
const CONFIG = new URL('../../../config/byrdit/site-design/', import.meta.url);
const settings = validateSettings(
  JSON.parse(readFileSync(new URL('settings.json', CONFIG), 'utf8')),
);

const PLACE = { lon: -96.8, lat: 33.05 };
const frame = makeFrame(PLACE.lon, PLACE.lat);
const atFt = (xFt, yFt) => frame.toLonLat(xFt * FT_M, yFt * FT_M);
const toXY = (point) => frame.toXY(point.lon, point.lat);

/** A camera 10 ft up at the origin of the test frame unless told otherwise. */
function cam({
  xFt = 0,
  yFt = 0,
  heading = 0,
  tilt = 30,
  mountFt = 10,
  zoom = 0,
  xM = null,
  yM = null,
  mountM = null,
} = {}) {
  const at = xM === null ? atFt(xFt, yFt) : frame.toLonLat(xM, yM ?? 0);
  return {
    id: 'c1',
    model: 'g5-bullet',
    name: 'G5 Bullet',
    lon: at.lon,
    lat: at.lat,
    mountHeightM: mountM === null ? toM(mountFt, 'ft') : mountM,
    headingDeg: heading,
    tiltDeg: tilt,
    zoom,
    groundM: null,
  };
}

/** A building ring given as corners in feet from the test frame origin. */
function building(id, cornersFt, wallHeightFt, extra = {}) {
  return {
    id,
    ring: cornersFt.map(([x, y]) => atFt(x, y)),
    wallHeightM: toM(wallHeightFt, 'ft'),
    groundM: null,
    ...extra,
  };
}

/** A building ring given as corners in metres from the test frame origin. */
function buildingM(id, cornersM, wallHeightM, extra = {}) {
  return {
    id,
    ring: cornersM.map(([x, y]) => frame.toLonLat(x, y)),
    wallHeightM,
    groundM: null,
    ...extra,
  };
}

/** The flat-ground test camera: HFOV 90, VFOV 60, no zoom range. */
const MODEL = {
  id: 'g5-bullet',
  resolution: { width: 2688, height: 1512 },
  fov: { wide: { h: 90, v: 60 } },
};
const G5 = {
  id: 'g5-bullet',
  resolution: { width: 2688, height: 1512 },
  fov: { wide: { h: 84.4, v: 45.4 } },
  irRangeM: 9,
};
/** The zoomable lens: wide 109.9 / 60, tele 35 / 19.8. */
const G5_PRO = {
  id: 'g5-pro',
  resolution: { width: 3840, height: 2160 },
  fov: { wide: { h: 109.9, v: 60 }, tele: { h: 35, v: 19.8 } },
  irRangeM: 25,
};

const rayAt = (coverage, phiDeg) =>
  coverage.rays.find((ray) => Math.abs(ray.phiDeg - phiDeg) < 1e-9);
const feet = (intervals) => intervals.map(([a, b]) => [a / FT_M, b / FT_M]);
const coversFt = (intervals, rangeFt) =>
  intervals.some(([a, b]) => rangeFt >= a - 1e-9 && rangeFt <= b + 1e-9);
const ringsXY = (polygons) => polygons.map((ring) => ring.map(toXY));
const inAnyRing = (point, rings) =>
  rings.some((ring) => pointInRing(point, ring));

test('flat ground: the on-axis footprint matches the hand calculation', () => {
  const coverage = computeCoverage({
    camera: cam({ mountFt: 10, tilt: 45 }),
    model: MODEL,
    buildings: [],
    settings,
  });
  const nearFt = 10 / Math.tan(75 * DEG);
  const farFt = 10 / Math.tan(15 * DEG);
  const axis = rayAt(coverage, 0).intervals;
  assert.equal(axis.length, 1, 'one continuous stretch on axis');
  assert.ok(
    Math.abs(axis[0][0] / FT_M - nearFt) < 0.5,
    `near ${axis[0][0] / FT_M} ft vs ${nearFt} ft`,
  );
  assert.ok(
    Math.abs(axis[0][1] / FT_M - farFt) < 0.5,
    `far ${axis[0][1] / FT_M} ft vs ${farFt} ft`,
  );
  // The same numbers to the millimetre: the interval is exact, not sampled.
  assert.ok(Math.abs(axis[0][0] / FT_M - nearFt) < 1e-6);
  assert.ok(Math.abs(axis[0][1] / FT_M - farFt) < 1e-6);

  // The fan edge is the azimuth of the bottom frame corner.
  const h = 10 * FT_M;
  const expectedFan =
    Math.atan2(
      1,
      Math.cos(45 * DEG) - Math.tan(30 * DEG) * Math.sin(45 * DEG),
    ) / DEG;
  assert.equal(coverage.fullCircle, false);
  assert.ok(Math.abs(coverage.maxFanDeg - expectedFan) < 1e-9);

  // Project the four frame corners independently (pinhole: forward + tx right
  // + ty up, then intersect the ground plane) and demand they sit on the
  // coverage outline.
  const ca = Math.cos(45 * DEG);
  const sa = Math.sin(45 * DEG);
  const th = Math.tan(45 * DEG);
  const tv = Math.tan(30 * DEG);
  const rings = ringsXY(coveragePolygons(coverage));
  assert.ok(rings.length >= 1);
  for (const tx of [th, -th]) {
    for (const ty of [tv, -tv]) {
      // Direction (east, north, up) of the corner ray from the camera.
      const east = tx;
      const north = ca + ty * sa;
      const up = -sa + ty * ca;
      const s = -h / up; // down to the target plane at the camera's ground
      const corner = { x: s * east, y: s * north };
      assert.ok(
        inAnyRing(corner, rings),
        `corner (${tx.toFixed(2)}, ${ty.toFixed(2)}) at ${Math.hypot(corner.x, corner.y).toFixed(3)} m must be on the outline`,
      );
    }
  }

  // The outline is one polygon for one open fan, and it has real area.
  assert.equal(rings.length, 1);
  const area =
    rings[0].reduce((sum, point, index) => {
      const next = rings[0][(index + 1) % rings[0].length];
      return sum + point.x * next.y - next.x * point.y;
    }, 0) / 2;
  assert.ok(Math.abs(area) > 10);
});

test('frameInterval solves the four frustum inequalities exactly', () => {
  const interval = frameInterval({
    phiRad: 0,
    tiltRad: 45 * DEG,
    th: 1,
    tv: Math.tan(30 * DEG),
    dM: 10 * FT_M,
    maxRangeM: 1000,
  });
  assert.ok(Math.abs(interval[0] / FT_M - 10 / Math.tan(75 * DEG)) < 1e-9);
  assert.ok(Math.abs(interval[1] / FT_M - 10 / Math.tan(15 * DEG)) < 1e-9);
  // A level camera sees no ground at all.
  const level = frameInterval({
    phiRad: 0,
    tiltRad: 0,
    th: 1,
    tv: Math.tan(30 * DEG),
    dM: 3,
    maxRangeM: 500,
  });
  assert.notEqual(level, null);
  assert.ok(
    level[0] > 0.5,
    'a level camera looks at the horizon, not below it',
  );
});

test('wall taller than the camera cuts everything beyond it', () => {
  const wall = building(
    'w1',
    [
      [-50, 20],
      [50, 20],
      [50, 20.98],
      [-50, 20.98],
    ],
    12,
  );
  const coverage = computeCoverage({
    camera: cam({ mountFt: 10, tilt: 30 }),
    model: MODEL,
    buildings: [wall],
    settings,
  });
  const axis = feet(rayAt(coverage, 0).intervals);
  assert.equal(axis.length, 1);
  assert.ok(
    Math.abs(axis[0][1] - 20) < 1e-6,
    `cut starts at the wall: ${axis[0][1]}`,
  );
  assert.equal(coversFt(axis, 25), false);
  assert.equal(coversFt(axis, 150), false);
  assert.equal(coversFt(axis, 10), true);
});

test('a wall below the sight line to the target cuts nothing', () => {
  const tall = settings.targetHeightFt;
  const low = building(
    'w1',
    [
      [-50, 20],
      [50, 20],
      [50, 20.98],
      [-50, 20.98],
    ],
    4,
  );
  const coverage = computeCoverage({
    camera: cam({ mountFt: 10, tilt: 30 }),
    model: MODEL,
    buildings: [low],
    // The target plane sits at 5 ft, above this 4 ft wall.
    settings: { ...settings, targetHeightFt: 5 },
  });
  const axis = feet(rayAt(coverage, 0).intervals);
  // Only the roof is removed (the wall's own footprint), nothing behind it.
  assert.equal(axis.length, 2, JSON.stringify(axis));
  assert.ok(Math.abs(axis[0][1] - 20) < 1e-6);
  assert.ok(
    Math.abs(axis[1][0] - 20.98) < 0.01,
    `roof ends at the far wall: ${axis[1][0]}`,
  );
  assert.equal(coversFt(axis, 25), true);
  assert.equal(coversFt(axis, 20.5), false);
  assert.equal(
    settings.targetHeightFt,
    tall,
    'the shipped target height is untouched',
  );
});

test('a wall between the target and the camera casts a finite shadow', () => {
  const mid = building(
    'w1',
    [
      [-50, 20],
      [50, 20],
      [50, 20.98],
      [-50, 20.98],
    ],
    7.5,
  );
  const coverage = computeCoverage({
    camera: cam({ mountFt: 10, tilt: 30 }),
    model: MODEL,
    buildings: [mid],
    settings: { ...settings, targetHeightFt: 5 },
  });
  const axis = feet(rayAt(coverage, 0).intervals);
  // h = 10 ft, t = 5 ft, H = 7.5 ft, so every edge reaches a shadow of
  // d (h - t) / (h - H) = 2d. The slab's far edge at 20.98 ft is the one that
  // ends the shadow, because it starts where the near edge's shadow began.
  const expected = (20.98 * (10 - 5)) / (10 - 7.5);
  assert.equal(axis.length, 2, JSON.stringify(axis));
  assert.ok(Math.abs(axis[0][1] - 20) < 1e-6);
  assert.ok(
    Math.abs(axis[1][0] - expected) < 1e-6,
    `shadow ends at ${axis[1][0]} ft, expected ${expected} ft`,
  );
  assert.equal(coversFt(axis, 25), false);
  assert.equal(coversFt(axis, 41), false);
  assert.equal(coversFt(axis, 45), true);
});

test('bands: slant distance, ground range and the pixel-density formula', () => {
  const pxPerFt = 76;
  const expectedFt = 2688 / (2 * pxPerFt * Math.tan((84.4 / 2) * DEG));
  assert.ok(
    Math.abs(bandDistanceM(2688, 84.4, pxPerFt) - expectedFt * FT_M) < 1e-12,
  );
  // A narrower lens (tele) reaches further for the same pixel density.
  assert.ok(
    bandDistanceM(2688, 35, pxPerFt) > bandDistanceM(2688, 84.4, pxPerFt),
  );
  assert.equal(bandDistanceM(0, 84.4, pxPerFt), 0);
  assert.equal(bandDistanceM(2688, 84.4, 0), 0);

  const camera = cam({ mountFt: 12, tilt: 30 });
  const coverage = computeCoverage({
    camera,
    model: G5,
    buildings: [],
    settings,
  });
  assert.deepEqual(
    coverage.bands.map((band) => band.id),
    settings.bands.map((band) => band.id),
  );
  const drop = toM(12, 'ft') - toM(settings.targetHeightFt, 'ft');
  for (const [index, band] of coverage.bands.entries()) {
    const slantM = bandDistanceM(2688, 84.4, settings.bands[index].pxPerFt);
    assert.ok(Math.abs(band.slantM - slantM) < 1e-12);
    assert.ok(
      Math.abs(band.rangeM - Math.sqrt(slantM * slantM - drop * drop)) < 1e-12,
    );
    assert.ok(
      band.rangeM < band.slantM,
      'the ground range is shorter than the sight line',
    );
  }
  // IR night range is a sight line too, so it is shortened the same way.
  const ir = Math.sqrt(9 * 9 - drop * drop);
  assert.ok(Math.abs(coverage.irRangeM - ir) < 1e-12);
  assert.equal(
    computeCoverage({ camera, model: MODEL, buildings: [], settings }).irRangeM,
    null,
  );

  // 40 m up the identification and recognition sight lines end in the air, so
  // their ground range is null (not 0) and nothing is drawn for them.
  const high = computeCoverage({
    camera: cam({ mountM: 40 }),
    model: G5,
    buildings: [],
    settings,
  });
  assert.ok(high.bands[0].slantM > 0 && high.bands[0].slantM < 40);
  assert.deepEqual(
    high.bands.map((band) => band.rangeM === null),
    [true, true, false],
    'the bands that never reach the ground are null',
  );
  assert.equal(high.irRangeM, null);
});

test('slant to ground: groundRangeM undoes the height difference, or is null', () => {
  assert.equal(groundRangeM(5, 3), 4);
  assert.equal(groundRangeM(10, 0), 10);
  assert.equal(groundRangeM(5, -3), 4);
  // A sight line that never reaches the ground has no ground range: null, not
  // a range of zero at the camera.
  assert.equal(groundRangeM(3, 5), null);
  assert.equal(groundRangeM(3, -5), null);
  assert.equal(groundRangeM(0, 0), null);
  assert.equal(groundRangeM(5, 5), null);
  assert.equal(groundRangeM(Number.NaN, 2), null);
  assert.equal(groundRangeM(2, Number.POSITIVE_INFINITY), null);
});

test('effectiveFov moves from wide to tele and stays put without a tele end', () => {
  const wideOnly = effectiveFov(MODEL, 0);
  assert.deepEqual(wideOnly, { hfovDeg: 90, vfovDeg: 60 });
  assert.deepEqual(effectiveFov(MODEL, 1), wideOnly);

  const zoomed = effectiveFov(G5_PRO, 0);
  assert.ok(Math.abs(zoomed.hfovDeg - 109.9) < 1e-9);
  assert.ok(Math.abs(zoomed.vfovDeg - 60) < 1e-9);
  const tele = effectiveFov(G5_PRO, 1);
  assert.ok(Math.abs(tele.hfovDeg - 35) < 1e-9);
  assert.ok(Math.abs(tele.vfovDeg - 19.8) < 1e-9);
  // Linear in focal length: 1 / tan(half angle) is the mean at half zoom.
  const half = effectiveFov(G5_PRO, 0.5);
  const focal = (deg) => 1 / Math.tan((deg / 2) * DEG);
  assert.ok(
    Math.abs(focal(half.hfovDeg) - (focal(109.9) + focal(35)) / 2) < 1e-9,
  );
  assert.ok(
    Math.abs(focal(half.vfovDeg) - (focal(60) + focal(19.8)) / 2) < 1e-9,
  );
  // Beyond the ends the zoom clamps instead of extrapolating.
  assert.ok(Math.abs(effectiveFov(G5_PRO, 5).hfovDeg - 35) < 1e-9);
  assert.ok(Math.abs(effectiveFov(G5_PRO, -2).hfovDeg - 109.9) < 1e-9);
  assert.throws(() => effectiveFov({}, 0), /field of view/);
});

test('mounting wall: looking away is not blinded, looking in is blocked', () => {
  // A 40 x 40 ft building; the camera sits 1 ft outside its south wall.
  const box = building(
    'b1',
    [
      [0, 0],
      [40, 0],
      [40, 40],
      [0, 40],
    ],
    16,
  );
  const away = computeCoverage({
    camera: cam({ xFt: 20, yFt: -1, heading: 180, mountFt: 12 }),
    model: MODEL,
    buildings: [box],
    settings,
  });
  const awayAxis = feet(rayAt(away, 0).intervals);
  assert.equal(awayAxis.length, 1);
  assert.ok(
    awayAxis[0][1] > 290,
    `mounting wall must not cut: ${awayAxis[0][1]} ft`,
  );

  const into = computeCoverage({
    camera: cam({ xFt: 20, yFt: -1, heading: 0, mountFt: 12 }),
    model: MODEL,
    buildings: [box],
    settings,
  });
  const intoAxis = feet(rayAt(into, 0).intervals);
  assert.equal(
    intoAxis.length,
    0,
    'the wall the camera looks into blocks the ground',
  );

  // A camera well inside that wall (more than the mount tolerance) is indoors:
  // it is not blinded by its mounting wall and sees the floor across the room.
  const onWall = computeCoverage({
    camera: cam({ xFt: 4, yFt: 20, heading: 90, mountFt: 12, tilt: 45 }),
    model: MODEL,
    buildings: [box],
    settings,
  });
  const onWallAxis = feet(rayAt(onWall, 0).intervals);
  assert.equal(onWallAxis.length, 1, JSON.stringify(onWallAxis));
  assert.ok(onWallAxis[0][0] < 4, `near ${onWallAxis[0][0]} ft`);
  assert.ok(
    Math.abs(onWallAxis[0][1] - 36) < 1e-3,
    `far wall cut at ${onWallAxis[0][1]} ft`,
  );

  // 1 ft inside the wall is within the 1.5 ft tolerance, so that camera is
  // mounted on the wall, not indoors: looking into its own building it loses
  // the footprint and the far wall still blocks it.
  const justInside = computeCoverage({
    camera: cam({ xFt: 1, yFt: 20, heading: 90, mountFt: 12, tilt: 45 }),
    model: MODEL,
    buildings: [box],
    settings,
  });
  const innerAxis = feet(rayAt(justInside, 0).intervals);
  assert.equal(
    innerAxis.length,
    0,
    `mounted camera sees no floor: ${JSON.stringify(innerAxis)}`,
  );
});

test('a camera standing on a wall never covers the ground inside that building', () => {
  // 20 x 12 m building, 3 m walls; the camera sits on the south wall.
  const box = buildingM(
    'b1',
    [
      [0, 0],
      [20, 0],
      [20, 12],
      [0, 12],
    ],
    3,
  );
  const ring = box.ring.map(toXY);
  /** The first range on any ray that lands on the building's roof. */
  const roofCovered = (coverage) => {
    for (const ray of coverage.rays) {
      const az = (coverage.headingDeg + ray.phiDeg) * DEG;
      for (const [a, b] of ray.intervals) {
        for (let k = 1; k <= 9; k += 1) {
          const r = a + ((b - a) * k) / 10;
          const point = { x: r * Math.sin(az), y: r * Math.cos(az) };
          if (pointInRing(point, ring)) return `${ray.phiDeg} deg at ${r} m`;
        }
      }
    }
    return null;
  };

  for (const mountM of [1.5, 6]) {
    const label = `mount ${mountM} m`;
    // On the wall heading north into its own building: below (1.5 m) and above
    // (6 m) the 3 m wall top, the footprint is never covered and the far walls
    // still block, so the ray sees nothing at all.
    const into = computeCoverage({
      camera: cam({ xM: 10, yM: 0, heading: 0, tilt: 45, mountM }),
      model: MODEL,
      buildings: [box],
      settings,
    });
    assert.equal(roofCovered(into), null, `${label}: no coverage on the roof`);
    assert.equal(
      rayAt(into, 0).intervals.length,
      0,
      `${label}: ${JSON.stringify(rayAt(into, 0).intervals)}`,
    );

    // 0.1 m inside that wall is still within the tolerance: mounted, so the
    // same answer.
    const justIn = computeCoverage({
      camera: cam({ xM: 10, yM: 0.1, heading: 0, tilt: 45, mountM }),
      model: MODEL,
      buildings: [box],
      settings,
    });
    assert.equal(roofCovered(justIn), null, `${label}: 0.1 m inside, no roof`);
    assert.equal(
      rayAt(justIn, 0).intervals.length,
      0,
      `${label}: 0.1 m inside, ${JSON.stringify(rayAt(justIn, 0).intervals)}`,
    );

    // Heading south, away from the building: the mounting wall blinds nothing,
    // so the coverage is identical to the same camera with no building at all.
    const away = computeCoverage({
      camera: cam({ xM: 10, yM: 0, heading: 180, tilt: 45, mountM }),
      model: MODEL,
      buildings: [box],
      settings,
    });
    const free = computeCoverage({
      camera: cam({ xM: 10, yM: 0, heading: 180, tilt: 45, mountM }),
      model: MODEL,
      buildings: [],
      settings,
    });
    assert.equal(away.rays.length, free.rays.length, `${label}: same rays`);
    for (const [index, ray] of away.rays.entries()) {
      const other = free.rays[index].intervals;
      assert.equal(
        ray.intervals.length,
        other.length,
        `${label}: phi ${ray.phiDeg} ft ${JSON.stringify(ray.intervals)}`,
      );
      for (const [k, [a, b]] of ray.intervals.entries()) {
        assert.ok(
          Math.abs(a - other[k][0]) < 1e-9 && Math.abs(b - other[k][1]) < 1e-9,
          `${label}: phi ${ray.phiDeg} interval ${k} changed`,
        );
      }
    }
  }
});

test('a camera above its mounting wall is not shadowed by it when grazing it', () => {
  // A 19 ft wall the camera hangs 1 ft off, at 20 ft up: it looks over the
  // wall's top along it at a shallow angle. The sight line leaves the wall's
  // footprint within the probe distance, so its own wall casts no shadow and
  // the ground on the far side of it is visible from the near fan edge out.
  const wall = building(
    'w1',
    [
      [1, -50],
      [1.2, -50],
      [1.2, 50],
      [1, 50],
    ],
    19,
  );
  const coverage = computeCoverage({
    camera: cam({ xFt: 0, yFt: 0, heading: 10, tilt: 12, mountFt: 20 }),
    model: MODEL,
    buildings: [wall],
    settings,
  });
  const axis = feet(rayAt(coverage, 0).intervals);
  assert.equal(axis.length, 1, JSON.stringify(axis));
  // h = 20 ft, tilt 12: the near fan edge is 20/tan(42) ft out.
  assert.ok(
    Math.abs(axis[0][0] - 20 / Math.tan(42 * DEG)) < 0.01,
    `near ${axis[0][0]} ft`,
  );
  // Counting that wall as opaque would black out the ground from the fan edge
  // to 5 x the 1 ft graze, about 138 ft: the shallow view along the wall would
  // be reported as blind.
  assert.equal(coversFt(axis, 100), true, 'ground past the mounting wall');
  assert.equal(coversFt(axis, 130), true, 'still short of the spurious shadow');
  assert.equal(coversFt(axis, 200), true);
});

test('inside a building the camera sees its own floor, cut by the far wall', () => {
  const box = building(
    'b1',
    [
      [0, 0],
      [40, 0],
      [40, 40],
      [0, 40],
    ],
    16,
  );
  const inside = computeCoverage({
    camera: cam({ xFt: 20, yFt: 20, heading: 0, mountFt: 12, tilt: 45 }),
    model: MODEL,
    buildings: [box],
    settings,
  });
  const axis = feet(rayAt(inside, 0).intervals);
  // h = 12 ft, tilt 45, VFOV 60: near 12/tan(75), far cut by the wall 20 ft away.
  const nearFt = 12 / Math.tan(75 * DEG);
  assert.equal(axis.length, 1);
  assert.ok(Math.abs(axis[0][0] - nearFt) < 1e-6);
  assert.ok(
    Math.abs(axis[0][1] - 20) < 1e-6,
    `far wall cut at ${axis[0][1]} ft`,
  );
  assert.equal(coversFt(axis, 10), true, 'the floor inside is visible');
  assert.equal(coversFt(axis, 25), false, 'beyond the far wall is not');
});

test('a roof is not ground: another building hides its own footprint', () => {
  const shed = building(
    'b2',
    [
      [10, 60],
      [30, 60],
      [30, 100],
      [10, 100],
    ],
    3,
  );
  const coverage = computeCoverage({
    camera: cam({ xFt: 20, yFt: 0, heading: 0, mountFt: 12 }),
    model: MODEL,
    buildings: [shed],
    // Target plane at 8 ft: the 3 ft walls are below it and cut nothing.
    settings: { ...settings, targetHeightFt: 8 },
  });
  const axis = feet(rayAt(coverage, 0).intervals);
  assert.equal(coversFt(axis, 50), true);
  assert.equal(
    coversFt(axis, 80),
    false,
    'the middle of the shed is its roof, not ground',
  );
  assert.equal(coversFt(axis, 110), true);
});

test('coverage polygons never reach behind a tall wall, and keep what is visible', () => {
  const wall = building(
    'w1',
    [
      [-200, 60],
      [200, 60],
      [200, 61],
      [-200, 61],
    ],
    20,
  );
  const coverage = computeCoverage({
    camera: cam({ mountFt: 10, tilt: 30 }),
    model: MODEL,
    buildings: [wall],
    settings,
  });
  const rings = ringsXY(coveragePolygons(coverage));
  assert.ok(rings.length >= 1);

  // Visible ground in front of the wall.
  for (const [xFt, yFt] of [
    [0, 15],
    [0, 40],
    [0, 55],
    [12, 30],
    [-12, 30],
  ]) {
    assert.ok(
      inAnyRing({ x: toM(xFt, 'ft'), y: toM(yFt, 'ft') }, rings),
      `${xFt},${yFt} ft is in the open and must be covered`,
    );
  }
  // Ground behind the wall, sampled across the fan, is never covered.
  for (const [xFt, yFt] of [
    [0, 65],
    [0, 90],
    [0, 150],
    [30, 100],
    [-30, 100],
    [60, 70],
  ]) {
    assert.equal(
      inAnyRing({ x: toM(xFt, 'ft'), y: toM(yFt, 'ft') }, rings),
      false,
      `${xFt},${yFt} ft is behind a 20 ft wall and must not be covered`,
    );
  }
  // Every polygon has area, and none is a degenerate sliver.
  for (const ring of rings) {
    assert.ok(ring.length >= 3);
    const area =
      ring.reduce((sum, point, index) => {
        const next = ring[(index + 1) % ring.length];
        return sum + point.x * next.y - next.x * point.y;
      }, 0) / 2;
    assert.ok(Math.abs(area) > 1e-6, `polygon area ${area} is not zero-area`);
  }
  // Clipping to a range band keeps the polygons inside it.
  const band = ringsXY(
    coveragePolygons(coverage, { minM: toM(5, 'ft'), maxM: toM(30, 'ft') }),
  );
  for (const ring of band) {
    for (const point of ring) {
      const r = Math.hypot(point.x, point.y);
      assert.ok(r <= toM(30, 'ft') + 1e-6, `clipped radius ${r}`);
    }
  }
  assert.ok(band.length >= 1);
});

test('a straight-down camera covers a region all round the pole', () => {
  const coverage = computeCoverage({
    camera: cam({ xFt: 0, yFt: 0, heading: 0, mountFt: 12, tilt: 90 }),
    model: MODEL,
    buildings: [],
    settings,
  });
  assert.equal(coverage.fullCircle, true);
  assert.equal(coverage.maxFanDeg, 180);
  assert.ok(rayAt(coverage, -180) && rayAt(coverage, 180));
  const axis = feet(rayAt(coverage, 0).intervals);
  // Half the vertical frame: 12 ft * tan(30 deg) along north.
  assert.ok(Math.abs(axis[0][0]) < 1e-9);
  assert.ok(Math.abs(axis[0][1] - 12 * Math.tan(30 * DEG)) < 1e-6);

  const rings = ringsXY(coveragePolygons(coverage));
  assert.equal(rings.length, 1);
  // The fan closes: the pole is inside and the outline goes all the way round.
  assert.equal(inAnyRing({ x: 0, y: 0 }, rings), true);
  for (const [dxFt, dyFt, label] of [
    [0, 4, 'north'],
    [4, 0, 'east'],
    [0, -4, 'south'],
    [-4, 0, 'west'],
  ]) {
    assert.ok(
      inAnyRing({ x: toM(dxFt, 'ft'), y: toM(dyFt, 'ft') }, rings),
      `${label} of the pole is covered`,
    );
  }
  for (const [dxFt, dyFt] of [
    [0, 20],
    [20, 0],
  ]) {
    assert.equal(
      inAnyRing({ x: toM(dxFt, 'ft'), y: toM(dyFt, 'ft') }, rings),
      false,
      'far outside the 12 ft drop is not covered',
    );
  }
});

test('aimPoint and aimFromPoint are inverse', () => {
  const camera = cam({ xFt: 0, yFt: 0, heading: 37, tilt: 25, mountFt: 12 });
  const maxRangeM = toM(settings.maxRangeFt, 'ft');
  const point = aimPoint(camera, 0, maxRangeM);
  const aim = aimFromPoint(camera, point, 0);
  assert.ok(Math.abs(aim.headingDeg - 37) < 1e-4, `heading ${aim.headingDeg}`);
  assert.ok(Math.abs(aim.tiltDeg - 25) < 1e-4, `tilt ${aim.tiltDeg}`);
  // The aim point is where 12 ft at 25 deg below horizontal meets the ground.
  const rangeFt = Math.hypot(...Object.values(toXY(point))) / FT_M;
  assert.ok(Math.abs(rangeFt - 12 / Math.tan(25 * DEG)) < 1e-6);

  // A level camera never reaches the ground, so the aim point is held at the
  // maximum range down the heading.
  const level = aimPoint({ ...camera, tiltDeg: 0 }, 0, maxRangeM);
  const levelFt = Math.hypot(...Object.values(toXY(level))) / FT_M;
  assert.ok(Math.abs(levelFt - settings.maxRangeFt) < 1e-6);
  // And a straight-down camera aims at its own pole.
  const down = aimPoint({ ...camera, tiltDeg: 90 }, 0, maxRangeM);
  assert.ok(Math.hypot(...Object.values(toXY(down))) < 1e-6);
  // Aiming at a point above the target plane raises the tilt as expected.
  const raised = aimFromPoint(camera, atFt(0, 40), 0);
  assert.ok(
    Math.abs(raised.headingDeg) < 1e-6 ||
      Math.abs(raised.headingDeg - 360) < 1e-6,
  );
  assert.ok(raised.tiltDeg < 25);
});

test('snapToBuildings lands outside the building, or leaves a free point alone', () => {
  const box = building(
    'b1',
    [
      [0, 0],
      [40, 0],
      [40, 40],
      [0, 40],
    ],
    16,
  );
  const options = {
    snapDistanceM: toM(settings.snapDistanceFt, 'ft'),
    snapOffsetM: toM(settings.snapOffsetFt, 'ft'),
  };

  // A point just inside the south wall is pushed out by the snap offset.
  const inside = atFt(20, 0.2);
  const snapped = snapToBuildings(inside, [box], options);
  assert.equal(snapped.snapped, true);
  assert.equal(snapped.buildingId, 'b1');
  const ring = box.ring.map(toXY);
  assert.equal(
    pointInRing(toXY(snapped), ring),
    false,
    'the snapped point is outside',
  );
  const offsetM = Math.abs(toXY(snapped).y);
  assert.ok(
    Math.abs(offsetM - toM(settings.snapOffsetFt, 'ft')) < 1e-3,
    `offset ${offsetM}`,
  );

  // Far from every wall: untouched.
  const away = atFt(20, -60);
  assert.deepEqual(snapToBuildings(away, [box], options), {
    lon: away.lon,
    lat: away.lat,
    snapped: false,
    buildingId: null,
  });

  // Already outside by more than the offset: kept, but reported as snapped.
  const outside = atFt(20, -3);
  const kept = snapToBuildings(outside, [box], options);
  assert.equal(kept.snapped, true);
  assert.equal(kept.lon, outside.lon);
  assert.equal(kept.lat, outside.lat);

  // No buildings at all, or no snap distance: nothing happens.
  assert.equal(snapToBuildings(inside, [], options).snapped, false);
  assert.equal(
    snapToBuildings(inside, [box], { snapDistanceM: 0, snapOffsetM: 0.15 })
      .snapped,
    false,
  );
});

test('coverage is clamped to the configured range and stays ascending', () => {
  const coverage = computeCoverage({
    camera: cam({ mountFt: 12, tilt: 20 }),
    model: G5,
    buildings: [],
    settings,
  });
  const maxM = toM(settings.maxRangeFt, 'ft');
  for (const ray of coverage.rays) {
    let previous = 0;
    for (const [a, b] of ray.intervals) {
      assert.ok(b - a > MIN_INTERVAL_M);
      assert.ok(a >= previous - 1e-9, 'intervals are ascending');
      assert.ok(a >= 0 && b <= maxM + 1e-6);
      previous = b;
    }
  }
  const phis = coverage.rays.map((ray) => ray.phiDeg);
  assert.deepEqual(
    phis,
    [...phis].sort((a, b) => a - b),
  );
  assert.equal(coverage.rays[0].phiDeg, -coverage.maxFanDeg);
  assert.equal(
    coverage.rays[coverage.rays.length - 1].phiDeg,
    coverage.maxFanDeg,
  );
});

test('a wall on lower ground is measured from the camera ground', () => {
  // The building's ground sits 10 ft below the camera's: a 12 ft wall is only
  // 2 ft high from the camera's point of view, so the shadow is finite.
  const lower = building(
    'w1',
    [
      [-50, 20],
      [50, 20],
      [50, 20.98],
      [-50, 20.98],
    ],
    12,
    {
      groundM: -toM(10, 'ft'),
    },
  );
  const coverage = computeCoverage({
    camera: { ...cam({ mountFt: 10, tilt: 30 }), groundM: 0 },
    model: MODEL,
    buildings: [lower],
    settings,
  });
  const axis = feet(rayAt(coverage, 0).intervals);
  // H = 2 ft above the camera's ground, h = 10 ft: shadow to d * 10 / 8 from
  // the slab's far edge (20.98 ft), so it ends at 26.225 ft.
  assert.equal(axis.length, 2, JSON.stringify(axis));
  assert.ok(
    Math.abs(axis[1][0] - 26.225) < 1e-6,
    `shadow ends at ${axis[1][0]} ft`,
  );
  assert.equal(coversFt(axis, 26), false);
  assert.equal(coversFt(axis, 27), true);

  // With either ground unknown the difference is taken as zero, so the same
  // 12 ft wall at the same spot now blocks everything beyond it.
  const unknown = building(
    'w1',
    [
      [-50, 20],
      [50, 20],
      [50, 20.98],
      [-50, 20.98],
    ],
    12,
  );
  const flat = computeCoverage({
    camera: cam({ mountFt: 10, tilt: 30 }),
    model: MODEL,
    buildings: [unknown],
    settings,
  });
  assert.equal(coversFt(feet(rayAt(flat, 0).intervals), 27), false);
});

test('concave building: a camera just inside it cuts roof, not the open gap', () => {
  // A U shape open to the north; the camera is 1 ft inside the west arm.
  const u = building(
    'u',
    [
      [0, 0],
      [60, 0],
      [60, 40],
      [40, 40],
      [40, 10],
      [20, 10],
      [20, 40],
      [0, 40],
    ],
    8,
  );
  const coverage = computeCoverage({
    camera: cam({ xFt: 19, yFt: 25, heading: 90, mountFt: 30, tilt: 30 }),
    model: MODEL,
    buildings: [u],
    settings,
  });
  const axis = feet(rayAt(coverage, 0).intervals);
  const covers = (ft) => coversFt(axis, ft);
  assert.equal(covers(30), false, 'the east arm roof is not ground');
  assert.ok(
    axis.every(([a]) => a >= 0.9),
    `own roof covered: ${axis}`,
  );
});

test('a camera just outside a low wall, looking in, never covers that roof', () => {
  const box = buildingM(
    'b1',
    [
      [-6, 0.3],
      [6, 0.3],
      [6, 12.3],
      [-6, 12.3],
    ],
    3,
  );
  const coverage = computeCoverage({
    camera: cam({ xM: 0, yM: 0, heading: 0, mountM: 6, tilt: 30 }),
    model: MODEL,
    buildings: [box],
    settings,
  });
  for (const [a, b] of rayAt(coverage, 0).intervals) {
    assert.ok(b <= 0.3 + 1e-6 || a >= 12.3 - 1e-6, `roof covered: ${a}..${b}`);
  }
});
