import { getMeasureUnits } from './measureUnits.js';

const FOOT_M = 0.3048;
const MILE_M = 1609.344;
const NAUTICAL_MILE_M = 1852;
const SQFT_M2 = FOOT_M * FOOT_M;
const ACRE_M2 = 43_560 * SQFT_M2;

/** A value rounded to `digits`, so toFixed and Intl render it the same way. */
const rounded = (value, digits) =>
  Math.round(value * 10 ** digits) / 10 ** digits;

/** Two decimals below 10, one below 100, none from there on, cut after rounding. */
const scaledDigits = (value) =>
  rounded(value, 2) < 10 ? 2 : rounded(value, 1) < 100 ? 1 : 0;

/** Imperial and nautical lengths: feet close up, then miles. */
function footOrMileParts(meters, units, { metreStep, exactBelowM }) {
  const step = meters < exactBelowM ? 1 : metreStep;
  const feet = Math.round(meters / FOOT_M / step) * step;
  const [mile, unit, feetBelow] =
    units === 'nautical' ? [NAUTICAL_MILE_M, 'NM', 608] : [MILE_M, 'mi', 1000];
  if (feet < feetBelow) return { value: feet, unit: 'ft', digits: 0 };
  const value = meters / mile;
  const digits = scaledDigits(value);
  return { value: rounded(value, digits), unit, digits };
}

/** Imperial and nautical areas: ft², then acres, then square miles. */
function footOrAcreParts(m2, units) {
  const feet = Math.round(m2 / SQFT_M2);
  if (feet < 43_560) return { value: feet, unit: 'ft²', digits: 0 };
  const [square, unit, acresBelow] =
    units === 'nautical'
      ? [NAUTICAL_MILE_M ** 2, 'NM²', 0.1]
      : [MILE_M ** 2, 'mi²', 1];
  if (rounded(m2 / square, 2) < acresBelow) {
    const acres = m2 / ACRE_M2;
    const digits = rounded(acres, 2) < 100 ? 2 : 1;
    return { value: rounded(acres, digits), unit: 'ac', digits };
  }
  return { value: rounded(m2 / square, 2), unit, digits: 2 };
}

/**
 * Kilometre decimals for a distance: one below 10 km, none from there on.
 * The cut is taken on the tenth that prints, so 9.96 km reads 10 km, not 10.0.
 * @param {number} meters
 * @returns {0|1}
 */
export function kilometreDigits(meters) {
  return Math.round(meters / 100) < 100 ? 1 : 0;
}

/**
 * The unit and precision a distance prints with: metres below 1 km, then
 * kilometres with `kilometreDigits`. Metres round to `metreStep` (10 for tens),
 * except below `exactBelowM`, where they stay whole. Each cut is taken after
 * rounding, so 999.6 m reads 1.0 km rather than 1000 m.
 * @param {number} meters
 * @param {{metreStep?: number, exactBelowM?: number}} [options]
 * @returns {{value: number, unit: 'm'|'km'|'ft'|'mi'|'NM', digits: 0|1|2}|null}
 *   null for a distance that is negative or not finite. The value is already
 *   rounded to `digits`, so toFixed and Intl render it the same way. Feet and
 *   miles (or nautical miles) while the page measures in them (measureUnits.js).
 */
export function distanceParts(meters, { metreStep = 1, exactBelowM = 0 } = {}) {
  if (!Number.isFinite(meters) || meters < 0) return null;
  const units = getMeasureUnits();
  if (units !== 'metric')
    return footOrMileParts(meters, units, { metreStep, exactBelowM });
  const step = meters < exactBelowM ? 1 : metreStep;
  const shownMeters = Math.round(meters / step) * step;
  if (shownMeters < 1000) return { value: shownMeters, unit: 'm', digits: 0 };
  const digits = kilometreDigits(meters);
  const value =
    digits === 1 ? Math.round(meters / 100) / 10 : Math.round(meters / 1000);
  return { value, unit: 'km', digits };
}

/**
 * Plain `850 m` / `4.6 km` / `12 km` text for labels that are not localized.
 * @param {number} meters
 * @param {{metreStep?: number, exactBelowM?: number}} [options]
 * @returns {string|null}
 */
export function formatDistanceText(meters, options) {
  const parts = distanceParts(meters, options);
  if (!parts) return null;
  return `${parts.value.toFixed(parts.digits)} ${parts.unit}`;
}

/**
 * The unit and precision an area prints with: whole m² below a hectare,
 * hectares to one decimal below 100 ha, then km² to two. Each cut is taken
 * after rounding: 9,999.6 m² reads 1.0 ha.
 * @param {number} m2
 * @returns {{value: number, unit: 'm²'|'ha'|'km²'|'ft²'|'ac'|'mi²'|'NM²', digits: 0|1|2}|null}
 *   null for an area that is negative or not finite.
 */
export function areaParts(m2) {
  if (!Number.isFinite(m2) || m2 < 0) return null;
  const units = getMeasureUnits();
  if (units !== 'metric') return footOrAcreParts(m2, units);
  const whole = Math.round(m2);
  if (whole < 1e4) return { value: whole, unit: 'm²', digits: 0 };
  const ha = Math.round(m2 / 1e3) / 10;
  if (ha < 100) return { value: ha, unit: 'ha', digits: 1 };
  return { value: Math.round(m2 / 1e4) / 100, unit: 'km²', digits: 2 };
}

/**
 * Plain `840 m²` / `26.8 ha` / `1.07 km²` text for labels that are not
 * localized; null for an area that is negative or not finite.
 * @param {number} m2
 * @returns {string|null}
 */
export function formatAreaText(m2) {
  const parts = areaParts(m2);
  return parts ? `${parts.value.toFixed(parts.digits)} ${parts.unit}` : null;
}
