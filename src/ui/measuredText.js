/**
 * Byrd-IT: the length and area formatters for views. Reading through here
 * makes a computed or a render depend on the units in use, so a list of
 * sizes is written again the moment they change.
 */
import { shallowRef } from 'vue';
import * as format from '../data/distanceFormat.js';
import { getMeasureUnits, onMeasureUnitsChange } from '../data/measureUnits.js';

const units = shallowRef(getMeasureUnits());
onMeasureUnitsChange((next) => (units.value = next));

/** Subscribe the running computed or render to the units; returns them. */
export const trackMeasureUnits = () => units.value;

export function formatDistanceText(meters, options) {
  trackMeasureUnits();
  return format.formatDistanceText(meters, options);
}

export function formatAreaText(m2) {
  trackMeasureUnits();
  return format.formatAreaText(m2);
}
