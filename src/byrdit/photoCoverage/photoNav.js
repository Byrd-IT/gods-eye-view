/** Previous/Next camera ordering for the Photo coverage panel. */

export const SAME_AREA_MIN_OVERLAP = 0.3;
export const SAME_AREA_MAX_STEPS = 200;
export const FLIGHT_GAP_S = 900;
export const FLIGHT_RESET_GAP_S = 120;

const isFiniteNumber = (value) =>
  typeof value === 'number' && Number.isFinite(value);

/** Only fully placed rows can be navigated; never guess a camera pose. */
export function navigable(photo) {
  if (!photo || typeof photo !== 'object') return false;
  if (photo.placed !== true) return false;
  if (typeof photo.name !== 'string' || photo.name.length === 0) return false;
  if (
    !isFiniteNumber(photo.x) ||
    !isFiniteNumber(photo.y) ||
    !isFiniteNumber(photo.z)
  ) {
    return false;
  }
  // The pose is placed on the globe from lat/lon: without them the tools
  // would show but nothing could be drawn.
  if (
    !isFiniteNumber(photo.lat) ||
    !isFiniteNumber(photo.lon) ||
    Math.abs(photo.lat) > 90 ||
    Math.abs(photo.lon) > 180
  ) {
    return false;
  }
  return (
    Array.isArray(photo.fwd) &&
    photo.fwd.length === 3 &&
    photo.fwd.every(isFiniteNumber)
  );
}

/**
 * Pull a capture timestamp and shutter counter out of a file name.
 * DJI names embed YYYYMMDDHHMMSS_nnnn; anything else falls back to the
 * last digit run so plain IMG_0001-style names still order correctly.
 */
export function captureInfo(name) {
  const text = typeof name === 'string' ? name : '';
  const match = text.match(/(\d{8})(\d{6})_(\d{4})/);
  if (match) {
    const stamp = match[1];
    const clock = match[2];
    const t = Date.UTC(
      Number(stamp.slice(0, 4)),
      Number(stamp.slice(4, 6)) - 1,
      Number(stamp.slice(6, 8)),
      Number(clock.slice(0, 2)),
      Number(clock.slice(2, 4)),
      Number(clock.slice(4, 6)),
    );
    return { t, n: Number(match[3]) };
  }
  const runs = text.match(/\d+/g);
  return { t: null, n: runs ? Number(runs[runs.length - 1]) : null };
}

/**
 * Split navigable photos into shooting flights. Timestamps are preferred;
 * without them the file-name counter is used, treating 999 -> 001 as a
 * wrap inside one flight and a small counter after a large one as a new
 * flight.
 */
export function flightGroups(
  photos,
  flightDate,
  { gapS = FLIGHT_GAP_S, resetGapS = FLIGHT_RESET_GAP_S } = {},
) {
  const list = Array.isArray(photos) ? photos : [];
  const rows = [];
  for (let i = 0; i < list.length; i++) {
    const photo = list[i];
    if (!navigable(photo)) continue;
    if (flightDate && photo.flight_date !== flightDate) continue;
    const { t, n } = captureInfo(photo.name);
    rows.push({ i, t, n, name: photo.name });
  }
  const byTime = rows.length > 0 && rows.every((row) => row.t !== null);
  const groups = byTime ? timeGroups(rows, gapS, resetGapS) : nameGroups(rows);
  return { groups, byTime };
}

function timeGroups(rows, gapS, resetGapS) {
  rows.sort((a, b) => a.t - b.t || (a.n ?? -1) - (b.n ?? -1) || a.i - b.i);
  const groups = [];
  let prev = null;
  for (const row of rows) {
    const gap = prev === null ? Infinity : (row.t - prev.t) / 1000;
    // A counter reset only ends a flight once enough time has passed;
    // a quick reset is just the camera cycling counters mid-flight.
    const reset =
      prev !== null &&
      row.n !== null &&
      prev.n !== null &&
      row.n < prev.n &&
      gap >= resetGapS;
    if (prev === null || gap >= gapS || reset) groups.push([row.i]);
    else groups[groups.length - 1].push(row.i);
    prev = row;
  }
  return groups;
}

function nameGroups(rows) {
  rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.i - b.i));
  let flight = 0;
  let cycle = 0;
  let prev = null;
  for (const row of rows) {
    row.flight = flight;
    row.newFlight = prev === null;
    if (prev !== null) {
      const prevN = prev.n;
      if (row.n !== null && prevN !== null && row.n < prevN) {
        if (prevN >= 900) {
          // 999 -> 001 is a counter wrap, not a new sortie.
          cycle += 1;
        } else {
          flight += 1;
          cycle = 0;
          row.flight = flight;
          row.newFlight = true;
        }
      }
    }
    row.key = cycle * 100000 + (row.n ?? 0);
    prev = row;
  }
  rows.sort((a, b) => a.flight - b.flight || a.key - b.key || a.i - b.i);
  const groups = [];
  for (const row of rows) {
    if (row.newFlight) groups.push([row.i]);
    else groups[groups.length - 1].push(row.i);
  }
  return groups;
}

/** The shooting order of the flight that contains `index`. */
export function flightOrder(photos, index) {
  const list = Array.isArray(photos) ? photos : [];
  const anchor = list[index];
  if (!anchor) return [];
  const { groups } = flightGroups(list, anchor.flight_date);
  const group = groups.find((ids) => ids.includes(index));
  return group ?? [];
}

function isPolygon(poly) {
  if (!Array.isArray(poly) || poly.length < 3) return false;
  return poly.every(
    (point) =>
      Array.isArray(point) &&
      point.length >= 2 &&
      isFiniteNumber(point[0]) &&
      isFiniteNumber(point[1]),
  );
}

function signedArea(poly) {
  let sum = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

export function polygonArea(poly) {
  if (!isPolygon(poly)) return 0;
  return Math.abs(signedArea(poly));
}

// The clipper assumes counter-clockwise edges, so normalise first.
function counterClockwise(poly) {
  return signedArea(poly) < 0 ? poly.slice().reverse() : poly;
}

function side(a, b, point) {
  return (b[0] - a[0]) * (point[1] - a[1]) - (b[1] - a[1]) * (point[0] - a[0]);
}

function edgeIntersection(p, q, a, b) {
  const dp = side(a, b, p);
  const dq = side(a, b, q);
  const denom = dp - dq;
  if (denom === 0) return [q[0], q[1]];
  const t = dp / denom;
  return [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
}

// Sutherland-Hodgman clip of a convex subject by a convex clip polygon.
function clipConvex(subject, clip) {
  let output = subject;
  for (let i = 0; i < clip.length && output.length > 0; i++) {
    const a = clip[i];
    const b = clip[(i + 1) % clip.length];
    const input = output;
    output = [];
    for (let j = 0; j < input.length; j++) {
      const cur = input[j];
      const prev = input[(j + input.length - 1) % input.length];
      const curIn = side(a, b, cur) >= 0;
      const prevIn = side(a, b, prev) >= 0;
      if (curIn) {
        if (!prevIn) output.push(edgeIntersection(prev, cur, a, b));
        output.push(cur);
      } else if (prevIn) {
        output.push(edgeIntersection(prev, cur, a, b));
      }
    }
  }
  return output;
}

export function convexIntersectionArea(a, b) {
  if (!isPolygon(a) || !isPolygon(b)) return 0;
  const clipped = clipConvex(counterClockwise(a), counterClockwise(b));
  if (clipped.length < 3) return 0;
  return Math.abs(signedArea(clipped));
}

export function overlapFraction(a, b) {
  if (!isPolygon(a) || !isPolygon(b)) return 0;
  const areaA = Math.abs(signedArea(a));
  if (!(areaA > 0)) return 0;
  return Math.min(1, convexIntersectionArea(a, b) / areaA);
}

function bboxOf(poly) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of poly) {
    minX = Math.min(minX, point[0]);
    minY = Math.min(minY, point[1]);
    maxX = Math.max(maxX, point[0]);
    maxY = Math.max(maxY, point[1]);
  }
  return [minX, minY, maxX, maxY];
}

function bboxesOverlap(a, b) {
  return a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
}

/**
 * Walk overlapping footprints, always hopping to the closest overlapping
 * camera next, so Previous/Next reads as a spatial tour of one area.
 */
export function sameAreaChain(
  photos,
  start,
  {
    minOverlap = SAME_AREA_MIN_OVERLAP,
    maxSteps = SAME_AREA_MAX_STEPS,
    eligible = () => true,
  } = {},
) {
  const list = Array.isArray(photos) ? photos : [];
  // Cache geometry once; the loop only needs cheap bbox tests first.
  const candidates = new Map();
  for (let j = 0; j < list.length; j++) {
    const photo = list[j];
    if (!navigable(photo)) continue;
    if (!isPolygon(photo.footprint)) continue;
    if (!eligible(photo, j)) continue;
    candidates.set(j, {
      bbox: bboxOf(photo.footprint),
      area: polygonArea(photo.footprint),
    });
  }
  if (!candidates.has(start)) {
    return {
      list: navigable(list[start]) ? [start] : [],
      truncated: false,
    };
  }
  const chosen = new Set([start]);
  const chain = [start];
  const findNext = (cur) => {
    const curPhoto = list[cur];
    const curMeta = candidates.get(cur);
    let best = null;
    let bestDist = Infinity;
    for (const [j, meta] of candidates) {
      if (chosen.has(j)) continue;
      if (meta.area <= 0) continue;
      if (!bboxesOverlap(curMeta.bbox, meta.bbox)) continue;
      const next = list[j];
      if (overlapFraction(curPhoto.footprint, next.footprint) < minOverlap) {
        continue;
      }
      const dist = Math.hypot(
        next.x - curPhoto.x,
        next.y - curPhoto.y,
        next.z - curPhoto.z,
      );
      // Strict compare keeps the lower index on an exact distance tie.
      if (dist < bestDist) {
        best = j;
        bestDist = dist;
      }
    }
    return best;
  };
  while (chain.length < maxSteps) {
    const next = findNext(chain[chain.length - 1]);
    if (next === null) break;
    chain.push(next);
    chosen.add(next);
  }
  const truncated =
    chain.length >= maxSteps && findNext(chain[chain.length - 1]) !== null;
  return { list: chain, truncated };
}

/** 1-based position inside a navigation list, with button availability. */
export function navPosition(list, index) {
  const items = Array.isArray(list) ? list : [];
  const pos = items.indexOf(index);
  const position = pos < 0 ? 0 : pos + 1;
  return {
    position,
    total: items.length,
    canPrev: position > 1,
    canNext: position >= 1 && position < items.length,
  };
}

/** Neighbouring index in a navigation list, or null at either end. */
export function stepIndex(list, index, dir) {
  if (dir !== 1 && dir !== -1) return null;
  const items = Array.isArray(list) ? list : [];
  const pos = items.indexOf(index);
  if (pos < 0) return null;
  const target = pos + dir;
  return target >= 0 && target < items.length ? items[target] : null;
}
