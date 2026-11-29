// Byrd-IT: ocean wrecks de-duplicated against the upstream Shipwrecks layer.
//
// The two sets overlap but are not the same data, so the rules are
// conservative: a same-name record within 2 km is the same wreck, an unnamed
// charted hazard within 0.3 km is the same thing charted twice, and nothing
// else is ever dropped.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SAME_NAME_RADIUS_KM,
  UNNAMED_HAZARD_NAMES,
  UNNAMED_RADIUS_KM,
  dedupeAgainstShipwrecks,
  shipwreckNameKey,
} from './dedupe.js';

/** One degree of latitude in km, from the module's own earth radius. */
const KM_PER_DEG_LAT = 111.19492664455873;
/** Kilometres north of the feature's latitude, as degrees. */
const north = (km) => km / KM_PER_DEG_LAT;

const LAT = 29.5;
const LON = -88.5;

/** A NOAA charted feature (Point, as the server sends them). */
function charted(name, { lat = LAT, lon = LON, kind = 'wreck' } = {}) {
  return {
    type: 'Feature',
    id: `noaa-enc:${kind}:${lat}:${lon}:${name}`,
    geometry: { type: 'Point', coordinates: [lon, lat] },
    properties: { name, kind: 'Wreck', __gevKind: kind },
  };
}

/** A `/api/shipwrecks` record. */
const record = (name, { lat = LAT, lon = LON } = {}) => ({
  id: `sw:${name}:${lat}`,
  name,
  lat,
  lon,
});

test('the de-duplication radii and unnamed names are the documented ones', () => {
  assert.equal(SAME_NAME_RADIUS_KM, 2);
  assert.equal(UNNAMED_RADIUS_KM, 0.3);
  assert.deepEqual(
    [...UNNAMED_HAZARD_NAMES],
    ['charted wreck', 'charted obstruction'],
  );
});

test('the name key folds accents, vessel prefixes and the word wreck', () => {
  assert.equal(shipwreckNameKey('SS Edmund Fitzgerald'), 'edmund fitzgerald');
  assert.equal(shipwreckNameKey('Edmund Fitzgerald'), 'edmund fitzgerald');
  assert.equal(shipwreckNameKey('USS Monitor'), 'monitor');
  assert.equal(shipwreckNameKey('MV Île Royale'), 'ile royale');
  // Only the documented words are dropped, so "of" is part of the key and
  // "Mary Rose" does not match "The Wreck of the Mary Rose".
  assert.equal(shipwreckNameKey('The Wreck of the Mary Rose'), 'of mary rose');
  assert.equal(shipwreckNameKey('  '), '');
  assert.equal(shipwreckNameKey(null), '');
});

test('a same-name record 1.5 km away is the same wreck and is dropped', () => {
  const features = [charted('Edmund Fitzgerald')];
  const result = dedupeAgainstShipwrecks(features, [
    record('SS Edmund Fitzgerald', { lat: LAT + north(1.5) }),
  ]);
  assert.equal(result.features.length, 0);
  assert.equal(result.dropped, 1);
});

test('a same-name record 3 km away is a different wreck and is kept', () => {
  const features = [charted('Edmund Fitzgerald')];
  const result = dedupeAgainstShipwrecks(features, [
    record('Edmund Fitzgerald', { lat: LAT + north(3) }),
  ]);
  assert.equal(result.features.length, 1);
  assert.equal(result.dropped, 0);
});

test('an unnamed charted wreck 200 m from a record is dropped', () => {
  const features = [charted('Charted wreck')];
  const result = dedupeAgainstShipwrecks(features, [
    record('Some Vessel', { lat: LAT + north(0.2) }),
  ]);
  assert.equal(result.features.length, 0);
  assert.equal(result.dropped, 1);
});

test('an unnamed charted obstruction 200 m from a record is dropped', () => {
  const features = [charted('Charted obstruction', { kind: 'obstruction' })];
  const result = dedupeAgainstShipwrecks(features, [
    record('Some Vessel', { lat: LAT + north(0.2) }),
  ]);
  assert.equal(result.features.length, 0);
  assert.equal(result.dropped, 1);
});

test('an unnamed charted wreck 500 m from a record is kept', () => {
  const features = [charted('Charted wreck')];
  const result = dedupeAgainstShipwrecks(features, [
    record('Some Vessel', { lat: LAT + north(0.5) }),
  ]);
  assert.equal(result.features.length, 1);
  assert.equal(result.dropped, 0);
});

test('a named feature is never matched by the unnamed rule', () => {
  const features = [charted('Sea Quest Wreck')];
  const result = dedupeAgainstShipwrecks(features, [
    record('Some Vessel', { lat: LAT + north(0.1) }),
  ]);
  assert.equal(result.features.length, 1);
  assert.equal(result.dropped, 0);
});

test('no records means no de-duplication (a failed fetch never costs wrecks)', () => {
  const features = [charted('Charted wreck'), charted('Edmund Fitzgerald')];
  for (const records of [null, undefined, []]) {
    const result = dedupeAgainstShipwrecks(features, records);
    assert.equal(result.features.length, 2, String(records));
    assert.equal(result.dropped, 0);
  }
  // Not an array at all: also no dedupe.
  assert.equal(
    dedupeAgainstShipwrecks(features, { records: [] }).features.length,
    2,
  );
});

test('records without a usable coordinate, and non-Point features, are left alone', () => {
  const line = {
    type: 'Feature',
    id: 'noaa-enc:obstruction:line',
    geometry: {
      type: 'LineString',
      coordinates: [
        [LON, LAT],
        [LON + 0.001, LAT],
      ],
    },
    properties: { name: 'Charted wreck' },
  };
  const features = [charted('Charted wreck'), line];
  const result = dedupeAgainstShipwrecks(features, [
    record('Some Vessel', { lat: 'not a number' }),
    record('Some Vessel', { lat: LAT + north(0.1), lon: LON }),
  ]);
  // The bad record is skipped; the good one still drops the unnamed Point, and
  // the LineString is never matched (the two layers place it differently).
  assert.deepEqual(result.features, [line]);
  assert.equal(result.dropped, 1);
});

test('the kept features keep their order and the drop count is exact', () => {
  const features = [
    charted('First', { lat: LAT }),
    charted('Edmund Fitzgerald', { lat: LAT + 0.5 }),
    charted('Charted wreck', { lat: LAT + 1 }),
    charted('Last', { lat: LAT + 1.5 }),
  ];
  const result = dedupeAgainstShipwrecks(features, [
    record('Edmund Fitzgerald', { lat: LAT + 0.5 + north(0.4) }),
    record('Some Vessel', { lat: LAT + 1 + north(0.2) }),
  ]);
  assert.deepEqual(
    result.features.map((f) => f.properties.name),
    ['First', 'Last'],
  );
  assert.equal(result.dropped, 2);
});

test('a candidate just across a cell edge is still seen', () => {
  // Degree cells are 0.05 wide: 29.549999 sits at the very top of its cell,
  // and the record 1.5 km north of it lands in the NEXT cell.
  const features = [charted('Edmund Fitzgerald', { lat: 29.549999 })];
  const result = dedupeAgainstShipwrecks(features, [
    record('Edmund Fitzgerald', { lat: 29.549999 + north(1.5) }),
  ]);
  assert.equal(result.dropped, 1);
});
