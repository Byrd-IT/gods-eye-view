import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultForm, readInputs } from './inputs.js';
import { formFromTrip, listPlans, META_VERSION, openPlan, savePlan, tripMeta } from './tripClient.js';
import { candidatesFor, planFileName } from './panel.js';

test('all of the form’s inputs ride in the trip’s meta', () => {
  const inputs = readInputs({
    ...defaultForm({ date: '2026-12-01' }),
    waveHeightFt: 2,
    colourSide: 'blue',
    markSource: 'public',
  });
  const meta = tripMeta(inputs, { score: { score: 7 } });
  assert.equal(meta.planner, 'trip-planner');
  assert.equal(meta.version, META_VERSION);
  assert.equal(meta.inputs.cruiseMph, 40);
  assert.equal(meta.inputs.waveHeightFt, 2);
  assert.equal(meta.score.score, 7);
});

test('a saved trip opens back into the form it was planned with', () => {
  const inputs = readInputs({
    ...defaultForm({ date: '2026-12-01' }),
    waveHeightFt: 2,
    colourSide: 'blue',
    maxPrimaries: 5,
  });
  const form = formFromTrip({ meta: tripMeta(inputs) });
  assert.equal(form.waveHeightFt, 2);
  assert.equal(form.colourSide, 'blue');
  assert.equal(form.maxPrimaries, 5);
  assert.equal(form.planTitle, inputs.planTitle);
  assert.deepEqual(form.structureTypes, inputs.structureTypes);
});

test('a trip saved elsewhere has no form', () => {
  assert.equal(formFromTrip({ meta: {} }), null);
  assert.equal(formFromTrip({}), null);
  assert.equal(formFromTrip(null), null);
});

test('saving calls the saved-trips client with the plan and its meta', async () => {
  const calls = [];
  const save = async (name, geojson, meta) => {
    calls.push({ name, geojson, meta });
    return { id: 'tr_0123456789abcdef' };
  };
  const plan = {
    geoJson: { type: 'FeatureCollection', features: [] },
    inputs: readInputs(defaultForm({ date: '2026-12-01' })),
  };
  const trip = await savePlan('My trip', plan, { save });
  assert.equal(trip.id, 'tr_0123456789abcdef');
  assert.equal(calls[0].name, 'My trip');
  assert.equal(calls[0].geojson, plan.geoJson);
  assert.equal(calls[0].meta.inputs.cruiseMph, 40);
});

test('listing and opening use the trips client, not a second store', async () => {
  const listed = [{ id: 'tr_0123456789abcdef', name: 'A' }];
  assert.deepEqual(
    await listPlans({ client: { list: async () => listed } }),
    listed,
  );
  const opened = await openPlan('tr_0123456789abcdef', {
    client: {
      get: async () => ({
        trip: { id: 'tr_0123456789abcdef', name: 'A', meta: tripMeta(readInputs(defaultForm({ date: '2026-12-01' }))) },
        content: '{}',
      }),
    },
    draw: async () => 'drawn',
  });
  assert.equal(opened.outcome, 'drawn');
  assert.equal(opened.trip.name, 'A');
  assert.equal(opened.form.cruiseMph, 40);
});

test('a plan is drawn under a safe file name', () => {
  assert.equal(planFileName('Orange Beach Baker40 Run A 2026-12-01'), 'Orange Beach Baker40 Run A 2026-12-01.geojson');
  assert.equal(planFileName('a/b:c'), 'a b c.geojson');
  assert.equal(planFileName(''), 'trip plan.geojson');
});

test('the mark sources offer what v1 can actually serve', () => {
  const gpx = candidatesFor('gpx', { gpxMarks: [{ name: 'One', coord: [-87.5, 30] }] });
  assert.equal(gpx.marks.length, 1);
  assert.match(gpx.note, /1 waypoints/);
  const none = candidatesFor('gpx');
  assert.equal(none.marks.length, 0);
  assert.match(none.note, /Choose a GPX file/);
  const publicList = candidatesFor('public');
  assert.equal(publicList.marks.length, 1261);
  assert.match(publicList.note, /1261 marks/);
  assert.deepEqual(publicList.marks[0].coord.length, 2);
  const watch = candidatesFor('boatWatch');
  assert.equal(watch.marks.length, 0);
  assert.match(watch.note, /coming later/);
});
