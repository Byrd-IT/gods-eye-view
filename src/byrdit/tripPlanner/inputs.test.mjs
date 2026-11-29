import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultForm,
  launchPoint,
  numOrNull,
  planTitleFor,
  readInputs,
  validateInputs,
} from './inputs.js';

test('the form starts on Audis’s Baker 40 numbers', () => {
  const form = defaultForm({ date: '2026-12-01' });
  assert.equal(form.boatName, 'Baker40');
  assert.equal(form.cruiseMph, 40);
  assert.equal(form.econMpg, 0.75);
  assert.equal(form.burnCruiseGph, 53.33);
  assert.equal(form.usableFuelGal, 740);
  assert.equal(form.idleGph, 4);
  assert.equal(form.maxWaveFt, 2.5);
  assert.equal(form.minPeriodS, 4);
  assert.equal(form.fuelMarginPct, 15);
  assert.equal(form.insideSpeedMph, 10);
  assert.equal(form.date, '2026-12-01');
  assert.equal(form.markSource, 'gpx');
});

test('a blank name becomes the site, the boat and the date', () => {
  const inputs = readInputs({ ...defaultForm({ date: '2026-12-01' }) });
  assert.equal(inputs.planTitle, 'Orange Beach Baker40 2026-12-01');
  const named = readInputs({ ...defaultForm({ date: '2026-12-01' }), planTitle: 'My run' });
  assert.equal(named.planTitle, 'My run');
  assert.equal(planTitleFor({ planTitle: '', boatName: '', date: 'x' }), 'Orange Beach boat x');
});

test('numbers and points are cleaned, not guessed', () => {
  assert.equal(numOrNull('12.5'), 12.5);
  assert.equal(numOrNull(0), 0);
  assert.equal(numOrNull(''), null);
  assert.equal(numOrNull('abc'), null);
  const inputs = readInputs({
    ...defaultForm({ date: '2026-12-01' }),
    cruiseMph: '35',
    launchLat: '30.5',
    launchLon: '-87.5',
    structureGroups: ['tank'],
    colourSide: 'nonsense',
    markSource: 'nonsense',
  });
  assert.equal(inputs.cruiseMph, 35);
  assert.deepEqual(launchPoint(inputs), [-87.5, 30.5]);
  assert.deepEqual(inputs.structureTypes, ['Tank']);
  assert.equal(inputs.colourSide, '');
  assert.equal(inputs.markSource, 'gpx');
});

test('validation names the field it refuses', () => {
  const good = readInputs({ ...defaultForm({ date: '2026-12-01' }) });
  assert.deepEqual(validateInputs(good), []);
  const wrong = {
    ...good,
    cruiseMph: 0,
    date: '12/01/2026',
    maxPrimaries: 20,
    scoutsPerLeg: 4,
    structureTypes: [],
  };
  const fields = validateInputs(wrong).map((error) => `${error.field}:${error.code}`);
  assert.deepEqual(fields.sort(), [
    'cruiseMph:positive',
    'date:date',
    'maxPrimaries:count',
    'scoutsPerLeg:count',
    'structureGroups:structures',
  ]);
});

test('a bad launch point is refused', () => {
  const inputs = readInputs({
    ...defaultForm({ date: '2026-12-01' }),
    launchLat: 95,
  });
  assert.deepEqual(
    validateInputs(inputs).filter((error) => error.field === 'launchLat'),
    [{ field: 'launchLat', code: 'point' }],
  );
});

test('a saved trip’s meta reads back as inputs', () => {
  const inputs = readInputs({ ...defaultForm({ date: '2026-12-01' }), waveHeightFt: 2 });
  const again = readInputs(inputs);
  assert.equal(again.waveHeightFt, 2);
  assert.deepEqual(again.structureTypes, inputs.structureTypes);
});
