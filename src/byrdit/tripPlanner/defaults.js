/**
 * Boat presets and the pinned planning constants.
 *
 * The Baker 40 numbers are the example boat owner's own (relayed 2026-11-28): 40 mph cruise at
 * 0.75 mpg (= 53.33 gal/h), 740 gal usable, 4 gal/h idle (provisional),
 * no-go above 2.5 ft or under 4 s, 15% fuel margin, 10 mph inside the pass.
 * Every one of them is a form field: a preset only fills the form in.
 *
 * Pure data and small pure helpers: no DOM, no network.
 */

/** Structure types as the ADCNR catalogue spells them, grouped for the form. */
export const STRUCTURE_GROUPS = Object.freeze([
  Object.freeze({ id: 'pyramid', label: 'Pyramids', types: ['Pyramid'] }),
  Object.freeze({
    id: 'cluster',
    label: 'Pyramid clusters',
    types: ['Pyramid Cluster'],
  }),
  Object.freeze({ id: 'tank', label: 'Tanks', types: ['Tank'] }),
  Object.freeze({ id: 'bridge', label: 'Bridges', types: ['Bridge'] }),
  Object.freeze({
    id: 'wreck',
    label: 'Wrecks and vessels',
    types: ['Vessel', 'Ship', 'Liberty Ship', 'Barge', 'Drydock', 'Boxcar'],
  }),
  Object.freeze({ id: 'rig', label: 'Rigs', types: ['Rig'] }),
  Object.freeze({
    id: 'steel',
    label: 'Concrete and steel',
    types: ['Concrete', 'Structural Steel', 'Unconsolidated Structural Steel'],
  }),
]);

/** Structure groups ticked at the start: mixed reef structure, tanks kept. */
export const DEFAULT_STRUCTURE_GROUPS = Object.freeze([
  'pyramid',
  'cluster',
  'tank',
  'wreck',
]);

/**
 * The catalogue's `struct` values for the ticked groups.
 * @param {string[]} groupIds
 * @returns {string[]}
 */
export function structureTypesFor(groupIds) {
  const wanted = new Set(groupIds ?? []);
  const types = [];
  for (const group of STRUCTURE_GROUPS) {
    if (wanted.has(group.id)) types.push(...group.types);
  }
  return types;
}

/** Marks as the form's mark-source choice names them. */
export const MARK_SOURCES = Object.freeze([
  Object.freeze({ id: 'gpx', label: 'My GPX file' }),
  Object.freeze({ id: 'public', label: 'Public structure list' }),
  Object.freeze({ id: 'boatWatch', label: 'Boat-watch spots' }),
]);

/** The Baker 40, as a preset that fills the form. */
export const BAKER_40 = Object.freeze({
  boatName: 'Baker40',
  lengthFt: 40,
  cruiseMph: 40,
  econMpg: 0.75,
  // 40 mph ÷ 0.75 mpg. Editable, because a burn rate is a boat fact.
  burnCruiseGph: 53.33,
  idleGph: 4,
  usableFuelGal: 740,
  maxWaveFt: 2.5,
  minPeriodS: 4,
  fuelMarginPct: 15,
  insideSpeedMph: 10,
});

/** Launch defaults: the example launch dock the trip starts from. */
export const LAUNCH_DEFAULTS = Object.freeze({
  inlet: 'perdido',
  name: 'Barrancas Key dock (Baker start)',
  lat: 30.2846966,
  lon: -87.5344779,
});

/** Go-score bands (skill §5, quoted): score → what it means. */
export const GO_BANDS = Object.freeze([
  Object.freeze({ max: 3, id: 'no-go', label: 'no-go' }),
  Object.freeze({ max: 5, id: 'caution', label: 'go-with-caution' }),
  Object.freeze({ max: 8, id: 'good', label: 'good' }),
  Object.freeze({ max: 10, id: 'excellent', label: 'excellent' }),
]);

/**
 * The pinning constants of spec R4 that the skill leaves open. They are v1
 * decisions, not Alice's rules, so the card labels the score an
 * approximation.
 */
export const GO_SCORE_CONSTANTS = Object.freeze({
  /** Wind from this bearing (±45°) blows across open water into the reef. */
  fetchFromDeg: 180,
  fetchHalfWidthDeg: 45,
  windRoughKts: 20,
  windGlassyKts: 5,
  /** Period under this is chop: one point off even in a low sea. */
  chopPeriodS: 5,
  /** Period over this is a clean swell: no penalty, no bonus. */
  cleanPeriodS: 8,
  sstColdF: 65,
  sstWarmF: 70,
  sstColdFactor: 0.8,
  sstWarmFactor: 1.2,
});

/** Colour/plume sides a person can state per trip (R6 is manual in v1). */
export const COLOUR_SIDES = Object.freeze([
  Object.freeze({ id: '', label: 'Not stated' }),
  Object.freeze({ id: 'stain', label: 'Inshore / greener stain side' }),
  Object.freeze({ id: 'on_break', label: 'On the break' }),
  Object.freeze({ id: 'blue', label: 'Blue side' }),
]);

/** Target species choices (the form's own, not a regulation lookup). */
export const SPECIES = Object.freeze([
  Object.freeze({ id: 'reef', label: 'Reef fish' }),
  Object.freeze({ id: 'pelagic', label: 'Pelagics' }),
  Object.freeze({ id: 'both', label: 'Both' }),
]);
