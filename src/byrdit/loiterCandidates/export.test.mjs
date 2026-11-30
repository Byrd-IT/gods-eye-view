import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidatesToFeatures } from './export.js';

const CAVEATS = ['AIS is a floor count.', 'A loiter point is not proof of structure.'];

test('one Feature per point, Point geometry in [lon, lat] order, as a plain array (not a FeatureCollection)', () => {
  const features = candidatesToFeatures({
    points: [{ id: 'a', lat: 30.1, lon: -87.5, label: 'Lady D' }],
    caveats: CAVEATS,
  });
  assert.ok(Array.isArray(features));
  assert.equal(features.length, 1);
  const [feature] = features;
  assert.equal(feature.type, 'Feature');
  assert.equal(feature.geometry.type, 'Point');
  assert.deepEqual(feature.geometry.coordinates, [-87.5, 30.1]);
  assert.equal(feature.properties.name, 'Lady D');
});

test('a point with no finite lat/lon is dropped, not drawn at (0,0)', () => {
  const features = candidatesToFeatures({
    points: [
      { id: 'a', lat: null, lon: -87.5, label: 'x' },
      { id: 'b', lat: 30.1, lon: -87.5, label: 'y' },
    ],
    caveats: [],
  });
  assert.equal(features.length, 1);
  assert.equal(features[0].properties.name, 'y');
});

test('properties are plain scalars only, never a nested boats[] array (the click-card facts renderer has no array formatting)', () => {
  const features = candidatesToFeatures({
    points: [
      {
        id: 'a',
        lat: 1,
        lon: 1,
        boats: [{ mmsi: '123456789', name: 'Lady D' }],
        tier: 'candidate unlisted spot',
        rank: 1,
        distinctBoats: 1,
        daysActive: 3,
        nearestFeature: 'Charted wreck',
        nearestFeatureFt: 1000,
      },
    ],
    caveats: [],
  });
  const { properties } = features[0];
  assert.equal(properties.boats, undefined);
  assert.equal(properties.tier, 'candidate unlisted spot');
  assert.equal(properties.rank, 1);
  assert.equal(properties.distinctBoats, 1);
  assert.equal(properties.daysActive, 3);
  assert.equal(properties.nearestFeature, 'Charted wreck');
  assert.equal(properties.nearestFeatureFt, 1000);
  assert.equal(typeof properties.description, 'string');
});

test('no simplestyle keys (marker-color/marker-size) are emitted — this renderer treats every property as a fact, not a style hint', () => {
  const features = candidatesToFeatures({
    points: [{ id: 'a', lat: 1, lon: 1, tier: 'candidate unlisted spot' }],
    caveats: [],
  });
  const { properties } = features[0];
  assert.equal(properties['marker-color'], undefined);
  assert.equal(properties['marker-size'], undefined);
});

test('description lists each boat with mmsi/type/length/days when boats[] is present', () => {
  const features = candidatesToFeatures({
    points: [
      {
        id: 'a',
        lat: 1,
        lon: 1,
        boats: [
          { mmsi: '123456789', name: 'Lady D', type: 'Pleasure craft', lengthFt: 32, daysSeenHere: 3 },
          { mmsi: '234611790', name: null, unresolvedDefaultName: true },
        ],
      },
    ],
    caveats: CAVEATS,
  });
  const text = features[0].properties.description;
  assert.match(text, /Lady D, Pleasure craft, 32 ft, 3 days seen here/);
  assert.match(text, /MMSI 234611790/);
  assert.match(text, /factory-default AIS name/);
});

test('description falls back to a distinct-boat count when boats[] is absent (the AL-shaped file)', () => {
  const features = candidatesToFeatures({
    points: [{ id: 'a', lat: 1, lon: 1, distinctBoats: 42, vesselTypeMix: 'Mostly pleasure craft' }],
    caveats: CAVEATS,
  });
  const text = features[0].properties.description;
  assert.match(text, /42 distinct \(no individual identity in this source\) — Mostly pleasure craft/);
});

test('every caveat line appears in the description', () => {
  const features = candidatesToFeatures({
    points: [{ id: 'a', lat: 1, lon: 1 }],
    caveats: CAVEATS,
  });
  const text = features[0].properties.description;
  for (const line of CAVEATS) assert.ok(text.includes(line));
});

test('no points yields an empty array, not an error', () => {
  assert.deepEqual(candidatesToFeatures({ points: [], caveats: [] }), []);
  assert.deepEqual(candidatesToFeatures(undefined), []);
});
