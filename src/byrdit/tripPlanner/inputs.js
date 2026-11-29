/**
 * The planner's form as data: defaults, cleaning and validation.
 *
 * The form is the only place a person types; this module turns those strings
 * and numbers into the plan's inputs, refuses what cannot be planned, and
 * puts a saved trip's `meta` back into the form so a trip re-opens as it was
 * planned. Pure: no DOM, no network, so the same rules are unit-tested
 * without a browser.
 */
import {
  BAKER_40,
  DEFAULT_STRUCTURE_GROUPS,
  LAUNCH_DEFAULTS,
  MARK_SOURCES,
  structureTypesFor,
} from './defaults.js';
import { isLonLat } from './geo.js';
import { INSIDE_ROUTE_IDS } from './insideRoute.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

/** A number from a form value, or null when it is not one. */
export function numOrNull(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value ?? '').trim();
  if (!text) return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

/**
 * The form's starting values: the Baker 40 preset with a fresh trip date.
 * @param {{ date?: string, today?: string }} [options]
 * @returns {object}
 */
export function defaultForm({ date, today } = {}) {
  const tripDate = date ?? today ?? new Date().toISOString().slice(0, 10);
  return {
    planTitle: '',
    boatName: BAKER_40.boatName,
    lengthFt: BAKER_40.lengthFt,
    cruiseMph: BAKER_40.cruiseMph,
    econMpg: BAKER_40.econMpg,
    burnCruiseGph: BAKER_40.burnCruiseGph,
    idleGph: BAKER_40.idleGph,
    usableFuelGal: BAKER_40.usableFuelGal,
    maxWaveFt: BAKER_40.maxWaveFt,
    minPeriodS: BAKER_40.minPeriodS,
    fuelMarginPct: BAKER_40.fuelMarginPct,
    insideSpeedMph: BAKER_40.insideSpeedMph,
    inlet: LAUNCH_DEFAULTS.inlet,
    launchName: LAUNCH_DEFAULTS.name,
    launchLat: LAUNCH_DEFAULTS.lat,
    launchLon: LAUNCH_DEFAULTS.lon,
    date: tripDate,
    windowStart: '',
    windowEnd: '',
    species: 'reef',
    speciesStatus: '',
    regCheckedOn: '',
    depthTargetFt: 100,
    depthToleranceFt: 10,
    structureGroups: [...DEFAULT_STRUCTURE_GROUPS],
    maxPrimaries: 7,
    scoutsPerLeg: 2,
    scoutMaxOffsetNm: 0.5,
    returnDirect: true,
    waveHeightFt: '',
    wavePeriodS: '',
    windKts: '',
    windFromDeg: '',
    sstF: '',
    currentKts: '',
    holdSide: '',
    colourSide: '',
    idleHours: 2,
    markSource: 'gpx',
  };
}

/** The trip's title, built from the boat and the date when it is left blank. */
export function planTitleFor(form) {
  const typed = String(form.planTitle ?? '').trim();
  if (typed) return typed;
  const site = 'Orange Beach';
  const boat = String(form.boatName ?? '').trim() || 'boat';
  return `${site} ${boat} ${String(form.date ?? '').trim()}`;
}

/**
 * Clean a form (or a saved trip's meta) into plan inputs.
 * Unknown keys are dropped; strings are trimmed; the rest is left as typed so
 * `validateInputs` can say what is wrong.
 * @param {object} form
 * @returns {object}
 */
export function readInputs(form) {
  const f = { ...defaultForm(), ...(form ?? {}) };
  const number = (key) => numOrNull(f[key]);
  const text = (key) => String(f[key] ?? '').trim();
  const groups = Array.isArray(f.structureGroups)
    ? f.structureGroups.map(String)
    : [...DEFAULT_STRUCTURE_GROUPS];
  const markSource =
    MARK_SOURCES.find((source) => source.id === f.markSource)?.id ?? 'gpx';
  return {
    planTitle: planTitleFor(f),
    boatName: text('boatName') || 'boat',
    lengthFt: number('lengthFt'),
    cruiseMph: number('cruiseMph'),
    econMpg: number('econMpg'),
    burnCruiseGph: number('burnCruiseGph'),
    idleGph: number('idleGph'),
    usableFuelGal: number('usableFuelGal'),
    maxWaveFt: number('maxWaveFt'),
    minPeriodS: number('minPeriodS'),
    fuelMarginPct: number('fuelMarginPct'),
    insideSpeedMph: number('insideSpeedMph'),
    inlet: INSIDE_ROUTE_IDS.includes(f.inlet) ? f.inlet : 'perdido',
    launchName: text('launchName') || LAUNCH_DEFAULTS.name,
    launchLat: number('launchLat'),
    launchLon: number('launchLon'),
    date: text('date'),
    windowStart: CLOCK.test(text('windowStart')) ? text('windowStart') : '',
    windowEnd: CLOCK.test(text('windowEnd')) ? text('windowEnd') : '',
    species: ['reef', 'pelagic', 'both'].includes(f.species)
      ? f.species
      : 'reef',
    speciesStatus: text('speciesStatus'),
    regCheckedOn: DATE.test(text('regCheckedOn')) ? text('regCheckedOn') : '',
    depthTargetFt: number('depthTargetFt'),
    depthToleranceFt: number('depthToleranceFt'),
    structureTypes: structureTypesFor(groups),
    structureGroups: groups,
    maxPrimaries: number('maxPrimaries'),
    scoutsPerLeg: number('scoutsPerLeg'),
    scoutMaxOffsetNm: number('scoutMaxOffsetNm'),
    returnDirect: f.returnDirect !== false,
    waveHeightFt: number('waveHeightFt'),
    wavePeriodS: number('wavePeriodS'),
    windKts: number('windKts'),
    windFromDeg: number('windFromDeg'),
    sstF: number('sstF'),
    currentKts: number('currentKts'),
    holdSide: text('holdSide'),
    colourSide: ['stain', 'on_break', 'blue'].includes(f.colourSide)
      ? f.colourSide
      : '',
    idleHours: number('idleHours'),
    markSource,
  };
}

const POSITIVE = [
  'lengthFt',
  'cruiseMph',
  'burnCruiseGph',
  'usableFuelGal',
  'maxWaveFt',
  'minPeriodS',
  'insideSpeedMph',
  'depthTargetFt',
  'scoutMaxOffsetNm',
];
const NOT_NEGATIVE = ['fuelMarginPct', 'idleGph', 'depthToleranceFt'];

/**
 * What stops a plan being built. Each error names the field and a short code
 * the card turns into a sentence; nothing is guessed at.
 * @param {object} inputs from `readInputs`
 * @returns {{ field: string, code: string }[]}
 */
export function validateInputs(inputs) {
  const errors = [];
  for (const field of POSITIVE) {
    const value = inputs[field];
    if (value === null) errors.push({ field, code: 'number' });
    else if (!(value > 0)) errors.push({ field, code: 'positive' });
  }
  for (const field of NOT_NEGATIVE) {
    const value = inputs[field];
    if (value === null) errors.push({ field, code: 'number' });
    else if (value < 0) errors.push({ field, code: 'positive' });
  }
  if (!DATE.test(inputs.date)) errors.push({ field: 'date', code: 'date' });
  if (
    inputs.launchLat === null ||
    inputs.launchLon === null ||
    !isLonLat([inputs.launchLon, inputs.launchLat])
  ) {
    errors.push({ field: 'launchLat', code: 'point' });
  }
  if (!(inputs.maxPrimaries >= 1 && inputs.maxPrimaries <= 12)) {
    errors.push({ field: 'maxPrimaries', code: 'count' });
  }
  if (!(inputs.scoutsPerLeg >= 0 && inputs.scoutsPerLeg <= 3)) {
    errors.push({ field: 'scoutsPerLeg', code: 'count' });
  }
  if (inputs.idleHours === null || inputs.idleHours < 0) {
    errors.push({ field: 'idleHours', code: 'number' });
  }
  if (!inputs.structureTypes.length) {
    errors.push({ field: 'structureGroups', code: 'structures' });
  }
  return errors;
}

/** The launch as a `[lon, lat]` point. */
export function launchPoint(inputs) {
  return [inputs.launchLon, inputs.launchLat];
}
