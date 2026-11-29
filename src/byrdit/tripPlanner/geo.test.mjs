import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bearingDeg,
  compassPoint,
  crossTrack,
  distanceToLegNm,
  haversineNm,
  isLonLat,
  midpoint,
  roundTo,
} from './geo.js';

const DOCK = [-87.5344779, 30.2846966];
const DB8 = [-87.534723, 30.284841];

test('haversine is nautical miles on the 3440.065 nm sphere', () => {
  // One minute of latitude at the equator is one nautical mile.
  const oneMinute = haversineNm([0, 0], [0, 1 / 60]);
  assert.ok(Math.abs(oneMinute - 1) < 0.001, `got ${oneMinute}`);
  // The dock to Daybeacon 8 in the example plan: 0.02 nm.
  const leg = haversineNm(DOCK, DB8);
  assert.ok(leg > 0.015 && leg < 0.025, `got ${leg}`);
  assert.equal(haversineNm(DOCK, DOCK), 0);
});

test('bearing is degrees true, rounded like the example headings', () => {
  assert.equal(roundTo(bearingDeg(DOCK, DB8), 1), 304.3);
  assert.equal(roundTo(bearingDeg([0, 0], [0, 1]), 1), 0);
  assert.equal(roundTo(bearingDeg([0, 0], [1, 0]), 1), 90);
  assert.equal(roundTo(bearingDeg([0, 1], [0, 0]), 1), 180);
});

test('midpoint is the arithmetic mean the plan draws arrows at', () => {
  const mid = midpoint(DOCK, DB8);
  // The example file prints -87.53460045, 30.284768800000002: the same mean,
  // and the same float noise, so compare as numbers rather than as bits.
  assert.ok(Math.abs(mid[0] + 87.53460045) < 1e-9);
  assert.ok(Math.abs(mid[1] - 30.2847688) < 1e-9);
});

test('cross-track distance and the leg-clamped distance agree on the leg', () => {
  const a = [-87.6, 30.0];
  const b = [-87.5, 30.0];
  // Due north of the middle of the leg: 0.05 nm (half a minute of latitude).
  const on = [-87.55, 30.0 + 0.5 / 60];
  const { acrossNm, alongNm } = crossTrack(on, a, b);
  assert.ok(Math.abs(Math.abs(acrossNm) - 0.5) < 0.02, `across ${acrossNm}`);
  assert.ok(Math.abs(alongNm - haversineNm(a, [-87.55, 30.0])) < 0.02);
  assert.ok(Math.abs(distanceToLegNm(on, a, b) - 0.5) < 0.02);
});

test('a mark past the end of a leg measures to that end', () => {
  const a = [-87.6, 30.0];
  const b = [-87.5, 30.0];
  const past = [-87.45, 30.0];
  assert.ok(
    Math.abs(distanceToLegNm(past, a, b) - haversineNm(b, past)) < 1e-9,
  );
});

test('a point check, a compass name and rounding', () => {
  assert.equal(isLonLat([-87.5, 30.0]), true);
  assert.equal(isLonLat([30.0, -87.5]), true);
  assert.equal(isLonLat([200, 0]), false);
  assert.equal(isLonLat(['1', 2]), false);
  assert.equal(isLonLat(null), false);
  assert.equal(compassPoint(0), 'N');
  assert.equal(compassPoint(90), 'E');
  assert.equal(compassPoint(359), 'N');
  assert.equal(roundTo(2.345, 2), 2.35);
  assert.equal(roundTo(-2.345, 2), -2.35);
  assert.equal(roundTo(2.344, 2), 2.34);
});
