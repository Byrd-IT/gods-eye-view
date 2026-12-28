/**
 * Byrd-IT: the page's measurement units. The settings file (`.env`,
 * `VITE_GEV_MEASURE_UNITS`) gives the default, imperial when it says nothing;
 * a choice made in TOOLS is remembered in this browser and wins over it.
 */
import {
  MEASURE_UNITS,
  normalizeMeasureUnits,
  setMeasureUnits,
} from '../../data/measureUnits.js';

export const MEASURE_UNITS_STORAGE_KEY = 'gev-byrdit-measure-units';
export const DEFAULT_MEASURE_UNITS = 'imperial';

// A browser that refuses storage (private window, blocked cookies) still
// measures; it only forgets the choice.
const stored = (storage) => {
  try {
    return storage?.getItem(MEASURE_UNITS_STORAGE_KEY);
  } catch {
    return null;
  }
};

/** Apply the remembered or configured units; returns the system in use. */
export function installMeasureUnits({ env = {}, storage } = {}) {
  const configured = normalizeMeasureUnits(
    env?.VITE_GEV_MEASURE_UNITS,
    DEFAULT_MEASURE_UNITS,
  );
  return setMeasureUnits(normalizeMeasureUnits(stored(storage), configured));
}

/** Use and remember the units a person picked. */
export function chooseMeasureUnits(value, storage) {
  if (!MEASURE_UNITS.includes(value)) return null;
  setMeasureUnits(value);
  try {
    storage?.setItem(MEASURE_UNITS_STORAGE_KEY, value);
  } catch {
    /* kept for this page only */
  }
  return value;
}
