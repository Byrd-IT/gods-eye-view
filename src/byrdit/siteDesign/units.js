/**
 * Site design display units. Feet are the tool's default; metres are used
 * everywhere inside the design document, the coverage maths and the saved
 * files. Only what a person reads or types goes through this module.
 *
 * Pure: no Cesium, no DOM.
 */

/** International foot in metres (exact by definition). */
export const FT_M = 0.3048;

/** `ft` or `m`; anything else is feet, the tool's default. */
export function normalizeUnits(units) {
  return units === 'm' ? 'm' : 'ft';
}

/** A number from either unit system into metres (feet when units is not `m`). */
export function toM(value, units = 'ft') {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return normalizeUnits(units) === 'ft' ? n * FT_M : n;
}

/** Metres into the display unit (a number, not rounded). */
export function fromM(metres, units = 'ft') {
  const n = Number(metres);
  if (!Number.isFinite(n)) return 0;
  return normalizeUnits(units) === 'ft' ? n / FT_M : n;
}

/**
 * `12 ft` / `3.7 m` from a length in metres. A negative zero prints `0`.
 * @param {number} metres
 * @param {'ft'|'m'} [units]
 * @param {number} [digits]
 */
export function formatLength(metres, units = 'ft', digits = 0) {
  const system = normalizeUnits(units);
  const d = Math.max(0, Math.min(3, Math.trunc(Number(digits)) || 0));
  let value = fromM(metres, system);
  if (Object.is(value, -0)) value = 0;
  // Kill the float noise that would turn 3.5 ft into 3 ft when rounding.
  if (Math.abs(value) < 1e9) value = Number(value.toFixed(6));
  if (Math.abs(value) < 0.5 * 10 ** -d) value = 0;
  return `${value.toFixed(d)} ${system}`;
}

/** Metres in one degree of latitude, for the "pull buildings" box. */
export const BOX_M_PER_DEG_LAT = 110540;

/**
 * The widest "pull buildings" box, in degrees, at a latitude. The limit is a
 * ground size, and a degree of longitude shrinks with cos(lat). The server's
 * check and the panel's box both come from here, so they cannot disagree.
 * @param {number} maxSpanFt
 * @param {number} [latDeg]
 */
export function maxBoxSpanDeg(maxSpanFt, latDeg = 0) {
  const lat = (maxSpanFt * FT_M) / BOX_M_PER_DEG_LAT;
  const cos = Math.max(0.01, Math.cos((latDeg * Math.PI) / 180));
  return { lat, lon: lat / cos };
}

/**
 * A box around `centre` reaching `halfM` metres each way, never wider than
 * `maxSpanM` on a side.
 * @param {{ lon: number, lat: number }} centre
 * @param {number} halfM
 * @param {number} maxSpanM
 */
export function pullBoxAround(centre, halfM, maxSpanM) {
  const half = Math.min(halfM, maxSpanM / 2);
  const span = maxBoxSpanDeg((half * 2) / FT_M, centre.lat);
  return {
    west: centre.lon - span.lon / 2,
    east: centre.lon + span.lon / 2,
    south: centre.lat - span.lat / 2,
    north: centre.lat + span.lat / 2,
  };
}
