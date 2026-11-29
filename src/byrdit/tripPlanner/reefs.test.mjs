import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultForm, readInputs } from './inputs.js';
import { filterMarks, maxOneWayNm, rankMarks } from './reefs.js';

const LAUNCH = [-87.5344779, 30.2846966];
const inputs = readInputs({
  ...defaultForm({ date: '2026-12-01' }),
  depthTargetFt: 100,
  depthToleranceFt: 10,
  structureGroups: ['pyramid', 'cluster', 'tank', 'wreck'],
});

const mark = (name, lat, lon, depthFt, struct) => ({
  name,
  lat,
  lon,
  coord: [lon, lat],
  depthFt,
  struct,
});

test('the fuel range is hours of fuel halved for the round trip', () => {
  const nm = maxOneWayNm(inputs);
  // 740 gal ÷ 53.33 gal/h ÷ 2 × 40 mph
  assert.ok(Math.abs(nm - 277.5) < 0.2, `got ${nm}`);
  assert.equal(maxOneWayNm({ usableFuelGal: 0, burnCruiseGph: 1, cruiseMph: 40 }), 0);
});

test('range, depth, structure and unknown depth each drop a mark', () => {
  const marks = [
    mark('Kept Cluster', 29.99, -87.75, 96, 'Pyramid Cluster'),
    mark('Kept Tank', 29.99, -87.74, 104, 'Tank'),
    mark('Too far', 25.0, -87.0, 96, 'Tank'),
    mark('Too shallow', 29.99, -87.75, 60, 'Tank'),
    mark('Wrong structure', 29.99, -87.75, 96, 'Bridge'),
    mark('No depth', 29.99, -87.75, null, 'Tank'),
  ];
  const { kept, dropped, rangeNm } = filterMarks(marks, inputs, { launch: LAUNCH });
  assert.deepEqual(kept.map((entry) => entry.name), ['Kept Cluster', 'Kept Tank']);
  assert.ok(rangeNm > 200);
  assert.deepEqual(
    dropped.map((entry) => `${entry.name}:${entry.reason}`),
    ['Too far:range', 'Too shallow:depth', 'Wrong structure:structure', 'No depth:no-depth'],
  );
});

test('the tolerance is a window around the target, both sides', () => {
  const marks = [
    mark('At 90', 29.99, -87.75, 90, 'Tank'),
    mark('At 111', 29.99, -87.75, 111, 'Tank'),
  ];
  const { kept } = filterMarks(marks, inputs, { launch: LAUNCH });
  assert.deepEqual(kept.map((entry) => entry.name), ['At 90']);
});

test('ranking puts the nearest mark first', () => {
  const marks = [
    mark('Far', 29.90, -87.75, 96, 'Tank'),
    mark('Near', 30.01, -87.76, 92, 'Pyramid Cluster'),
    mark('Middle', 29.99, -87.75, 97, 'Tank'),
  ];
  const ranked = rankMarks(marks, inputs, { launch: LAUNCH });
  assert.deepEqual(ranked.map((entry) => entry.name), ['Near', 'Middle', 'Far']);
});
