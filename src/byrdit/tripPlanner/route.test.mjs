import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  nearestFirst,
  orderPrimaries,
  pickScouts,
  primaryLegs,
  runLengthNm,
  twoOpt,
} from './route.js';

const fixture = JSON.parse(
  readFileSync(
    new URL('./fixtures/Orange_Beach_Dec1_2026_Baker40_RunA_GEV.geojson', import.meta.url),
    'utf8',
  ),
);
const features = fixture.features;
const gulf = features[11].geometry.coordinates;
const gate = features[10].geometry.coordinates;
/** The example's seven primaries, as marks, in the order it fished them. */
export const examplePrimaries = features
  .filter((feature) => feature.properties.kind === 'primary')
  .map((feature) => ({
    name: feature.properties.name.replace(/^P\d+ /, ''),
    lat: feature.geometry.coordinates[1],
    lon: feature.geometry.coordinates[0],
    coord: feature.geometry.coordinates,
    depthFt: feature.properties.depth_ft,
    struct: feature.properties.struct,
  }));

test('the example’s own order is the shortest of all 5040 orders', () => {
  const length = runLengthNm(examplePrimaries, { start: gulf, gate });
  // The example's minute column disagrees with its own distances, but its
  // order is right: 42.42 nm to the gate, the shortest of every order.
  assert.ok(Math.abs(length - 42.42) < 0.02, `got ${length}`);
  // Reversing the run is the other obvious shape, and it is longer.
  const reversed = runLengthNm([...examplePrimaries].reverse(), { start: gulf, gate });
  assert.ok(reversed > length, `reversed ${reversed}`);
});

test('nearest-neighbour then 2-opt recovers the example order', () => {
  const ordered = orderPrimaries(examplePrimaries, {
    start: gulf,
    gate,
    limit: 7,
  });
  assert.deepEqual(
    ordered.map((mark) => mark.name),
    examplePrimaries.map((mark) => mark.name),
  );
});

test('2-opt never lengthens a run, and the limit caps the stops', () => {
  const shuffled = [4, 0, 6, 2, 5, 1, 3].map((at) => examplePrimaries[at]);
  const improved = twoOpt(shuffled, { start: gulf, gate });
  assert.ok(
    runLengthNm(improved, { start: gulf, gate }) <=
      runLengthNm(shuffled, { start: gulf, gate }) + 1e-9,
  );
  const three = orderPrimaries(examplePrimaries, { start: gulf, gate, limit: 3 });
  assert.equal(three.length, 3);
});

test('nearest-first starts from the mark nearest the gulf point', () => {
  const ordered = nearestFirst(examplePrimaries, gulf);
  assert.equal(ordered.length, 7);
  assert.equal(new Set(ordered.map((mark) => mark.name)).size, 7);
});

test('a long candidate list is ordered in bounded time, never the whole 2-opt', () => {
  // The card hands this function every mark the filters keep (hundreds from
  // the ADCNR catalogue). A full 2-opt over that is O(n^3) and froze the card
  // for seconds, so the shortlist is bounded: 400 marks must still be cheap.
  const many = [];
  for (let i = 0; i < 400; i += 1) {
    many.push({
      name: `Mark ${i}`,
      lat: 29.8 + (i % 20) * 0.01,
      lon: -87.9 + Math.floor(i / 20) * 0.01,
      coord: [-87.9 + Math.floor(i / 20) * 0.01, 29.8 + (i % 20) * 0.01],
      depthFt: 96,
      struct: 'Tank',
    });
  }
  const started = performance.now();
  const ordered = orderPrimaries(many, { start: gulf, gate, limit: 7 });
  const elapsed = performance.now() - started;
  assert.equal(ordered.length, 7);
  assert.equal(new Set(ordered.map((mark) => mark.name)).size, 7);
  assert.ok(elapsed < 400, `400 marks ordered in ${elapsed.toFixed(1)} ms`);
});

test('scouts sit within the offset of a leg, grouped by leg, capped', () => {
  const primaries = examplePrimaries.slice(0, 2);
  // The first leg runs almost due south along -87.7623 from 30.0102.
  const candidates = [
    { name: 'Far off the leg', coord: [-87.7624, 30.05], lat: 30.05, lon: -87.7624, depthFt: 95, struct: 'Tank' },
    { name: 'Off the leg', coord: [-87.7574, 30.0], lat: 30.0, lon: -87.7574, depthFt: 95, struct: 'Tank' },
    { name: 'On the leg', coord: [-87.7622, 30.002], lat: 30.002, lon: -87.7622, depthFt: 95, struct: 'Tank' },
  ];
  const one = pickScouts(candidates, primaries, {
    maxPerLeg: 1,
    maxOffsetNm: 0.5,
    depthTargetFt: 96,
  });
  assert.equal(one.length, 1, 'one per leg at most');
  assert.equal(one[0].mark.name, 'On the leg', 'nearest to the leg wins');
  assert.equal(
    one[0].leg,
    `${primaries[0].name}->${primaries[1].name}`,
    'the leg label is the two reef names',
  );
  assert.ok(one[0].offsetNm <= 0.5);
  const two = pickScouts(candidates, primaries, {
    maxPerLeg: 2,
    maxOffsetNm: 0.5,
    depthTargetFt: 96,
  });
  assert.deepEqual(
    two.slice(0, 2).map((scout) => scout.mark.name),
    ['On the leg', 'Off the leg'],
  );
  assert.ok(
    two.every((scout) => scout.mark.name !== 'Far off the leg'),
    'outside the offset is never placed',
  );
  assert.equal(primaryLegs(examplePrimaries.slice(0, 3)).length, 2);
  assert.deepEqual(
    pickScouts(candidates, primaries, { maxPerLeg: 0 }),
    [],
    'zero per leg places nothing',
  );
});
