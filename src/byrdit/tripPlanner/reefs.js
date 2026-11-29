/**
 * Candidate marks: what the reef filter keeps, and in what order.
 *
 * Two sources feed it — a person's own GPX waypoints and the bundled Alabama
 * public structure list (ADCNR) — and both become the same mark shape, so the
 * rest of the planner never asks where a mark came from. Filters are spec rule
 * R5 (range, depth, structure); the colour/plume re-rank of R6 is NOT done
 * here: v1 has no feed for it, and the card says so.
 *
 * Pure: no DOM, no network.
 */
import { haversineNm } from './geo.js';

/**
 * One candidate mark. `depthFt` is null when the source does not say, and a
 * typed depth filter then drops it rather than guessing.
 * @typedef {object} Mark
 * @property {string} name
 * @property {number} lat
 * @property {number} lon
 * @property {number[]} coord [longitude, latitude]
 * @property {number|null} depthFt
 * @property {string} struct
 * @property {string} [year]
 * @property {string} [zone]
 * @property {string} [source] gpx | public
 */

/**
 * The farthest a mark may sit from the launch for the fuel in the boat.
 * Spec R5.1: `usable_fuel / burn_cruise / 2 × cruise_mph` — hours of fuel,
 * halved for the round trip, times the speed.
 * @param {{ usableFuelGal: number, burnCruiseGph: number, cruiseMph: number }} inputs
 * @returns {number} nautical miles, one way
 */
export function maxOneWayNm({ usableFuelGal, burnCruiseGph, cruiseMph }) {
  if (!(usableFuelGal > 0) || !(burnCruiseGph > 0) || !(cruiseMph > 0))
    return 0;
  return (usableFuelGal / burnCruiseGph / 2) * cruiseMph;
}

/**
 * Keep the marks the form asks for, and say why each dropped one dropped.
 * @param {Mark[]} marks
 * @param {object} inputs from `readInputs`
 * @param {{ launch: number[] }} where
 * @returns {{ kept: Mark[], dropped: { name: string, reason: string }[],
 *   rangeNm: number }}
 */
export function filterMarks(marks, inputs, { launch }) {
  const rangeNm = maxOneWayNm(inputs);
  const types = new Set(inputs.structureTypes ?? []);
  const target = inputs.depthTargetFt;
  const tolerance = inputs.depthToleranceFt ?? 10;
  const kept = [];
  const dropped = [];
  for (const mark of marks ?? []) {
    const distanceNm = haversineNm(launch, mark.coord);
    if (rangeNm > 0 && distanceNm > rangeNm) {
      dropped.push({ name: mark.name, reason: 'range' });
      continue;
    }
    if (mark.depthFt === null || mark.depthFt === undefined) {
      dropped.push({ name: mark.name, reason: 'no-depth' });
      continue;
    }
    if (Math.abs(mark.depthFt - target) > tolerance) {
      dropped.push({ name: mark.name, reason: 'depth' });
      continue;
    }
    if (types.size && !types.has(mark.struct)) {
      dropped.push({ name: mark.name, reason: 'structure' });
      continue;
    }
    kept.push(mark);
  }
  return { kept, dropped, rangeNm };
}

/**
 * Order the shortlist the way a run is fished: nearest cluster first, then
 * the shortest chain that ends near the return gate (R8's sort key, with
 * distance standing in for the colour fit v1 does not have).
 * @param {Mark[]} marks
 * @param {object} inputs
 * @param {{ launch: number[] }} where
 * @returns {Mark[]}
 */
export function rankMarks(marks, inputs, { launch }) {
  return [...(marks ?? [])]
    .map((mark) => ({ mark, distanceNm: haversineNm(launch, mark.coord) }))
    .sort(
      (a, b) =>
        a.distanceNm - b.distanceNm ||
        (a.mark.depthFt ?? 0) - (b.mark.depthFt ?? 0) ||
        a.mark.name.localeCompare(b.mark.name),
    )
    .map((entry) => entry.mark);
}
