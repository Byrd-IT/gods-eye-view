/**
 * Times, fuel, the go score and the trip-times text.
 *
 * Spec rules R2 (leg times), R3 (fuel), R4 (go score, pinned form), R13 (abort
 * line) and §4.2 (the text file). Every formula here is the one the spec
 * states; where the example plan's own numbers disagree with them, the formula
 * wins and the difference is reported rather than coded around.
 *
 * Pure: no DOM, no network.
 */
import { GO_BANDS, GO_SCORE_CONSTANTS } from './defaults.js';
import { roundTo } from './geo.js';

/**
 * Hours to run a distance at a speed. One nautical mile at one mile per hour
 * is one hour, so no unit constant is needed (R2).
 * @param {number} distanceNm
 * @param {number} speedMph
 * @returns {number}
 */
export function hoursFor(distanceNm, speedMph) {
  if (!(speedMph > 0)) return 0;
  return distanceNm / speedMph;
}

/**
 * The transit figures both outputs need.
 * @param {{ insideOneWayNm: number, offshoreOutNm: number,
 *   offshoreReturnNm: number, insideSpeedMph: number, cruiseMph: number }} parts
 */
export function transitSummary({
  insideOneWayNm,
  offshoreOutNm,
  offshoreReturnNm,
  insideSpeedMph,
  cruiseMph,
}) {
  const insideOutHours = hoursFor(insideOneWayNm, insideSpeedMph);
  const insideBackHours = insideOutHours;
  const offshoreOutHours = hoursFor(offshoreOutNm, cruiseMph);
  const offshoreReturnHours = hoursFor(offshoreReturnNm, cruiseMph);
  const outboundNm = insideOneWayNm + offshoreOutNm;
  const returnNm = offshoreReturnNm + insideOneWayNm;
  return {
    insideOneWayNm,
    offshoreOutNm,
    offshoreReturnNm,
    outboundNm,
    returnNm,
    rtNm: outboundNm + returnNm,
    insideMinutes: insideOutHours * 60,
    offshoreOutMinutes: offshoreOutHours * 60,
    offshoreReturnMinutes: offshoreReturnHours * 60,
    transitHours:
      insideOutHours + insideBackHours + offshoreOutHours + offshoreReturnHours,
  };
}

/**
 * Fuel for the day: every engine hour of the transit at the cruise burn,
 * the stated idle hours at the idle burn, then the margin (R3).
 *
 * Idling is an explicit number of hours, never derived from bottom time. The
 * inside-route hours are engine hours too, so they carry the cruise rate: the
 * burn model has only the two rates the skill asks for.
 * @param {{ transitHours: number, idleHours: number, burnCruiseGph: number,
 *   burnIdleGph: number, fuelMarginPct: number, usableFuelGal: number }} parts
 * @returns {{ cruiseGal: number, idleGal: number, burnGal: number,
 *   marginGal: number, totalGal: number, capGal: number, fits: boolean }}
 */
export function fuelFor({
  transitHours,
  idleHours,
  burnCruiseGph,
  burnIdleGph,
  fuelMarginPct,
  usableFuelGal,
}) {
  const cruiseGal = transitHours * burnCruiseGph;
  const idleGal = idleHours * burnIdleGph;
  const burnGal = cruiseGal + idleGal;
  const marginGal = burnGal * (Math.max(0, fuelMarginPct) / 100);
  const totalGal = burnGal + marginGal;
  return {
    cruiseGal,
    idleGal,
    burnGal,
    marginGal,
    totalGal,
    capGal: usableFuelGal,
    fits: !(usableFuelGal > 0) || totalGal <= usableFuelGal,
  };
}

/**
 * Wave-height score, 3 at the boat's limit and rising as the sea drops.
 *
 * The skill's ladder gives four points — at the limit 3, 50% below 5, "25%
 * below" 7 — and they only make sense as a monotone map from how far below
 * the limit the sea is. So it is coded that way: 0% below → 3, 50% below → 5,
 * 75% below → 7, and calmer than that → 8. Above the limit it is 0 (no-go).
 * @param {number} waveHeightFt
 * @param {number} maxWaveFt
 * @returns {number}
 */
export function waveLadder(waveHeightFt, maxWaveFt) {
  if (!(maxWaveFt > 0)) return 0;
  if (waveHeightFt > maxWaveFt) return 0;
  const below = (maxWaveFt - waveHeightFt) / maxWaveFt;
  if (below <= 0) return 3;
  if (below > 0.75) return 8;
  if (below <= 0.5) return 3 + (below / 0.5) * 2;
  return 5 + ((below - 0.5) / 0.25) * 2;
}

/** Whether a wind direction blows across open water into the reef. */
export function isFetchWind(
  windFromDeg,
  {
    fetchFromDeg = GO_SCORE_CONSTANTS.fetchFromDeg,
    fetchHalfWidthDeg = GO_SCORE_CONSTANTS.fetchHalfWidthDeg,
  } = {},
) {
  if (!Number.isFinite(windFromDeg)) return false;
  const delta = Math.abs(
    ((((windFromDeg - fetchFromDeg) % 360) + 540) % 360) - 180,
  );
  return delta <= fetchHalfWidthDeg;
}

/**
 * The go score, 0–10, in the pinned form of spec R4.
 *
 * The number is an approximation of Audis's ladder, not his rule: "peak" is
 * the one value typed for the trip, the fetch sector is a named constant, and
 * the height map is interpolated. The hard gates (wave over the boat's limit,
 * period under its minimum) are answered separately and override the score
 * everywhere it is shown.
 * @param {{ waveHeightFt: number|null, wavePeriodS: number|null,
 *   windKts: number|null, windFromDeg: number|null, sstF: number|null,
 *   maxWaveFt: number, minPeriodS: number }} conditions
 */
export function goScore({
  waveHeightFt,
  wavePeriodS,
  windKts,
  windFromDeg,
  sstF,
  maxWaveFt,
  minPeriodS,
}) {
  const waveOk = waveHeightFt === null ? null : waveHeightFt <= maxWaveFt;
  const periodOk = wavePeriodS === null ? null : wavePeriodS >= minPeriodS;
  const noGo = waveOk === false || periodOk === false;
  if (waveHeightFt === null) {
    return {
      score: null,
      band: null,
      waveOk,
      periodOk,
      noGo,
      steps: [],
      notes: ['no wave height typed'],
    };
  }
  const steps = [];
  let value = waveLadder(waveHeightFt, maxWaveFt);
  steps.push({ id: 'wave', value });
  const period = wavePeriodS;
  if (period !== null && period < GO_SCORE_CONSTANTS.chopPeriodS) {
    value -= 1;
    steps.push({ id: 'chop', value: -1 });
  }
  if (
    windKts !== null &&
    windKts >= GO_SCORE_CONSTANTS.windRoughKts &&
    isFetchWind(windFromDeg)
  ) {
    value -= 1;
    steps.push({ id: 'fetch-wind', value: -1 });
  } else if (windKts !== null && windKts < GO_SCORE_CONSTANTS.windGlassyKts) {
    value += 1;
    steps.push({ id: 'glassy', value: 1 });
  }
  if (sstF !== null) {
    const factor =
      sstF < GO_SCORE_CONSTANTS.sstColdF
        ? GO_SCORE_CONSTANTS.sstColdFactor
        : sstF > GO_SCORE_CONSTANTS.sstWarmF
          ? GO_SCORE_CONSTANTS.sstWarmFactor
          : 1;
    value *= factor;
    steps.push({ id: 'sst', value: factor });
  }
  const score = Math.max(0, Math.min(10, Math.round(value)));
  return { score, band: scoreBand(score), waveOk, periodOk, noGo, steps };
}

/**
 * The band a score falls in (skill §5): 0–3 no-go, 4–5 caution, 6–8 good,
 * 9–10 excellent.
 * @param {number} score
 */
export function scoreBand(score) {
  const band = GO_BANDS.find((entry) => score <= entry.max) ?? GO_BANDS[0];
  return { id: band.id, label: band.label };
}

/**
 * The abort sentence, in the shape the skill uses ("Constraint: wave period
 * drops to 5 s at 14:00; if that hits, abort"). v1 has one typed value per
 * condition rather than an hourly series, so it names the value, not an hour.
 * @param {{ waveHeightFt: number|null, wavePeriodS: number|null,
 *   maxWaveFt: number, minPeriodS: number }} conditions
 * @returns {string}
 */
export function abortLine({
  waveHeightFt,
  wavePeriodS,
  maxWaveFt,
  minPeriodS,
}) {
  const parts = [];
  if (waveHeightFt !== null && waveHeightFt > maxWaveFt) {
    parts.push(
      `seas ${waveHeightFt.toFixed(1)} ft are over the boat's ${maxWaveFt.toFixed(1)} ft`,
    );
  }
  if (wavePeriodS !== null && wavePeriodS < minPeriodS) {
    parts.push(
      `period ${wavePeriodS.toFixed(1)} s is under the boat's ${minPeriodS.toFixed(1)} s`,
    );
  }
  if (!parts.length)
    return 'Constraint: no abort trigger in the typed conditions.';
  return `Constraint: ${parts.join(' and ')}; if that holds, abort.`;
}

/** "1.78" — two decimals, as both outputs print distances. */
const nm = (value) => roundTo(value, 2).toFixed(2);
/** One decimal, for minutes, hours, gallons and speeds. */
const one = (value) => roundTo(value, 1).toFixed(1);

/**
 * The trip-times text (§4.2): eleven lines of numbers plus the return rule,
 * labelled exactly as the example file labels them.
 * @param {{ title: string, inputs: object, transit: object, fuel: object,
 *   gate: { coord: number[] } }} plan
 * @returns {string} the file's text, newline terminated
 */
export function tripTimesText({ title, inputs, transit, fuel, gate }) {
  const margin = roundTo(inputs.fuelMarginPct, 1);
  const gateText = `${gate.coord[1].toFixed(6)},${gate.coord[0].toFixed(6)}`;
  return [
    `${title} — trip times (return v8 via Lighted Buoy PP)`,
    `INSIDE_ROUTE_SPEED_MPH = ${one(inputs.insideSpeedMph)}`,
    `CRUISE_MPH = ${one(inputs.cruiseMph)}`,
    `Outbound water nm: ${nm(transit.outboundNm)}`,
    `Return water nm (last primary → PP → dock): ${nm(transit.returnNm)}`,
    `RT water nm: ${nm(transit.rtNm)}`,
    `Inside one-way dock→PP: ${nm(transit.insideOneWayNm)} nm → ${one(transit.insideMinutes)} min @ ${one(inputs.insideSpeedMph)} mph`,
    `Offshore out PP→last primary: ${nm(transit.offshoreOutNm)} nm → ${one(transit.offshoreOutMinutes)} min @ ${one(inputs.cruiseMph)} mph`,
    `Offshore return last→PP: ${nm(transit.offshoreReturnNm)} nm → ${one(transit.offshoreReturnMinutes)} min @ ${one(inputs.cruiseMph)} mph`,
    `Transit RT: ${nm(transit.transitHours)} h`,
    `Fuel w/${margin}% margin: ${one(fuel.totalGal)} gal (cap ${Math.round(fuel.capGal)})`,
    `Return rule: NO reef backtrack; gate = Lighted Buoy PP ${gateText}`,
    '',
  ].join('\n');
}
