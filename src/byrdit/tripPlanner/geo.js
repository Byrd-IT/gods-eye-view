/**
 * Great-circle maths for the trip planner: nautical miles and degrees true.
 *
 * Pure: no DOM, no network, no Cesium. Coordinates are `[longitude, latitude]`
 * pairs — the order GeoJSON states them in — so a finished plan's features
 * need no conversion. Every distance is nautical miles on the mean-radius
 * sphere (3440.065 nm); statute miles are never used (spec rule R1).
 */
/** Mean Earth radius in nautical miles (spec R1: 3958.8 is statute miles). */
export const EARTH_RADIUS_NM = 3440.065;

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;

/** Whether a value is a usable `[lon, lat]` pair. */
export function isLonLat(point) {
  return (
    Array.isArray(point) &&
    point.length >= 2 &&
    Number.isFinite(point[0]) &&
    Number.isFinite(point[1]) &&
    Math.abs(point[0]) <= 180 &&
    Math.abs(point[1]) <= 90
  );
}

/**
 * Haversine distance between two `[lon, lat]` points, nautical miles.
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number}
 */
export function haversineNm(a, b) {
  const lat1 = a[1] * RAD;
  const lat2 = b[1] * RAD;
  const dLat = lat2 - lat1;
  const dLon = (b[0] - a[0]) * RAD;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Initial great-circle bearing from `a` to `b`, degrees true in 0..360.
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number}
 */
export function bearingDeg(a, b) {
  const lat1 = a[1] * RAD;
  const lat2 = b[1] * RAD;
  const dLon = (b[0] - a[0]) * RAD;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  const deg = Math.atan2(y, x) * DEG;
  return (deg + 360) % 360;
}

/**
 * Arithmetic mean of two points. Leg arrows sit here, not at the geodesic
 * midpoint: the example plan's arrows are arithmetic means (spec §4.1).
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number[]}
 */
export function midpoint(a, b) {
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

/** Round to a number of decimal places, half away from zero. */
export function roundTo(value, places = 2) {
  const factor = 10 ** places;
  const scaled = value * factor;
  const rounded =
    scaled >= 0 ? Math.floor(scaled + 0.5) : Math.ceil(scaled - 0.5);
  return rounded / factor;
}

/**
 * Cross-track distance of `point` from the great circle through `a` and `b`,
 * plus how far along that circle the foot of the perpendicular lies. A scout
 * counts as "on the leg" only when `alongNm` is inside the leg (see
 * `distanceToLegNm`).
 * @param {number[]} point
 * @param {number[]} a
 * @param {number[]} b
 * @returns {{ acrossNm: number, alongNm: number, lengthNm: number }}
 */
export function crossTrack(point, a, b) {
  const lengthNm = haversineNm(a, b);
  if (lengthNm === 0)
    return { acrossNm: haversineNm(a, point), alongNm: 0, lengthNm: 0 };
  const d13 = haversineNm(a, point) / EARTH_RADIUS_NM;
  const theta13 = bearingDeg(a, point) * RAD;
  const theta12 = bearingDeg(a, b) * RAD;
  const across =
    Math.asin(Math.sin(d13) * Math.sin(theta13 - theta12)) * EARTH_RADIUS_NM;
  const along =
    Math.acos(
      Math.min(
        1,
        Math.max(-1, Math.cos(d13) / Math.cos(across / EARTH_RADIUS_NM)),
      ),
    ) * EARTH_RADIUS_NM;
  // acos loses the sign of the offset; the cosine of the angle between the
  // bearing to the point and the bearing along the leg says which side.
  const sign = Math.cos(theta13 - theta12) < 0 ? -1 : 1;
  return { acrossNm: across, alongNm: along * sign, lengthNm };
}

/**
 * Shortest distance from `point` to the leg `a`→`b` (nautical miles): the
 * perpendicular distance when the foot of it lies on the leg, otherwise the
 * distance to the nearer end.
 * @param {number[]} point
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number}
 */
export function distanceToLegNm(point, a, b) {
  const { acrossNm, alongNm, lengthNm } = crossTrack(point, a, b);
  if (alongNm >= 0 && alongNm <= lengthNm) return Math.abs(acrossNm);
  return Math.min(haversineNm(point, a), haversineNm(point, b));
}

/**
 * Compass name for a bearing (8 points). Used for the hold side.
 * @param {number} deg
 * @returns {string}
 */
export function compassPoint(deg) {
  const names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const at = Math.round((((deg % 360) + 360) % 360) / 45) % 8;
  return names[at];
}

/** The opposite compass side, for "hold away from where the wind is from". */
export function oppositeSide(deg) {
  return ((((deg % 360) + 360) % 360) + 180) % 360;
}
