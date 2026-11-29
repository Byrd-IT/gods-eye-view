import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultForm, readInputs } from './inputs.js';
import {
  abortLine,
  fuelFor,
  goScore,
  hoursFor,
  scoreBand,
  transitSummary,
  tripTimesText,
  waveLadder,
} from './times.js';

const inputs = readInputs({ ...defaultForm({ date: '2026-12-01' }) });

test('hours are distance over speed, with no unit constant', () => {
  assert.equal(hoursFor(10, 20), 0.5);
  assert.equal(hoursFor(10, 0), 0);
});

test('transit splits inside and offshore speeds by segment', () => {
  const transit = transitSummary({
    insideOneWayNm: 2.3,
    offshoreOutNm: 24.93,
    offshoreReturnNm: 18.54,
    insideSpeedMph: 10,
    cruiseMph: 40,
  });
  assert.equal(transit.outboundNm, 27.23);
  assert.equal(transit.returnNm, 20.84);
  assert.equal(transit.rtNm, 48.07);
  // The formula, not the example's minute column: 2.30 nm at 10 mph is 13.8
  // minutes (the example's own file prints 15.9, which its distance denies).
  assert.ok(Math.abs(transit.insideMinutes - 13.8) < 0.05, `${transit.insideMinutes}`);
  assert.ok(Math.abs(transit.offshoreOutMinutes - 37.4) < 0.05);
  assert.ok(Math.abs(transit.offshoreReturnMinutes - 27.8) < 0.05);
  // 1.55 h from the legs, not the file's 1.78 h (which adds its bad minutes).
  assert.ok(Math.abs(transit.transitHours - 1.5465) < 0.01, `${transit.transitHours}`);
});

test('fuel is engine hours at cruise burn, idle hours, then the margin', () => {
  const fuel = fuelFor({
    transitHours: 1.5,
    idleHours: 2,
    burnCruiseGph: 53.33,
    burnIdleGph: 4,
    fuelMarginPct: 15,
    usableFuelGal: 740,
  });
  assert.ok(Math.abs(fuel.cruiseGal - 79.995) < 0.001);
  assert.equal(fuel.idleGal, 8);
  assert.ok(Math.abs(fuel.totalGal - (79.995 + 8) * 1.15) < 0.001);
  assert.equal(fuel.fits, true);
});

test('fuel over the cap is reported, not hidden', () => {
  const fuel = fuelFor({
    transitHours: 12,
    idleHours: 2,
    burnCruiseGph: 53.33,
    burnIdleGph: 4,
    fuelMarginPct: 15,
    usableFuelGal: 740,
  });
  assert.equal(fuel.fits, false);
});

test('the wave ladder passes through its four stated points', () => {
  assert.equal(waveLadder(2.5, 2.5), 3);
  assert.equal(waveLadder(1.25, 2.5), 5);
  assert.equal(waveLadder(0.625, 2.5), 7);
  assert.equal(waveLadder(0, 2.5), 8);
  assert.equal(waveLadder(3, 2.5), 0, 'over the limit is a no-go');
  assert.equal(waveLadder(2.0, 2.5), 3.8, 'interpolated between the points');
});

test('the score applies chop, wind and sea temperature in that order', () => {
  const scored = goScore({
    waveHeightFt: 1.0,
    wavePeriodS: 7,
    windKts: 25,
    windFromDeg: 180,
    sstF: 72,
    maxWaveFt: 2.5,
    minPeriodS: 4,
  });
  // 5.8 at 1.0 ft, −1 for 25 kt from the south, ×1.2 for 72 °F → 5.76 → 6.
  assert.equal(scored.score, 6);
  assert.deepEqual(scored.steps.map((step) => step.id), ['wave', 'fetch-wind', 'sst']);
  assert.equal(scored.band.id, 'good');
  assert.equal(scored.noGo, false);
});

test('the hard gates are separate from the score', () => {
  const overWaves = goScore({
    waveHeightFt: 3.4,
    wavePeriodS: 8,
    windKts: null,
    windFromDeg: null,
    sstF: null,
    maxWaveFt: 2.5,
    minPeriodS: 4,
  });
  assert.equal(overWaves.noGo, true);
  assert.equal(overWaves.waveOk, false);
  assert.equal(overWaves.periodOk, true);
  const shortPeriod = goScore({
    waveHeightFt: 0.5,
    wavePeriodS: 3,
    windKts: null,
    windFromDeg: null,
    sstF: null,
    maxWaveFt: 2.5,
    minPeriodS: 4,
  });
  assert.equal(shortPeriod.noGo, true);
  assert.equal(shortPeriod.periodOk, false);
  assert.ok(shortPeriod.score > 0, 'the score may still be high: the gate decides');
});

test('no typed conditions means no score, and says so', () => {
  const none = goScore({
    waveHeightFt: null,
    wavePeriodS: null,
    windKts: null,
    windFromDeg: null,
    sstF: null,
    maxWaveFt: 2.5,
    minPeriodS: 4,
  });
  assert.equal(none.score, null);
  assert.equal(none.noGo, false);
  assert.deepEqual(none.notes, ['no wave height typed']);
});

test('chop costs a point, glassy water gains one', () => {
  const chop = goScore({
    waveHeightFt: 1.0,
    wavePeriodS: 4.5,
    windKts: null,
    windFromDeg: null,
    sstF: null,
    maxWaveFt: 2.5,
    minPeriodS: 4,
  });
  assert.ok(Math.abs(chop.score - 5) < 1e-9, `${chop.score}`);
  const glassy = goScore({
    waveHeightFt: 1.0,
    wavePeriodS: 9,
    windKts: 2,
    windFromDeg: 0,
    sstF: 67,
    maxWaveFt: 2.5,
    minPeriodS: 4,
  });
  assert.equal(glassy.steps.map((step) => step.id).includes('glassy'), true);
  assert.equal(glassy.score, 7, '5.8 + 1 = 6.8 → 7');
});

test('score bands match the skill', () => {
  assert.equal(scoreBand(0).id, 'no-go');
  assert.equal(scoreBand(3).id, 'no-go');
  assert.equal(scoreBand(4).id, 'caution');
  assert.equal(scoreBand(5).id, 'caution');
  assert.equal(scoreBand(6).id, 'good');
  assert.equal(scoreBand(8).id, 'good');
  assert.equal(scoreBand(9).id, 'excellent');
  assert.equal(scoreBand(10).id, 'excellent');
});

test('the abort line names the condition that fails', () => {
  assert.match(
    abortLine({ waveHeightFt: 3, wavePeriodS: 8, maxWaveFt: 2.5, minPeriodS: 4 }),
    /seas 3\.0 ft are over the boat's 2\.5 ft/,
  );
  assert.match(
    abortLine({ waveHeightFt: 1, wavePeriodS: 3, maxWaveFt: 2.5, minPeriodS: 4 }),
    /period 3\.0 s is under the boat's 4\.0 s/,
  );
  assert.match(
    abortLine({ waveHeightFt: 1, wavePeriodS: 7, maxWaveFt: 2.5, minPeriodS: 4 }),
    /no abort trigger/,
  );
});

test('the trip-times text is the example’s twelve labelled lines', () => {
  const transit = transitSummary({
    insideOneWayNm: 2.3,
    offshoreOutNm: 24.93,
    offshoreReturnNm: 18.54,
    insideSpeedMph: 10,
    cruiseMph: 40,
  });
  const fuel = fuelFor({
    transitHours: transit.transitHours,
    idleHours: 2,
    burnCruiseGph: 53.33,
    burnIdleGph: 4,
    fuelMarginPct: 15,
    usableFuelGal: 740,
  });
  const text = tripTimesText({
    title: 'Orange Beach Baker40 Run A 2026-12-01',
    inputs,
    transit,
    fuel,
    gate: { coord: [-87.556766, 30.258541] },
  });
  const lines = text.trimEnd().split('\n');
  assert.equal(lines.length, 12);
  assert.equal(
    lines[0],
    'Orange Beach Baker40 Run A 2026-12-01 — trip times (return v8 via Lighted Buoy PP)',
  );
  assert.equal(lines[1], 'INSIDE_ROUTE_SPEED_MPH = 10.0');
  assert.equal(lines[2], 'CRUISE_MPH = 40.0');
  assert.equal(lines[3], 'Outbound water nm: 27.23');
  assert.equal(lines[4], 'Return water nm (last primary → PP → dock): 20.84');
  assert.equal(lines[5], 'RT water nm: 48.07');
  assert.equal(lines[6], 'Inside one-way dock→PP: 2.30 nm → 13.8 min @ 10.0 mph');
  assert.equal(
    lines[7],
    'Offshore out PP→last primary: 24.93 nm → 37.4 min @ 40.0 mph',
  );
  assert.equal(lines[8], 'Offshore return last→PP: 18.54 nm → 27.8 min @ 40.0 mph');
  assert.equal(lines[9], 'Transit RT: 1.55 h');
  assert.equal(lines[10], 'Fuel w/15% margin: 104.1 gal (cap 740)');
  assert.equal(
    lines[11],
    'Return rule: NO reef backtrack; gate = Lighted Buoy PP 30.258541,-87.556766',
  );
  assert.ok(text.endsWith('\n'));
});
