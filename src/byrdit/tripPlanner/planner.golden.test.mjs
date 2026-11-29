/**
 * Golden test: the Baker 40 on 2026-12-01, against the finished plan.
 *
 * The inputs are Audis's own boat numbers (relayed 2026-11-28) and the marks
 * are the example plan's own seven primaries, so the only thing being tested
 * is the planner: given the same boat, the same day and the same marks, does
 * it produce the example's route, its distances and its shape?
 *
 * Two numbers in the example's own file are internally inconsistent and are
 * NOT reproduced (the spec says so; see the assertions below):
 *   - its minute column: 2.30 nm at 10 mph is 13.8 min, the file prints 15.9;
 *     24.93 nm at 40 mph is 37.4 min, the file prints 43.0; 18.54 nm at
 *     40 mph is 27.8 min, the file prints 32.0.
 *   - "Transit RT: 1.78 h" adds those minutes; the legs are 1.55 h.
 * The distances (27.23 / 20.84 / 48.07 nm) are the geometry and are matched
 * within 0.05 nm. The fuel line also differs: 109.0 gal in the file cannot be
 * produced from the boat numbers pinned on 2026-11-28 (0.75 mpg at 40 mph =
 * 53.33 gal/h), so the formula is asserted with those numbers instead.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { defaultForm, readInputs } from './inputs.js';
import { buildPlan, goSummary, planReadout, V1_LIMITS } from './planner.js';
import { featureKinds } from './exportGeoJson.js';

const load = (name) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

const example = JSON.parse(load('Orange_Beach_Dec1_2026_Baker40_RunA_GEV.geojson'));
const exampleTimes = load('Orange_Beach_Dec1_2026_Baker40_RunA_trip_times.txt');

/** The example's own seven marks, with the reef name as the plan labels it. */
const exampleMarks = example.features
  .filter((feature) => feature.properties.kind === 'primary')
  .map((feature) => ({
    name: feature.properties.name.replace(/^P\d+ /, ''),
    lat: feature.geometry.coordinates[1],
    lon: feature.geometry.coordinates[0],
    coord: feature.geometry.coordinates,
    depthFt: feature.properties.depth_ft,
    struct: feature.properties.struct,
    source: 'example',
  }));

const inputs = readInputs({
  ...defaultForm({ date: '2026-12-01' }),
  planTitle: 'Orange Beach Baker40 Run A 2026-12-01',
  depthTargetFt: 100,
  depthToleranceFt: 10,
  maxPrimaries: 7,
  scoutsPerLeg: 0,
  waveHeightFt: 1,
  wavePeriodS: 8,
  windKts: 12,
  windFromDeg: 160,
  sstF: 71,
  colourSide: 'on_break',
});

/** The distance the example file states on a labelled line. */
function statedDistance(label) {
  const line = exampleTimes.split('\n').find((text) => text.startsWith(label));
  // "Outbound water nm: 27.23", "RT water nm: 48.07", "Inside one-way
  // dock→PP: 2.30 nm → ...": the number after the colon is the distance.
  return Number(/:\s*([\d.]+)/.exec(line)[1]);
}

const plan = buildPlan(inputs, { candidates: exampleMarks }).plan;

test('the golden route is built, with the example’s seven marks', () => {
  assert.ok(plan, 'the plan builds');
  assert.equal(plan.primaries.length, 7);
  assert.deepEqual(
    plan.primaries.map((mark) => mark.name),
    exampleMarks.map((mark) => mark.name),
    'the same order the example fished',
  );
});

test('leg distances match the example file within 0.05 nm', () => {
  const pairs = [
    ['Outbound water nm:', plan.distances.outboundNm],
    ['Return water nm', plan.distances.returnNm],
    ['RT water nm:', plan.distances.rtNm],
    ['Inside one-way dock→PP:', plan.transit.insideOneWayNm],
    ['Offshore out PP→last primary:', plan.transit.offshoreOutNm],
    ['Offshore return last→PP:', plan.transit.offshoreReturnNm],
  ];
  for (const [label, mine] of pairs) {
    const theirs = statedDistance(label);
    assert.ok(
      Math.abs(mine - theirs) <= 0.05,
      `${label} mine ${mine.toFixed(3)} vs file ${theirs}`,
    );
  }
});

test('the feature kinds, count and order are the example’s', () => {
  // The example carries eight leg scouts; with scouts off, everything else
  // must line up feature for feature.
  const expected = featureKinds(example).filter((kind) => kind !== 'leg-scout');
  assert.deepEqual(featureKinds(plan.geoJson), expected);
  assert.equal(plan.geoJson.features.length, expected.length);
  assert.equal(example.features.length, expected.length + 8);
});

test('with scouts on they sit between the primaries and the track', () => {
  const withScouts = buildPlan(
    { ...inputs, scoutsPerLeg: 2 },
    { candidates: exampleMarks },
  ).plan;
  // These seven marks alone give no scout: every other mark on the leg would
  // be one of the primaries themselves.
  assert.equal(withScouts.scouts.length, 0);
  const kinds = featureKinds(withScouts.geoJson);
  const firstTrack = kinds.indexOf('track-out');
  assert.equal(kinds.filter((kind) => kind === 'primary').length, 7);
  assert.ok(firstTrack > kinds.lastIndexOf('primary'));
});

test('the public catalogue does offer scouts on those legs', async () => {
  // Same seven primaries, but the candidate list is the real ADCNR
  // catalogue, so the planner can place scouts between them.
  const { REEF_CATALOGUE } = await import('./catalogue.js');
  const catalogue = REEF_CATALOGUE.map((row) => ({
    ...row,
    coord: [row.lon, row.lat],
    source: 'public',
  }));
  const built = buildPlan(
    { ...inputs, scoutsPerLeg: 2 },
    { candidates: [...exampleMarks, ...catalogue] },
  ).plan;
  assert.ok(built.scouts.length > 0, 'scouts placed from the catalogue');
  assert.ok(built.scouts.length <= 6 * 2, 'at most two per primary leg');
  const kinds = featureKinds(built.geoJson);
  const scoutAt = kinds.indexOf('leg-scout');
  assert.ok(scoutAt > kinds.lastIndexOf('primary'));
  assert.ok(scoutAt < kinds.indexOf('track-out'), 'scouts before the track');
  const legs = built.scouts.map((scout) => scout.leg);
  assert.ok(legs.length > 0);
  for (const scout of built.scouts) {
    assert.match(scout.leg, /^.+->.+$/);
  }
});

test('the trip-times text is the example’s labels with our formulas', () => {
  const lines = plan.tripTimes.trimEnd().split('\n');
  assert.equal(lines.length, 12);
  assert.equal(lines[0], exampleTimes.split('\n')[0]);
  assert.equal(lines[1], 'INSIDE_ROUTE_SPEED_MPH = 10.0');
  assert.equal(lines[2], 'CRUISE_MPH = 40.0');
  assert.equal(lines[3], 'Outbound water nm: 27.25');
  assert.equal(lines[4], 'Return water nm (last primary → PP → dock): 20.85');
  assert.equal(lines[5], 'RT water nm: 48.10');
  // The formula, not the file's minutes (see the header comment).
  assert.equal(lines[6], 'Inside one-way dock→PP: 2.30 nm → 13.8 min @ 10.0 mph');
  assert.equal(
    lines[7],
    'Offshore out PP→last primary: 24.95 nm → 37.4 min @ 40.0 mph',
  );
  assert.equal(lines[8], 'Offshore return last→PP: 18.55 nm → 27.8 min @ 40.0 mph');
  assert.equal(lines[9], 'Transit RT: 1.55 h');
  assert.equal(lines[11], exampleTimes.split('\n')[11]);
});

test('fuel is the pinned boat’s arithmetic, not the example’s 109.0 gal', () => {
  // 1.55 h of engine time at 53.33 gal/h + 2 h at 4 gal/h, then 15%.
  const readout = planReadout(plan);
  assert.equal(readout.fuelGal, 104.1);
  assert.ok(
    Math.abs(readout.fuelGal - 109.0) > 1,
    'the example predates the 0.75 mpg number and cannot be reproduced',
  );
});

test('the go score is an approximation and says so', () => {
  assert.equal(typeof plan.score.score, 'number');
  assert.equal(goSummary(plan.score).hard, false);
  assert.equal(goSummary({ ...plan.score, noGo: true }).id, 'no-go');
  assert.match(V1_LIMITS, /does not pick the colour/);
  assert.match(V1_LIMITS, /does not check the regulations/);
});

test('the inside route is the stored channel, not a computed path', () => {
  const inside = plan.vertices;
  assert.equal(inside.length, 12);
  assert.deepEqual(inside[0].coord, [-87.5344779, 30.2846966]);
  assert.deepEqual(inside[10].coord, [-87.556766, 30.258541]);
  assert.equal(inside[10].short, 'PP');
  assert.equal(inside[11].short, 'Clear');
});

test('the return leg never passes a primary again', () => {
  const back = plan.geoJson.features.find(
    (feature) => feature.properties.kind === 'track-return',
  );
  const coordinates = back.geometry.coordinates;
  assert.deepEqual(coordinates[0], plan.primaries[6].coord);
  assert.deepEqual(coordinates[1], plan.vertices[10].coord);
  assert.equal(coordinates.length, 12);
  const primaryKeys = new Set(
    plan.primaries.map((mark) => mark.coord.join(',')),
  );
  const repeated = coordinates.filter((coord) => primaryKeys.has(coord.join(',')));
  assert.equal(repeated.length, 1, 'only the starting primary appears');
});
