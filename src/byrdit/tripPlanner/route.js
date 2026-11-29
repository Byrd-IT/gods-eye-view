/**
 * The route: which primaries, in what order, and which scouts sit on the legs
 * between them.
 *
 * Ordering is spec rule R8: nearest-neighbour from the first mark, then 2-opt.
 * The objective is the run a boat actually makes — the chain from the gulf
 * point out through every primary, then home from the last one to the return
 * gate — because the return leg is fixed by R11 ("no reef backtrack"). With
 * the example's seven marks that lands on the example's own order, which is
 * also the shortest of all 5040 orders. With more candidates than that the
 * 2-opt runs on the head of the nearest-neighbour chain (`cap * 3` marks), so
 * the cost stays bounded no matter how big the mark list is.
 *
 * Scouts are R9, geometry only: within `scoutMaxOffsetNm` of the leg, at most
 * `scoutsPerLeg` per leg, nearest first. Their colour fit is not checked
 * (there is no feed), so the card labels them colour-unverified.
 *
 * Pure: no DOM, no network.
 */
import { distanceToLegNm, haversineNm } from './geo.js';

/**
 * Length of a run: gulf point → each mark in turn → the return gate.
 * @param {import('./reefs.js').Mark[]} sequence
 * @param {{ start: number[], gate: number[] }} ends
 * @returns {number} nautical miles
 */
export function runLengthNm(sequence, { start, gate }) {
  let total = 0;
  let previous = start;
  for (const mark of sequence) {
    total += haversineNm(previous, mark.coord);
    previous = mark.coord;
  }
  return total + haversineNm(previous, gate);
}

/**
 * Nearest-neighbour order from the mark nearest the gulf point.
 * @param {import('./reefs.js').Mark[]} marks
 * @param {number[]} start
 * @returns {import('./reefs.js').Mark[]}
 */
export function nearestFirst(marks, start) {
  const left = [...marks];
  const order = [];
  let at = start;
  while (left.length) {
    let bestAt = 0;
    let best = Infinity;
    for (let i = 0; i < left.length; i += 1) {
      const distance = haversineNm(at, left[i].coord);
      if (distance < best) {
        best = distance;
        bestAt = i;
      }
    }
    const [next] = left.splice(bestAt, 1);
    order.push(next);
    at = next.coord;
  }
  return order;
}

/**
 * Two-opt improvement over an open path whose first point is `start` and
 * whose way home is `gate`. Each accepted reversal must strictly shorten the
 * run, so a tie leaves the order as the boat would have run it.
 * @param {import('./reefs.js').Mark[]} order
 * @param {{ start: number[], gate: number[] }} ends
 * @returns {import('./reefs.js').Mark[]}
 */
export function twoOpt(order, ends) {
  let best = [...order];
  let bestLength = runLengthNm(best, ends);
  let improved = true;
  let passes = 0;
  while (improved && passes < 50) {
    improved = false;
    passes += 1;
    for (let i = 0; i < best.length - 1; i += 1) {
      for (let j = i + 1; j < best.length; j += 1) {
        const candidate = [
          ...best.slice(0, i),
          ...best.slice(i, j + 1).reverse(),
          ...best.slice(j + 1),
        ];
        const length = runLengthNm(candidate, ends);
        if (length < bestLength - 1e-9) {
          best = candidate;
          bestLength = length;
          improved = true;
        }
      }
    }
  }
  return best;
}

/**
 * The primaries in the order they are fished.
 * @param {import('./reefs.js').Mark[]} candidates already filtered
 * @param {{ start: number[], gate: number[], limit?: number }} options
 * @returns {import('./reefs.js').Mark[]}
 */
export function orderPrimaries(candidates, { start, gate, limit = 7 }) {
  if (!candidates.length) return [];
  const cap = Math.max(1, Math.min(candidates.length, Math.floor(limit)));
  // 2-opt costs O(n^3) per pass: run it on the head of the nearest-neighbour
  // chain around the size asked for, never on every candidate. The chain over
  // the whole list chooses which marks come out; the bound is what keeps a
  // 1261-mark catalogue from freezing the card for seconds.
  const shortlist = nearestFirst(candidates, start).slice(
    0,
    Math.min(candidates.length, cap * 3),
  );
  const ordered = twoOpt(shortlist, { start, gate });
  return ordered.slice(0, cap);
}

/**
 * Legs between consecutive primaries — the only legs scouts are placed on.
 * @param {import('./reefs.js').Mark[]} primaries
 * @returns {{ from: object, to: object, index: number }[]}
 */
export function primaryLegs(primaries) {
  const legs = [];
  for (let i = 0; i < primaries.length - 1; i += 1) {
    legs.push({ from: primaries[i], to: primaries[i + 1], index: i });
  }
  return legs;
}

/**
 * Scouts on the primary-to-primary legs.
 * @param {import('./reefs.js').Mark[]} candidates every mark not used as a primary
 * @param {import('./reefs.js').Mark[]} primaries in fish order
 * @param {{ maxPerLeg?: number, maxOffsetNm?: number, depthTargetFt?: number }} options
 * @returns {{ mark: object, legIndex: number, leg: string, offsetNm: number }[]}
 */
export function pickScouts(
  candidates,
  primaries,
  { maxPerLeg = 2, maxOffsetNm = 0.5, depthTargetFt = null } = {},
) {
  const perLeg = Math.max(0, Math.min(3, Math.floor(maxPerLeg)));
  if (!perLeg) return [];
  const used = new Set(primaries.map((mark) => mark.coord.join(',')));
  const taken = new Set();
  const scouts = [];
  for (const leg of primaryLegs(primaries)) {
    const near = [];
    for (const mark of candidates) {
      const key = mark.coord.join(',');
      if (used.has(key) || taken.has(key)) continue;
      const offsetNm = distanceToLegNm(
        mark.coord,
        leg.from.coord,
        leg.to.coord,
      );
      if (!(offsetNm <= maxOffsetNm)) continue;
      near.push({ mark, offsetNm });
    }
    near.sort(
      (a, b) =>
        a.offsetNm - b.offsetNm ||
        Math.abs((a.mark.depthFt ?? 0) - (depthTargetFt ?? 0)) -
          Math.abs((b.mark.depthFt ?? 0) - (depthTargetFt ?? 0)) ||
        a.mark.name.localeCompare(b.mark.name),
    );
    for (const { mark, offsetNm } of near.slice(0, perLeg)) {
      taken.add(mark.coord.join(','));
      scouts.push({
        mark,
        legIndex: leg.index,
        leg: `${leg.from.name}->${leg.to.name}`,
        offsetNm,
      });
    }
  }
  return scouts;
}
