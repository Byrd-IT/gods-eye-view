import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidatesToGeoJson } from './export.js';

const CAVEATS = ['AIS is a floor count.', 'A loiter point is not proof of structure.'];

test('one Feature per point, Point geometry in [lon, lat] order', () => {
  const geo = candidatesToGeoJson({
    points: [{ id: 'a', lat: 30.1, lon: -87.5, label: 'Lady D' }],
    caveats: CAVEATS,
  });
  assert.equal(geo.type, 'FeatureCollection');
  assert.equal(geo.features.length, 1);
  const [feature] = geo.features;
  assert.equal(feature.geometry.type, 'Point');
  assert.deepEqual(feature.geometry.coordinates, [-87.5, 30.1]);
  assert.equal(feature.properties.name, 'Lady D');
});

test('a point with no finite lat/lon is dropped, not drawn at (0,0)', () => {
  const geo = candidatesToGeoJson({
    points: [
      { id: 'a', lat: null, lon: -87.5, label: 'x' },
      { id: 'b', lat: 30.1, lon: -87.5, label: 'y' },
    ],
    caveats: [],
  });
  assert.equal(geo.features.length, 1);
  assert.equal(geo.features[0].properties.name, 'y');
});

test('tier "candidate unlisted spot" and rank <= 3 are drawn large/red; everything else medium/orange', () => {
  const geo = candidatesToGeoJson({
    points: [
      { id: 'a', lat: 1, lon: 1, tier: 'candidate unlisted spot' },
      { id: 'b', lat: 2, lon: 2, rank: 1 },
      { id: 'c', lat: 3, lon: 3, rank: 9 },
      { id: 'd', lat: 4, lon: 4, tier: 'weak' },
    ],
    caveats: [],
  });
  const byId = Object.fromEntries(geo.features.map((f) => [f.properties.id, f.properties]));
  assert.equal(byId.a['marker-size'], 'large');
  assert.equal(byId.b['marker-size'], 'large');
  assert.equal(byId.c['marker-size'], 'medium');
  assert.equal(byId.d['marker-size'], 'medium');
});

test('description lists each boat with mmsi/type/length/days when boats[] is present', () => {
  const geo = candidatesToGeoJson({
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
  const text = geo.features[0].properties.description;
  assert.match(text, /Lady D, Pleasure craft, 32 ft, 3 days seen here/);
  assert.match(text, /MMSI 234611790/);
  assert.match(text, /factory-default AIS name/);
});

test('description falls back to a distinct-boat count when boats[] is absent (the AL-shaped file)', () => {
  const geo = candidatesToGeoJson({
    points: [{ id: 'a', lat: 1, lon: 1, distinctBoats: 42, vesselTypeMix: 'Mostly pleasure craft' }],
    caveats: CAVEATS,
  });
  const text = geo.features[0].properties.description;
  assert.match(text, /42 distinct \(no individual identity in this source\) — Mostly pleasure craft/);
});

test('every caveat line appears in the description', () => {
  const geo = candidatesToGeoJson({
    points: [{ id: 'a', lat: 1, lon: 1 }],
    caveats: CAVEATS,
  });
  const text = geo.features[0].properties.description;
  for (const line of CAVEATS) assert.ok(text.includes(line));
});

test('no points yields an empty FeatureCollection, not an error', () => {
  const geo = candidatesToGeoJson({ points: [], caveats: [] });
  assert.deepEqual(geo, { type: 'FeatureCollection', features: [] });
  assert.deepEqual(candidatesToGeoJson(undefined), { type: 'FeatureCollection', features: [] });
});
