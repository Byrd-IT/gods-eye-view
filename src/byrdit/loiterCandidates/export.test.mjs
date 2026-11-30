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
  assert.equal(properties.caveats, undefined);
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

test('no more than 8 non-hidden scalar properties (name/description excluded): MAX_FACTS in entityContext.js caps card facts at 8', () => {
  const features = candidatesToFeatures({
    points: [
      {
        id: 'a',
        lat: 1,
        lon: 1,
        tier: 'candidate unlisted spot',
        rank: 1,
        distinctBoats: 5,
        daysActive: 10,
        nearestFeature: 'Charted wreck',
        nearestFeatureFt: 500,
      },
    ],
    caveats: CAVEATS,
  });
  const { name, description, ...facts } = features[0].properties;
  const nonNull = Object.values(facts).filter((v) => v !== null && v !== undefined);
  assert.ok(nonNull.length <= 8, `expected <=8 facts, got ${nonNull.length}`);
});

test('a long tier/nearestFeature/rankLabel is capped at 79 chars with an ellipsis, never left for the 80-char fact renderer to cut mid-word', () => {
  const features = candidatesToFeatures({
    points: [
      {
        id: 'a',
        lat: 1,
        lon: 1,
        tier: 'x'.repeat(200),
        nearestFeature: 'y'.repeat(200),
        rankLabel: 'z'.repeat(200),
      },
    ],
    caveats: CAVEATS,
  });
  const { name, description, ...facts } = features[0].properties;
  for (const [key, value] of Object.entries(facts)) {
    if (typeof value === 'string') {
      assert.ok(value.length <= 80, `fact ${key} is ${value.length} chars, would be cut by formatFact()`);
      if (value.length === 80) assert.ok(value.endsWith('…'));
    }
  }
});

test('caveats live ONLY in description, first, never in a scalar fact (an 80-char fact cap would cut caveats 2-5 entirely)', () => {
  const features = candidatesToFeatures({
    points: [{ id: 'a', lat: 1, lon: 1 }],
    caveats: CAVEATS,
  });
  const { properties } = features[0];
  assert.equal(properties.caveats, undefined);
  assert.ok(properties.description.startsWith('Caveats:'));
  for (const line of CAVEATS) assert.ok(properties.description.includes(line));
});

test('description stays under the 1000-char card cap even for a pathological point (50 boats, a 2000-char confidence note), and every caveat survives intact', () => {
  const boats = Array.from({ length: 50 }, (_, i) => ({
    mmsi: `10000000${i}`.slice(-9),
    name: `Boat ${i}`,
    type: 'Pleasure craft',
    lengthFt: 30,
    daysSeenHere: 5,
  }));
  const features = candidatesToFeatures({
    points: [
      {
        id: 'a',
        lat: 1,
        lon: 1,
        boats,
        nearestFeature: 'x',
        nearestFeatureFt: 100,
        daysActive: 50,
        confidence: 'y'.repeat(2000),
      },
    ],
    caveats: CAVEATS,
  });
  const text = features[0].properties.description;
  assert.ok(text.length < 1000, `description too long: ${text.length}`);
  for (const line of CAVEATS) assert.ok(text.includes(line));
});

test('a point with many boats keeps description short: the boat list caps at 3 with a "+N more" line, not an unbounded paragraph', () => {
  const boats = Array.from({ length: 20 }, (_, i) => ({
    mmsi: `10000000${i}`.slice(-9),
    name: `Boat ${i}`,
    type: 'Pleasure craft',
    lengthFt: 30,
    daysSeenHere: 2,
  }));
  const features = candidatesToFeatures({
    points: [{ id: 'a', lat: 1, lon: 1, boats, nearestFeature: 'x' }],
    caveats: CAVEATS,
  });
  const text = features[0].properties.description;
  assert.match(text, /\(\+17 more boats\)/);
  assert.match(text, /Boat 0/);
  assert.ok(!text.includes('Boat 19'));
});

test('a long confidence/tier note is capped with an ellipsis rather than left unbounded', () => {
  const features = candidatesToFeatures({
    points: [{ id: 'a', lat: 1, lon: 1, confidence: 'z'.repeat(500) }],
    caveats: [],
  });
  const text = features[0].properties.description;
  assert.match(text, /Confidence note: z+…$/);
  assert.ok(text.length < 300);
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

test('no caveats given: no "Caveats:" header, not an empty one', () => {
  const features = candidatesToFeatures({
    points: [{ id: 'a', lat: 1, lon: 1 }],
    caveats: [],
  });
  assert.ok(!features[0].properties.description.includes('Caveats:'));
});

test('no points yields an empty array, not an error', () => {
  assert.deepEqual(candidatesToFeatures({ points: [], caveats: [] }), []);
  assert.deepEqual(candidatesToFeatures(undefined), []);
});
