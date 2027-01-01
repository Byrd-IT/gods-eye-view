/**
 * Site design coverage geometry: our own pinhole maths. No Cesium, no DOM,
 * and no vendor design tool anywhere in the derivation.
 *
 * Local frame: metres east (+x) and north (+y) from the camera, azimuth
 * clockwise from north, so a range `r` at azimuth `az` is
 * `(r sin az, r cos az)`. A ground point at range `r`, `phi` off the heading,
 * is inside the image exactly when four linear inequalities in `r` hold, so
 * each ray's visible stretch of ground is an exact interval rather than a
 * sampled guess.
 */
import {
  makeFrame,
  bearingDeg,
  groundDistanceM,
  toDeg,
} from '../dronePlan/geo.js';
import { FT_M, toM } from './units.js';

const DEG = Math.PI / 180;
const TINY = 1e-12;
/** Intervals shorter than this are dropped: they are noise, not ground. */
export const MIN_INTERVAL_M = 0.01;
/** Rays are added this far either side of every wall endpoint, in degrees. */
export const FAN_EPS_DEG = 0.001;
const POLY_MIN_AREA_M2 = 1e-6;

const clamp = (value, min, max) =>
  value < min ? min : value > max ? max : value;
const isObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Compass degrees into [0, 360). */
const wrap360 = (deg) => {
  const wrapped = ((deg % 360) + 360) % 360;
  return wrapped === 360 ? 0 : wrapped;
};

/** Degrees into (-180, 180]. */
const wrap180 = (deg) => {
  let d = ((((deg + 180) % 360) + 360) % 360) - 180;
  if (d === -180) d = 180;
  return d;
};

const atan2Deg = (y, x) => Math.atan2(y, x) / DEG;

/** Area of an open ring of `{x,y}` points, in square metres (signed). */
function ringAreaXY(points) {
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

/**
 * Effective field of view at a zoom step. The zoom is linear in focal length,
 * i.e. linear in 1/tan(half angle), from the wide end (0) to the tele end (1).
 * @param {{fov:{wide:{h:number,v:number}, tele?:{h:number,v:number}}}} model
 * @param {number} [zoom] 0 wide .. 1 tele
 * @returns {{hfovDeg:number, vfovDeg:number}}
 */
export function effectiveFov(model, zoom = 0) {
  const wide = model?.fov?.wide;
  if (!isObject(wide) || !(wide.h > 0) || !(wide.v > 0))
    throw new Error('geometry: model has no field of view');
  const tele = model.fov.tele;
  if (!isObject(tele) || !(tele.h > 0) || !(tele.v > 0))
    return { hfovDeg: wide.h, vfovDeg: wide.v };
  const z = clamp(Number(zoom) || 0, 0, 1);
  const lerp = (from, to) => {
    const f0 = 1 / Math.tan((from / 2) * DEG);
    const f1 = 1 / Math.tan((to / 2) * DEG);
    return 2 * toDeg(Math.atan(1 / (f0 + (f1 - f0) * z)));
  };
  return { hfovDeg: lerp(wide.h, tele.h), vfovDeg: lerp(wide.v, tele.v) };
}

/**
 * Line-of-sight distance (metres) at which a band's pixel density is reached:
 * `pxPerFt = widthPx / (2 d tan(hfov/2))` with d in feet, so
 * `d = widthPx / (2 pxPerFt tan(hfov/2))` feet.
 * @param {number} widthPx
 * @param {number} hfovDeg
 * @param {number} pxPerFt
 */
export function bandDistanceM(widthPx, hfovDeg, pxPerFt) {
  const width = Number(widthPx);
  const fov = Number(hfovDeg);
  const density = Number(pxPerFt);
  if (!Number.isFinite(width) || width <= 0) return 0;
  if (!Number.isFinite(fov) || fov <= 0 || fov >= 180) return 0;
  if (!Number.isFinite(density) || density <= 0) return 0;
  const feet = width / (2 * density * Math.tan((fov / 2) * DEG));
  return feet * FT_M;
}

/**
 * A line-of-sight distance on the ground: `sqrt(slant^2 - diff^2)`, or null
 * when the sight line never reaches the ground (`slant <= |diff|`: the drop
 * is all of it) or an input is not a number. A range that does not exist is
 * null, not a range of zero, so nothing downstream draws a band at the camera.
 * @returns {number|null}
 */
export function groundRangeM(slantM, heightDiffM) {
  const slant = Number(slantM);
  const diff = Number(heightDiffM);
  if (!Number.isFinite(slant) || !Number.isFinite(diff)) return null;
  const drop = Math.abs(diff);
  if (!(slant > drop)) return null;
  return Math.sqrt(slant * slant - drop * drop);
}

/**
 * The exact range interval (metres) that the image covers along one ground
 * ray, before any wall or roof is considered; null when the ray misses the
 * target plane.
 * @param {{phiRad:number, tiltRad:number, th:number, tv:number, dM:number,
 *          maxRangeM:number}} frame
 * @returns {[number, number] | null}
 */
export function frameInterval({ phiRad, tiltRad, th, tv, dM, maxRangeM }) {
  const cosP = Math.cos(phiRad);
  const sinP = Math.sin(phiRad);
  const cosA = Math.cos(tiltRad);
  const sinA = Math.sin(tiltRad);
  const D = dM;
  let lo = 0;
  let hi = Math.max(0, maxRangeM);

  /**
   * Apply `r * A + B >= 0`. Returns false when no `r` can satisfy it.
   * `strict` is used for the "in front of the lens" inequality only.
   */
  const apply = (A, B, strict = false) => {
    if (Math.abs(A) < TINY) {
      if (B > TINY) return true;
      if (B < -TINY) return false;
      return !strict;
    }
    const bound = -B / A;
    if (A > 0) lo = Math.max(lo, strict ? bound + 1e-9 : bound);
    else hi = Math.min(hi, strict ? bound - 1e-9 : bound);
    return true;
  };

  // In front: r cos p cos a + D sin a > 0
  if (!apply(cosP * cosA, D * sinA, true)) return null;
  // Bottom edge: r cos p (tv cos a + sin a) + D (tv sin a - cos a) >= 0
  if (!apply(cosP * (tv * cosA + sinA), D * (tv * sinA - cosA))) return null;
  // Top edge: r cos p (tv cos a - sin a) + D (tv sin a + cos a) >= 0
  if (!apply(cosP * (tv * cosA - sinA), D * (tv * sinA + cosA))) return null;
  // Sides: r (th cos p cos a - |sin p|) + th D sin a >= 0
  if (!apply(th * cosP * cosA - Math.abs(sinP), th * D * sinA)) return null;

  lo = Math.max(lo, 0);
  hi = Math.min(hi, maxRangeM);
  // A ray exactly on the fan edge touches the ground at a single point (the
  // frame corner): that apex is real, so it is returned, not dropped. The gap
  // there is float noise, hence the relative tolerance.
  if (!(hi - lo >= -1e-6 * Math.max(1, Math.abs(hi))) || hi <= 0) return null;
  return hi > lo ? [lo, hi] : [lo, lo];
}

/**
 * Even-odd point in ring, boundary included.
 * @param {{x:number,y:number}} point
 * @param {Array<{x:number,y:number}>} ringXY open ring
 */
export function pointInRing(point, ringXY) {
  if (!isObject(point) || !Array.isArray(ringXY) || ringXY.length < 3)
    return false;
  const { x, y } = point;
  let inside = false;
  for (let i = 0, j = ringXY.length - 1; i < ringXY.length; j = i, i += 1) {
    const a = ringXY[i];
    const b = ringXY[j];
    if (!a || !b) continue;
    // On the edge counts as inside: a camera snapped onto a wall is on the
    // building, and a point tested exactly on a shared edge must not flip.
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    if (len2 > 0) {
      const t = clamp(((x - a.x) * dx + (y - a.y) * dy) / len2, 0, 1);
      const px = a.x + t * dx;
      const py = a.y + t * dy;
      if (Math.hypot(x - px, y - py) < 1e-7) return true;
    }
    const straddles = a.y > y !== b.y > y;
    if (!straddles) continue;
    const cross = ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x;
    if (x < cross) inside = !inside;
  }
  return inside;
}

/** Distance from a point to a segment, metres. */
function pointSegmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t =
    len2 > 0 ? clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/**
 * Where the ray `t * (ux, uy)` (t > 0) crosses segment A-B. `s` is the
 * position along the segment; `halfOpen` counts the end vertex once, which is
 * what the even-odd interior walk needs.
 */
function raySegment(ux, uy, ax, ay, bx, by, halfOpen = false) {
  const dx = bx - ax;
  const dy = by - ay;
  const den = ux * dy - uy * dx;
  if (Math.abs(den) < TINY) return null;
  const t = (ax * dy - ay * dx) / den;
  if (!(t > 0) || !Number.isFinite(t)) return null;
  const s = (ax * uy - ay * ux) / den;
  if (halfOpen) {
    if (s < -1e-12 || s >= 1 - 1e-12) return null;
  } else if (s < -1e-9 || s > 1 + 1e-9) return null;
  return t;
}

/**
 * The stretches of a ray that lie inside a ring, as [in, out] ranges.
 * `fromInside` is used when the ray starts inside the ring (a camera mounted
 * on the wall of that building): the first stretch then begins at the camera
 * itself, so its start is seeded at 0 instead of waiting for an entry hit.
 */
function rayRingIntervals(ux, uy, ringXY, fromInside = false) {
  const hits = [];
  for (let i = 0; i < ringXY.length; i += 1) {
    const a = ringXY[i];
    const b = ringXY[(i + 1) % ringXY.length];
    const t = raySegment(ux, uy, a.x, a.y, b.x, b.y, true);
    if (t !== null) hits.push(t);
  }
  hits.sort((p, q) => p - q);
  const list =
    fromInside && !(hits.length && hits[0] <= 1e-9) ? [0, ...hits] : hits;
  const out = [];
  for (let i = 0; i + 1 < list.length; i += 2) out.push([list[i], list[i + 1]]);
  return out;
}

/** Subtracts each cut range from every range in `list`. */
function subtractIntervals(list, cuts) {
  let out = list;
  for (const [c1, c2] of cuts) {
    if (!(c2 > c1)) continue;
    const next = [];
    for (const [a, b] of out) {
      if (c2 <= a + TINY || c1 >= b - TINY) {
        next.push([a, b]);
        continue;
      }
      if (c1 > a + TINY) next.push([a, Math.min(c1, b)]);
      if (c2 < b - TINY) next.push([Math.max(c2, a), b]);
    }
    out = next;
    if (!out.length) return out;
  }
  return out;
}

/** Sorted, de-duplicated intervals; neighbouring pieces are joined. */
function tidyIntervals(list) {
  const sorted = list.slice().sort((p, q) => p[0] - q[0]);
  const out = [];
  for (const [a, b] of sorted) {
    if (b - a <= 0) continue;
    const last = out[out.length - 1];
    if (last && a - last[1] < 1e-9) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Building rings and wall segments in the camera's local frame. */
function prepareOccluders({ frame, buildings, camera, tolM, maxRangeM }) {
  const prepared = [];
  for (const building of Array.isArray(buildings) ? buildings : []) {
    if (
      !isObject(building) ||
      !Array.isArray(building.ring) ||
      building.ring.length < 3
    )
      continue;
    const xy = [];
    for (const corner of building.ring) {
      if (!isObject(corner)) continue;
      const lon = Number(corner.lon);
      const lat = Number(corner.lat);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      xy.push(frame.toXY(lon, lat));
    }
    if (xy.length < 3) continue;
    const wallHeightM = Number(building.wallHeightM);
    if (!Number.isFinite(wallHeightM) || wallHeightM <= 0) continue;
    const buildingGround = Number.isFinite(building.groundM)
      ? building.groundM
      : null;
    const cameraGround = Number.isFinite(camera?.groundM)
      ? camera.groundM
      : null;
    const groundDelta =
      buildingGround !== null && cameraGround !== null
        ? buildingGround - cameraGround
        : 0;
    const H = wallHeightM + groundDelta;
    const onOutline = pointInRing({ x: 0, y: 0 }, xy);
    const edges = [];
    let nearestEdgeM = Infinity;
    for (let i = 0; i < xy.length; i += 1) {
      const a = xy[i];
      const b = xy[(i + 1) % xy.length];
      const minDist = pointSegmentDistance(0, 0, a.x, a.y, b.x, b.y);
      if (minDist < nearestEdgeM) nearestEdgeM = minDist;
      if (minDist > maxRangeM + tolM + 1) continue;
      edges.push({
        ax: a.x,
        ay: a.y,
        bx: b.x,
        by: b.y,
        H,
        minDist,
        mounting: minDist <= tolM + 1e-9,
      });
    }
    if (!edges.length) continue;
    // A camera within the tolerance of a wall is mounted on it, standing on
    // the line or just either side of it. Only one that is more than the
    // tolerance inside the outline is indoors, where it sees the floor.
    const mounted = nearestEdgeM <= tolM + 1e-9;
    const indoor = onOutline && !mounted;
    prepared.push({ id: building.id ?? null, xy, edges, mounted, indoor, H });
  }
  return prepared;
}

/**
 * Full ground coverage of one camera.
 * @param {{camera:object, model:object, buildings?:object[], settings:object}} input
 */
export function computeCoverage({
  camera,
  model,
  buildings = [],
  settings = {},
} = {}) {
  const cam = isObject(camera) ? camera : {};
  const cfg = isObject(settings) ? settings : {};
  const lon = Number(cam.lon);
  const lat = Number(cam.lat);
  const frame = makeFrame(
    Number.isFinite(lon) ? lon : 0,
    Number.isFinite(lat) ? lat : 0,
  );
  const headingDeg = wrap360(Number(cam.headingDeg) || 0);
  const tiltDeg = clamp(Number(cam.tiltDeg) || 0, 0, 90);
  const heightM = Math.max(0, Number(cam.mountHeightM) || 0);
  const targetHeightM = toM(Number(cfg.targetHeightFt) || 0, 'ft');
  const maxRangeM = Math.max(0, toM(Number(cfg.maxRangeFt) || 0, 'ft'));
  const tolM = Math.max(0, toM(Number(cfg.mountWallToleranceFt) || 0, 'ft'));
  const stepDeg = clamp(Number(cfg.rayStepDeg) || 1, 0.05, 30);

  const fov = effectiveFov(model, cam.zoom);
  const th = Math.tan((fov.hfovDeg / 2) * DEG);
  const tv = Math.tan((fov.vfovDeg / 2) * DEG);
  const tiltRad = tiltDeg * DEG;
  const dM = heightM - targetHeightM;
  const fullCircle = tiltDeg + fov.vfovDeg / 2 >= 90 - 1e-9;
  const maxFanDeg = fullCircle
    ? 180
    : Math.max(
        Math.abs(atan2Deg(th, Math.cos(tiltRad) - tv * Math.sin(tiltRad))),
        Math.abs(atan2Deg(th, Math.cos(tiltRad) + tv * Math.sin(tiltRad))),
      );

  const prepared = prepareOccluders({
    frame,
    buildings,
    camera: cam,
    tolM,
    maxRangeM,
  });

  /** Visible ground intervals along one ray, walls and roofs included. */
  const sample = (phiRad) => {
    const base = frameInterval({ phiRad, tiltRad, th, tv, dM, maxRangeM });
    if (!base) return [];
    const az = headingDeg * DEG + phiRad;
    const ux = Math.sin(az);
    const uy = Math.cos(az);
    const cuts = [];
    // Just beyond the tolerance along this ray: inside the outline means the
    // ray leads into the building the camera is mounted on.
    const probeM = tolM + 0.05;
    for (const body of prepared) {
      const intoBody =
        body.mounted &&
        pointInRing({ x: ux * probeM, y: uy * probeM }, body.xy);
      for (const edge of body.edges) {
        if (edge.minDist > maxRangeM + 1e-9) continue;
        if (edge.mounting) {
          // The wall this camera hangs on: it never blinds the camera
          // outward, but a ray that leads into its own building still meets
          // it, so the far walls keep blocking.
          if (!intoBody) continue;
        }
        const hit = raySegment(ux, uy, edge.ax, edge.ay, edge.bx, edge.by);
        if (hit === null) continue;
        if (edge.H <= targetHeightM + 1e-9) continue; // below the sight line: no cut
        if (edge.H >= heightM - 1e-9 || dM <= 0) {
          cuts.push([hit, maxRangeM]);
        } else {
          cuts.push([hit, (hit * dM) / (heightM - edge.H)]);
        }
      }
      // A roof is not ground: the stretch of ray inside a footprint goes,
      // starting at the camera itself when the camera stands inside the
      // outline (the first hit is then an exit, whichever way it leads).
      const fromInside =
        intoBody || (body.mounted && pointInRing({ x: 0, y: 0 }, body.xy));
      if (!body.indoor)
        for (const range of rayRingIntervals(ux, uy, body.xy, fromInside))
          cuts.push(range);
    }
    const visible = subtractIntervals([base], cuts)
      .map(([a, b]) => [Math.max(a, 0), Math.min(b, maxRangeM)])
      .filter(
        ([a, b]) =>
          b - a > MIN_INTERVAL_M ||
          // The fan edge is the frame corner touching the ground: a point.
          (Math.abs(Math.abs(phiRad) / DEG - maxFanDeg) < 1e-9 && b - a >= 0),
      );
    return tidyIntervals(visible);
  };

  const phiDegs = [];
  const addPhi = (deg) => {
    if (!(deg >= -maxFanDeg - 1e-9) || !(deg <= maxFanDeg + 1e-9)) return;
    phiDegs.push(clamp(deg, -maxFanDeg, maxFanDeg));
  };
  for (
    let k = Math.ceil(-maxFanDeg / stepDeg);
    k * stepDeg <= maxFanDeg + 1e-9;
    k += 1
  )
    addPhi(k * stepDeg);
  addPhi(-maxFanDeg);
  addPhi(maxFanDeg);
  // The four corners of the frame are kinks in the ground outline: the far
  // edge switches from the top edge to a side edge at the top corners (and the
  // near edge at the bottom corners). A ray exactly there keeps the point.
  for (const side of [1, -1]) {
    const corner = atan2Deg(
      th,
      Math.cos(tiltRad) + side * tv * Math.sin(tiltRad),
    );
    addPhi(corner);
    addPhi(-corner);
  }
  // One ray just each side of every wall endpoint in range.
  if (maxRangeM > 0) {
    for (const body of prepared) {
      for (const corner of body.xy) {
        if (Math.hypot(corner.x, corner.y) > maxRangeM) continue;
        const rel = wrap180(atan2Deg(corner.x, corner.y) - headingDeg);
        addPhi(rel - FAN_EPS_DEG);
        addPhi(rel + FAN_EPS_DEG);
      }
    }
  }
  phiDegs.sort((a, b) => a - b);

  const rays = [];
  let previous = null;
  for (const phiDeg of phiDegs) {
    if (previous !== null && phiDeg - previous < 1e-9) continue;
    previous = phiDeg;
    rays.push({ phiDeg, intervals: sample(phiDeg * DEG) });
  }

  const bands = (Array.isArray(cfg.bands) ? cfg.bands : []).map((band) => {
    const slantM = bandDistanceM(
      model?.resolution?.width,
      fov.hfovDeg,
      band.pxPerFt,
    );
    return { id: band.id, slantM, rangeM: groundRangeM(slantM, dM) };
  });
  const irSlant = Number(model?.irRangeM);
  const irRangeM =
    Number.isFinite(irSlant) && irSlant > 0 ? groundRangeM(irSlant, dM) : null;

  return {
    origin: frame.toLonLat(0, 0),
    headingDeg,
    heightM,
    targetHeightM,
    maxRangeM,
    fullCircle,
    rays,
    bands,
    irRangeM,
    // Extras the panel uses; not part of the stored document.
    fov,
    maxFanDeg,
    sample,
  };
}

const clipTo = (intervals, minM, maxM) => {
  const out = [];
  for (const [a, b] of intervals) {
    const lo = Math.max(a, minM);
    const hi = Math.min(b, maxM);
    // A point interval survives: it is the frame corner on the fan edge.
    if (hi > lo || (b - a <= 1e-9 && hi >= lo - 1e-12)) out.push([lo, hi]);
  }
  return out;
};

/**
 * Ground polygons between two ranges, ready for Cesium.
 *
 * Adjacent rays with the same number of intervals are joined into strips, and
 * consecutive strips become one polygon (near edge forward, far edge
 * reversed). Where the counts differ the cell uses the mid ray's intervals, so
 * a coverage edge never leaves a hole. Zero-area polygons are dropped.
 *
 * @param {object} coverage from computeCoverage
 * @param {{minM?:number, maxM?:number}} [range]
 * @returns {Array<Array<{lon:number,lat:number}>>}
 */
export function coveragePolygons(coverage, { minM = 0, maxM = Infinity } = {}) {
  const rays = Array.isArray(coverage?.rays) ? coverage.rays : [];
  const origin = coverage?.origin;
  if (rays.length < 2 || !isObject(origin)) return [];
  const frame = makeFrame(Number(origin.lon) || 0, Number(origin.lat) || 0);
  const headingDeg = Number(coverage.headingDeg) || 0;
  const sample = typeof coverage.sample === 'function' ? coverage.sample : null;

  const lists = rays.map((ray) =>
    clipTo(Array.isArray(ray.intervals) ? ray.intervals : [], minM, maxM),
  );

  const polygons = [];
  const emit = (run) => {
    const xy = [];
    const push = (phiDeg, radiusM) => {
      const az = (headingDeg + phiDeg) * DEG;
      const point = { x: radiusM * Math.sin(az), y: radiusM * Math.cos(az) };
      const last = xy[xy.length - 1];
      if (
        last &&
        Math.abs(last.x - point.x) < 1e-9 &&
        Math.abs(last.y - point.y) < 1e-9
      )
        return;
      xy.push(point);
    };
    for (const [phiDeg, radiusM] of run.near) push(phiDeg, radiusM);
    for (let i = run.far.length - 1; i >= 0; i -= 1)
      push(run.far[i][0], run.far[i][1]);
    const same = (p, q) =>
      Math.abs(p.x - q.x) < 1e-9 && Math.abs(p.y - q.y) < 1e-9;
    // Close the ring: a point repeated at the end is the fan closing on itself
    // (or the near edge collapsing onto the origin), not a corner.
    if (xy.length > 3 && same(xy[xy.length - 1], xy[0])) xy.pop();
    if (xy.length > 3 && same(xy[xy.length - 1], xy[1])) xy.pop();
    if (xy.length < 3) return;
    if (Math.abs(ringAreaXY(xy)) < POLY_MIN_AREA_M2) return;
    polygons.push(xy.map((point) => frame.toLonLat(point.x, point.y)));
  };

  let open = [];
  const flushAll = () => {
    for (const run of open) emit(run);
    open = [];
  };

  for (let i = 0; i + 1 < rays.length; i += 1) {
    const phiA = rays[i].phiDeg;
    const phiB = rays[i + 1].phiDeg;
    const same = lists[i].length === lists[i + 1].length;
    let nearA;
    let farA;
    let nearB;
    let farB;
    if (same) {
      nearA = lists[i].map(([lo]) => lo);
      farA = lists[i].map(([, hi]) => hi);
      nearB = lists[i + 1].map(([lo]) => lo);
      farB = lists[i + 1].map(([, hi]) => hi);
    } else {
      // Counts differ across the cell: the mid ray decides what the cell
      // covers, applied to both of its rays, so there is no gap and no sliver.
      const mid = sample
        ? clipTo(sample(((phiA + phiB) / 2) * DEG), minM, maxM)
        : [];
      nearA = mid.map(([lo]) => lo);
      farA = mid.map(([, hi]) => hi);
      nearB = nearA;
      farB = farA;
    }
    const count = nearA.length;

    const kept = [];
    for (const run of open) {
      const lastNear = run.near[run.near.length - 1][1];
      const lastFar = run.far[run.far.length - 1][1];
      if (
        run.k < count &&
        Math.abs(lastNear - nearA[run.k]) < 1e-9 &&
        Math.abs(lastFar - farA[run.k]) < 1e-9
      ) {
        run.near.push([phiB, nearB[run.k]]);
        run.far.push([phiB, farB[run.k]]);
        kept.push(run);
      } else {
        emit(run);
      }
    }
    open = kept;

    for (let k = 0; k < count; k += 1) {
      if (open.some((run) => run.k === k)) continue;
      open.push({
        k,
        near: [
          [phiA, nearA[k]],
          [phiB, nearB[k]],
        ],
        far: [
          [phiA, farA[k]],
          [phiB, farB[k]],
        ],
      });
    }
  }
  flushAll();
  return polygons;
}

/**
 * Heading and tilt that put a point in the middle of the image.
 * @param {object} camera `{ lon, lat, mountHeightM }`
 * @param {{lon:number,lat:number}} target
 * @param {number} targetHeightM
 */
export function aimFromPoint(camera, target, targetHeightM) {
  const from = {
    lon: Number(camera?.lon) || 0,
    lat: Number(camera?.lat) || 0,
  };
  const to = {
    lon: Number(target?.lon) || 0,
    lat: Number(target?.lat) || 0,
  };
  const height = Math.max(0, Number(camera?.mountHeightM) || 0);
  const drop = height - (Number(targetHeightM) || 0);
  const flat = groundDistanceM(from, to);
  const headingDeg = flat > 1e-9 ? bearingDeg(from, to) : 0;
  const tiltDeg =
    flat > 1e-9 ? clamp(atan2Deg(drop, flat), 0, 90) : drop > 0 ? 90 : 0;
  return { headingDeg, tiltDeg };
}

/**
 * Where the centre of the image meets the target plane (clamped to the
 * camera's range when the tilt is too shallow to reach it).
 * @param {object} camera
 * @param {number} targetHeightM
 * @param {number} maxRangeM
 */
export function aimPoint(camera, targetHeightM, maxRangeM) {
  const lon = Number(camera?.lon) || 0;
  const lat = Number(camera?.lat) || 0;
  const headingDeg = wrap360(Number(camera?.headingDeg) || 0);
  const tiltDeg = clamp(Number(camera?.tiltDeg) || 0, 0, 90);
  const height = Math.max(0, Number(camera?.mountHeightM) || 0);
  const drop = height - (Number(targetHeightM) || 0);
  const limit = Number.isFinite(Number(maxRangeM))
    ? Math.max(0, Number(maxRangeM))
    : Infinity;
  const range =
    tiltDeg > 1e-9 && drop > 0
      ? Math.min(limit, drop / Math.tan(tiltDeg * DEG))
      : limit;
  const frame = makeFrame(lon, lat);
  const az = headingDeg * DEG;
  return frame.toLonLat(range * Math.sin(az), range * Math.cos(az));
}

/**
 * The nearest building edge within `snapDistanceM`, landing `snapOffsetM`
 * outside that building. A point already further outside than the offset is
 * left where it is.
 * @param {{lon:number,lat:number}} point
 * @param {object[]} buildings
 * @param {{snapDistanceM?:number, snapOffsetM?:number}} [options]
 */
export function snapToBuildings(
  point,
  buildings,
  { snapDistanceM = 0, snapOffsetM = 0 } = {},
) {
  const lon = Number(point?.lon) || 0;
  const lat = Number(point?.lat) || 0;
  const stay = { lon, lat, snapped: false, buildingId: null };
  const reach = Number(snapDistanceM);
  if (!Number.isFinite(reach) || reach <= 0) return stay;
  const offset = Math.max(0, Number(snapOffsetM) || 0);
  const frame = makeFrame(lon, lat);
  const origin = { x: 0, y: 0 };

  let best = null;
  for (const building of Array.isArray(buildings) ? buildings : []) {
    if (
      !isObject(building) ||
      !Array.isArray(building.ring) ||
      building.ring.length < 3
    )
      continue;
    const xy = [];
    for (const corner of building.ring) {
      const cLon = Number(corner?.lon);
      const cLat = Number(corner?.lat);
      if (!Number.isFinite(cLon) || !Number.isFinite(cLat)) continue;
      xy.push(frame.toXY(cLon, cLat));
    }
    if (xy.length < 3) continue;
    const inside = pointInRing(origin, xy);
    for (let i = 0; i < xy.length; i += 1) {
      const a = xy[i];
      const b = xy[(i + 1) % xy.length];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      if (!(len2 > 0)) continue;
      const t = clamp(
        ((origin.x - a.x) * dx + (origin.y - a.y) * dy) / len2,
        0,
        1,
      );
      const foot = { x: a.x + t * dx, y: a.y + t * dy };
      const distance = Math.hypot(foot.x, foot.y);
      if (distance > reach) continue;
      if (best && distance >= best.distance) continue;
      // Outward normal: the one whose probe is outside the footprint.
      const length = Math.sqrt(len2);
      let nx = -dy / length;
      let ny = dx / length;
      const probe = { x: foot.x + nx * 0.01, y: foot.y + ny * 0.01 };
      if (pointInRing(probe, xy) === inside) {
        nx = -nx;
        ny = -ny;
      }
      best = {
        distance,
        foot,
        nx,
        ny,
        inside,
        buildingId: building.id ?? null,
      };
    }
  }
  if (!best) return stay;
  if (!best.inside && best.distance >= offset)
    return { lon, lat, snapped: true, buildingId: best.buildingId };
  const target = {
    x: best.foot.x + best.nx * offset,
    y: best.foot.y + best.ny * offset,
  };
  const out = frame.toLonLat(target.x, target.y);
  return {
    lon: out.lon,
    lat: out.lat,
    snapped: true,
    buildingId: best.buildingId,
  };
}
