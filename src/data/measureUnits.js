/**
 * Which units lengths and areas are written in: `metric` (m, km, ha, km²,
 * the default), `imperial` (ft, mi, ac, mi²) or `nautical` (ft, NM, NM²).
 * One setting for the whole page, so a drawn line, its row, the hint while
 * drawing and a distance in a list never disagree.
 */
export const MEASURE_UNITS = Object.freeze(['metric', 'imperial', 'nautical']);

let current = 'metric';
const listeners = new Set();

/** `value` if it names a unit system, else `fallback`. */
export function normalizeMeasureUnits(value, fallback = 'metric') {
  const id = String(value ?? '')
    .trim()
    .toLowerCase();
  return MEASURE_UNITS.includes(id) ? id : fallback;
}

export const getMeasureUnits = () => current;

/** Call `listener(units)` on each change; returns the unsubscribe. */
export function onMeasureUnitsChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Use `value` from now on; an unknown value changes nothing. */
export function setMeasureUnits(value) {
  const next = normalizeMeasureUnits(value, current);
  if (next !== current) {
    current = next;
    for (const listener of listeners) listener(current);
  }
  return current;
}
