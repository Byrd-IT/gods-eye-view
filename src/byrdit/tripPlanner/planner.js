/**
 * The trip planner's core: inputs plus candidate marks in, a finished plan out.
 *
 * What it does, in order (spec §5 "V1"): validate → filter the marks by range,
 * depth and structure → order the primaries → place scouts on the legs →
 * assemble the inside route → compute times and fuel → score the conditions →
 * emit the GeoJSON and the trip-times text. Nothing here reads the DOM, calls
 * the network or knows about the card: the card feeds it and draws what comes
 * back, so the whole route is unit-tested without a browser.
 *
 * What v1 does not do is stated in `V1_LIMITS` and printed by the card.
 */
import {
  gulfVertex,
  insideRoute,
  returnGate,
  RETURN_GATE_INDEX,
} from './insideRoute.js';
import { buildFeatureCollection } from './exportGeoJson.js';
import { launchPoint, validateInputs } from './inputs.js';
import { haversineNm, roundTo } from './geo.js';
import { filterMarks, rankMarks } from './reefs.js';
import { orderPrimaries, pickScouts } from './route.js';
import {
  abortLine,
  fuelFor,
  goScore,
  scoreBand,
  transitSummary,
  tripTimesText,
} from './times.js';

/**
 * The one plain line the card prints: what this menu does not do that the
 * assistant does (spec §5, "V1 explicitly does not").
 */
export const V1_LIMITS =
  'v1 builds the route, the leg times, the fuel and the go/no-go line from values you type. It does not pick the colour/chlorophyll edge, does not read a forecast for you, does not check the regulations and does not write the assistant’s written call.';

/** Marks used as scouts must not be used as primaries, and vice versa. */
const keyOf = (mark) =>
  `${mark.coord[0].toFixed(5)},${mark.coord[1].toFixed(5)}`;

/**
 * The path through the inside channel, with the form's launch in place of the
 * stored dock.
 * @param {object} inputs
 */
export function insideVerticesFor(inputs) {
  const vertices = insideRoute(inputs.inlet).map((vertex) => ({
    ...vertex,
    coord: [...vertex.coord],
  }));
  vertices[0] = {
    ...vertices[0],
    name: inputs.launchName,
    coord: launchPoint(inputs),
  };
  return vertices;
}

/**
 * The distance a run covers on the water, split the way both outputs split it.
 * @param {{ vertices: object[], primaries: object[], gateIndex: number }} plan
 */
export function distancesFor({ vertices, primaries, gateIndex }) {
  let insideOneWayNm = 0;
  for (let i = 0; i < gateIndex; i += 1) {
    insideOneWayNm += haversineNm(vertices[i].coord, vertices[i + 1].coord);
  }
  let offshoreOutNm = haversineNm(
    vertices[gateIndex].coord,
    vertices[gateIndex + 1].coord,
  );
  let at = vertices[gateIndex + 1].coord;
  for (const mark of primaries) {
    offshoreOutNm += haversineNm(at, mark.coord);
    at = mark.coord;
  }
  const offshoreReturnNm = primaries.length
    ? haversineNm(
        primaries[primaries.length - 1].coord,
        vertices[gateIndex].coord,
      )
    : 0;
  return { insideOneWayNm, offshoreOutNm, offshoreReturnNm };
}

/**
 * Build one plan.
 * @param {object} inputs from `readInputs`
 * @param {{ candidates: object[] }} marks every mark the chosen source offers
 * @returns {{ ok: boolean, errors: object[], plan: object|null }}
 */
export function buildPlan(inputs, { candidates = [] } = {}) {
  const errors = validateInputs(inputs);
  if (errors.length) return { ok: false, errors, plan: null };
  const vertices = insideVerticesFor(inputs);
  const gateIndex = Math.min(RETURN_GATE_INDEX, vertices.length - 2);
  const gate = returnGate(vertices);
  const gulf = gulfVertex(vertices);

  const { kept, dropped, rangeNm } = filterMarks(candidates, inputs, {
    launch: launchPoint(inputs),
  });
  const ranked = rankMarks(kept, inputs, { launch: launchPoint(inputs) });
  const primaries = orderPrimaries(ranked, {
    start: gulf.coord,
    gate: gate.coord,
    limit: inputs.maxPrimaries,
  });
  const used = new Set(primaries.map(keyOf));
  const scouts = pickScouts(
    ranked.filter((mark) => !used.has(keyOf(mark))),
    primaries,
    {
      maxPerLeg: inputs.scoutsPerLeg,
      maxOffsetNm: inputs.scoutMaxOffsetNm,
      depthTargetFt: inputs.depthTargetFt,
    },
  );

  // The draw order's two lines: out is the channel then each primary; the
  // return runs from the last primary to the gate, then the channel reversed
  // to the dock — never back through a reef (R11).
  const outPath = [
    ...vertices.map((vertex) => ({ label: vertex.short, coord: vertex.coord })),
    ...primaries.map((mark, index) => ({
      label: `P${index + 1}`,
      coord: mark.coord,
    })),
  ];
  const channelBack = vertices
    .slice(0, gateIndex + 1)
    .reverse()
    .map((vertex) => ({ label: vertex.short, coord: vertex.coord }));
  const returnPath = [
    ...(primaries.length
      ? [
          {
            label: `P${primaries.length}`,
            coord: primaries[primaries.length - 1].coord,
          },
        ]
      : []),
    ...(inputs.returnDirect || primaries.length < 2
      ? channelBack
      : [
          ...primaries
            .slice(0, -1)
            .reverse()
            .map((mark, index) => ({
              label: `P${primaries.length - 1 - index}`,
              coord: mark.coord,
            })),
          ...channelBack,
        ]),
  ];

  const distances = distancesFor({ vertices, primaries, gateIndex });
  const transit = transitSummary({
    ...distances,
    insideSpeedMph: inputs.insideSpeedMph,
    cruiseMph: inputs.cruiseMph,
  });
  const fuel = fuelFor({
    transitHours: transit.transitHours,
    idleHours: inputs.idleHours,
    burnCruiseGph: inputs.burnCruiseGph,
    burnIdleGph: inputs.idleGph,
    fuelMarginPct: inputs.fuelMarginPct,
    usableFuelGal: inputs.usableFuelGal,
  });
  const score = goScore({
    waveHeightFt: inputs.waveHeightFt,
    wavePeriodS: inputs.wavePeriodS,
    windKts: inputs.windKts,
    windFromDeg: inputs.windFromDeg,
    sstF: inputs.sstF,
    maxWaveFt: inputs.maxWaveFt,
    minPeriodS: inputs.minPeriodS,
  });
  const geoJson = buildFeatureCollection({
    vertices,
    gateIndex,
    primaries,
    scouts,
    outPath,
    returnPath,
  });
  const text = tripTimesText({
    title: inputs.planTitle,
    inputs,
    transit,
    fuel,
    gate,
  });
  const holdSide =
    inputs.holdSide ||
    (inputs.windFromDeg === null ? '' : compassSide(inputs.windFromDeg));
  const plan = {
    inputs,
    geoJson,
    tripTimes: text,
    vertices,
    gateIndex,
    gate,
    primaries,
    scouts,
    distances: {
      ...distances,
      outboundNm: transit.outboundNm,
      returnNm: transit.returnNm,
      rtNm: transit.rtNm,
      rangeNm,
    },
    transit,
    fuel,
    score,
    abortLine: abortLine({
      waveHeightFt: inputs.waveHeightFt,
      wavePeriodS: inputs.wavePeriodS,
      maxWaveFt: inputs.maxWaveFt,
      minPeriodS: inputs.minPeriodS,
    }),
    holdSide,
    dropped,
    warnings: planWarnings({ primaries, inputs, fuel, dropped, score }),
  };
  return { ok: true, errors: [], plan };
}

/** The compass side to hold, away from where the wind comes from (R7). */
function compassSide(windFromDeg) {
  const away = (windFromDeg + 180) % 360;
  const names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return names[Math.round((((away % 360) + 360) % 360) / 45) % 8];
}

/** Everything the card should say out loud rather than hide. */
function planWarnings({ primaries, inputs, fuel, dropped, score }) {
  const warnings = [];
  if (!primaries.length) warnings.push('no-mark');
  else if (primaries.length < inputs.maxPrimaries) warnings.push('short-list');
  if (!fuel.fits) warnings.push('over-fuel');
  if (dropped.some((entry) => entry.reason === 'no-depth')) {
    warnings.push('no-depth');
  }
  if (score.score === null) warnings.push('no-forecast');
  if (!inputs.colourSide) warnings.push('no-colour');
  return warnings;
}

/** The go/no-go badge: the hard gates win, the score only describes. */
export function goSummary(score) {
  if (score.noGo) return { id: 'no-go', label: 'NO-GO', hard: true };
  if (score.score === null)
    return { id: 'unknown', label: 'NOT SCORED', hard: false };
  const band = score.band ?? scoreBand(score.score);
  return { id: band.id, label: band.label.toUpperCase(), hard: false };
}

/** One-stop summary of the numbers, for the card's readout. */
export function planReadout(plan) {
  const { transit, fuel, distances } = plan;
  return {
    stops: plan.primaries.length,
    scouts: plan.scouts.length,
    outboundNm: roundTo(transit.outboundNm, 2),
    returnNm: roundTo(transit.returnNm, 2),
    rtNm: roundTo(transit.rtNm, 2),
    transitHours: roundTo(transit.transitHours, 2),
    fuelGal: roundTo(fuel.totalGal, 1),
    fuelCapGal: fuel.capGal,
    rangeNm: roundTo(distances.rangeNm, 1),
    score: plan.score.score,
  };
}
